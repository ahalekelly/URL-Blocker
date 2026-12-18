(function loadContentScript(root) {
  "use strict";

  const api = root.browser || root.chrome;
  const SCREEN_TIME_POLL_MS = 5 * 1000;
  const MAX_SCREEN_TIME_ELAPSED_MS = 30 * 1000;
  const SHORT_VIDEO_SITE_ATTRIBUTE = "data-url-blocker-short-video";
  const PATH_ATTRIBUTE = "data-url-blocker-path";
  const SINGLE_SHORT_VIDEO_ATTRIBUTE = "data-url-blocker-single-short-video";
  const SUGGESTED_VIDEO_ATTRIBUTE = "data-url-blocker-suggested-video";
  const SINGLE_VIDEO_NAVIGATION_KEYS = new Set(["ArrowDown", "ArrowUp", "PageDown", "PageUp", "j", "k"]);
  const PLAY_INTENT_MS = 10 * 1000;
  const SILENT_POLLS_BEFORE_COVER = 2;
  const NO_REPLY = "URL Blocker isn't responding.";
  const COVER_ID = "url-blocker-cover";
  // Chromium injects a new script into open tabs after an update, so the
  // orphaned one must not cover a page the new one now watches.
  const SCRIPT_ATTRIBUTE = "data-url-blocker-script";
  const scriptId = String(Math.random());
  const COVER_STYLE = [
    "all: initial",
    "position: fixed",
    "inset: 0",
    "z-index: 2147483647",
    "display: flex",
    "align-items: center",
    "justify-content: center",
    "padding: 24px",
    "background: #fff",
    "color: #111",
    "font: 600 20px/1.5 -apple-system, system-ui, sans-serif",
    "text-align: center",
    "white-space: pre-line"
  ].map((rule) => `${rule} !important`).join("; ");
  // none, singleVideo (a page that blocks a hop to the next video), or
  // videoViewer (a page that stays on its video, with content.css stopping
  // its scroll).
  let videoLock = "none";
  let suggestedVideoObserver = null;
  let autoplayBlocked = false;
  let playIntentAt = 0;
  let currentPageUrl = location.href;
  // Back/Forward reloads a page with the referrer of the document's first
  // load, which on SPAs is the outside link that opened an earlier page.
  let arrival = historyLoad()
    ? { type: "history" }
    : { type: "referrer", url: document.referrer };
  let screenTimeUrl = "";
  let screenTimeStartedAt = 0;
  let pollId = 0;
  let stopped = false;
  // answered: the last page check got a decision. waiting: checks have gone
  // without one since sinceMs, through `polls` visible polls, because of
  // `problem`. covered: the page is covered until a check gets a decision.
  let silence = { type: "answered" };

  // A prerendered page shares its tab with the page the user is on, so
  // checking it before activation would redirect the visible page.
  if (document.prerendering) {
    document.addEventListener("prerenderingchange", start, { once: true });
  } else {
    start();
  }

  function start() {
    document.documentElement.setAttribute(SCRIPT_ATTRIBUTE, scriptId);
    removeCover();
    watchPage();
    checkCurrentUrl();
  }

  function watchPage() {
    root.addEventListener("pageshow", pageShown);
    root.addEventListener("pagehide", pageHidden);
    root.addEventListener("visibilitychange", syncVisibility);

    // The Navigation API reports every same-document URL change, including
    // pushState and replaceState calls from the page's own scripts.
    if (root.navigation) {
      root.navigation.addEventListener("currententrychange", (event) => {
        // Sites rewrite their own URL in place, like Reddit adding a title
        // slug, so a replace keeps the page's referrer. Facebook moves to the
        // next reel with a replace, so leaving a single short video for
        // another path counts as a hop.
        if (event.navigationType === "replace" && !(videoLock === "singleVideo" && pathChanged(currentPageUrl, location.href))) {
          currentPageUrl = location.href;
        }

        checkCurrentUrl();
      });
    } else {
      console.error("URL Blocker needs the Navigation API to check in-page URL changes immediately. They are checked every 5 seconds instead.");
    }

    // The poll logs screen time and rechecks the page so it blocks soon after
    // the hard schedule starts, or a feed runs out its limit.
    pollId = root.setInterval(() => {
      if (document.hidden) {
        return;
      }

      const now = Date.now();

      countSilentPoll();
      updateScreenTimeUrl(now);
      sendScreenTime(now);
      sendCurrentUrl();
    }, SCREEN_TIME_POLL_MS);
  }

  function pageShown(event) {
    updateScreenTimeUrl(Date.now());

    if (event.persisted) {
      arrival = { type: "history" };
      sendCurrentUrl();
    }
  }

  // The extension was updated, reloaded, or removed, so nothing checks this
  // page until it reloads.
  function teardown() {
    if (stopped) {
      return;
    }

    stopped = true;
    setVideoLock("none");
    setSuggestedVideoMarking(false);
    setAutoplayBlocking(false);
    root.clearInterval(pollId);
    showCover("URL Blocker stopped running on this page.\nReload the page to continue.");
  }

  function syncVisibility() {
    if (document.hidden) {
      pageHidden();
    } else {
      checkCurrentUrl();
    }
  }

  // A hidden page may be frozen with a check in flight, so the count starts
  // over once it is visible again.
  function pageHidden() {
    stopScreenTime();

    if (silence.type === "waiting") {
      silence = { ...silence, polls: 0 };
    }
  }

  function countSilentPoll() {
    if (silence.type !== "waiting") {
      return;
    }

    if (silence.polls + 1 < SILENT_POLLS_BEFORE_COVER) {
      silence = { ...silence, polls: silence.polls + 1 };
      return;
    }

    silence = { type: "covered", sinceMs: silence.sinceMs, problem: silence.problem };
    showSilenceCover();
  }

  function showSilenceCover() {
    showCover(`${silence.problem}\nThis page stays covered until URL Blocker can check it.`);
  }

  // An error reply is no decision, so a check that keeps failing covers the
  // page like silence does, showing the error.
  function checkFailed(error) {
    const problem = `URL Blocker can't check this page: ${error}`;

    switch (silence.type) {
      case "answered":
        silence = { type: "waiting", sinceMs: Date.now(), polls: 0, problem };
        return;
      case "waiting":
        silence = { ...silence, problem };
        return;
      case "covered":
        silence = { ...silence, problem };
        showSilenceCover();
        return;
      default:
        throw new Error(`Unknown silence state: ${silence.type}`);
    }
  }

  function checkAnswered() {
    if (silence.type === "covered") {
      removeCover();
      sendMessage(
        { type: "reportSilence", url: location.href, sinceMs: silence.sinceMs },
        (error) => console.error(`URL Blocker could not report its silence. ${errorLogText(error)}`),
      );
    }

    silence = { type: "answered" };
  }

  function showCover(text) {
    if (document.documentElement.getAttribute(SCRIPT_ATTRIBUTE) !== scriptId) {
      return;
    }

    removeCover();

    const cover = document.createElement("div");

    cover.id = COVER_ID;
    cover.setAttribute("style", COVER_STYLE);
    cover.textContent = text;
    document.documentElement.append(cover);
    document.querySelectorAll("video, audio").forEach((media) => media.pause());
  }

  function removeCover() {
    document.getElementById(COVER_ID)?.remove();
  }

  function checkCurrentUrl() {
    updateScreenTimeUrl(Date.now());
    sendCurrentUrl();
  }

  function updateScreenTimeUrl(now) {
    if (document.hidden) {
      return;
    }

    const currentUrl = location.href;

    if (screenTimeUrl === "") {
      screenTimeUrl = currentUrl;
      screenTimeStartedAt = now;
      return;
    }

    if (screenTimeUrl === currentUrl) {
      return;
    }

    sendScreenTime(now);
    screenTimeUrl = currentUrl;
    screenTimeStartedAt = now;
  }

  function stopScreenTime() {
    sendScreenTime(Date.now());
    screenTimeUrl = "";
    screenTimeStartedAt = 0;
  }

  function sendScreenTime(now) {
    if (screenTimeUrl === "") {
      return;
    }

    const elapsedMs = now - screenTimeStartedAt;
    screenTimeStartedAt = now;

    if (elapsedMs <= 0) {
      return;
    }

    if (elapsedMs > MAX_SCREEN_TIME_ELAPSED_MS) {
      return;
    }

    sendMessage(
      { type: "screenTimeElapsed", url: screenTimeUrl, elapsedMs },
      (error) => console.error(`URL Blocker could not log screen time. ${errorLogText(error)}`),
    );
  }

  function sendCurrentUrl() {
    const currentUrl = location.href;

    // After an in-page URL change the previous URL is the referrer, so the
    // worker counts it as a hop inside the site unless the tab holds a pass.
    if (currentUrl !== currentPageUrl) {
      arrival = { type: "referrer", url: currentPageUrl };
      currentPageUrl = currentUrl;
    }

    if (silence.type === "answered") {
      silence = { type: "waiting", sinceMs: Date.now(), polls: 0, problem: NO_REPLY };
    }

    sendMessage(
      { type: "checkPage", url: currentUrl, arrival },
      (error) => console.error(`URL Blocker could not check the current URL. ${errorLogText(error)}`),
      (response) => applyCheckPageResponse(response, currentUrl),
    );
  }

  function pathChanged(fromUrl, toUrl) {
    const path = (url) => new URL(url).pathname.replace(/\/+$/, "");

    return path(fromUrl) !== path(toUrl);
  }

  function historyLoad() {
    const [entry] = performance.getEntriesByType("navigation");

    return entry !== undefined && entry.type === "back_forward";
  }

  function applyCheckPageResponse(response, checkedUrl) {
    if (!isPlainObject(response) || typeof response.type !== "string") {
      throw new Error("URL check response must include a type.");
    }

    switch (response.type) {
      case "allowed":
        checkAnswered();

        // A newer check covers the current URL, so a response for an earlier
        // URL would tag the page with stale settings.
        if (checkedUrl !== location.href) {
          return;
        }

        setShortVideo(response.shortVideo, new URL(checkedUrl).pathname);
        return;
      case "redirected":
        checkAnswered();
        return;
      case "error":
        console.error(`URL Blocker could not check the current URL. ${response.error} (${response.errorCode || response.type})`);
        checkFailed(response.error);
        return;
      default:
        throw new Error(`Unknown URL check response: ${response.type}`);
    }
  }

  // content.css hides short videos with rules keyed on these attributes; the
  // path lets a rule target one page type, like a site's home feed.
  function setShortVideo(shortVideo, path) {
    if (!isPlainObject(shortVideo) || typeof shortVideo.type !== "string") {
      throw new Error("URL check response must include short video handling.");
    }

    const html = document.documentElement;

    switch (shortVideo.type) {
      case "none":
        html.removeAttribute(SHORT_VIDEO_SITE_ATTRIBUTE);
        html.removeAttribute(PATH_ATTRIBUTE);
        setVideoLock("none");
        setSuggestedVideoMarking(false);
        setAutoplayBlocking(false);
        return;
      case "sitePage":
      case "videoFeed":
      case "singleVideo":
      case "videoViewer":
        html.setAttribute(SHORT_VIDEO_SITE_ATTRIBUTE, shortVideo.site);
        html.setAttribute(PATH_ATTRIBUTE, path);
        setVideoLock(shortVideo.type === "singleVideo" || shortVideo.type === "videoViewer" ? shortVideo.type : "none");
        setSuggestedVideoMarking(shortVideo.site === "facebook");
        setAutoplayBlocking(shortVideo.site === "x");
        return;
      default:
        throw new Error(`Unknown short video handling: ${shortVideo.type}`);
    }
  }

  // On a locked video page, arrow keys and the video ending would move to the
  // next video, and on a single short video so would wheel and swipe, so they
  // are swallowed before the page sees them.
  function setVideoLock(lock) {
    if (lock === videoLock) {
      return;
    }

    videoLock = lock;

    const scrollMethod = lock === "singleVideo" ? "addEventListener" : "removeEventListener";
    const method = lock === "none" ? "removeEventListener" : "addEventListener";

    document.documentElement.toggleAttribute(SINGLE_SHORT_VIDEO_ATTRIBUTE, lock !== "none");
    root[scrollMethod]("wheel", swallowScroll, { capture: true, passive: false });
    root[scrollMethod]("touchmove", swallowScroll, { capture: true, passive: false });
    root[method]("keydown", swallowNavigationKey, true);
    root[method]("ended", swallowEnded, true);
  }

  // X plays videos as they scroll into view. A video may start only soon
  // after a press on a video; a touch that turns into a scroll cancels it.
  function setAutoplayBlocking(blocking) {
    if (blocking === autoplayBlocked) {
      return;
    }

    autoplayBlocked = blocking;

    const method = blocking ? "addEventListener" : "removeEventListener";

    root[method]("pointerdown", notePlayIntent, true);
    root[method]("pointercancel", clearPlayIntent, true);
    root[method]("wheel", clearPlayIntent, true);
    root[method]("play", pauseAutoplay, true);

    if (blocking) {
      clearPlayIntent();
      document.querySelectorAll("video").forEach((video) => video.pause());
    }
  }

  // Player controls cover the video, so look through them.
  function notePlayIntent(event) {
    if (document.elementsFromPoint(event.clientX, event.clientY).some((element) => element.tagName === "VIDEO")) {
      playIntentAt = Date.now();
    }
  }

  function clearPlayIntent() {
    playIntentAt = 0;
  }

  function pauseAutoplay(event) {
    if (event.target.tagName === "VIDEO" && Date.now() - playIntentAt > PLAY_INTENT_MS) {
      event.target.pause();
    }
  }

  // Desktop Facebook tells suggested posts apart only by a "Follow" button's
  // text, which CSS can't match, so video posts with one get an attribute.
  function setSuggestedVideoMarking(marking) {
    if (marking === (suggestedVideoObserver !== null)) {
      return;
    }

    if (!marking) {
      suggestedVideoObserver.disconnect();
      suggestedVideoObserver = null;
      return;
    }

    suggestedVideoObserver = new MutationObserver(markSuggestedVideos);
    suggestedVideoObserver.observe(document.documentElement, { childList: true, subtree: true });
    markSuggestedVideos();
  }

  function markSuggestedVideos() {
    for (const post of document.querySelectorAll(`[data-virtualized="false"]:has(video):not([${SUGGESTED_VIDEO_ATTRIBUTE}])`)) {
      if ([...post.querySelectorAll('[role="button"]')].some((button) => button.textContent.trim() === "Follow")) {
        post.setAttribute(SUGGESTED_VIDEO_ATTRIBUTE, "");
      }
    }
  }

  function swallowScroll(event) {
    event.preventDefault();
    event.stopImmediatePropagation();
  }

  function swallowEnded(event) {
    event.stopImmediatePropagation();
  }

  function swallowNavigationKey(event) {
    const target = event.target;

    if (!SINGLE_VIDEO_NAVIGATION_KEYS.has(event.key) || target.isContentEditable || ["INPUT", "TEXTAREA"].includes(target.tagName)) {
      return;
    }

    event.preventDefault();
    event.stopImmediatePropagation();
  }

  function sendMessage(payload, onError, onResponse = null) {
    if (stopped || !api.runtime?.id) {
      teardown();
      return;
    }

    try {
      api.runtime.sendMessage(payload).then((response) => {
        if (!api.runtime?.id) {
          teardown();
          return;
        }

        if (onResponse) {
          onResponse(response);
        }
      }).catch((error) => {
        if (!api.runtime?.id) {
          teardown();
          return;
        }
        onError(error);
      });
    } catch {
      teardown();
    }
  }

  // Browser extension error panes stringify console arguments, so log errors as
  // one formatted string instead of an object that renders as [object Object].
  function errorLogText(error) {
    if (error instanceof Error) {
      return `${error.message} (${error.errorCode || error.code || error.name})`;
    }

    if (isPlainObject(error)) {
      const code = typeof error.errorCode === "string" ? error.errorCode : error.code;

      return `${JSON.stringify(error)} (${code === undefined ? "UnknownError" : String(code)})`;
    }

    return `${String(error)} (UnknownError)`;
  }

  function isPlainObject(value) {
    return typeof value === "object" && value !== null && !Array.isArray(value);
  }
})(globalThis);

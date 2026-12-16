/* global chrome */

(() => {
  var FRAME_NAME_PREFIX = 'effective-viewport:';
  var APP_RUN_AUDIT_MESSAGE = 'effective-viewport:run-audit-frame';
  var RUNTIME_AUDIT_RESULT = 'EV_AUDIT_RESULT';
  var RUNTIME_FRAME_READY = 'EV_FRAME_READY';
  var RUNTIME_FRAME_NAVIGATION = 'EV_FRAME_NAVIGATION';
  var RUNTIME_TRACKED_LINK_NAVIGATION = 'EV_TRACKED_LINK_NAVIGATION';
  var RUNTIME_TRACKED_CLICK = 'EV_TRACKED_CLICK';
  var RUNTIME_TRACKED_FORM_STATE = 'EV_TRACKED_FORM_STATE';
  var RUNTIME_TRACKED_KEY_EVENT = 'EV_TRACKED_KEY_EVENT';
  var RUNTIME_TRACKED_SCROLL_PROGRESS = 'EV_TRACKED_SCROLL_PROGRESS';
  var RUNTIME_SESSION_STATE = 'EV_SESSION_STATE';
  var RUNTIME_RUN_AUDIT = 'EV_RUN_AUDIT';
  var RUNTIME_REPLAY_CLICK = 'EV_REPLAY_CLICK';
  var RUNTIME_REPLAY_FORM_STATE = 'EV_REPLAY_FORM_STATE';
  var RUNTIME_REPLAY_KEY_EVENT = 'EV_REPLAY_KEY_EVENT';
  var RUNTIME_REPLAY_SCROLL_PROGRESS = 'EV_REPLAY_SCROLL_PROGRESS';
  var REPLAY_SUPPRESS_MS = 320;
  var CLICK_REPLAY_RETRY_DELAYS_MS = [0, 120, 320, 700, 1200, 2000];
  var SCROLL_PROGRESS_FLUSH_MS = 80;
  var SCROLL_PROGRESS_FINAL_MS = 140;
  var SCROLL_EDGE_EPSILON_PX = 2;
  var WHEEL_PROGRESS_SAMPLE_DELAYS_MS = [0, 80, 180, 320];
  var AUDIT_REPORT_DELAY_MS = 220;
  var AUDIT_INITIAL_SETTLE_DELAY_MS = 900;
  var AUDIT_POST_ACTION_RECHECK_MS = 700;
  var AUDIT_STABLE_SAMPLE_DELAY_MS = 260;
  var AUDIT_REQUIRED_STABLE_SAMPLES = 2;
  var AUDIT_SUBPIXEL_EPSILON_PX = 0.01;
  var AUDIT_MIN_FAIL_OVERFLOW_PX = 1;
  var MAX_TEXT_LENGTH = 90;

  var frameContext = readFrameContext();

  if (frameContext) {
    reinitializeFrameAgent(frameContext, () => startFrameAgent(frameContext));
  }

  function startFrameAgent(context) {
    let sessionState = null;
    let replaySuppressedUntil = 0;
    let scrollProgressTimer = 0;
    let scrollFinalTimer = 0;
    let pendingScrollProgress = null;
    let auditReportTimer = 0;
    let lastAuditSignature = '';
    let lastReportedAuditRequestId = '';
    let pendingAuditSampleCount = 0;
    let pendingAuditMaxOverflowPx = 0;
    let pendingAuditMaxScrollbarSuppressedOverflowPx = 0;
    let pendingAuditMaxScrollbarWidth = 0;
    let lastAuditRequestId = '';
    let lastReportedNavigationUrl = window.location.href;
    const originalHistoryMethods = new Map();

    sendFrameReady();

    const handleRuntimeMessage = (message) => {
      if (!isRecord(message)) {
        return;
      }

      switch (message.type) {
        case RUNTIME_SESSION_STATE:
          if (isSessionStatePayload(message.payload, context.sessionId)) {
            const isNewAuditRequest = message.payload.auditRequestId !== lastAuditRequestId;
            sessionState = message.payload;
            if (!sessionState.auditEnabled) {
              clearPendingAuditReport();
              resetAuditSampling();
              break;
            }
            if (isNewAuditRequest) {
              lastAuditRequestId = message.payload.auditRequestId;
              resetAuditSampling();
            }
            queueAuditReport(isNewAuditRequest);
          }
          break;
        case RUNTIME_RUN_AUDIT:
          if (isSessionStatePayload(message.payload, context.sessionId)) {
            const isDuplicateAuditRequest = message.payload.auditRequestId === lastAuditRequestId;

            if (isDuplicateAuditRequest && (auditReportTimer || lastAuditSignature)) {
              break;
            }

            sessionState = message.payload;
            if (!sessionState.auditEnabled) {
              clearPendingAuditReport();
              resetAuditSampling();
              break;
            }

            if (!isDuplicateAuditRequest) {
              lastAuditRequestId = message.payload.auditRequestId;
              resetAuditSampling();
            }
            queueAuditReport(true);
          }
          break;
        case RUNTIME_REPLAY_CLICK:
          if (isReplayClickPayload(message.payload, context)) {
            replayClick(message.payload);
          }
          break;
        case RUNTIME_REPLAY_FORM_STATE:
          if (isReplayFormStatePayload(message.payload, context)) {
            replayFormState(message.payload);
          }
          break;
        case RUNTIME_REPLAY_KEY_EVENT:
          if (isReplayKeyEventPayload(message.payload, context)) {
            replayKeyEvent(message.payload);
          }
          break;
        case RUNTIME_REPLAY_SCROLL_PROGRESS:
          if (isReplayScrollPayload(message.payload, context)) {
            replayScrollProgress(message.payload);
          }
          break;
        default:
          break;
      }
    };

    chrome.runtime.onMessage.addListener(handleRuntimeMessage);

    window.addEventListener('message', handleWindowMessage);
    window.addEventListener('pageshow', sendFrameReady);
    window.addEventListener('focus', sendFrameReady);
    document.addEventListener('visibilitychange', handleVisibilityChange);
    document.addEventListener('click', handleClick, true);
    document.addEventListener('change', handleFormStateChange, true);
    document.addEventListener('input', handleFormStateChange, true);
    document.addEventListener('keydown', handleKeyDown, true);
    document.addEventListener('scroll', handleScroll, true);
    window.addEventListener('wheel', handleWheel, { capture: true, passive: true });
    window.addEventListener('load', queueAuditReport);
    window.addEventListener('popstate', reportFrameNavigation);
    window.addEventListener('hashchange', reportFrameNavigation);
    window.addEventListener('resize', queueAuditReport);
    window.addEventListener('scroll', handleScroll, { capture: true, passive: true });
    patchHistoryNavigation();

    const auditObserver = new MutationObserver(queueAuditReport);
    auditObserver.observe(document.documentElement, {
      attributes: true,
      childList: true,
      subtree: true,
    });

    function sendFrameReady() {
      sendRuntimeMessage({
        type: RUNTIME_FRAME_READY,
        payload: {
          sessionId: context.sessionId,
          frameId: context.frameId,
          url: window.location.href,
        },
      });
    }

    function handleVisibilityChange() {
      if (document.visibilityState === 'visible') {
        sendFrameReady();
      }
    }

    function handleWindowMessage(event) {
      if (event.source !== window.parent || !isAppRunAuditMessage(event.data, context.sessionId)) {
        return;
      }

      const isDuplicateAuditRequest = event.data.auditRequestId === lastAuditRequestId;

      if (isDuplicateAuditRequest && (auditReportTimer || lastAuditSignature)) {
        return;
      }

      sessionState = {
        ...(sessionState ?? {}),
        sessionId: context.sessionId,
        auditEnabled: true,
        auditRequestId: event.data.auditRequestId,
      };
      if (!isDuplicateAuditRequest) {
        lastAuditRequestId = event.data.auditRequestId;
        resetAuditSampling();
      }
      queueAuditReport(true);
    }

    function handleClick(event) {
      if (
        !sessionState?.clickSyncEnabled ||
        !isTrackedFrame(sessionState, context) ||
        !event.isTrusted ||
        isReplaying()
      ) {
        return;
      }

      const target = getSelectorTarget(event.target);

      if (!target) {
        return;
      }

      const formTarget = getFormTarget(event.target);

      if (formTarget && isTextEntryFormElement(formTarget)) {
        return;
      }

      const navigationUrl = getTrackedLinkNavigationUrl(event);

      if (navigationUrl) {
        event.preventDefault();
        event.stopImmediatePropagation();
        sendRuntimeMessage({
          type: RUNTIME_TRACKED_LINK_NAVIGATION,
          payload: {
            sessionId: context.sessionId,
            frameId: context.frameId,
            url: navigationUrl,
          },
        });
        return;
      }

      const rect = target.getBoundingClientRect();
      const width = Math.max(rect.width, 1);
      const height = Math.max(rect.height, 1);

      sendRuntimeMessage({
        type: RUNTIME_TRACKED_CLICK,
        payload: {
          sessionId: context.sessionId,
          frameId: context.frameId,
          candidates: createSelectorCandidates(target),
          point: {
            xRatio: clamp((event.clientX - rect.left) / width, 0, 1),
            yRatio: clamp((event.clientY - rect.top) / height, 0, 1),
            clientX: event.clientX,
            clientY: event.clientY,
          },
        },
      });
    }

    function handleFormStateChange(event) {
      if (
        !sessionState?.keySyncEnabled ||
        !isTrackedFrame(sessionState, context) ||
        !event.isTrusted ||
        isReplaying()
      ) {
        return;
      }

      const target = getFormTarget(event.target);

      if (!target || isSensitiveFormElement(target)) {
        return;
      }

      const formState = getFormState(target);

      if (!formState) {
        return;
      }

      sendRuntimeMessage({
        type: RUNTIME_TRACKED_FORM_STATE,
        payload: {
          sessionId: context.sessionId,
          frameId: context.frameId,
          candidates: createSelectorCandidates(target),
          formState,
        },
      });
    }

    function handleKeyDown(event) {
      if (
        !sessionState?.keySyncEnabled ||
        !isTrackedFrame(sessionState, context) ||
        !event.isTrusted ||
        isReplaying()
      ) {
        return;
      }

      const target = getFormTarget(event.target);

      if (!target || isSensitiveFormElement(target) || isTextEditingKey(event.key)) {
        return;
      }

      sendRuntimeMessage({
        type: RUNTIME_TRACKED_KEY_EVENT,
        payload: {
          sessionId: context.sessionId,
          frameId: context.frameId,
          candidates: createSelectorCandidates(target),
          keyEvent: createKeyEventPayload(event),
        },
      });
    }

    function handleScroll(event) {
      if (
        !sessionState?.scrollSyncEnabled ||
        !isTrackedFrame(sessionState, context) ||
        isReplaying()
      ) {
        return;
      }

      queueScrollProgress(getScrollEventTarget(event));
    }

    function handleWheel(event) {
      if (
        !sessionState?.scrollSyncEnabled ||
        !isTrackedFrame(sessionState, context) ||
        !event.isTrusted ||
        isReplaying()
      ) {
        return;
      }

      const target = getScrollIntentTarget(event.target);

      for (const delay of WHEEL_PROGRESS_SAMPLE_DELAYS_MS) {
        window.setTimeout(() => {
          queueScrollProgress(target);
        }, delay);
      }
    }

    function replayClick(payload) {
      let hasReplayed = false;

      for (const delay of CLICK_REPLAY_RETRY_DELAYS_MS) {
        window.setTimeout(() => {
          if (hasReplayed) {
            return;
          }

          hasReplayed = replayClickAttempt(payload);
        }, delay);
      }
    }

    function replayClickAttempt(payload) {
      const target = findElementFromCandidates(payload.candidates);

      if (!target) {
        return false;
      }

      suppressReplay();
      const activationTarget = getSelectorTarget(target) ?? target;
      activationTarget.scrollIntoView({ block: 'center', inline: 'center', behavior: 'auto' });

      // Offscreen iframes can pause requestAnimationFrame; a timer still runs.
      window.setTimeout(() => {
        const rect = activationTarget.getBoundingClientRect();
        const clientX = rect.left + rect.width * payload.point.xRatio;
        const clientY = rect.top + rect.height * payload.point.yRatio;

        dispatchPointerEvent(activationTarget, 'pointerover', clientX, clientY);
        dispatchPointerEvent(activationTarget, 'pointerenter', clientX, clientY);
        dispatchMouseEvent(activationTarget, 'mouseover', clientX, clientY);
        dispatchMouseEvent(activationTarget, 'mousemove', clientX, clientY);
        dispatchPointerEvent(activationTarget, 'pointerdown', clientX, clientY);
        dispatchMouseEvent(activationTarget, 'mousedown', clientX, clientY);
        activationTarget.focus?.({ preventScroll: true });
        dispatchPointerEvent(activationTarget, 'pointerup', clientX, clientY);
        dispatchMouseEvent(activationTarget, 'mouseup', clientX, clientY);
        dispatchClickEvent(activationTarget, clientX, clientY);
        queuePostActionAuditReport();
      });

      return true;
    }

    function replayFormState(payload) {
      const target = findElementFromCandidates(payload.candidates);

      if (!target || !isFormElement(target) || isSensitiveFormElement(target)) {
        return;
      }

      suppressReplay();
      applyFormState(target, payload.formState);
      queuePostActionAuditReport();
    }

    function replayKeyEvent(payload) {
      const target = findElementFromCandidates(payload.candidates);

      if (!target || isSensitiveFormElement(target)) {
        return;
      }

      suppressReplay();
      target.focus?.({ preventScroll: true });

      for (const type of ['keydown', 'keyup']) {
        target.dispatchEvent(
          new KeyboardEvent(type, {
            bubbles: true,
            cancelable: true,
            key: payload.keyEvent.key,
            code: payload.keyEvent.code,
            altKey: payload.keyEvent.altKey,
            ctrlKey: payload.keyEvent.ctrlKey,
            metaKey: payload.keyEvent.metaKey,
            shiftKey: payload.keyEvent.shiftKey,
          }),
        );
      }

      queuePostActionAuditReport();
    }

    function replayScrollProgress(payload) {
      suppressReplay();
      const target = getScrollReplayTarget();
      scrollElementToProgress(target, payload);

      window.setTimeout(() => {
        // Keep any delayed native scroll events from creating a feedback loop.
        void getScrollPosition(target);
        queuePostActionAuditReport();
      }, 0);
    }

    function suppressReplay() {
      replaySuppressedUntil = performance.now() + REPLAY_SUPPRESS_MS;
    }

    function isReplaying() {
      return performance.now() < replaySuppressedUntil;
    }

    function patchHistoryNavigation() {
      for (const method of ['pushState', 'replaceState']) {
        const originalMethod = history[method];

        if (typeof originalMethod !== 'function') {
          continue;
        }

        originalHistoryMethods.set(method, originalMethod);
        history[method] = function patchedHistoryMethod(...args) {
          const result = originalMethod.apply(this, args);
          window.setTimeout(reportFrameNavigation, 0);
          return result;
        };
      }
    }

    function reportFrameNavigation() {
      if (!sessionState || window.location.href === lastReportedNavigationUrl) {
        return;
      }

      lastReportedNavigationUrl = window.location.href;

      sendRuntimeMessage({
        type: RUNTIME_FRAME_NAVIGATION,
        payload: {
          sessionId: context.sessionId,
          frameId: context.frameId,
          url: window.location.href,
        },
      });
    }

    function queueScrollProgress(target) {
      pendingScrollProgress = {
        sessionId: context.sessionId,
        frameId: context.frameId,
        scrollXRatio: getScrollProgress(target, 'x'),
        scrollYRatio: getScrollProgress(target, 'y'),
        scrollXStart: isScrollAtEdge(target, 'x', 'start'),
        scrollXEnd: isScrollAtEdge(target, 'x', 'end'),
        scrollYStart: isScrollAtEdge(target, 'y', 'start'),
        scrollYEnd: isScrollAtEdge(target, 'y', 'end'),
      };

      if (!scrollProgressTimer) {
        scrollProgressTimer = window.setTimeout(flushScrollProgress, SCROLL_PROGRESS_FLUSH_MS);
      }

      if (scrollFinalTimer) {
        window.clearTimeout(scrollFinalTimer);
      }

      scrollFinalTimer = window.setTimeout(flushScrollProgress, SCROLL_PROGRESS_FINAL_MS);
    }

    function flushScrollProgress() {
      scrollProgressTimer = 0;

      if (scrollFinalTimer) {
        window.clearTimeout(scrollFinalTimer);
        scrollFinalTimer = 0;
      }

      if (!pendingScrollProgress) {
        return;
      }

      sendRuntimeMessage({
        type: RUNTIME_TRACKED_SCROLL_PROGRESS,
        payload: pendingScrollProgress,
      });

      pendingScrollProgress = null;
    }

    function queueAuditReport(isManualRequest = false) {
      if (!sessionState?.auditEnabled) {
        return;
      }

      if (!isManualRequest && lastAuditSignature) {
        return;
      }

      if (auditReportTimer) {
        if (!isManualRequest) {
          return;
        }

        window.clearTimeout(auditReportTimer);
      }

      const delay =
        isManualRequest || (document.readyState === 'complete' && lastAuditSignature)
          ? AUDIT_REPORT_DELAY_MS
          : AUDIT_INITIAL_SETTLE_DELAY_MS;

      auditReportTimer = window.setTimeout(() => {
        auditReportTimer = 0;
        sendAuditReport();
      }, delay);
    }

    function queuePostActionAuditReport() {
      window.setTimeout(queueAuditReport, AUDIT_POST_ACTION_RECHECK_MS);
    }

    function sendAuditReport() {
      if (!sessionState?.auditEnabled) {
        return;
      }

      const audit = getHorizontalOverflowAudit();
      pendingAuditSampleCount += 1;
      pendingAuditMaxOverflowPx = Math.max(pendingAuditMaxOverflowPx, audit.overflowPx);
      pendingAuditMaxScrollbarSuppressedOverflowPx = Math.max(
        pendingAuditMaxScrollbarSuppressedOverflowPx,
        audit.scrollbarSuppressedOverflowPx,
      );
      pendingAuditMaxScrollbarWidth = Math.max(pendingAuditMaxScrollbarWidth, audit.scrollbarWidth);

      if (pendingAuditSampleCount < AUDIT_REQUIRED_STABLE_SAMPLES) {
        auditReportTimer = window.setTimeout(() => {
          auditReportTimer = 0;
          sendAuditReport();
        }, AUDIT_STABLE_SAMPLE_DELAY_MS);
        return;
      }

      const sampledAudit = createHorizontalOverflowAuditResult(pendingAuditMaxOverflowPx, {
        scrollbarSuppressedOverflowPx: pendingAuditMaxScrollbarSuppressedOverflowPx,
        scrollbarWidth: pendingAuditMaxScrollbarWidth,
      });
      const auditSignature = `${sampledAudit.status}:${sampledAudit.overflowPx}:${sampledAudit.scrollbarSuppressedOverflowPx}:${sampledAudit.scrollbarWidth}`;
      const auditRequestId = sessionState.auditRequestId ?? '';
      pendingAuditSampleCount = 0;
      pendingAuditMaxOverflowPx = 0;
      pendingAuditMaxScrollbarSuppressedOverflowPx = 0;
      pendingAuditMaxScrollbarWidth = 0;

      if (auditSignature === lastAuditSignature && auditRequestId === lastReportedAuditRequestId) {
        return;
      }

      lastAuditSignature = auditSignature;
      lastReportedAuditRequestId = auditRequestId;

      sendRuntimeMessage({
        type: RUNTIME_AUDIT_RESULT,
        payload: {
          sessionId: context.sessionId,
          frameId: context.frameId,
          check: 'horizontal-overflow',
          auditRequestId: sessionState.auditRequestId,
          ...sampledAudit,
        },
      });
    }

    function clearPendingAuditReport() {
      if (auditReportTimer) {
        window.clearTimeout(auditReportTimer);
        auditReportTimer = 0;
      }
    }

    function resetAuditSampling() {
      lastAuditSignature = '';
      lastReportedAuditRequestId = '';
      pendingAuditSampleCount = 0;
      pendingAuditMaxOverflowPx = 0;
      pendingAuditMaxScrollbarSuppressedOverflowPx = 0;
      pendingAuditMaxScrollbarWidth = 0;
    }

    return () => {
      chrome.runtime.onMessage.removeListener(handleRuntimeMessage);
      window.removeEventListener('message', handleWindowMessage);
      window.removeEventListener('pageshow', sendFrameReady);
      window.removeEventListener('focus', sendFrameReady);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      document.removeEventListener('click', handleClick, true);
      document.removeEventListener('change', handleFormStateChange, true);
      document.removeEventListener('input', handleFormStateChange, true);
      document.removeEventListener('keydown', handleKeyDown, true);
      document.removeEventListener('scroll', handleScroll, true);
      window.removeEventListener('wheel', handleWheel, { capture: true });
      window.removeEventListener('load', queueAuditReport);
      window.removeEventListener('popstate', reportFrameNavigation);
      window.removeEventListener('hashchange', reportFrameNavigation);
      window.removeEventListener('resize', queueAuditReport);
      window.removeEventListener('scroll', handleScroll, { capture: true });
      auditObserver.disconnect();

      if (scrollProgressTimer) {
        window.clearTimeout(scrollProgressTimer);
      }

      if (scrollFinalTimer) {
        window.clearTimeout(scrollFinalTimer);
      }

      if (auditReportTimer) {
        window.clearTimeout(auditReportTimer);
      }

      for (const [method, originalMethod] of originalHistoryMethods) {
        history[method] = originalMethod;
      }
    };
  }

  function readFrameContext() {
    if (window.top === window || typeof window.name !== 'string') {
      return null;
    }

    if (!window.name.startsWith(FRAME_NAME_PREFIX)) {
      return null;
    }

    const [, sessionId, ...frameIdParts] = window.name.split(':');
    const frameId = frameIdParts.join(':');

    if (!sessionId || !frameId) {
      return null;
    }

    return { sessionId, frameId };
  }

  function createSelectorCandidates(element) {
    const candidates = [];
    const seen = new Set();
    const tagName = element.tagName.toLowerCase();

    addCssCandidate(candidates, seen, `#${cssEscape(element.id)}`, Boolean(element.id));

    for (const attribute of ['data-testid', 'data-test', 'data-cy', 'data-qa']) {
      addCssCandidate(
        candidates,
        seen,
        `[${attribute}="${escapeAttributeValue(element.getAttribute(attribute) ?? '')}"]`,
        element.hasAttribute(attribute),
      );
    }

    for (const attribute of ['aria-label', 'name']) {
      addCssCandidate(
        candidates,
        seen,
        `${tagName}[${attribute}="${escapeAttributeValue(element.getAttribute(attribute) ?? '')}"]`,
        element.hasAttribute(attribute),
      );
    }

    if (tagName === 'a' && element.hasAttribute('href')) {
      addCssCandidate(
        candidates,
        seen,
        `a[href="${escapeAttributeValue(element.getAttribute('href') ?? '')}"]`,
        true,
      );
      addCandidate(candidates, seen, {
        kind: 'href',
        value: normalizeHrefValue(element.href),
      });
    }

    const role = getElementRole(element);
    const name = getElementName(element);

    if (role && name) {
      addCandidate(candidates, seen, {
        kind: 'role-name',
        value: `${role}\n${normalizeText(name)}`,
      });
    }

    addCandidate(candidates, seen, {
      kind: 'css',
      value: createCssPath(element),
    });
    addCandidate(candidates, seen, {
      kind: 'dom-path',
      value: createDomPath(element),
    });

    const text = normalizeText(element.textContent ?? '');

    if (text) {
      addCandidate(candidates, seen, {
        kind: 'text',
        value: text.slice(0, MAX_TEXT_LENGTH),
      });
    }

    return candidates;
  }

  function addCssCandidate(candidates, seen, selector, condition) {
    if (!condition) {
      return;
    }

    addCandidate(candidates, seen, {
      kind: 'css',
      value: selector,
    });
  }

  const MAX_SELECTOR_CANDIDATES = 24;
  const MAX_SELECTOR_CANDIDATE_VALUE_LENGTH = 512;

  function addCandidate(candidates, seen, candidate) {
    if (candidates.length >= MAX_SELECTOR_CANDIDATES) {
      return;
    }

    const value =
      typeof candidate.value === 'string'
        ? candidate.value.slice(0, MAX_SELECTOR_CANDIDATE_VALUE_LENGTH)
        : '';
    const key = `${candidate.kind}:${value}`;

    if (seen.has(key) || !value) {
      return;
    }

    candidates.push({ kind: candidate.kind, value });
    seen.add(key);
  }

  function findElementFromCandidates(candidates) {
    for (const candidate of candidates) {
      const element = findElementFromCandidate(candidate);

      if (element && isVisibleElement(element)) {
        return element;
      }
    }

    return null;
  }

  function findElementFromCandidate(candidate) {
    switch (candidate.kind) {
      case 'css':
        return querySelector(candidate.value);
      case 'href':
        return findElementByHref(candidate.value);
      case 'dom-path':
        return findElementByDomPath(candidate.value);
      case 'role-name':
        return findElementByRoleName(candidate.value);
      case 'text':
        return findElementByText(candidate.value);
      default:
        return null;
    }
  }

  function querySelector(selector) {
    try {
      for (const element of document.querySelectorAll(selector)) {
        if (isVisibleElement(element)) {
          return element;
        }
      }

      return null;
    } catch {
      return null;
    }
  }

  function findElementByHref(value) {
    if (!value) {
      return null;
    }

    for (const element of document.querySelectorAll('a[href]')) {
      if (normalizeHrefValue(element.href) === value && isVisibleElement(element)) {
        return element;
      }
    }

    return null;
  }

  function findElementByRoleName(value) {
    const [role, name] = value.split('\n');

    if (!role || !name) {
      return null;
    }

    for (const element of getInteractiveElements()) {
      if (
        isVisibleElement(element) &&
        getElementRole(element) === role &&
        normalizeText(getElementName(element)) === name
      ) {
        return element;
      }
    }

    return null;
  }

  function findElementByText(value) {
    for (const element of getInteractiveElements()) {
      const text = normalizeText(element.textContent ?? '');

      if (isVisibleElement(element) && (text === value || text.startsWith(value))) {
        return element;
      }
    }

    return null;
  }

  function getInteractiveElements() {
    return document.querySelectorAll(
      'a[href], button, input, select, textarea, summary, [role], [onclick], [tabindex]',
    );
  }

  function getSelectorTarget(target) {
    if (!(target instanceof Element)) {
      return null;
    }

    return getInteractiveTarget(target) ?? target;
  }

  function getInteractiveTarget(target) {
    if (!(target instanceof Element)) {
      return null;
    }

    return target.closest(
      'a[href], button, input, select, textarea, summary, [role], [onclick], [tabindex]',
    );
  }

  function getTrackedLinkNavigationUrl(event) {
    if (
      event.button !== 0 ||
      event.altKey ||
      event.ctrlKey ||
      event.metaKey ||
      event.shiftKey ||
      event.defaultPrevented ||
      !(event.target instanceof Element)
    ) {
      return null;
    }

    const link = event.target.closest('a[href]');

    if (!(link instanceof HTMLAnchorElement) || !link.href || link.hasAttribute('download')) {
      return null;
    }

    const target = link.getAttribute('target');

    if (target && target.toLowerCase() !== '_self') {
      return null;
    }

    if (link.protocol !== 'http:' && link.protocol !== 'https:') {
      return null;
    }

    if (isSameDocumentLink(link)) {
      return null;
    }

    return link.href;
  }

  function isSameDocumentLink(link) {
    try {
      const targetUrl = new URL(link.href);
      const currentUrl = new URL(window.location.href);

      return (
        targetUrl.origin === currentUrl.origin &&
        targetUrl.pathname === currentUrl.pathname &&
        targetUrl.search === currentUrl.search
      );
    } catch {
      return false;
    }
  }

  function getFormTarget(target) {
    if (!(target instanceof Element)) {
      return null;
    }

    return target.closest(
      'input, textarea, select, [contenteditable=""], [contenteditable="true"]',
    );
  }

  function isFormElement(element) {
    return (
      element instanceof HTMLInputElement ||
      element instanceof HTMLTextAreaElement ||
      element instanceof HTMLSelectElement ||
      element.isContentEditable
    );
  }

  function isTextEntryFormElement(element) {
    if (element instanceof HTMLTextAreaElement || element.isContentEditable) {
      return true;
    }

    if (!(element instanceof HTMLInputElement)) {
      return false;
    }

    return ![
      'button',
      'checkbox',
      'color',
      'file',
      'hidden',
      'image',
      'radio',
      'range',
      'reset',
      'submit',
    ].includes(element.type);
  }

  const SENSITIVE_AUTOCOMPLETE_TOKENS = new Set([
    'current-password',
    'new-password',
    'one-time-code',
  ]);
  const MAX_FORM_VALUE_LENGTH = 8192;

  function isSensitiveFormElement(element) {
    if (!(element instanceof Element)) {
      return false;
    }

    if (element instanceof HTMLInputElement && element.type.toLowerCase() === 'password') {
      return true;
    }

    const autocomplete = element.getAttribute('autocomplete');
    if (typeof autocomplete === 'string' && autocomplete.trim()) {
      const tokens = autocomplete.toLowerCase().trim().split(/\s+/);
      for (const token of tokens) {
        if (SENSITIVE_AUTOCOMPLETE_TOKENS.has(token) || token.startsWith('cc-')) {
          return true;
        }
      }
    }

    return false;
  }

  function getFormState(element) {
    if (isSensitiveFormElement(element)) {
      return null;
    }

    if (element instanceof HTMLInputElement) {
      if (element.type === 'checkbox' || element.type === 'radio') {
        return {
          kind: 'checked',
          checked: element.checked,
        };
      }

      return {
        kind: 'value',
        value: element.value.slice(0, MAX_FORM_VALUE_LENGTH),
        selectionStart: element.selectionStart,
        selectionEnd: element.selectionEnd,
      };
    }

    if (element instanceof HTMLTextAreaElement) {
      return {
        kind: 'value',
        value: element.value.slice(0, MAX_FORM_VALUE_LENGTH),
        selectionStart: element.selectionStart,
        selectionEnd: element.selectionEnd,
      };
    }

    if (element instanceof HTMLSelectElement) {
      return {
        kind: 'select',
        values: [...element.selectedOptions]
          .slice(0, 128)
          .map((option) => option.value.slice(0, MAX_SELECTOR_CANDIDATE_VALUE_LENGTH)),
      };
    }

    if (element.isContentEditable) {
      return {
        kind: 'contenteditable',
        value: (element.textContent ?? '').slice(0, MAX_FORM_VALUE_LENGTH),
      };
    }

    return null;
  }

  function applyFormState(element, formState) {
    switch (formState.kind) {
      case 'checked':
        if (element instanceof HTMLInputElement) {
          element.checked = Boolean(formState.checked);
          dispatchInputEvents(element);
        }
        break;
      case 'value':
        if (element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement) {
          setNativeValue(element, String(formState.value ?? ''));

          if (
            typeof formState.selectionStart === 'number' &&
            typeof formState.selectionEnd === 'number'
          ) {
            element.setSelectionRange(formState.selectionStart, formState.selectionEnd);
          }

          dispatchInputEvents(element);
        }
        break;
      case 'select':
        if (element instanceof HTMLSelectElement && Array.isArray(formState.values)) {
          const values = new Set(formState.values.map(String));

          for (const option of element.options) {
            option.selected = values.has(option.value);
          }

          dispatchInputEvents(element);
        }
        break;
      case 'contenteditable':
        if (element.isContentEditable) {
          element.textContent = String(formState.value ?? '');
          dispatchInputEvents(element);
        }
        break;
      default:
        break;
    }
  }

  function setNativeValue(element, value) {
    const prototype = Object.getPrototypeOf(element);
    const descriptor = Object.getOwnPropertyDescriptor(prototype, 'value');

    if (descriptor?.set) {
      descriptor.set.call(element, value);
    } else {
      element.value = value;
    }
  }

  function dispatchInputEvents(element) {
    element.dispatchEvent(new Event('input', { bubbles: true }));
    element.dispatchEvent(new Event('change', { bubbles: true }));
  }

  function createKeyEventPayload(event) {
    return {
      type: event.type,
      key: event.key,
      code: event.code,
      altKey: event.altKey,
      ctrlKey: event.ctrlKey,
      metaKey: event.metaKey,
      shiftKey: event.shiftKey,
    };
  }

  function isTextEditingKey(key) {
    return key.length === 1 || key === 'Backspace' || key === 'Delete';
  }

  function createCssPath(element) {
    const parts = [];
    let current = element;

    while (
      current &&
      current.nodeType === Node.ELEMENT_NODE &&
      current !== document.documentElement
    ) {
      const tagName = current.tagName.toLowerCase();

      if (current.id) {
        parts.unshift(`${tagName}#${cssEscape(current.id)}`);
        break;
      }

      parts.unshift(`${tagName}:nth-of-type(${getElementIndex(current)})`);
      current = current.parentElement;
    }

    return parts.join(' > ');
  }

  function createDomPath(element) {
    const parts = [];
    let current = element;

    while (current && current !== document.body && current !== document.documentElement) {
      parts.unshift(`${current.tagName.toLowerCase()}:${getElementIndex(current)}`);
      current = current.parentElement;
    }

    return parts.join('/');
  }

  function findElementByDomPath(path) {
    if (!path) {
      return null;
    }

    let current = document.body;

    for (const part of path.split('/')) {
      const [tagName, rawIndex] = part.split(':');
      const index = Number(rawIndex);

      if (!current || !tagName || !Number.isInteger(index) || index < 1) {
        return null;
      }

      current = getElementChildByTagIndex(current, tagName, index);
    }

    return current;
  }

  function getElementChildByTagIndex(parent, tagName, index) {
    let currentIndex = 0;

    for (const child of parent.children) {
      if (child.tagName.toLowerCase() === tagName) {
        currentIndex += 1;
      }

      if (currentIndex === index) {
        return child;
      }
    }

    return null;
  }

  function getElementIndex(element) {
    let index = 1;
    let previous = element.previousElementSibling;

    while (previous) {
      if (previous.tagName === element.tagName) {
        index += 1;
      }

      previous = previous.previousElementSibling;
    }

    return index;
  }

  function getElementRole(element) {
    const explicitRole = element.getAttribute('role');

    if (explicitRole) {
      return explicitRole.split(/\s+/)[0] ?? '';
    }

    const tagName = element.tagName.toLowerCase();

    if (tagName === 'button' || (tagName === 'input' && isButtonInput(element))) {
      return 'button';
    }

    if (tagName === 'a' && element.hasAttribute('href')) {
      return 'link';
    }

    if (tagName === 'select') {
      return 'combobox';
    }

    if (tagName === 'textarea') {
      return 'textbox';
    }

    if (tagName === 'input') {
      return getInputRole(element);
    }

    return '';
  }

  function getInputRole(element) {
    const inputType = element.getAttribute('type')?.toLowerCase() ?? 'text';

    switch (inputType) {
      case 'checkbox':
        return 'checkbox';
      case 'radio':
        return 'radio';
      case 'range':
        return 'slider';
      case 'search':
      case 'email':
      case 'password':
      case 'tel':
      case 'text':
      case 'url':
        return 'textbox';
      default:
        return '';
    }
  }

  function isButtonInput(element) {
    const inputType = element.getAttribute('type')?.toLowerCase();
    return inputType === 'button' || inputType === 'submit' || inputType === 'reset';
  }

  function getElementName(element) {
    return (
      element.getAttribute('aria-label') ??
      element.getAttribute('alt') ??
      element.getAttribute('title') ??
      element.getAttribute('value') ??
      element.textContent ??
      ''
    );
  }

  function isVisibleElement(element) {
    const style = window.getComputedStyle(element);
    return (
      style.display !== 'none' &&
      style.visibility !== 'hidden' &&
      Number(style.opacity) !== 0 &&
      element.getClientRects().length > 0
    );
  }

  function dispatchMouseEvent(target, type, clientX, clientY) {
    target.dispatchEvent(
      new MouseEvent(type, {
        bubbles: true,
        cancelable: true,
        clientX,
        clientY,
        view: window,
      }),
    );
  }

  function dispatchClickEvent(target, clientX, clientY) {
    if (typeof target.click === 'function') {
      target.click();
      return;
    }

    dispatchMouseEvent(target, 'click', clientX, clientY);
  }

  function dispatchPointerEvent(target, type, clientX, clientY) {
    if (typeof PointerEvent !== 'function') {
      return;
    }

    target.dispatchEvent(
      new PointerEvent(type, {
        bubbles: type !== 'pointerenter',
        cancelable: true,
        clientX,
        clientY,
        isPrimary: true,
        pointerId: 1,
        pointerType: 'mouse',
        view: window,
      }),
    );
  }

  function getScrollPosition(target = getRootScrollingElement()) {
    if (target === window) {
      return {
        left: window.scrollX,
        top: window.scrollY,
      };
    }

    return {
      left: target.scrollLeft,
      top: target.scrollTop,
    };
  }

  function getHorizontalOverflowAudit() {
    const overflowPx = getRootHorizontalOverflowPx();
    const scrollbarWidth = getClassicScrollbarWidth();
    const scrollbarSuppressedOverflowPx =
      scrollbarWidth > 0 ? getRootHorizontalOverflowWithoutVerticalScrollbarPx() : overflowPx;

    return createHorizontalOverflowAuditResult(overflowPx, {
      scrollbarSuppressedOverflowPx,
      scrollbarWidth,
    });
  }

  function createHorizontalOverflowAuditResult(overflowPx, diagnostics = {}) {
    const scrollbarSuppressedOverflowPx =
      diagnostics.scrollbarSuppressedOverflowPx === undefined
        ? overflowPx
        : diagnostics.scrollbarSuppressedOverflowPx;
    const scrollbarWidth = diagnostics.scrollbarWidth ?? 0;

    return {
      status: overflowPx >= AUDIT_MIN_FAIL_OVERFLOW_PX ? 'fail' : 'pass',
      overflowPx,
      scrollbarSuppressedOverflowPx,
      scrollbarWidth,
    };
  }

  function getRootHorizontalOverflowPx() {
    const documentElement = document.documentElement;
    const body = document.body;
    const scrollingElement = getRootScrollingElement();
    const viewportWidth = Math.max(1, documentElement.clientWidth);
    const scrollWidth = Math.max(
      documentElement.scrollWidth,
      body?.scrollWidth ?? 0,
      scrollingElement.scrollWidth,
    );
    const rootClientWidth = Math.max(1, documentElement.clientWidth, scrollingElement.clientWidth);
    const candidateOverflows = canRootScrollHorizontally(documentElement, body, scrollingElement)
      ? [
          scrollWidth - viewportWidth,
          scrollWidth - rootClientWidth,
          documentElement.scrollWidth - documentElement.clientWidth,
          scrollingElement.scrollWidth - scrollingElement.clientWidth,
          body ? body.scrollWidth - body.clientWidth : 0,
          getRootGeometryHorizontalOverflowPx(viewportWidth),
        ]
      : [0];

    return normalizeAuditOverflowPx(Math.max(...candidateOverflows));
  }

  function getRootGeometryHorizontalOverflowPx(viewportWidth) {
    if (!document.body) {
      return 0;
    }

    let maxOverflowPx = 0;
    const viewportLeft = window.scrollX;
    const viewportRight = viewportLeft + viewportWidth;

    for (const element of document.body.querySelectorAll('*')) {
      if (
        !(element instanceof HTMLElement) ||
        !isVisibleElement(element) ||
        !canContributeToRootHorizontalOverflow(element)
      ) {
        continue;
      }

      const rect = element.getBoundingClientRect();

      if (!doesElementIntersectViewportVertically(rect)) {
        continue;
      }

      const absoluteLeft = rect.left + window.scrollX;
      const absoluteRight = absoluteLeft + rect.width;
      maxOverflowPx = Math.max(
        maxOverflowPx,
        absoluteRight - viewportRight,
        viewportLeft - absoluteLeft,
      );
    }

    return maxOverflowPx;
  }

  function getRootHorizontalOverflowWithoutVerticalScrollbarPx() {
    const documentElement = document.documentElement;
    const body = document.body;
    const previousDocumentOverflowY = documentElement.style.overflowY;
    const previousBodyOverflowY = body?.style.overflowY;

    try {
      documentElement.style.overflowY = 'hidden';

      if (body) {
        body.style.overflowY = 'hidden';
      }

      return getRootHorizontalOverflowPx();
    } finally {
      documentElement.style.overflowY = previousDocumentOverflowY;

      if (body) {
        body.style.overflowY = previousBodyOverflowY ?? '';
      }
    }
  }

  function getClassicScrollbarWidth() {
    return Math.max(0, window.innerWidth - document.documentElement.clientWidth);
  }

  function canRootScrollHorizontally(documentElement, body, scrollingElement) {
    const scrollRange = Math.max(
      documentElement.scrollWidth - documentElement.clientWidth,
      scrollingElement.scrollWidth - scrollingElement.clientWidth,
      body ? body.scrollWidth - body.clientWidth : 0,
    );

    if (scrollRange <= AUDIT_SUBPIXEL_EPSILON_PX) {
      return false;
    }

    const rootElements = [documentElement, body, scrollingElement].filter(
      (element, index, elements) => element && elements.indexOf(element) === index,
    );

    return rootElements.every((element) =>
      isRootHorizontalOverflowScrollable(window.getComputedStyle(element).overflowX),
    );
  }

  function isRootHorizontalOverflowScrollable(value) {
    return value !== 'hidden' && value !== 'clip';
  }

  function doesElementIntersectViewportVertically(rect) {
    return rect.bottom > 0 && rect.top < window.innerHeight;
  }

  function normalizeAuditOverflowPx(overflowPx) {
    if (overflowPx <= AUDIT_SUBPIXEL_EPSILON_PX) {
      return 0;
    }

    return Math.max(AUDIT_MIN_FAIL_OVERFLOW_PX, Math.ceil(overflowPx));
  }

  function canContributeToRootHorizontalOverflow(element) {
    if (window.getComputedStyle(element).position === 'fixed') {
      return false;
    }

    let current = element.parentElement;

    while (current && current !== document.body && current !== document.documentElement) {
      if (window.getComputedStyle(current).overflowX !== 'visible') {
        return false;
      }

      current = current.parentElement;
    }

    return true;
  }

  function getScrollEventTarget(event) {
    const target = event.target;

    if (target instanceof Element && canScrollElement(target)) {
      return target;
    }

    return getRootScrollingElement();
  }

  function getScrollIntentTarget(target) {
    if (!(target instanceof Element)) {
      return getRootScrollingElement();
    }

    return getClosestScrollableElement(target) ?? getRootScrollingElement();
  }

  function getScrollReplayTarget() {
    const root = getRootScrollingElement();

    if (canScrollRoot(root)) {
      return root;
    }

    const scrollableElements = [...document.querySelectorAll('*')]
      .filter((element) => element instanceof HTMLElement && canScrollElement(element))
      .sort((left, right) => getVisibleArea(right) - getVisibleArea(left));

    return scrollableElements[0] ?? root;
  }

  function getClosestScrollableElement(element) {
    let current = element;

    while (current && current !== document.documentElement) {
      if (canScrollElement(current)) {
        return current;
      }

      current = current.parentElement;
    }

    return null;
  }

  function getRootScrollingElement() {
    return document.scrollingElement ?? document.documentElement;
  }

  function scrollElementToProgress(target, progress) {
    const left = getScrollTargetPosition(target, 'x', progress);
    const top = getScrollTargetPosition(target, 'y', progress);

    if (target === window) {
      window.scrollTo({
        left,
        top,
        behavior: 'auto',
      });
      return;
    }

    target.scrollLeft = left;
    target.scrollTop = top;
  }

  function getScrollTargetPosition(target, axis, progress) {
    const range = getScrollableRange(target, axis);

    if (axis === 'x') {
      if (progress.scrollXStart) {
        return 0;
      }

      if (progress.scrollXEnd) {
        return range;
      }

      return range * progress.scrollXRatio;
    }

    if (progress.scrollYStart) {
      return 0;
    }

    if (progress.scrollYEnd) {
      return range;
    }

    return range * progress.scrollYRatio;
  }

  function getScrollProgress(target, axis) {
    const range = getScrollableRange(target, axis);

    if (range <= 0) {
      return 0;
    }

    const position = getScrollPosition(target);
    return clamp(axis === 'x' ? position.left / range : position.top / range, 0, 1);
  }

  function getScrollableRange(target, axis) {
    if (target === window) {
      const documentElement = document.documentElement;
      const body = document.body;

      if (axis === 'x') {
        return Math.max(documentElement.scrollWidth, body?.scrollWidth ?? 0) - window.innerWidth;
      }

      return Math.max(documentElement.scrollHeight, body?.scrollHeight ?? 0) - window.innerHeight;
    }

    if (axis === 'x') {
      return Math.max(target.scrollWidth - target.clientWidth, 0);
    }

    return Math.max(target.scrollHeight - target.clientHeight, 0);
  }

  function isScrollAtEdge(target, axis, edge) {
    const range = getScrollableRange(target, axis);
    const position = getScrollPosition(target);
    const value = axis === 'x' ? position.left : position.top;

    if (edge === 'start') {
      return value <= SCROLL_EDGE_EPSILON_PX;
    }

    return range - value <= SCROLL_EDGE_EPSILON_PX;
  }

  function canScrollElement(element) {
    const style = window.getComputedStyle(element);
    const canScrollY =
      element.scrollHeight > element.clientHeight + 1 && isScrollableOverflow(style.overflowY);
    const canScrollX =
      element.scrollWidth > element.clientWidth + 1 && isScrollableOverflow(style.overflowX);

    return (canScrollY || canScrollX) && isVisibleElement(element);
  }

  function canScrollRoot(element) {
    return (
      (element.scrollHeight > element.clientHeight + 1 ||
        element.scrollWidth > element.clientWidth + 1) &&
      isVisibleElement(element)
    );
  }

  function isScrollableOverflow(value) {
    return value === 'auto' || value === 'scroll' || value === 'overlay';
  }

  function getVisibleArea(element) {
    const rect = element.getBoundingClientRect();
    const width = Math.max(0, Math.min(rect.right, window.innerWidth) - Math.max(rect.left, 0));
    const height = Math.max(0, Math.min(rect.bottom, window.innerHeight) - Math.max(rect.top, 0));

    return width * height;
  }

  function isTrackedFrame(sessionState, context) {
    return (
      sessionState.sessionId === context.sessionId &&
      sessionState.trackedFrameId === context.frameId
    );
  }

  function isSessionStatePayload(value, sessionId) {
    return (
      isRecord(value) &&
      value.sessionId === sessionId &&
      (typeof value.trackedFrameId === 'string' || value.trackedFrameId === null) &&
      typeof value.clickSyncEnabled === 'boolean' &&
      typeof value.scrollSyncEnabled === 'boolean' &&
      typeof value.auditEnabled === 'boolean' &&
      typeof value.auditRequestId === 'string'
    );
  }

  function isAppRunAuditMessage(value, sessionId) {
    return (
      isRecord(value) &&
      value.type === APP_RUN_AUDIT_MESSAGE &&
      value.sessionId === sessionId &&
      typeof value.auditRequestId === 'string'
    );
  }

  function isReplayClickPayload(value, context) {
    return (
      isRecord(value) &&
      value.sessionId === context.sessionId &&
      value.sourceFrameId !== context.frameId &&
      Array.isArray(value.candidates) &&
      value.candidates.every(isSelectorCandidate) &&
      isReplayPoint(value.point)
    );
  }

  function isReplayFormStatePayload(value, context) {
    return (
      isRecord(value) &&
      value.sessionId === context.sessionId &&
      value.sourceFrameId !== context.frameId &&
      Array.isArray(value.candidates) &&
      value.candidates.every(isSelectorCandidate) &&
      isRecord(value.formState) &&
      typeof value.formState.kind === 'string'
    );
  }

  function isReplayKeyEventPayload(value, context) {
    return (
      isRecord(value) &&
      value.sessionId === context.sessionId &&
      value.sourceFrameId !== context.frameId &&
      Array.isArray(value.candidates) &&
      value.candidates.every(isSelectorCandidate) &&
      isRecord(value.keyEvent) &&
      typeof value.keyEvent.key === 'string'
    );
  }

  function isReplayScrollPayload(value, context) {
    return (
      isRecord(value) &&
      value.sessionId === context.sessionId &&
      value.sourceFrameId !== context.frameId &&
      typeof value.scrollXRatio === 'number' &&
      typeof value.scrollYRatio === 'number' &&
      typeof value.scrollXStart === 'boolean' &&
      typeof value.scrollXEnd === 'boolean' &&
      typeof value.scrollYStart === 'boolean' &&
      typeof value.scrollYEnd === 'boolean'
    );
  }

  function isSelectorCandidate(value) {
    return (
      isRecord(value) &&
      typeof value.kind === 'string' &&
      typeof value.value === 'string' &&
      value.value.length > 0
    );
  }

  function isReplayPoint(value) {
    return isRecord(value) && typeof value.xRatio === 'number' && typeof value.yRatio === 'number';
  }

  function normalizeText(value) {
    return value.replace(/\s+/g, ' ').trim();
  }

  function normalizeHrefValue(value) {
    try {
      const url = new URL(value, window.location.href);
      url.hash = '';

      return `${url.pathname.replace(/\/$/, '') || '/'}${url.search}`;
    } catch {
      return value.replace(/#.*$/, '').replace(/\/$/, '') || '/';
    }
  }

  function escapeAttributeValue(value) {
    return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  }

  function cssEscape(value) {
    if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') {
      return CSS.escape(value);
    }

    return value.replace(/[^a-zA-Z0-9_-]/g, '\\$&');
  }

  function clamp(value, min, max) {
    return Math.min(Math.max(value, min), max);
  }

  function reinitializeFrameAgent(context, startAgent) {
    const cleanupKey = `__effectiveViewportFrameAgentCleanup:${context.sessionId}:${context.frameId}`;

    if (typeof globalThis[cleanupKey] === 'function') {
      try {
        globalThis[cleanupKey]();
      } catch {
        // Previous extension contexts can be invalidated after reload.
      }
    }

    globalThis[cleanupKey] = startAgent();
  }

  function sendRuntimeMessage(message) {
    try {
      if (
        typeof chrome === 'undefined' ||
        !chrome.runtime ||
        typeof chrome.runtime.sendMessage !== 'function'
      ) {
        return;
      }

      const sendResult = chrome.runtime.sendMessage(message);

      if (sendResult && typeof sendResult.then === 'function') {
        sendResult.then(undefined, () => {});
      }
    } catch (_error) {
      // Content scripts can outlive their extension context after reload/update.
    }
  }

  function isRecord(value) {
    return Boolean(value && typeof value === 'object');
  }
})();

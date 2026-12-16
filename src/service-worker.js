/* global chrome */

import { isAllowedAppOrigin } from './app-origins.js';

const RUNTIME_APP_SYNC_STATE = 'EV_APP_SYNC_STATE';
const RUNTIME_AUDIT_RESULT = 'EV_AUDIT_RESULT';
const RUNTIME_ALLOW_BLOCKED_IFRAMES = 'EV_ALLOW_BLOCKED_IFRAMES';
const RUNTIME_PROBE_PREVIEW_URL = 'EV_PROBE_PREVIEW_URL';
const RUNTIME_CAPTURE_VISIBLE_TAB = 'EV_CAPTURE_VISIBLE_TAB';
const RUNTIME_BOARD_CLOSED = 'EV_BOARD_CLOSED';
const RUNTIME_TRACKED_NAVIGATION = 'EV_TRACKED_NAVIGATION';
const RUNTIME_FRAME_READY = 'EV_FRAME_READY';
const RUNTIME_FRAME_NAVIGATION = 'EV_FRAME_NAVIGATION';
const RUNTIME_TRACKED_LINK_NAVIGATION = 'EV_TRACKED_LINK_NAVIGATION';
const RUNTIME_TRACKED_CLICK = 'EV_TRACKED_CLICK';
const RUNTIME_TRACKED_FORM_STATE = 'EV_TRACKED_FORM_STATE';
const RUNTIME_TRACKED_KEY_EVENT = 'EV_TRACKED_KEY_EVENT';
const RUNTIME_TRACKED_SCROLL_PROGRESS = 'EV_TRACKED_SCROLL_PROGRESS';
const RUNTIME_SESSION_STATE = 'EV_SESSION_STATE';
const RUNTIME_RUN_AUDIT = 'EV_RUN_AUDIT';
const RUNTIME_REPLAY_CLICK = 'EV_REPLAY_CLICK';
const RUNTIME_REPLAY_FORM_STATE = 'EV_REPLAY_FORM_STATE';
const RUNTIME_REPLAY_KEY_EVENT = 'EV_REPLAY_KEY_EVENT';
const RUNTIME_REPLAY_SCROLL_PROGRESS = 'EV_REPLAY_SCROLL_PROGRESS';
const FRAME_AGENT_SCRIPT = 'src/frame-agent.js';
const FRAME_AGENT_INJECTION_THROTTLE_MS = 3000;
const FRAME_HEADER_RULE_ID_OFFSET = 100000;
const ALLOWED_DOMAINS_STORAGE_KEY = 'evAllowedDomainsByTab';
const TAB_SESSIONS_STORAGE_KEY = 'evTabSessionsByTab';
const REMEMBERED_DOMAINS_STORAGE_KEY = 'evRememberedPreviewDomains';
const MAX_ID_LENGTH = 128;
const MAX_URL_LENGTH = 4096;
const MAX_FRAME_IDS = 64;
const MAX_DOMAINS = 64;
const MAX_CANDIDATES = 24;
const MAX_CANDIDATE_VALUE_LENGTH = 512;
const MAX_FORM_VALUE_LENGTH = 8192;
const MAX_SELECT_VALUES = 128;
const PROBE_MAX_REDIRECTS = 8;
const PROBE_TIMEOUT_MS = 7500;
const PROBE_REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const SESSION_STATE_REBROADCAST_DELAYS_MS = [80, 250, 750, 1500, 3000, 6000];
const TRACKED_NAVIGATION_INTENT_WINDOW_MS = 30000;

const APP_ONLY_MESSAGE_TYPES = new Set([
  RUNTIME_APP_SYNC_STATE,
  RUNTIME_ALLOW_BLOCKED_IFRAMES,
  RUNTIME_PROBE_PREVIEW_URL,
  RUNTIME_CAPTURE_VISIBLE_TAB,
  RUNTIME_BOARD_CLOSED,
]);

const tabSessions = new Map();
const tabAllowedDomainsCache = new Map();
let sessionStorageWriteChain = Promise.resolve();

function getSenderOrigin(sender) {
  if (typeof sender.origin === 'string') {
    return sender.origin;
  }

  try {
    return new URL(sender.url).origin;
  } catch {
    return null;
  }
}

function isAppSender(sender) {
  if (sender.frameId !== 0 || sender.tab?.id === undefined) {
    return false;
  }

  // Both origin and url must agree with the allowlist when present.
  const origin = getSenderOrigin(sender);
  let urlOrigin = origin;

  if (typeof sender.url === 'string') {
    try {
      urlOrigin = new URL(sender.url).origin;
    } catch {
      return false;
    }
  }

  return isAllowedAppOrigin(origin) && isAllowedAppOrigin(urlOrigin);
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  const tabId = sender.tab?.id;

  if (tabId === undefined || !isRecord(message)) {
    return;
  }

  if (APP_ONLY_MESSAGE_TYPES.has(message.type) && !isAppSender(sender)) {
    // Only the app's top frame may drive these; never answer anything else.
    sendResponse({ ok: false, error: 'Request rejected: sender is not the Effective Viewport app.' });
    return;
  }

  switch (message.type) {
    case RUNTIME_ALLOW_BLOCKED_IFRAMES:
      handleAllowBlockedIframes(tabId, message.payload)
        .then(sendResponse)
        .catch(() => sendResponse({ ok: false, error: 'Could not allow blocked iframes.' }));
      return true;
    case RUNTIME_PROBE_PREVIEW_URL:
      handleProbePreviewUrl(tabId, sender, message.payload)
        .then(sendResponse)
        .catch(() => sendResponse({ ok: false, error: 'Could not inspect this URL.' }));
      return true;
    case RUNTIME_CAPTURE_VISIBLE_TAB:
      handleVisibleTabCapture(sender, message.payload)
        .then(sendResponse)
        .catch(() => sendResponse({ ok: false, error: 'Could not capture the visible tab.' }));
      return true;
    case RUNTIME_BOARD_CLOSED:
      cleanupTabState(tabId);
      sendResponse({ ok: true });
      break;
    case RUNTIME_APP_SYNC_STATE:
      handleAppSyncState(tabId, sender, message.payload)
        .then(() => sendResponse({ ok: true }))
        .catch(() => sendResponse({ ok: false }));
      return true;
    case RUNTIME_AUDIT_RESULT:
      void handleAuditResult(tabId, sender, message.payload).catch(() => {});
      break;
    case RUNTIME_FRAME_NAVIGATION:
      void handleFrameNavigation(tabId, sender, message.payload).catch(() => {});
      break;
    case RUNTIME_FRAME_READY:
      void handleFrameReady(tabId, sender, message.payload).catch(() => {});
      break;
    case RUNTIME_TRACKED_LINK_NAVIGATION:
      void handleTrackedLinkNavigation(tabId, sender, message.payload).catch(() => {});
      break;
    case RUNTIME_TRACKED_CLICK:
      void handleTrackedClick(tabId, sender, message.payload).catch(() => {});
      break;
    case RUNTIME_TRACKED_FORM_STATE:
      void handleTrackedFormState(tabId, sender, message.payload).catch(() => {});
      break;
    case RUNTIME_TRACKED_KEY_EVENT:
      void handleTrackedKeyEvent(tabId, sender, message.payload).catch(() => {});
      break;
    case RUNTIME_TRACKED_SCROLL_PROGRESS:
      void handleTrackedScrollProgress(tabId, sender, message.payload).catch(() => {});
      break;
    default:
      break;
  }
});

chrome.tabs.onRemoved.addListener((tabId) => {
  cleanupTabState(tabId);
});

chrome.tabs.onReplaced?.addListener((_addedTabId, removedTabId) => {
  cleanupTabState(removedTabId);
});

chrome.tabs.onUpdated?.addListener((tabId, changeInfo) => {
  if (typeof changeInfo.url !== 'string') {
    return;
  }

  if (!isPreviewBoardUrl(changeInfo.url)) {
    cleanupTabState(tabId);
  }
});

function isPreviewBoardUrl(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    if (!isAllowedAppOrigin(parsed.origin)) {
      return false;
    }

    const pathname = parsed.pathname;
    return (
      pathname === '/' ||
      pathname.startsWith('/board') ||
      pathname.startsWith('/viewer') ||
      pathname.startsWith('/canvas') ||
      pathname.startsWith('/devices')
    );
  } catch {
    return false;
  }
}

function cleanupTabState(tabId) {
  tabSessions.delete(tabId);
  tabAllowedDomainsCache.delete(tabId);
  clearTabSession(tabId);
  clearTabAllowedDomains(tabId);
  removeFrameHeaderRule(tabId);
}

async function handleAppSyncState(tabId, sender, payload) {
  if (!isAppSyncPayload(payload)) {
    return;
  }

  const session = await getOrHydrateTabSession(tabId);
  const previousTrackedFrameId = session.state?.trackedFrameId ?? null;
  const previousTestUrl = session.state?.testUrl ?? null;
  const previousAuditRequestId = session.state?.auditRequestId ?? null;
  const didTestUrlChange = !areSameOptionalUrl(previousTestUrl, payload.testUrl);
  const didAuditRequestChange = previousAuditRequestId !== payload.auditRequestId;
  session.appFrameId = sender.frameId ?? 0;
  persistAppOrigin(sender.url);
  session.state = {
    sessionId: payload.sessionId,
    testUrl: payload.testUrl,
    trackedFrameId: payload.trackedFrameId,
    clickSyncEnabled: payload.clickSyncEnabled,
    scrollSyncEnabled: payload.scrollSyncEnabled,
    keySyncEnabled: payload.keySyncEnabled,
    auditEnabled: payload.auditEnabled,
    auditRequestId: payload.auditRequestId,
    frameIds: payload.frameIds,
  };

  if (previousTrackedFrameId !== payload.trackedFrameId || didTestUrlChange) {
    session.lastTrackedNavigationIntentAt = 0;
    session.pendingTrackedNavigationUrl = null;
  }

  if (
    session.pendingTrackedNavigationUrl &&
    areSameUrl(payload.testUrl, session.pendingTrackedNavigationUrl)
  ) {
    session.pendingTrackedNavigationUrl = null;
    session.lastTrackedNavigationIntentAt = 0;
  }

  await persistTabSession(tabId, session);

  broadcastSessionState(tabId, session);
  scheduleSessionStateRebroadcasts(tabId, session, didAuditRequestChange);
  if (didAuditRequestChange && session.state.auditEnabled) {
    broadcastRunAudit(tabId, session);
    scheduleRunAuditRebroadcasts(tabId, session);
  }
  ensureFrameAgentsInjected(tabId, session, didAuditRequestChange);
}

function ensureFrameAgentsInjected(tabId, session, force = false) {
  const now = Date.now();

  if (!force && now - session.lastFrameAgentInjectionAt < FRAME_AGENT_INJECTION_THROTTLE_MS) {
    return;
  }

  session.lastFrameAgentInjectionAt = now;

  chrome.scripting
    .executeScript({
      target: { tabId, allFrames: true },
      files: [FRAME_AGENT_SCRIPT],
    })
    .then(() => {
      scheduleSessionStateRebroadcasts(tabId, session, force);
      if (force && session.state?.auditEnabled) {
        scheduleRunAuditRebroadcasts(tabId, session);
      }
    })
    .catch(() => {
      // Some frames can be restricted or mid-navigation; content_scripts still cover normal loads.
    });
}

function scheduleSessionStateRebroadcasts(tabId, session, includeSlowFrames = false) {
  const delays = includeSlowFrames ? SESSION_STATE_REBROADCAST_DELAYS_MS : [80];

  for (const delay of delays) {
    globalThis.setTimeout(() => broadcastSessionState(tabId, session), delay);
  }
}

function scheduleRunAuditRebroadcasts(tabId, session) {
  for (const delay of SESSION_STATE_REBROADCAST_DELAYS_MS) {
    globalThis.setTimeout(() => broadcastRunAudit(tabId, session), delay);
  }
}

function persistAppOrigin(rawUrl) {
  if (!rawUrl) {
    return;
  }

  try {
    const origin = new URL(rawUrl).origin;

    if (!isAllowedAppOrigin(origin)) {
      return;
    }

    chrome.storage.local.set({
      effectiveViewportAppOrigin: origin,
    });
  } catch {
    // App origin is only a popup convenience; sync still works without it.
  }
}

async function handleFrameReady(tabId, sender, payload) {
  if (!isFrameReadyPayload(payload) || sender.frameId === undefined) {
    return;
  }

  const session = await getOrHydrateTabSession(tabId);
  session.frames.set(sender.frameId, {
    sessionId: payload.sessionId,
    frameKey: payload.frameId,
    url: sender.url ?? payload.url,
  });
  await persistTabSession(tabId, session);

  if (session.state?.sessionId === payload.sessionId) {
    sendToFrame(tabId, sender.frameId, {
      type: RUNTIME_SESSION_STATE,
      payload: session.state,
    });

    if (hasRecentTrackedNavigationIntent(session)) {
      maybeForwardTrackedNavigation(tabId, session, sender.frameId, payload);
    }
  }
}

async function handleFrameNavigation(tabId, sender, payload) {
  const session = await getOrHydrateTabSession(tabId);

  if (!session?.state || sender.frameId === undefined || !isFrameNavigationPayload(payload)) {
    return;
  }

  const frame = session.frames.get(sender.frameId);

  if (frame && frame.sessionId === payload.sessionId && frame.frameKey === payload.frameId) {
    frame.url = payload.url;
    await persistTabSession(tabId, session);
  }

  if (hasRecentTrackedNavigationIntent(session)) {
    maybeForwardTrackedNavigation(tabId, session, sender.frameId, payload);
  }
  maybeForwardPendingNavigationProgress(tabId, session, payload);
}

function maybeForwardTrackedNavigation(tabId, session, runtimeFrameId, payload) {
  const state = session.state;
  const frame = session.frames.get(runtimeFrameId);

  if (!state || !frame || payload.sessionId !== state.sessionId) {
    return;
  }

  if (!state.trackedFrameId || frame.frameKey !== state.trackedFrameId) {
    return;
  }

  if (areSameUrl(payload.url, state.testUrl)) {
    return;
  }

  if (!hasRecentTrackedNavigationIntent(session)) {
    return;
  }

  session.pendingTrackedNavigationUrl = payload.url;
  sendTrackedNavigation(tabId, session, payload.url, payload.sessionId, payload.frameId);
}

function maybeForwardPendingNavigationProgress(tabId, session, payload) {
  if (!session.pendingTrackedNavigationUrl || !session.state) {
    return;
  }

  if (
    areSameUrl(session.pendingTrackedNavigationUrl, session.state.testUrl) ||
    !areSameUrl(payload.url, session.pendingTrackedNavigationUrl)
  ) {
    return;
  }

  sendTrackedNavigation(
    tabId,
    session,
    session.pendingTrackedNavigationUrl,
    payload.sessionId,
    session.state.trackedFrameId ?? payload.frameId,
  );
}

function sendTrackedNavigation(tabId, session, url, sessionId, frameId) {
  sendToFrame(tabId, session.appFrameId, {
    type: RUNTIME_TRACKED_NAVIGATION,
    payload: {
      sessionId,
      frameId,
      url,
      navigatedFrameIds: getFrameKeysAtUrl(session, url),
    },
  });
}

async function handleAuditResult(tabId, sender, payload) {
  const session = await getOrHydrateTabSession(tabId);

  if (!session?.state || sender.frameId === undefined || !isAuditResultPayload(payload)) {
    return;
  }

  if (payload.sessionId !== session.state.sessionId) {
    return;
  }

  const registeredFrame = session.frames.get(sender.frameId);
  if (
    !registeredFrame ||
    registeredFrame.sessionId !== session.state.sessionId ||
    registeredFrame.frameKey !== payload.frameId ||
    !session.state.frameIds.includes(payload.frameId)
  ) {
    return;
  }

  sendToFrame(tabId, session.appFrameId, {
    type: RUNTIME_AUDIT_RESULT,
    payload,
  });
}

async function handleVisibleTabCapture(sender, payload) {
  if (!isCaptureVisibleTabPayload(payload)) {
    return { ok: false, error: 'Invalid capture request.' };
  }

  const tabId = sender.tab?.id;
  const windowId = sender.tab?.windowId;
  const session = tabId === undefined ? null : await getOrHydrateTabSession(tabId);

  if (!session?.state || session.state.sessionId !== payload.sessionId) {
    return { ok: false, error: 'Sync session is not ready yet.' };
  }

  const [activeTab] =
    windowId === undefined
      ? await chrome.tabs.query({ active: true, currentWindow: true })
      : await chrome.tabs.query({ active: true, windowId });

  if (activeTab?.id !== tabId) {
    return { ok: false, error: 'The Effective Viewport tab is not the active tab.' };
  }

  const dataUrl =
    windowId === undefined
      ? await chrome.tabs.captureVisibleTab({ format: 'png' })
      : await chrome.tabs.captureVisibleTab(windowId, { format: 'png' });
  return { ok: true, dataUrl };
}

async function handleAllowBlockedIframes(tabId, payload) {
  if (!isAllowBlockedIframesPayload(payload)) {
    return { ok: false, error: 'Invalid iframe permission request.' };
  }

  const nextDomains = new Set(getRequestDomains(payload.url));
  if (Array.isArray(payload.domains)) {
    for (const rawDomain of payload.domains) {
      if (typeof rawDomain === 'string') {
        for (const expanded of expandDomainVariants(rawDomain)) {
          nextDomains.add(expanded);
        }
      }
    }
  }

  if (nextDomains.size === 0) {
    return { ok: false, error: 'The URL could not be matched to a domain.' };
  }

  // Accumulate allowed domains for this tab so redirect chains and multiple tested sites keep working.
  const requestDomains = await applyTabAllowedDomains(tabId, nextDomains);

  if (payload.remember) {
    await addRememberedDomains(nextDomains);
  }

  return { ok: true, domains: requestDomains, remembered: Boolean(payload.remember) };
}

async function applyTabAllowedDomains(tabId, additionalDomains) {
  const existingDomains = await getTabAllowedDomains(tabId);
  const mergedDomains = new Set([...existingDomains, ...additionalDomains]);
  const requestDomains = [...mergedDomains];
  const ruleId = getFrameHeaderRuleId(tabId);

  await chrome.declarativeNetRequest.updateSessionRules({
    removeRuleIds: [ruleId],
    addRules: [
      {
        id: ruleId,
        priority: 1,
        action: {
          type: 'modifyHeaders',
          responseHeaders: [
            { header: 'X-Frame-Options', operation: 'remove' },
            { header: 'Frame-Options', operation: 'remove' },
            { header: 'Content-Security-Policy', operation: 'remove' },
            { header: 'X-Content-Security-Policy', operation: 'remove' },
          ],
        },
        condition: {
          requestDomains,
          resourceTypes: ['sub_frame'],
          tabIds: [tabId],
        },
      },
    ],
  });

  await setTabAllowedDomains(tabId, mergedDomains);
  return requestDomains;
}

async function handleProbePreviewUrl(tabId, sender, payload) {
  if (!isProbePreviewUrlPayload(payload)) {
    return { ok: false, error: 'Invalid preview probe request.' };
  }

  const embedderOrigin =
    typeof payload.embedderOrigin === 'string' && payload.embedderOrigin
      ? payload.embedderOrigin
      : getOriginFromUrl(sender.url);

  const probeResult = await probePreviewUrl(payload.url, embedderOrigin);

  if (probeResult.status === 'blocked-by-headers' && probeResult.domains.length > 0) {
    const allowedDomains = await getTabAllowedDomains(tabId);
    const allCoveredInTab = probeResult.domains.every((domain) => allowedDomains.has(domain));
    if (allCoveredInTab) {
      return {
        ok: true,
        result: {
          status: 'ok',
          finalUrl: probeResult.finalUrl,
          domains: probeResult.domains,
          httpStatus: probeResult.httpStatus,
          allowedByExtension: true,
        },
      };
    }

    const rememberedDomains = await getRememberedDomains();
    const allRemembered = probeResult.domains.every((domain) => rememberedDomains.has(domain));
    if (allRemembered) {
      // Auto-apply a tab-scoped session rule for remembered domains so normal tabs stay untouched.
      await applyTabAllowedDomains(tabId, probeResult.domains);
      return {
        ok: true,
        result: {
          status: 'ok',
          finalUrl: probeResult.finalUrl,
          domains: probeResult.domains,
          httpStatus: probeResult.httpStatus,
          allowedByExtension: true,
        },
      };
    }
  }

  return { ok: true, result: probeResult };
}

async function probePreviewUrl(rawUrl, embedderOrigin) {
  const normalized = normalizeUrlLikeInput(rawUrl);
  if (!normalized) {
    return {
      status: 'invalid-url',
      finalUrl: rawUrl,
      domains: [],
      errorDetail: 'Malformed URL.',
    };
  }

  let currentUrl;
  try {
    currentUrl = new URL(normalized);
  } catch {
    return {
      status: 'invalid-url',
      finalUrl: rawUrl,
      domains: [],
      errorDetail: 'Malformed URL.',
    };
  }

  if (currentUrl.protocol !== 'http:' && currentUrl.protocol !== 'https:') {
    return {
      status: 'invalid-url',
      finalUrl: rawUrl,
      domains: [],
      errorDetail: `Unsupported protocol: ${currentUrl.protocol}`,
    };
  }

  const domains = new Set(expandDomainVariants(currentUrl.hostname));
  const visited = new Set([currentUrl.toString()]);
  const controller = new AbortController();
  const timeoutId = globalThis.setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS);

  try {
    let response = null;

    for (let hop = 0; hop <= PROBE_MAX_REDIRECTS; hop += 1) {
      response = await fetch(currentUrl.toString(), {
        method: 'GET',
        redirect: 'manual',
        signal: controller.signal,
        headers: {
          Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        },
      });

      void response.body?.cancel?.().catch(() => {});

      if (PROBE_REDIRECT_STATUSES.has(response.status)) {
        const location = response.headers.get('location');
        if (!location) {
          break;
        }

        let nextUrl;
        try {
          nextUrl = new URL(location, currentUrl);
        } catch {
          break;
        }

        if (nextUrl.protocol !== 'http:' && nextUrl.protocol !== 'https:') {
          return {
            status: 'invalid-url',
            finalUrl: nextUrl.toString(),
            domains: [...domains],
            errorDetail: `Redirected to unsupported protocol: ${nextUrl.protocol}`,
          };
        }

        for (const domain of expandDomainVariants(nextUrl.hostname)) {
          domains.add(domain);
        }

        const nextHref = nextUrl.toString();
        if (visited.has(nextHref) || hop === PROBE_MAX_REDIRECTS) {
          return {
            status: 'redirect-loop',
            finalUrl: nextHref,
            domains: [...domains],
            httpStatus: response.status,
            errorDetail: 'Too many redirects or circular redirect detected.',
          };
        }

        visited.add(nextHref);
        currentUrl = nextUrl;
        continue;
      }

      break;
    }

    if (!response) {
      return {
        status: 'unreachable',
        finalUrl: currentUrl.toString(),
        domains: [...domains],
        errorDetail: 'No response received.',
      };
    }

    const targetOrigin = currentUrl.origin;
    const cspHeader = response.headers.get('content-security-policy');
    const cspCheck = parseFrameAncestorsPolicy(cspHeader, embedderOrigin, targetOrigin);

    if (cspCheck.blocked) {
      return {
        status: 'blocked-by-headers',
        finalUrl: currentUrl.toString(),
        domains: [...domains],
        httpStatus: response.status,
        blockReason: 'csp-frame-ancestors',
        headerName: 'Content-Security-Policy',
        headerValue: cspCheck.directive ?? cspHeader ?? undefined,
      };
    }

    const xfoHeader =
      response.headers.get('x-frame-options') ?? response.headers.get('frame-options');
    const xfoCheck = parseXFrameOptions(xfoHeader, embedderOrigin, targetOrigin);

    if (xfoCheck.blocked) {
      return {
        status: 'blocked-by-headers',
        finalUrl: currentUrl.toString(),
        domains: [...domains],
        httpStatus: response.status,
        blockReason: 'x-frame-options',
        headerName: 'X-Frame-Options',
        headerValue: xfoCheck.value ?? xfoHeader ?? undefined,
      };
    }

    return {
      status: 'ok',
      finalUrl: currentUrl.toString(),
      domains: [...domains],
      httpStatus: response.status,
    };
  } catch (error) {
    if (controller.signal.aborted || (error instanceof Error && error.name === 'AbortError')) {
      return {
        status: 'timeout',
        finalUrl: currentUrl.toString(),
        domains: [...domains],
        errorDetail: `Timed out after ${Math.round(PROBE_TIMEOUT_MS / 1000)}s.`,
      };
    }

    return {
      status: 'unreachable',
      finalUrl: currentUrl.toString(),
      domains: [...domains],
      errorDetail: error instanceof Error ? error.message : 'Network error.',
    };
  } finally {
    globalThis.clearTimeout(timeoutId);
  }
}

function parseXFrameOptions(headerValue, embedderOrigin, targetOrigin) {
  if (!headerValue) {
    return { blocked: false, value: null };
  }

  const rawTokens = headerValue
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean);

  for (const raw of rawTokens) {
    const upper = raw.toUpperCase();
    if (upper === 'DENY') {
      return { blocked: true, value: raw };
    }
    if (upper === 'SAMEORIGIN') {
      if (
        !embedderOrigin ||
        !targetOrigin ||
        embedderOrigin.toLowerCase() !== targetOrigin.toLowerCase()
      ) {
        return { blocked: true, value: raw };
      }
      continue;
    }
    if (upper.startsWith('ALLOW-FROM')) {
      const allowed = raw.slice('ALLOW-FROM'.length).trim();
      try {
        const allowedOrigin = new URL(allowed).origin.toLowerCase();
        if (!embedderOrigin || embedderOrigin.toLowerCase() !== allowedOrigin) {
          return { blocked: true, value: raw };
        }
      } catch {
        return { blocked: true, value: raw };
      }
    }
  }

  return { blocked: false, value: null };
}

function parseFrameAncestorsPolicy(cspHeader, embedderOrigin, targetOrigin) {
  if (!cspHeader) {
    return { blocked: false, directive: null };
  }

  const policies = cspHeader.split(',');
  for (const policy of policies) {
    const directives = policy.split(';');
    for (const rawDirective of directives) {
      const trimmed = rawDirective.trim();
      if (!/^frame-ancestors(?:\s|$)/i.test(trimmed)) {
        continue;
      }

      const sources = trimmed
        .slice('frame-ancestors'.length)
        .trim()
        .split(/\s+/)
        .filter(Boolean);

      if (sources.length === 0) {
        return { blocked: true, directive: trimmed };
      }

      const allowed = sources.some((source) =>
        matchesCspSource(source, embedderOrigin, targetOrigin),
      );
      if (!allowed) {
        return { blocked: true, directive: trimmed };
      }
    }
  }

  return { blocked: false, directive: null };
}

function matchesCspSource(source, embedderOrigin, targetOrigin) {
  const lower = source.toLowerCase();
  if (lower === "'none'") {
    return false;
  }
  if (lower === '*') {
    return true;
  }
  if (lower === "'self'") {
    return Boolean(
      embedderOrigin &&
        targetOrigin &&
        embedderOrigin.toLowerCase() === targetOrigin.toLowerCase(),
    );
  }
  if (!embedderOrigin) {
    return false;
  }

  let embedder;
  try {
    embedder = new URL(embedderOrigin);
  } catch {
    return false;
  }

  if (/^[a-z][a-z0-9+.-]*:$/.test(lower)) {
    return embedder.protocol.toLowerCase() === lower;
  }

  const hasScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(lower);
  const candidate = hasScheme ? lower : `${embedder.protocol}//${lower}`;

  if (candidate.includes('*.')) {
    const match = candidate.match(/^([a-z][a-z0-9+.-]*:)\/\/\*\.([^/:]+)(?::(\d+|\*))?/i);
    if (!match) {
      return false;
    }
    const [, scheme, baseHost, port] = match;
    if (hasScheme && embedder.protocol.toLowerCase() !== scheme.toLowerCase()) {
      return false;
    }
    if (!embedder.hostname.toLowerCase().endsWith(`.${baseHost.toLowerCase()}`)) {
      return false;
    }
    if (port && port !== '*') {
      const embedPort = embedder.port || (embedder.protocol === 'https:' ? '443' : '80');
      return embedPort === port;
    }
    return true;
  }

  try {
    const parsedSource = new URL(candidate);
    if (hasScheme && parsedSource.protocol !== embedder.protocol) {
      return false;
    }
    if (parsedSource.hostname.toLowerCase() !== embedder.hostname.toLowerCase()) {
      return false;
    }
    if (parsedSource.port) {
      const embedPort = embedder.port || (embedder.protocol === 'https:' ? '443' : '80');
      return embedPort === parsedSource.port;
    }
    return true;
  } catch {
    return false;
  }
}

async function getTabAllowedDomains(tabId) {
  const cached = tabAllowedDomainsCache.get(tabId);
  if (cached) {
    return new Set(cached);
  }

  try {
    const stored = await chrome.storage.session?.get?.(ALLOWED_DOMAINS_STORAGE_KEY);
    const byTab = stored?.[ALLOWED_DOMAINS_STORAGE_KEY];
    const list = Array.isArray(byTab?.[String(tabId)]) ? byTab[String(tabId)] : [];
    const domains = new Set(list.filter((entry) => typeof entry === 'string'));
    tabAllowedDomainsCache.set(tabId, domains);
    return new Set(domains);
  } catch {
    return new Set();
  }
}

async function setTabAllowedDomains(tabId, domains) {
  const copy = new Set(domains);
  tabAllowedDomainsCache.set(tabId, copy);

  try {
    const stored = await chrome.storage.session?.get?.(ALLOWED_DOMAINS_STORAGE_KEY);
    const byTab = isRecord(stored?.[ALLOWED_DOMAINS_STORAGE_KEY])
      ? { ...stored[ALLOWED_DOMAINS_STORAGE_KEY] }
      : {};
    byTab[String(tabId)] = [...copy];
    await chrome.storage.session?.set?.({ [ALLOWED_DOMAINS_STORAGE_KEY]: byTab });
  } catch {
    // Session storage is a persistence enhancement; in-memory cache still works.
  }
}

function enqueueSessionStorageUpdate(task) {
  sessionStorageWriteChain = sessionStorageWriteChain.then(task, task).catch(() => {});
  return sessionStorageWriteChain;
}

async function persistTabSession(tabId, session) {
  const snapshot = {
    appFrameId: session.appFrameId ?? 0,
    state: session.state,
    frames: [...session.frames.entries()].slice(-MAX_FRAME_IDS),
  };

  await enqueueSessionStorageUpdate(async () => {
    const stored = await chrome.storage.session?.get?.(TAB_SESSIONS_STORAGE_KEY);
    const byTab = isRecord(stored?.[TAB_SESSIONS_STORAGE_KEY])
      ? { ...stored[TAB_SESSIONS_STORAGE_KEY] }
      : {};
    byTab[String(tabId)] = snapshot;
    await chrome.storage.session?.set?.({ [TAB_SESSIONS_STORAGE_KEY]: byTab });
  });
}

function clearTabSession(tabId) {
  void enqueueSessionStorageUpdate(async () => {
    const stored = await chrome.storage.session?.get?.(TAB_SESSIONS_STORAGE_KEY);
    if (!isRecord(stored?.[TAB_SESSIONS_STORAGE_KEY])) {
      return;
    }
    const byTab = { ...stored[TAB_SESSIONS_STORAGE_KEY] };
    delete byTab[String(tabId)];
    await chrome.storage.session?.set?.({ [TAB_SESSIONS_STORAGE_KEY]: byTab });
  });
}

async function getOrHydrateTabSession(tabId) {
  const existing = tabSessions.get(tabId);
  if (existing && (existing.state || existing.hydrated)) {
    return existing;
  }

  const session = getTabSession(tabId);
  if (session.hydrated) {
    return session;
  }

  try {
    const stored = await chrome.storage.session?.get?.(TAB_SESSIONS_STORAGE_KEY);
    const entry = stored?.[TAB_SESSIONS_STORAGE_KEY]?.[String(tabId)];
    if (isRecord(entry)) {
      if (typeof entry.appFrameId === 'number') {
        session.appFrameId = entry.appFrameId;
      }
      if (!session.state && isRecord(entry.state)) {
        session.state = entry.state;
      }
      if (Array.isArray(entry.frames)) {
        for (const pair of entry.frames) {
          if (
            Array.isArray(pair) &&
            typeof pair[0] === 'number' &&
            isRecord(pair[1]) &&
            !session.frames.has(pair[0])
          ) {
            session.frames.set(pair[0], pair[1]);
          }
        }
      }
    }
  } catch {
    // Non-fatal: continue with in-memory session.
  }

  session.hydrated = true;
  return session;
}

function clearTabAllowedDomains(tabId) {
  chrome.storage.session
    ?.get?.(ALLOWED_DOMAINS_STORAGE_KEY)
    .then((stored) => {
      if (!isRecord(stored?.[ALLOWED_DOMAINS_STORAGE_KEY])) {
        return;
      }
      const byTab = { ...stored[ALLOWED_DOMAINS_STORAGE_KEY] };
      delete byTab[String(tabId)];
      return chrome.storage.session?.set?.({ [ALLOWED_DOMAINS_STORAGE_KEY]: byTab });
    })
    .catch(() => {});
}

async function getRememberedDomains() {
  try {
    const stored = await chrome.storage.local?.get?.(REMEMBERED_DOMAINS_STORAGE_KEY);
    const list = Array.isArray(stored?.[REMEMBERED_DOMAINS_STORAGE_KEY])
      ? stored[REMEMBERED_DOMAINS_STORAGE_KEY]
      : [];
    return new Set(list.filter((entry) => typeof entry === 'string'));
  } catch {
    return new Set();
  }
}

async function addRememberedDomains(domains) {
  try {
    const existing = await getRememberedDomains();
    for (const domain of domains) {
      existing.add(domain);
    }
    await chrome.storage.local?.set?.({
      [REMEMBERED_DOMAINS_STORAGE_KEY]: [...existing],
    });
  } catch {
    // Non-fatal: tab-scoped allow still succeeded.
  }
}

function getOriginFromUrl(rawUrl) {
  if (!rawUrl) {
    return undefined;
  }
  try {
    return new URL(rawUrl).origin;
  } catch {
    return undefined;
  }
}

function expandDomainVariants(rawHostname) {
  const hostname = String(rawHostname).trim().toLowerCase().replace(/\.$/, '');
  if (!hostname) {
    return [];
  }
  const domains = new Set([hostname]);
  const isIp = /^\d{1,3}(?:\.\d{1,3}){3}$/.test(hostname) || hostname.includes(':');
  if (hostname.startsWith('www.')) {
    domains.add(hostname.slice(4));
  } else if (hostname.includes('.') && !isIp) {
    domains.add(`www.${hostname}`);
  }
  return [...domains];
}

function isBoundedString(value, maxLength) {
  return typeof value === 'string' && value.length <= maxLength;
}

function isCaptureVisibleTabPayload(value) {
  return (
    isRecord(value) &&
    isBoundedString(value.sessionId, MAX_ID_LENGTH) &&
    isBoundedString(value.requestId, MAX_ID_LENGTH)
  );
}

function isAllowBlockedIframesPayload(value) {
  return (
    isRecord(value) &&
    isBoundedString(value.sessionId, MAX_ID_LENGTH) &&
    isBoundedString(value.requestId, MAX_ID_LENGTH) &&
    isBoundedString(value.url, MAX_URL_LENGTH) &&
    (value.remember === undefined || typeof value.remember === 'boolean') &&
    (value.domains === undefined ||
      (Array.isArray(value.domains) &&
        value.domains.length <= MAX_DOMAINS &&
        value.domains.every((domain) => isBoundedString(domain, 255))))
  );
}

function isProbePreviewUrlPayload(value) {
  return (
    isRecord(value) &&
    isBoundedString(value.sessionId, MAX_ID_LENGTH) &&
    isBoundedString(value.requestId, MAX_ID_LENGTH) &&
    isBoundedString(value.url, MAX_URL_LENGTH) &&
    (value.embedderOrigin === undefined || isBoundedString(value.embedderOrigin, MAX_URL_LENGTH))
  );
}

function getFrameHeaderRuleId(tabId) {
  return FRAME_HEADER_RULE_ID_OFFSET + tabId;
}

function removeFrameHeaderRule(tabId) {
  chrome.declarativeNetRequest
    .updateSessionRules({ removeRuleIds: [getFrameHeaderRuleId(tabId)] })
    .catch(() => {});
}

function getRequestDomains(rawUrl) {
  const normalized = normalizeUrlLikeInput(rawUrl);

  if (!normalized) {
    return [];
  }

  try {
    const hostname = new URL(normalized).hostname.toLowerCase();

    if (!hostname) {
      return [];
    }

    const domains = new Set([hostname]);

    if (hostname.startsWith('www.')) {
      domains.add(hostname.slice(4));
    } else {
      domains.add(`www.${hostname}`);
    }

    return [...domains];
  } catch {
    return [];
  }
}

async function handleTrackedLinkNavigation(tabId, sender, payload) {
  const session = await getOrHydrateTabSession(tabId);

  if (
    !session?.state ||
    !isTrackedInteractionSource(session, sender, payload) ||
    !isTrackedLinkNavigationPayload(payload)
  ) {
    return;
  }

  const sourceFrame = sender.frameId === undefined ? null : session.frames.get(sender.frameId);

  if (areSameUrl(payload.url, session.state.testUrl) || areSameUrl(payload.url, sourceFrame?.url)) {
    return;
  }

  session.lastTrackedNavigationIntentAt = Date.now();
  session.pendingTrackedNavigationUrl = payload.url;
  sendTrackedNavigation(tabId, session, payload.url, payload.sessionId, payload.frameId);
}

async function handleTrackedClick(tabId, sender, payload) {
  const session = await getOrHydrateTabSession(tabId);

  if (
    !session?.state?.clickSyncEnabled ||
    !isTrackedInteractionSource(session, sender, payload) ||
    !isTrackedClickPayload(payload)
  ) {
    return;
  }

  session.lastTrackedNavigationIntentAt = Date.now();

  broadcastToSiblingFrames(tabId, session, sender.frameId, {
    type: RUNTIME_REPLAY_CLICK,
    payload: {
      sessionId: payload.sessionId,
      sourceFrameId: payload.frameId,
      candidates: payload.candidates,
      point: payload.point,
    },
  });
}

async function handleTrackedFormState(tabId, sender, payload) {
  const session = await getOrHydrateTabSession(tabId);

  if (
    !session?.state?.keySyncEnabled ||
    !isTrackedInteractionSource(session, sender, payload) ||
    !isTrackedFormStatePayload(payload)
  ) {
    return;
  }

  broadcastToSiblingFrames(tabId, session, sender.frameId, {
    type: RUNTIME_REPLAY_FORM_STATE,
    payload: {
      sessionId: payload.sessionId,
      sourceFrameId: payload.frameId,
      candidates: payload.candidates,
      formState: payload.formState,
    },
  });
}

async function handleTrackedKeyEvent(tabId, sender, payload) {
  const session = await getOrHydrateTabSession(tabId);

  if (
    !session?.state?.keySyncEnabled ||
    !isTrackedInteractionSource(session, sender, payload) ||
    !isTrackedKeyEventPayload(payload)
  ) {
    return;
  }

  broadcastToSiblingFrames(tabId, session, sender.frameId, {
    type: RUNTIME_REPLAY_KEY_EVENT,
    payload: {
      sessionId: payload.sessionId,
      sourceFrameId: payload.frameId,
      candidates: payload.candidates,
      keyEvent: payload.keyEvent,
    },
  });
}

async function handleTrackedScrollProgress(tabId, sender, payload) {
  const session = await getOrHydrateTabSession(tabId);

  if (
    !session?.state?.scrollSyncEnabled ||
    !isTrackedInteractionSource(session, sender, payload) ||
    !isTrackedScrollPayload(payload)
  ) {
    return;
  }

  broadcastToSiblingFrames(tabId, session, sender.frameId, {
    type: RUNTIME_REPLAY_SCROLL_PROGRESS,
    payload: {
      sessionId: payload.sessionId,
      sourceFrameId: payload.frameId,
      scrollXRatio: payload.scrollXRatio,
      scrollYRatio: payload.scrollYRatio,
      scrollXStart: payload.scrollXStart,
      scrollXEnd: payload.scrollXEnd,
      scrollYStart: payload.scrollYStart,
      scrollYEnd: payload.scrollYEnd,
    },
  });
}

function broadcastSessionState(tabId, session) {
  if (!session.state) {
    return;
  }

  for (const [frameId, frame] of session.frames) {
    if (frame.sessionId === session.state.sessionId) {
      sendToFrame(tabId, frameId, {
        type: RUNTIME_SESSION_STATE,
        payload: session.state,
      });
    }
  }
}

function broadcastRunAudit(tabId, session) {
  if (!session.state?.auditEnabled) {
    return;
  }

  for (const [frameId, frame] of session.frames) {
    if (frame.sessionId === session.state.sessionId) {
      sendToFrame(tabId, frameId, {
        type: RUNTIME_RUN_AUDIT,
        payload: session.state,
      });
    }
  }
}

function broadcastToSiblingFrames(tabId, session, sourceRuntimeFrameId, message) {
  if (!session.state) {
    return;
  }

  for (const [frameId, frame] of session.frames) {
    if (
      frameId !== sourceRuntimeFrameId &&
      frame.sessionId === session.state.sessionId &&
      frame.frameKey !== message.payload.sourceFrameId
    ) {
      sendToFrame(tabId, frameId, message);
    }
  }
}

function sendToFrame(tabId, frameId, message) {
  chrome.tabs.sendMessage(tabId, message, { frameId }, () => {
    // Frames can reload between capture and replay. Swallow that transient edge.
    void chrome.runtime.lastError;
  });
}

function getTabSession(tabId) {
  let session = tabSessions.get(tabId);

  if (!session) {
    session = {
      appFrameId: 0,
      hydrated: false,
      lastFrameAgentInjectionAt: 0,
      lastTrackedNavigationIntentAt: 0,
      pendingTrackedNavigationUrl: null,
      state: null,
      frames: new Map(),
    };
    tabSessions.set(tabId, session);
  }

  return session;
}

function hasRecentTrackedNavigationIntent(session) {
  return Date.now() - session.lastTrackedNavigationIntentAt < TRACKED_NAVIGATION_INTENT_WINDOW_MS;
}

function getFrameKeysAtUrl(session, url) {
  if (!session.state) {
    return [];
  }

  return session.state.frameIds.filter((frameKey) =>
    [...session.frames.values()].some(
      (frame) =>
        frame.sessionId === session.state.sessionId &&
        frame.frameKey === frameKey &&
        areSameUrl(frame.url, url),
    ),
  );
}

function isTrackedInteractionSource(session, sender, payload) {
  if (!session.state || !isRecord(payload) || sender.frameId === undefined) {
    return false;
  }

  const frame = session.frames.get(sender.frameId);

  return (
    Boolean(frame) &&
    frame.sessionId === session.state.sessionId &&
    frame.frameKey === session.state.trackedFrameId &&
    payload.sessionId === session.state.sessionId &&
    payload.frameId === session.state.trackedFrameId
  );
}

function isAppSyncPayload(value) {
  return (
    isRecord(value) &&
    isBoundedString(value.sessionId, MAX_ID_LENGTH) &&
    (value.testUrl === null || isBoundedString(value.testUrl, MAX_URL_LENGTH)) &&
    (value.trackedFrameId === null || isBoundedString(value.trackedFrameId, MAX_ID_LENGTH)) &&
    typeof value.clickSyncEnabled === 'boolean' &&
    typeof value.scrollSyncEnabled === 'boolean' &&
    typeof value.keySyncEnabled === 'boolean' &&
    typeof value.auditEnabled === 'boolean' &&
    isBoundedString(value.auditRequestId, MAX_ID_LENGTH) &&
    Array.isArray(value.frameIds) &&
    value.frameIds.length <= MAX_FRAME_IDS &&
    value.frameIds.every((frameId) => isBoundedString(frameId, MAX_ID_LENGTH))
  );
}

function isFrameReadyPayload(value) {
  return (
    isRecord(value) &&
    isBoundedString(value.sessionId, MAX_ID_LENGTH) &&
    isBoundedString(value.frameId, MAX_ID_LENGTH) &&
    isBoundedString(value.url, MAX_URL_LENGTH)
  );
}

function isFrameNavigationPayload(value) {
  return (
    isRecord(value) &&
    isBoundedString(value.sessionId, MAX_ID_LENGTH) &&
    isBoundedString(value.frameId, MAX_ID_LENGTH) &&
    isBoundedString(value.url, MAX_URL_LENGTH)
  );
}

function isAuditResultPayload(value) {
  return (
    isRecord(value) &&
    isBoundedString(value.sessionId, MAX_ID_LENGTH) &&
    isBoundedString(value.frameId, MAX_ID_LENGTH) &&
    value.check === 'horizontal-overflow' &&
    (value.status === 'pass' || value.status === 'fail') &&
    typeof value.overflowPx === 'number' &&
    (value.scrollbarSuppressedOverflowPx === undefined ||
      typeof value.scrollbarSuppressedOverflowPx === 'number') &&
    (value.scrollbarWidth === undefined || typeof value.scrollbarWidth === 'number') &&
    (value.auditRequestId === undefined || isBoundedString(value.auditRequestId, MAX_ID_LENGTH))
  );
}

function isTrackedClickPayload(value) {
  return (
    isRecord(value) &&
    isBoundedString(value.sessionId, MAX_ID_LENGTH) &&
    isBoundedString(value.frameId, MAX_ID_LENGTH) &&
    Array.isArray(value.candidates) &&
    value.candidates.length <= MAX_CANDIDATES &&
    value.candidates.every(isSelectorCandidate) &&
    isPointPayload(value.point)
  );
}

function isTrackedLinkNavigationPayload(value) {
  return (
    isRecord(value) &&
    isBoundedString(value.sessionId, MAX_ID_LENGTH) &&
    isBoundedString(value.frameId, MAX_ID_LENGTH) &&
    isBoundedString(value.url, MAX_URL_LENGTH)
  );
}

function isTrackedFormStatePayload(value) {
  if (
    !isRecord(value) ||
    !isBoundedString(value.sessionId, MAX_ID_LENGTH) ||
    !isBoundedString(value.frameId, MAX_ID_LENGTH) ||
    !Array.isArray(value.candidates) ||
    value.candidates.length > MAX_CANDIDATES ||
    !value.candidates.every(isSelectorCandidate) ||
    !isRecord(value.formState) ||
    typeof value.formState.kind !== 'string'
  ) {
    return false;
  }

  if (
    value.formState.value !== undefined &&
    !isBoundedString(value.formState.value, MAX_FORM_VALUE_LENGTH)
  ) {
    return false;
  }

  if (
    value.formState.values !== undefined &&
    (!Array.isArray(value.formState.values) ||
      value.formState.values.length > MAX_SELECT_VALUES ||
      !value.formState.values.every((entry) => isBoundedString(entry, MAX_CANDIDATE_VALUE_LENGTH)))
  ) {
    return false;
  }

  return true;
}

function isTrackedKeyEventPayload(value) {
  return (
    isRecord(value) &&
    isBoundedString(value.sessionId, MAX_ID_LENGTH) &&
    isBoundedString(value.frameId, MAX_ID_LENGTH) &&
    Array.isArray(value.candidates) &&
    value.candidates.length <= MAX_CANDIDATES &&
    value.candidates.every(isSelectorCandidate) &&
    isRecord(value.keyEvent) &&
    isBoundedString(value.keyEvent.type, 32) &&
    isBoundedString(value.keyEvent.key, 64)
  );
}

function isTrackedScrollPayload(value) {
  return (
    isRecord(value) &&
    isBoundedString(value.sessionId, MAX_ID_LENGTH) &&
    isBoundedString(value.frameId, MAX_ID_LENGTH) &&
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
    isBoundedString(value.kind, 64) &&
    isBoundedString(value.value, MAX_CANDIDATE_VALUE_LENGTH) &&
    value.value.length > 0
  );
}

function isPointPayload(value) {
  return (
    isRecord(value) &&
    typeof value.xRatio === 'number' &&
    typeof value.yRatio === 'number' &&
    typeof value.clientX === 'number' &&
    typeof value.clientY === 'number'
  );
}

function isRecord(value) {
  return Boolean(value && typeof value === 'object');
}

function areSameUrl(left, right) {
  if (!left || !right) {
    return false;
  }

  const leftUrl = getComparableUrl(left);
  const rightUrl = getComparableUrl(right);

  return leftUrl && rightUrl ? leftUrl === rightUrl : left === right;
}

function areSameOptionalUrl(left, right) {
  if (!left || !right) {
    return left === right;
  }

  return areSameUrl(left, right);
}

function getComparableUrl(rawUrl) {
  const normalized = normalizeUrlLikeInput(rawUrl);

  if (!normalized) {
    return null;
  }

  try {
    const url = new URL(normalized);
    const hostname = url.hostname.toLowerCase().replace(/^www\./, '');
    const port = url.port ? `:${url.port}` : '';
    const pathname = url.pathname === '/' ? '' : url.pathname;

    return `${hostname}${port}${pathname}${url.search}${url.hash}`;
  } catch {
    return null;
  }
}

function normalizeUrlLikeInput(rawUrl) {
  if (typeof rawUrl !== 'string') {
    return null;
  }

  const trimmed = rawUrl.trim();

  if (!trimmed) {
    return null;
  }

  const scheme = /^http[:/]/i.test(trimmed) && !/^https/i.test(trimmed) ? 'http' : 'https';
  const rest = trimmed.replace(/^(?:https?[:/]+)+/i, '');

  return rest ? `${scheme}://${rest}` : null;
}

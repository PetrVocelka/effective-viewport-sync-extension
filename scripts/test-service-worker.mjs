import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

const swPath = path.resolve(import.meta.dirname, '../src/service-worker.js');
const appOriginsPath = path.resolve(import.meta.dirname, '../src/app-origins.js');
const swRaw = fs.readFileSync(swPath, 'utf8');
const appOriginsSource = fs
  .readFileSync(appOriginsPath, 'utf8')
  .replace(/export\s+/g, '');
const swSource = `${appOriginsSource}\n${swRaw.replace(
  /^import\s+\{[^}]+\}\s+from\s+['"]\.\/app-origins\.js['"];?\s*$/m,
  '',
)}`;

function createHarness(fetchImpl, sharedState = {}) {
  const listeners = {
    onMessage: null,
    onRemoved: null,
    onReplaced: null,
    onUpdated: null,
  };
  const dnrRules = sharedState.dnrRules ?? new Map();
  const sessionStorage = sharedState.sessionStorage ?? {};
  const localStorage = sharedState.localStorage ?? {};
  const sentToFrames = [];

  const chromeMock = {
    runtime: {
      lastError: null,
      onMessage: {
        addListener(fn) {
          listeners.onMessage = fn;
        },
      },
    },
    tabs: {
      onRemoved: {
        addListener(fn) {
          listeners.onRemoved = fn;
        },
      },
      onReplaced: {
        addListener(fn) {
          listeners.onReplaced = fn;
        },
      },
      onUpdated: {
        addListener(fn) {
          listeners.onUpdated = fn;
        },
      },
      query: async () => [{ id: 42, active: true }],
      captureVisibleTab: async () => 'data:image/png;base64,AAAA',
      sendMessage(tabId, msg, opts, cb) {
        sentToFrames.push({ tabId, frameId: opts?.frameId, msg });
        cb?.();
      },
    },
    scripting: {
      executeScript: async () => [],
    },
    storage: {
      local: {
        get: async (key) => ({ [key]: localStorage[key] }),
        set: async (patch) => {
          Object.assign(localStorage, patch);
        },
      },
      session: {
        get: async (key) => ({ [key]: sessionStorage[key] }),
        set: async (patch) => {
          Object.assign(sessionStorage, patch);
        },
      },
    },
    declarativeNetRequest: {
      updateSessionRules: async ({ removeRuleIds = [], addRules = [] }) => {
        for (const id of removeRuleIds) {
          dnrRules.delete(id);
        }
        for (const rule of addRules) {
          dnrRules.set(rule.id, rule);
        }
      },
    },
  };

  const sandbox = {
    chrome: chromeMock,
    fetch: fetchImpl,
    URL,
    AbortController,
    Set,
    Map,
    Date,
    Array,
    Object,
    String,
    Boolean,
    Number,
    Error,
    Promise,
    globalThis: null,
    setTimeout,
    clearTimeout,
  };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(swSource, sandbox, { filename: 'service-worker.js' });

  const sendMessage = (message, sender) =>
    new Promise((resolve) => {
      const isAsync = listeners.onMessage(message, sender, resolve);
      if (!isAsync) {
        resolve(undefined);
      }
    });

  return { sendMessage, dnrRules, sessionStorage, localStorage, listeners, sentToFrames };
}

async function run() {
  // 1. Cold-start SW (no prior EV_APP_SYNC_STATE): probe + allow must still work
  const fetchImpl = async (url) => {
    if (url === 'https://short.example/') {
      return new Response('', {
        status: 302,
        headers: { location: 'https://target.example/app' },
      });
    }
    if (url === 'https://target.example/app') {
      return new Response('', {
        status: 200,
        headers: { 'x-frame-options': 'SAMEORIGIN' },
      });
    }
    if (url === 'https://loop.example/') {
      return new Response('', {
        status: 302,
        headers: { location: 'https://loop.example/' },
      });
    }
    throw new TypeError('getaddrinfo ENOTFOUND');
  };

  const shared = {
    dnrRules: new Map(),
    sessionStorage: {},
    localStorage: {},
  };
  const harness = createHarness(fetchImpl, shared);
  const sender = {
    tab: { id: 42 },
    frameId: 0,
    origin: 'https://effectiveviewport.com',
    url: 'https://effectiveviewport.com/board/',
  };
  const hostileSender = {
    tab: { id: 42 },
    frameId: 0,
    origin: 'https://evil.example',
    url: 'https://evil.example/board/',
  };

  // Hostile origin must be rejected on EV_PROBE_PREVIEW_URL and EV_ALLOW_BLOCKED_IFRAMES
  const hostileProbe = await harness.sendMessage(
    {
      type: 'EV_PROBE_PREVIEW_URL',
      payload: {
        sessionId: 'sess-evil',
        requestId: 'req-evil',
        url: 'https://short.example/',
      },
    },
    hostileSender,
  );
  assert.equal(hostileProbe.ok, false);

  // Probe blocked redirect chain from allowlisted origin
  const probe1 = await harness.sendMessage(
    {
      type: 'EV_PROBE_PREVIEW_URL',
      payload: {
        sessionId: 'sess-1',
        requestId: 'req-1',
        url: 'https://short.example/',
        embedderOrigin: 'https://effectiveviewport.com',
      },
    },
    sender,
  );
  assert.equal(probe1.ok, true);
  assert.equal(probe1.result.status, 'blocked-by-headers');
  assert.equal(probe1.result.headerValue, 'SAMEORIGIN');
  assert(probe1.result.domains.includes('short.example'));
  assert(probe1.result.domains.includes('target.example'));

  // Allow all redirect-chain domains WITHOUT prior session state (SW wake-up resilience)
  const allow1 = await harness.sendMessage(
    {
      type: 'EV_ALLOW_BLOCKED_IFRAMES',
      payload: {
        sessionId: 'sess-1',
        requestId: 'req-2',
        url: 'https://short.example/',
        domains: probe1.result.domains,
      },
    },
    sender,
  );
  assert.equal(allow1.ok, true);
  const rule = harness.dnrRules.get(100042);
  assert(rule, 'Expected DNR rule for tab 42');
  assert(rule.condition.requestDomains.includes('short.example'));
  assert(rule.condition.requestDomains.includes('target.example'));

  // Re-probing now recognizes domains are already allowed by extension
  const probe2 = await harness.sendMessage(
    {
      type: 'EV_PROBE_PREVIEW_URL',
      payload: {
        sessionId: 'sess-1',
        requestId: 'req-3',
        url: 'https://short.example/',
        embedderOrigin: 'https://effectiveviewport.com',
      },
    },
    sender,
  );
  assert.equal(probe2.ok, true);
  assert.equal(probe2.result.status, 'ok');
  assert.equal(probe2.result.allowedByExtension, true);

  // Allowing a second domain accumulates instead of wiping out the first
  const allow2 = await harness.sendMessage(
    {
      type: 'EV_ALLOW_BLOCKED_IFRAMES',
      payload: {
        sessionId: 'sess-1',
        requestId: 'req-4',
        url: 'https://second.example/',
      },
    },
    sender,
  );
  assert.equal(allow2.ok, true);
  const mergedRule = harness.dnrRules.get(100042);
  assert(mergedRule.condition.requestDomains.includes('target.example'));
  assert(mergedRule.condition.requestDomains.includes('second.example'));

  // Sync state + frame registration + MV3 SW restart rehydration
  const syncAck = await harness.sendMessage(
    {
      type: 'EV_APP_SYNC_STATE',
      payload: {
        sessionId: 'sess-1',
        testUrl: 'https://short.example/',
        trackedFrameId: 'frame-a',
        clickSyncEnabled: true,
        scrollSyncEnabled: true,
        keySyncEnabled: true,
        auditEnabled: true,
        auditRequestId: 'audit-1',
        frameIds: ['frame-a', 'frame-b'],
      },
    },
    sender,
  );
  assert.equal(syncAck.ok, true);

  await harness.sendMessage(
    {
      type: 'EV_FRAME_READY',
      payload: {
        sessionId: 'sess-1',
        frameId: 'frame-a',
        url: 'https://target.example/app',
      },
    },
    { tab: { id: 42 }, frameId: 7, url: 'https://target.example/app' },
  );
  await new Promise((r) => setTimeout(r, 15));

  // Simulate MV3 service worker restart: fresh VM instance, same chrome.storage.session
  const restarted = createHarness(fetchImpl, shared);
  const capAfterRestart = await restarted.sendMessage(
    {
      type: 'EV_CAPTURE_VISIBLE_TAB',
      payload: { sessionId: 'sess-1', requestId: 'cap-after-restart' },
    },
    sender,
  );
  assert.equal(capAfterRestart.ok, true, 'Capture must survive SW restart via chrome.storage.session');

  // Registered frame audit result survives SW restart, while unregistered frame is rejected
  await restarted.sendMessage(
    {
      type: 'EV_AUDIT_RESULT',
      payload: {
        sessionId: 'sess-1',
        frameId: 'frame-a',
        check: 'horizontal-overflow',
        status: 'fail',
        overflowPx: 24,
      },
    },
    { tab: { id: 42 }, frameId: 7, url: 'https://target.example/app' },
  );
  await restarted.sendMessage(
    {
      type: 'EV_AUDIT_RESULT',
      payload: {
        sessionId: 'sess-1',
        frameId: 'frame-a',
        check: 'horizontal-overflow',
        status: 'pass',
        overflowPx: 0,
      },
    },
    { tab: { id: 42 }, frameId: 999, url: 'https://spoof.example/' },
  );
  await new Promise((r) => setTimeout(r, 15));
  const auditMessages = restarted.sentToFrames.filter((e) => e.msg.type === 'EV_AUDIT_RESULT');
  assert.equal(auditMessages.length, 1, 'Only registered frame audit result should be forwarded');
  assert.equal(auditMessages[0].msg.payload.overflowPx, 24);

  // Redirect loop detection in extension SW
  const probeLoop = await restarted.sendMessage(
    {
      type: 'EV_PROBE_PREVIEW_URL',
      payload: {
        sessionId: 'sess-1',
        requestId: 'req-5',
        url: 'https://loop.example/',
        embedderOrigin: 'https://effectiveviewport.com',
      },
    },
    sender,
  );
  assert.equal(probeLoop.ok, true);
  assert.equal(probeLoop.result.status, 'redirect-loop');

  // Allow with remember: true persists across tabs and auto-applies DNR rule on a brand-new tab
  const allowRemember = await restarted.sendMessage(
    {
      type: 'EV_ALLOW_BLOCKED_IFRAMES',
      payload: {
        sessionId: 'sess-1',
        requestId: 'req-remember',
        url: 'https://short.example/',
        domains: probe1.result.domains,
        remember: true,
      },
    },
    sender,
  );
  assert.equal(allowRemember.ok, true);
  assert.equal(allowRemember.remembered, true);

  const newTabSender = {
    tab: { id: 99 },
    frameId: 0,
    origin: 'https://effectiveviewport.com',
    url: 'https://effectiveviewport.com/board/',
  };
  const probeInNewTab = await restarted.sendMessage(
    {
      type: 'EV_PROBE_PREVIEW_URL',
      payload: {
        sessionId: 'sess-99',
        requestId: 'req-99',
        url: 'https://short.example/',
        embedderOrigin: 'https://effectiveviewport.com',
      },
    },
    newTabSender,
  );
  assert.equal(probeInNewTab.ok, true);
  assert.equal(probeInNewTab.result.status, 'ok');
  assert.equal(probeInNewTab.result.allowedByExtension, true);
  assert(restarted.dnrRules.has(100099), 'Expected auto-applied tab-scoped DNR rule for tab 99');

  // Navigating away from board cleans up DNR rule immediately
  restarted.listeners.onUpdated(99, { url: 'https://effectiveviewport.com/privacy/' });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(restarted.dnrRules.has(100099), false, 'Navigating to /privacy/ must drop DNR rule');

  // Tab close cleans up DNR rule
  restarted.listeners.onRemoved(42);
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(restarted.dnrRules.has(100042), false);

  console.log('Extension service-worker contract tests: ALL PASSED');
}

await run();

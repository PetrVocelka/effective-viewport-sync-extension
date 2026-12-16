import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

const swPath = path.resolve(import.meta.dirname, '../src/service-worker.js');
const swSource = fs.readFileSync(swPath, 'utf8');

function createHarness(fetchImpl) {
  const listeners = {
    onMessage: null,
    onRemoved: null,
  };
  const dnrRules = new Map();
  const sessionStorage = {};
  const localStorage = {};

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
      sendMessage(_tabId, _msg, _opts, cb) {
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

  return { sendMessage, dnrRules, sessionStorage, listeners };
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

  const harness = createHarness(fetchImpl);
  const sender = { tab: { id: 42 }, frameId: 0, url: 'https://effectiveviewport.com/board/' };

  // Probe blocked redirect chain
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

  // Redirect loop detection in extension SW
  const probeLoop = await harness.sendMessage(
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
  const allowRemember = await harness.sendMessage(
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

  const newTabSender = { tab: { id: 99 }, frameId: 0, url: 'https://effectiveviewport.com/board/' };
  const probeInNewTab = await harness.sendMessage(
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
  assert(harness.dnrRules.has(100099), 'Expected auto-applied tab-scoped DNR rule for tab 99');

  // Tab close cleans up DNR rule
  harness.listeners.onRemoved(42);
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(harness.dnrRules.has(100042), false);

  console.log('Extension service-worker contract tests: ALL PASSED');
}

await run();

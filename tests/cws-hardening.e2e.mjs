// End-to-end test for CWS hardening: multi-domain DNR, navigation cleanup,
// MV3 SW restart survival, password/sensitive field exclusion, and overflow audit.
// Run: node tests/cws-hardening.e2e.mjs
// Uses Playwright from the web app repo's node_modules; installs nothing.
// Env: EV_WEB_REPO=<path> when the web app repo is not checked out next to this one.
import { createRequire } from 'node:module';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const webRepo = path.resolve(process.env.EV_WEB_REPO ?? path.join(repoRoot, '..', 'effective-viewport'));
const require = createRequire(path.join(webRepo, 'package.json'));
const { chromium } = require('playwright');

const extPath = path.resolve(process.env.EXT_DIR ?? repoRoot);

let failures = 0;
function check(name, ok, detail = '') {
  if (!ok) failures += 1;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  [${detail}]` : ''}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const BOARD_JS = `
window.__msgs = [];
window.addEventListener('message', (e) => {
  if (e.source === window && e.data && typeof e.data === 'object') window.__msgs.push(e.data);
});
const SID = 'cws-session-' + Math.random().toString(36).slice(2);
const rid = () => 'req-' + Math.random().toString(36).slice(2);
window.__sid = SID;
window.__waitFor = (pred, ms) => new Promise((resolve) => {
  const t0 = Date.now();
  const tick = () => {
    const hit = window.__msgs.find(pred);
    if (hit) return resolve(hit);
    if (Date.now() - t0 > ms) return resolve(null);
    setTimeout(tick, 25);
  };
  tick();
});
window.__syncState = (overrides = {}) => window.postMessage({
  type: 'effective-viewport:sync-state:v2',
  source: 'effective-viewport',
  sessionId: SID,
  testUrl: null,
  trackedFrameId: 'frame-1',
  clickSyncEnabled: true,
  scrollSyncEnabled: true,
  keySyncEnabled: true,
  auditEnabled: false,
  auditRequestId: 'audit-0',
  frameIds: ['frame-1', 'frame-2'],
  ...overrides,
}, window.location.origin);
window.__request = async (type, resultType, extra, ms = 5000) => {
  const requestId = rid();
  window.postMessage({ type, source: 'effective-viewport', sessionId: SID, requestId, ...extra }, window.location.origin);
  return window.__waitFor((m) => m.type === resultType && m.requestId === requestId, ms);
};
window.__addPreviewFrame = (frameId, url, width = 360, height = 280) => {
  const f = document.createElement('iframe');
  f.name = 'effective-viewport:' + encodeURIComponent(SID) + ':' + encodeURIComponent(frameId);
  f.src = url;
  f.width = width;
  f.height = height;
  f.dataset.frameId = frameId;
  document.body.appendChild(f);
  return f;
};
`;

function listen(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}

const appServer = await listen((req, res) => {
  const url = new URL(req.url, 'http://localhost');
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  if (url.pathname === '/board/') {
    return res.end(`<!doctype html><html><head><meta charset="utf-8"><script>${BOARD_JS}</script></head><body><div data-effective-viewport-canvas="true"></div><h1>Board</h1></body></html>`);
  }
  if (url.pathname === '/privacy/') {
    return res.end('<!doctype html><html><body><h1>Privacy</h1></body></html>');
  }
  if (url.pathname === '/form-target/') {
    return res.end(`<!doctype html><html><body style="margin:0;padding:12px;">
      <input id="plain" type="text" placeholder="Name" />
      <input id="pw" type="password" placeholder="Password" />
      <input id="cc" type="text" autocomplete="cc-number" placeholder="Card" />
      <input id="otp" type="text" autocomplete="one-time-code" placeholder="OTP" />
    </body></html>`);
  }
  if (url.pathname === '/overflow-target/') {
    return res.end(`<!doctype html><html><body style="margin:0;">
      <div style="width:520px;height:80px;background:#ccc;">Wide element</div>
    </body></html>`);
  }
  res.end('ok');
});

const blockedAServer = await listen((_req, res) => {
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.setHeader('X-Frame-Options', 'DENY');
  res.end('<!doctype html><html><body><h1 id="marker">blocked-a-ok</h1></body></html>');
});

const blockedBServer = await listen((_req, res) => {
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.setHeader('Content-Security-Policy', "frame-ancestors 'none'");
  res.end('<!doctype html><html><body><h1 id="marker">blocked-b-ok</h1></body></html>');
});

const appPort = appServer.address().port;
const portA = blockedAServer.address().port;
const portB = blockedBServer.address().port;

const context = await chromium.launchPersistentContext('', {
  channel: 'chromium',
  headless: true,
  args: [
    `--disable-extensions-except=${extPath}`,
    `--load-extension=${extPath}`,
    '--host-resolver-rules=MAP site-a.test 127.0.0.1, MAP site-b.test 127.0.0.1',
  ],
});

try {
  let [sw] = context.serviceWorkers();
  if (!sw) sw = await context.waitForEvent('serviceworker');

  const getRules = () => sw.evaluate(() => chrome.declarativeNetRequest.getSessionRules());

  const waitForFrameMarker = async (page, prefix, expected) => {
    for (let i = 0; i < 40; i += 1) {
      const frame = page.frames().find((f) => f.url().startsWith(prefix));
      if (frame) {
        const text = await frame
          .evaluate(() => document.getElementById('marker')?.textContent ?? null)
          .catch(() => null);
        if (text === expected) return true;
      }
      await sleep(100);
    }
    return false;
  };

  // ---------- 1. Multi-domain DNR (X-Frame-Options + CSP frame-ancestors) & nav cleanup ----------
  {
    const page = await context.newPage();
    await page.goto(`http://localhost:${appPort}/board/`);
    await page.bringToFront();

    const ready = await page.evaluate(() =>
      window.__waitFor((m) => m.type === 'effective-viewport:extension-ready', 5000),
    );
    check(
      '1: extension-ready carries protocolVersion 2 & capabilities',
      ready?.protocolVersion === 2 &&
        typeof ready?.extensionVersion === 'string' &&
        Array.isArray(ready?.capabilities) &&
        ready.capabilities.includes('sync'),
      JSON.stringify(ready),
    );

    const urlA = `http://site-a.test:${portA}/`;
    const urlB = `http://site-b.test:${portB}/`;

    const allowA = await page.evaluate(
      (url) =>
        window.__request(
          'effective-viewport:allow-blocked-iframes',
          'effective-viewport:allow-blocked-iframes-result',
          { url },
        ),
      urlA,
    );
    check('1: allow site-a (X-Frame-Options: DENY) succeeds', allowA?.ok === true);

    const allowB = await page.evaluate(
      (url) =>
        window.__request(
          'effective-viewport:allow-blocked-iframes',
          'effective-viewport:allow-blocked-iframes-result',
          { url },
        ),
      urlB,
    );
    check('1: allow site-b (CSP frame-ancestors none) succeeds', allowB?.ok === true);

    const rules = await getRules();
    const domains = rules[0]?.condition?.requestDomains ?? [];
    check(
      '1: tab DNR rule accumulates both site-a.test and site-b.test',
      rules.length === 1 && domains.includes('site-a.test') && domains.includes('site-b.test'),
      JSON.stringify(domains),
    );

    await page.evaluate(
      ({ a, b }) => {
        window.__addPreviewFrame('frame-a', a);
        window.__addPreviewFrame('frame-b', b);
      },
      { a: urlA, b: urlB },
    );
    check('1: site-a loads in iframe alongside site-b', await waitForFrameMarker(page, urlA, 'blocked-a-ok'));
    check('1: site-b loads in iframe alongside site-a', await waitForFrameMarker(page, urlB, 'blocked-b-ok'));

    // Navigating away from board must remove DNR session rule immediately
    await page.goto(`http://localhost:${appPort}/privacy/`);
    for (let i = 0; i < 20 && (await getRules()).length > 0; i += 1) await sleep(100);
    check('1: navigating board tab to /privacy/ clears DNR rule', (await getRules()).length === 0);
    await page.close();
  }

  // ---------- 2. Password & sensitive autocomplete exclusion + regular input mirroring ----------
  {
    const page = await context.newPage();
    await page.goto(`http://localhost:${appPort}/board/`);
    await page.bringToFront();
    await page.evaluate(() =>
      window.__waitFor((m) => m.type === 'effective-viewport:extension-ready', 5000),
    );

    const formUrl = `http://localhost:${appPort}/form-target/`;
    await page.evaluate((u) => {
      window.__addPreviewFrame('frame-1', u + '?f=1');
      window.__addPreviewFrame('frame-2', u + '?f=2');
    }, formUrl);
    await sleep(600);

    await page.evaluate((u) => window.__syncState({ testUrl: u }), formUrl);
    await page.evaluate(() =>
      window.__waitFor((m) => m.type === 'effective-viewport:extension-status', 5000),
    );
    await sleep(500);

    const frame1 = page.frames().find((f) => f.url().includes('?f=1'));
    const frame2 = page.frames().find((f) => f.url().includes('?f=2'));
    check('2: both form preview frames attached', Boolean(frame1 && frame2));

    // Type into plain text field — MUST mirror
    await frame1.click('#plain');
    await frame1.type('#plain', 'Hello Viewport');
    await sleep(500);
    const plainValue2 = await frame2.inputValue('#plain');
    check('2: regular text input mirrors to sibling frame', plainValue2 === 'Hello Viewport', `got=${plainValue2}`);

    // Type into password, cc-number, and one-time-code fields — MUST NOT mirror
    await frame1.click('#pw');
    await frame1.type('#pw', 'SuperSecret123!');
    await frame1.click('#cc');
    await frame1.type('#cc', '4242424242424242');
    await frame1.click('#otp');
    await frame1.type('#otp', '987654');
    await sleep(500);

    const sensitiveValues2 = await frame2.evaluate(() => ({
      pw: document.getElementById('pw').value,
      cc: document.getElementById('cc').value,
      otp: document.getElementById('otp').value,
    }));
    check(
      '2: password, cc-number, and one-time-code NEVER mirror to sibling frame',
      sensitiveValues2.pw === '' && sensitiveValues2.cc === '' && sensitiveValues2.otp === '',
      JSON.stringify(sensitiveValues2),
    );
    await page.close();
  }

  // ---------- 3. Horizontal overflow audit + MV3 SW session survival ----------
  {
    const page = await context.newPage();
    await page.goto(`http://localhost:${appPort}/board/`);
    await page.bringToFront();
    await page.evaluate(() =>
      window.__waitFor((m) => m.type === 'effective-viewport:extension-ready', 5000),
    );

    const overflowUrl = `http://localhost:${appPort}/overflow-target/`;
    await page.evaluate((u) => {
      window.__addPreviewFrame('frame-narrow', u + '?narrow', 360, 200);
      window.__addPreviewFrame('frame-wide', u + '?wide', 600, 200);
    }, overflowUrl);
    await sleep(600);

    await page.evaluate((u) => {
      window.__syncState({
        testUrl: u,
        trackedFrameId: 'frame-narrow',
        auditEnabled: true,
        auditRequestId: 'audit-run-1',
        frameIds: ['frame-narrow', 'frame-wide'],
      });
    }, overflowUrl);

    const narrowAudit = await page.evaluate(() =>
      window.__waitFor(
        (m) => m.type === 'effective-viewport:audit-result' && m.frameId === 'frame-narrow',
        6000,
      ),
    );
    const wideAudit = await page.evaluate(() =>
      window.__waitFor(
        (m) => m.type === 'effective-viewport:audit-result' && m.frameId === 'frame-wide',
        6000,
      ),
    );
    check(
      '3: narrow frame reports horizontal overflow fail',
      narrowAudit?.status === 'fail' && narrowAudit.overflowPx > 100,
      JSON.stringify(narrowAudit),
    );
    check(
      '3: wide frame reports horizontal overflow pass',
      wideAudit?.status === 'pass' && wideAudit.overflowPx === 0,
      JSON.stringify(wideAudit),
    );

    // Verify session state persisted in chrome.storage.session and capture works
    const storedSessions = await sw.evaluate(async () => {
      const res = await chrome.storage.session.get('evTabSessionsByTab');
      return res.evTabSessionsByTab;
    });
    const sessionEntries = Object.values(storedSessions ?? {});
    check(
      '3: active session & registered frames persisted in chrome.storage.session',
      sessionEntries.length > 0 && sessionEntries.some((s) => s.frames?.length >= 2),
      JSON.stringify(sessionEntries.map((s) => ({ frames: s.frames?.length }))),
    );

    const cap = await page.evaluate(() =>
      window.__request(
        'effective-viewport:capture-visible-tab',
        'effective-viewport:capture-visible-tab-result',
        {},
        6000,
      ),
    );
    check(
      '3: visible tab capture succeeds for active board tab',
      cap?.ok === true && cap.dataUrl?.startsWith('data:image/png'),
      cap ? String(cap.error ?? 'ok') : 'no response',
    );
    await page.close();
  }
} catch (e) {
  failures += 1;
  console.log(`FAIL  unexpected error: ${e.stack ?? e}`);
} finally {
  await context.close().catch(() => {});
  appServer.close();
  blockedAServer.close();
  blockedBServer.close();
}

console.log(failures === 0 ? '\nALL PASS' : `\n${failures} FAILURE(S)`);
process.exit(failures === 0 ? 0 : 1);

// End-to-end test for the app-origin gate. Run: node tests/origin-gate.e2e.mjs
// Env: EXT_DIR=<path> to test another copy of the extension (default: this repo).
// Uses Playwright from the web app repo's node_modules; installs nothing.
import { createRequire } from 'node:module';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readFileSync, writeFileSync, cpSync, mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';

const require = createRequire(
  '/Users/petrvocelka/Dev/products/effective-viewport/effective-viewport/package.json',
);
const { chromium } = require('playwright');

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const extPath = path.resolve(process.env.EXT_DIR ?? repoRoot);
const NEGATIVE_WAIT_MS = 2500;

let failures = 0;
function check(name, ok, detail = '') {
  if (!ok) failures += 1;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  [${detail}]` : ''}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- fixtures ----------
// Page-side helper: records every same-window message, and sends the real app's message shapes.
const FIXTURE_JS = `
window.__msgs = [];
window.addEventListener('message', (e) => {
  if (e.source === window && e.data && typeof e.data === 'object') window.__msgs.push(e.data);
});
const SID = 'fixture-session-' + Math.random().toString(36).slice(2);
const rid = () => 'req-' + Math.random().toString(36).slice(2);
window.__sid = SID;
window.__post = (m) => window.postMessage(m, window.location.origin);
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
window.__syncState = () => window.__post({
  type: 'effective-viewport:sync-state:v2', source: 'effective-viewport', sessionId: SID,
  testUrl: null, trackedFrameId: null, clickSyncEnabled: true, scrollSyncEnabled: true,
  keySyncEnabled: false, auditEnabled: false, auditRequestId: 'a1', frameIds: [],
});
window.__request = async (kind, extra, ms) => {
  const requestId = rid();
  const types = {
    allow: ['effective-viewport:allow-blocked-iframes', 'effective-viewport:allow-blocked-iframes-result'],
    capture: ['effective-viewport:capture-visible-tab', 'effective-viewport:capture-visible-tab-result'],
    download: ['effective-viewport:download-capture', 'effective-viewport:download-capture-result'],
  }[kind];
  window.__post({ type: types[0], source: 'effective-viewport', sessionId: SID, requestId, ...extra });
  return window.__waitFor((m) => m.type === types[1] && m.requestId === requestId, ms);
};
window.__addFrame = (url) => { const f = document.createElement('iframe'); f.src = url; f.width = 300; f.height = 200; document.body.appendChild(f); };
`;
const PNG_DATA_URL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

const boardHtml = (extraBody = '') => `<!doctype html><html><head><meta charset="utf-8"><title>fake board</title>
<script>${FIXTURE_JS}</script></head><body>
<div data-effective-viewport-canvas="true"></div><h1>fake board</h1>${extraBody}</body></html>`;

function appServerHandler(ports) {
  return (req, res) => {
    const host = (req.headers.host ?? '').split(':')[0];
    const url = new URL(req.url, 'http://x');
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    if (url.pathname === '/board/') return res.end(boardHtml());
    if (url.pathname === '/board-with-evil-frame/') {
      return res.end(
        boardHtml(`<iframe id="evil" src="http://evil.test:${ports.app}/hostile/" width="300" height="200"></iframe>`),
      );
    }
    if (url.pathname === '/hostile/') {
      // Runs inside a frame of an allowlisted board: tries every app-only message in every way.
      return res.end(`<!doctype html><html><body><div data-effective-viewport-canvas="true"></div>
<script>${FIXTURE_JS}
const attempts = () => {
  const common = { source: 'effective-viewport', sessionId: window.__sid };
  const msgs = [
    { type: 'effective-viewport:sync-state:v2', ...common, testUrl: null, trackedFrameId: null, clickSyncEnabled: true, scrollSyncEnabled: true, keySyncEnabled: true, auditEnabled: false, auditRequestId: 'x', frameIds: [] },
    { type: 'effective-viewport:allow-blocked-iframes', ...common, requestId: 'h1', url: 'http://127.0.0.1:${ports.denied}/' },
    { type: 'effective-viewport:capture-visible-tab', ...common, requestId: 'h2' },
    { type: 'effective-viewport:download-capture', ...common, requestId: 'h3', dataUrl: '${PNG_DATA_URL}', filename: 'evil.png' },
    { type: 'EV_ALLOW_BLOCKED_IFRAMES', payload: { sessionId: window.__sid, requestId: 'h4', url: 'http://127.0.0.1:${ports.denied}/' } },
    { type: 'EV_CAPTURE_VISIBLE_TAB', payload: { sessionId: window.__sid, requestId: 'h5' } },
    { type: 'EV_DOWNLOAD_CAPTURE', payload: { sessionId: window.__sid, requestId: 'h6', dataUrl: '${PNG_DATA_URL}', filename: 'evil.png' } },
  ];
  for (const m of msgs) {
    for (const t of [window, window.parent, window.top]) { try { t.postMessage(m, '*'); } catch {} }
  }
  window.__attempted = true;
};
window.addEventListener('load', () => setTimeout(attempts, 800));
</script></body></html>`);
    }
    return res.end(`<!doctype html><title>${host}</title>ok`);
  };
}
function deniedHandler(req, res) {
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.setHeader('X-Frame-Options', 'DENY');
  res.end('<!doctype html><title>denied</title><h1 id="secret">framed-content-loaded</h1>');
}
const listen = (handler) =>
  new Promise((resolve) => {
    const s = http.createServer(handler);
    s.listen(0, '127.0.0.1', () => resolve(s));
  });

// ---------- main ----------
const ports = {};
const appServer = await listen((q, s) => appServerHandler(ports)(q, s));
const deniedServer = await listen(deniedHandler);
ports.app = appServer.address().port;
ports.denied = deniedServer.address().port;
if ([4321, 8787].includes(ports.app) || [4321, 8787].includes(ports.denied)) throw new Error('forbidden port');

const ALLOWED_BOARD = `http://localhost:${ports.app}/board/`;
const EVIL_BOARD = `http://evil.test:${ports.app}/board/`;
const EVIL_ORIGIN = `http://evil.test:${ports.app}`;
const DENIED_URL = `http://127.0.0.1:${ports.denied}/`;

console.log(`extension: ${extPath}`);
console.log(`app fixture port ${ports.app}, X-Frame-Options fixture port ${ports.denied}`);

const context = await chromium.launchPersistentContext('', {
  channel: 'chromium',
  headless: true,
  args: [
    `--disable-extensions-except=${extPath}`,
    `--load-extension=${extPath}`,
    '--host-resolver-rules=MAP evil.test 127.0.0.1',
  ],
});

try {
  let [sw] = context.serviceWorkers();
  if (!sw) sw = await context.waitForEvent('serviceworker');

  // Record (do not block) calls to the privileged APIs, in the service worker.
  const installSpy = () =>
    sw.evaluate(() => {
      if (globalThis.__spy) return;
      const spy = (globalThis.__spy = { dnr: 0, capture: 0, download: 0, storageSet: [] });
      const realUpdate = chrome.declarativeNetRequest.updateSessionRules.bind(chrome.declarativeNetRequest);
      chrome.declarativeNetRequest.updateSessionRules = (o) => {
        if (o?.addRules?.length) spy.dnr += 1;
        return realUpdate(o);
      };
      const realCapture = chrome.tabs.captureVisibleTab.bind(chrome.tabs);
      chrome.tabs.captureVisibleTab = (...a) => { spy.capture += 1; return realCapture(...a); };
      // Stubbed so a hostile run cannot open a save dialog; the call itself is what we count.
      chrome.downloads.download = async () => { spy.download += 1; return 1; };
      const realSet = chrome.storage.local.set.bind(chrome.storage.local);
      chrome.storage.local.set = (o, ...r) => { spy.storageSet.push(o); return realSet(o, ...r); };
    });
  const spy = async () => {
    await installSpy();
    return sw.evaluate(() => JSON.parse(JSON.stringify(globalThis.__spy)));
  };
  const sessionRules = () => sw.evaluate(() => chrome.declarativeNetRequest.getSessionRules());
  const storedOrigin = () =>
    sw.evaluate(async () => (await chrome.storage.local.get('effectiveViewportAppOrigin')).effectiveViewportAppOrigin);
  const openPage = async (url) => {
    const page = await context.newPage();
    page.on('pageerror', (e) => console.log(`  (pageerror ${e.message})`));
    await page.goto(url);
    await page.bringToFront();
    return page;
  };
  const frameContent = async (page, urlPrefix) => {
    const f = page.frames().find((fr) => fr.url().startsWith(urlPrefix));
    if (!f) return null;
    return f.evaluate(() => document.getElementById('secret')?.textContent ?? null).catch(() => null);
  };
  const frameLoaded = async (page, urlPrefix) => {
    for (let i = 0; i < 30; i += 1) {
      if ((await frameContent(page, urlPrefix)) === 'framed-content-loaded') return true;
      await sleep(100);
    }
    return false;
  };

  await installSpy();
  check('baseline: no DNR session rules at start', (await sessionRules()).length === 0);

  // ---------- A. positive (run twice: A, then D after hostile attempts) ----------
  async function runPositive(label) {
    const page = await openPage(ALLOWED_BOARD);
    const ready = await page.evaluate(() => window.__waitFor((m) => m.type === 'effective-viewport:extension-ready', 5000));
    check(`${label}: allowlisted board receives extension-ready`, Boolean(ready));

    await page.evaluate(() => window.__syncState());
    const status = await page.evaluate(() => window.__waitFor((m) => m.type === 'effective-viewport:extension-status', 5000));
    check(`${label}: sync state accepted (extension-status connected)`, status?.isConnected === true);

    await page.evaluate((u) => window.__addFrame(u), DENIED_URL);
    await sleep(800);
    check(`${label}: control - X-Frame-Options page is blocked before allow`, !(await frameLoaded(page, `http://127.0.0.1:${ports.denied}`)));
    const before = (await spy()).dnr;
    const allow = await page.evaluate((u) => window.__request('allow', { url: u }, 5000), DENIED_URL);
    check(`${label}: allow-blocked-iframes returns ok`, allow?.ok === true, JSON.stringify(allow));
    check(`${label}: DNR session rule created`, (await sessionRules()).length === 1 && (await spy()).dnr === before + 1);
    // fresh iframe now that the rule exists
    await page.evaluate((u) => { document.querySelectorAll('iframe').forEach((f) => f.remove()); window.__addFrame(u + '?second'); }, DENIED_URL);
    check(`${label}: framed X-Frame-Options page now loads its content`, await frameLoaded(page, `http://127.0.0.1:${ports.denied}`));

    const cap = await page.evaluate(() => window.__request('capture', {}, 8000));
    check(`${label}: capture returns a PNG data URL`, cap?.ok === true && cap.dataUrl?.startsWith('data:image/png'), cap ? String(cap.error ?? '') : 'no response');

    const dl = await page.evaluate((d) => window.__request('download', { dataUrl: d, filename: 'ok.png' }, 5000), PNG_DATA_URL);
    check(`${label}: download-capture returns ok (download API stubbed)`, dl?.ok === true, JSON.stringify(dl));
    check(`${label}: stored app origin is the allowlisted board origin`, (await storedOrigin()) === `http://localhost:${ports.app}`);
    await page.close();
    // tab removal must drop its rule
    for (let i = 0; i < 20 && (await sessionRules()).length; i += 1) await sleep(100);
    check(`${label}: rule removed after the tab closes`, (await sessionRules()).length === 0);
  }
  await runPositive('A');

  // ---------- B. negative: same page from a non-allowlisted origin ----------
  {
    const s0 = await spy();
    const page = await openPage(EVIL_BOARD);
    const ready = await page.evaluate((ms) => window.__waitFor((m) => m.type === 'effective-viewport:extension-ready', ms), NEGATIVE_WAIT_MS);
    check('B: non-allowlisted origin gets NO extension-ready', ready === null);

    await page.evaluate(() => window.__syncState());
    const status = await page.evaluate((ms) => window.__waitFor((m) => m.type === 'effective-viewport:extension-status', ms), 1500);
    check('B: sync-state gets no extension-status reply', status === null);
    const allow = await page.evaluate((u) => window.__request('allow', { url: u }, 2000), DENIED_URL);
    await page.evaluate((u) => window.__addFrame(u), DENIED_URL); // framed only after the (attempted) allow
    check('B: allow-blocked-iframes gets no ok result', allow?.ok !== true, JSON.stringify(allow));
    const cap = await page.evaluate(() => window.__request('capture', {}, 2000));
    check('B: capture gets no image', !cap?.dataUrl, cap ? String(cap.error) : 'no response');
    const dl = await page.evaluate((d) => window.__request('download', { dataUrl: d, filename: 'evil.png' }, 2000), PNG_DATA_URL);
    check('B: download-capture gets no ok result', dl?.ok !== true, JSON.stringify(dl));

    const s1 = await spy();
    check('B: service worker never called updateSessionRules', s1.dnr === s0.dnr);
    check('B: service worker never called captureVisibleTab', s1.capture === s0.capture);
    check('B: service worker never called downloads.download', s1.download === s0.download);
    check('B: no DNR session rules exist', (await sessionRules()).length === 0);
    check('B: X-Frame-Options page still refuses to load in an iframe', !(await frameLoaded(page, `http://127.0.0.1:${ports.denied}`)));
    check('B: stored app origin is not the hostile origin', (await storedOrigin()) !== EVIL_ORIGIN);
    await page.close();
  }

  // ---------- C. hostile frame inside an allowlisted board ----------
  {
    const page = await openPage(`http://localhost:${ports.app}/board-with-evil-frame/`);
    await page.evaluate(() => window.__waitFor((m) => m.type === 'effective-viewport:extension-ready', 5000));
    await page.evaluate(() => window.__syncState()); // a live session exists: spoofed requests would be valid
    await page.evaluate(() => window.__waitFor((m) => m.type === 'effective-viewport:extension-status', 5000));
    const s0 = await spy();
    const evilFrame = () => page.frames().find((f) => f.url().startsWith(`http://evil.test:${ports.app}/hostile/`));
    for (let i = 0; i < 40 && !(await evilFrame()?.evaluate(() => window.__attempted).catch(() => false)); i += 1) await sleep(100);
    check('C: hostile frame ran its spoof attempts', Boolean(await evilFrame()?.evaluate(() => window.__attempted).catch(() => false)));
    await sleep(NEGATIVE_WAIT_MS);
    const s1 = await spy();
    check('C: no updateSessionRules from a frame spoof', s1.dnr === s0.dnr);
    check('C: no captureVisibleTab from a frame spoof', s1.capture === s0.capture);
    check('C: no downloads.download from a frame spoof', s1.download === s0.download);
    check('C: no DNR session rules from a frame spoof', (await sessionRules()).length === 0);
    const leaked = await page.evaluate(() => window.__msgs.filter((m) => /result$/.test(m.type)).length);
    check('C: the board received no result messages for spoofed requests', leaked === 0, `results=${leaked}`);
    const frameMsgs = await evilFrame()?.evaluate(() => window.__msgs.filter((m) => /result$|ready$/.test(m.type)).length).catch(() => -1);
    check('C: hostile frame received no extension replies', frameMsgs === 0, `n=${frameMsgs}`);
    check('C: stored app origin is not the hostile origin', (await storedOrigin()) !== EVIL_ORIGIN);
    await page.close();
  }

  // ---------- D. regression: positive flow again, same browser session ----------
  await runPositive('D');
  const everStored = (await spy()).storageSet.map((o) => o.effectiveViewportAppOrigin).filter(Boolean);
  check('D: only allowlisted origins were ever written to storage', everStored.every((o) => o.startsWith('http://localhost:') || o.startsWith('http://127.0.0.1:') || o === 'https://effectiveviewport.com'), everStored.join(','));

  // manifest and allowlist module agree
  const manifest = JSON.parse(readFileSync(path.join(extPath, 'manifest.json'), 'utf8'));
  const bridge = manifest.content_scripts.find((c) => c.js.includes('src/app-bridge.js'));
  check('manifest: app-bridge matches only allowlisted origins', JSON.stringify(bridge.matches) === JSON.stringify(['https://effectiveviewport.com/*', 'http://localhost/*', 'http://127.0.0.1/*']), JSON.stringify(bridge.matches));

  // ---------- E. service-worker gate on its own: widened manifest + bridge origin check removed ----------
  // Simulates the bridge (or a future manifest change) failing open; the worker must still refuse.
  {
    const widened = mkdtempSync(path.join(os.tmpdir(), 'ev-widened-'));
    cpSync(path.join(extPath, 'src'), path.join(widened, 'src'), { recursive: true });
    for (const f of ['icons', 'popup.html']) cpSync(path.join(extPath, f), path.join(widened, f), { recursive: true });
    const m = JSON.parse(readFileSync(path.join(extPath, 'manifest.json'), 'utf8'));
    m.content_scripts.find((c) => c.js.includes('src/app-bridge.js')).matches = ['<all_urls>'];
    writeFileSync(path.join(widened, 'manifest.json'), JSON.stringify(m));
    const bridgePath = path.join(widened, 'src/app-bridge.js');
    const src = readFileSync(bridgePath, 'utf8');
    const stripped = src.replace(/if \(window\.top !== window \|\| !isAllowedAppOrigin\(window\.location\.origin\)\) \{/, 'if (false) {');
    const bridgeGateFound = stripped !== src || !src.includes('isAllowedAppOrigin');
    writeFileSync(bridgePath, stripped);
    const ctx2 = await chromium.launchPersistentContext('', {
      channel: 'chromium', headless: true,
      args: [`--disable-extensions-except=${widened}`, `--load-extension=${widened}`, '--host-resolver-rules=MAP evil.test 127.0.0.1'],
    });
    try {
      let [sw2] = ctx2.serviceWorkers();
      if (!sw2) sw2 = await ctx2.waitForEvent('serviceworker');
      await sw2.evaluate(() => {
        globalThis.__spy = { dnr: 0, capture: 0, download: 0 };
        const u = chrome.declarativeNetRequest.updateSessionRules.bind(chrome.declarativeNetRequest);
        chrome.declarativeNetRequest.updateSessionRules = (o) => { if (o?.addRules?.length) __spy.dnr += 1; return u(o); };
        const c = chrome.tabs.captureVisibleTab.bind(chrome.tabs);
        chrome.tabs.captureVisibleTab = (...a) => { __spy.capture += 1; return c(...a); };
        chrome.downloads.download = async () => { __spy.download += 1; return 1; };
      });
      const page = await ctx2.newPage();
      await page.goto(EVIL_BOARD);
      await page.bringToFront();
      const ready = await page.evaluate(() => window.__waitFor((m) => m.type === 'effective-viewport:extension-ready', 5000));
      check('E: (setup) widened bridge does announce itself on the hostile origin', Boolean(ready) && bridgeGateFound);
      await page.evaluate(() => window.__syncState());
      await page.evaluate(() => window.__waitFor((m) => m.type === 'effective-viewport:extension-status', 3000));
      const allow = await page.evaluate((u) => window.__request('allow', { url: u }, 4000), DENIED_URL);
      const cap = await page.evaluate(() => window.__request('capture', {}, 4000));
      const dl = await page.evaluate((d) => window.__request('download', { dataUrl: d, filename: 'evil.png' }, 4000), PNG_DATA_URL);
      check('E: worker rejects allow-blocked-iframes from hostile top frame', allow?.ok === false, JSON.stringify(allow));
      check('E: worker rejects capture from hostile top frame', cap?.ok === false && !cap.dataUrl, JSON.stringify(cap)?.slice(0, 120));
      check('E: worker rejects download from hostile top frame', dl?.ok === false, JSON.stringify(dl));
      const s2 = await sw2.evaluate(() => ({ ...__spy, rules: 0 }));
      check('E: no privileged API was called', s2.dnr === 0 && s2.capture === 0 && s2.download === 0, JSON.stringify(s2));
      check('E: no DNR rules / no stored hostile origin', (await sw2.evaluate(() => chrome.declarativeNetRequest.getSessionRules())).length === 0 && !(await sw2.evaluate(async () => (await chrome.storage.local.get('effectiveViewportAppOrigin')).effectiveViewportAppOrigin)));
    } finally {
      await ctx2.close().catch(() => {});
      rmSync(widened, { recursive: true, force: true });
    }
  }
} catch (e) {
  failures += 1;
  console.log(`FAIL  unexpected error: ${e.stack ?? e}`);
} finally {
  await context.close().catch(() => {});
  appServer.close();
  deniedServer.close();
}
console.log(failures === 0 ? '\nALL PASS' : `\n${failures} FAILURE(S)`);
process.exit(failures === 0 ? 1 - 1 : 1);

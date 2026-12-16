# Effective Viewport Sync Extension

Chrome extension that connects the [Effective Viewport](https://effectiveviewport.com/board/) board to real browser preview frames. With it, the board can preview header-blocked sites inside your board tab, mirror clicks, scrolling, and non-sensitive form inputs across every previewed viewport at once, run **horizontal-overflow audits** across all frames, and capture clean frame screenshots.

## What it does

- Bridges the `effectiveviewport.com/board/` page with the framed preview windows (`src/app-bridge.js`).
- Injects a lightweight agent into preview frames opened by the board to measure layout overflow (`scrollWidth` vs `clientWidth`) and replay synced clicks, scroll, and non-sensitive form inputs (`src/frame-agent.js`).
- Coordinates frames and temporary, tab-scoped header rules in an MV3 service worker (`src/service-worker.js`) with `chrome.storage.session` persistence so sync and frame rules survive worker restarts.
- Opens the current tab on the Effective Viewport board from the toolbar popup (`popup.html` / `src/popup.js`) using a client-side `#url=...` fragment so tested URLs never appear in server logs or analytics.

## Privacy & safety defaults

- **Zero external servers:** measurements, interactions, and screenshots stay inside your browser tab.
- **No password or payment mirroring:** `input[type="password"]` and fields with `autocomplete` tokens for `current-password`, `new-password`, `one-time-code`, or `cc-*` are never captured or mirrored.
- **Tab-scoped header rules:** removing `X-Frame-Options` / `Content-Security-Policy` for a previewed site applies only to `sub_frame` requests inside the active Effective Viewport board tab, and is automatically removed when you navigate away or close the tab.
- **Allowlisted app origins only:** only `https://effectiveviewport.com`, `http://localhost`, and `http://127.0.0.1` top-level frames may drive the extension.

## Why it needs `<all_urls>`

You preview arbitrary URLs — production sites, staging apps, or `localhost` builds — on the Effective Viewport board. The frame agent and tab-scoped preview rules need host access to whichever URL you choose to test.

## Install (load unpacked)

1. Clone this repo.
2. `yarn build` (or `node scripts/generate-icons.mjs && node scripts/check-extension.mjs`) — regenerates icons and validates the manifest (no bundler required).
3. Open `chrome://extensions`, enable **Developer mode**.
4. **Load unpacked** → select the repo folder.
5. Open [effectiveviewport.com/board/](https://effectiveviewport.com/board/) — the board detects the extension automatically.

## Package for Chrome Web Store

```bash
node scripts/generate-icons.mjs && node scripts/check-extension.mjs && node scripts/pack-extension.mjs
```

Produces a clean archive in `dist/effective-viewport-sync-v0.1.0.zip` containing only `manifest.json`, `popup.html`, `icons/`, and `src/`.

## Verification & tests

```bash
# Service-worker unit/contract tests
node scripts/test-service-worker.mjs

# End-to-end Playwright security & hardening suites (uses Playwright from ../effective-viewport)
node tests/origin-gate.e2e.mjs
node tests/cws-hardening.e2e.mjs
```

## License

Source-available, © 2026 Petr Vocelka, all rights reserved. The code is public so you can audit what the extension does with its permissions — not for reuse or redistribution. See [LICENSE](LICENSE).

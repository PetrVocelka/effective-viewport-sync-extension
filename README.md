# Effective Viewport Sync Extension

Chrome extension that connects the [Effective Viewport](https://effectiveviewport.com) canvas board to real browser frames. With it, the board can mirror clicks and scroll intent across every previewed viewport at once and run **horizontal-overflow audits** on all of them in one pass — so you catch the layout that breaks on the viewport nobody picks first.

## What it does

- Bridges the effectiveviewport.com canvas board with the framed preview tabs (`src/app-bridge.js`).
- Injects a lightweight agent into each preview frame to measure scroll width, report overflow, and replay synced input (`src/frame-agent.js`).
- Coordinates the frames from a service worker; the popup shows connection state.

## Why it needs broad permissions

You will be asked to grant `<all_urls>` host access. That is required because the sites you preview on the canvas board can be **any** URL — the frame agent must run inside those frames to measure their real layout (`scrollWidth` vs `clientWidth`) and sync scroll/clicks. The extension:

- only accepts commands from the Effective Viewport app origins listed below, and runs its frame agent in the frames the board opens,
- sends measurements to the board page only (no external servers),
- stores nothing beyond local extension settings.

The full source is in this repo, so you can audit exactly what runs.

## Install (load unpacked)

1. Clone this repo.
2. `yarn install && yarn build` — regenerates icons and validates the manifest (the extension itself is plain ES modules, no bundling).
3. Open `chrome://extensions`, enable **Developer mode**.
4. **Load unpacked** → select the repo folder.
5. Open [effectiveviewport.com/canvas/](https://effectiveviewport.com/canvas/) — the board detects the extension and unlocks synced audits.

## Trust model

Only these origins may drive the extension (sync state, allowing blocked iframes, screenshot capture, downloads):

- `https://effectiveviewport.com`
- `http://localhost` and `http://127.0.0.1` on any port (local development)

The allowlist lives in `src/app-origins.js` and is mirrored in the `matches` of the `app-bridge.js` content script in `manifest.json` (and, as a defense-in-depth copy, at the top of `src/app-bridge.js`, which cannot import modules). The service worker is the authority: it rejects every app-only message unless the sender is a tab's top frame (`frameId === 0`) whose origin is allowlisted, so a page that merely contains the canvas marker cannot use it. Screenshots are refused unless the requesting tab is the active tab of its window. The app origin stored for the popup is only ever written and read if it passes the allowlist. `frame-agent.js` still runs on all sites (it has to run inside previewed pages) but can only send its own message types, none of them app-only.

Run the end-to-end test (uses Playwright from the web app repo's `node_modules`, launches Chromium):

```
node tests/origin-gate.e2e.mjs
```

## Development

- `src/service-worker.js` — background coordination.
- `src/app-origins.js` — the app-origin allowlist.
- `src/app-bridge.js` — content script for the board page.
- `src/frame-agent.js` — content script injected into preview frames.
- `scripts/check-extension.mjs` — sanity checks for the manifest and files.

No build step is needed for code changes — hit reload on `chrome://extensions`.

## License

Source-available, © 2026 Petr Vocelka, all rights reserved. The code is public so you can audit what the extension does with its permissions — not for reuse or redistribution. See [LICENSE](LICENSE).

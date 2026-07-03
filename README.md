# Effective Viewport Sync Extension

Chrome extension that connects the [Effective Viewport](https://effectiveviewport.com) canvas board to real browser frames. With it, the board can mirror clicks and scroll intent across every previewed viewport at once and run **horizontal-overflow audits** on all of them in one pass — so you catch the layout that breaks on the viewport nobody picks first.

## What it does

- Bridges the effectiveviewport.com canvas board with the framed preview tabs (`src/app-bridge.js`).
- Injects a lightweight agent into each preview frame to measure scroll width, report overflow, and replay synced input (`src/frame-agent.js`).
- Coordinates the frames from a service worker; the popup shows connection state.

## Why it needs broad permissions

You will be asked to grant `<all_urls>` host access. That is required because the sites you preview on the canvas board can be **any** URL — the frame agent must run inside those frames to measure their real layout (`scrollWidth` vs `clientWidth`) and sync scroll/clicks. The extension:

- only activates on the Effective Viewport canvas board and the frames it opens,
- sends measurements to the board page only (no external servers),
- stores nothing beyond local extension settings.

The full source is in this repo, so you can audit exactly what runs.

## Install (load unpacked)

1. Clone this repo.
2. `yarn install && yarn build` — regenerates icons and validates the manifest (the extension itself is plain ES modules, no bundling).
3. Open `chrome://extensions`, enable **Developer mode**.
4. **Load unpacked** → select the repo folder.
5. Open [effectiveviewport.com/canvas/](https://effectiveviewport.com/canvas/) — the board detects the extension and unlocks synced audits.

## Development

- `src/service-worker.js` — background coordination.
- `src/app-bridge.js` — content script for the board page.
- `src/frame-agent.js` — content script injected into preview frames.
- `scripts/check-extension.mjs` — sanity checks for the manifest and files.

No build step is needed for code changes — hit reload on `chrome://extensions`.

## License

Source-available, © 2026 Petr Vocelka, all rights reserved. The code is public so you can audit what the extension does with its permissions — not for reuse or redistribution. See [LICENSE](LICENSE).

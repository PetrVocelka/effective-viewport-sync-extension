# Chrome Web Store Listing & Review Submission Package

Ready-to-paste copy and permission justifications for **Effective Viewport Sync** (`manifest.json` v0.1.0).

---

## 1. Store Listing Copy

### Extension Name
`Effective Viewport Sync`

### Short Summary (manifest `description`, 130 / 132 chars)
`Sync clicks, scroll, and typing across Effective Viewport frames, preview header-blocked sites, audit overflow, and capture views.`

### Detailed Description
```text
Test your site across real phone, tablet, and desktop viewports side by side on Effective Viewport.

Effective Viewport Sync connects the Effective Viewport board (effectiveviewport.com/board/) to the live frames inside your browser tab so you can inspect real responsive layouts without switching windows or guessing browser chrome heights.

What you can do with Effective Viewport Sync:
• Open the current tab directly on the Effective Viewport board with one click from the toolbar icon.
• Preview sites that normally block iframe embedding (such as X-Frame-Options or frame-ancestors headers) inside your Effective Viewport board tab only, without weakening security in your normal browsing tabs.
• Mirror clicks, scroll position, and non-sensitive form inputs across all previewed devices at the same time.
• Run one-click horizontal-overflow audits across every device frame to spot layout breaks immediately.
• Capture crisp PNG screenshots of individual viewport frames directly from your board tab.

Built for privacy and local-only workflows:
• Everything runs locally in your browser — no preview URLs, page content, or screenshots are ever sent to external servers.
• Sensitive inputs (password fields, one-time codes, and payment card fields) are never mirrored or transmitted between frames.
• Opening a page from the popup passes the URL in a client-side #hash fragment so it stays inside your browser.
• Temporary framing rules apply strictly to subframes inside the active Effective Viewport board tab and are automatically cleared as soon as you close or navigate away from the board.
```

### Category
`Developer Tools`

### Language
`English`

### Homepage & Support URLs
- Homepage URL: `https://effectiveviewport.com`
- Privacy Policy URL: `https://effectiveviewport.com/privacy/`
- Support Email: `hello@petrvocelka.com`

---

## 2. Single Purpose Statement (Privacy Practices Tab)

```text
Effective Viewport Sync enhances the Effective Viewport web application (effectiveviewport.com/board/) by allowing developers and designers to preview any user-chosen URL across multiple realistic device viewport frames, synchronize clicks/scroll/non-sensitive inputs across those frames, measure horizontal layout overflow, and capture frame screenshots locally within the active board tab.
```

---

## 3. Permission Justifications

### `activeTab`
```text
Used when the user clicks the extension toolbar action to read the active tab's URL and open it on effectiveviewport.com/board/#url=..., and to authorize chrome.tabs.captureVisibleTab() when the user explicitly triggers a frame screenshot from the active Effective Viewport board tab.
```

### `declarativeNetRequest`
```text
Used exclusively via session-scoped rules (updateSessionRules) restricted to resourceTypes: ["sub_frame"] and tabIds: [boardTabId] so sites that send X-Frame-Options or Content-Security-Policy frame-ancestors headers can be previewed inside the Effective Viewport board tab when the user asks to preview them. Rules never modify normal browsing tabs and are automatically removed when the board tab closes or navigates away.
```

### `scripting`
```text
Used to inject src/frame-agent.js into subframes of the active Effective Viewport board tab when a user starts or reloads a preview session, ensuring frames that loaded before the session synced can participate in horizontal-overflow auditing and interaction mirroring.
```

### `storage`
```text
Uses chrome.storage.session to persist active tab sync session state and tab-scoped allowed preview domains across MV3 service worker restarts, and chrome.storage.local to remember the user's preferred Effective Viewport origin (production or localhost during development) and optional user-approved preview domains.
```

### Host Permission: `<all_urls>`
```text
Developers use Effective Viewport to inspect arbitrary websites they are building or reviewing — including production sites, staging environments, and localhost servers — whose domains cannot be known in advance. Host access is needed only to (1) inspect embedding headers when the user enters a URL on effectiveviewport.com/board/, (2) apply tab-scoped sub_frame preview rules for that user-entered URL inside the board tab, and (3) run src/frame-agent.js inside preview frames owned by an active Effective Viewport session. The extension never modifies or activates on unrelated browsing tabs, and its privileged service worker commands only accept messages from the top-level frame of allowlisted Effective Viewport origins (https://effectiveviewport.com, http://localhost, http://127.0.0.1).
```

---

## 4. Privacy Disclosures (CWS Data Usage Tab)

- **Does the extension collect or transmit user data to remote servers?** **No.**
- **Data types checked as collected:** **None.** (All DOM measurements, interaction sync events, and screenshots stay strictly within the user's local browser tab.)
- **Limited Use certification:**
  - Data is never sold to third parties.
  - Data is never used or transferred for purposes unrelated to the extension's single purpose.
  - Data is never used for creditworthiness or lending.
- **No remote code:** **Confirmed.** All JavaScript is packaged directly inside the extension bundle (`src/*.js`).

---

## 5. Reviewer Test Instructions

1. Install the extension and open `https://effectiveviewport.com/board/`.
2. Verify the board detects the extension (the Sync status indicator shows connected).
3. Enter a URL in the board URL bar (for example, `https://example.com` or click one of the built-in Demo URLs), or open any regular website in another tab, click the **Effective Viewport Sync** toolbar icon, and click **Open on board**.
4. Verify the board opens with `#url=...` in the address bar fragment and loads the page across device frames.
5. Scroll or click inside one preview frame and confirm sibling frames mirror the scroll/click.
6. Test a header-blocked site (such as a site sending `X-Frame-Options: DENY` or `frame-ancestors 'none'`): confirm the board prompts to allow previewing in this tab, click Allow, and verify it loads inside the board tab while remaining unaffected in normal tabs. Close or navigate the board tab away and verify the session DNR rule is cleared.
7. Trigger a frame screenshot from a frame toolbar and confirm the PNG downloads locally in the browser.

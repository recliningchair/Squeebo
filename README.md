# Project Squeebo  v0.9.9

> Cracked-out Ctrl+F. Your friendly googly-eyed squid that AI-searches a page, whole site, local file, or PDF for what you actually need.

Squeebo lives **on the page itself** — a draggable little squid in the corner. Click him, ask a question, and a big centered modal shows the answer (with Markdown formatting and links to source quotes).

## Features at a glance

- 🐙 **In-page overlay** — Squeebo lives on whatever page you're reading; drag him anywhere
- ⚡ **Streaming answers** — text appears as it arrives
- 🧠 **Automatic model routing** — Haiku 4.5 for fast page queries, Sonnet 4.6 for whole-site synthesis. Choose the search scope in Squeebo or set a default in Options.
- 📖 **Source quotes** — every claim followed by a clickable "jump to source" pill that highlights the exact text on the page
- 💬 **Follow-up chat** — keep iterating in the modal without re-running queries
- 📓 **Stash** — right-click any text to save snippets across sessions, label them, find them again on the source page
- 📋 **Flashcards** — click any saved snippet to see the full text, formatted properly
- 📎 **PDF support** — drag PDFs into Squeebo's prompt zone (or multiple at once for cross-document questions)
- 🌐 **Whole-site crawl** — ask one question across many pages of a site
- 📁 **Local file support** — works on `.html` files saved to your computer (toggle "Allow access to file URLs" in extension settings)
- 🎨 **Cream, navy and brick palette** — available in light and dark themes.

## Install

1. Extract the ZIP and keep the `squeebo` folder in a permanent location.
2. Open `chrome://extensions`
3. Toggle **Developer mode** on (top right)
4. Click **Load unpacked** → select the `squeebo` folder
5. Pin Squeebo to your toolbar
6. (Optional but recommended) Right-click the icon → *Details* → toggle **Allow access to file URLs** ON if you want it to work on local files

## Configure your backend

The public source uses the placeholder `https://proxy.example.invalid/api/chat`. Set `PROXY_URL` in `background.js` to the HTTPS URL of a compatible proxy before testing against a live server. Configure any provider credentials in your server environment. For a public deployment, enforce authentication and rate limits on the server.

The proxy accepts a JSON POST for a question (`model`, `max_tokens`, `system`, `stream: false`, and `messages`) or a saved-item label request (`message`). For answers, the extension accepts a JSON response with `content[0].text` or `reply`.

## Privacy and bundled dependency

See [Privacy notes](PRIVACY.md) for the data this client handles. [PDF.js](https://github.com/mozilla/pdf.js) 6.5.438 is bundled with its [Apache 2.0 license](LICENSE.pdfjs).

## Use

- **Summon:** click the toolbar icon, or press `Ctrl+Shift+F` / `⌘+Shift+F`.
- **Ask:** type a question. Pick *This page* or *Whole site*. Optionally drop in PDFs.
- **Read:** answer streams into a centered modal with formatting.
- **Verify:** click a "📖 jump to source →" pill — the exact passage gets yellow-highlighted on the page.
- **Save:** right-click any text on a page → *Save selection to Squeebo*. Snippets show up in the stash sidebar.
- **Iterate:** type a follow-up in the chat box at the bottom of the modal. Conversation context maintained.
- **Reopen:** choose **History** from the search or answer panel. Search completed questions and answers, including follow-ups. Opening an entry reads it from this Chrome profile and makes no new request. The latest 60 completed searches are retained. You can remove one entry or clear history at any time. History starts collecting after this update. **Resume answer** returns to the current conversation.
- **Dismiss highlights:** ESC or click the yellow "Clear highlights" pill.

## File map

```
squeebo/
├── manifest.json            ← MV3 manifest
├── background.js            ← service worker: crawl, Claude streaming, smart routing, proxy
├── content.js               ← in-page overlay: mascot, modal, stash, highlights, chatbox
├── options.html             ← settings page
├── options.js
├── icon16.png  icon32.png  icon48.png  icon128.png    ← toolbar icons
├── squeebo.svg              ← extension icon source
├── pdf.mjs                  ← bundled Mozilla PDF.js
├── pdf.worker.mjs
└── README.md
```

## Distribution to friends and family

Share the extension ZIP. Recipients can extract it and follow the install steps above. Configure a working proxy before distributing an installable build.

## Known limitations

- **PDFs open in Chrome's tab viewer** can't host the overlay (Chrome blocks it). Workaround: drop the PDF file into Squeebo's prompt zone from any normal page.
- **chrome://, new tab page, Web Store** — Chrome blocks all extensions there. Browse to a real page first.
- **JavaScript-heavy SPAs in whole-site mode** — the crawler uses raw `fetch()` so SPA-rendered content may look empty during crawl. Single-page mode works fine because that uses live DOM.
- **Strict CSP sites** can occasionally block the overlay; reload usually fixes it.

## Roadmap

- [ ] PDF popup mode (so Squeebo can answer about PDFs open in Chrome's viewer)
- [ ] In-crawl PDF parsing for whole-site mode
- [ ] Vector retrieval for very long documents
- [ ] Per-site memory of past questions
- [ ] Export stash to Notion/Obsidian/Markdown

🐙 Long live Squeebo.

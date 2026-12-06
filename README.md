# Squeebo

Squeebo is a Chrome extension for AI-powered search. Ask a question about the page you’re reading, search related pages on the same site, or attach a PDF. You can jump to passages Squeebo cites, ask follow-up questions, save useful snippets, and reopen past answers from History.

## Why I built it

I built Squeebo to practice keeping credentials out of a browser extension. My setup routes requests through a reverse proxy on Vercel, where the AI provider key is stored in the server environment. The extension sends requests to the proxy, and the proxy calls the model.

## Run it locally

1. Clone or download this repository.
2. In `background.js`, set `PROXY_URL` to a compatible HTTPS proxy. The source ships with a placeholder endpoint. Keep provider credentials in the server environment.
3. Open `chrome://extensions`, turn on **Developer mode**, and click **Load unpacked**.
4. Select the folder containing `manifest.json`, then open a regular web page and click the Squeebo toolbar icon.

Choose **This page** for the current page or **Whole site** for related pages. Use **Attach PDF** to add a document, **History** to reopen a completed answer, and **Saved** to organize snippets. You can save selected text using the browser’s right-click menu.

### Proxy contract

For a question, the extension sends a JSON POST with `model`, `max_tokens`, `system`, `stream: false`, and `messages`. It accepts `content[0].text` or `reply` in the JSON response. Automatic labels for saved items use a JSON POST with `message`. See `suggestLabelAndTags` in [background.js](background.js) for the expected label response.

## Privacy and limitations

History and Saved live in your Chrome profile. The configured backend receives your question and the page or document text used for the answer. See [Privacy notes](PRIVACY.md) for details.

The overlay works on ordinary web pages. To search a PDF open in Chrome’s PDF viewer, attach the PDF from an ordinary page. Whole-site search uses fetched HTML, so it may miss text that only appears after JavaScript runs. Source jumps can miss when the cited wording differs from the page.

Squeebo bundles [PDF.js](https://github.com/mozilla/pdf.js) under the Apache 2.0 license. See [LICENSE.pdfjs](LICENSE.pdfjs).

# Client privacy notes

When you submit a question, Squeebo sends the question, extracted text, and source URLs to the configured service. A whole-site search can include text from related pages on the same site. A follow-up can include earlier conversation turns. If you attach a PDF, the browser extracts its text locally and can send that text with your question. The extension does not upload the original PDF file. Saved text can be sent for automatic labeling or when you choose to include it in a search.

The extension keeps search history, saved items, and preferences in this Chrome profile. You can remove history and saved items in the extension. Conversation context for follow-ups is kept in memory, and Saved no longer fetches favicons from a third-party service.

The code requests broad site access to show the in-page overlay and support search on sites you choose. Chrome separately controls whether the extension can access local file URLs. Background site fetches omit cookies and other browser credentials.

These notes describe the client. The operator of the configured server must document its logging, access, retention, and any data shared with its model provider before distribution.

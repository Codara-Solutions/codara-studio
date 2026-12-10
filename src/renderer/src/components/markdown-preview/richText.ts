// Copy as rich text: a Markdown file rendered as Share renders it (same
// plugins, sanitizer and grammars), put on the clipboard as HTML for mail and
// documents, with the Markdown source as its plain text. Loaded only when the
// row is used, so the server renderer stays out of the first chunk.

import { renderMarkdownBody } from "../share/markdown";

/** Puts `text` on the clipboard as formatted text, or as plain text where the clipboard takes no HTML. */
export async function copyMarkdownAsRichText(text: string): Promise<void> {
  try {
    const html = await renderMarkdownBody(text);
    await navigator.clipboard.write([
      new ClipboardItem({
        "text/html": new Blob([html], { type: "text/html" }),
        "text/plain": new Blob([text], { type: "text/plain" }),
      }),
    ]);
  } catch {
    await navigator.clipboard.writeText(text);
  }
}

// Copy as rich text: a Markdown file rendered as the preview renders it (same
// plugins, sanitizer and grammars), put on the clipboard as HTML for mail and
// documents, with the Markdown source as its plain text. Loaded only when the
// row is used, so the server renderer stays out of the first chunk.

import { renderToStaticMarkup } from "react-dom/server";
import ReactMarkdown from "react-markdown";
import { ensureHighlightLanguages } from "../../lib/rehype-highlight-shared";
import { markdownRemarkPlugins } from "./pipeline";
import { markdownRehypePlugins } from "./pipeline-rehype";

/** The rendered document as an HTML fragment. Mermaid diagrams stay as their source. */
export async function renderMarkdownBody(text: string): Promise<string> {
  // One synchronous pass: a grammar still loading when it runs would leave
  // that language's code uncoloured in the copy.
  await ensureHighlightLanguages(text);
  return renderToStaticMarkup(
    <ReactMarkdown remarkPlugins={markdownRemarkPlugins} rehypePlugins={markdownRehypePlugins}>
      {text}
    </ReactMarkdown>,
  );
}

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

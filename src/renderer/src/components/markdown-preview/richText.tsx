// Copy as rich text: a Markdown file rendered with the preview's plugins and
// sanitizer (pipeline.ts), put on the clipboard as HTML for mail and
// documents, with the Markdown source as its plain text. Loaded only when the
// row is used, so the server renderer stays out of the first chunk.

import { renderToStaticMarkup } from "react-dom/server";
import ReactMarkdown from "react-markdown";
import { markdownRemarkPlugins } from "./pipeline";
import { markdownRehypePlugins } from "./pipeline-rehype";

/** The rendered document as an HTML fragment (no page, no styles). */
export function markdownToHtml(text: string): string {
  return renderToStaticMarkup(
    <ReactMarkdown remarkPlugins={markdownRemarkPlugins} rehypePlugins={markdownRehypePlugins}>
      {text}
    </ReactMarkdown>,
  );
}

/**
 * Puts `text` on the clipboard as formatted text, or as plain text where the
 * clipboard takes no HTML. Says which one it wrote.
 */
export async function copyMarkdownAsRichText(text: string): Promise<"rich" | "plain"> {
  try {
    const html = markdownToHtml(text);
    await navigator.clipboard.write([
      new ClipboardItem({
        "text/html": new Blob([html], { type: "text/html" }),
        "text/plain": new Blob([text], { type: "text/plain" }),
      }),
    ]);
    return "rich";
  } catch {
    await navigator.clipboard.writeText(text);
    return "plain";
  }
}

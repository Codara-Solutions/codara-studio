import { classifyChatHref, resolveChatPath } from "../chat/markdown-links";
import { requestEditorReveal } from "../editor-cm/reveal";

const wantedHeadings = new Map<string, string>();

/** The heading a link into this file asked for, once. */
export function takeWantedHeading(path: string): string | undefined {
  const heading = wantedHeadings.get(path);
  wantedHeadings.delete(path);
  return heading;
}

/** Opens a link in the document at `path`: another file in Studio, the rest outside. */
export function openDocumentLink(path: string, href: string): void {
  const target = classifyChatHref(href);
  if (target.kind === "external") void window.spark.openExternal(target.url);
  if (target.kind !== "path") return;
  const file = resolveChatPath(path.replace(/[\\/][^\\/]*$/, ""), target.path);
  if (/\.(md|markdown|mdown|mkd|mkdn)$/i.test(file) && !target.line) {
    const heading = /#(.+)$/.exec(href)?.[1];
    if (heading) wantedHeadings.set(file, heading);
    requestEditorReveal(file, "preview");
  }
  window.dispatchEvent(new CustomEvent("spark:open-file", { detail: { path: file, line: target.line } }));
}

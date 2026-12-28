import type { Options } from "react-markdown";
import remarkGfm from "remark-gfm";
import { defaultSchema, type Options as SanitizeSchema } from "rehype-sanitize";
import { frontmatterLastLine, frontmatterRows } from "../../lib/markdown-text";

// The markdown pipeline, shared by the preview pane and the Share packager so
// a shared page is rendered by exactly the code the user previewed. Its
// rehype half is in pipeline-rehype.ts, so the Catch-up panel takes the
// remark plugins and the schema here without loading rehype-raw or the
// highlighter.
//
// Sanitizer schema for the raw HTML that rehype-raw expands. The preview
// renders fully untrusted markdown (model-generated plans, arbitrary repo
// READMEs) in the privileged renderer that exposes the window.spark IPC
// surface, so the raw HTML MUST be scrubbed before it reaches React. We extend
// the GitHub-style defaultSchema (which already strips script/style/iframe,
// event-handler attributes, and javascript: URLs) with two minimal additions:
//   - `data` protocol on img[src] so inline `![](data:image/png;base64,...)`
//     images keep working (defaultSchema only allows http/https for src).
//   - details/summary are already in defaultSchema's tagNames, so no change
//     needed there.
// Code-fence highlighting is unaffected: sanitize runs BEFORE rehypeHighlight,
// defaultSchema already allows the remark-added `language-*` className on
// <code>, and the `hljs*` classes rehypeHighlight injects afterward are never
// seen by the sanitizer. Mermaid is likewise unaffected: it is intercepted at
// the `code` component via the `language-mermaid` class (preserved by the
// `language-*` allowance) and rendered from the code's text content, not from
// raw HTML. Relative image and link references pass through for the preview
// and Share packager to resolve against the document.
export const markdownSanitizeSchema: SanitizeSchema = {
  ...defaultSchema,
  protocols: {
    ...defaultSchema.protocols,
    src: [...(defaultSchema.protocols?.src ?? []), "data"],
  },
};

type RemarkPlugins = NonNullable<Options["remarkPlugins"]>;
export const markdownRemarkPlugins: RemarkPlugins = [remarkGfm];

type Parser = (text: string, file: unknown) => { children: unknown[] };

// Front matter shows as a short list of names and values, not as a rule and a
// giant heading. Its lines are blanked before the parse, not cut, so every
// other element keeps its line number.
function remarkFrontmatter(this: unknown) {
  const processor = this as { parser: Parser };
  const parse = processor.parser;
  processor.parser = (text, file) => {
    const lines = text.split(/\r\n?|\n/, 501);
    const last = frontmatterLastLine((n) => lines[n - 1]);
    if (!last) return parse(text, file);
    const tree = parse(text.replace(new RegExp(`^(?:.*(?:\\r\\n?|\\n|$)){${last}}`), (head) => head.replace(/[^\r\n]/g, "")), file);
    const element = (hName: string, children: unknown[]) => ({
      type: "paragraph", data: { hName }, children,
      position: { start: { line: 1, column: 1 }, end: { line: last, column: 1 } },
    });
    const rows = frontmatterRows(lines.slice(1, last - 1)).flatMap(([name, value]) => [
      element("dt", [{ type: "text", value: name }]),
      element("dd", [{ type: "text", value }]),
    ]);
    if (rows.length) tree.children.unshift(element("dl", rows));
    return tree;
  };
}

/** For a whole file, which may have front matter; a cell or a message has none. */
export const documentRemarkPlugins: RemarkPlugins = [...markdownRemarkPlugins, remarkFrontmatter];

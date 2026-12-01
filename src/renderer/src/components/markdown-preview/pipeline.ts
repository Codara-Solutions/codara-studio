import type { Options } from "react-markdown";
import remarkGfm from "remark-gfm";
import { defaultSchema, type Options as SanitizeSchema } from "rehype-sanitize";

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
// raw HTML. Relative/anchor/root-relative img+link refs pass through cleanly,
// so the preview's custom `a`/`img` components still resolve them to file://
// URLs and the Share packager can inline them.
export const markdownSanitizeSchema: SanitizeSchema = {
  ...defaultSchema,
  protocols: {
    ...defaultSchema.protocols,
    src: [...(defaultSchema.protocols?.src ?? []), "data"],
  },
};

export const markdownRemarkPlugins: NonNullable<Options["remarkPlugins"]> = [remarkGfm];

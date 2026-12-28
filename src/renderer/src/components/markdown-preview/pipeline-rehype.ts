import type { Options } from "react-markdown";
import rehypeRaw from "rehype-raw";
import rehypeSanitize from "rehype-sanitize";
import { rehypeHighlightShared } from "../../lib/rehype-highlight-shared";
import { markdownSanitizeSchema } from "./pipeline";

// The preview's rehype plugins (pipeline.ts holds the rest of its pipeline).

type RehypePlugins = NonNullable<Options["rehypePlugins"]>;

// `afterSanitize` runs between the sanitizer and the highlighter: the preview
// adds its source-line marks there, which the sanitizer would strip.
export function markdownRehypePipeline(afterSanitize: RehypePlugins = []): RehypePlugins {
  return [rehypeRaw, [rehypeSanitize, markdownSanitizeSchema], ...afterSanitize, rehypeHighlightShared];
}

export const markdownRehypePlugins: RehypePlugins = markdownRehypePipeline();

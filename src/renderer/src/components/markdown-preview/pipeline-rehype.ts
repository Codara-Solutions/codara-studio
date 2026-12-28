import type { Options } from "react-markdown";
import rehypeRaw from "rehype-raw";
import rehypeSanitize from "rehype-sanitize";
import { rehypeHighlightShared } from "../../lib/rehype-highlight-shared";
import { markdownSanitizeSchema } from "./pipeline";

// The preview's rehype plugins (pipeline.ts holds the rest of its pipeline).

type RehypePlugins = NonNullable<Options["rehypePlugins"]>;

export const markdownRehypePlugins: RehypePlugins = [rehypeRaw, [rehypeSanitize, markdownSanitizeSchema], rehypeHighlightShared];

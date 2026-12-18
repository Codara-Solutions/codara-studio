import type { Element, ElementContent, Root } from "hast";
import type { LanguageFn } from "highlight.js";
// lowlight, hast-util-to-text (and hast's types) come in with rehype-highlight,
// which pins their versions: removing rehype-highlight from package.json means
// adding them.
import { toText } from "hast-util-to-text";
import { createLowlight } from "lowlight";
import bash from "highlight.js/lib/languages/bash";
import css from "highlight.js/lib/languages/css";
import diff from "highlight.js/lib/languages/diff";
import go from "highlight.js/lib/languages/go";
import javascript from "highlight.js/lib/languages/javascript";
import json from "highlight.js/lib/languages/json";
import markdown from "highlight.js/lib/languages/markdown";
import plaintext from "highlight.js/lib/languages/plaintext";
import python from "highlight.js/lib/languages/python";
import rust from "highlight.js/lib/languages/rust";
import shell from "highlight.js/lib/languages/shell";
import sql from "highlight.js/lib/languages/sql";
import typescript from "highlight.js/lib/languages/typescript";
import xml from "highlight.js/lib/languages/xml";
import yaml from "highlight.js/lib/languages/yaml";
import { SizeBoundedLru } from "./size-bounded-lru";

// Shared rehype syntax highlighter built on lowlight + highlight.js/lib/core.
//
// Compared to eager rehype-highlight (which bundles all 37 `common` grammars
// into the startup chunk and re-highlights every code block on every render):
//   1. Registers 15 core grammars synchronously; lazily loads the other 22 on
//      first encounter and notifies mounted Markdown blocks once loaded.
//   2. Caches highlighted HAST children in a size-bounded LRU (estimated
//      heap bytes, not entry count) so scroll-back remounts skip highlight.js.

const CORE_GRAMMARS: Readonly<Record<string, LanguageFn>> = {
  bash,
  css,
  diff,
  go,
  javascript,
  json,
  markdown,
  plaintext,
  python,
  rust,
  shell,
  sql,
  typescript,
  xml,
  yaml,
};

type LazyLoader = () => Promise<{ default: LanguageFn }>;

const LAZY_GRAMMAR_LOADERS: Readonly<Record<string, LazyLoader>> = {
  arduino: () => import("highlight.js/lib/languages/arduino"),
  c: () => import("highlight.js/lib/languages/c"),
  cpp: () => import("highlight.js/lib/languages/cpp"),
  csharp: () => import("highlight.js/lib/languages/csharp"),
  graphql: () => import("highlight.js/lib/languages/graphql"),
  ini: () => import("highlight.js/lib/languages/ini"),
  java: () => import("highlight.js/lib/languages/java"),
  kotlin: () => import("highlight.js/lib/languages/kotlin"),
  less: () => import("highlight.js/lib/languages/less"),
  lua: () => import("highlight.js/lib/languages/lua"),
  makefile: () => import("highlight.js/lib/languages/makefile"),
  objectivec: () => import("highlight.js/lib/languages/objectivec"),
  perl: () => import("highlight.js/lib/languages/perl"),
  php: () => import("highlight.js/lib/languages/php"),
  "php-template": () => import("highlight.js/lib/languages/php-template"),
  "python-repl": () => import("highlight.js/lib/languages/python-repl"),
  r: () => import("highlight.js/lib/languages/r"),
  ruby: () => import("highlight.js/lib/languages/ruby"),
  scss: () => import("highlight.js/lib/languages/scss"),
  swift: () => import("highlight.js/lib/languages/swift"),
  vbnet: () => import("highlight.js/lib/languages/vbnet"),
  wasm: () => import("highlight.js/lib/languages/wasm"),
};

// Map highlight.js aliases for the 22 lazy grammars so blocks like ```rb,
// ```cs, ```toml, ```ktm, or ```pluto trigger the right dynamic import.
const LAZY_LANGUAGE_ALIASES: Readonly<Record<string, string>> = {
  ino: "arduino",
  h: "c",
  cc: "cpp",
  "c++": "cpp",
  "h++": "cpp",
  hpp: "cpp",
  hh: "cpp",
  hxx: "cpp",
  cxx: "cpp",
  cs: "csharp",
  "c#": "csharp",
  gql: "graphql",
  toml: "ini",
  jsp: "java",
  kt: "kotlin",
  kts: "kotlin",
  ktm: "kotlin",
  ktx: "kotlin",
  pluto: "lua",
  mk: "makefile",
  mak: "makefile",
  make: "makefile",
  mm: "objectivec",
  objc: "objectivec",
  "obj-c": "objectivec",
  "obj-c++": "objectivec",
  "objective-c++": "objectivec",
  pl: "perl",
  pm: "perl",
  pycon: "python-repl",
  rb: "ruby",
  gemspec: "ruby",
  podspec: "ruby",
  thor: "ruby",
  irb: "ruby",
  vb: "vbnet",
};

// Grammars that colour a second, embedded language (a gql`...` query in
// JS/TS, Rails ERB in YAML, PHP in a PHP template) only when that grammar is
// registered: highlight.js leaves the embedded part plain otherwise, without
// an error. `marker` opens the embedded part, so only code that has one waits
// for the second grammar.
const EMBEDDED_GRAMMARS: Readonly<Record<string, { needs: string; marker: string }>> = {
  javascript: { needs: "graphql", marker: "gql`" },
  typescript: { needs: "graphql", marker: "gql`" },
  yaml: { needs: "ruby", marker: "<%" },
  "php-template": { needs: "php", marker: "<?" },
};

const EMBEDDING_ALIASES: Readonly<Record<string, string>> = {
  js: "javascript",
  jsx: "javascript",
  mjs: "javascript",
  cjs: "javascript",
  ts: "typescript",
  tsx: "typescript",
  mts: "typescript",
  cts: "typescript",
  yml: "yaml",
};

// Weighed in estimated heap bytes, not characters: a highlighted block holds
// a span object and a text node per token. In Electron's V8 that retains 12
// to 35 bytes per source character (retained heap of typical code blocks);
// the factor rounds the worst case up. With the rendered cache in Markdown.tsx
// both stay under about 14 MB for the life of the window.
export const HIGHLIGHT_BYTES_PER_CHAR = 40;
export const MAX_HIGHLIGHT_CACHE_BYTES = 4 * 1024 * 1024;
export const MAX_CACHED_CODE_CHARS = 16 * 1024;

// Highlighted token spans are produced by lowlight as read-only text/span
// nodes and rehypeHighlightShared runs last in the pipeline, so returning the
// cached children array directly avoids cloning every token on cache hits.
const highlightCache = new SizeBoundedLru<string, ElementContent[]>(
  MAX_HIGHLIGHT_CACHE_BYTES,
  MAX_CACHED_CODE_CHARS * HIGHLIGHT_BYTES_PER_CHAR,
);

export function getHighlightCacheStats(): { entries: number; bytes: number; maxBytes: number } {
  return {
    entries: highlightCache.size,
    bytes: highlightCache.weight,
    maxBytes: highlightCache.maxWeight,
  };
}

export function clearHighlightCache(): void {
  highlightCache.clear();
}

type LowlightInstance = ReturnType<typeof createLowlight>;
let lowlightInstance: LowlightInstance | null = null;
const grammarLoads = new Map<string, Promise<void>>();
// A grammar whose import failed stays plain for the session: retrying on
// every cache miss would re-import and re-log it per render.
const failedGrammars = new Set<string>();
const grammarListeners = new Set<() => void>();
let grammarVersion = 0;
// Set while renderWithPendingLanguages runs: the lazy grammars a render
// needed but did not have yet.
let pendingCollector: Set<string> | null = null;

export function getLowlight(): LowlightInstance {
  if (!lowlightInstance) {
    lowlightInstance = createLowlight(CORE_GRAMMARS);
  }
  return lowlightInstance;
}

export function subscribeHighlightLanguageLoaded(listener: () => void): () => void {
  grammarListeners.add(listener);
  return () => {
    grammarListeners.delete(listener);
  };
}

export function getHighlightLanguageVersion(): number {
  return grammarVersion;
}

function lazyGrammarName(rawLang: string): string | null {
  const normalized = rawLang.toLowerCase();
  const canonical = LAZY_LANGUAGE_ALIASES[normalized] ?? normalized;
  return LAZY_GRAMMAR_LOADERS[canonical] ? canonical : null;
}

/** Whether a lazy grammar (by its canonical name) is registered now. */
export function isHighlightLanguageLoaded(canonical: string): boolean {
  return getLowlight().registered(canonical);
}

/** The lazy grammar the code embeds and that is not registered yet, if any. */
function missingEmbeddedGrammar(rawLang: string, text: string): string | null {
  const normalized = rawLang.toLowerCase();
  const embedded = EMBEDDED_GRAMMARS[EMBEDDING_ALIASES[normalized] ?? normalized];
  if (!embedded || !text.includes(embedded.marker)) return null;
  if (failedGrammars.has(embedded.needs) || getLowlight().registered(embedded.needs)) return null;
  return embedded.needs;
}

function loadLazyLanguage(canonical: string): Promise<void> {
  const ll = getLowlight();
  if (failedGrammars.has(canonical) || ll.registered(canonical)) return Promise.resolve();
  const existing = grammarLoads.get(canonical);
  if (existing) return existing;
  const load = LAZY_GRAMMAR_LOADERS[canonical]()
    .then((mod) => {
      ll.register(canonical, mod.default);
      grammarVersion += 1;
      for (const listener of grammarListeners) listener();
    })
    .catch((error: unknown) => {
      failedGrammars.add(canonical);
      console.warn(`[highlight] could not load the ${canonical} grammar; its code stays plain`, error);
    })
    .finally(() => {
      grammarLoads.delete(canonical);
    });
  grammarLoads.set(canonical, load);
  return load;
}

// The language of each code block a Markdown text can produce: fenced blocks
// by their info string, raw HTML (the file preview allows some) by class.
// Loose on purpose (a fence in a list or a quote is indented or prefixed): a
// false match only loads a grammar early.
const FENCE_LANGUAGE = /(?:`{3,}|~{3,})[ \t]*([^\s`{]+)/g;
const CLASS_LANGUAGE = /\b(?:language|lang)-([\w+#.-]+)/g;

/**
 * Loads every lazy grammar the text's code blocks need. A one-pass render
 * (Share's renderToStaticMarkup) must await this first: it cannot re-render
 * when a grammar arrives, so its blocks would stay uncoloured for good.
 */
export async function ensureHighlightLanguages(text: string): Promise<void> {
  const names = new Set<string>();
  for (const pattern of [FENCE_LANGUAGE, CLASS_LANGUAGE]) {
    for (const match of text.matchAll(pattern)) {
      const canonical = lazyGrammarName(match[1]);
      if (canonical) names.add(canonical);
      // The whole text stands in for the block's code: a false match only
      // loads a grammar early.
      const embedded = missingEmbeddedGrammar(match[1], text);
      if (embedded) names.add(embedded);
    }
  }
  await Promise.all([...names].map(loadLazyLanguage));
}

/**
 * Runs a synchronous render and returns the lazy grammars it needed but did
 * not have, so a cache of its output can drop just that entry once one of
 * them loads.
 */
export function renderWithPendingLanguages<T>(render: () => T): { value: T; pending: string[] } {
  const previous = pendingCollector;
  const collector = new Set<string>();
  pendingCollector = collector;
  try {
    return { value: render(), pending: [...collector] };
  } finally {
    pendingCollector = previous;
  }
}

function codeLanguage(node: Element): false | string | undefined {
  const list = node.properties?.className;
  if (!Array.isArray(list)) return undefined;
  let name: string | undefined;
  for (let index = 0; index < list.length; index += 1) {
    const value = String(list[index]);
    if (value === "no-highlight" || value === "nohighlight") return false;
    if (!name && value.startsWith("lang-")) name = value.slice(5);
    if (!name && value.startsWith("language-")) name = value.slice(9);
  }
  return name;
}

interface VFileLike {
  message?: (reason: string, options?: Record<string, unknown>) => void;
}

function visitPreCode(
  tree: Root | Element,
  visitor: (code: Element, parent: Element) => void,
): void {
  const children = tree.children;
  for (let i = 0; i < children.length; i += 1) {
    const child = children[i];
    if (child.type !== "element") continue;
    if (
      tree.type === "element" &&
      tree.tagName === "pre" &&
      child.tagName === "code"
    ) {
      visitor(child, tree);
    }
    if (child.children.length > 0) {
      visitPreCode(child, visitor);
    }
  }
}

type HighlightTransformer = (tree: Root, file?: VFileLike) => undefined;

function createTransformer(storeInCache: boolean): HighlightTransformer {
  const ll = getLowlight();
  const prefix = "hljs-";
  const name = "hljs";
  return (tree: Root, file?: VFileLike) => {
    visitPreCode(tree, (node, parent) => {
      const lang = codeLanguage(node);
      if (lang === false || !lang) return;
      if (!Array.isArray(node.properties.className)) {
        node.properties.className = [];
      }
      if (!node.properties.className.includes(name)) {
        node.properties.className.unshift(name);
      }
      // As rehype-highlight reads it: a <br> or a block element in raw HTML
      // code is a line break.
      const text = toText(node, { whitespace: "pre" });
      const cacheKey = text.length <= MAX_CACHED_CODE_CHARS ? `${lang}\0${text}` : null;
      if (cacheKey !== null) {
        const cached = highlightCache.get(cacheKey);
        if (cached) {
          if (cached.length > 0) node.children = cached;
          return;
        }
      }
      let result: Root;
      try {
        result = ll.highlight(lang, text, { prefix });
      } catch (error) {
        const cause = error as Error;
        if (/Unknown language/.test(cause.message)) {
          const lazy = lazyGrammarName(lang);
          if (lazy && !failedGrammars.has(lazy)) {
            pendingCollector?.add(lazy);
            void loadLazyLanguage(lazy);
          }
          file?.message?.(`Cannot highlight as \`${lang}\`, it's not registered`, {
            ancestors: [parent, node],
            cause,
            place: node.position,
            ruleId: "missing-language",
            source: "rehype-highlight",
          });
          return;
        }
        throw cause;
      }
      // Coloured but for an embedded part whose grammar is still loading:
      // not cached, and the render asks to be redone once it lands.
      const embedded = missingEmbeddedGrammar(lang, text);
      if (embedded) {
        pendingCollector?.add(embedded);
        void loadLazyLanguage(embedded);
      }
      if (result.children.length > 0) {
        const children = result.children as ElementContent[];
        if (cacheKey !== null && storeInCache && !embedded) {
          highlightCache.set(cacheKey, children, text.length * HIGHLIGHT_BYTES_PER_CHAR);
        }
        node.children = children;
      }
    });
    return undefined;
  };
}

let cachingTransformer: HighlightTransformer | null = null;
let readOnlyTransformer: HighlightTransformer | null = null;

/**
 * The rehype highlighter. `{ cache: false }` is for text that is still
 * streaming: it reads the cache but never stores, because each flush of a
 * growing code block is a new key that would push every warm entry out.
 */
export function rehypeHighlightShared(options?: { cache?: boolean }): HighlightTransformer {
  if (options?.cache === false) return (readOnlyTransformer ??= createTransformer(false));
  return (cachingTransformer ??= createTransformer(true));
}

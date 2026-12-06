import type { Element, ElementContent, Root } from "hast";
import type { LanguageFn } from "highlight.js";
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

// Shared rehype syntax highlighter built on lowlight + highlight.js/lib/core.
//
// Compared to eager rehype-highlight (which compiles all 37 `common` grammars
// into the startup chunk and re-highlights every code block on every render):
//   1. Registers a compact core set synchronously (~115 KB vs ~320 KB).
//   2. Lazily imports the remaining common grammars on first encounter and
//      notifies mounted Markdown blocks to re-render once loaded.
//   3. Caches highlighted HAST children in a bounded 400-entry LRU so
//      re-renders, scroll-back mounts, and settled turns skip highlight.js.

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

// Map common language aliases to their canonical lazy grammar name so fenced
// blocks like ```rb, ```cs, ```toml, or ```hpp load the right module on demand.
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

const MAX_HIGHLIGHT_CACHE_ENTRIES = 400;
const MAX_CACHED_CODE_CHARS = 64_000;
const highlightCache = new Map<string, ElementContent[]>();

function cloneHastNode(node: ElementContent): ElementContent {
  if (node.type === "element") {
    const props = node.properties ? { ...node.properties } : {};
    if (Array.isArray(props.className)) {
      props.className = [...props.className];
    }
    return {
      ...node,
      properties: props,
      children: node.children.map(cloneHastNode),
    };
  }
  return { ...node };
}

function getCachedHighlight(key: string): ElementContent[] | undefined {
  const cached = highlightCache.get(key);
  if (!cached) return undefined;
  highlightCache.delete(key);
  highlightCache.set(key, cached);
  return cached.map(cloneHastNode);
}

function putCachedHighlight(key: string, children: ElementContent[]): void {
  if (highlightCache.has(key)) highlightCache.delete(key);
  else if (highlightCache.size >= MAX_HIGHLIGHT_CACHE_ENTRIES) {
    const oldest = highlightCache.keys().next().value;
    if (oldest !== undefined) highlightCache.delete(oldest);
  }
  highlightCache.set(key, children.map(cloneHastNode));
}

type LowlightInstance = ReturnType<typeof createLowlight>;
let lowlightInstance: LowlightInstance | null = null;
const loadingGrammars = new Set<string>();
const grammarListeners = new Set<() => void>();
let grammarVersion = 0;

function getLowlight(): LowlightInstance {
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

function requestLazyLanguage(rawLang: string): void {
  const normalized = rawLang.toLowerCase();
  const canonical = LAZY_LANGUAGE_ALIASES[normalized] ?? normalized;
  const loader = LAZY_GRAMMAR_LOADERS[canonical];
  if (!loader || loadingGrammars.has(canonical)) return;
  const ll = getLowlight();
  if (ll.registered(canonical)) return;
  loadingGrammars.add(canonical);
  void loader()
    .then((mod) => {
      ll.register(canonical, mod.default);
      grammarVersion += 1;
      for (const listener of grammarListeners) listener();
    })
    .catch(() => {
      /* keep plain monospace if dynamic import fails */
    })
    .finally(() => {
      loadingGrammars.delete(canonical);
    });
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

function extractText(node: ElementContent | Element): string {
  if (node.type === "text") return node.value;
  if (node.type === "element") {
    let out = "";
    for (const child of node.children) out += extractText(child);
    return out;
  }
  return "";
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

let sharedTransformer: HighlightTransformer | null = null;

export function rehypeHighlightShared(): HighlightTransformer {
  if (sharedTransformer) return sharedTransformer;
  const ll = getLowlight();
  const prefix = "hljs-";
  const name = "hljs";
  sharedTransformer = (tree: Root, file?: VFileLike) => {
    visitPreCode(tree, (node, parent) => {
      const lang = codeLanguage(node);
      if (lang === false || !lang) return;
      if (!Array.isArray(node.properties.className)) {
        node.properties.className = [];
      }
      if (!node.properties.className.includes(name)) {
        node.properties.className.unshift(name);
      }
      const text = extractText(node);
      const cacheKey = text.length <= MAX_CACHED_CODE_CHARS ? `${lang}\0${text}` : null;
      if (cacheKey !== null) {
        const cached = getCachedHighlight(cacheKey);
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
          requestLazyLanguage(lang);
          file?.message?.(`Cannot highlight as \`${lang}\`, it’s not registered`, {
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
      if (result.children.length > 0) {
        const children = result.children as ElementContent[];
        if (cacheKey !== null) putCachedHighlight(cacheKey, children);
        node.children = children;
      }
    });
    return undefined;
  };
  return sharedTransformer;
}

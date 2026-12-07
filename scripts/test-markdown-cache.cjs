// Tests for size-bounded Markdown and syntax-highlight caches.
//
//   node scripts/test-markdown-cache.cjs
//
// Guards four properties:
//   1. SizeBoundedLru bounds total payload weight (not entry count), evicts
//      oldest entries in LRU order, rejects oversized single entries, and lets
//      many small messages coexist without hitting a tiny entry-count cap.
//   2. rehypeHighlightShared matches eager rehype-highlight output across core
//      grammars and lazily loaded grammars (including aliases like rb, toml,
//      ktm, pluto, cpp).
//   3. highlightCache stays within MAX_HIGHLIGHT_CACHE_CHARS across large code
//      blocks and delivers a real speedup on cached repeat highlights.
//   4. Markdown.tsx uses SizeBoundedLru for its rendered cache and invalidates
//      it when a lazy highlight grammar finishes loading.

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { performance } = require("node:perf_hooks");

const ROOT = path.resolve(__dirname, "..");
const esbuild = require(path.join(ROOT, "node_modules", "esbuild"));

function bundleModule(entryCode) {
  const cacheDir = path.join(ROOT, "node_modules", ".cache", "test-markdown-cache");
  fs.mkdirSync(cacheDir, { recursive: true });
  const outFile = path.join(cacheDir, `bundle-${process.pid}-${Math.random().toString(36).slice(2)}.mjs`);
  esbuild.buildSync({
    stdin: { contents: entryCode, resolveDir: ROOT, loader: "tsx" },
    bundle: true,
    platform: "node",
    format: "esm",
    packages: "external",
    outfile: outFile,
  });
  return outFile;
}

function testSizeBoundedLru(SizeBoundedLru) {
  // Small entries: 1,000 x 10 chars = 10,000 chars fits cleanly under 12,000 maxWeight
  // (no artificial 256-entry count cap).
  const small = new SizeBoundedLru(12_000, 4_000);
  for (let i = 0; i < 1_000; i += 1) {
    assert.equal(small.set(`k${i}`, i, 10), true);
  }
  assert.equal(small.size, 1_000);
  assert.equal(small.weight, 10_000);

  // Large entries: 10 x 2,000 chars into 5,000 maxWeight keeps at most 2 entries (4,000 chars).
  const large = new SizeBoundedLru(5_000, 3_000);
  for (let i = 0; i < 10; i += 1) {
    assert.equal(large.set(`big${i}`, i, 2_000), true);
    assert.ok(large.weight <= 5_000, `weight exceeded cap: ${large.weight}`);
  }
  assert.equal(large.size, 2);
  assert.equal(large.weight, 4_000);
  assert.equal(large.has("big8"), true);
  assert.equal(large.has("big9"), true);
  assert.equal(large.has("big7"), false);

  // LRU promotion: touching big8 makes big9 the eviction target.
  assert.equal(large.get("big8"), 8);
  assert.equal(large.set("big10", 10, 2_000), true);
  assert.equal(large.has("big8"), true);
  assert.equal(large.has("big10"), true);
  assert.equal(large.has("big9"), false);

  // Oversized single entry is rejected without evicting existing entries.
  assert.equal(large.set("huge", 99, 3_001), false);
  assert.equal(large.size, 2);
  assert.equal(large.weight, 4_000);

  // Updating an existing key adjusts weight cleanly.
  assert.equal(large.set("big8", 88, 500), true);
  assert.equal(large.weight, 2_500);
  assert.equal(large.get("big8"), 88);

  large.clear();
  assert.equal(large.size, 0);
  assert.equal(large.weight, 0);
  console.log("PASS SizeBoundedLru: weight bound, no count cap, LRU order, oversize rejection");
}

async function testHighlightParityAndCache(mod) {
  const coreSamples = [
    ["ts", "export async function greet(name: string): Promise<string> { return `hi ${name}`; }"],
    ["js", "const xs = [1, 2, 3].map((x) => x * 2); console.log(xs);"],
    ["py", "def fib(n: int) -> int:\n    return n if n < 2 else fib(n - 1) + fib(n - 2)"],
    ["rust", "pub fn sum(xs: &[u32]) -> u32 { xs.iter().copied().sum() }"],
    ["go", "package main\nfunc main() { println(\"ok\") }"],
    ["sql", "SELECT id, name FROM users WHERE active = 1 ORDER BY id DESC;"],
    ["json", "{\"ok\": true, \"count\": 42, \"items\": [\"a\", \"b\"]}"],
    ["bash", "for f in *.ts; do echo \"$f\"; done"],
    ["diff", "--- a/foo.ts\n+++ b/foo.ts\n@@ -1 +1 @@\n-old\n+new\n"],
    ["yaml", "name: test\njobs:\n  build:\n    runs-on: ubuntu-latest\n"],
  ];

  for (const [lang, code] of coreSamples) {
    const md = `\`\`\`${lang}\n${code}\n\`\`\``;
    const expected = mod.renderFresh(md);
    const actual = mod.renderShared(md);
    assert.equal(actual, expected, `Core highlight mismatch for language=${lang}`);
  }

  // Lazy grammar loading + notification + parity across aliases.
  const lazySamples = [
    ["rb", "class Greeter\n  def hi(name)\n    puts \"hi #{name}\"\n  end\nend"],
    ["toml", "[package]\nname = \"demo\"\nversion = \"1.0.0\"\n"],
    ["cpp", "#include <vector>\nint main() { std::vector<int> v{1, 2, 3}; return (int)v.size(); }"],
    ["kt", "fun add(a: Int, b: Int): Int = a + b"],
    ["lua", "local function sq(x) return x * x end"],
  ];

  let notifications = 0;
  const unsub = mod.subscribeHighlightLanguageLoaded(() => {
    notifications += 1;
  });
  const versionBefore = mod.getHighlightLanguageVersion();

  for (const [lang, code] of lazySamples) {
    const md = `\`\`\`${lang}\n${code}\n\`\`\``;
    // First pass triggers async lazy grammar import.
    mod.renderShared(md);
  }
  // Wait briefly for the local dynamic imports to resolve.
  const deadline = Date.now() + 3_000;
  while (mod.getHighlightLanguageVersion() < versionBefore + lazySamples.length && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 15));
  }
  unsub();

  assert.equal(
    mod.getHighlightLanguageVersion(),
    versionBefore + lazySamples.length,
    "Expected all 5 lazy grammars to load and increment grammarVersion",
  );
  assert.equal(notifications, lazySamples.length);

  for (const [lang, code] of lazySamples) {
    const md = `\`\`\`${lang}\n${code}\n\`\`\``;
    assert.equal(
      mod.renderShared(md),
      mod.renderFresh(md),
      `Lazy highlight mismatch after load for alias=${lang}`,
    );
  }

  // Size bound guard on highlightCache: push 16 x 50 KB code blocks (800 KB total)
  // and verify cache weight stays <= MAX_HIGHLIGHT_CACHE_CHARS (512 KB).
  mod.clearHighlightCache();
  for (let i = 0; i < 16; i += 1) {
    const pad = `const block_${i} = "${"x".repeat(50_000)}";`;
    mod.renderShared(`\`\`\`ts\n${pad}\n\`\`\``);
    const stats = mod.getHighlightCacheStats();
    assert.ok(
      stats.chars <= stats.maxChars,
      `highlightCache exceeded size budget: ${stats.chars} > ${stats.maxChars}`,
    );
  }

  // Speedup guard: compare direct HAST highlight pass cold vs cached (eliminates
  // highlight.js work on repeat mounts), plus verify end-to-end render speedup.
  const heavyCode = Array.from(
    { length: 220 },
    (_, i) => `export function fn_${i}(a: number, b: string): Record<string, number> { return { [b]: a + ${i} }; }`,
  ).join("\n");
  const heavyMd = `\`\`\`ts\n${heavyCode}\n\`\`\``;

  mod.clearHighlightCache();
  const coldStart = performance.now();
  for (let i = 0; i < 15; i += 1) mod.highlightFreshHast("ts", heavyCode);
  const freshMs = performance.now() - coldStart;

  // Prime cache once, then measure 15 cached highlight passes.
  mod.highlightSharedHast("ts", heavyCode);
  const warmStart = performance.now();
  for (let i = 0; i < 15; i += 1) mod.highlightSharedHast("ts", heavyCode);
  const cachedMs = performance.now() - warmStart;

  const speedup = freshMs / Math.max(0.05, cachedMs);
  assert.ok(
    speedup >= 10.0,
    `Expected >=10.0x speedup from highlight cache, got ${speedup.toFixed(2)}x (fresh=${freshMs.toFixed(1)}ms cached=${cachedMs.toFixed(1)}ms)`,
  );
  // Also verify full ReactMarkdown render stays identical on repeat call.
  assert.equal(mod.renderShared(heavyMd), mod.renderFresh(heavyMd));
  console.log(
    `PASS highlight parity + cache: 10 core + 5 lazy aliases exact; 15x HAST highlight ${freshMs.toFixed(1)} -> ${cachedMs.toFixed(2)} ms (${speedup.toFixed(1)}x)`,
  );
}

function testMarkdownSourceGuards() {
  const mdSrc = fs.readFileSync(
    path.join(ROOT, "src", "renderer", "src", "components", "chat", "Markdown.tsx"),
    "utf8",
  );
  assert.match(mdSrc, /new SizeBoundedLru<string, React\.ReactElement>/);
  assert.match(mdSrc, /renderedCacheGrammarVersion/);
  assert.doesNotMatch(mdSrc, /MAX_RENDERED_MARKDOWN_CACHE\s*=\s*\d+/);
  console.log("PASS Markdown.tsx source guard: size-bounded LRU + grammarVersion invalidation");
}

async function main() {
  const outFile = bundleModule(`
    import React from "react";
    import { renderToStaticMarkup } from "react-dom/server";
    import ReactMarkdown from "react-markdown";
    import remarkGfm from "remark-gfm";
    import rehypeHighlight from "rehype-highlight";
    import { SizeBoundedLru } from "./src/renderer/src/lib/size-bounded-lru";
    import {
      rehypeHighlightShared,
      subscribeHighlightLanguageLoaded,
      getHighlightLanguageVersion,
      getHighlightCacheStats,
      clearHighlightCache,
    } from "./src/renderer/src/lib/rehype-highlight-shared";

    export {
      SizeBoundedLru,
      subscribeHighlightLanguageLoaded,
      getHighlightLanguageVersion,
      getHighlightCacheStats,
      clearHighlightCache,
    };

    const freshPlugin = rehypeHighlight();
    const sharedPlugin = rehypeHighlightShared();
    function makeCodeTree(lang, code) {
      return {
        type: "root",
        children: [
          {
            type: "element",
            tagName: "pre",
            properties: {},
            children: [
              {
                type: "element",
                tagName: "code",
                properties: { className: ["language-" + lang] },
                children: [{ type: "text", value: code }],
              },
            ],
          },
        ],
      };
    }
    export function highlightFreshHast(lang, code) {
      const tree = makeCodeTree(lang, code);
      freshPlugin(tree, { message() {} });
      return tree;
    }
    export function highlightSharedHast(lang, code) {
      const tree = makeCodeTree(lang, code);
      sharedPlugin(tree, { message() {} });
      return tree;
    }
    export function renderFresh(md) {
      return renderToStaticMarkup(
        React.createElement(ReactMarkdown, { remarkPlugins: [remarkGfm], rehypePlugins: [() => freshPlugin] }, md)
      );
    }
    export function renderShared(md) {
      return renderToStaticMarkup(
        React.createElement(ReactMarkdown, { remarkPlugins: [remarkGfm], rehypePlugins: [rehypeHighlightShared] }, md)
      );
    }
  `);

  try {
    const mod = await import(`file://${outFile}`);
    testSizeBoundedLru(mod.SizeBoundedLru);
    await testHighlightParityAndCache(mod);
    testMarkdownSourceGuards();
  } finally {
    fs.rmSync(outFile, { force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

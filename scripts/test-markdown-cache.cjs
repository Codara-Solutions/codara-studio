#!/usr/bin/env node
// test-runner: heavy (launches Chromium through Playwright)
"use strict";

// The size-bounded Markdown and highlight caches, and the lazily loaded
// highlight grammars.
//
//   node scripts/test-markdown-cache.cjs
//
// The rules worth pinning:
//
//   - SizeBoundedLru bounds total weight, not entry count, evicts the least
//     recently used first and refuses an entry above its single-entry cap.
//   - The shared highlighter gives exactly eager rehype-highlight's output,
//     for the core grammars and, once loaded, the lazy ones and their aliases.
//   - Both caches weigh entries in estimated heap bytes (characters times the
//     measured factor) and stay under their caps.
//   - A streaming render never stores in the highlight cache: each flush of a
//     growing block is a new key that would push the warm entries out.
//   - A settled reply renders once and is then served from the rendered
//     cache; when a lazy grammar it needed arrives, only that entry renders
//     again, now coloured.
//   - Share's one-pass render waits for the grammars its code needs, and so
//     does Copy as rich text, which uses it.
//   - Code that embeds a lazy grammar (a gql`...` query in JS/TS, ERB in
//     YAML, PHP in a PHP template) waits for it and is not cached half
//     coloured.
//   - A grammar whose import fails is logged once and not imported again.
//   - When a reply with prose above its code finishes streaming, the code
//     block keeps its DOM node, the selection and its Copy button state (a
//     real browser).

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const esbuild = require("esbuild");
const { chromium } = require("@playwright/test");

const ROOT = path.resolve(__dirname, "..");

let passed = 0;
async function test(name, fn) {
  await fn();
  passed += 1;
  console.log(`  PASS ${name}`);
}

const ENTRY = `
  import React from "react";
  import { renderToStaticMarkup } from "react-dom/server";
  import ReactMarkdown from "react-markdown";
  import remarkGfm from "remark-gfm";
  import rehypeHighlight from "rehype-highlight";
  export * as Highlight from "./src/renderer/src/lib/rehype-highlight-shared";
  export { SizeBoundedLru } from "./src/renderer/src/lib/size-bounded-lru";
  export {
    default as Markdown,
    renderSettledMarkdown,
    getRenderedMarkdownCacheStats,
    clearRenderedMarkdownCache,
    RENDERED_BYTES_PER_CHAR,
    MAX_RENDERED_MARKDOWN_BYTES,
  } from "./src/renderer/src/components/chat/Markdown";
  export { renderMarkdownDocument } from "./src/renderer/src/components/share/markdown";
  export { copyMarkdownAsRichText } from "./src/renderer/src/components/markdown-preview/richText";
  import { rehypeHighlightShared } from "./src/renderer/src/lib/rehype-highlight-shared";
  export { React, renderToStaticMarkup };
  const fresh = rehypeHighlight();
  export const freshHighlight = fresh;
  export const renderFresh = (md) =>
    renderToStaticMarkup(React.createElement(ReactMarkdown, { remarkPlugins: [remarkGfm], rehypePlugins: [() => fresh] }, md));
  export const renderShared = (md) =>
    renderToStaticMarkup(React.createElement(ReactMarkdown, { remarkPlugins: [remarkGfm], rehypePlugins: [rehypeHighlightShared] }, md));
`;

// A fresh copy of the modules (their caches and grammars start empty). Lazy
// grammars are bundled in, so their import() resolves in-process; `failing`
// makes the named grammar's module throw when the shared highlighter loads
// it (eager rehype-highlight, used here only for comparison, keeps its own).
async function load({ failing = null } = {}) {
  const plugins = [];
  if (failing) {
    plugins.push({
      name: "failing-grammar",
      setup(build) {
        build.onResolve({ filter: new RegExp(`^highlight\\.js/lib/languages/${failing}$`) }, (args) =>
          args.importer.endsWith("rehype-highlight-shared.ts")
            ? { path: failing, namespace: "failing-grammar" }
            : undefined,
        );
        build.onLoad({ filter: /.*/, namespace: "failing-grammar" }, () => ({
          contents: `globalThis.__grammarImports = (globalThis.__grammarImports ?? 0) + 1; throw new Error("grammar failed to load");`,
          loader: "js",
        }));
      },
    });
  }
  const out = await esbuild.build({
    stdin: { contents: ENTRY, resolveDir: ROOT, loader: "tsx", sourcefile: "entry.tsx" },
    bundle: true,
    format: "cjs",
    platform: "node",
    write: false,
    logLevel: "silent",
    jsx: "automatic",
    loader: { ".css": "empty" },
    external: ["mermaid"],
    alias: { "@shared": path.join(ROOT, "src", "shared") },
    define: { "process.env.NODE_ENV": '"production"' },
    tsconfig: path.join(ROOT, "tsconfig.web.json"),
    plugins,
  });
  const mod = { exports: {} };
  // eslint-disable-next-line no-new-func
  new Function("module", "exports", "require", out.outputFiles[0].text)(mod, mod.exports, require);
  return mod.exports;
}

const fence = (lang, code) => `\`\`\`${lang}\n${code}\n\`\`\``;

function testSizeBoundedLru(SizeBoundedLru) {
  const small = new SizeBoundedLru(12_000, 4_000);
  for (let i = 0; i < 1_000; i += 1) assert.equal(small.set(`k${i}`, i, 10), true);
  assert.equal(small.size, 1_000, "no entry-count cap");
  assert.equal(small.weight, 10_000);

  const large = new SizeBoundedLru(5_000, 3_000);
  for (let i = 0; i < 10; i += 1) {
    assert.equal(large.set(`big${i}`, i, 2_000), true);
    assert.ok(large.weight <= 5_000, `weight exceeded cap: ${large.weight}`);
  }
  assert.deepEqual([large.size, large.weight], [2, 4_000]);
  assert.deepEqual([large.has("big7"), large.has("big8"), large.has("big9")], [false, true, true]);

  // Reading big8 makes big9 the least recently used.
  assert.equal(large.get("big8"), 8);
  assert.equal(large.set("big10", 10, 2_000), true);
  assert.deepEqual([large.has("big8"), large.has("big9"), large.has("big10")], [true, false, true]);

  // Above the single-entry cap: refused, nothing evicted.
  assert.equal(large.set("huge", 99, 3_001), false);
  assert.deepEqual([large.size, large.weight], [2, 4_000]);

  assert.equal(large.set("big8", 88, 500), true);
  assert.equal(large.weight, 2_500);
  assert.equal(large.get("big8"), 88);
  large.clear();
  assert.deepEqual([large.size, large.weight], [0, 0]);
}

async function main() {
  const M = await load();
  const H = M.Highlight;

  await test("SizeBoundedLru: weight bound, no count cap, LRU order, oversize refused", () =>
    testSizeBoundedLru(M.SizeBoundedLru));

  await test("core grammars highlight exactly as eager rehype-highlight does", () => {
    const samples = [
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
    for (const [lang, code] of samples) {
      assert.equal(M.renderShared(fence(lang, code)), M.renderFresh(fence(lang, code)), lang);
    }
  });

  await test("lazy grammars load on first use, notify once each, then match rehype-highlight", async () => {
    const samples = [
      ["rb", "class Greeter\n  def hi(name)\n    puts \"hi #{name}\"\n  end\nend"],
      ["toml", "[package]\nname = \"demo\"\nversion = \"1.0.0\"\n"],
      ["cpp", "#include <vector>\nint main() { std::vector<int> v{1, 2, 3}; return (int)v.size(); }"],
      ["kt", "fun add(a: Int, b: Int): Int = a + b"],
      ["lua", "local function sq(x) return x * x end"],
    ];
    let notified = 0;
    const unsubscribe = H.subscribeHighlightLanguageLoaded(() => {
      notified += 1;
    });
    const version = H.getHighlightLanguageVersion();
    for (const [lang, code] of samples) {
      assert.doesNotMatch(M.renderShared(fence(lang, code)), /hljs-/, `${lang} is not loaded yet`);
    }
    await H.ensureHighlightLanguages(samples.map(([lang, code]) => fence(lang, code)).join("\n\n"));
    unsubscribe();
    assert.equal(H.getHighlightLanguageVersion(), version + samples.length);
    assert.equal(notified, samples.length);
    for (const [lang, code] of samples) {
      assert.equal(M.renderShared(fence(lang, code)), M.renderFresh(fence(lang, code)), lang);
    }
  });

  await test("the highlight cache weighs in estimated bytes and stays under its cap", () => {
    H.clearHighlightCache();
    const block = (i, size) => `const block_${i} = "${"x".repeat(size)}";`;
    M.renderShared(fence("ts", block(0, 1_000)));
    const one = H.getHighlightCacheStats();
    assert.equal(one.entries, 1);
    // The code text a fence gives ends in its newline.
    assert.equal(one.bytes, (block(0, 1_000).length + 1) * H.HIGHLIGHT_BYTES_PER_CHAR);
    for (let i = 1; i < 40; i += 1) {
      M.renderShared(fence("ts", block(i, 15_000)));
      const stats = H.getHighlightCacheStats();
      assert.ok(stats.bytes <= stats.maxBytes, `${stats.bytes} > ${stats.maxBytes}`);
    }
    assert.equal(H.getHighlightCacheStats().maxBytes, H.MAX_HIGHLIGHT_CACHE_BYTES);
    H.clearHighlightCache();
    M.renderShared(fence("ts", block(99, H.MAX_CACHED_CODE_CHARS + 1)));
    assert.equal(H.getHighlightCacheStats().entries, 0, "a block above the single-entry cap is not cached");
  });

  await test("a streaming render never stores in the highlight cache", () => {
    H.clearHighlightCache();
    M.clearRenderedMarkdownCache();
    // Warm entries a long streamed block must not push out.
    for (let i = 0; i < 40; i += 1) {
      M.renderToStaticMarkup(M.React.createElement(M.Markdown, { text: fence("ts", `const warm_${i} = ${i};`) }));
    }
    const warm = H.getHighlightCacheStats();
    assert.equal(warm.entries, 40);
    const lines = Array.from({ length: 200 }, (_, n) => `export const value_${n} = compute(${n}, "${"y".repeat(20)}");`);
    for (let n = 1; n <= lines.length; n += 10) {
      const closed = n === lines.length;
      const text = `Here it is:\n\n\`\`\`ts\n${lines.slice(0, n).join("\n")}${closed ? "\n```" : ""}`;
      M.renderToStaticMarkup(M.React.createElement(M.Markdown, { text, streaming: true }));
    }
    assert.deepEqual(H.getHighlightCacheStats(), warm, "the streamed prefixes left the cache as it was");
    assert.equal(M.getRenderedMarkdownCacheStats().entries, 40, "nor did they reach the rendered cache");
    const final = `Here it is:\n\n${fence("ts", lines.join("\n"))}`;
    const html = M.renderToStaticMarkup(M.React.createElement(M.Markdown, { text: final }));
    assert.match(html, /hljs-keyword/);
    assert.equal(H.getHighlightCacheStats().entries, 41, "the settled reply is cached once");
  });

  await test("a settled reply is served from the rendered cache, weighed in estimated bytes", () => {
    M.clearRenderedMarkdownCache();
    const text = `Some **bold** prose and a list:\n\n- one\n- two\n\n${fence("py", "print('hi')")}`;
    const first = M.renderSettledMarkdown(text);
    assert.equal(M.renderSettledMarkdown(text), first, "the second render is the cached element");
    const stats = M.getRenderedMarkdownCacheStats();
    assert.deepEqual(stats, { entries: 1, bytes: text.length * M.RENDERED_BYTES_PER_CHAR, maxBytes: M.MAX_RENDERED_MARKDOWN_BYTES });
    for (let i = 0; i < 400; i += 1) {
      M.renderSettledMarkdown(`Reply ${i}: ${"word ".repeat(200)}`);
      const now = M.getRenderedMarkdownCacheStats();
      assert.ok(now.bytes <= now.maxBytes, `${now.bytes} > ${now.maxBytes}`);
    }
    assert.notEqual(M.renderSettledMarkdown(text), first, "the oldest entry was evicted");
    const huge = `${"long reply ".repeat(4_000)}`;
    const before = M.getRenderedMarkdownCacheStats().entries;
    M.renderSettledMarkdown(huge);
    assert.equal(M.getRenderedMarkdownCacheStats().entries, before, "a reply above the single-entry cap is not cached");
  });

  await test("a grammar that arrives re-renders only the cached replies that needed it", async () => {
    M.clearRenderedMarkdownCache();
    const perl = `Run:\n\n${fence("perl", "my $name = 'world';\nprint \"hello $name\\n\";")}`;
    const python = `And:\n\n${fence("python", "print('ok')")}`;
    const plainPerl = M.renderSettledMarkdown(perl);
    const pythonElement = M.renderSettledMarkdown(python);
    assert.doesNotMatch(M.renderToStaticMarkup(plainPerl), /hljs-/);
    assert.equal(M.renderSettledMarkdown(perl), plainPerl, "cached while the grammar loads");
    let notified = 0;
    const unsubscribe = H.subscribeHighlightLanguageLoaded(() => {
      notified += 1;
    });
    await H.ensureHighlightLanguages(perl);
    unsubscribe();
    assert.equal(notified, 1, "mounted blocks are told to render again");
    const colouredPerl = M.renderSettledMarkdown(perl);
    assert.notEqual(colouredPerl, plainPerl);
    assert.match(M.renderToStaticMarkup(colouredPerl), /hljs-/);
    assert.equal(M.renderSettledMarkdown(python), pythonElement, "a reply without perl keeps its entry");
    assert.equal(M.renderSettledMarkdown(perl), colouredPerl);
  });

  await test("Share waits for the lazy grammars its code needs", async () => {
    assert.equal(H.isHighlightLanguageLoaded("java"), false, "java is loaded by nothing before this");
    const html = await M.renderMarkdownDocument(
      `# Shared\n\n${fence("java", "public class Main { int count = 1; }")}\n\n` +
        "1. In a list:\n\n   ```cs\n   namespace Demo {}\n   ```\n\n" +
        `<pre><code class="language-swift">let x = 1</code></pre>`,
      "Shared",
    );
    assert.match(html, /<span class="hljs-keyword">public<\/span>/);
    assert.match(html, /<span class="hljs-keyword">namespace<\/span>/, "a fence inside a list counts");
    assert.match(html, /<span class="hljs-keyword">let<\/span>/, "raw HTML code blocks count too");
  });

  await test("Copy as rich text waits for the lazy grammars too, with the source as plain text", async () => {
    const C = await load();
    assert.equal(C.Highlight.isHighlightLanguageLoaded("java"), false, "a fresh copy has no java yet");
    const written = [];
    class ClipboardItem {
      constructor(items) {
        this.items = items;
      }
    }
    const navigator = globalThis.navigator;
    const before = Object.getOwnPropertyDescriptor(navigator, "clipboard");
    const hadItem = "ClipboardItem" in globalThis;
    const item = globalThis.ClipboardItem;
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { write: async (items) => written.push(...items), writeText: async () => assert.fail("fell back to plain text") },
    });
    globalThis.ClipboardItem = ClipboardItem;
    try {
      const text = `# Copied\n\n${fence("java", "public class Main { int count = 1; }")}\n\n${fence("mermaid", "graph TD; A-->B")}`;
      await C.copyMarkdownAsRichText(text);
      assert.equal(written.length, 1);
      const html = await written[0].items["text/html"].text();
      assert.match(html, /<h1>Copied<\/h1>/);
      assert.match(html, /<span class="hljs-keyword">public<\/span>/, "the java grammar was loaded first");
      assert.match(html, /<code class="[^"]*language-mermaid">graph TD; A--&gt;B\n<\/code>/, "a diagram stays as its source");
      assert.doesNotMatch(html, /<html|<style/, "a fragment, not a page");
      assert.equal(await written[0].items["text/plain"].text(), text);
    } finally {
      if (before) Object.defineProperty(navigator, "clipboard", before);
      else delete navigator.clipboard;
      if (hadItem) globalThis.ClipboardItem = item;
      else delete globalThis.ClipboardItem;
    }
  });

  await test("a grammar that fails to import is logged once and not imported again", async () => {
    const F = await load({ failing: "lua" });
    const warnings = [];
    const warn = console.warn;
    console.warn = (...args) => warnings.push(args.map(String).join(" "));
    try {
      globalThis.__grammarImports = 0;
      const first = fence("lua", "local x = 1");
      F.renderSettledMarkdown(first);
      await F.Highlight.ensureHighlightLanguages(first);
      for (let i = 0; i < 5; i += 1) {
        const html = F.renderToStaticMarkup(F.renderSettledMarkdown(fence("lua", `local y_${i} = ${i}`)));
        assert.doesNotMatch(html, /hljs-/);
      }
      await F.Highlight.ensureHighlightLanguages(fence("lua", "local z = 2"));
      assert.equal(globalThis.__grammarImports, 1, "imported once");
      assert.equal(warnings.length, 1, "logged once");
      assert.match(warnings[0], /lua grammar/);
      assert.equal(F.Highlight.getHighlightLanguageVersion(), 0, "no load was announced");
    } finally {
      console.warn = warn;
      delete globalThis.__grammarImports;
    }
  });

  await test("a <br> or a block element in raw HTML code is a line break, as in rehype-highlight", () => {
    const element = (tagName, children) => ({ type: "element", tagName, properties: {}, children });
    const text = (value) => ({ type: "text", value });
    const tree = (children) => ({
      type: "root",
      children: [{
        type: "element", tagName: "pre", properties: {},
        children: [{ type: "element", tagName: "code", properties: { className: ["language-js"] }, children }],
      }],
    });
    const cases = [
      () => [text("a();"), element("br", []), text("b();")],
      () => [element("p", [text("a()")]), element("p", [text("b()")])],
      () => [element("div", [text("let x")]), element("div", [text("= 1")])],
    ];
    for (const children of cases) {
      const shared = tree(children());
      const eager = tree(children());
      H.rehypeHighlightShared()(shared);
      M.freshHighlight(eager);
      assert.deepEqual(shared, eager);
    }
  });

  await test("every alias a lazy grammar declares asks for that grammar", async () => {
    const hljs = require("highlight.js");
    const F = await load();
    const lazy = ["arduino", "c", "cpp", "csharp", "graphql", "ini", "java", "kotlin", "less", "lua", "makefile", "objectivec", "perl", "php", "php-template", "python-repl", "r", "ruby", "scss", "swift", "vbnet", "wasm"];
    for (const name of lazy) {
      const aliases = require(`highlight.js/lib/languages/${name}`)(hljs).aliases ?? [];
      for (const alias of [name, ...aliases]) {
        const { pending } = F.Highlight.renderWithPendingLanguages(() => F.renderShared(fence(alias, "x")));
        assert.deepEqual(pending, [name], `${alias} asks for ${name}`);
      }
    }
  });

  await test("code that embeds a lazy grammar is coloured as rehype-highlight colours it", async () => {
    const hljs = require("highlight.js");
    // A fresh copy: graphql, ruby and php are not loaded yet.
    const F = await load();
    const hosts = [
      ["javascript", "graphql", "const Q = gql`query { user(id: 1) { name } }`;"],
      ["typescript", "graphql", "export const Q = gql`query User { user(id: 1) { name } }`;"],
      ["yaml", "ruby", 'database: <%= ENV["DB"] %>\npool: <%= 5 + 1 %>'],
      ["php-template", "php", "<p><?php echo $name; ?></p>"],
    ];
    const samples = [];
    for (const [host, needs, code] of hosts) {
      for (const alias of [host, ...(hljs.getLanguage(host).aliases ?? [])]) samples.push([alias, needs, code]);
    }
    const settled = F.renderSettledMarkdown(fence("ts", hosts[1][2]));
    assert.doesNotMatch(F.renderToStaticMarkup(settled), /language-graphql/, "the query is still plain");
    for (const [alias, needs, code] of samples) {
      assert.equal(F.Highlight.isHighlightLanguageLoaded(needs), false, `${needs} is not loaded yet`);
      // php-template is itself lazy: its first render only asks for it.
      if (alias === "php-template") await F.Highlight.ensureHighlightLanguages(fence("php-template", "x"));
      const { pending } = F.Highlight.renderWithPendingLanguages(() => F.renderShared(fence(alias, code)));
      assert.deepEqual(pending, [needs], `${alias} asks for ${needs}`);
    }
    assert.equal(F.Highlight.getHighlightCacheStats().entries, 0, "nothing half coloured was cached");
    await F.Highlight.ensureHighlightLanguages(samples.map(([alias, , code]) => fence(alias, code)).join("\n\n"));
    for (const [alias, needs, code] of samples) {
      assert.ok(F.Highlight.isHighlightLanguageLoaded(needs), `${needs} loaded`);
      assert.equal(F.renderShared(fence(alias, code)), M.renderFresh(fence(alias, code)), alias);
    }
    assert.notEqual(F.renderSettledMarkdown(fence("ts", hosts[1][2])), settled, "the cached reply rendered again");
    assert.ok(F.Highlight.getHighlightCacheStats().entries > 0, "now cached");
    // Code without the embedded part does not wait for it.
    const G = await load();
    const { pending } = G.Highlight.renderWithPendingLanguages(() => G.renderShared(fence("ts", "const n: number = 1;")));
    assert.deepEqual(pending, []);
    assert.equal(G.Highlight.getHighlightCacheStats().entries, 1);
    // Share loads them before its one-pass render.
    const share = await G.renderMarkdownDocument(fence("ts", hosts[1][2]), "Shared");
    assert.ok(share.includes(M.renderFresh(fence("ts", hosts[1][2]))), "Share colours the query");
  });

  await testSettleInBrowser();

  console.log(`\n${passed} passed`);
}

// --- A reply finishing in a real browser -----------------------------------

async function launchBrowser() {
  try {
    return await chromium.launch();
  } catch (error) {
    const cache = path.join(os.homedir(), process.platform === "darwin" ? "Library/Caches/ms-playwright" : ".cache/ms-playwright");
    const candidates = [];
    for (const directory of fs.existsSync(cache) ? fs.readdirSync(cache) : []) {
      for (const binary of ["chrome-headless-shell-mac-arm64/chrome-headless-shell", "chrome-headless-shell-mac-x64/chrome-headless-shell", "chrome-headless-shell-linux64/chrome-headless-shell", "chrome-linux/headless_shell"]) {
        const candidate = path.join(cache, directory, binary);
        if (fs.existsSync(candidate)) candidates.push(candidate);
      }
    }
    if (!candidates.length) throw error;
    return chromium.launch({ executablePath: candidates.sort().pop() });
  }
}

async function testSettleInBrowser() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "markdown-settle-"));
  let browser;
  try {
    await esbuild.build({
      stdin: {
        contents: `
          import React from "react";
          import { createRoot } from "react-dom/client";
          import Markdown from "./src/renderer/src/components/chat/Markdown";
          // Prose above the fence, as most replies have: the reply is cut in
          // two pieces while it streams.
          const text = "Here it is:\\n\\n\`\`\`ts\\nconst answer: number = 42;\\n\`\`\`";
          window.spark = { clipboard: { writeText: async () => undefined } };
          function Harness() {
            const [streaming, setStreaming] = React.useState(true);
            window.__settle = () => setStreaming(false);
            return <div data-streaming={String(streaming)}><Markdown text={text} streaming={streaming} /></div>;
          }
          createRoot(document.getElementById("root")).render(<Harness />);
        `,
        resolveDir: ROOT,
        sourcefile: "settle.tsx",
        loader: "tsx",
      },
      bundle: true,
      platform: "browser",
      format: "iife",
      outfile: path.join(directory, "settle.js"),
      jsx: "automatic",
      loader: { ".css": "empty" },
      external: ["mermaid"],
      alias: { "@shared": path.join(ROOT, "src", "shared") },
      logLevel: "silent",
      define: { "process.env.NODE_ENV": '"production"' },
    });
    fs.writeFileSync(
      path.join(directory, "settle.html"),
      `<!doctype html><html><body><div id="root"></div><script src="settle.js"></script></body></html>`,
    );
    browser = await launchBrowser();
    const page = await browser.newPage();
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.goto("file://" + path.join(directory, "settle.html"));
    await page.waitForSelector(".cora-md pre");

    await test("a finished reply keeps its code block's DOM node, selection and Copy state", async () => {
      await page.evaluate(() => {
        window.__pre = document.querySelector(".cora-md pre");
      });
      await page.click(".cora-md-code__copy");
      await page.waitForSelector('.cora-md-code__copy[title="Copied"]');
      await page.evaluate(() => window.getSelection().selectAllChildren(window.__pre.querySelector("code")));
      await page.evaluate(() => window.__settle());
      await page.waitForSelector('[data-streaming="false"] .cora-md .hljs-keyword');
      assert.equal(
        await page.evaluate(() => window.__pre.isConnected && document.querySelector(".cora-md pre") === window.__pre),
        true,
        "the same <pre> is still on screen",
      );
      assert.equal(await page.getAttribute(".cora-md-code__copy", "title"), "Copied", "Copy kept its state");
      assert.equal(
        await page.evaluate(() => window.getSelection().toString()),
        "const answer: number = 42;",
        "the selection is still the code",
      );
      assert.deepEqual(errors, []);
    });
  } finally {
    await browser?.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});

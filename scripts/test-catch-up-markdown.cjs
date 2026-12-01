#!/usr/bin/env node
"use strict";

// Unit tests for an open Catch-up note drawn as Markdown
// (src/renderer/src/components/catch-up/CatchUpMarkdown.tsx, with
// remarkCatchUpLinks and splitCatchUpMarkdown from src/shared/catch-up-body.ts):
// the link rules the panel's own reader had hold on the rendered note (the
// address shown is the address opened, an address stops at an invisible
// format character, owner/repo#123 is a GitHub link, only web links), HTML
// in a note is text, a picture is never fetched, and a table is a grid and
// records, never pipes. Rendered to static HTML with react-dom/server.
// Every text here is invented. Temporary files only.

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const esbuild = require("esbuild");

const ROOT = path.resolve(__dirname, "..");
const read = (file) => fs.readFileSync(path.join(ROOT, file), "utf8");

async function load(dir) {
  const outfile = path.join(dir, "markdown.cjs");
  await esbuild.build({
    stdin: {
      contents: `import React from "react";
        import { renderToStaticMarkup } from "react-dom/server";
        import CatchUpMarkdown from "./src/renderer/src/components/catch-up/CatchUpMarkdown";
        import { CatchUpBody } from "./src/renderer/src/components/catch-up/CatchUpBody";
        export { catchUpListMarkdown, splitCatchUpMarkdown } from "./src/shared/catch-up-body";
        export { parseCatchUpReport } from "./src/shared/catch-up";
        export function render(markdown) {
          return renderToStaticMarkup(React.createElement(CatchUpMarkdown, { markdown, onLink: () => {} }));
        }
        // Before the renderer has loaded: what the row shows at once.
        export function fallback(markdown) {
          return renderToStaticMarkup(React.createElement(CatchUpBody, { markdown, onLink: () => {} }));
        }`,
      resolveDir: ROOT,
      sourcefile: "harness.tsx",
      loader: "tsx",
    },
    outfile,
    bundle: true,
    platform: "node",
    format: "cjs",
    jsx: "automatic",
    alias: { "@shared": path.join(ROOT, "src", "shared") },
    define: { "process.env.NODE_ENV": '"production"' },
    logLevel: "silent",
  });
  return require(outfile);
}

const TESTS = [];
const test = (name, fn) => TESTS.push({ name, fn });

const decode = (html) => html.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#x27;/g, "'").replace(/&amp;/g, "&");
const text = (html) => decode(html.replace(/<[^>]*>/g, ""));
function links(html) {
  return [...html.matchAll(/<a href="([^"]*)"[^>]*>(.*?)<\/a>/g)].map((match) => [decode(match[1]), text(match[2])]);
}

test("text that reads as an address shows the address it opens", ({ render }) => {
  const html = render("[https://good.example](https://other.example/x) and [example.com](https://other.example/y) and [the guide](https://other.example/z)");
  assert.deepEqual(links(html), [
    ["https://other.example/x", "https://other.example/x"],
    ["https://other.example/y", "https://other.example/y"],
    ["https://other.example/z", "the guide"],
  ]);
});

test("an address stops at an invisible format character, a Markdown link holding one is no link", ({ render }) => {
  assert.deepEqual(links(render("see https://example.com/files/‮gpj.exe now")), [["https://example.com/files/", "https://example.com/files/"]], "a right-to-left override ends it");
  assert.deepEqual(links(render("see https://exa​mple.com/a")), [["https://exa", "https://exa"]], "so does a zero-width space");
  assert.deepEqual(links(render("[the guide](https://example.com/‮abc)")), [["https://example.com/", "https://example.com/"]], "only the address up to it, shown as it opens");
  assert.deepEqual(links(render("in a table:\n\n| Where |\n|---|\n| https://example.com/files/‮gpj.exe |")).map(([href]) => href), ["https://example.com/files/", "https://example.com/files/"], "in a table too (grid and records)");
});

test("owner/repo#123 is a GitHub link, a path with a # is not, only web links are links", ({ render }) => {
  assert.deepEqual(links(render("edit src/main/file#12 and example-org/garden#7")), [["https://github.com/example-org/garden/pull/7", "example-org/garden#7"]]);
  assert.deepEqual(links(render("[click](javascript:alert(1)) and [data](data:text/html,x) and [mail](mailto:a@example.com) and <https://example.com/ok>")), [["https://example.com/ok", "https://example.com/ok"]]);
  assert.deepEqual(links(render("Read https://en.wikipedia.org/wiki/Foo_(bar), then stop. [guide](https://example.com/a_(b))")).map(([href]) => href), [
    "https://en.wikipedia.org/wiki/Foo_(bar)",
    "https://example.com/a_(b)",
  ]);
  assert.deepEqual(links(render("**see https://example.com/deep** and `https://example.com/code`")).map(([href]) => href), ["https://example.com/deep"], "inside bold yes, inside code no");
});

test("a link's words keep their marks drawn; words that hold an address or hide characters show the real one", ({ render }) => {
  const html = render("See [`src/garden.ts`](https://example.com/a) and [the *guide* **now**](https://example.com/g) and [~~old~~](https://example.com/o)");
  assert.match(html, /<a href="https:\/\/example.com\/a"[^>]*><code>src\/garden.ts<\/code><\/a>/);
  assert.match(html, /<a href="https:\/\/example.com\/g"[^>]*>the <em>guide<\/em> <strong>now<\/strong><\/a>/);
  assert.match(html, /<a href="https:\/\/example.com\/o"[^>]*><del>old<\/del><\/a>/);
  assert.doesNotMatch(text(html), /[`*~]/);
  assert.deepEqual(links(render("[x https://good.example](https://other.example/1) [`good.example/x`](https://other.example/2) [\u202Eelpmaxe.doog](https://other.example/3)")).map(([, shown]) => shown), [
    "https://other.example/1",
    "https://other.example/2",
    "https://other.example/3",
  ]);
});

test("HTML in a note is text, never an element", ({ render }) => {
  const html = render('Before <b onclick="x()">bold</b> and <script>alert(1)</script>\n\n<div class="x">block</div>\n\n<img src="https://example.com/t.png">');
  assert.doesNotMatch(html, /<(?:b|script|img)\b|<div class="x"/);
  assert.match(text(html), /Before <b onclick="x\(\)">bold<\/b> and <script>alert\(1\)<\/script>/);
  assert.match(text(html), /<div class="x">block<\/div>/);
});

test("a picture is never fetched: it is a link to its address", ({ render }) => {
  const html = render("![a chart](https://example.com/chart.png) and ![](https://example.com/bare.png) and ![local](./x.png)");
  assert.doesNotMatch(html, /<img\b/);
  assert.deepEqual(links(html), [
    ["https://example.com/chart.png", "a chart"],
    ["https://example.com/bare.png", "https://example.com/bare.png"],
  ]);
  assert.match(text(html), /\[local\]\(\.\/x\.png\)/, "one that is no web address stays its words");
});

test("a table is a grid and records, never pipes; four columns are records alone", ({ render }) => {
  const three = render("| Topic | How far back | How I know |\n|---|---|---|\n| First kind | Since the start | Measured today |\n| Second kind | | Read in the log |");
  assert.doesNotMatch(text(three), /\||---/);
  assert.match(three, /<div class="catch-up-md__table" data-columns="3"><div class="catch-up-md__grid"><table>/);
  const records = three.slice(three.indexOf("catch-up-md__records"));
  assert.match(records, /<div class="catch-up-md__record-title">First kind<\/div><div class="catch-up-md__field"><span class="catch-up-md__field-name">How far back<\/span> <span class="catch-up-md__field-value">Since the start<\/span><\/div>/);
  assert.match(records, /<div class="catch-up-md__record-title">Second kind<\/div><div class="catch-up-md__field"><span class="catch-up-md__field-name">How I know<\/span>/, "an empty cell gives no line");
  const four = render("| A | B | C | D |\n|---|---|---|---|\n| 1 | 2 | 3 | 4 |");
  assert.match(four, /class="catch-up-md__table is-records" data-columns="4"><div class="catch-up-md__records"/);
  assert.doesNotMatch(four, /<table>/);
});

test("a table under a report's step is drawn as a table in the open row", ({ render, parseCatchUpReport, catchUpListMarkdown }) => {
  const report = parseCatchUpReport("**Verified**\n- Benchmarked both caches\n  - on the staging box\n| case | ms |\n|---|---|\n| cold | 120 |");
  const html = render(catchUpListMarkdown(report.md.verified));
  assert.match(html, /<li>\s*<p>on the staging box<\/p>[^]*<table>[^]*<td>cold<\/td><td>120<\/td>/);
  assert.doesNotMatch(text(html), /\||---/);
});

test("quotes, headings of every level, nested lists, code, strike and task lists", ({ render }) => {
  const html = render(
    [
      "# One",
      "### Three",
      "###### Six",
      "> A quoted line",
      "",
      "- Outer **bold** *italic* ~~old~~",
      "  1. Inner step",
      "- [x] Done task",
      "",
      "```ts",
      "const garden = 1;",
      "```",
      "",
      "```mermaid",
      "graph TD; A-->B",
      "```",
    ].join("\n"),
  );
  for (const tag of ["h1", "h3", "h6", "blockquote", "strong", "em", "del", "ul", "ol"]) assert.match(html, new RegExp(`<${tag}[ >]`), tag);
  assert.match(html, /<ul[^>]*>\s*<li>Outer [^]*<ol>\s*<li>Inner step<\/li>/);
  assert.match(html, /<li class="task-list-item"><input type="checkbox" disabled="" checked=""\/?> Done task/);
  assert.match(html, /<pre class="catch-up-md__pre"><code class="language-ts">const garden = 1;\n<\/code><\/pre>/);
  assert.match(html, /<code class="language-mermaid">graph TD; A--&gt;B\n<\/code>/, "a diagram is its text, never drawn");
  assert.doesNotMatch(html, /<svg|hljs/);
  assert.match(render("Text[^1]\n\n[^1]: a note"), /<h2 class="sr-only"[^>]*>Footnotes<\/h2>/, "the footnotes heading is for screen readers (catch-up.css hides it)");
  assert.match(read("src/renderer/src/components/catch-up/catch-up.css"), /\.catch-up-md \.sr-only \{[^}]*clip-path: inset\(50%\)/);
});

test("until the renderer loads, the row shows plain lines: cells for a table, code as written", ({ fallback }) => {
  const html = fallback("Topic | Weeks\n--- | ---\nFirst | 3\n\n> ## A quoted heading\n\n- one\n- two\n  - nested\n\n```sh\n# install the beds\nnpm run plant\n```");
  assert.match(html, /data-testid="catch-up-plain"/);
  assert.deepEqual([...html.matchAll(/<p class="catch-up__para">(.*?)<\/p>/g)].map((match) => decode(match[1])), [
    "Topic, Weeks; First, 3",
    "A quoted heading",
    "one",
    "two",
    "nested",
    "# install the beds",
    "npm run plant",
  ]);
});

test("the headline is the opening paragraph; a note that opens on a block has none", ({ splitCatchUpMarkdown }) => {
  assert.deepEqual(splitCatchUpMarkdown("Approve the move?\n   1. Stop the sync\n   2. Copy the files"), { head: "Approve the move?", rest: "1. Stop the sync\n2. Copy the files" });
  assert.deepEqual(splitCatchUpMarkdown("Two lines\nof one paragraph\n\nThen more."), { head: "Two lines of one paragraph", rest: "Then more." });
  assert.deepEqual(splitCatchUpMarkdown("| A | B |\n|---|---|\n| 1 | 2 |"), { head: null, rest: "| A | B |\n|---|---|\n| 1 | 2 |" });
  assert.deepEqual(splitCatchUpMarkdown("A | B\n---|---\n1 | 2"), { head: null, rest: "A | B\n---|---\n1 | 2" }, "a table's header with no pipe in front is no headline");
  assert.deepEqual(splitCatchUpMarkdown("Intro line\nA | B\n---|---\n1 | 2").head, "Intro line");
  assert.equal(splitCatchUpMarkdown("> quoted").head, null);
  assert.equal(splitCatchUpMarkdown("## Heading").head, null);
  assert.equal(splitCatchUpMarkdown("- item").head, null);
  for (const hidden of ["\u200B# Seed tray heading", "\u034F| Bed | Rows |", "\u3164> quoted"]) assert.equal(splitCatchUpMarkdown(hidden).head, null, "an unseen character in front hides no mark");
});

(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "catch-up-markdown-"));
  let failed = 0;
  try {
    const mod = await load(dir);
    for (const { name, fn } of TESTS) {
      try {
        await fn(mod);
        console.log(`ok - ${name}`);
      } catch (err) {
        failed += 1;
        console.log(`not ok - ${name}`);
        console.log(err);
      }
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  console.log(failed ? `${failed} of ${TESTS.length} failed` : `${TESTS.length} passed`);
  process.exit(failed ? 1 : 0);
})();

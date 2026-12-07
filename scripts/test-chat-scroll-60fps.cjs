"use strict";

// Regression guards for chat scroll containment, hoisted Virtuoso props,
// and idle Markdown pre-warming.

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { pathToFileURL } = require("node:url");

const ROOT = path.resolve(__dirname, "..");
const esbuild = require(path.join(ROOT, "node_modules", "esbuild"));

async function bundleMarkdownPrewarm() {
  const cacheDir = path.join(ROOT, "node_modules", ".cache", "test-chat-scroll-60fps");
  fs.mkdirSync(cacheDir, { recursive: true });
  const outFile = path.join(cacheDir, `md-${process.pid}-${Math.random().toString(36).slice(2)}.mjs`);
  await esbuild.build({
    entryPoints: [path.join(ROOT, "src/renderer/src/components/chat/Markdown.tsx")],
    bundle: true,
    platform: "node",
    format: "esm",
    packages: "external",
    alias: {
      "@shared/tab-links": path.join(ROOT, "src/shared/tab-links.ts"),
    },
    plugins: [
      {
        name: "stub-renderer-bridges",
        setup(build) {
          build.onResolve({ filter: /tabLinkBridge$/ }, () => ({
            path: "stub:tabLinkBridge",
            namespace: "stub",
          }));
          build.onLoad({ filter: /.*/, namespace: "stub" }, () => ({
            contents: "export function openTabLink() {}",
            loader: "js",
          }));
        },
      },
    ],
    outfile: outFile,
  });
  return outFile;
}

async function main() {
  // 1. Live behavior of prewarmRenderedMarkdown and cache headroom cap.
  const bundlePath = await bundleMarkdownPrewarm();
  try {
    const md = await import(pathToFileURL(bundlePath).href);
    const sample = "### Check\n\n```ts\nexport const x = 42;\n```\n";
    assert.equal(md.isRenderedMarkdownCached(sample), false);
    assert.equal(md.prewarmRenderedMarkdown(sample), "parsed");
    assert.equal(md.isRenderedMarkdownCached(sample), true);
    assert.equal(md.prewarmRenderedMarkdown(sample), "cached");
    assert.equal(md.prewarmRenderedMarkdown(""), "skipped");

    // Oversized block (> 128 KiB single-entry cap) must be skipped cleanly.
    const huge = "a".repeat(130 * 1024);
    assert.equal(md.prewarmRenderedMarkdown(huge), "skipped");
    assert.equal(md.isRenderedMarkdownCached(huge), false);

    // Pre-warming must stop at the 75% headroom cap (384 KiB) without evicting
    // the earlier entry (sample).
    let skipped = false;
    for (let i = 0; i < 40; i += 1) {
      const block = `Block ${i}\n\n` + "x".repeat(12 * 1024);
      const outcome = md.prewarmRenderedMarkdown(block);
      if (outcome === "skipped") {
        skipped = true;
        break;
      }
    }
    assert.equal(skipped, true, "prewarmRenderedMarkdown must stop at its headroom ceiling");
    assert.equal(
      md.isRenderedMarkdownCached(sample),
      true,
      "prewarmRenderedMarkdown must not evict live cached entries",
    );
  } finally {
    fs.rmSync(bundlePath, { force: true });
  }

  // 2. ChatConversation invariants: keep initialItemCount 24, hoist Virtuoso
  //    props and formatters, and pause idle pre-warming while scrolling.
  const convSrc = fs.readFileSync(
    path.join(ROOT, "src/renderer/src/components/chat/ChatConversation.tsx"),
    "utf8",
  );
  assert.ok(
    convSrc.includes("initialItemCount={Math.min(rowCount, 24)}"),
    "initialItemCount must stay 24",
  );
  assert.ok(
    convSrc.includes("components={VIRTUOSO_COMPONENTS}"),
    "Virtuoso components prop must be hoisted",
  );
  assert.ok(
    convSrc.includes("increaseViewportBy={VIRTUOSO_OVERSCAN}"),
    "Virtuoso increaseViewportBy prop must be hoisted",
  );
  assert.ok(
    convSrc.includes("style={VIRTUOSO_STYLE}"),
    "Virtuoso style prop must be hoisted",
  );
  assert.ok(
    convSrc.includes("defaultItemHeight={200}"),
    "Virtuoso defaultItemHeight must reflect typical turn height to avoid cold-scroll mount thrash",
  );
  assert.ok(
    convSrc.includes("const MESSAGE_TIME_FORMATTER = new Intl.DateTimeFormat"),
    "Intl.DateTimeFormat must be hoisted outside formatMessageTime",
  );
  assert.ok(
    convSrc.includes("prewarmRenderedMarkdown(") && convSrc.includes("if (scrollingRef.current)"),
    "idle pre-warming must be wired and pause while scrolling",
  );

  // 3. CSS containment on .cora-timeline-row: layout + style only (no paint
  //    or content-visibility that could clip hover controls or dropdowns).
  const cssSrc = fs.readFileSync(path.join(ROOT, "src/renderer/src/styles.css"), "utf8");
  const ruleMatch = cssSrc.match(/\.cora-timeline-row\s*\{([^}]*)\}/);
  assert.ok(ruleMatch, ".cora-timeline-row CSS rule must exist");
  const ruleBody = ruleMatch[1].replace(/\/\*[\s\S]*?\*\//g, "");
  assert.match(ruleBody, /contain:\s*layout style;/, ".cora-timeline-row must set contain: layout style");
  assert.doesNotMatch(ruleBody, /content-visibility|paint/, "must not use paint or content-visibility");

  console.log("PASS: chat scroll 60fps containment, Virtuoso prop hoisting, and idle Markdown pre-warming");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

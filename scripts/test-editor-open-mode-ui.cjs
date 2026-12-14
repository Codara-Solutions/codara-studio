#!/usr/bin/env node
// test-runner: heavy (launches Chromium through Playwright)
"use strict";

// Settings, Editor, "Markdown and HTML open in": a new editor pane opens a
// file straight in the chosen mode. The pane's own preferences start from the
// defaults until they load, so the window hands the loaded choice down; a
// Markdown file set to Preview must never mount its editor first, and an HTML
// file set to Edit must never load its preview first.
//
//   node scripts/test-editor-open-mode-ui.cjs

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const esbuild = require("esbuild");
const { chromium, expect } = require("@playwright/test");
const ROOT = path.resolve(__dirname, "..");

async function launchBrowser() {
  try { return await chromium.launch(); }
  catch (error) {
    const cache = path.join(os.homedir(), process.platform === "darwin" ? "Library/Caches/ms-playwright" : ".cache/ms-playwright");
    const candidates = [];
    for (const directory of fs.existsSync(cache) ? fs.readdirSync(cache) : []) {
      for (const binary of ["chrome-headless-shell-mac-arm64/chrome-headless-shell", "chrome-headless-shell-mac-x64/chrome-headless-shell", "chrome-headless-shell-linux64/chrome-headless-shell", "chrome-linux/headless_shell"]) {
        const candidate = path.join(cache, directory, binary);
        if (fs.existsSync(candidate)) candidates.push(candidate);
      }
    }
    if (!candidates.length) {
      console.log(`SKIP editor open mode: no Chromium (${error.message.split("\n")[0]})`);
      return null;
    }
    return chromium.launch({ executablePath: candidates.sort().pop() });
  }
}

async function main() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "codara-open-mode-test-"));
  let browser;
  try {
    await esbuild.build({
      stdin: {
        contents: `import React, { useState } from "react";
          import { createRoot } from "react-dom/client";
          import EditorPane from "./src/renderer/src/components/EditorPane";
          import { requestEditorReveal, requestedEditorMode } from "./src/renderer/src/components/editor-cm/reveal";
          window.requestedMode = requestedEditorMode;
          window.showResult = path => requestEditorReveal(path, "preview");
          window.showSource = path => requestEditorReveal(path, { line: 1 });
          window.spark = {
            preferences: {
              // Never answers: the pane only knows the choice it is handed.
              load: () => new Promise(() => {}),
              onChanged: () => () => {},
            },
            fs: {
              readEx: async (path) => ({ kind: "text", path, content: "# Guide\\n\\n<p>hello</p>", size: 20, mtimeMs: 1 }),
              isSecretFile: async () => false,
              onChanged: () => () => {},
              writeText: async () => ({ kind: "ok", mtimeMs: 2 }),
            },
            clipboard: { writeText: async () => {} },
            share: { status: async () => ({ available: false, message: "" }) },
          };
          window.seen = { editor: false, preview: false };
          new MutationObserver((records) => {
            for (const record of records) for (const node of record.addedNodes) {
              if (node.nodeType !== 1) continue;
              if (node.matches(".cm-editor") || node.querySelector(".cm-editor")) window.seen.editor = true;
              if (node.matches("[data-stub-preview]") || node.querySelector("[data-stub-preview]")) window.seen.preview = true;
            }
          }).observe(document.documentElement, { childList: true, subtree: true });
          function Harness() {
            const [open, setOpen] = useState(null);
            window.openFile = (path, markupOpenMode) => {
              window.seen = { editor: false, preview: false };
              setOpen({ path, markupOpenMode });
            };
            if (!open) return null;
            return <EditorPane key={open.path + open.markupOpenMode} file={{ path: open.path, name: open.path.split("/").pop(), isDir: false }} markupOpenMode={open.markupOpenMode} />;
          }
          createRoot(document.getElementById("root")).render(<Harness />);`,
        resolveDir: ROOT, sourcefile: "open-mode-harness.tsx", loader: "tsx",
      },
      bundle: true, platform: "browser", format: "iife", outfile: path.join(directory, "editor.js"),
      jsx: "automatic", logLevel: "silent", define: { "process.env.NODE_ENV": '"production"' },
      loader: { ".css": "empty" },
      plugins: [{ name: "stub-previews", setup(build) {
        build.onResolve({ filter: /(?:\/FilePreview|\/markdown-preview\/MarkdownPreview)$/ }, (args) => ({ path: args.path, namespace: "stub-preview" }));
        build.onLoad({ filter: /.*/, namespace: "stub-preview" }, () => ({
          contents: 'import React from "react"; export default function StubPreview() { return React.createElement("div", { "data-stub-preview": "" }, "preview"); }',
          loader: "js", resolveDir: ROOT,
        }));
        build.onResolve({ filter: /^@shared\// }, (args) => ({ path: path.join(ROOT, "src/shared", args.path.slice("@shared/".length) + ".ts") }));
      } }],
    });
    fs.writeFileSync(path.join(directory, "editor.html"), '<!doctype html><html><head><style>html,body,#root{width:100%;height:100%;margin:0}#root{display:flex}</style></head><body><div id="root"></div><script src="editor.js"></script></body></html>');
    browser = await launchBrowser();
    if (!browser) return;
    const page = await browser.newPage({ viewport: { width: 1000, height: 700 } });
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.stack));
    await page.goto("file://" + path.join(directory, "editor.html"));

    const openFile = async (file, mode) => {
      await page.evaluate(([p, m]) => window.openFile(p, m), [file, mode]);
    };
    const seen = () => page.evaluate(() => window.seen);

    await openFile("/workspace/guide.md", "preview");
    await expect(page.locator("[data-stub-preview]")).toBeVisible();
    await page.waitForTimeout(200);
    assert.equal((await seen()).editor, false, "Markdown set to Preview never mounts its editor first");

    await openFile("/workspace/page.html", "edit");
    await expect(page.locator(".cm-editor")).toBeVisible();
    await page.waitForTimeout(200);
    assert.equal((await seen()).preview, false, "HTML set to Edit never loads its preview first");

    await openFile("/workspace/guide.md", "auto");
    await expect(page.locator(".cm-editor")).toBeVisible();
    await page.waitForTimeout(200);
    assert.equal((await seen()).preview, false, "Automatic still opens Markdown in Edit");

    await page.evaluate(() => window.showResult("/workspace/guide.md"));
    await expect(page.locator("[data-stub-preview]")).toBeVisible();
    await page.evaluate(() => window.showResult("/workspace/report.html"));
    await openFile("/workspace/report.html", "edit");
    await expect(page.locator("[data-stub-preview]")).toBeVisible();
    assert.equal((await seen()).editor, false, "the selected result opens directly in Preview");
    await page.evaluate(() => window.showSource("/workspace/report.html"));
    await expect(page.locator(".cm-editor")).toBeVisible();
    await page.locator(".cm-content").click();
    await page.keyboard.type("edited");
    await page.evaluate(() => window.showResult("/workspace/report.html"));
    await page.waitForFunction(() => !window.requestedMode("/workspace/report.html"));
    await expect(page.locator(".cm-content")).toContainText("edited");
    assert.equal(await page.locator("[data-stub-preview]").count(), 0, "an unsaved edit stays open");
    await openFile("/workspace/guide.md", "auto");
    await expect(page.locator(".cm-content")).not.toContainText("edited");
    await expect(page.locator(".cm-editor")).toBeVisible();
    await openFile("/workspace/report.html", "edit");
    await expect(page.locator(".cm-editor")).toBeVisible();
    assert.equal((await seen()).preview, false, "the one-time preview leaves everyday opens unchanged");

    assert.deepEqual(errors, []);
    console.log("PASS editor open mode: a new pane opens Markdown and HTML straight in the chosen mode, with no flash of the other");
  } finally {
    await browser?.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
}
main().catch((error) => { console.error(error.stack ?? String(error)); process.exitCode = 1; });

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
              readEx: async (path) => ({ kind: "text", path, content: window.fixture ?? "# Guide\\n\\n<p>hello</p>", size: 20, mtimeMs: 1 }),
              isSecretFile: async () => false,
              onChanged: () => () => {},
              writeText: async (_, text) => { window.saved = text; return { kind: "ok", mtimeMs: 2 }; },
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
      loader: { ".css": "css" },
      plugins: [{ name: "stub-previews", setup(build) {
        build.onResolve({ filter: /(?:\/FilePreview|\/markdown-preview\/MarkdownPreview)$/ }, (args) => ({ path: args.path, namespace: "stub-preview" }));
        build.onLoad({ filter: /.*/, namespace: "stub-preview" }, () => ({
          contents: 'import React from "react"; export default function StubPreview() { return React.createElement("div", { "data-stub-preview": "" }, "preview"); }',
          loader: "js", resolveDir: ROOT,
        }));
        build.onResolve({ filter: /^@shared\// }, (args) => ({ path: path.join(ROOT, "src/shared", args.path.slice("@shared/".length) + ".ts") }));
      } }],
    });
    fs.writeFileSync(path.join(directory, "editor.html"), '<!doctype html><html><head><link rel="stylesheet" href="editor.css"><style>html,body,#root{width:100%;height:100%;margin:0}#root{display:flex}</style></head><body><div id="root"></div><script src="editor.js"></script></body></html>');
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

    await exerciseWriting(page, openFile);
    assert.deepEqual(errors, []);
    console.log("PASS editor open mode: a new pane opens Markdown and HTML straight in the chosen mode, with no flash of the other");
  } finally {
    await browser?.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
}
async function exerciseWriting(page, openFile) {
  const fixture = [
    "---", "title: Original", "---", "", "# Guide", "",
    "Write **bold** and _italic_ with [links](javascript:alert(1)).", "",
    "- [ ] Read", "", "~~~md", "# Keep **this** intact", "~~~", "",
    "<img src=x onerror=alert(1)>", "", "Closing", "",
  ].join("\r\n");
  await page.evaluate(text => { window.fixture = text; }, fixture);
  await openFile("/workspace/write.md", "edit");
  const editor = page.locator(".md-writing .cm-content");
  const mode = name => page.getByRole("button", { name, exact: true }).click();
  const save = async text => {
    await page.keyboard.press("ControlOrMeta+s");
    await expect.poll(() => page.evaluate(() => window.saved)).toBe(text);
  };
  await expect(editor.locator(".md-h1")).toHaveText("Guide");
  await expect(editor.locator(".md-strong")).toHaveText("bold");
  await expect(editor.locator(".md-em")).toHaveText("italic");
  await expect(editor).not.toContainText("javascript:");
  await expect(editor.locator("img[src], a")).toHaveCount(0);
  await expect(editor).toContainText("# Keep **this** intact");
  await editor.getByRole("checkbox").click();
  const checked = fixture.replace("[ ]", "[x]");
  await save(checked);
  await editor.focus();
  const end = process.platform === "darwin" ? "Meta+ArrowDown" : "Control+End";
  await page.keyboard.press(end);
  await page.keyboard.type("/h2");
  await page.getByRole("option", { name: "Heading 2" }).click();
  await page.keyboard.type("Next");
  await expect(editor.locator(".md-h2")).toHaveText("Next");
  await save(checked + "\r\n## Next");
  await mode("Source");
  await expect(page.locator(".cm-content")).toContainText("## Next");
  await page.locator(".cm-content").focus();
  await page.keyboard.press("ControlOrMeta+z");
  await expect(page.locator(".cm-content")).not.toContainText("Next");
  await page.keyboard.press(process.platform === "darwin" ? "Meta+Shift+z" : "Control+y");
  await mode("Edit");
  await expect(editor.locator(".md-h2")).toHaveText("Next");
  await editor.focus();
  await page.keyboard.press("Enter");
  await page.keyboard.type("/check");
  await page.keyboard.press("Enter");
  await page.keyboard.type("Plan");
  await page.keyboard.press("Enter");
  await page.keyboard.type("Write");
  await expect(editor.getByRole("checkbox")).toHaveCount(3);
  await page.keyboard.press("Enter");
  await page.keyboard.press("Enter");
  await page.keyboard.type("/table");
  await page.keyboard.press("Enter");
  await page.keyboard.type("Title");
  await expect(editor.locator(".md-cell")).toHaveCount(4);
  await expect(editor.locator(".md-cell").first()).toHaveText("Title");
  await page.keyboard.press("Tab");
  await page.keyboard.type("Status");
  await page.keyboard.press("Tab");
  await page.keyboard.type("Outline");
  await page.keyboard.press("Tab");
  await page.keyboard.type("Final");
  const table = checked + "\r\n## Next\r\n\r\n- [ ] Plan\r\n- [ ] Write\r\n\r\n| Title | Status |\r\n| --- | --- |\r\n| Outline  | Final  |\r\n";
  await save(table);
  await page.keyboard.press("Shift+Tab");
  await page.getByRole("button", { name: "Bold", exact: true }).click();
  await save(table.replace("Outline", "**Outline**"));
  await expect(editor.locator(".md-cell .md-strong")).toHaveText("Outline");
  await page.getByRole("button", { name: "Bold", exact: true }).click();
  await save(table);
  await mode("Preview");
  await mode("Edit");
  await expect(editor.locator(".md-cell").first()).toHaveText("Title");
  await page.evaluate(() => window.showSource("/workspace/write.md"));
  await expect(page.locator(".cm-content")).toContainText("## Next");
  await page.evaluate(() => { window.fixture = "[Guide](guide.md)"; });
  await openFile("/workspace/link.md", "edit");
  await expect(editor).toHaveText("Guide");
  await editor.focus();
  await page.keyboard.press(end);
  await page.keyboard.press("Backspace");
  await save("[Guid](guide.md)");
  await page.keyboard.press(end);
  await page.keyboard.press("Enter");
  await page.keyboard.type("/");
  await page.keyboard.press("ArrowDown");
  await expect(page.getByRole("option", { selected: true })).toHaveText("H2Heading 2");
  await page.keyboard.press("Escape");
  await expect(page.getByRole("listbox")).toHaveCount(0);
  await page.keyboard.press("Backspace");
  await page.keyboard.type("/code");
  await page.keyboard.press("Enter");
  await page.keyboard.type("/table");
  await expect(page.getByRole("listbox")).toHaveCount(0);
  await expect(editor.locator(".md-pre")).toHaveCount(3);
  await save("[Guid](guide.md)\n\n```\n/table\n```\n");
  console.log("PASS visual Markdown: formatting, inert links, task toggles, slash commands, undo, CRLF saves and source reveals");
}
main().catch((error) => { console.error(error.stack ?? String(error)); process.exitCode = 1; });

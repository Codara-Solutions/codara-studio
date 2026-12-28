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
          import { EditorView } from "@codemirror/view";
          window.EditorView = EditorView;
          window.requestedMode = requestedEditorMode;
          window.showResult = path => requestEditorReveal(path, "preview");
          window.showSource = path => requestEditorReveal(path, { line: 1 });
          window.runs = [];
          window.spark = {
            notebook: {
              run: async ({ code }) => ({
                executionCount: window.runs.push(code), failed: code === "fail",
                outputs: [{ output_type: "stream", name: "stdout", text: "Ran " + code }],
              }),
              stop: async () => {},
            },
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
    await exerciseNotebook(page, openFile);
    assert.deepEqual(errors, []);
    console.log("PASS editor open mode: a new pane opens Markdown and HTML straight in the chosen mode, with no flash of the other");
  } finally {
    await browser?.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
}
async function exerciseNotebook(page, openFile) {
  const load = async (path, text) => {
    await page.evaluate(value => { window.fixture = value; window.saved = null; }, text);
    await openFile(path, "edit");
  };
  const button = name => page.getByRole("button", { name, exact: true });
  const cell = page.getByRole("textbox", { name: "Edit cell 1" });
  await load("/workspace/empty.ipynb", "");
  await expect(page.locator(".jp-start")).toBeVisible();
  assert.equal(await page.evaluate(() => window.saved), null);
  if (process.env.NOTEBOOK_SHOTS) await page.screenshot({ path: path.join(process.env.NOTEBOOK_SHOTS, "empty.png") });
  await page.locator(".jp-start").click();
  await cell.pressSequentially("print");
  await cell.press("End");
  await page.keyboard.insertText("(42)");
  await cell.press("ControlOrMeta+s");
  await expect.poll(() => page.evaluate(() => window.saved)).toContain("print(42)");
  const first = await page.evaluate(() => JSON.parse(window.saved));
  assert.equal(first.nbformat, 4);
  assert.ok(first.cells[0].id);
  assert.deepEqual(first.cells[0].outputs, []);
  await page.getByRole("button", { name: "Text", exact: true }).click();
  const note = page.getByRole("textbox", { name: "Edit cell 2" });
  await note.focus();
  await page.keyboard.insertText("# Res");
  // Shift+Enter in the same task as the typing, before React renders the new text.
  const typeAndRun = (label, insert) => page.evaluate(([label, insert]) => {
    const content = document.querySelector('[aria-label="' + label + '"]');
    const view = window.EditorView.findFromDOM(content);
    view.dispatch({ changes: { from: view.state.doc.length, insert } });
    content.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", shiftKey: true, bubbles: true, cancelable: true }));
  }, [label, insert]);
  await typeAndRun("Edit cell 2", "ults");
  await expect(page.getByRole("heading", { name: "Results" })).toBeVisible();
  await expect(page.getByRole("textbox", { name: "Edit cell 3" })).toBeFocused();
  await typeAndRun("Edit cell 3", "print(3)");
  await expect(page.getByRole("textbox", { name: "Edit cell 4" })).toBeFocused();
  assert.deepEqual(await page.evaluate(() => window.runs.splice(0)), ["print(3)"]);
  await expect(page.locator(".jp-outputs pre")).toHaveText("Ran print(3)");
  await button("Undo").click();
  await button("Source").click();
  await expect(page.locator(".cm-content")).toContainText("# Results");
  await expect(page.locator(".cm-content")).toContainText("print(3)");
  await button("Notebook").click();
  await expect(page.locator(".jp-input").first()).toContainText("print(42)");

  const fixture = JSON.stringify({
    nbformat: 4, nbformat_minor: 4, metadata: { language_info: { name: "python" }, precision: "PLACEHOLDER" },
    cells: [
      { cell_type: "markdown", source: ["# Sales\n", "Weekly **revenue**"], metadata: {} },
      { cell_type: "code", source: "print(sum([3, 5]))", execution_count: 7, metadata: {}, outputs: [
        { output_type: "stream", name: "stdout", text: ["8\n"] },
        { output_type: "display_data", metadata: {}, data: { "text/html": "<iframe src='https://example.invalid'></iframe>", "text/plain": "Text alternative" } },
      ] },
      { cell_type: "raw", metadata: {}, source: "Notes for export" },
    ],
  }).replace('"PLACEHOLDER"', "9007199254740993");
  await load("/workspace/data.IPYNB", fixture);
  await expect(page.locator(".jp-prose strong")).toHaveText("revenue");
  await expect(page.locator(".jp-outputs pre")).toHaveText(["8", "Text alternative"]);
  await expect(page.locator(".jp-host iframe")).toHaveCount(0);
  await expect(page.getByText("Notes for export")).toBeVisible();
  if (process.env.NOTEBOOK_SHOTS) await page.screenshot({ path: path.join(process.env.NOTEBOOK_SHOTS, "filled.png") });
  assert.deepEqual(await page.evaluate(() => window.runs), []);
  await page.locator(".jp-input").first().click();
  await note.press("ControlOrMeta+a");
  await page.keyboard.insertText("print(8)");
  await note.press("ControlOrMeta+s");
  await expect.poll(() => page.evaluate(() => window.saved)).toBe(fixture.replace("print(sum([3, 5]))", "print(8)"));
  await note.press("ControlOrMeta+Enter");
  await expect(page.locator(".jp-outputs pre")).toHaveText("Ran print(8)");
  await button("Clear output").click();
  await expect(page.locator(".jp-outputs")).toHaveCount(0);
  const selected = page.locator("[data-selected=true]");
  await selected.getByTitle("Duplicate cell").click();
  await expect(page.locator(".jp-cell")).toHaveCount(4);
  await selected.getByTitle("Move cell down").click();
  await expect(selected).toHaveAttribute("data-cell", "3");
  await selected.getByTitle("Delete cell").click();
  await expect(page.locator(".jp-cell")).toHaveCount(3);
  await button("Undo").click();
  await expect(page.locator(".jp-cell")).toHaveCount(4);
  await selected.press("a");
  await expect(page.locator(".jp-cell")).toHaveCount(5);
  await page.keyboard.insertText("fail");
  await button("Run All").click();
  await expect(page.locator(".jp-outputs pre")).toHaveText(["Ran print(8)", "Ran fail"]);
  assert.deepEqual(await page.evaluate(() => window.runs), ["print(8)", "print(8)", "fail"]);
  await load("/workspace/broken.ipynb", '{"cells":');
  await button("Open source").click();
  await expect(page.locator(".cm-content")).toContainText('{"cells":');
  assert.equal(await page.evaluate(() => window.saved), null);
  console.log("PASS Jupyter notebook opening, cell edits, saved outputs, source and recovery");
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
  await page.getByRole("toolbar", { name: "Format text" }).getByRole("button", { name: "Bold", exact: true }).click();
  await save(table.replace("Outline", "**Outline**"));
  await expect(editor.locator(".md-cell .md-strong")).toHaveText("Outline");
  await page.getByRole("toolbar", { name: "Format text" }).getByRole("button", { name: "Bold", exact: true }).click();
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

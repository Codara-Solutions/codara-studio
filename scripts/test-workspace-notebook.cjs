#!/usr/bin/env node
// test-runner: heavy (launches Chromium through Playwright)
"use strict";

const assert = require("node:assert/strict");
const path = require("node:path");
const esbuild = require("esbuild");
const { chromium, expect } = require("@playwright/test");
const ROOT = path.resolve(__dirname, "..");

async function main() {
  const bundle = await esbuild.build({
    stdin: {
      contents: [
        'import { createRoot } from "react-dom/client";',
        'import "./src/renderer/src/styles.css";',
        'import { WorkspaceNotebook } from "./src/renderer/src/components/notebook/WorkspaceNotebook";',
        'import { runCell } from "./src/renderer/src/components/notebook/formulas";',
        'window.runCell = runCell;',
        'const root = createRoot(document.querySelector("#root"));',
        'window.openWorkspace = id => root.render(<WorkspaceNotebook workspaceId={id}/>);',
        'window.openWorkspace("one");',
      ].join("\n"),
      loader: "tsx", resolveDir: ROOT,
    },
    alias: { "@shared": path.join(ROOT, "src/shared") },
    jsx: "automatic", bundle: true, platform: "browser", format: "iife",
    write: false, outfile: "view.js", define: { "process.env.NODE_ENV": '"production"' },
  });

  const browser = await chromium.launch();
  try {
    const context = await browser.newContext({ viewport: { width: 320, height: 560 } });
    const unexpected = [];
    context.on("page", page => page.on("pageerror", err => unexpected.push(err.message)));
    const home = "https://notebook.test/";
    await context.route("**/*", route => {
      if (route.request().url() !== home) {
        unexpected.push(route.request().url());
        return route.abort();
      }
      return route.fulfill({ contentType: "text/html", body: '<!DOCTYPE html><div id="root"></div>' });
    });
    async function open() {
      const page = await context.newPage();
      await page.goto(home);
      await page.addStyleTag({ content: bundle.outputFiles.find(f => f.path.endsWith(".css")).text });
      await page.addScriptTag({ content: bundle.outputFiles.find(f => f.path.endsWith(".js")).text });
      page.setDefaultTimeout(5000);
      return page;
    }
    const page = await open();
    const run = text => page.evaluate(source => window.runCell(source), text);
    assert.deepEqual(await run("n = (2 + 3) * 4\nn / 2 - 3 * 2"), { kind: "value", value: 4 });
    assert.deepEqual(await run("x = [1, -2, .5]\nline(2 * x + [1, 2, 3])"), { kind: "line", value: [3, -2, 4] });
    assert.equal((await run("x = [1, 8, 3]\navg(x) + min(x) + max(x)")).value, 13);
    for (const text of [
      "", "n", "3 4", "1 +", "[1,]", "bar(2)", "1 / 0", "1e308 * 2", "1e309",
      "[1] + [1, 2]", "line([1])\n42", "[" + "1,".repeat(256) + "0]", "-".repeat(100) + "3",
      "0".repeat(4097), "window.alert(1)", "fetch('https://example.test/')", "constructor.constructor('return 1')()",
    ]) {
      assert.equal((await run(text)).kind, "error", text.slice(0, 40));
    }

    const click = name => page.getByRole("button", { name, exact: true }).click();
    const note = page.getByLabel("Note 1");
    const code = page.getByLabel("Code 2");
    const chart = page.getByLabel("Code 3");
    const heading = page.getByRole("heading", { name: "Launch" });
    const saved = page.getByText("Saved", { exact: true });
    const bar = page.getByRole("img", { name: /Bar chart/ });

    await note.fill("# Launch\n\nReview **results**\n\n![alt](https://example.test/image)\n<script>bad()</script>");
    await click("Preview");
    await expect(heading).toBeVisible();
    await expect(page.locator("strong")).toHaveText("results");
    await expect(page.locator(".notebook img, .notebook script")).toHaveCount(0);
    await click("Edit");
    await note.fill("# Launch\n\nReview results");
    await note.evaluate(el => el.setSelectionRange(el.value.indexOf("results"), el.value.length));
    await click("Bold");
    await expect(note).toHaveValue("# Launch\n\nReview **results**");
    await page.keyboard.type(" before Friday.");
    await expect(note).toHaveValue("# Launch\n\nReview **results** before Friday.");
    await note.press("Shift+Enter");
    await click("Add code");
    await expect(code).toBeFocused();
    await expect(page.locator("output")).toHaveCount(0);
    await code.fill("hours = [2, 3, 5]\nsum(hours) * 4");
    await click("Run");
    await expect(page.locator("output")).toHaveText("40");
    await code.fill("a = 1\na / 0");
    await expect(page.locator("output")).toHaveCount(0);
    await code.press("Shift+Enter");
    await expect(page.getByRole("alert")).toContainText("Line 2");
    await code.fill("hours = [2, 3, 5]\nsum(hours) * 4");
    await code.press("Shift+Enter");
    await click("Add chart");
    await expect(chart).toBeFocused();
    await expect(bar).toHaveCount(0);
    await chart.fill("sales = [12, 19, -6, 27, 24]\nbar(sales)");
    await chart.press("Shift+Enter");
    await expect(bar.locator("rect")).toHaveCount(5);
    await expect(saved).toBeVisible();
    await page.setViewportSize({ width: 226, height: 400 });
    assert.equal(await page.locator(".notebook__list").evaluate(el => el.scrollWidth <= el.clientWidth), true);
    await page.setViewportSize({ width: 320, height: 560 });

    await page.evaluate(() => window.openWorkspace("two"));
    await expect(note).toHaveValue("");
    await expect(bar).toHaveCount(0);
    await click("Add code");
    await page.getByLabel("Code 1").fill("3 / 0");
    await expect(saved).toBeVisible();
    await page.evaluate(() => window.openWorkspace("one"));
    await expect(heading).toBeVisible();
    await expect(page.locator(".notebook__preview p")).toHaveText("Review results before Friday.");
    await expect(bar).toBeVisible();
    await expect(page.locator("output")).toHaveText("40");
    await chart.fill("line([-1e308, 0, 1e308])");
    await chart.press("Shift+Enter");
    const line = page.getByRole("img", { name: /Line chart/ });
    await expect(line.locator("polyline")).toHaveAttribute("points", /^[\d., ]+$/);
    await page.getByLabel("Cell 3").getByRole("button", { name: "Remove cell" }).click();
    await click("Cancel");
    await expect(line).toBeVisible();
    await page.getByLabel("Cell 3").getByRole("button", { name: "Remove cell" }).click();
    await click("Remove");
    await expect(saved).toBeVisible();

    const other = await open();
    await expect(other.getByRole("heading")).toBeVisible();
    await expect(other.getByRole("img", { name: /chart/ })).toHaveCount(0);
    await code.fill("6 * 7");
    await expect(saved).toBeVisible();
    await other.getByLabel("Code 2").fill("42");
    await expect(other.getByRole("alert")).toContainText("changed elsewhere");
    await page.evaluate(() => window.openWorkspace("two"));
    await expect(page.getByLabel("Code 1")).toHaveValue("3 / 0");
    await expect(page.getByRole("alert")).toHaveCount(0);
    await page.evaluate(() => window.openWorkspace("one"));
    await expect(code).toHaveValue("6 * 7");
    await expect(page.locator("output")).toHaveCount(0);
    assert.deepEqual(unexpected, []);
    console.log("OK workspace notebook: formulas, Markdown, charts, editing, explicit execution, isolated saves and concurrent windows");
  } finally {
    await browser.close();
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });

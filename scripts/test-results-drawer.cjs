#!/usr/bin/env node
// test-runner: heavy (launches Chromium through Playwright)
"use strict";
const assert = require("node:assert/strict");
const path = require("node:path");
const esbuild = require("esbuild");
const { chromium } = require("@playwright/test");

const link = "https://github.com/Test/studio/pull/572";

async function main() {
  const { outputFiles } = await esbuild.build({
    stdin: { loader: "tsx", resolveDir: path.resolve(__dirname, "../src/renderer/src"), contents: `
      import { createRoot } from "react-dom/client";
      import "@fontsource/inter/latin-400.css";
      import "@fontsource/inter/latin-500.css";
      import "@fontsource/inter/latin-600.css";
      import "@fontsource/inter/latin-700.css";
      import "./styles.css";
      import ResultsDrawer from "./components/catch-up/ResultsDrawer";
      import { applyWorkspaceAccent } from "./lib/workspace-accent";
      import { getAgentBoardSources, publishAgentBoardSources } from "./components/agent-board/agentBoardSources";
      let root;
      window.testResults = groups => {
        root ??= createRoot(document.querySelector("main"));
        applyWorkspaceAccent("#2AA298");
        publishAgentBoardSources({ ...getAgentBoardSources(), workspaces: [{ id: "ws", cwd: "/tmp/fake-home/start" }] });
        root.render(<ResultsDrawer groups={groups} initial={2} workspaceId="ws" cwd="/tmp/fake-home/start"
          paneId="p" close={() => { root.unmount(); root = undefined; }} />);
      };
    ` },
    define: { "process.env.NODE_ENV": '"production"' },
    alias: { "@shared": path.resolve(__dirname, "../src/shared") },
    external: ["mermaid"], loader: { ".svg": "dataurl", ".woff2": "dataurl", ".woff": "dataurl" },
    jsx: "automatic", bundle: true, minify: true, write: false, outfile: "results.js",
  });
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    page.setDefaultTimeout(5000);
    await page.setContent("<!DOCTYPE html><main></main>");
    await page.evaluate(() => {
      window.spark = {
        catchUp: { resultFile: async () => null },
        clipboard: { writeText: async text => { window.copied = text; } },
      };
    });
    await page.addStyleTag({ content: outputFiles.find(file => file.path.endsWith(".css")).text });
    await page.addScriptTag({ content: outputFiles.find(file => file.path.endsWith(".js")).text });
    const shot = async name => {
      if (process.env.RESULTS_SHOTS) await page.screenshot({ path: path.join(process.env.RESULTS_SHOTS, name + ".png") });
    };
    const drawer = page.getByRole("dialog", { name: "Results" });
    await page.evaluate(link => window.testResults([
      { index: 2, request: "Which changes made the release?", items: [{ kind: "pull-request", text: link }] },
    ]), link);
    await drawer.waitFor();
    await shot("pull-request");
    assert.equal(await drawer.locator("article strong").textContent(), "Pull request");
    assert.equal(await drawer.getByText("Files show their current contents").count(), 0);
    await drawer.getByRole("button", { name: "Open", exact: true }).click();
    const menu = drawer.getByRole("menu");
    await menu.getByText("Open in Codara browser").waitFor();
    await menu.getByText("Open in default browser").waitFor();
    await page.keyboard.press("Escape");
    await menu.waitFor({ state: "hidden" });
    await drawer.getByRole("button", { name: "Copy link" }).click();
    assert.equal(await page.evaluate(() => window.copied), link);
    await page.keyboard.press("Escape");
    await drawer.waitFor({ state: "hidden" });
    await page.setViewportSize({ width: 540, height: 680 });
    await page.evaluate(() => {
      const folder = "/tmp/fake-home/Atlas Plan 2";
      const paths = Array.from({ length: 12 }, (_, i) => ({ kind: "file", text: "/run/user/1000/demo/run-" + i + ".py" }));
      const reports = ["PROTOCOL.md", "score.md"].map(name => ({ kind: "report", text: folder + "/" + name }));
      window.grants = [];
      window.spark.pty = { showFolder: async (id, name) => {
        if (id !== "p") throw new Error("Wrong pane");
        if (name) window.grants.push(name);
        return { status: name === folder ? "shown" : "moved", folder };
      } };
      window.spark.catchUp = { resultFile: async (id, cwd, name, preview, pane) => {
        if (pane !== "p" || id !== "ws" || !window.grants.includes(folder) || !name.startsWith(folder)) return null;
        return { path: name, excerpt: preview ? (name.endsWith("score.md") ? "14 checks passed" : "Protocol and acceptance criteria") : undefined };
      } };
      window.testResults([{ index: 2, request: "ok go ahead!", items: [...paths, ...reports] }]);
    });
    const details = drawer.locator("details");
    await drawer.getByText("Unavailable paths · 14").waitFor();
    assert.equal(await drawer.getByRole("button", { name: /Compare/ }).count(), 0);
    assert.deepEqual(await page.evaluate(() => window.grants), []);
    await shot("folder");
    await drawer.getByRole("button", { name: "Allow folder access" }).click();
    await drawer.getByText("14 checks passed").waitFor();
    await drawer.getByText("Unavailable paths · 12").waitFor();
    assert.equal(await drawer.locator("article:visible").count(), 2);
    assert.deepEqual(await page.evaluate(() => window.grants), ["/tmp/fake-home/Atlas Plan 2"]);
    await shot("verified");
    await details.locator("summary").click();
    await details.getByRole("button", { name: "Copy path" }).first().click();
    assert.equal(await page.evaluate(() => window.copied), "/run/user/1000/demo/run-0.py");
    await drawer.getByRole("button", { name: "Compare reports" }).click();
    await page.setViewportSize({ width: 290, height: 530 });
    assert.ok(await drawer.evaluate(node => node.scrollWidth <= node.clientWidth));
    assert.equal(await drawer.locator("pre").count(), 2);

    await page.evaluate(() => {
      document.documentElement.dataset.theme = "graphite";
      const groups = Array.from({ length: 60 }, (_, index) => ({
        index, at: new Date(2026, 11, 12, 9, index * 6).getTime(),
        request: "Review iteration " + (index + 1),
        items: [{ kind: "decision", text: "Decision " + (index + 1) }],
      }));
      groups[2].request = "Compare the two reports for this quarter";
      groups[2].items = ["PROTOCOL.md", "score.md"].map(name =>
        ({ kind: "report", text: "/tmp/fake-home/Atlas Plan 2/" + name }));
      groups.at(-1).request = "Check " + "x".repeat(600);
      window.testResults(groups);
    });
    const request = drawer.getByRole("button", { name: "Request", exact: true });
    const picker = drawer.getByRole("listbox", { name: "Request" });
    const current = picker.getByRole("option", { selected: true });
    const checkBounds = async (focusedIsSelected = true) => {
      await current.waitFor();
      const bounds = await picker.evaluate(async el => {
        // The reveal transform moves the edges while the menu opens.
        await Promise.all(el.getAnimations().map(animation => animation.finished));
        const { top, right, bottom, left, height } = el.getBoundingClientRect();
        return { top, right: innerWidth - right, bottom: innerHeight - bottom, left, height,
          scrollable: el.scrollHeight > el.clientHeight, overflow: el.scrollWidth - el.clientWidth };
      });
      assert.ok(Math.min(bounds.top, bounds.right, bounds.bottom, bounds.left) >= 7, JSON.stringify(bounds));
      assert.ok(bounds.scrollable && !bounds.overflow, JSON.stringify(bounds));
      await page.waitForFunction(selected => {
        const row = document.querySelector('[role="option"]:focus');
        if (row?.getAttribute("aria-selected") !== String(selected)) return false;
        const option = row.getBoundingClientRect();
        const list = row.closest('[role="listbox"]').getBoundingClientRect();
        return option.top >= list.top && option.bottom <= list.bottom;
      }, focusedIsSelected);
    };
    await drawer.getByRole("button", { name: "Back to results" }).waitFor();
    await request.focus();
    await page.keyboard.press("ArrowDown");
    await checkBounds();
    await page.keyboard.press("Home");
    await page.keyboard.press("Escape");
    await picker.waitFor({ state: "hidden" });
    assert.ok(await request.evaluate(el => el === document.activeElement));
    assert.equal(await drawer.locator("pre").count(), 2);
    await request.click();
    await current.click();
    assert.equal(await drawer.locator("pre").count(), 2);
    await request.click();
    await page.keyboard.press("Home");
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("Enter");
    await drawer.getByText("Decision 59").waitFor();
    assert.equal(await drawer.getByRole("button", { name: "Back to results" }).count(), 0);
    await request.click();
    await current.waitFor();
    await drawer.getByRole("heading").click();
    await picker.waitFor({ state: "hidden" });
    await request.click();
    await page.setViewportSize({ width: 235, height: 245 });
    await checkBounds();
    await page.keyboard.press("End");
    await page.keyboard.press("ArrowUp");
    // Resizing mid-navigation must keep the candidate in view, even when
    // the selected request is at the other end of the list.
    await page.setViewportSize({ width: 240, height: 150 });
    await checkBounds(false);
    await page.keyboard.press("Space");
    await drawer.getByText("Decision 2").waitFor();
    await request.click();
    await checkBounds();
    const [menuBox, triggerBox] = await Promise.all([picker.boundingBox(), request.boundingBox()]);
    assert.ok(menuBox.y + menuBox.height < triggerBox.y, "flip above the trigger in a short window");
    await picker.getByRole("option").first().click();
    await page.setViewportSize({ width: 235, height: 245 });
    await drawer.getByText("Decision 60").waitFor();
    assert.ok(await drawer.evaluate(node => node.scrollWidth <= node.clientWidth));
    await request.click();
    await current.waitFor();
    await request.click();
    await picker.waitFor({ state: "hidden" });
    await page.keyboard.press("ArrowUp");
    await current.waitFor();
    await page.keyboard.press("Shift+Tab");
    await picker.waitFor({ state: "hidden" });
    assert.ok(await drawer.getByRole("button", { name: "Close results" }).evaluate(el => el === document.activeElement));
    await request.click();
    await current.waitFor();
    await page.keyboard.press("Tab");
    await picker.waitFor({ state: "hidden" });
    assert.ok(await drawer.isVisible());
    console.log("Results request picker fits a short viewport and supports pointer, keyboard and comparison changes");
    console.log("Results web choices, pane-specific Results, access, copy and compare passed");
  } finally {
    await browser.close();
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });

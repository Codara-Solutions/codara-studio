#!/usr/bin/env node
// test-runner: heavy (launches Chromium through Playwright)
"use strict";
const assert = require("node:assert/strict");
const path = require("node:path");
const esbuild = require("esbuild");
const { chromium } = require("@playwright/test");

const link = "https://github.com/Test/studio/pull/572";
const reply = "The release includes [PR #572](" + link + ").\n\n```bash\nnpm run check\n```\n\n**All checks passed.** The changes are ready for review.";
const snapshot = {
  identity: "test", state: "idle", revision: 1,
  messages: [
    { role: "user", text: "Which changes made the release?", at: 1 },
    { role: "assistant", text: reply, at: 2 },
    { role: "user", text: "Show me the changes.", at: 3 },
    { role: "assistant", text: "Verified the layout in build " + "a81f79e3bc5f02d7".repeat(4) + ".", at: 4 },
  ],
  turns: [{ index: 2, steps: [], files: [{ path: "styles.css", patch: "+new", added: 1, removed: 0 }] }],
};

async function main() {
  const { outputFiles } = await esbuild.build({
    stdin: { loader: "tsx", resolveDir: path.resolve(__dirname, "../src/renderer/src"), contents: `
      import { createRoot } from "react-dom/client";
      import "@fontsource/inter/latin-400.css";
      import "@fontsource/inter/latin-500.css";
      import "@fontsource/inter/latin-600.css";
      import "@fontsource/inter/latin-700.css";
      import "./styles.css";
      import "./components/Terminal/pane-chat.css";
      import PaneChat from "./components/Terminal/PaneChat";
      createRoot(document.querySelector("main")).render(<PaneChat paneId="a" runtime="codex" sessionId="a"
        open visible active onUserInput={() => {}} onPaneAgentView={() => {}} />);
    ` },
    define: { "process.env.NODE_ENV": '"production"' },
    alias: { "@shared": path.resolve(__dirname, "../src/shared") },
    external: ["./RecordedDiff", "mermaid"], loader: { ".svg": "dataurl", ".woff2": "dataurl", ".woff": "dataurl" },
    jsx: "automatic", bundle: true, minify: true, write: false, outfile: "pane.js",
  });
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    page.setDefaultTimeout(5000);
    await page.setContent("<!DOCTYPE html><main></main>");
    await page.evaluate(snapshot => {
      window.spark = {
        paneChat: { read: async () => snapshot, info: async () => null, tasks: async () => [] },
        clipboard: { writeText: async text => { window.copied = text; } },
      };
    }, snapshot);
    await page.addStyleTag({ content: outputFiles.find(file => file.path.endsWith(".css")).text });
    await page.addScriptTag({ content: outputFiles.find(file => file.path.endsWith(".js")).text });
    const shot = async name => {
      if (process.env.PANE_CHAT_SHOTS) await page.screenshot({ path: path.join(process.env.PANE_CHAT_SHOTS, name + ".png") });
    };
    const earlier = page.locator("article:has(+ .chat-changes)").first();
    const copy = earlier.getByRole("button", { name: "Copy message" });
    const results = page.getByRole("button", { name: /Results/ }).first();
    for (const width of [900, 220, 280]) {
      await page.setViewportSize({ width, height: width < 280 ? 1024 : 860 });
      await earlier.hover();
      await shot("reply-" + width);
      const gaps = await page.locator(".chat-changes").evaluateAll(bars => bars.map(bar =>
        bar.getBoundingClientRect().top - bar.previousElementSibling.querySelector(".pane-chat-author").getBoundingClientRect().bottom));
      assert.equal(gaps.length, 2);
      assert.ok(gaps.every(gap => gap >= 4 && gap <= 12), "space below time and copy at " + width + "px: " + gaps);
      assert.ok(await page.locator(".pane-chat-body").evaluate(body => body.scrollWidth <= body.clientWidth));
      assert.equal(await page.locator(".chat-changes button:visible").count(), 4);
    }
    await page.mouse.move(1, 1);
    await copy.focus();
    assert.equal(await earlier.locator(".pane-chat-author").evaluate(el => getComputedStyle(el).opacity), "1");
    await page.keyboard.press("Enter");
    assert.equal(await page.evaluate(() => window.copied), reply);
    await page.keyboard.press("Tab");
    assert.ok(await results.evaluate(button => button === document.activeElement));
    await page.keyboard.press("Enter");
    const drawer = page.getByRole("dialog", { name: "Results" });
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
    console.log("Chat reply spacing, narrow layouts, keyboard controls and pull request results passed");
  } finally {
    await browser.close();
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });

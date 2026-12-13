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
      import ResultsDrawer from "./components/catch-up/ResultsDrawer";
      import { getAgentBoardSources, publishAgentBoardSources } from "./components/agent-board/agentBoardSources";
      const root = createRoot(document.querySelector("main"));
      window.testResults = groups => {
        publishAgentBoardSources({ ...getAgentBoardSources(), workspaces: [{ id: "ws", cwd: "/tmp/fake-home/start" }] });
        root.render(<ResultsDrawer groups={groups} initial={2} workspaceId="ws" cwd="/tmp/fake-home/start"
          paneId="p" close={() => root.unmount()} />);
      };
      root.render(<PaneChat paneId="a" runtime="codex" sessionId="a"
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
      // A code-only change already has Show files + Open diff.
      assert.equal(await page.locator(".chat-changes button:visible").count(), 3);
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
    console.log("Chat spacing and keyboard, web choices, pane-specific Results, access, copy and compare passed");
  } finally {
    await browser.close();
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });

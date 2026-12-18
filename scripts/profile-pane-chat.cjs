// CODARA_PROFILE_PANE_CHAT=1 node scripts/test-pane-chat.cjs
// The unit fixture supplies a real transcript reader and a fake foreground
// CLI. Time a production React pane from selection to an accepted keystroke.
const path = require("node:path");
const assert = require("node:assert/strict");
const { chromium } = require("@playwright/test");
const esbuild = require("esbuild");

module.exports = async function profile(target, read) {
  const { outputFiles } = await esbuild.build({
    stdin: { loader: "tsx", resolveDir: path.resolve(__dirname, "../src/renderer/src"), contents: `
      import React from "react";
      import { createRoot } from "react-dom/client";
      import { flushSync } from "react-dom";
      import PaneChat from "./components/Terminal/PaneChat";
      const root = createRoot(document.body.appendChild(document.createElement("main")));
      const props = { ...window.target, onUserInput() {}, onPaneAgentView() {} };
      window.show = open => flushSync(() => root.render(<PaneChat {...props} open={open} visible={open} active={open}/>));
    ` },
    define: { "process.env.NODE_ENV": '"production"' },
    external: ["./RecordedDiff", "mermaid"],
    alias: { "@shared": path.resolve(__dirname, "../src/shared") },
    loader: { ".css": "empty", ".svg": "dataurl" }, jsx: "automatic", bundle: true, minify: true, write: false,
  });
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage();
    const counts = [];
    page.on("pageerror", error => console.error(error));
    await page.exposeFunction("read", async request => {
      const next = await read(request);
      counts.push(next.messages.length);
      return next;
    });
    await page.evaluate(target => {
      window.target = target;
      window.reads = 0;
      const read = async request => {
        const snapshot = await window.read(request);
        window.reads++;
        return snapshot;
      };
      window.spark = { paneChat: { read, info: async () => null, tasks: async () => [] } };
    }, target);
    await page.addStyleTag({ path: path.resolve(__dirname, "../src/renderer/src/components/Terminal/pane-chat.css") });
    await page.addScriptTag({ content: outputFiles[0].text });
    const times = [];
    for (let i = 0; i < 8; i++) {
      times.push(await page.evaluate(async () => {
        window.show(false);
        const start = performance.now();
        window.show(true);
        const editor = document.querySelector("textarea");
        if (document.activeElement !== editor || editor.readOnly) throw new Error("Unfocused composer");
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(editor, editor.value + "x");
        editor.dispatchEvent(new Event("input", { bubbles: true }));
        await Promise.resolve();
        const input = performance.now() - start;
        while (!document.querySelector('button[aria-label="Send message"]:enabled') ||
               !document.querySelector(".pane-chat-body")?.innerText.includes("Reply 999")) {
          if (performance.now() - start > 5000) throw new Error("Composer or tail never ready");
          await new Promise(resolve => requestAnimationFrame(resolve));
        }
        return { input, ready: performance.now() - start, articles: document.querySelectorAll("article").length };
      }));
      await page.waitForFunction(count => window.reads >= count, i + 1, { timeout: 5000 });
    }
    console.table(times);
    console.log("Messages transferred per switch", counts);
    assert.equal(await page.locator("textarea").inputValue(), "xxxxxxxx");
    assert.equal(counts[0], 24);
    assert.ok(counts.length >= 8 && counts.slice(1).every(count => !count));
    const earlier = page.getByRole("button", { name: "Earlier messages" });
    await earlier.click();
    await page.getByText("Reply 987", { exact: true }).waitFor();
    await earlier.click();
    await page.getByText("Reply 975", { exact: true }).waitFor();
    assert.equal(await page.locator("article").count(), 48);
    await page.getByRole("button", { name: "Newer messages" }).click();
    await page.getByText("Reply 987", { exact: true }).waitFor();
    await page.getByRole("button", { name: "Back to latest" }).click();
    assert.equal(await page.locator("article").count(), 24);
  } finally {
    await browser.close();
  }
};

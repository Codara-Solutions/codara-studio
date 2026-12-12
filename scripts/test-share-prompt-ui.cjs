#!/usr/bin/env node
// test-runner: heavy (launches Chromium through Playwright)
"use strict";

// The Share prompt (SharePopover.tsx) in a real browser, with the app's
// uploads replaced by a stub that only records what it was given:
//
//   - An agent's offer for a tab in the background waits for that tab: the
//     prompt takes its copy of the page when it first shows, so an edit made
//     before the tab comes to the front is what the prompt sizes and shares.
//   - Once shown, the copy is fixed: an edit made behind the open prompt, or
//     while its tab is hidden again, is never in what is shared.
//   - Nothing is uploaded before the Share button.
//
//   node scripts/test-share-prompt-ui.cjs

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const esbuild = require("esbuild");
const { chromium, expect } = require("@playwright/test");

const ROOT = path.resolve(__dirname, "..");

async function launchBrowser() {
  try {
    return await chromium.launch();
  } catch (error) {
    const cache = path.join(os.homedir(), process.platform === "darwin" ? "Library/Caches/ms-playwright" : ".cache/ms-playwright");
    const candidates = [];
    for (const directory of fs.existsSync(cache) ? fs.readdirSync(cache) : []) {
      for (const binary of ["chrome-headless-shell-mac-arm64/chrome-headless-shell", "chrome-headless-shell-mac-x64/chrome-headless-shell", "chrome-headless-shell-linux64/chrome-headless-shell", "chrome-linux/headless_shell"]) {
        const candidate = path.join(cache, directory, binary);
        if (fs.existsSync(candidate)) candidates.push(candidate);
      }
    }
    if (!candidates.length) throw error;
    return chromium.launch({ executablePath: candidates.sort().pop() });
  }
}

// The tab's text lives in the harness, as the editor's document does in
// EditorPane; getText reads it at the moment it is called.
const HARNESS = `
  import React, { useRef, useState } from "react";
  import { createRoot } from "react-dom/client";
  import SharePopover from "./src/renderer/src/components/share/SharePopover";
  import { formatShareBytes } from "@shared/share";

  window.__created = [];
  window.spark = {
    fs: { isSecretFile: async () => false },
    clipboard: { writeText: async () => undefined },
    share: {
      readAsset: async () => { throw new Error("no local files in this test"); },
      fetchRemote: async () => { throw new Error("no network in this test"); },
      create: async (request) => {
        window.__created.push(request);
        return { id: "fake", url: "https://share.invalid/p/fake", title: request.title, createdAt: Date.now(), expiresAt: Date.now() + 86400000 };
      },
    },
  };
  window.__bytes = (text) => formatShareBytes(new TextEncoder().encode(text).length);

  const params = new URLSearchParams(location.search);
  let text = "<p>" + params.get("text") + "</p>";
  const getText = () => text;

  function Harness() {
    const anchorRef = useRef(null);
    const [shown, setShown] = useState(params.get("shown") === "1");
    const [open, setOpen] = useState(true);
    window.__show = setShown;
    window.__type = (next) => { text = "<p>" + next + "</p>"; };
    return (
      <div style={{ display: "flex", justifyContent: "flex-end", padding: 16 }}>
        <button ref={anchorRef}>View</button>
        {open && <SharePopover shown={shown} anchorRef={anchorRef} path="/work/page.html" getText={getText} onClose={() => setOpen(false)} />}
      </div>
    );
  }

  createRoot(document.getElementById("root")).render(<Harness />);
`;

let passed = 0;
async function test(name, run) {
  await run();
  passed += 1;
  console.log(`  PASS ${name}`);
}

async function main() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "codara-share-prompt-test-"));
  let browser;
  try {
    await esbuild.build({
      stdin: { contents: HARNESS, resolveDir: ROOT, sourcefile: "share-harness.tsx", loader: "tsx" },
      bundle: true,
      platform: "browser",
      format: "iife",
      outfile: path.join(directory, "view.js"),
      jsx: "automatic",
      alias: { "@shared": path.join(ROOT, "src", "shared") },
      loader: { ".svg": "dataurl", ".png": "dataurl" },
      logLevel: "silent",
      define: { "process.env.NODE_ENV": '"production"' },
    });
    fs.writeFileSync(
      path.join(directory, "index.html"),
      '<!doctype html><html><head><link rel="stylesheet" href="view.css"></head><body><div id="root"></div><script src="view.js"></script></body></html>',
    );
    browser = await launchBrowser();
    const page = await browser.newPage({ viewport: { width: 900, height: 700 } });
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    const url = (shown, text) =>
      `file://${path.join(directory, "index.html")}?shown=${shown ? 1 : 0}&text=${encodeURIComponent(text)}`;
    const prompt = page.getByRole("dialog", { name: "Share as link" });
    const shareButton = prompt.getByRole("button", { name: "Share", exact: true });
    const created = () => page.evaluate(() => window.__created);
    const type = (text) => page.evaluate((next) => window.__type(next), text);
    const show = (on) => page.evaluate((value) => window.__show(value), on);

    await test("an offer for a background tab shares the page as it is when the prompt first shows", async () => {
      await page.goto(url(false, "Offered."));
      await page.waitForFunction(() => typeof window.__show === "function");
      await expect(prompt).toHaveCount(0);
      // The agent edits the page again before the person brings the tab to the front.
      await type("Offered, then edited by the agent before the tab came to the front.");
      await show(true);
      await expect(shareButton).toBeEnabled();
      // Typed behind the open prompt: never in what is shared.
      await type("Typed behind the open prompt.");
      expect(await created(), "nothing is uploaded before Share").toEqual([]);
      await shareButton.click();
      await expect(prompt.getByText("Link copied.")).toBeVisible();
      const sent = await created();
      assert.equal(sent.length, 1);
      assert.match(sent[0].html, /Offered, then edited by the agent before the tab came to the front\./);
      assert.doesNotMatch(sent[0].html, /<p>Offered\.<\/p>/);
      assert.doesNotMatch(sent[0].html, /Typed behind the open prompt/);
      // The size the prompt showed is the size of what it shared.
      const size = await prompt.locator(".share-pop__size").textContent();
      assert.equal(size, await page.evaluate((html) => window.__bytes(html), sent[0].html));
    });

    await test("a prompt hidden and shown again keeps the copy it first showed", async () => {
      await page.goto(url(true, "Shown at once."));
      await expect(shareButton).toBeEnabled();
      await show(false);
      await expect(prompt).toHaveCount(0);
      await type("Edited while the tab was hidden.");
      await show(true);
      await expect(shareButton).toBeEnabled();
      expect(await created(), "nothing is uploaded before Share").toEqual([]);
      await shareButton.click();
      await expect(prompt.getByText("Link copied.")).toBeVisible();
      const sent = await created();
      assert.equal(sent.length, 1);
      assert.match(sent[0].html, /Shown at once\./);
      assert.doesNotMatch(sent[0].html, /Edited while the tab was hidden/);
    });

    assert.deepEqual(errors, []);
  } finally {
    await browser?.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
  console.log(`\n${passed} passed`);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});

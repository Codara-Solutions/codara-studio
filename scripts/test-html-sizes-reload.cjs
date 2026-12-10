#!/usr/bin/env node
// test-runner: heavy (launches Chromium through Playwright)
"use strict";

// An HTML file's View, Reload while Phone, tablet and desktop is on: a file
// changed in place keeps its address, so Reload is the only way to see the
// change. It must load the three sizes afresh too, back on the file even when
// a link was followed in one of them, not only the page hidden under them.
// Headless Chromium has no <webview>, so the guests are plain elements here
// and their events are sent by hand.
//
//   node scripts/test-html-sizes-reload.cjs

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
      console.log(`SKIP HTML sizes reload: no Chromium (${error.message.split("\n")[0]})`);
      return null;
    }
    return chromium.launch({ executablePath: candidates.sort().pop() });
  }
}

async function main() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "codara-html-sizes-reload-test-"));
  let browser;
  try {
    await esbuild.build({
      stdin: {
        contents: `import React from "react";
          import { createRoot } from "react-dom/client";
          import HtmlPreview from "./src/renderer/src/components/file-preview/HtmlPreview";
          import { createViewerControlsStore, ViewerControlsContext } from "./src/renderer/src/components/viewer-bar/viewerControls";
          window.spark = {};
          window.reloaded = 0;
          HTMLElement.prototype.executeJavaScript = async () => undefined;
          HTMLElement.prototype.reloadIgnoringCache = function () { window.reloaded++; };
          const store = createViewerControlsStore();
          window.controls = store;
          createRoot(document.getElementById("root")).render(
            <ViewerControlsContext.Provider value={store}>
              <HtmlPreview path="/workspace/page.html" mtimeMs={1} responsive={{ onClose: () => {} }} />
            </ViewerControlsContext.Provider>,
          );`,
        resolveDir: ROOT, sourcefile: "html-sizes-reload-harness.tsx", loader: "tsx",
      },
      bundle: true, platform: "browser", format: "iife", outfile: path.join(directory, "page.js"),
      jsx: "automatic", logLevel: "silent", define: { "process.env.NODE_ENV": '"production"' },
      loader: { ".css": "empty" },
      plugins: [{ name: "stub-zoom", setup(build) {
        build.onResolve({ filter: /\/BrowserPageZoom$/ }, (args) => ({ path: args.path, namespace: "stub-zoom" }));
        build.onLoad({ filter: /.*/, namespace: "stub-zoom" }, () => ({ contents: "export default function StubZoom() { return null; }", loader: "js" }));
        build.onResolve({ filter: /^@shared\// }, (args) => ({ path: path.join(ROOT, "src/shared", args.path.slice("@shared/".length) + ".ts") }));
      } }],
    });
    fs.writeFileSync(path.join(directory, "page.html"), '<!doctype html><html><head><style>html,body,#root{width:100%;height:100%;margin:0}#root{display:flex}</style></head><body><div id="root"></div><script src="page.js"></script></body></html>');
    browser = await launchBrowser();
    if (!browser) return;
    const page = await browser.newPage({ viewport: { width: 1200, height: 800 } });
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.stack));
    await page.goto("file://" + path.join(directory, "page.html"));

    const frames = page.locator("webview[data-responsive-frame]");
    await expect(frames).toHaveCount(3);
    const fileUrl = await page.evaluate(() => document.querySelector("webview:not([data-responsive-frame])").src);
    assert.match(fileUrl, /^file:\/\/\/workspace\/page\.html\?t=1$/);

    // A link followed in one size takes the others with it.
    await page.evaluate(() => {
      window.before = [...document.querySelectorAll("webview[data-responsive-frame]")];
      window.before[0].dispatchEvent(Object.assign(new Event("did-navigate"), { url: "file:///workspace/other.html", isMainFrame: true }));
    });
    // The page under the view is ready, so the View menu offers Reload.
    await page.evaluate(() => document.querySelector("webview:not([data-responsive-frame])").dispatchEvent(new Event("dom-ready")));
    await expect.poll(() => page.evaluate(() => typeof window.controls.get().reload)).toBe("function");

    await page.evaluate(() => window.controls.get().reload());
    assert.equal(await page.evaluate(() => window.reloaded), 1, "the page under the view reloads");
    await expect(frames).toHaveCount(3);
    const after = await page.evaluate(() => {
      const now = [...document.querySelectorAll("webview[data-responsive-frame]")];
      return { fresh: now.every((frame) => !window.before.includes(frame)), srcs: now.map((frame) => frame.src) };
    });
    assert.equal(after.fresh, true, "Reload loads the three sizes afresh, not only the page hidden under them");
    assert.deepEqual(after.srcs, [fileUrl, fileUrl, fileUrl], "and back on the file, not the link followed in one of them");

    assert.deepEqual(errors, []);
    console.log("PASS HTML sizes reload: Reload loads the three sizes afresh, back on the file");
  } finally {
    await browser?.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
}
main().catch((error) => { console.error(error.stack ?? String(error)); process.exitCode = 1; });

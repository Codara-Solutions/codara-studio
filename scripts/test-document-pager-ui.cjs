#!/usr/bin/env node
// test-runner: heavy (launches Chromium through Playwright)
"use strict";

// The page field of a PDF, Word or slides tab in a real browser, with the
// hooks those viewers use (useViewerZoom, usePublishDocumentPager) and the
// tab's DocumentBar and full screen:
//
//   - A page jump from the bar wins over a saved-scroll restore still running
//     (a tab remounted after a workspace switch or a restart, its pages not
//     yet at their saved height): the bar sits outside the viewer, so its
//     clicks do not stop the restore through the viewer's own listeners.
//   - keep() before a layout change (Whole slide) brings the page being read
//     back once the pages have their new size, and only then: a keep() that
//     changed nothing, or one followed by a jump from the bar, leaves no mark
//     for a later resize to jump back to.
//   - After Next or Previous, Escape leaves full screen and focus is back in
//     the document, where the zoom keys work; Escape in the field still only
//     drops what was typed.
//
//   node scripts/test-document-pager-ui.cjs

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

// Pages of mixed heights, so the scroll height never matches the saved one
// and the restore keeps writing for its whole run (about 1.5 s).
const HARNESS = `
  import React, { useMemo, useRef, useState } from "react";
  import { createRoot } from "react-dom/client";
  import DocumentBar from "./src/renderer/src/components/viewer-bar/DocumentBar";
  import { usePublishDocumentPager } from "./src/renderer/src/components/viewer-bar/documentPager";
  import { createViewerControlsStore, usePublishViewerControl, ViewerControlsContext } from "./src/renderer/src/components/viewer-bar/viewerControls";
  import { useViewerZoom } from "./src/renderer/src/components/zoom/useViewerZoom";
  import { ViewerMemoryContext } from "./src/renderer/src/components/viewerMemory";
  import { usePreviewFullscreen } from "./src/renderer/src/components/file-preview/PreviewFullscreenButton";

  const HEIGHTS = [900, 500, 1300, 700, 1100, 600];
  const params = new URLSearchParams(location.search);
  const saved = params.get("saved") === "1"
    ? { scroll: { preview: { top: 3000, left: 0, height: 5000, width: 800 } } }
    : undefined;
  const memory = { read: () => saved, save: () => {} };

  function Viewer() {
    const rootRef = useRef(null);
    const scrollRef = useRef(null);
    const { zoom, apply, focus, stopScrollRestore } = useViewerZoom({ rootRef, scrollerRef: scrollRef, min: 0.5, max: 3 });
    usePublishViewerControl("zoom", useMemo(() => ({ level: zoom, apply, focus }), [zoom, apply, focus]));
    // A layout change as Whole slide makes one: every page drawn at another size.
    const [scale, setScale] = useState(1);
    const { keep } = usePublishDocumentPager({ scrollerRef: scrollRef, selector: ".page", unit: "page", ready: true, layout: zoom * scale, stopScrollRestore });
    window.__zoom = zoom;
    window.__keep = keep;
    window.__scale = setScale;
    return (
      <div ref={rootRef} className="viewer-root" style={{ height: 500 }}>
        <div ref={scrollRef} className="scroller" tabIndex={-1} style={{ height: 500, overflow: "auto", paddingTop: 16 }}>
          {HEIGHTS.map((h, i) => (
            <div key={i} className="page" style={{ height: h * zoom * scale, marginBottom: 16, background: "#ddd" }}>page {i + 1}</div>
          ))}
        </div>
      </div>
    );
  }

  function Tab() {
    const store = useMemo(() => createViewerControlsStore(), []);
    const { fullscreen, toggleFullscreen } = usePreviewFullscreen(true);
    const viewButtonRef = useRef(null);
    const paneRef = useRef(null);
    const noop = () => {};
    return (
      <div ref={paneRef} data-fullscreen={String(fullscreen)}>
        <button type="button" className="enter-fullscreen" onClick={toggleFullscreen}>enter</button>
        <DocumentBar
          store={store}
          menu={{ fullscreen, findChord: undefined, platform: "Linux", run: { toggleFullscreen, copyPath: noop, reveal: noop, find: noop } }}
          viewButtonRef={viewButtonRef}
          boundsRef={paneRef}
          notice={null}
          fullscreen={fullscreen}
          shown={true}
        />
        <ViewerControlsContext.Provider value={store}>
          <ViewerMemoryContext.Provider value={memory}>
            <Viewer />
          </ViewerMemoryContext.Provider>
        </ViewerControlsContext.Provider>
      </div>
    );
  }

  createRoot(document.getElementById("root")).render(<Tab />);
`;

let passed = 0;
async function test(name, fn) {
  await fn();
  passed += 1;
  console.log(`  PASS ${name}`);
}

async function main() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "codara-pager-test-"));
  let browser;
  try {
    await esbuild.build({
      stdin: { contents: HARNESS, resolveDir: ROOT, sourcefile: "pager-harness.tsx", loader: "tsx" },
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
    const url = (saved) => `file://${path.join(directory, "index.html")}?saved=${saved ? 1 : 0}`;
    const field = page.getByRole("textbox", { name: /^Page, of 6$/ });
    const scrollTop = () => page.locator(".scroller").evaluate((el) => el.scrollTop);
    const frames = (n) =>
      page.evaluate((count) => new Promise((done) => {
        let left = count;
        const tick = () => (--left <= 0 ? done() : requestAnimationFrame(tick));
        requestAnimationFrame(tick);
      }), n);

    await test("a page jump from the bar wins over a saved-scroll restore still running", async () => {
      await page.goto(url(true));
      await expect(field).toBeVisible();
      // The restore has put the view partway down, and is still running.
      assert.ok((await scrollTop()) > 2000, "the saved place came back");
      await expect(field).not.toHaveValue("1");
      await field.fill("1");
      await field.press("Enter");
      await frames(20);
      assert.equal(await scrollTop(), 0, "the view stays at page 1, not the saved place");
      await expect(field).toHaveValue("1");
    });

    await test("after Next, Escape leaves full screen and the zoom keys reach the document", async () => {
      await page.goto(url(false));
      await expect(field).toHaveValue("1");
      await page.locator(".enter-fullscreen").click();
      await expect(page.locator("[data-fullscreen]")).toHaveAttribute("data-fullscreen", "true");
      await page.getByRole("button", { name: "Next page" }).click();
      await expect(field).toHaveValue("2");
      await expect(page.locator(".scroller")).toBeFocused();
      await page.getByRole("button", { name: "Previous page" }).click();
      await expect(field).toHaveValue("1");
      await expect(page.locator(".scroller")).toBeFocused();
      await page.keyboard.press("Escape");
      await expect(page.locator("[data-fullscreen]")).toHaveAttribute("data-fullscreen", "false");
    });

    await test("Next pressed from the keyboard keeps focus, so Enter pages on", async () => {
      await page.goto(url(false));
      await expect(field).toHaveValue("1");
      const next = page.getByRole("button", { name: "Next page" });
      await next.focus();
      await page.keyboard.press("Enter");
      await expect(field).toHaveValue("2");
      await expect(next).toBeFocused();
      await page.keyboard.press("Enter");
      await expect(field).toHaveValue("3");
      await expect(next).toBeFocused();
    });

    await test("Escape in the page field drops the typing and keeps full screen", async () => {
      await page.goto(url(false));
      await expect(field).toHaveValue("1");
      await page.locator(".enter-fullscreen").click();
      await field.fill("5");
      await field.press("Escape");
      await expect(field).toHaveValue("1");
      await expect(page.locator("[data-fullscreen]")).toHaveAttribute("data-fullscreen", "true");
      await page.keyboard.press("Escape");
      await expect(page.locator("[data-fullscreen]")).toHaveAttribute("data-fullscreen", "false");
    });

    // Where a jump to page n leaves the scroll: the page's top, less the scroller's padding.
    const pageTop = (n) =>
      page.locator(".page").nth(n - 1).evaluate((el) => {
        const scroller = el.parentElement;
        return el.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop - 16;
      });

    await test("keep() before a layout change brings the page being read back", async () => {
      await page.goto(url(false));
      await field.fill("3");
      await field.press("Enter");
      await expect(field).toHaveValue("3");
      await page.evaluate(() => {
        window.__keep();
        window.__scale(0.5);
      });
      await frames(10);
      assert.equal(await scrollTop(), await pageTop(3));
      await expect(field).toHaveValue("3");
    });

    await test("a keep() that changed nothing is gone before a later resize", async () => {
      await page.goto(url(false));
      await expect(field).toHaveValue("1");
      await page.evaluate(() => window.__keep());
      await page.waitForTimeout(600);
      // Moved by a script, which none of the scroller's listeners see.
      await page.locator(".scroller").evaluate((el, top) => {
        el.scrollTop = top;
      }, await pageTop(4));
      await expect(field).toHaveValue("4");
      await page.evaluate(() => window.__scale(0.5));
      await frames(10);
      await expect(field).not.toHaveValue("1");
    });

    await test("a jump from the bar drops what keep() marked", async () => {
      await page.goto(url(false));
      await expect(field).toHaveValue("1");
      await page.evaluate(() => window.__keep());
      await field.fill("4");
      await field.press("Enter");
      await expect(field).toHaveValue("4");
      await page.evaluate(() => window.__scale(0.5));
      await frames(10);
      await expect(field).not.toHaveValue("1");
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

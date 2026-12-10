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
//   - After Next or Previous, Escape leaves full screen and focus is back in
//     the document, where the zoom keys work; Escape in the field still only
//     drops what was typed.
//   - Whole page and the zoom chip agree: the chip shows its level, a zoom
//     step goes on from what the chip shows, and Whole page comes back.
//   - With Whole page on (Whole slide in a deck), a pane resize shows the
//     page being read from its top again, not part way down it, and that is
//     the page read just before the resize: a scroll or a jump since Whole
//     page was turned on leaves no older page for the resize to go back to.
//   - A zoom below 50% (Whole page's own floor) comes back at its level when
//     the tab mounts before the page is measured, and Zoom out never zooms in
//     once the pane grows and the floor is back at 50%.
//   - A tab reopened in Whole page keeps its saved scroll when the level moves
//     while that scroll restores (a scrollbar that comes with the pages).
//   - A viewer whose lowest zoom is below 10% (a very wide image's fit) keeps
//     it: Zoom out never zooms in from there.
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
  import React, { useEffect, useMemo, useRef, useState } from "react";
  import { createRoot } from "react-dom/client";
  import DocumentBar from "./src/renderer/src/components/viewer-bar/DocumentBar";
  import { usePublishDocumentPager, usePublishDocumentRows } from "./src/renderer/src/components/viewer-bar/documentPager";
  import { createViewerControlsStore, usePublishViewerControl, ViewerControlsContext } from "./src/renderer/src/components/viewer-bar/viewerControls";
  import { useViewerZoom } from "./src/renderer/src/components/zoom/useViewerZoom";
  import { ViewerMemoryContext } from "./src/renderer/src/components/viewerMemory";
  import { usePreviewFullscreen } from "./src/renderer/src/components/file-preview/PreviewFullscreenButton";

  const HEIGHTS = [900, 500, 1300, 700, 1100, 600];
  const params = new URLSearchParams(location.search);
  // A zoom saved on the tab, without Whole page.
  const savedZoom = params.get("zoom") ? Number(params.get("zoom")) : undefined;
  // saved=1: a saved scroll; saved=2: the same, on a tab saved in Whole page;
  // saved=3: as 2, but saved at the size the document has now, so the restore
  // ends at once. As in the PDF viewer, the page field is ready (and reads
  // page 1) before the restore may start (window.__restore), and the level
  // moves right behind the restore (bump, in Viewer).
  const savedScroll = { preview: { top: 3000, left: 0, height: 5000, width: 800 } };
  const wholePageZoom = { zoom: 1, fitted: true, page: true };
  const saved = params.get("saved") === "1"
    ? { scroll: savedScroll }
    : params.get("saved") === "2"
      ? { scroll: savedScroll, zoom: wholePageZoom }
      : savedZoom !== undefined
        ? { zoom: { zoom: savedZoom, fitted: false } }
        : undefined;
  const bump = params.get("saved") === "3";
  const savedNow = () => {
    const el = document.querySelector(".scroller");
    return { scroll: { preview: { top: 1000, left: 0, height: el ? el.scrollHeight : 5000, width: el ? el.scrollWidth : 800 } }, zoom: wholePageZoom };
  };
  // The viewer's lowest zoom, as an image passes it (its fit, when below 10%).
  const minZoom = params.get("min") ? Number(params.get("min")) : undefined;
  const memory = { read: () => (bump ? savedNow() : saved), save: () => {} };
  // A Whole page level the chip rounds to a zoom step (66.6% shows as 67%).
  // window.__setPane resizes the pane and gives Whole page's level for it,
  // as the PDF and Word viewers measure it (undefined: not measured yet).
  const startPageZoom = params.get("page") ? Number(params.get("page")) : undefined;

  function Viewer() {
    const rootRef = useRef(null);
    const scrollRef = useRef(null);
    const [pane, setPane] = useState({ height: 500, pageZoom: startPageZoom });
    window.__setPane = setPane;
    const { pageZoom } = pane;
    // As PdfPreview and DocxPreview: Whole page can fit below 50%.
    const [enabled, setEnabled] = useState(!bump);
    window.__restore = () => setEnabled(true);
    const viewerZoom = useViewerZoom({ rootRef, scrollerRef: scrollRef, min: minZoom ?? Math.min(0.5, pageZoom ?? 0.5), max: 3, pageZoom, enabled });
    const { zoom, apply, focus, stopScrollRestore } = viewerZoom;
    usePublishViewerControl("zoom", useMemo(() => ({ level: zoom, apply, focus }), [zoom, apply, focus]));
    const pager = usePublishDocumentPager({ scrollerRef: scrollRef, selector: ".page", unit: "page", ready: true, layout: zoom, stopScrollRestore });
    usePublishDocumentRows({ ready: pageZoom !== undefined, zoom: viewerZoom, pager });
    // After the hooks above, so it runs right behind the restore's own effect.
    useEffect(() => {
      if (bump && enabled) setPane({ height: 500, pageZoom: 0.52 });
    }, [enabled]);
    window.__zoom = zoom;
    return (
      <div ref={rootRef} className="viewer-root" style={{ height: pane.height }}>
        <div ref={scrollRef} className="scroller" tabIndex={-1} style={{ height: pane.height, overflow: "auto", paddingTop: 16 }}>
          {HEIGHTS.map((h, i) => (
            <div key={i} className="page" style={{ height: h * zoom, marginBottom: 16, background: "#ddd" }}>page {i + 1}</div>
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
    const url = (saved, wholePage = "", zoom = "", min = "") =>
      `file://${path.join(directory, "index.html")}?saved=${typeof saved === "number" ? saved : saved ? 1 : 0}&page=${wholePage}&zoom=${zoom}&min=${min}`;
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

    await test("Whole page and the chip agree: its level, a step on from it, and back to it", async () => {
      await page.goto(url(false, "0.666"));
      const chip = page.getByTestId("viewer-zoom-level");
      const view = page.getByRole("button", { name: "View", exact: true });
      const wholePage = page.getByRole("menuitemcheckbox", { name: "Whole page" });
      await expect(chip).toHaveText("100%");
      await view.click();
      await expect(wholePage).toHaveAttribute("aria-checked", "false");
      await wholePage.click();
      await expect(chip).toHaveText("67%");
      // 66.6% rounds to the 67% step: Zoom in goes on to 80%, not to "67%" again.
      await view.click();
      await page.getByRole("menuitem", { name: "Zoom in" }).click();
      await expect(chip).toHaveText("80%");
      // A zoom row leaves the menu open.
      await expect(wholePage).toHaveAttribute("aria-checked", "false");
      await wholePage.click();
      await expect(chip).toHaveText("67%");
      // Zoom out from it goes to the step below what the chip shows.
      await view.click();
      await page.getByRole("menuitem", { name: "Zoom out" }).click();
      await expect(chip).toHaveText("50%");
      await wholePage.click();
      await expect(chip).toHaveText("67%");
      // Choosing it while it is on goes back to the width.
      await view.click();
      await wholePage.click();
      await expect(chip).toHaveText("100%");
    });

    await test("with Whole page on, a pane resize shows the page being read from its top", async () => {
      await page.goto(url(false, "0.5"));
      const view = page.getByRole("button", { name: "View", exact: true });
      await field.fill("3");
      await field.press("Enter");
      await view.click();
      await page.getByRole("menuitemcheckbox", { name: "Whole page" }).click();
      await expect(page.getByTestId("viewer-zoom-level")).toHaveText("50%");
      await frames(5);
      // Page 3's top below the scroller's top padding.
      const offset = () =>
        page.locator(".scroller").evaluate((el) => el.querySelectorAll(".page")[2].getBoundingClientRect().top - el.getBoundingClientRect().top);
      assert.ok(Math.abs((await offset()) - 16) <= 1, "page 3 shows from its top");
      // The pane grows: Whole page follows it, every page grows with it.
      await page.evaluate(() => window.__setPane({ height: 700, pageZoom: 0.7 }));
      await expect(page.getByTestId("viewer-zoom-level")).toHaveText("70%");
      await frames(5);
      assert.ok(Math.abs((await offset()) - 16) <= 1, `page 3 still shows from its top (at ${await offset()})`);
      await expect(field).toHaveValue("3");
    });

    await test("with Whole page on, a resize shows the page read just before it, after a scroll or a jump", async () => {
      await page.goto(url(false, "0.5"));
      const chip = page.getByTestId("viewer-zoom-level");
      const offset = (n) =>
        page.locator(".scroller").evaluate((el, i) => el.querySelectorAll(".page")[i].getBoundingClientRect().top - el.getBoundingClientRect().top, n - 1);
      await field.fill("3");
      await field.press("Enter");
      await page.getByRole("button", { name: "View", exact: true }).click();
      await page.getByRole("menuitemcheckbox", { name: "Whole page" }).click();
      await expect(chip).toHaveText("50%");
      await frames(5);
      // Scrolled by a script, which none of the scroller's listeners see.
      await page.locator(".scroller").evaluate((el) => {
        el.scrollTop += el.querySelectorAll(".page")[4].getBoundingClientRect().top - el.getBoundingClientRect().top - 16;
      });
      await expect(field).toHaveValue("5");
      await page.evaluate(() => window.__setPane({ height: 700, pageZoom: 0.7 }));
      await expect(chip).toHaveText("70%");
      await frames(5);
      await expect(field).toHaveValue("5");
      assert.ok(Math.abs((await offset(5)) - 16) <= 1, `page 5 shows from its top (at ${await offset(5)})`);
      // A jump from the bar, then a resize: the page jumped to stays.
      await field.fill("2");
      await field.press("Enter");
      await expect(field).toHaveValue("2");
      await page.evaluate(() => window.__setPane({ height: 600, pageZoom: 0.6 }));
      await expect(chip).toHaveText("60%");
      await frames(5);
      await expect(field).toHaveValue("2");
      assert.ok(Math.abs((await offset(2)) - 16) <= 1, `page 2 shows from its top (at ${await offset(2)})`);
    });

    await test("a zoom below 50% comes back before the page is measured, and Zoom out never zooms in", async () => {
      const chip = page.getByTestId("viewer-zoom-level");
      const view = page.getByRole("button", { name: "View", exact: true });
      const zoomOut = page.getByRole("menuitem", { name: "Zoom out" });
      // The tab mounts again (a tab or workspace switch) at 40%, saved while
      // Whole page gave 40%, and its page is not measured yet.
      await page.goto(url(false, "", "0.4"));
      await expect(chip).toHaveText("40%");
      // The page is measured in a pane where Whole page fits at 70%: the
      // floor is back at 50%, and Zoom out stays where it is.
      await page.evaluate(() => window.__setPane({ height: 500, pageZoom: 0.7 }));
      await view.click();
      await zoomOut.click();
      await expect(chip).toHaveText("40%");
      await page.getByRole("menuitem", { name: "Zoom in" }).click();
      await expect(chip).toHaveText("50%");
      await zoomOut.click();
      await expect(chip).toHaveText("50%");
    });

    await test("a tab reopened in Whole page keeps its saved scroll when the level moves while it restores", async () => {
      // A scrollbar that comes with the pages moves Whole page's level while
      // the saved scroll is still restoring; no jump to a page may stop it.
      await page.goto(url(2, "0.5"));
      await expect(field).toBeVisible();
      await page.evaluate(() => window.__setPane({ height: 500, pageZoom: 0.52 }));
      await expect(page.getByTestId("viewer-zoom-level")).toHaveText("52%");
      await frames(5);
      const { top, height } = await page.locator(".scroller").evaluate((el) => ({ top: el.scrollTop, height: el.scrollHeight }));
      assert.ok(Math.abs(top - (3000 / 5000) * height) <= 2, `the saved place is still restoring (at ${top} of ${height})`);
    });

    await test("a tab reopened in Whole page keeps its saved scroll when the level moves right after the restore", async () => {
      // The restore ends as soon as the pages have their saved size. The
      // scrollbar that comes with them moves the level in that same frame,
      // before the page field has read the place: no jump to page 1.
      await page.goto(url(3, "0.5"));
      await expect(field).toHaveValue("1");
      await page.evaluate(() => window.__restore());
      await expect(page.getByTestId("viewer-zoom-level")).toHaveText("52%");
      await frames(10);
      assert.ok((await scrollTop()) >= 900, `the saved place is kept (at ${await scrollTop()})`);
      await expect(field).not.toHaveValue("1");
    });

    await test("an image whose fit is below 10% keeps that fit as its lowest zoom", async () => {
      const chip = page.getByTestId("viewer-zoom-level");
      const view = page.getByRole("button", { name: "View", exact: true });
      const zoomOut = page.getByRole("menuitem", { name: "Zoom out" });
      // As ImagePreview: min is the fit (5%), and the saved zoom sits at it.
      await page.goto(url(false, "", "0.05", "0.05"));
      await expect(chip).toHaveText("5%");
      await view.click();
      await zoomOut.click();
      await expect(chip).toHaveText("5%");
      await page.getByRole("menuitem", { name: "Zoom in" }).click();
      await expect(chip).toHaveText("10%");
      await zoomOut.click();
      await expect(chip).toHaveText("5%");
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

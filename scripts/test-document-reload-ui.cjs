#!/usr/bin/env node
// test-runner: heavy (launches Chromium through Playwright)
"use strict";

// A slides or Word tab read again when its file changes on disk, in a real
// browser with the real viewers (PptxPreview.tsx, DocxPreview.tsx, the show
// in SlideShow.tsx) and the file read replaced by one the test can hold:
//
//   - A deck or a Word file that failed to load is read again and drawn when
//     the file changes on disk; before, the error view stayed until the tab
//     was opened again (the deck had no host left to draw into).
//   - A reload during a slide show keeps the show on screen, on its slide;
//     Escape while the file is still being read ends the show, and it stays
//     ended once the deck has drawn again.
//   - Edits on a Word page are typed, undone and saved over the file; a file
//     that changed on disk meanwhile is never written over without a yes, and
//     unsaved edits outlive the view.
//
//   node scripts/test-document-reload-ui.cjs

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { crc32 } = require("node:zlib");
const esbuild = require("esbuild");
const JSZip = require("jszip");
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

/** A ZIP of stored (uncompressed) files: enough for an OOXML package. */
function zip(files) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const [name, text] of Object.entries(files)) {
    const nameBytes = Buffer.from(name, "utf8");
    const data = Buffer.from(text, "utf8");
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt32LE(offset, 42);
    locals.push(local, nameBytes, data);
    centrals.push(central, nameBytes);
    offset += local.length + nameBytes.length + data.length;
  }
  const directory = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  const count = Object.keys(files).length;
  end.writeUInt16LE(count, 8);
  end.writeUInt16LE(count, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}

/** A one-paragraph Word file. */
function wordFile(text, page = '<w:sectPr><w:pgSz w:w="12240" w:h="15840"/></w:sectPr>') {
  const W = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"';
  const rels = "http://schemas.openxmlformats.org/package/2006/relationships";
  return zip({
    "[Content_Types].xml":
      '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>',
    "_rels/.rels": `<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="${rels}"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>`,
    "word/document.xml": `<?xml version="1.0" encoding="UTF-8"?><w:document ${W}><w:body><w:p><w:r><w:t>${text}</w:t></w:r></w:p>${page}</w:body></w:document>`,
  });
}

// The file's bytes and its mtime live in the harness. A read can be held
// (window.__hold) until the test lets it finish (window.__release), which is
// how a slow reload of a large deck looks to the viewer.
const HARNESS = `
  import React, { useState } from "react";
  import { createRoot } from "react-dom/client";
  import PptxPreview from "./src/renderer/src/components/file-preview/PptxPreview";
  import DocxPreview from "./src/renderer/src/components/file-preview/DocxPreview";
  import { createViewerControlsStore, useViewerControls, ViewerControlsContext } from "./src/renderer/src/components/viewer-bar/viewerControls";

  const decode = (base64) => Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
  let bytes = new Uint8Array(0);
  let gate = null;
  window.__reads = 0;
  window.__hold = () => {
    gate = new Promise((release) => { window.__release = release; });
  };
  window.spark = {
    fs: {
      readFileBytes: async () => {
        window.__reads += 1;
        const read = bytes;
        if (gate) await gate;
        gate = null;
        return read;
      },
      statFile: async () => ({ size: bytes.length, mtimeMs: window.__mtime }),
      writeBytes: async (path, next, opts) => {
        if (window.__refuse) throw new Error("This file is read-only.");
        if (opts?.expectedMtimeMs !== undefined && opts.expectedMtimeMs !== window.__mtime) return { kind: "conflict", path, reason: "modified", diskMtimeMs: window.__mtime };
        bytes = next;
        window.__mtime += 1;
        return { kind: "ok", path, size: next.length, mtimeMs: window.__mtime };
      },
    },
  };

  window.__mtime = 0;
  window.__disk = () => btoa(Array.from(bytes, (b) => String.fromCharCode(b)).join(""));
  const store = createViewerControlsStore();
  const Control = () => useViewerControls(store).control ?? null;

  function Harness() {
    const [file, setFile] = useState(null);
    const [mounted, setMounted] = useState(true);
    window.__mount = setMounted;
    window.__write = (kind, base64) => {
      bytes = decode(base64);
      window.__mtime += 1000;
      setFile({ kind, mtimeMs: window.__mtime });
    };
    if (!file) return null;
    const Viewer = file.kind === "pptx" ? PptxPreview : DocxPreview;
    return (
      <div style={{ height: "100vh", display: "flex", flexDirection: "column" }}>
        <ViewerControlsContext.Provider value={store}>
          <Control />
          {mounted && <Viewer path={"/work/file." + file.kind} mtimeMs={file.mtimeMs} onDirtyChange={(dirty) => (window.__dirty = dirty)} />}
        </ViewerControlsContext.Provider>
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
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "codara-document-reload-test-"));
  const deck = fs.readFileSync(path.join(ROOT, "tests", "e2e", "fixtures", "sample-deck.pptx")).toString("base64");
  const broken = Buffer.from("Not a zip: the file was half written.").toString("base64");
  const word = wordFile("A made-up memo, saved again.").toString("base64");
  let browser;
  try {
    await esbuild.build({
      stdin: { contents: HARNESS, resolveDir: ROOT, sourcefile: "reload-harness.tsx", loader: "tsx" },
      bundle: true,
      platform: "browser",
      format: "iife",
      outfile: path.join(directory, "view.js"),
      jsx: "automatic",
      alias: { "@shared": path.join(ROOT, "src", "shared") },
      loader: { ".svg": "dataurl", ".png": "dataurl", ".woff": "dataurl", ".woff2": "dataurl", ".ttf": "dataurl" },
      logLevel: "silent",
      define: { "process.env.NODE_ENV": '"production"' },
    });
    fs.writeFileSync(
      path.join(directory, "index.html"),
      '<!doctype html><html><head><link rel="stylesheet" href="view.css"></head><body style="margin:0"><div id="root"></div><script src="view.js"></script></body></html>',
    );
    browser = await launchBrowser();
    const page = await browser.newPage({ viewport: { width: 1000, height: 700 } });
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    const url = `file://${path.join(directory, "index.html")}`;
    const write = (kind, base64) => page.evaluate(([k, b]) => window.__write(k, b), [kind, base64]);
    const slides = page.locator(".pptx-preview-slide-wrapper");
    const show = page.locator(".slide-show");
    // The show's copy of the slide it shows.
    const drawnInShow = show.locator(".slide-show__frame > div > *");
    const reads = () => page.evaluate(() => window.__reads);

    await test("a deck that failed to load is drawn once the file changes on disk", async () => {
      await page.goto(url);
      await page.waitForFunction(() => typeof window.__write === "function");
      await write("pptx", broken);
      await expect(page.getByText("This presentation can't be shown")).toBeVisible({ timeout: 20_000 });
      await write("pptx", deck);
      await expect(slides).toHaveCount(5, { timeout: 30_000 });
      await expect(page.getByText("This presentation can't be shown")).toHaveCount(0);
      assert.equal(await reads(), 2);
    });

    await test("a Word file that failed to load is drawn once the file changes on disk", async () => {
      await page.goto(url);
      await page.waitForFunction(() => typeof window.__write === "function");
      await write("docx", broken);
      await expect(page.getByText("Document error")).toBeVisible({ timeout: 20_000 });
      await write("docx", word);
      await expect(page.locator("section.docx")).toHaveCount(1, { timeout: 30_000 });
      await expect(page.getByText("A made-up memo, saved again.")).toBeVisible();
      await expect(page.getByText("Document error")).toHaveCount(0);
    });

    await test("Word edits are typed, undone and saved; a changed file is not written over, and nothing unsaved is lost", async () => {
      const text = (locator) => locator.evaluate((el) => el.textContent);
      const diskXml = async () => (await JSZip.loadAsync(await page.evaluate(() => window.__disk()), { base64: true })).file("word/document.xml").async("string");
      const edit = page.getByRole("button", { name: "Edit" });
      const save = page.getByRole("button", { name: "Save" });
      const paragraph = (n) => page.locator("article p").nth(n);
      const caretAtEnd = (n) => paragraph(n).evaluate((p) => getSelection().setBaseAndExtent(p, p.childNodes.length, p, p.childNodes.length));
      const locked = '<w:fldSimple w:instr=" SEQ Table "><w:r><w:t>7</w:t></w:r></w:fldSimple>';
      const memo = wordFile(`First.</w:t></w:r></w:p><w:p>${locked}</w:p><w:p><w:r><w:t>Last.`).toString("base64");
      await page.goto(url);
      await page.waitForFunction(() => typeof window.__write === "function");
      await write("docx", memo);
      await expect(page.locator("article p")).toHaveCount(3, { timeout: 30_000 });
      await edit.click();
      await expect(paragraph(1)).toHaveAttribute("title", "This has a field. Change it in Word.");
      await expect(paragraph(1)).toHaveAttribute("contenteditable", "false");
      await expect(save).toHaveCount(0);

      await paragraph(0).click();
      await caretAtEnd(0);
      await page.keyboard.type(" More");
      await page.keyboard.press("Enter");
      await page.keyboard.press("ControlOrMeta+b");
      await page.keyboard.type("Bold & new");
      assert.equal(await text(paragraph(0)), "First. More");
      assert.equal(await text(paragraph(1)), "Bold & new");
      assert.equal(await page.evaluate(() => window.__dirty), true);
      await page.keyboard.press("ControlOrMeta+z");
      assert.equal(await text(paragraph(1)), "");
      await page.keyboard.press("ControlOrMeta+Shift+z");
      // An accent key: the browser holds the text until the letter is final.
      const cdp = await page.context().newCDPSession(page);
      await cdp.send("Input.imeSetComposition", { text: "´", selectionStart: 1, selectionEnd: 1 });
      await cdp.send("Input.insertText", { text: "é" });
      assert.equal(await text(paragraph(1)), "Bold & newé");
      await page.keyboard.press("ControlOrMeta+s");
      await expect(save).toHaveCount(0);
      assert.equal(await page.evaluate(() => window.__dirty), false);
      const xml = await diskXml();
      assert.ok(xml.includes('<w:t xml:space="preserve">First. More</w:t></w:r></w:p><w:p><w:r><w:rPr><w:b/></w:rPr><w:t xml:space="preserve">Bold &amp; newé</w:t></w:r></w:p>'), xml);
      assert.ok(xml.includes(`<w:p>${locked}</w:p><w:p><w:r><w:t>Last.</w:t></w:r></w:p>`), xml);

      // Another program saves the file while there are edits: neither is lost.
      await page.keyboard.type("!");
      await write("docx", word);
      await expect(page.getByText("File changed on disk")).toBeVisible();
      assert.equal(await text(paragraph(1)), "Bold & newé!");
      await page.keyboard.press("ControlOrMeta+s");
      await page.waitForTimeout(200);
      assert.ok((await diskXml()).includes("A made-up memo, saved again."));
      // The view goes away with its workspace, and comes back with the edits.
      await page.evaluate(() => window.__mount(false));
      await expect(page.locator("article p")).toHaveCount(0);
      await page.evaluate(() => window.__mount(true));
      assert.equal(await text(paragraph(1)), "Bold & newé!");
      await page.getByRole("button", { name: "Keep my edits" }).click();
      await expect(page.getByText("File changed on disk")).toHaveCount(0);
      assert.ok((await diskXml()).includes("newé!"));

      await edit.click();
      await page.evaluate(() => (window.__refuse = true));
      await paragraph(0).click();
      await page.keyboard.type("x");
      await save.click();
      await expect(page.getByText("Not saved. This file is read-only.")).toBeVisible();
      await expect(save).toBeVisible();
      await write("docx", word);
      await page.getByRole("button", { name: "Reload from disk" }).click();
      await expect(page.getByText("A made-up memo, saved again.")).toBeVisible();
      await expect(save).toHaveCount(0);
    });

    await test("a Word file that names no page size opens as a Letter page", async () => {
      await page.goto(url);
      await page.waitForFunction(() => typeof window.__write === "function");
      await write("docx", wordFile("No page size.", "").toString("base64"));
      await expect(page.getByText("No page size.")).toBeVisible({ timeout: 30_000 });
      const size = await page.locator("section.docx").evaluate((el) => {
        const { minHeight, paddingLeft, width } = getComputedStyle(el);
        return [width, minHeight, paddingLeft];
      });
      assert.deepEqual(size, ["816px", "1056px", "96px"]);
    });

    await test("a reload during a show keeps it on its slide; Escape while the file is read ends it for good", async () => {
      await page.goto(url);
      await page.waitForFunction(() => typeof window.__write === "function");
      await write("pptx", deck);
      await expect(slides).toHaveCount(5, { timeout: 30_000 });
      await page.locator(".codara-find-scroller").focus();
      await page.keyboard.press("F5");
      await page.keyboard.press("ArrowRight");
      await expect(show).toHaveAttribute("aria-label", "Presenting, slide 2 of 5");

      // Saved again, and read quickly: the show is still up, on its slide,
      // now drawn from the deck read again.
      await expect(drawnInShow).toHaveCount(1);
      await drawnInShow.evaluate((el) => el.setAttribute("data-before-reload", ""));
      await write("pptx", deck);
      await expect.poll(reads).toBe(2);
      await expect(page.getByText("Loading presentation…")).toHaveCount(0, { timeout: 30_000 });
      await expect(show).toHaveAttribute("aria-label", "Presenting, slide 2 of 5");
      await expect(show.locator("[data-before-reload]")).toHaveCount(0);
      await expect(drawnInShow).toHaveCount(1);

      // Saved again, and the read takes its time: the show stays on screen
      // with the slide it had, and Escape ends it.
      await page.evaluate(() => window.__hold());
      await write("pptx", deck);
      await expect.poll(reads).toBe(3);
      await expect(page.getByText("Loading presentation…")).toBeVisible();
      await expect(show).toHaveAttribute("aria-label", "Presenting, slide 2 of 5");
      await expect(drawnInShow).toHaveCount(1);
      await page.keyboard.press("Escape");
      await expect(show).toHaveCount(0);
      await page.evaluate(() => window.__release());
      await expect(page.getByText("Loading presentation…")).toHaveCount(0, { timeout: 30_000 });
      await expect(slides).toHaveCount(5);
      // Drawn again, and a few frames later still no show.
      await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
      await page.waitForTimeout(300);
      await expect(show).toHaveCount(0);

      // A slide moved to while the file is read: once the deck has drawn
      // again the show is still on it, and Escape leaves the deck there, not
      // on the slide the reload began on.
      await page.locator(".codara-find-scroller").focus();
      await page.keyboard.press("F5");
      await page.keyboard.press("ArrowRight");
      await expect(show).toHaveAttribute("aria-label", "Presenting, slide 2 of 5");
      await page.evaluate(() => window.__hold());
      await write("pptx", deck);
      await expect.poll(reads).toBe(4);
      await expect(page.getByText("Loading presentation…")).toBeVisible();
      await page.keyboard.press("ArrowRight");
      await expect(show).toHaveAttribute("aria-label", "Presenting, slide 3 of 5");
      await page.evaluate(() => window.__release());
      await expect(page.getByText("Loading presentation…")).toHaveCount(0, { timeout: 30_000 });
      await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
      await expect(show).toHaveAttribute("aria-label", "Presenting, slide 3 of 5");
      await page.keyboard.press("Escape");
      await expect(show).toHaveCount(0);
      await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
      const atTop = await page.evaluate(() => {
        const scroller = document.querySelector(".codara-find-scroller");
        const top = scroller.getBoundingClientRect().top;
        const wrappers = Array.from(document.querySelectorAll(".pptx-preview-slide-wrapper"));
        // The slide whose top is nearest the scroller's top.
        const gaps = wrappers.map((el) => Math.abs(el.getBoundingClientRect().top - top));
        return gaps.indexOf(Math.min(...gaps)) + 1;
      });
      assert.equal(atTop, 3);

      // A reload that fails ends the show: the file fixed later draws the
      // deck, with no show coming back over it.
      await page.locator(".codara-find-scroller").focus();
      await page.keyboard.press("F5");
      await expect(show).toHaveAttribute("aria-label", "Presenting, slide 1 of 5");
      await write("pptx", broken);
      await expect(page.getByText("This presentation can't be shown")).toBeVisible({ timeout: 20_000 });
      await expect(show).toHaveCount(0);
      await write("pptx", deck);
      await expect(slides).toHaveCount(5, { timeout: 30_000 });
      await page.waitForTimeout(300);
      await expect(show).toHaveCount(0);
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

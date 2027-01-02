#!/usr/bin/env node
// test-runner: heavy (launches Chromium through Playwright)
// test-runner: once (React and CSS in headless Chromium, nothing of the system)
"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const esbuild = require("esbuild");
const { chromium, expect } = require("@playwright/test");
const JSZip = require("jszip");
const workbook = require("./fixtures/workbook.cjs");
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
    if (!candidates.length) throw error;
    return chromium.launch({ executablePath: candidates.sort().pop() });
  }
}

const FILES = {
  "/w/orders.csv": "Order,Customer,Qty,Price,Note\n" + Array.from({ length: 2400 }, (_, i) =>
    `${1000 + i},${["Globex", "Initech", '"Fabrikam, Inc."'][i % 3]},${i % 40 + 1},${(i * 1.75 + 8.4).toFixed(2)},${i === 0 ? '"Two\nlines"' : i % 5 ? "" : "Leave at the back door"}`).join("\n") + "\n",
  "/w/small.csv": "Name;Amount\r\n\"Ada\";00123\r\nBen;12\r\n",
  "/w/broken.csv": 'a,b\n1,"x"y\n',
};

async function main() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "codara-csv-test-"));
  let browser;
  try {
    await esbuild.build({
      stdin: {
        contents: `import React, { useState } from "react";
          import { createRoot } from "react-dom/client";
          import EditorPane from "./src/renderer/src/components/EditorPane";
          import { DEFAULT_PREFERENCES } from "./src/shared/types";
          import "./src/renderer/src/styles.css";
          const disk = window.disk = {}; const times = window.times = {};
          window.put = (path, base64) => { disk[path] = Uint8Array.from(atob(base64), (char) => char.charCodeAt(0)); times[path] = (times[path] ?? 0) + 1; };
          const text = (path) => new TextDecoder("utf-8", { ignoreBOM: true }).decode(disk[path]);
          const write = (path, bytes, options) => {
            const expected = options?.expectedMtimeMs;
            if (expected != null && !disk[path]) return { kind: "conflict", path, reason: "deleted", diskMtimeMs: null };
            if (expected != null && expected !== times[path]) return { kind: "conflict", path, reason: "modified", diskMtimeMs: times[path] };
            disk[path] = bytes;
            return { kind: "ok", path, size: bytes.length, mtimeMs: ++times[path] };
          };
          window.spark = {
            preferences: { load: async () => ({ ...DEFAULT_PREFERENCES, autosaveEnabled: false }), set: async () => {}, onChanged: () => () => {} },
            fs: {
              statFile: async (path) => { if (!disk[path]) throw new Error("ENOENT"); return { size: disk[path].length, mtimeMs: times[path] }; },
              watchPreviewFile: async () => {}, unwatchPreviewFile: async () => {}, isSecretFile: async () => false,
              readFileBytes: async (path) => disk[path].slice(),
              readEx: async (path) => ({ kind: "text", path, content: text(path), size: disk[path].length, mtimeMs: times[path] }),
              onChanged: (listener) => { window.diskChanged = listener; return () => {}; },
              writeText: async (path, value, options) => write(path, new TextEncoder().encode(value), options),
              writeBytes: async (path, bytes, options) => write(path, bytes, options),
              sqlitePreview: async (_, table) => ({ tables: ["people", "teams"], active: table === "teams" ? 1 : 0, rows: table === "teams" ? [["id"], [7]] : [["id", "name"], [1, "Ada"], [2, null]] }),
            },
            clipboard: { writeText: async (value) => { window.clip = value; } },
          };
          function Harness() {
            const [path, setPath] = useState(null);
            window.openFile = setPath;
            return path && <EditorPane file={{ path, name: path.split("/").pop(), isDir: false }} onDirtyChange={(_, dirty) => { window.dirty = dirty; }} />;
          }
          createRoot(document.getElementById("root")).render(<Harness />);`,
        resolveDir: ROOT, sourcefile: "sheets-harness.tsx", loader: "tsx",
      },
      bundle: true, platform: "browser", format: "iife", outfile: path.join(directory, "view.js"),
      alias: { "@shared": path.join(ROOT, "src", "shared") }, loader: { ".woff2": "dataurl", ".woff": "dataurl", ".ttf": "dataurl" },
      jsx: "automatic", logLevel: "silent", define: { "process.env.NODE_ENV": '"production"' },
      plugins: [{
        name: "other-viewers",
        setup(build) {
          build.onResolve({ filter: /\/(Pdf|Html|Docx|Pptx|Image|Media)Preview$/ }, (args) => ({ path: args.path, namespace: "unused" }));
          build.onLoad({ filter: /.*/, namespace: "unused" }, () => ({ contents: "export default () => null", loader: "js" }));
        },
      }],
    });
    fs.writeFileSync(path.join(directory, "index.html"), '<!doctype html><html><head><link rel="stylesheet" href="view.css"><style>html,body,#root{width:100%;height:100%;margin:0}#root{display:flex}</style></head><body><div id="root"></div><script src="view.js"></script></body></html>');
    browser = await launchBrowser();
    const page = await browser.newPage({ viewport: { width: 1180, height: 800 } });
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.goto("file://" + path.join(directory, "index.html"));
    const put = (name, body) => page.evaluate(([name, body]) => window.put(name, body), [name, Buffer.from(body).toString("base64")]);
    for (const [name, body] of Object.entries(FILES)) await put(name, body);
    await put("/w/budget.xlsx", await workbook());
    await put("/w/people.sqlite", "x");
    const open = (name) => page.evaluate((name) => window.openFile(name), name);
    const saved = (name) => page.evaluate((name) => new TextDecoder().decode(window.disk[name]), name);
    const cell = (row, column) => page.locator(`[data-cell="${row}:${column}"]`);
    const address = page.getByLabel("Selected cell");
    const value = page.getByLabel("Cell value");
    const grid = page.getByRole("grid");
    const editor = page.getByLabel("Edit selected cell");
    const status = page.locator(".viewer-bar__facts");
    const saveButton = page.locator(".viewer-bar").getByRole("button", { name: "Save", exact: true });
    const save = async () => { await page.keyboard.press("ControlOrMeta+s"); await expect(saveButton).toHaveCount(0); };
    const paste = (text) => grid.evaluate((element, text) => {
      const data = new DataTransfer();
      data.setData("text/plain", text);
      element.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
    }, text);
    const copy = () => grid.evaluate((element) => {
      const data = new DataTransfer();
      element.dispatchEvent(new ClipboardEvent("copy", { clipboardData: data, bubbles: true, cancelable: true }));
      return data.getData("text/plain");
    });
    const viewRow = async (role, name) => {
      if (!(await page.getByRole("menu", { name: "View" }).count())) await page.getByRole("button", { name: "View", exact: true }).click();
      await page.getByRole("menu", { name: "View" }).getByRole(role, { name }).click();
    };
    const closeView = async () => { await page.keyboard.press("Escape"); await expect(page.getByRole("menu", { name: "View" })).toHaveCount(0); };

    // ── The look: one plain grid, letters and numbers around it, numbers right.
    await open("/w/orders.csv");
    await expect(cell(0, 1)).toHaveText("Globex");
    await expect(status).toContainText("2,400 rows · 5 columns");
    assert.ok(await page.locator(".grid-row").count() < 80, "only the rows in view are mounted");
    assert.equal(await cell(0, 2).evaluate((el) => getComputedStyle(el).textAlign), "right");
    assert.notEqual(await cell(0, 1).evaluate((el) => getComputedStyle(el).textAlign), "right");
    assert.deepEqual(await cell(3, 0).evaluate((el) => [getComputedStyle(el).fontSize, el.offsetHeight]), ["13px", 26]);
    assert.ok(await page.locator(".grid-body").evaluate((el) => el.lastElementChild.getBoundingClientRect().right >= innerWidth), "the grid fills the pane");
    await page.locator(".grid-scroll").evaluate((el) => el.scrollTo(0, 26 * 1500));
    await expect(cell(1505, 0)).toBeVisible();
    await expect(cell(-1, 0)).toBeInViewport();
    await page.locator(".grid-scroll").evaluate((el) => el.scrollTo(0, 0));
    // Text is readable on every background.
    for (const [theme, mode] of [["graphite", "dark"], ["graphite-light", "light"]]) {
      await page.evaluate(([theme, mode]) => { document.documentElement.dataset.theme = theme; document.documentElement.dataset.themeMode = mode; }, [theme, mode]);
      for (const background of ["theme", "paper", "charcoal"]) {
        await page.locator(".grid-view").evaluate((el, background) => { el.dataset.readerBackground = background; }, background);
        const ratios = await page.evaluate(() => {
          const context = document.createElement("canvas").getContext("2d", { willReadFrequently: true });
          const luminance = (color) => {
            context.fillStyle = color;
            context.fillRect(0, 0, 1, 1);
            const [r, g, b] = Array.from(context.getImageData(0, 0, 1, 1).data, (byte) => byte / 255 <= 0.04045 ? byte / 255 / 12.92 : ((byte / 255 + 0.055) / 1.055) ** 2.4);
            return 0.2126 * r + 0.7152 * g + 0.0722 * b;
          };
          const view = document.querySelector(".grid-view");
          return [[".grid-text", view], [".grid-body .grid-gutter", null], [".grid-facts", document.querySelector(".viewer-bar")]].map(([selector, under]) => {
            const element = document.querySelector(selector);
            const [ink, paper] = [luminance(getComputedStyle(element).color), luminance(getComputedStyle(under ?? element).backgroundColor)];
            return (Math.max(ink, paper) + 0.05) / (Math.min(ink, paper) + 0.05);
          });
        });
        for (const ratio of ratios) assert.ok(ratio >= 4.5, `${mode} ${background} contrast ${ratios}`);
      }
      await page.locator(".grid-view").evaluate((el) => { el.dataset.readerBackground = "theme"; });
    }
    console.log("PASS the grid fills the pane, mounts what shows and reads well on every background");

    // ── Selection, its sums, and copying it.
    await cell(0, 2).click();
    await expect(address).toHaveText("C2");
    await expect(value).toHaveValue("1");
    await page.keyboard.press("Shift+ArrowDown");
    await page.keyboard.press("Shift+ArrowRight");
    await expect(page.getByLabel("Selection")).toHaveText("Sum 21.55Average 5.39Count 4");
    assert.equal(await copy(), "1\t8.40\n2\t10.15");
    await cell(0, 0).click();
    const [from, to] = [await cell(1, 1).boundingBox(), await cell(3, 2).boundingBox()];
    await page.mouse.move(from.x + 5, from.y + 5);
    await page.mouse.down();
    await page.mouse.move(to.x + 5, to.y + 5, { steps: 4 });
    await page.mouse.up();
    await expect(page.getByLabel("Selection")).toContainText("Count 6");
    await page.keyboard.press("ControlOrMeta+End");
    await expect(address).toHaveText("E2401");
    await expect(cell(2399, 4)).toBeInViewport();
    await page.keyboard.press("ControlOrMeta+Home");
    await expect(address).toHaveText("A1");
    await page.keyboard.press("Tab");
    await expect(address).toHaveText("B1");
    // Rows in the middle of nowhere stay reachable by arrows alone.
    for (let i = 0; i < 45; i++) await page.keyboard.press("ArrowDown");
    await expect(address).toHaveText("B46");
    await expect(cell(44, 1)).toBeInViewport();
    console.log("PASS selecting, summing and copying cells");

    // ── Sorting and filtering change what shows, never the file.
    await page.locator(".grid-letter").nth(3).hover();
    await page.getByRole("button", { name: "Sort by Price" }).click();
    await page.getByRole("button", { name: "Sort by Price" }).click();
    await page.locator(".grid-scroll").evaluate((el) => el.scrollTo(0, 0));
    await expect(page.locator('.grid-body [data-index="1"] .grid-gutter')).toHaveText("2401");
    await expect(status).toContainText("sorted here only");
    await page.getByRole("button", { name: "Filter" }).click();
    await page.getByLabel("Filter value").fill("fabrikam");
    await expect(status).toContainText("800 of 2,400 rows");
    await page.getByLabel("Filter column").selectOption("2");
    await page.getByLabel("Filter condition").selectOption("≤");
    await page.getByLabel("Filter value").fill("2");
    await expect(status).toContainText("120 of 2,400 rows");
    await page.getByRole("button", { name: "Clear filter" }).click();
    await page.getByRole("button", { name: "Summary" }).click();
    await expect(page.locator(".table-summary")).toContainText("2,400 distinct");
    await page.getByRole("button", { name: "Filter" }).first().click();
    await page.getByRole("button", { name: "Sort by Price" }).click();
    assert.equal(await page.evaluate(() => window.dirty ?? false), false);
    console.log("PASS sorting, filtering and the column summary");

    // ── Editing a CSV: only the touched fields change in the file.
    await open("/w/small.csv");
    await expect(cell(0, 0)).toHaveText("Ada");
    await cell(1, 1).click();
    await page.keyboard.type("77");
    await expect(value).toHaveValue("77");
    await page.keyboard.press("Enter");
    await expect(cell(1, 1)).toHaveText("77");
    // The row after the last is there to type in.
    await expect(address).toHaveText("B4");
    await page.keyboard.press("ArrowLeft");
    await page.keyboard.type("Chloe; Eva");
    await page.keyboard.press("Tab");
    await page.keyboard.type("5");
    await page.keyboard.press("ArrowUp");
    await expect(address).toHaveText("B3");
    await save();
    assert.equal(await saved("/w/small.csv"), 'Name;Amount\r\n"Ada";00123\r\nBen;77\r\n"Chloe; Eva";5\r\n');
    // Escape leaves the cell as it was; F2 and the bar edit the value there is.
    await page.keyboard.press("F2");
    await expect(editor).toHaveValue("77");
    await page.keyboard.type("8");
    await page.keyboard.press("Escape");
    await expect(cell(1, 1)).toHaveText("77");
    await value.click();
    await value.press("End");
    await value.pressSequentially("9");
    await value.press("Enter");
    await expect(cell(1, 1)).toHaveText("779");
    await page.keyboard.press("ControlOrMeta+z");
    await page.keyboard.press("ControlOrMeta+z");
    await expect(cell(1, 1)).toHaveText("77");
    await expect(cell(2, 1)).toHaveText("");
    await page.keyboard.press("ControlOrMeta+Shift+z");
    await expect(cell(2, 1)).toHaveText("5");
    // A block from Excel lands from the selected cell on and grows the table.
    await cell(1, 0).click();
    await paste('Dan\t1\tx\r\n"two\nlines"\t2\ty\r\n');
    await expect(status).toContainText("3 rows · 3 columns");
    await expect(cell(2, 0)).toHaveText("two\nlines");
    await expect(page.getByLabel("Selection")).toContainText("Count 6");
    await page.keyboard.press("Delete");
    await expect(cell(1, 0)).toHaveText("");
    await page.keyboard.press("ControlOrMeta+z");
    await expect(cell(1, 0)).toHaveText("Dan");
    // Whole rows and columns, from the edge of the grid.
    await page.locator('.grid-body .grid-gutter[data-index="1"]').click({ button: "right" });
    await page.getByRole("menuitem", { name: "Delete row" }).click();
    await expect(cell(0, 0)).toHaveText("Dan");
    await page.locator('.grid-letter[data-index="1"]').click({ button: "right" });
    await page.getByRole("menuitem", { name: "Insert column left" }).click();
    await expect(status).toContainText("2 rows · 4 columns");
    await page.locator('.grid-letter[data-index="3"]').click({ button: "right" });
    await page.getByRole("menuitem", { name: "Delete column" }).click();
    await save();
    assert.equal(await saved("/w/small.csv"), 'Name;;Amount\r\nDan;;1\r\n"two\nlines";;2\r\n');
    // Another program saves the file under unsaved edits: Save asks first.
    const diskOnly = 'Name;;Amount\r\nTheirs;;1\r\n';
    await cell(0, 0).click();
    await page.keyboard.type("Mine");
    await page.keyboard.press("Enter");
    await put("/w/small.csv", diskOnly);
    await saveButton.click();
    await expect(page.getByRole("alert")).toContainText("changed on disk");
    await page.keyboard.press("ControlOrMeta+s");
    assert.equal(await saved("/w/small.csv"), diskOnly);
    await page.getByRole("button", { name: "Keep my edits" }).click();
    await expect(saveButton).toHaveCount(0);
    await expect(page.getByRole("alert")).toHaveCount(0);
    const mine = await saved("/w/small.csv");
    assert.match(mine, /Mine/);
    // Touched with the same text in it: nothing to ask.
    await page.getByRole("button", { name: "Undo", exact: true }).click();
    await expect(cell(0, 0)).toHaveText("Dan");
    await put("/w/small.csv", mine);
    await saveButton.click();
    await expect(saveButton).toHaveCount(0);
    assert.match(await saved("/w/small.csv"), /Dan/);
    await open("/w/broken.csv");
    await expect(page.locator(".viewer-strip")).toContainText("Fix them in Source");
    await cell(0, 0).click();
    await page.keyboard.type("5");
    await expect(editor).toHaveCount(0);
    console.log("PASS CSV cells, blocks, rows, columns and undo save as small changes to the text");

    // ── A workbook: the same grid, with the file's own look.
    await open("/w/budget.xlsx");
    await expect(cell(2, 2)).toHaveText("$1,250.00");
    await expect(cell(0, 0)).toHaveCSS("background-color", "rgb(51, 86, 147)");
    assert.ok((await cell(0, 0).boundingBox()).width > 400, "the merged title spans its columns");
    await expect(cell(2, 1)).toHaveText("3/15/2026");
    await cell(5, 2).click();
    await expect(value).toHaveValue("=SUM(C3:C5)");
    await cell(2, 2).click();
    await page.keyboard.type("1300");
    await page.keyboard.press("Enter");
    await expect(cell(2, 2)).toHaveText("$1,300.00");
    await expect(page.locator(".viewer-strip")).toContainText("they update when you open the file in Excel");
    await page.keyboard.type("=1+1");
    await page.keyboard.press("Enter");
    await expect(page.locator(".viewer-strip").first()).toContainText("cannot add or change formulas");
    await page.keyboard.press("Escape");
    await cell(2, 3).click();
    await page.keyboard.type("1");
    await expect(page.locator(".viewer-strip").first()).toContainText("Change it in Excel");
    assert.equal(await page.evaluate(() => window.dirty), true);
    await page.keyboard.press("ControlOrMeta+z");
    await expect(cell(2, 2)).toHaveText("$1,250.00");
    await expect.poll(() => page.evaluate(() => window.dirty)).toBe(false);
    await page.keyboard.press("ControlOrMeta+Shift+z");
    const sheetXml = async () => {
      const bytes = await page.evaluate(() => Array.from(window.disk["/w/budget.xlsx"]));
      return (await JSZip.loadAsync(Buffer.from(bytes))).file("xl/worksheets/sheet1.xml").async("string");
    };
    assert.match(await sheetXml(), /<v>1250<\/v>/, "nothing is written before a save");
    await save();
    assert.match(await sheetXml(), /<c r="C3" s="4"><v>1300<\/v><\/c>/);
    await page.evaluate(() => window.diskChanged());
    await expect(cell(2, 2)).toHaveText("$1,300.00");
    // The file changes on disk under unsaved edits: nothing is lost either way.
    await cell(3, 0).click();
    await page.keyboard.type("Mine");
    await page.keyboard.press("Enter");
    // A viewer that goes away and comes back still has them.
    await open("/w/small.csv");
    await expect(cell(0, 0)).toHaveText("Dan");
    await open("/w/budget.xlsx");
    await expect(cell(3, 0)).toHaveText("Mine");
    await expect(saveButton).toBeVisible();
    await expect(page.getByRole("alert")).toHaveCount(0);
    await cell(3, 0).click();
    await put("/w/budget.xlsx", await workbook((_, xml) => xml.replace("Café", "Theirs")));
    await page.keyboard.press("ControlOrMeta+s");
    await expect(page.getByRole("alert")).toContainText("changed on disk");
    await expect(cell(3, 0)).toHaveText("Mine");
    await page.getByRole("button", { name: "Reload from disk" }).click();
    await expect(cell(3, 0)).toHaveText("Theirs");
    // Deleted under unsaved edits: the sheet stays, and can be saved again.
    await cell(3, 0).click();
    await page.keyboard.type("Kept");
    await page.keyboard.press("Enter");
    await page.evaluate(() => { delete window.disk["/w/budget.xlsx"]; window.diskChanged(); });
    await page.keyboard.press("ControlOrMeta+s");
    await expect(page.getByRole("alert")).toContainText("deleted or moved");
    await page.getByRole("button", { name: "Keep my edits" }).click();
    await expect(saveButton).toHaveCount(0);
    assert.match(await sheetXml(), /Kept/);
    await page.getByRole("tab", { name: "Stock & more" }).click();
    await expect(cell(1, 0)).toHaveText("00042");
    await cell(0, 0).click();
    await page.keyboard.type("x");
    await expect(page.locator(".viewer-strip").first()).toContainText("Table headings");
    await viewRow("menuitemcheckbox", "Freeze top row");
    await closeView();
    await expect(page.locator("[data-frozen-row]")).toHaveCount(1);
    console.log("PASS a workbook shows its formats, saves its edits and survives a changed or deleted file");

    // ── SQLite on the same grid, read-only.
    await open("/w/people.sqlite");
    await expect(cell(1, 1)).toHaveText("Ada");
    await cell(1, 1).click();
    await page.keyboard.type("x");
    await expect(page.locator(".viewer-strip")).toHaveText("Databases are read-only here.");
    await page.getByRole("tab", { name: "teams" }).click();
    await expect(cell(1, 0)).toHaveText("7");
    console.log("PASS a database opens in the same grid");

    // ── The View menu, zoom and find.
    await open("/w/orders.csv");
    await expect(cell(0, 1)).toHaveText("Globex");
    await page.getByRole("button", { name: "Zoom in" }).click();
    await expect(page.locator(".grid-view")).toHaveAttribute("style", /--grid-zoom: 1.1/);
    await expect(cell(0, 0)).toBeInViewport();
    assert.equal(await page.locator(".grid-scroll").evaluate((el) => el.scrollTop), 0, "a zoom from the top stays at the top");
    await page.getByRole("button", { name: "Zoom out" }).click();
    await expect(page.locator(".grid-view")).toHaveAttribute("style", /--grid-zoom: 1;/);
    await viewRow("menuitemcheckbox", "Wrap cell text");
    await closeView();
    await expect.poll(() => cell(0, 4).evaluate((el) => el.offsetHeight)).toBeGreaterThan(40);
    await viewRow("menuitemcheckbox", "First row is a header");
    await closeView();
    await expect(cell(0, 0)).toHaveText("Order");
    await viewRow("menuitem", "Reset view settings");
    await expect(cell(0, 0)).toHaveText("1000");
    const resize = page.getByRole("separator", { name: "Resize Customer" });
    const width = Number(await resize.getAttribute("aria-valuenow"));
    await resize.focus();
    await page.keyboard.press("ArrowRight");
    await expect(resize).toHaveAttribute("aria-valuenow", String(width + 16));
    await page.keyboard.press("Enter");
    await expect(resize).toHaveAttribute("aria-valuenow", String(width));
    await cell(0, 0).click();
    await page.keyboard.press("ControlOrMeta+f");
    await page.getByRole("textbox", { name: "Find", exact: true }).fill("3390");
    await expect(cell(2390, 0)).toBeInViewport();
    await page.keyboard.press("Escape");
    console.log("PASS zoom, wrap, header, widths and find");
    assert.deepEqual(errors, []);
  } finally {
    await browser?.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
}
main().catch((error) => { console.error(error); process.exit(1); });

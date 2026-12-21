#!/usr/bin/env node
// test-runner: heavy (launches Chromium through Playwright)
"use strict";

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
    if (!candidates.length) throw error;
    return chromium.launch({ executablePath: candidates.sort().pop() });
  }
}

async function main() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "codara-csv-test-"));
  let browser;
  try {
    const fixture = 'Project,Owner,Status,Revenue,Region,Notes\n' + Array.from({ length: 2400 }, (_, index) => {
      const names = ["Atlas redesign", "Customer portal", "Studio launch", "Design system", "Analytics dashboard", "Mobile experience"];
      const owners = ["Sofia Chen", "James Wilson", "Amara Okafor", "Lucas Martin", "Maya Patel", "Oliver Kim"];
      return `${names[index % 6]},${owners[index % 6]},${index % 3 ? "In progress" : "Complete"},${index === 0 ? "001250" : (index * 175 + 840).toFixed(2)},${index % 2 ? "Europe" : "North America"},"${index === 0 ? 'Research complete.\nReady for the next design review, including ""final"" feedback.' : 'Sprint ' + (index + 1) + ': Everything is on track.'}"`;
    }).join('\n');
    await esbuild.build({
      stdin: {
        contents: `import React, { useMemo, useRef, useState } from "react";
          import { createRoot } from "react-dom/client";
          import CsvPreview from "./src/renderer/src/components/file-preview/CsvPreview";
          import { CsvBar } from "./src/renderer/src/components/viewer-bar/dataMenus";
          import { ViewerControlsContext, createViewerControlsStore } from "./src/renderer/src/components/viewer-bar/viewerControls";
          import "./src/renderer/src/styles.css";
          function Harness() {
            const [text, setText] = useState(${JSON.stringify(fixture)});
            const [visible, setVisible] = useState(true);
            const [background, setBackground] = useState("paper");
            const controls = useMemo(() => createViewerControlsStore(), []);
            const paneRef = useRef(null);
            window.changeCsv = setText;
            window.csvText = text;
            window.showCsv = setVisible;
            // The table's settings live on the tab's View menu, as in a file tab.
            const tab = { path: "/workspace/project-overview.csv", platform: "Linux", shown: true, fullscreen: false, toggleFullscreen: () => {}, boundsRef: paneRef, notice: null, copyPath: () => {}, reveal: () => {}, find: () => {} };
            tab.background = { value: background, set: setBackground };
            return (
              <ViewerControlsContext.Provider value={controls}>
                <div ref={paneRef} style={{ display: "flex", flexDirection: "column", flex: 1, minWidth: 0 }}>
                  <CsvBar tab={tab} controls={controls} table control={null} wrap={null} toggleWrap={() => {}} />
                  {visible ? <CsvPreview path="/workspace/project-overview.csv" text={text} onChange={setText} dirty={false} background={background} onSave={async () => {}} /> : null}
                </div>
              </ViewerControlsContext.Provider>
            );
          }
          createRoot(document.getElementById("root")).render(<Harness />);`,
        resolveDir: ROOT, sourcefile: "csv-preview-harness.tsx", loader: "tsx",
      },
      bundle: true, platform: "browser", format: "iife", outfile: path.join(directory, "view.js"),
      alias: { "@shared": path.join(ROOT, "src", "shared") },
      jsx: "automatic", logLevel: "silent", define: { "process.env.NODE_ENV": '"production"' },
    });
    fs.writeFileSync(path.join(directory, "index.html"), '<!doctype html><html><head><link rel="stylesheet" href="view.css"><style>html,body,#root{width:100%;height:100%;margin:0}#root{display:flex}</style></head><body><div id="root"></div><script src="view.js"></script></body></html>');
    browser = await launchBrowser();
    const page = await browser.newPage({ viewport: { width: 1180, height: 800 } });
    const holdFrames = () => page.evaluate(() => {
      window.originalRaf = window.requestAnimationFrame;
      window.heldFrames = [];
      window.requestAnimationFrame = (callback) => {
        window.heldFrames.push(callback);
        return window.heldFrames.length;
      };
    });
    const releaseFrames = () => page.evaluate(() => {
      window.requestAnimationFrame = window.originalRaf;
      for (const callback of window.heldFrames) callback(performance.now());
      window.heldFrames = [];
    });
    // A failed step must not leave later steps without animation frames.
    const whileFramesHeld = async (steps) => {
      await holdFrames();
      try {
        await steps();
      } finally {
        await releaseFrames();
      }
    };
    const nextFrames = (count) => page.evaluate(count => new Promise(resolve => {
      const step = () => --count > 0 ? requestAnimationFrame(step) : resolve();
      requestAnimationFrame(step);
    }), count);
    const errors = [];
    // Let Chromium resolve color-mix() before measuring text against its surface.
    const contrast = async (label, text, surface) => {
      const ratio = await page.evaluate(([text, surface]) => {
        const ctx = document.createElement('canvas').getContext('2d');
        const luminance = color => {
          ctx.fillStyle = color;
          ctx.fillRect(0, 0, 1, 1);
          const [r, g, b] = Array.from(ctx.getImageData(0, 0, 1, 1).data, byte => {
            const v = byte / 255;
            return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
          });
          return 0.2126 * r + 0.7152 * g + 0.0722 * b;
        };
        const fg = luminance(getComputedStyle(text).color);
        const bg = luminance(getComputedStyle(surface).backgroundColor);
        return (Math.max(fg, bg) + 0.05) / (Math.min(fg, bg) + 0.05);
      }, [await text.elementHandle(), await surface.elementHandle()]);
      assert.ok(ratio >= 4.5, label + ' text contrast ' + ratio);
      console.log(label, ratio.toFixed(2));
    };
    page.on("pageerror", (error) => errors.push(error.message));
    await page.addInitScript(() => {
      window.spark = { clipboard: { writeText: async (value) => { window.copiedValue = value; } } };
    });
    await page.goto('file://' + path.join(directory, "index.html"));
    await expect(page.getByRole("heading", { name: "project-overview.csv" })).toBeVisible();
    await expect(page.locator('.csv-footer')).toContainText('2,400 rows in view');
    await expect(page.locator('[data-cell="0:3"]')).toHaveText('001250');
    assert.ok(await page.locator('tbody tr').count() < 100, 'large files must mount only visible rows');
    // The view settings are rows of the tab's View menu.
    const viewMenu = page.getByRole('menu', { name: 'View' });
    const grid = page.locator('.csv-grid');
    const openView = async () => {
      if (await viewMenu.count() === 0) {
        await page.getByRole('button', { name: 'View', exact: true }).click();
        // The menu takes focus one frame after it opens. A key sent before
        // that frame would go to the row it then moves focus to.
        await expect(viewMenu.locator(':focus')).toHaveCount(1);
      }
      await expect(viewMenu).toBeVisible();
    };
    const closeView = async () => {
      for (let i = 0; i < 3 && await viewMenu.count() > 0; i++) await page.keyboard.press('Escape');
      await expect(viewMenu).toHaveCount(0);
    };
    const flag = async (name, on) => {
      await openView();
      const row = viewMenu.getByRole('menuitemcheckbox', { name, exact: true });
      if ((await row.getAttribute('aria-checked')) !== String(on)) await row.click();
      // A setting leaves the menu open for the next one.
      await expect(row).toHaveAttribute('aria-checked', String(on));
    };
    const listRow = (name) => viewMenu.getByRole('menuitem', { name: new RegExp('^' + name + ', ') });
    const pick = async (name, option) => {
      await openView();
      await listRow(name).click();
      await page.getByRole('menu', { name }).getByRole('menuitemradio', { name: option }).click();
      await expect(viewMenu).toHaveCount(0);
    };
    const column = async (name, on) => {
      await openView();
      await listRow('Columns').click();
      const option = page.getByRole('menu', { name: 'Columns' }).getByRole('menuitemcheckbox', { name: new RegExp('^' + name) });
      if ((await option.getAttribute('aria-checked')) !== String(on)) await option.click();
      // The list stays open: several columns go in a row.
      await expect(option).toHaveAttribute('aria-checked', String(on));
      await closeView();
    };
    const run = async (name) => {
      await openView();
      await viewMenu.getByRole('menuitem', { name, exact: true }).click();
      await expect(viewMenu).toHaveCount(0);
    };
    await expect(page.getByRole('button', { name: 'View settings' })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Fit columns' })).toHaveCount(0);
    await pick('Row density', 'Roomy');
    await expect(page.locator('.csv-view')).toHaveAttribute('style', /--csv-row-height: 47px/);
    await openView();
    await expect(listRow('Row density')).toHaveAccessibleName('Row density, Roomy');
    await flag('Wrap cell text', true);
    await flag('Freeze first column', true);
    await closeView();
    await expect(grid).toHaveClass(/csv-wrapped/);
    await expect(page.locator('.csv-frozen').first()).toBeVisible();
    await page.locator('[data-cell="0:0"]').click();
    await page.keyboard.press('ArrowRight');
    await expect(page.locator('[data-cell="0:1"]')).toBeFocused();
    await page.keyboard.press('ArrowDown');
    await expect(page.locator('[data-cell="1:1"]')).toBeFocused();
    await page.locator('[data-cell="0:5"]').evaluate((element) => element.click());
    await expect(page.locator('.csv-inspector-value')).toHaveText('Research complete.\nReady for the next design review, including "final" feedback.');
    await page.getByRole('button', { name: 'Copy cell', exact: true }).click();
    assert.equal(await page.evaluate(() => window.copiedValue), 'Research complete.\nReady for the next design review, including "final" feedback.');
    await page.getByRole('button', { name: 'Close cell inspector' }).click();
    await flag('Wrap cell text', false);
    await pick('Row density', 'Regular');
    await expect(grid).not.toHaveClass(/csv-wrapped/);
    const resize = page.getByRole('separator', { name: 'Resize Project', exact: true });
    const before = Number(await resize.getAttribute('aria-valuenow'));
    await resize.focus();
    await page.keyboard.press('ArrowRight');
    await expect(resize).toHaveAttribute('aria-valuenow', String(Math.round(before + 16)));
    const rect = await resize.boundingBox();
    await page.mouse.move(rect.x + 3, rect.y + 20);
    await page.mouse.down();
    await page.mouse.move(rect.x + 65, rect.y + 20);
    await page.mouse.up();
    assert.ok(Number(await resize.getAttribute('aria-valuenow')) > before + 50);
    await run('Fit columns');
    await expect(resize).toHaveAttribute('aria-valuenow', String(before));
    await column('Owner', false);
    await expect(page.getByRole('button', { name: 'Sort by Owner', exact: true })).toHaveCount(0);
    await openView();
    await expect(listRow('Columns')).toHaveAccessibleName('Columns, 5 of 6');
    await closeView();
    await page.getByLabel('Filter column').selectOption('3');
    await page.getByLabel('Filter condition').selectOption('>');
    await page.getByLabel('Filter value').fill('420500');
    await expect(page.locator('.csv-footer')).toContainText('1 of 2,400 rows match');
    await page.getByRole('button', { name: 'Summary', exact: true }).click();
    await expect(page.locator('.table-summary')).toContainText('mean 420,665');
    await page.getByLabel('Summary column').selectOption('4');
    await expect(page.locator('.table-frequencies')).toContainText('Europe');
    await page.getByRole('button', { name: 'Summary', exact: true }).click();
    await page.getByRole('button', { name: 'Clear filter' }).click();
    await page.getByRole('textbox', { name: 'Search CSV' }).fill('Amara');
    await expect(page.locator('.csv-footer')).toContainText('400 of 2,400 rows match');
    await run('Show all columns');
    await expect(page.locator('mark').first()).toHaveText('Amara');
    await openView();
    // With every column shown there is nothing to show again.
    await expect(viewMenu.getByRole('menuitem', { name: 'Show all columns' })).toHaveCount(0);
    await closeView();
    await page.getByRole('textbox', { name: 'Search CSV' }).fill('no_such_value');
    await expect(page.getByRole('heading', { name: 'No matching rows' })).toBeVisible();
    await page.getByRole('textbox', { name: 'Search CSV' }).fill('');
    await page.getByRole('button', { name: 'Sort by Revenue', exact: true }).click();
    await expect(page.locator('th[aria-sort="ascending"]')).toContainText('Revenue');
    await expect(page.locator('tbody td.csv-number').first()).toHaveText('1015.00');
    await page.getByRole('button', { name: 'Sort by Revenue', exact: true }).click();
    await expect(page.locator('tbody td.csv-number').first()).toHaveText('420665.00');
    await page.getByRole('button', { name: 'Clear sort', exact: true }).click();
    await flag('First row is a header', false);
    await closeView();
    await expect(page.locator('[data-cell="0:0"]')).toHaveText('Project');
    await expect(page.locator('.csv-footer')).toContainText('2,401 rows in view');
    await flag('First row is a header', true);
    await flag('Alternating row colors', false);
    await flag('Row numbers', false);
    await closeView();
    await expect(grid).not.toHaveClass(/csv-striped/);
    await expect(page.locator('th.csv-row-number')).toHaveCount(0);
    await flag('Row numbers', true);
    await closeView();
    await resize.focus();
    await page.keyboard.press('ArrowRight');
    await column('Owner', false);
    await page.reload();
    await openView();
    await expect(viewMenu.getByRole('menuitemcheckbox', { name: 'Alternating row colors', exact: true })).toHaveAttribute('aria-checked', 'false');
    await expect(page.getByRole('separator', { name: 'Resize Project', exact: true })).toHaveAttribute('aria-valuenow', String(before + 16));
    await expect(listRow('Columns')).toHaveAccessibleName('Columns, 5 of 6');
    await closeView();
    await run('Show all columns');
    await run('Fit columns');
    await flag('Alternating row colors', true);
    await closeView();
    // The zoom chip shows the text size against the 12 px it opens at; a click goes back.
    const chip = page.getByRole('button', { name: /^Zoom \d+%, reset$/ });
    await expect(chip).toHaveText('100%');
    await openView();
    await viewMenu.getByRole('menuitem', { name: 'Zoom in', exact: true }).click();
    await expect(page.locator('.csv-view')).toHaveAttribute('style', /--csv-font-size: 13px/);
    await closeView();
    await expect(chip).toHaveText('108%');
    await chip.click();
    await expect(page.locator('.csv-view')).toHaveAttribute('style', /--csv-font-size: 12px/);
    await page.emulateMedia({ reducedMotion: 'reduce' });
    const screenshots = process.env.CSV_PREVIEW_SCREENSHOTS;
    await page.evaluate(() => document.documentElement.dataset.theme = 'dracula');
    await page.locator('[data-cell="0:5"]').click();
    const csvValue = page.locator('.csv-inspector-value');
    await expect(csvValue).toContainText('Research complete.');
    await contrast('CSV full value', csvValue, page.locator('.csv-inspector'));
    assert.ok((await csvValue.boundingBox()).y > (await grid.boundingBox()).y + (await grid.boundingBox()).height);
    await expect(page.locator('.csv-footer')).toBeInViewport();
    if (screenshots) {
      fs.mkdirSync(screenshots, { recursive: true });
      await page.mouse.move(2, 2);
      await page.screenshot({ path: path.join(screenshots, 'csv-paper.png') });
    }
    await page.getByRole('button', { name: 'Close cell inspector' }).click();
    await pick('Background', 'Theme');
    if (screenshots) {
      await page.mouse.move(2, 2);
      await page.screenshot({ path: path.join(screenshots, 'csv-dark.png') });
      await openView();
      await page.screenshot({ path: path.join(screenshots, 'csv-menu.png') });
      await closeView();
    }
    await page.setViewportSize({ width: 430, height: 760 });
    // A narrow pane: the Separator list opens under its row, inside the pane.
    await openView();
    await listRow('Separator').click();
    const separatorMenu = page.getByRole('menu', { name: 'Separator' });
    await expect(separatorMenu).toHaveAttribute('data-side', 'below');
    const box = await separatorMenu.boundingBox();
    assert.ok(box.x >= 0 && box.x + box.width <= 430, 'the Separator list stays inside a narrow pane');
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 430, 'narrow panes should not overflow the page');
    if (screenshots) await page.screenshot({ path: path.join(screenshots, 'csv-narrow.png') });
    await closeView();
    // A short window: the menu stays inside it and its rows scroll, so the
    // last ones can still be reached; a list beside it is not clipped.
    await page.setViewportSize({ width: 1180, height: 420 });
    await openView();
    const menuBox = await viewMenu.boundingBox();
    assert.ok(menuBox.y >= 0 && menuBox.y + menuBox.height <= 420, `the View menu fits a short window (${menuBox.y}+${menuBox.height})`);
    assert.ok(await viewMenu.locator('.view-menu__rows').evaluate((rows) => rows.scrollHeight > rows.clientHeight), 'the rows scroll');
    await page.keyboard.press('End');
    const resetRow = viewMenu.getByRole('menuitem', { name: 'Reset view settings', exact: true });
    await expect(resetRow).toBeFocused();
    const resetBox = await resetRow.boundingBox();
    assert.ok(resetBox.y >= menuBox.y && resetBox.y + resetBox.height <= menuBox.y + menuBox.height, 'the last row scrolls into view');
    await listRow('Columns').click();
    const columnsList = page.getByRole('menu', { name: 'Columns' });
    await expect(columnsList).toHaveCSS('opacity', '1');
    const listBox = await columnsList.boundingBox();
    const hit = await page.evaluate(({ x, y }) => Boolean(document.elementFromPoint(x, y)?.closest('[role="menu"][aria-label="Columns"]')), { x: listBox.x + listBox.width / 2, y: listBox.y + 12 });
    assert.ok(hit, 'the Columns list is drawn over the page, not clipped by the scrolling rows');
    await closeView();
    await page.setViewportSize({ width: 1180, height: 800 });
    // Only one column shown: the list opens by keyboard on the first column
    // that can change, not on the shown one that cannot.
    for (const name of ['Owner', 'Status', 'Revenue', 'Region', 'Notes']) await column(name, false);
    await openView();
    await listRow('Columns').focus();
    await page.keyboard.press('ArrowRight');
    const onlyList = page.getByRole('menu', { name: 'Columns' });
    await expect(onlyList.getByRole('menuitemcheckbox', { name: /^Project/ })).toBeDisabled();
    await expect(onlyList.getByRole('menuitemcheckbox', { name: /^Owner/ })).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(onlyList.getByRole('menuitemcheckbox', { name: /^Owner/ })).toHaveAttribute('aria-checked', 'true');
    await closeView();
    await run('Show all columns');
    await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'codara-daylight'));
    if (screenshots) await page.screenshot({ path: path.join(screenshots, 'csv-light.png') });
    await page.locator('[data-cell="0:0"]').click();
    for (let i = 0; i < 24; i++) await page.keyboard.press('ArrowDown');
    await expect(page.locator('[data-cell="24:0"]')).toBeFocused();
    await expect(page.getByRole('button', { name: 'Sort by Project' })).toBeVisible();
    await page.evaluate(() => window.changeCsv('name;value\nAda;42\nBen;17'));
    await expect(page.locator('[data-cell="0:1"]')).toHaveText('42');
    await expect(page.locator('.csv-footer')).toContainText('Semicolon');
    await openView();
    await expect(listRow('Separator')).toHaveAccessibleName('Separator, Auto');
    await listRow('Separator').click();
    await expect(page.getByRole('menu', { name: 'Separator' }).getByRole('menuitemradio', { name: /^Auto-detect/ })).toContainText('semicolon');
    await page.getByRole('menu', { name: 'Separator' }).getByRole('menuitemradio', { name: 'Comma (,)' }).click();
    await expect(page.locator('[data-cell="0:0"]')).toHaveText('Ada;42');
    await run('Reset view settings');
    await expect(page.locator('[data-cell="0:1"]')).toHaveText('42');
    await page.locator('[data-cell="0:1"]').dblclick();
    // While a cell is open for editing, how the file is read cannot change.
    await openView();
    await expect(listRow('Separator')).toBeDisabled();
    await expect(viewMenu.getByRole('menuitemcheckbox', { name: 'First row is a header', exact: true })).toBeDisabled();
    await closeView();
    await page.getByRole('textbox', { name: 'Edit selected cell' }).click();
    await page.getByRole('textbox', { name: 'Edit selected cell' }).fill('00123; "quoted"\nsecond line');
    await page.getByRole('button', { name: 'Apply change' }).click();
    await expect(page.locator('[data-cell="0:1"]')).toHaveText('00123; "quoted"\nsecond line');
    assert.equal(await page.evaluate(() => window.csvText), 'name;value\nAda;"00123; ""quoted""\nsecond line"\nBen;17');
    await page.keyboard.press('Enter');
    await page.getByRole('textbox', { name: 'Edit selected cell' }).fill('discard me');
    await page.keyboard.press('Escape');
    await expect(page.locator('[data-cell="0:1"]')).toHaveText('00123; "quoted"\nsecond line');
    await expect(page.locator('[data-cell="0:1"]')).toBeFocused();
    await page.getByRole('button', { name: 'Edit cell', exact: true }).click();
    await page.getByRole('textbox', { name: 'Edit selected cell' }).fill('applied by Enter');
    await page.keyboard.press('Enter');
    await expect(page.locator('[data-cell="0:1"]')).toHaveText('applied by Enter');
    await page.locator('[data-cell="0:1"]').dblclick();
    await page.getByRole('textbox', { name: 'Edit selected cell' }).fill('focus race value');
    await whileFramesHeld(async () => {
      await page.keyboard.press('Enter');
      await expect(page.getByRole('textbox', { name: 'Edit selected cell' })).toHaveCount(0);
      await page.keyboard.press('Enter');
      await expect(page.getByRole('textbox', { name: 'Edit selected cell' })).toBeFocused();
    });
    await expect(page.getByRole('textbox', { name: 'Edit selected cell' })).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(page.getByRole('button', { name: 'Edit cell', exact: true })).toBeVisible();
    await page.locator('[data-cell="0:1"]').dblclick();
    await page.getByRole('textbox', { name: 'Edit selected cell' }).fill('keep this draft');
    await page.evaluate(() => window.changeCsv('name;value\nAda;changed elsewhere\nBen;17'));
    await page.getByRole('button', { name: 'Apply change' }).click();
    await expect(page.getByRole('alert')).toContainText('file changed');
    assert.ok((await page.evaluate(() => window.csvText)).includes('changed elsewhere'));
    await page.getByRole('button', { name: 'Cancel', exact: true }).click();
    await page.evaluate(() => window.changeCsv('name,note\nAda,"unfinished'));
    await expect(page.locator('.csv-notice')).toContainText('quotes');
    await page.evaluate(() => window.changeCsv(''));
    await expect(page.getByRole('heading', { name: 'A clean slate' })).toBeVisible();
    await esbuild.build({
      stdin: {
        contents: `import React, { useRef, useState } from "react";
          import { createRoot } from "react-dom/client";
          import EditorPane from "./src/renderer/src/components/EditorPane";
          import { DEFAULT_PREFERENCES } from "./src/shared/types";
          import "./src/renderer/src/styles.css";
          window.diskText = "name,value\\nAda,1\\nBen,2";
          window.spark = {
            preferences: {
              load: async () => ({ ...DEFAULT_PREFERENCES, inlineAutocompleteEnabled: false }),
              set: async (key, value) => window.changePreference({ key, value }),
              onChanged: (listener) => { window.changePreference = listener; return () => {}; },
            },
            fs: {
              statFile: async () => ({ size: 1024, mtimeMs: 1 }),
              watchPreviewFile: async () => {},
              unwatchPreviewFile: async () => {},
              readFileBytes: async () => new Uint8Array(),
              sqlitePreview: async (_, name) => ({
                tables: ["cities", "totals"], active: name ? 1 : 0,
                rows: name ? [["count"], ["3"]] : [["name"], ["Boston"], ["Berlin"], ["Cork"]],
              }),
              readEx: async (path) => ({ kind: "text", path, content: window.diskText, size: window.diskText.length, mtimeMs: 1 }),
              isSecretFile: async () => false,
              onChanged: () => () => {},
              writeText: async (path, text) => {
                if (window.failSave) throw new Error("disk unavailable");
                window.diskText = text;
                return { kind: "ok", mtimeMs: 2 };
              },
            },
            clipboard: { writeText: async () => {} },
            share: { status: async () => ({ available: false }) },
          };
          function Harness() {
            const [path, setPath] = useState("/workspace/editable.csv");
            const editor = useRef(null);
            window.switchPath = setPath;
            window.reloadEditor = () => editor.current.reload();
            return <EditorPane ref={editor} file={{ path, name: path.split("/").pop(), isDir: false }} onDirtyChange={(_, dirty) => { window.editorDirty = dirty; }} />;
          }
          createRoot(document.getElementById("root")).render(<Harness />);`,
        resolveDir: ROOT, sourcefile: "csv-editor-harness.tsx", loader: "tsx",
      },
      bundle: true, platform: "browser", format: "iife", outfile: path.join(directory, "editor.js"),
      jsx: "automatic", logLevel: "silent", define: { "process.env.NODE_ENV": '\"production\"' },
      plugins: [{ name: 'unused-previewers', setup(build) {
        build.onResolve({ filter: /\/(Pdf|Html|Docx|Pptx|WhiteboardFile|Image|Media)Preview$/ }, (args) => ({ path: args.path, namespace: 'unused-preview' }));
        build.onResolve({ filter: /^read-excel-file\/browser$/ }, () => ({ path: 'sheet', namespace: 'sheet' }));
        build.onLoad({ filter: /.*/, namespace: 'sheet' }, () => ({ contents: 'export default async () => window.sheets', loader: 'js' }));
        build.onLoad({ filter: /.*/, namespace: 'unused-preview' }, () => ({ contents: 'export default function UnusedPreview() { return null; }', loader: 'js' }));
        build.onResolve({ filter: /^@shared\// }, (args) => ({ path: path.join(ROOT, 'src/shared', args.path.slice('@shared/'.length) + '.ts') }));
      } }],
    });
    fs.writeFileSync(path.join(directory, "editor.html"), '<!doctype html><html><head><link rel="stylesheet" href="editor.css"><style>html,body,#root{width:100%;height:100%;margin:0}#root{display:flex}</style></head><body><div id="root"></div><script src="editor.js"></script></body></html>');
    await page.goto('file://' + path.join(directory, 'editor.html'));
    await page.evaluate(() => {
      document.documentElement.dataset.theme = 'dracula';
      document.documentElement.dataset.themeMode = 'dark';
    });
    await expect(page.locator('[data-cell="0:1"]')).toHaveText('1');
    await expect(page.getByRole('button', { name: 'Copy source', exact: true })).toHaveCount(0);
    await page.locator('[data-cell="0:1"]').dblclick();
    await page.getByRole('textbox', { name: 'Edit selected cell' }).fill('0023');
    await page.getByRole('button', { name: 'Apply change' }).click();
    await expect(page.locator('[data-cell="0:1"]')).toHaveText('0023');
    await expect.poll(() => page.evaluate(() => window.editorDirty)).toBe(true);
    assert.equal(await page.evaluate(() => window.diskText), 'name,value\nAda,1\nBen,2');
    await page.getByRole('button', { name: 'Source', exact: true }).click();
    await expect(page.locator('.cm-content')).toContainText('Ada,0023');
    await page.locator('.cm-content').click();
    await page.keyboard.press('ControlOrMeta+A');
    await page.keyboard.insertText('name,value\nAda,from source\nBen,2');
    await page.getByRole('button', { name: 'Table', exact: true }).click();
    await expect(page.locator('[data-cell="0:1"]')).toHaveText('from source');
    await page.getByRole('button', { name: 'Save file', exact: true }).click();
    await expect.poll(() => page.evaluate(() => window.diskText)).toBe('name,value\nAda,from source\nBen,2');
    await expect.poll(() => page.evaluate(() => window.editorDirty)).toBe(false);
    await page.locator('[data-cell="0:1"]').dblclick();
    await page.getByRole('textbox', { name: 'Edit selected cell' }).fill('saved by shortcut');
    await page.keyboard.press('ControlOrMeta+s');
    await expect.poll(() => page.evaluate(() => window.diskText)).toBe('name,value\nAda,saved by shortcut\nBen,2');
    await page.locator('[data-cell="0:1"]').dblclick();
    await page.getByRole('textbox', { name: 'Edit selected cell' }).fill('retry save');
    await page.getByRole('button', { name: 'Apply change' }).click();
    await page.evaluate(() => { window.failSave = true; });
    await page.getByRole('button', { name: 'Save file', exact: true }).click();
    await expect(page.getByRole('alert')).toContainText('disk unavailable');
    assert.equal(await page.evaluate(() => window.editorDirty), true);
    await page.evaluate(() => { window.failSave = false; });
    await page.getByRole('button', { name: 'Save file', exact: true }).click();
    await expect.poll(() => page.evaluate(() => window.editorDirty)).toBe(false);
    await page.evaluate(() => {
      window.changePreference({ key: 'autosaveEnabled', value: true });
      window.changePreference({ key: 'autosaveDelayMs', value: 20 });
    });
    await page.locator('[data-cell="0:1"]').dblclick();
    await page.getByRole('textbox', { name: 'Edit selected cell' }).fill('autosaved');
    await page.getByRole('button', { name: 'Apply change' }).click();
    await expect.poll(() => page.evaluate(() => window.diskText)).toBe('name,value\nAda,autosaved\nBen,2');
    await page.evaluate(() => window.switchPath('/workspace/notes.txt'));
    await expect(page.locator('.cm-content')).toBeVisible();
    await page.evaluate(() => window.switchPath('/workspace/another.csv'));
    await expect(page.getByRole('heading', { name: 'another.csv' })).toBeVisible();
    await expect(page.locator('[data-cell="0:1"]')).toHaveText('autosaved');
    await expect(page.locator('.csv-view')).toHaveCSS('background-color', 'rgb(248, 246, 241)');
    if (screenshots) {
      await page.getByRole('button', { name: 'View', exact: true }).click();
      await page.screenshot({ path: path.join(screenshots, 'csv-editor.png') });
      await page.keyboard.press('Escape');
      await page.locator('[data-cell="0:1"]').dblclick();
      await page.screenshot({ path: path.join(screenshots, 'csv-edit-cell.png') });
    }
    // Exercise the same EditorPane, replacing only the workbook parser with synthetic rows.
    await page.setViewportSize({ width: 820, height: 490 });
    const note = 'Built a TypeScript dashboard with accessible charts, filters and full keyboard navigation.\nThe team used it to review weekly reports.';
    await page.evaluate(note => {
      const rows = [
        ['Role', 'Name', 'Year', 'Notes', 'Stage'],
        ['Data', 'Ada Moreno', 2027, 'Python, SQL, DuckDB and dashboards', 'Interview'],
        ['Data', 'Noah Cruz', 2028, 'Reporting and quality checks', 'Review'],
        ['Software', 'Clara Vega', 2027, note, 'Interview'],
        ['Software', 'Eli Ruiz', 2027, 'React, Node and Playwright', 'Review'],
        ['Growth', 'Nora Campos', 2028, 'Market research and analytics', 'Interview'],
        ['Growth', 'Leo Silva', 2027, 'Interviews, CRM and partnerships', 'Review'],
      ];
      window.sheets = [
        { sheet: 'Applications', data: rows },
        { sheet: 'Archive', data: Array.from({ length: 2400 }, (_, i) => [i + 1, 'Archived', false, null, '', '', 'Overdue', i ? '' : 'x'.repeat(10000)]) },
      ];
      window.switchPath('/workspace/applications.xlsx');
    }, note);
    const surface = page.locator('.sheet-reader');
    await page.getByLabel('Filter value').fill('Software');
    await expect(surface.locator('tbody tr')).toHaveCount(3);
    const sortName = surface.getByRole('button', { name: 'Sort by Name' });
    await sortName.click();
    await sortName.click();
    await surface.locator('tbody tr').nth(1).locator('td').nth(1).click();
    await expect(surface.locator('.sheet-value')).toHaveText('Eli Ruiz');
    await expect(surface.locator('.sheet-inspector strong')).toHaveText('B5');
    await page.keyboard.press('ArrowDown');
    await expect(surface.locator('.sheet-inspector strong')).toHaveText('B4');
    await sortName.click();
    await page.getByRole('button', { name: 'Clear filter' }).click();
    const notes = surface.locator('[data-cell="3:3"]');
    await notes.click();
    await expect(surface.locator('.sheet-inspector strong')).toHaveText('D4');
    await expect(surface.locator('.sheet-value')).toHaveText(note);
    const handle = page.getByRole('separator', { name: 'Resize column D' });
    await handle.press('ArrowRight');
    await expect(notes).toHaveCSS('width', '160px');
    await handle.press('Enter');
    await expect(notes).toHaveCSS('width', '144px');
    const edge = await handle.boundingBox();
    await page.mouse.move(edge.x + 3, edge.y + 10);
    await page.mouse.down();
    await page.mouse.move(edge.x + 53, edge.y + 10);
    await page.mouse.up();
    await expect(notes).toHaveCSS('width', '194px');
    await notes.click();
    await page.mouse.move(2, 2);
    await expect(surface).toHaveCSS('background-color', 'rgb(248, 246, 241)');
    await contrast('Paper cell', notes, notes);
    await contrast('Paper address', surface.locator('.sheet-inspector strong'), surface);
    const header = surface.locator('thead th[scope="col"]').first();
    await contrast('Paper column heading', header, header);
    const sheetGrid = await surface.locator('[data-virtuoso-scroller]').boundingBox();
    assert.ok((await surface.locator('.sheet-value').boundingBox()).y >= sheetGrid.y + sheetGrid.height);
    if (screenshots) {
      await page.screenshot({ path: path.join(screenshots, 'sheet-paper.png') });
      await openView();
      await listRow('Background').click();
      await expect(page.getByRole('menu', { name: 'Background' })).toBeVisible();
      await page.mouse.move(2, 2);
      await page.screenshot({ path: path.join(screenshots, 'sheet-background.png') });
      await closeView();
    }
    await pick('Background', 'Theme');
    await expect(surface).toHaveAttribute('data-reader-background', 'theme');
    await expect(surface.locator('.sheet-value')).toHaveText(note);
    await page.mouse.move(2, 2);
    if (screenshots) await page.screenshot({ path: path.join(screenshots, 'sheet-theme.png') });
    await pick('Background', 'Paper');
    await openView();
    await viewMenu.getByRole('menuitem', { name: 'Zoom in', exact: true }).click();
    await closeView();
    await expect(notes).toHaveCSS('width', '213px');
    await expect(surface.locator('.sheet-value')).toHaveText(note);
    await chip.click();
    const picker = page.getByLabel('Spreadsheet sheet');
    await picker.selectOption('1');
    await expect(surface.locator('.sheet-value')).toHaveCount(0);
    assert.ok(await surface.locator('tbody tr').count() < 100);
    await flag('Freeze top row', true);
    await closeView();
    await surface.locator('thead [data-cell="0:2"]').click();
    await expect(surface.locator('.sheet-value')).toHaveText('FALSE');
    for (let i = 0; i < 5; i++) await page.keyboard.press('ArrowRight');
    await expect(surface.locator('.sheet-value')).toHaveText('x'.repeat(10000));
    await page.keyboard.press('Enter');
    await expect(surface.locator('.sheet-value')).toBeFocused();
    await page.keyboard.press('End');
    await expect.poll(() => surface.locator('.sheet-value').evaluate(value => value.scrollTop)).toBeGreaterThan(0);
    await page.keyboard.press('Escape');
    await expect(surface).toBeFocused();
    await expect(surface.locator('.sheet-selected')).toBeInViewport();
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 820);
    await page.setViewportSize({ width: 440, height: 310 });
    await openView();
    const zoomIn = viewMenu.getByRole('menuitem', { name: 'Zoom in', exact: true });
    await zoomIn.click();
    await zoomIn.click();
    await closeView();
    await expect(chip).toHaveText('125%');
    assert.ok(await surface.locator('.sheet-value').evaluate(value => {
      const box = value.getBoundingClientRect();
      return box.bottom <= value.parentElement.getBoundingClientRect().bottom && value.scrollHeight > value.clientHeight;
    }), 'large cell scrolls inside the inspector on a small screen');
    // Finish navigating before the remounted list can measure the viewport.
    await whileFramesHeld(async () => {
      await chip.click();
      await page.setViewportSize({ width: 820, height: 490 });
      await surface.focus();
      for (let i = 0; i < 30; i++) await page.keyboard.press('ArrowDown');
      await expect(surface.locator('.sheet-inspector strong')).toHaveText('H31');
      await expect(surface.locator('tbody [data-cell]')).toHaveCount(0);
    });
    await expect(surface.locator('.sheet-selected')).toHaveAttribute('data-cell', '30:7');
    await expect(surface.locator('.sheet-selected')).toBeInViewport();
    // Scrolling away should not pull the selected row back into view.
    const scroller = surface.locator('[data-virtuoso-scroller]');
    await scroller.evaluate(scroller => { scroller.scrollTop = 0; });
    await expect(surface.locator('[data-cell="1:7"]')).toBeInViewport();
    await expect(surface.locator('.sheet-inspector strong')).toHaveText('H31');
    // Zooming in from the top reopens the list below its first row. The list
    // jumps there a few frames after it mounts, and the selection must stay
    // in view after that jump.
    await openView();
    await whileFramesHeld(async () => {
      await zoomIn.click();
      await closeView();
      await surface.focus();
      for (let i = 0; i < 30; i++) await page.keyboard.press('ArrowDown');
      await expect(surface.locator('.sheet-inspector strong')).toHaveText('H61');
      await expect(surface.locator('tbody [data-cell]')).toHaveCount(0);
    });
    await nextFrames(10);
    await expect(surface.locator('.sheet-selected')).toHaveAttribute('data-cell', '60:7');
    await expect(surface.locator('.sheet-selected')).toBeInViewport();
    await scroller.evaluate(scroller => { scroller.scrollTop = 0; });
    await nextFrames(10);
    await expect(surface.locator('[data-cell="1:7"]')).toBeInViewport();
    await expect(surface.locator('.sheet-inspector strong')).toHaveText('H61');
    await chip.click();
    await picker.selectOption('0');
    await expect(notes).toHaveCSS('width', '194px');
    await handle.dblclick();
    await expect(notes).toHaveCSS('width', '144px');
    await notes.click();
    await surface.getByRole('button', { name: 'Close cell inspector' }).click();
    await expect(surface).toBeFocused();
    await expect(surface.locator('.sheet-value')).toHaveCount(0);
    await page.evaluate(() => window.switchPath('/workspace/example.sqlite'));
    await expect(surface).toContainText('Boston');
    await page.getByLabel('Filter value').fill('B');
    await expect(surface).not.toContainText('Cork');
    await page.getByRole('button', { name: 'Summary', exact: true }).click();
    await expect(page.locator('.table-summary')).toContainText('2 distinct');
    if (screenshots) await page.screenshot({ path: path.join(screenshots, 'sqlite-summary.png') });
    await page.getByLabel('SQLite table').selectOption('1');
    await expect(surface.locator('[data-cell="1:0"]')).toHaveText('3');
    await expect(page.getByLabel('Filter value')).toHaveValue('');
    await expect(page.locator('.table-summary')).toHaveCount(0);
    await page.evaluate(() => {
      window.diskText = '# Interview schedule\n\nEach interview starts with a short introduction and a walkthrough of a recent project.\n\n> Allow 15 minutes between sessions to compare notes.\n\n## Review\n\n- Check the application\n- Record feedback in the team workbook';
      window.switchPath('/workspace/notes.md');
    });
    await page.getByRole('button', { name: 'Preview', exact: true }).click();
    const markdown = page.locator('.spark-markdown');
    await expect(markdown).toHaveCSS('background-color', 'rgb(248, 246, 241)');
    await expect(markdown).toHaveAttribute('data-reading-style', 'handbook');
    await contrast('Paper Markdown', markdown, markdown);
    if (screenshots) await page.screenshot({ path: path.join(screenshots, 'markdown-handbook.png') });
    await pick('Reading style', 'Reader');
    await openView();
    await viewMenu.getByRole('menuitemcheckbox', { name: 'Outline' }).click();
    await expect(page.getByRole('navigation', { name: 'Outline' })).toContainText('Review');
    await page.mouse.move(2, 2);
    if (screenshots) await page.screenshot({ path: path.join(screenshots, 'markdown-paper.png') });
    await pick('Background', 'Charcoal');
    await expect(markdown).toHaveCSS('background-color', 'rgb(32, 32, 32)');
    await expect(markdown).toHaveAttribute('data-reading-style', 'reader');
    await contrast('Charcoal Markdown', markdown, markdown);
    await expect(page.getByRole('navigation', { name: 'Outline' })).toBeVisible();
    await page.mouse.move(2, 2);
    if (screenshots) await page.screenshot({ path: path.join(screenshots, 'markdown-charcoal.png') });
    assert.deepEqual(errors, []);
    console.log('PASS CSV editing and layout, spreadsheet resize, freeze, zoom and keyboard navigation, shared reader backgrounds and Markdown outline');
  } finally {
    await browser?.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
}
main().catch((error) => { console.error(error.stack ?? String(error)); process.exitCode = 1; });

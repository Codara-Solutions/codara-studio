#!/usr/bin/env node
// test-runner: heavy (launches Chromium through Playwright)
"use strict";

// The Explorer (FileTree.tsx) from the keyboard alone, in a browser with the
// real component over a pretend disk: moving, folding, opening, selecting,
// the row menu, rename and delete, in a small tree (plain DOM) and in one of
// 400 files (Virtuoso, where the current row can be unmounted), and where
// focus is after each. test-list-keyboard.cjs covers the key rules alone.
//
//   node scripts/test-explorer-keyboard-ui.cjs

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const esbuild = require("esbuild");
const { chromium } = require("@playwright/test");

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

const HARNESS = `
import React from "react";
import { createRoot } from "react-dom/client";
import FileTree from "./src/renderer/src/components/FileTree";

const files = new Set(window.__files);
const list = (dir) => {
  const seen = new Map();
  for (const file of files) {
    if (!file.startsWith(dir + "/")) continue;
    const [name, ...rest] = file.slice(dir.length + 1).split("/");
    if (!name) continue;
    seen.set(name, { name, path: dir + "/" + name, isDir: rest.length > 0 });
  }
  return [...seen.values()].sort((a, b) => Number(b.isDir) - Number(a.isDir) || a.name.localeCompare(b.name));
};
const log = (...call) => window.__log.push(call);
window.__log = [];
const listeners = new Set();
// A file deleted outside the app, reported as the disk watcher does.
window.__vanish = (path) => {
  files.delete(path);
  for (const listener of listeners) listener({ root: "/w", dirs: [path.slice(0, path.lastIndexOf("/"))] });
};
window.spark = {
  fs: {
    list: async (dir) => list(dir),
    addWatchRoot: async () => {},
    setWatchedDirs: async () => [],
    onChanged: (listener) => { listeners.add(listener); return () => listeners.delete(listener); },
    removeWatchRoot: async () => {},
    revealInOS: async (path) => log("reveal", path),
    createFile: async ({ parentPath, name }) => { log("create", parentPath, name); files.add(parentPath + "/" + name); },
    renameFile: async ({ path, newName }) => {
      log("rename", path, newName);
      const next = path.slice(0, path.lastIndexOf("/") + 1) + newName;
      for (const file of [...files]) {
        if (file !== path && !file.startsWith(path + "/")) continue;
        files.delete(file);
        files.add(next + file.slice(path.length));
      }
      return { name: newName, path: next, isDir: false };
    },
    deleteToStash: async (path) => {
      log("delete", path);
      for (const file of [...files]) if (file === path || file.startsWith(path + "/")) files.delete(file);
      return { token: path, originalPath: path };
    },
    moveEntries: async ({ destDir, sourcePaths }) => { log("move", destDir, ...sourcePaths); return []; },
    getPathForFile: (file) => file.name.replaceAll("|", "/"),
  },
  clipboard: {
    writeFilePaths: async (paths) => { log("clip", ...paths); return true; },
    readFilePaths: async () => [],
  },
};

const props = { onOpenFile: (entry, options) => log("open", entry.path, options), collapsed: false, onToggleCollapse() {} };
createRoot(document.getElementById("root")).render(
  <div style={{ width: 280 }}>
    <button id="before">before</button>
    <div style={{ height: 300 }}><FileTree cwd="/w" {...props} /></div>
    <div style={{ height: 120 }}><FileTree cwd="/ext" variant="external" {...props} /></div>
    <button id="after">after</button>
  </div>,
);
`;

const SMALL = ["/w/docs/guide.md", "/w/src/lib/deep.ts", "/w/src/a.ts", "/w/src/b.ts", "/w/one two.txt", "/w/three.txt", "/ext/note.md"];
const BIG = Array.from({ length: 400 }, (_, i) => `/w/f${String(i).padStart(3, "0")}.txt`).concat("/ext/note.md");

async function main() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "codara-explorer-keyboard-"));
  let browser;
  let failed = 0;
  try {
    await esbuild.build({
      stdin: { contents: HARNESS, resolveDir: ROOT, sourcefile: "harness.tsx", loader: "tsx" },
      bundle: true,
      platform: "browser",
      format: "iife",
      outfile: path.join(directory, "harness.js"),
      jsx: "automatic",
      alias: { "@shared": path.join(ROOT, "src", "shared") },
      loader: { ".css": "empty", ".svg": "dataurl", ".png": "dataurl" },
      logLevel: "silent",
      define: { "process.env.NODE_ENV": '"production"' },
    });
    fs.writeFileSync(
      path.join(directory, "harness.html"),
      `<!doctype html><html><body style="margin:0"><div id="root"></div><script src="harness.js"></script></body></html>`,
    );
    browser = await launchBrowser();

    const scenario = async (name, files, fn) => {
      const page = await browser.newPage();
      page.setDefaultTimeout(5000);
      const errors = [];
      page.on("pageerror", (err) => errors.push(err.message));
      try {
        await page.addInitScript((list) => { window.__files = list; }, files);
        await page.goto("file://" + path.join(directory, "harness.html"));
        await page.locator("[data-fs-row]").nth(2).waitFor();
        await fn(kit(page));
        assert.deepEqual(errors, [], "no page errors");
        console.log(`PASS ${name}`);
      } catch (err) {
        failed += 1;
        console.error(`FAIL ${name}`);
        console.error(err && err.stack ? err.stack : err);
      } finally {
        await page.close();
      }
    };

    const kit = (page) => {
      const tree = page.getByRole("tree", { name: "Files in w" });
      // The row the tree names to a screen reader, and whether that row exists.
      const named = () =>
        page.evaluate(() => {
          const id = document.activeElement?.getAttribute("aria-activedescendant");
          return id ? (document.getElementById(id)?.dataset.fsPath ?? "unmounted") : null;
        });
      return {
        page,
        tree,
        row: (p) => page.locator(`[data-fs-path="${p}"]`),
        menu: page.getByRole("menu"),
        item: (label) => page.getByRole("menuitem", { name: label, exact: true }),
        press: async (...keys) => { for (const key of keys) await page.keyboard.press(key); },
        enter: async () => { await page.locator("#before").focus(); await tabInto(page); },
        at: async (expected) => {
          await page.waitForFunction(
            (want) => {
              const id = document.activeElement?.getAttribute("aria-activedescendant");
              return document.activeElement?.getAttribute("role") === "tree" && !!id && document.getElementById(id)?.dataset.fsPath === want;
            },
            expected,
          ).catch(async () => assert.fail(`the keyboard is on ${await named()}, not ${expected}`));
        },
        selected: () =>
          page.evaluate(() => [...document.querySelectorAll('[data-fs-row][aria-selected="true"]')].map((el) => el.dataset.fsPath)),
        log: () => page.evaluate(() => window.__log.splice(0)),
        focusLabel: () => page.evaluate(() => document.activeElement?.textContent),
      };
    };
    // Tabs forward from the button above until a tree has focus: the section
    // header and its + button come first.
    const tabInto = async (page) => {
      for (let i = 0; i < 6; i += 1) {
        await page.keyboard.press("Tab");
        if (await page.evaluate(() => document.activeElement?.getAttribute("role") === "tree")) return;
      }
      assert.fail("Tab never reached the tree");
    };

    await scenario("one Tab stop, then arrows move, fold and open", SMALL, async (t) => {
      await t.enter();
      await t.at("/w/docs");
      assert.deepEqual(await t.selected(), [], "Tab alone selects nothing");
      assert.equal(await t.row("/w/docs").getAttribute("data-fs-current"), "true", "the current row draws the ring");
      await t.press("Tab");
      assert.equal(await t.page.evaluate(() => document.activeElement?.getAttribute("aria-label")), "Files in ext", "the next Tab leaves the tree");
      await t.press("Shift+Tab");
      await t.at("/w/docs");

      await t.press("ArrowDown");
      await t.at("/w/src");
      assert.deepEqual(await t.selected(), ["/w/src"]);
      const src = t.row("/w/src");
      assert.equal(await src.getAttribute("aria-expanded"), "false");
      await t.press("ArrowRight");
      await t.row("/w/src/a.ts").waitFor();
      assert.equal(await src.getAttribute("aria-expanded"), "true");
      const a = t.row("/w/src/a.ts");
      assert.deepEqual(
        [await a.getAttribute("aria-level"), await a.getAttribute("aria-posinset"), await a.getAttribute("aria-setsize")],
        ["2", "2", "3"],
      );
      await t.press("ArrowRight");
      await t.at("/w/src/lib");
      await t.press("ArrowDown", "ArrowDown");
      await t.at("/w/src/b.ts");
      await t.log();
      await t.press("Enter");
      assert.deepEqual(await t.log(), [["open", "/w/src/b.ts", { preview: true }]]);
      await t.at("/w/src/b.ts");
      await t.press("ArrowLeft");
      await t.at("/w/src");
      await t.press("ArrowLeft");
      await t.row("/w/src/a.ts").waitFor({ state: "detached" });
      await t.press("End");
      await t.at("/w/three.txt");
      await t.press("ArrowUp");
      await t.at("/w/one two.txt");
      await t.press("Home");
      await t.at("/w/docs");
    });

    await scenario("Shift extends, Ctrl moves without selecting, folding leaves nothing hidden selected", SMALL, async (t) => {
      await t.enter();
      await t.press("ArrowDown", "ArrowRight");
      await t.row("/w/src/a.ts").waitFor();
      await t.press("Shift+ArrowDown", "Shift+ArrowDown");
      assert.deepEqual(await t.selected(), ["/w/src", "/w/src/lib", "/w/src/a.ts"]);
      await t.press("Control+c");
      assert.deepEqual(await t.log(), [["clip", "/w/src"]]);
      await t.press("Control+ArrowDown");
      await t.at("/w/src/b.ts");
      assert.equal((await t.selected()).length, 3);
      await t.press("Control+Space");
      assert.equal((await t.selected()).length, 4);
      await t.press("ArrowLeft", "ArrowLeft");
      await t.row("/w/src/a.ts").waitFor({ state: "detached" });
      await t.press("Control+x");
      assert.deepEqual(await t.log(), [["clip", "/w/src"]]);
    });

    for (const key of ["ContextMenu", "Shift+F10"]) {
      await scenario(`${key} opens the row's menu, Escape and Tab give focus back`, SMALL, async (t) => {
        await t.enter();
        await t.press("End", key);
        await t.menu.waitFor();
        assert.equal(await t.page.getByRole("menu").count(), 1);
        assert.equal(await t.focusLabel(), "OpenEnter", "the first item has focus");
        const box = await t.menu.boundingBox();
        const rowBox = await t.row("/w/three.txt").boundingBox();
        assert.ok(Math.abs(box.y - (rowBox.y + rowBox.height)) < 60, "the menu opens by its row");
        await t.press("ArrowUp");
        assert.equal(await t.focusLabel(), "Delete");
        await t.press("ArrowDown", "ArrowDown");
        assert.equal(await t.focusLabel(), "Open to SideAlt+click");
        await t.press("Escape");
        await t.menu.waitFor({ state: "detached" });
        await t.at("/w/three.txt");
        assert.deepEqual(await t.selected(), ["/w/three.txt"], "Escape closed the menu only");
        await t.press(key, "Tab");
        await t.menu.waitFor({ state: "detached" });
        await t.at("/w/three.txt");
        await t.press(key, "Enter");
        assert.deepEqual(await t.log(), [["open", "/w/three.txt", { preview: true }]]);
        await t.at("/w/three.txt");
      });
    }

    await scenario("with no current row the menu is the root's", SMALL, async (t) => {
      await t.enter();
      await t.press("ArrowDown", "Escape", "ContextMenu");
      await t.menu.waitFor();
      assert.equal(await t.menu.getAttribute("aria-label"), "Explorer actions");
      await t.press("End", "Enter");
      assert.deepEqual(await t.log(), [["reveal", "/w"]]);
      assert.equal(await t.page.evaluate(() => document.activeElement?.getAttribute("role")), "tree");
    });

    await scenario("Delete needs two presses, not a held key, and focus goes to the next row", SMALL, async (t) => {
      await t.enter();
      await t.press("End", "ArrowUp", "ContextMenu", "End");
      await t.page.keyboard.down("Enter");
      for (let i = 0; i < 5; i += 1) await t.page.keyboard.down("Enter");
      await t.page.keyboard.up("Enter");
      assert.equal(await t.focusLabel(), "Click again to confirm");
      await t.press("ArrowUp", "ArrowDown");
      assert.equal(await t.focusLabel(), "Delete", "leaving the item disarms it");
      assert.deepEqual(await t.log(), []);
      await t.press("Enter", "Enter");
      await t.row("/w/one two.txt").waitFor({ state: "detached" });
      assert.deepEqual(await t.log(), [["delete", "/w/one two.txt"]]);
      await t.at("/w/three.txt");
      assert.deepEqual(await t.selected(), [], "the next row is not selected");
    });

    await scenario("rename and new file give focus back; a click elsewhere keeps it", SMALL, async (t) => {
      await t.enter();
      await t.press("End", "F2");
      const input = t.page.getByRole("textbox");
      await input.fill("zz last.txt");
      await t.press("Enter");
      await t.at("/w/zz last.txt");
      await t.press("F2");
      await input.waitFor();
      await t.press("ArrowUp", "Escape");
      await t.at("/w/zz last.txt");
      await t.press("Home", "ContextMenu");
      await t.item("New File").focus();
      await t.press("Enter");
      await input.fill("new.md");
      await t.press("Enter");
      await t.row("/w/docs/new.md").waitFor();
      await t.at("/w/docs");
      assert.deepEqual(await t.log(), [["rename", "/w/three.txt", "zz last.txt"], ["create", "/w/docs", "new.md"]]);
      await t.press("F2");
      await input.waitFor();
      await t.page.waitForTimeout(50);
      await t.page.locator("#after").click();
      await input.waitFor({ state: "detached" });
      assert.equal(await t.page.evaluate(() => document.activeElement?.id), "after");
    });

    await scenario("keys in an attached folder's tree leave the other tree alone", SMALL, async (t) => {
      await t.enter();
      await t.press("End", "Tab");
      await t.press("Control+c");
      assert.deepEqual(await t.log(), [], "copy does not reach the first tree's selection");
      await t.press("F2");
      assert.equal(await t.row("/w/three.txt").getByRole("textbox").count(), 0);
    });

    await scenario("F2 renames inside an attached folder, never the folder itself", SMALL, async (t) => {
      const input = t.page.getByRole("textbox");
      await t.enter();
      await t.press("Tab");
      await t.at("/ext");
      await t.press("F2");
      await t.page.waitForTimeout(50);
      assert.equal(await input.count(), 0, "the attached folder keeps its name");
      await t.at("/ext");
      if ((await t.row("/ext").getAttribute("aria-expanded")) === "false") await t.press("ArrowRight");
      await t.row("/ext/note.md").waitFor();
      await t.press("ArrowDown", "F2");
      await input.fill("renamed.md");
      await t.press("Enter");
      await t.at("/ext/renamed.md");
      assert.deepEqual(await t.log(), [["rename", "/ext/note.md", "renamed.md"]]);
    });

    await scenario("after a delete, paste goes to the folder the keyboard is in", SMALL, async (t) => {
      await t.enter();
      await t.press("ArrowDown", "ArrowRight");
      await t.row("/w/src/a.ts").waitFor();
      await t.press("End", "Control+x", "Home", "ArrowDown", "ArrowDown", "ArrowDown");
      await t.at("/w/src/a.ts");
      await t.press("ContextMenu", "End", "Enter", "Enter");
      await t.row("/w/src/a.ts").waitFor({ state: "detached" });
      await t.at("/w/src/b.ts");
      await t.log();
      await t.press("Control+v");
      await t.page.waitForFunction(() => window.__log.length > 0);
      assert.deepEqual(await t.log(), [["move", "/w/src", "/w/three.txt"]]);
    });

    await scenario("Shift+Arrow extends from the current row once the anchor's file is gone", SMALL, async (t) => {
      await t.enter();
      await t.press("ArrowDown", "ArrowRight");
      await t.row("/w/src/a.ts").waitFor();
      await t.press("ArrowDown", "ArrowDown");
      await t.at("/w/src/a.ts");
      await t.page.evaluate(() => window.__vanish("/w/src/a.ts"));
      await t.at("/w/src/b.ts");
      await t.press("Shift+ArrowDown", "Shift+ArrowDown");
      assert.deepEqual(await t.selected(), ["/w/src/b.ts", "/w/one two.txt", "/w/three.txt"]);
    });

    await scenario("the mouse works as before and draws no ring", SMALL, async (t) => {
      await t.row("/w/docs").click();
      await t.row("/w/docs/guide.md").click();
      assert.deepEqual(await t.log(), [["open", "/w/docs/guide.md", { preview: true, toSide: false }]]);
      assert.equal(await t.page.locator("[data-fs-current]").count(), 0);
      await t.press("ArrowDown");
      await t.at("/w/src");
      await t.row("/w/docs").click({ button: "right" });
      await t.item("Copy Path").waitFor();
      await t.page.locator("#after").click();
      await t.menu.waitFor({ state: "detached" });
      assert.equal(await t.page.evaluate(() => document.activeElement?.id), "after", "a click elsewhere keeps its focus");
    });

    await scenario("Enter on Cancel does not move the folder", SMALL, async (t) => {
      const drop = () =>
        t.page.evaluate(() => {
          const data = new DataTransfer();
          data.items.add(new File([""], "|w|src"));
          const target = document.querySelector('[data-fs-path="/w/docs"]');
          const box = target.getBoundingClientRect();
          target.dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: data, clientX: box.x + 20, clientY: box.y + 5 }));
        });
      const dialog = t.page.getByRole("alertdialog");
      await drop();
      await dialog.waitFor();
      await dialog.getByRole("button", { name: "Cancel" }).focus();
      await t.press("Enter");
      await dialog.waitFor({ state: "detached" });
      assert.deepEqual(await t.log(), []);
      await drop();
      await dialog.waitFor();
      await t.press("Enter");
      await dialog.waitFor({ state: "detached" });
      assert.deepEqual(await t.log(), [["move", "/w/docs", "/w/src"]]);
    });

    for (const [name, files, last] of [["plain", Array.from({ length: 60 }, (_, i) => `/w/n${String(i).padStart(2, "0")}.txt`).concat("/ext/note.md"), "/w/n59.txt"], ["virtualized", BIG, "/w/f399.txt"]]) {
      await scenario(`a press with nothing focused leaves a scrolled ${name} list where it is`, files, async (t) => {
        const scrollTop = () => t.tree.evaluate((list) => list.firstElementChild.scrollTop);
        await t.tree.hover();
        await t.page.mouse.wheel(0, 100_000);
        await t.row(last).waitFor();
        await t.page.waitForTimeout(100);
        const before = await scrollTop();
        assert.ok(before > 0);
        const box = await t.row(last).boundingBox();
        const blank = [box.x + 100, box.y + box.height + 4];
        await t.page.mouse.click(...blank);
        await t.page.waitForTimeout(50);
        assert.equal(await scrollTop(), before, "a press on blank space");
        await t.page.evaluate(() => document.activeElement.blur());
        await t.page.mouse.click(...blank, { button: "right" });
        await t.menu.waitFor();
        await t.press("Escape");
        await t.menu.waitFor({ state: "detached" });
        await t.page.waitForTimeout(50);
        assert.equal(await scrollTop(), before, "a closed menu");
        await t.page.evaluate(() => document.activeElement.blur());
        await t.row(last).click();
        await t.page.waitForTimeout(50);
        assert.equal(await scrollTop(), before, "a press on a row");
        assert.deepEqual(await t.log(), [["open", last, { preview: true, toSide: false }]]);
        assert.equal(await t.page.locator("[data-fs-current]").count(), 0, "a press draws no ring");
      });
    }

    await scenario("a virtualized tree keeps focus on rows it unmounts", BIG, async (t) => {
      assert.ok((await t.page.locator("[data-fs-row]").count()) < 200, "the list is virtualized");
      await t.enter();
      await t.at("/w/f000.txt");
      await t.press("End");
      await t.at("/w/f399.txt");
      assert.equal(await t.row("/w/f000.txt").count(), 0, "the first row is unmounted");
      assert.equal(await t.row("/w/f399.txt").getAttribute("aria-posinset"), "400");
      await t.press("Home", "PageDown", "ArrowDown");
      await t.page.waitForFunction(() => document.querySelector("[data-fs-current]") !== null);
      const current = await t.page.locator("[data-fs-current]").getAttribute("data-fs-path");
      await t.tree.hover();
      await t.page.mouse.wheel(0, 100_000);
      await t.row(current).waitFor({ state: "detached" });
      assert.equal(await t.page.evaluate(() => document.activeElement?.getAttribute("role")), "tree", "focus survives the scroll");
      await t.press("Shift+F10");
      await t.menu.waitFor();
      const box = await t.menu.boundingBox();
      assert.equal(await t.menu.getAttribute("aria-label"), `Actions for ${path.posix.basename(current)}`);
      await t.row(current).waitFor();
      const viewport = await t.tree.boundingBox();
      const rowBox = await t.row(current).boundingBox();
      assert.ok(rowBox.y >= viewport.y - 1 && rowBox.y + rowBox.height <= viewport.y + viewport.height + 1, "the row scrolled back into view");
      assert.ok(box.y >= 0);
      await t.press("Escape");
      await t.at(current);
    });
  } finally {
    await browser?.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
  if (failed) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

#!/usr/bin/env node
// test-runner: heavy (launches Chromium through Playwright)
"use strict";

// Exercise the real Explorer, including virtualized rows that can lose their DOM node.
const assert = require("node:assert/strict");
const path = require("node:path");
const keyboardTests = require("./keyboard-browser.cjs");

const HARNESS = `
import React from "react";
import { createRoot } from "react-dom/client";
import FileTree from "./src/renderer/src/components/FileTree";

const files = new Set(window.__files);
// End can arrive after the initial rows mount but before the list measures.
if (files.has("/ext/slow.txt")) window.ResizeObserver = class extends ResizeObserver {
  constructor(notify) { super((...args) => setTimeout(() => notify(...args), 200)); }
};
const list = (dir) => {
const seen = new Map();
for (const file of files) {
  if (!file.startsWith(dir + "/")) continue;
  const [name, ...rest] = file.slice(dir.length + 1).split("/");
  if (!name) continue;
  seen.set(name, { name, path: dir + "/" + name, isDir: rest.length > 0, ext: name.split(".").pop() });
}
return [...seen.values()].sort((a, b) => Number(b.isDir) - Number(a.isDir) || a.name.localeCompare(b.name));
};
const log = (...call) => window.__log.push(call);
window.__log = [];
window.addEventListener("spark:open-browser-url", (event) => log("codara", event.detail.url));
const listeners = new Set();
// A file deleted outside the app, reported as the disk watcher does.
window.__vanish = (path) => {
files.delete(path);
for (const listener of listeners) listener({ root: "/w", dirs: [path.slice(0, path.lastIndexOf("/"))] });
};
window.spark = {
projects: { documentLink: async () => null },
openExternal: async (url) => log("link", url),
openInSystemBrowser: async (url) => log("system", url),
openInNewPreview: async (url) => log("preview", url),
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
  writeText: async (text) => log("copy", text),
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

keyboardTests(HARNESS, false, async (run) => {
  const scenario = (name, files, fn) => run(name, kit, fn, files);
  // A wheel event can finish after the click on macOS. Set up the scroll
  // position once the virtual spacer exists, without moving keyboard focus.
  const scroll = async (t, top, count = 400) => {
    const list = await t.tree.elementHandle();
    await t.page.waitForFunction(([el, n]) => el.firstElementChild.scrollHeight >= n * 22, [list, count]);
    await list.evaluate((el, y) => { el.firstElementChild.scrollTop = y; }, top);
  };
  const kit = async (page) => {
    await page.locator("[data-fs-row]").nth(2).waitFor();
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
      // The input selects the name's stem again a frame after it opens, which
      // would land between fill's own select and insert.
      fillName: async (value) => {
        const input = page.getByRole("textbox");
        await input.waitFor();
        await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
        await input.fill(value);
      },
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
    await t.move("/w/docs", "Shift+Tab");

    await t.move("/w/src", "ArrowDown");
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
    await t.move("/w/src/lib", "ArrowRight");
    await t.move("/w/src/b.ts", "ArrowDown", "ArrowDown");
    await t.log();
    await t.press("Enter");
    assert.deepEqual(await t.log(), [["open", "/w/src/b.ts", { preview: true }]]);
    await t.at("/w/src/b.ts");
    await t.move("/w/src", "ArrowLeft");
    await t.press("ArrowLeft");
    await t.row("/w/src/a.ts").waitFor({ state: "detached" });
    await t.move("/w/three.txt", "End");
    await t.move("/w/one two.txt", "ArrowUp");
    await t.move("/w/docs", "Home");
  });

  await scenario("Shift extends, Ctrl moves without selecting, folding leaves nothing hidden selected", SMALL, async (t) => {
    await t.enter();
    await t.press("ArrowDown", "ArrowRight");
    await t.row("/w/src/a.ts").waitFor();
    await t.press("Shift+ArrowDown", "Shift+ArrowDown");
    assert.deepEqual(await t.selected(), ["/w/src", "/w/src/lib", "/w/src/a.ts"]);
    await t.press("Control+c");
    assert.deepEqual(await t.log(), [["clip", "/w/src"]]);
    await t.move("/w/src/b.ts", "Control+ArrowDown");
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

  await scenario("SharePoint always offers both browsers and Copy link alongside local actions",
    [...SMALL, "/w/docs/plan.docx", "/w/docs/preview.html"], async (t) => {
      const base = "https://example.sharepoint.com/sites/Design/Library/";
      await t.page.evaluate((base) => {
        window.spark.projects.documentLink = async (path) => {
          if (path === "/ext" || path === "/w/docs") return base;
          if (path === "/w/docs/plan.docx") return base + "plan.docx?web=1";
          if (path === "/w/docs/preview.html") return base + "preview.html";
          return null;
        };
      }, base);
      const share = t.item("Open in SharePoint");
      const menuFor = (path) => t.row(path).click({ button: "right" });
      const chooseBrowser = async (path) => {
        await menuFor(path);
        await share.click();
        await t.page.getByRole("menu", { name: "Link actions" }).waitFor();
        assert.deepEqual(await t.menu.getByRole("menuitem").allTextContents(),
          ["Open in Codara browser", "Open in default browser", "Copy link"]);
        assert.deepEqual(await t.log(), [], "the chooser never opens a browser by itself");
      };
      await chooseBrowser("/ext");
      await t.item("Open in Codara browser").click();
      assert.deepEqual(await t.log(), [["codara", base]]);
      await menuFor("/w/docs");
      await share.waitFor();
      await t.page.getByRole("menuitem", { name: /^Reveal in / }).click();
      assert.deepEqual(await t.log(), [["reveal", "/w/docs"]]);
      await t.row("/w/docs").click();
      const plan = "/w/docs/plan.docx";
      await chooseBrowser(plan);
      await t.press("Escape");
      await t.menu.waitFor({ state: "detached" });
      await t.at(plan);
      assert.deepEqual(await t.log(), []);
      await chooseBrowser(plan);
      await t.item("Open in default browser").click();
      await t.at(plan);
      assert.deepEqual(await t.log(), [["system", base + "plan.docx?web=1"]]);
      await chooseBrowser(plan);
      await t.press("End", "Enter");
      await t.at(plan);
      assert.deepEqual(await t.log(), [["copy", base + "plan.docx?web=1"]]);
      await menuFor("/w/docs/preview.html");
      await share.waitFor();
      await t.item("Open in Browser").click();
      assert.deepEqual(await t.log(), [["preview", "file:///w/docs/preview.html"]]);
      await menuFor("/w/docs/guide.md");
      await t.menu.waitFor();
      assert.equal(await share.count(), 0);
    });

  await scenario("a late SharePoint action leaves a bottom-clamped menu and its focus in place", SMALL, async (t) => {
    const url = "https://example.sharepoint.com/docs/";
    await t.page.evaluate(() => {
      window.spark.projects.documentLink = () => new Promise((resolve) => { window.finishLookup = resolve; });
    });
    await t.row("/w/docs").evaluate((row) => {
      row.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, clientX: 50, clientY: innerHeight - 1 }));
    });
    await t.page.waitForFunction(() => !!window.finishLookup);
    const positions = () => t.menu.evaluate((menu) =>
      [menu, ...menu.querySelectorAll('[role="menuitem"]')]
        .filter((element) => element.textContent.trim() !== "Open in SharePoint")
        .map((element) => element.getBoundingClientRect().toJSON()),
    );
    const before = await positions();
    assert.ok(Math.abs(before[0].bottom - t.page.viewportSize().height + 8) <= 1, JSON.stringify(before[0]));
    assert.equal(await t.focusLabel(), "New File");
    await t.page.evaluate((url) => window.finishLookup(url), url);
    await t.item("Open in SharePoint").waitFor();
    assert.deepEqual(await positions(), before);
    assert.equal(await t.focusLabel(), "New File");
    await t.press("ArrowUp");
    assert.ok(await t.item("Open in SharePoint").evaluate((item) => item === document.activeElement));
    await t.page.keyboard.down("Enter");
    await t.item("Open in Codara browser").waitFor();
    assert.equal(await t.focusLabel(), "Open in Codara browser");
    await t.page.keyboard.down("Enter");
    await t.page.keyboard.up("Enter");
    assert.deepEqual(await t.log(), [], "holding Enter cannot choose a browser");
    await t.press("ArrowDown", "Enter");
    await t.at("/w/docs");
    assert.deepEqual(await t.log(), [["system", url]]);
  });

  await scenario("a slow document lookup cannot add a link to another row", SMALL, async (t) => {
    await t.page.evaluate(() => {
      window.spark.projects.documentLink = async (path) => path === "/w/docs"
        ? new Promise((resolve) => { window.finishLookup = resolve; }) : null;
    });
    await t.enter();
    await t.press("ContextMenu");
    await t.page.waitForFunction(() => !!window.finishLookup);
    await t.press("Escape", "ArrowDown", "ContextMenu");
    await t.page.getByRole("menu", { name: "Actions for src" }).waitFor();
    await t.page.evaluate(() => {
      window.finishLookup("https://example.sharepoint.com/docs/");
      return new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
    });
    assert.equal(await t.item("Open in SharePoint").count(), 0);
  });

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
    await t.fillName("zz last.txt");
    await t.move("/w/zz last.txt", "Enter");
    await t.press("F2");
    await input.waitFor();
    await t.move("/w/zz last.txt", "ArrowUp", "Escape");
    await t.press("Home", "ContextMenu");
    await t.item("New File").focus();
    await t.press("Enter");
    await t.fillName("new.md");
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
    await t.move("/ext", "Tab");
    await t.press("F2");
    await t.page.waitForTimeout(50);
    assert.equal(await input.count(), 0, "the attached folder keeps its name");
    await t.at("/ext");
    if ((await t.row("/ext").getAttribute("aria-expanded")) === "false") await t.press("ArrowRight");
    await t.row("/ext/note.md").waitFor();
    await t.press("ArrowDown", "F2");
    await t.fillName("renamed.md");
    await t.move("/ext/renamed.md", "Enter");
    assert.deepEqual(await t.log(), [["rename", "/ext/note.md", "renamed.md"]]);
  });

  await scenario("a selection with the attached folder's own row deletes and cuts only what is in it", SMALL, async (t) => {
    await t.enter();
    await t.move("/ext", "Tab");
    if ((await t.row("/ext").getAttribute("aria-expanded")) === "false") await t.press("ArrowRight");
    await t.row("/ext/note.md").waitFor();
    await t.press("Shift+ArrowDown");
    assert.deepEqual(await t.selected(), ["/ext", "/ext/note.md"]);
    await t.press("Control+x");
    assert.deepEqual(await t.log(), [["clip", "/ext/note.md"]]);
    await t.press("ContextMenu");
    await t.page.getByRole("menuitem", { name: /^Cut/ }).focus();
    await t.press("Enter");
    assert.deepEqual(await t.log(), [["clip", "/ext/note.md"]]);
    await t.press("ContextMenu", "End");
    assert.equal(await t.focusLabel(), "Delete", "the label does not count the folder");
    await t.press("Enter", "Enter");
    await t.row("/ext/note.md").waitFor({ state: "detached" });
    assert.deepEqual(await t.log(), [["delete", "/ext/note.md"]]);
    await t.at("/ext");
    await t.press("Space", "Control+x");
    assert.deepEqual(await t.log(), [], "the folder alone cannot be cut");
    await t.press("ContextMenu", "End");
    assert.equal(await t.focusLabel(), "Remove from workspace");
    assert.equal(await t.page.getByRole("menuitem", { name: /^Cut/ }).count(), 0);
  });

  await scenario("coming back to the window leaves a scrolled list where it is", BIG, async (t) => {
    await t.enter();
    await t.move("/w/f001.txt", "ArrowDown");
    await scroll(t, 3000);
    await t.row("/w/f001.txt").waitFor({ state: "detached" });
    const scrollTop = () => t.tree.evaluate((list) => list.firstElementChild.scrollTop);
    const before = await scrollTop();
    // What Chromium sends when the window loses and regains focus: the
    // element stays document.activeElement throughout.
    await t.page.evaluate(() => {
      document.activeElement.dispatchEvent(new FocusEvent("focusout", { bubbles: true }));
    });
    await t.page.waitForTimeout(50);
    await t.page.evaluate(() => {
      document.activeElement.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
    });
    await t.page.waitForTimeout(100);
    assert.equal(await scrollTop(), before);
    await t.move("/w/f001.txt", "Tab", "Shift+Tab");
    assert.ok((await scrollTop()) < before, "Tab still brings the current row into view");
  });

  await scenario("after a delete, paste goes to the folder the keyboard is in", SMALL, async (t) => {
    await t.enter();
    await t.press("ArrowDown", "ArrowRight");
    await t.row("/w/src/a.ts").waitFor();
    await t.move("/w/src/a.ts", "End", "Control+x", "Home", "ArrowDown", "ArrowDown", "ArrowDown");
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
    await t.move("/w/src/a.ts", "ArrowDown", "ArrowDown");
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
    await t.move("/w/src", "ArrowDown");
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
      await scroll(t, 100_000, files.length - 1);
      await t.row(last).waitFor();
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

  await scenario("a virtualized tree keeps focus on rows it unmounts", [...BIG, "/ext/slow.txt"], async (t) => {
    assert.ok((await t.page.locator("[data-fs-row]").count()) < 200, "the list is virtualized");
    await t.enter();
    await t.at("/w/f000.txt");
    await t.move("/w/f399.txt", "End");
    assert.equal(await t.row("/w/f000.txt").count(), 0, "the first row is unmounted");
    assert.equal(await t.row("/w/f399.txt").getAttribute("aria-posinset"), "400");
    await scroll(t, 0);
    await t.row("/w/f399.txt").waitFor({ state: "detached" });
    await t.press("F2");
    await t.row("/w/f399.txt").locator("input:focus").waitFor();
    await t.move("/w/f399.txt", "Escape");
    await t.press("Home", "PageDown", "ArrowDown");
    await t.page.waitForFunction(() => document.querySelector("[data-fs-current]") !== null);
    const current = await t.page.locator("[data-fs-current]").getAttribute("data-fs-path");
    await scroll(t, 100_000);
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
    await t.move(current, "Escape");
  });
});

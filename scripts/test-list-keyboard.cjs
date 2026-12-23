#!/usr/bin/env node
"use strict";

// Unit tests for the keyboard rules of the Explorer tree and Source Control's
// lists (src/renderer/src/lib/listKeyboard.ts): what each key does on each
// kind of row, and which row takes over from one that left. The real
// components run under real key presses in test-explorer-keyboard-ui.cjs and
// test-source-control-keyboard-ui.cjs.
//
//   node scripts/test-list-keyboard.cjs

const assert = require("node:assert/strict");
const path = require("node:path");
const esbuild = require("esbuild");

const MODULE = path.join(__dirname, "..", "src", "renderer", "src", "lib", "listKeyboard.ts");
const built = esbuild.buildSync({ entryPoints: [MODULE], bundle: true, format: "cjs", platform: "node", write: false });
const loaded = { exports: {} };
new Function("module", "exports", "require", built.outputFiles[0].text)(loaded, loaded.exports, require);
const { treeKeyAction, listKeyTarget, menuKeyTarget, survivingNeighbour, isHeldActivation } = loaded.exports;

const press = (key, mods = {}) => ({
  key,
  ctrlKey: false,
  metaKey: false,
  shiftKey: false,
  altKey: false,
  repeat: false,
  ...mods,
});
const dir = (depth, open) => ({ depth, isDir: true, open });
const file = (depth) => ({ depth, isDir: false, open: false });

// src/ (open) > lib/ (closed), a.ts; docs/ (open, empty); one.txt
const ROWS = [dir(0, true), dir(1, false), file(1), dir(0, true), file(0)];
const act = (key, index, mods, rows = ROWS, start = 2) => treeKeyAction(press(key, mods), rows, index, start, 3);
const move = (index, select = "row") => ({ type: "move", index, select });
const NONE = { type: "none" };

// Moving.
assert.deepEqual(act("ArrowDown", 0), move(1));
assert.deepEqual(act("ArrowUp", 2), move(1));
assert.deepEqual(act("ArrowUp", 0), move(0), "stops at the first row");
assert.deepEqual(act("ArrowDown", 4), move(4), "stops at the last row");
assert.deepEqual(act("Home", 3), move(0));
assert.deepEqual(act("End", 0), move(4));
assert.deepEqual(act("PageDown", 0), move(3));
assert.deepEqual(act("PageDown", 3), move(4), "a page past the end lands on the last row");
assert.deepEqual(act("PageUp", 1), move(0));
assert.deepEqual(act("ArrowDown", -1), move(2), "with no current row a move lands on the start row");
assert.deepEqual(act("ArrowDown", -1, {}, [], -1), NONE, "an empty tree swallows the key");

// Selecting.
assert.deepEqual(act("ArrowDown", 0, { shiftKey: true }), move(1, "range"));
assert.deepEqual(act("End", 0, { shiftKey: true }), move(4, "range"));
assert.deepEqual(act("ArrowDown", 0, { ctrlKey: true }), move(1, "keep"));
assert.deepEqual(act("ArrowDown", 0, { metaKey: true }), move(1, "keep"));
assert.deepEqual(act(" ", 0, { ctrlKey: true }), { type: "toggle-selected" });

// Folding.
assert.deepEqual(act("ArrowRight", 1), { type: "expand" });
assert.deepEqual(act("ArrowRight", 0), move(1), "an open folder's Right goes to its first child");
assert.deepEqual(act("ArrowRight", 3), NONE, "an open empty folder has no child to go to");
assert.deepEqual(act("ArrowRight", 2), NONE);
assert.deepEqual(act("ArrowLeft", 0), { type: "collapse" });
assert.deepEqual(act("ArrowLeft", 2), move(0), "Left on a file goes to its folder");
assert.deepEqual(act("ArrowLeft", 1), move(0), "Left on a closed folder goes to its folder");
assert.deepEqual(act("ArrowLeft", 4), NONE);

// Running, once per press.
assert.deepEqual(act("Enter", 2), { type: "activate" });
assert.deepEqual(act(" ", 2), { type: "activate" });
assert.deepEqual(act("Enter", 2, { repeat: true }), NONE, "a held Enter opens once");
assert.deepEqual(act("Enter", -1), NONE);
assert.deepEqual(act("ContextMenu", 2), { type: "menu" });
assert.deepEqual(act("F10", 2, { shiftKey: true }), { type: "menu" });

// Keys that belong to someone else.
for (const [key, mods] of [
  ["PageDown", { ctrlKey: true }],
  ["PageUp", { ctrlKey: true }],
  ["ArrowRight", { ctrlKey: true }],
  ["ArrowDown", { altKey: true }],
  ["Enter", { ctrlKey: true, shiftKey: true }],
  ["F10", {}],
  ["Tab", {}],
  ["Escape", {}],
  ["Delete", {}],
  ["Backspace", {}],
  ["a", {}],
  ["c", { ctrlKey: true }],
]) {
  assert.equal(act(key, 2, mods), null, `${JSON.stringify(mods)} ${key} is left alone`);
}

// The row a new file is typed into is stepped over, at either end too.
const withInput = [null, dir(0, true), null, file(1), null];
assert.deepEqual(act("ArrowDown", 1, {}, withInput), move(3));
assert.deepEqual(act("ArrowUp", 3, {}, withInput), move(1));
assert.deepEqual(act("ArrowUp", 1, {}, withInput), move(1));
assert.deepEqual(act("ArrowDown", 3, {}, withInput), move(3));
assert.deepEqual(act("Home", 3, {}, withInput), move(1));
assert.deepEqual(act("End", 1, {}, withInput), move(3));
assert.deepEqual(act("ArrowRight", 1, {}, withInput), move(3));

// Plain lists stop at the ends; menus wrap.
assert.equal(listKeyTarget(press("ArrowDown"), 2, 3), 2);
assert.equal(listKeyTarget(press("ArrowUp"), 0, 3), 0);
assert.equal(listKeyTarget(press("End"), 0, 3), 2);
assert.equal(listKeyTarget(press("ArrowDown", { shiftKey: true }), 0, 3), null);
assert.equal(listKeyTarget(press("Enter"), 0, 3), null);
assert.equal(menuKeyTarget("ArrowDown", 2, 3), 0);
assert.equal(menuKeyTarget("ArrowUp", 0, 3), 2);
assert.equal(menuKeyTarget("ArrowUp", -1, 3), 2);
assert.equal(menuKeyTarget("ArrowDown", -1, 3), 0);
assert.equal(menuKeyTarget("Enter", 0, 3), null);

assert.equal(isHeldActivation(press("Enter", { repeat: true })), true);
assert.equal(isHeldActivation(press(" ", { repeat: true })), true);
assert.equal(isHeldActivation(press("Enter")), false);
assert.equal(isHeldActivation(press("ArrowDown", { repeat: true })), false);

// Which row takes over.
const before = ["a", "b", "b/1", "b/2", "c"];
assert.equal(survivingNeighbour(before, new Set(["a", "c"]), "b"), "c", "past the lost folder's own children");
assert.equal(survivingNeighbour(before, new Set(["a", "b"]), "c"), "b", "the last row's place goes to the one before");
assert.equal(survivingNeighbour(before, new Set(["x"]), "b"), null);
assert.equal(survivingNeighbour(before, new Set(["a"]), "never-listed"), null);

console.log("list keyboard: all assertions passed");

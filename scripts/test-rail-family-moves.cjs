#!/usr/bin/env node
"use strict";

// Unit tests for src/renderer/src/components/rail/railFamilyMoves.ts: every
// way the rail reorders or files a workspace keeps a project and its
// worktrees together (DESIGN.md, "Worktrees in the rail"), a saved order
// with a workspace between them is repaired once, and the shortcuts that go
// by rail position (jump/rail-order.ts) count rows as they did before.
//
//   node scripts/test-rail-family-moves.cjs

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const esbuild = require("esbuild");

const ROOT = path.resolve(__dirname, "..");

async function load() {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "codara-rail-family-moves-"));
  const bundle = async (entry, name) => {
    const outfile = path.join(temp, `${name}.cjs`);
    await esbuild.build({
      entryPoints: [path.join(ROOT, ...entry)],
      outfile,
      bundle: true,
      platform: "node",
      format: "cjs",
      alias: { "@shared": path.join(ROOT, "src", "shared") },
      logLevel: "silent",
    });
    return require(outfile);
  };
  const moves = await bundle(["src", "renderer", "src", "components", "rail", "railFamilyMoves.ts"], "moves");
  const order = await bundle(["src", "renderer", "src", "components", "jump", "rail-order.ts"], "rail-order");
  const { workspaceAction } = await bundle(["src", "renderer", "src", "components", "rail", "workspaceAction.ts"], "actions");
  return { moves, order, workspaceAction, cleanup: () => fs.rmSync(temp, { recursive: true, force: true }) };
}

const project = (id, cwd, extra = {}) => ({ id, name: id, cwd, color: "#111111", workers: [], ...extra });
const worktree = (id, repoCwd, extra = {}) => ({
  id,
  name: id,
  cwd: `/trees/${id}`,
  color: "#222222",
  workers: [],
  copyBranch: { repoCwd, branch: `feat/${id}`, city: id, createdAt: "2026-12-01T00:00:00.000Z" },
  ...extra,
});
const ids = (list) => list.map((item) => item.id);
const keepColor = (source) => source.color;

// The reported case: the project is a folder holding the repository.
const garden = project("garden", "/work/garden");
const parser = worktree("parser", "/work/garden/widgets");
const lexer = worktree("lexer", "/work/garden/widgets");
const notes = project("notes", "/work/notes");
const shop = project("shop", "/work/shop");

const TESTS = [];
function test(name, fn) {
  TESTS.push({ name, fn });
}

test("a saved order with a workspace between a project and its worktrees is repaired, nothing else", ({ moves }) => {
  const workspaces = [garden, notes, parser, shop, lexer];
  const railOrder = ["garden", "notes", "parser", "shop", "lexer"];
  const repaired = moves.repairRailFamilies(workspaces, railOrder);
  assert.deepEqual(ids(repaired.workspaces), ["garden", "parser", "lexer", "notes", "shop"]);
  assert.deepEqual(repaired.railOrder, ["garden", "parser", "lexer", "notes", "shop"]);
  // The same objects: names, folders, colours and groups are untouched.
  for (const workspace of repaired.workspaces) assert.equal(workspace, workspaces.find((item) => item.id === workspace.id));
  // Once: a repaired order stays as it is.
  const again = moves.repairRailFamilies(repaired.workspaces, repaired.railOrder);
  assert.equal(again.workspaces, repaired.workspaces);
  assert.equal(again.railOrder, repaired.railOrder);
});

test("a filed project's loose worktree follows its folder in the top-level order", ({ moves }) => {
  const filed = { ...garden, groupId: "g" };
  const repaired = moves.repairRailFamilies([filed, notes, parser], ["g", "notes", "parser"]);
  assert.deepEqual(repaired.railOrder, ["g", "parser", "notes"]);
});

test("a worktree new to the top-level order goes behind its project, other new ids last", ({ moves }) => {
  const placed = moves.placeNewRailEntries(["garden", "parser", "notes"], ["shop", "lexer"], [garden, parser, notes, shop, lexer]);
  assert.deepEqual(placed, ["garden", "parser", "lexer", "notes", "shop"]);
});

test("reordering: a project takes its worktrees along, a worktree does not move alone", ({ moves }) => {
  const workspaces = [garden, parser, lexer, notes, shop];
  const order = ["garden", "parser", "lexer", "notes", "shop"];
  assert.deepEqual(moves.reorderRailEntry(order, workspaces, "garden", null), ["notes", "shop", "garden", "parser", "lexer"]);
  assert.equal(moves.reorderRailEntry(order, workspaces, "parser", null), order, "a worktree alone is refused");
  // Aimed at a worktree (between the project and it): lands after the family.
  assert.deepEqual(moves.reorderRailEntry(order, workspaces, "shop", "parser"), ["garden", "parser", "lexer", "shop", "notes"]);
  assert.deepEqual(moves.reorderRailEntry(order, workspaces, "shop", "lexer"), ["garden", "parser", "lexer", "shop", "notes"]);
});

test("moving into and out of a folder: the project brings its worktrees", ({ moves }) => {
  const list = [garden, parser, lexer, notes, { ...shop, groupId: "g" }];
  const filed = moves.moveWorkspaceWithFamily(list, ["garden", "parser", "lexer", "notes", "g"], "garden", "g", null, keepColor);
  assert.deepEqual(ids(filed.list), ["notes", "shop", "garden", "parser", "lexer"]);
  assert.deepEqual(filed.list.map((workspace) => workspace.groupId ?? null), [null, "g", "g", "g", "g"]);
  assert.deepEqual(filed.affectedGroups, ["g"]);

  const out = moves.moveWorkspaceWithFamily(filed.list, ["notes", "g"], "garden", null, null, () => "#ABCDEF");
  // Last among the loose workspaces, as a single row goes.
  assert.deepEqual(ids(out.list), ["notes", "garden", "parser", "lexer", "shop"]);
  assert.deepEqual(out.list.map((workspace) => workspace.groupId ?? null), [null, null, null, null, "g"]);
  assert.deepEqual(out.list.slice(1, 4).map((workspace) => workspace.color), ["#ABCDEF", "#ABCDEF", "#ABCDEF"], "out of a folder its worktrees wear its colour");
});

test("moving: a worktree alone is refused, and nothing lands inside a family", ({ moves }) => {
  const list = [{ ...garden, groupId: "g" }, { ...parser, groupId: "g" }, { ...lexer, groupId: "g" }, notes];
  assert.equal(moves.moveWorkspaceWithFamily(list, ["g", "notes"], "parser", null, null, keepColor), null);
  assert.equal(moves.moveWorkspaceWithFamily(list, ["g", "notes"], "lexer", "g", "garden", keepColor), null);
  const between = moves.moveWorkspaceWithFamily(list, ["g", "notes"], "notes", "g", "parser", keepColor);
  assert.deepEqual(ids(between.list), ["garden", "parser", "lexer", "notes"], "before a worktree means after its family");
  assert.equal(between.list[3].groupId, "g");
  const before = moves.moveWorkspaceWithFamily(list, ["g", "notes"], "notes", "g", "garden", keepColor);
  assert.deepEqual(ids(before.list), ["notes", "garden", "parser", "lexer"]);
});

test("a save with duplicate workspace ids loses and doubles no record on repair", ({ moves }) => {
  // Two worktree records with one id: both stay, each once, behind the project.
  const first = worktree("w", "/work/garden/widgets", { color: "#AAAAAA" });
  const second = worktree("w", "/work/garden/widgets", { color: "#BBBBBB" });
  const twins = [garden, notes, first, second];
  const repaired = moves.repairRailFamilies(twins, ["garden", "notes", "w"]);
  assert.deepEqual(repaired.workspaces, [garden, first, second, notes]);
  assert.equal(repaired.workspaces[1], first);
  assert.equal(repaired.workspaces[2], second);
  assert.deepEqual(repaired.railOrder, ["garden", "w", "notes"], "the worktree's id is listed once");
  const again = moves.repairRailFamilies(repaired.workspaces, repaired.railOrder);
  assert.equal(again.workspaces, repaired.workspaces);
  assert.equal(again.railOrder, repaired.railOrder);

  // Two project records with one id: the worktrees follow the first, once.
  const otherGarden = { ...garden, color: "#CCCCCC" };
  const doubled = moves.repairRailFamilies([garden, parser, otherGarden], ["garden", "parser"]);
  assert.deepEqual(doubled.workspaces, [garden, parser, otherGarden]);

  // An order listing an id twice is not grown or shrunk.
  const order = ["garden", "notes", "parser", "parser"];
  assert.equal(moves.repairRailFamilies([garden, notes, parser], order).railOrder, order);
});

test("a loose project reordered keeps its worktrees' colours", ({ moves }) => {
  const own = { ...parser, color: "#123456" };
  const list = [garden, own, lexer, notes, shop];
  const moved = moves.moveWorkspaceWithFamily(list, ["garden", "parser", "lexer", "notes", "shop"], "garden", null, null, () => "#ABCDEF");
  assert.deepEqual(ids(moved.list), ["notes", "shop", "garden", "parser", "lexer"]);
  assert.deepEqual(moved.list.slice(3).map((workspace) => workspace.color), ["#123456", "#222222"]);
});

test("two projects on one folder: the one moved first takes the worktrees in the top-level order", ({ moves }) => {
  const first = project("first", "/work/garden");
  const second = project("second", "/work/garden");
  const workspaces = [first, parser, second];
  const order = ["first", "parser", "second"];
  assert.deepEqual(moves.reorderRailEntry(order, workspaces, "second", "first"), ["second", "parser", "first"]);
});

test("rail-position shortcuts count rows as before; a repaired order counts as the rail shows it", ({ moves, order }) => {
  const groups = [{ id: "g", name: "Folder", collapsed: false }, { id: "h", name: "Shut", collapsed: true }];
  const workspaces = [garden, notes, parser, { ...shop, groupId: "g" }, { ...lexer, groupId: "h" }];
  const railOrder = ["garden", "notes", "parser", "g", "h"];
  // As on main: loose rows in top-level order (a worktree at its own entry),
  // folder members in workspace order, a shut folder's only with includeCollapsed.
  assert.deepEqual(ids(order.workspaceRailSequence(workspaces, groups, railOrder)), ["garden", "notes", "parser", "shop"]);
  assert.deepEqual(
    ids(order.workspaceRailSequence(workspaces, groups, railOrder, { includeCollapsed: true })),
    ["garden", "notes", "parser", "shop", "lexer"],
  );
  const repaired = moves.repairRailFamilies(workspaces, railOrder);
  assert.deepEqual(ids(order.workspaceRailSequence(repaired.workspaces, groups, repaired.railOrder)), ["garden", "parser", "notes", "shop"]);
});

test("workspace batches commit once, preserve current workers and reject invalid or stale edits", ({ workspaceAction }) => {
  for (const platform of ["linux", "darwin", "win32"]) {
    let commits = 0;
    let state = { workspaces: [garden, shop], workspaceGroups: [], workspaceRailOrder: ["garden", "shop"] };
    const run = req => workspaceAction(state, req, platform, next => { commits++; state = next; });
    const first = { action: "update", id: "garden", icon: "candles" };
    const changes = [first, { action: "update", id: "shop", name: "Studio" }];
    const preview = run({ changes });
    assert.equal(preview.rows.length, 2);
    const approved = { changes, approved: preview.snapshot, until: Date.now() + 10000 };
    assert.throws(() => run({ ...approved, changes: [first, first] }), /Combine/);
    assert.throws(() => run({ ...approved, changes: [first, { ...first, id: "missing" }] }), /Unknown/);
    assert.throws(() => run({ ...approved, until: 0 }), /expired/);
    state.workspaces[0] = { ...garden, name: "Changed" };
    assert.throws(() => run(approved), /changed/);
    assert.equal(commits, 0);
    state.workspaces[0] = { ...garden, workers: [{ id: "active" }] };
    assert.equal(run(approved).applied.length, 2);
    assert.equal(commits, 1);
    assert.equal(state.workspaces[0].workers[0].id, "active");
    assert.equal(state.workspaces[1].name, "Studio");
  }
});

test("workspace tools show an SSH workspace's default icon as the rail does", ({ workspaceAction }) => {
  const box = project("box", "ssh://dev-box/work/box", { remote: { hostId: "dev-box" } });
  const state = { workspaces: [garden, box], workspaceGroups: [], workspaceRailOrder: ["garden", "box"] };
  const run = request => workspaceAction(state, request, "linux", () => assert.fail("nothing is approved"));
  assert.deepEqual(run({ action: "list" }).workspaces.map(w => w.icon), ["folder", "server"]);
  const [picked] = run({ action: "update", id: "box", icon: "rocket" }).rows;
  assert.deepEqual([picked.previousIcon, picked.icon], ["server", "rocket"]);
  assert.equal(run({ action: "update", id: "box", name: "Box" }).rows[0].icon, "server");
});

test("workspace tools preserve worktrees, reject stale approval and respect group colors", ({ workspaceAction }) => {
  let state = {
    workspaces: [garden, parser, notes, { ...shop, groupId: "g" }],
    workspaceGroups: [{ id: "g", name: "Group", color: "#ff8800", collapsed: false }],
    workspaceRailOrder: ["garden", "parser", "notes", "g"],
  };
  const run = request => workspaceAction(state, request, "linux", next => { state = next; });
  const apply = request => run({ ...request, approved: run(request).snapshot, until: Date.now() + 1000 });
  const move = { action: "update", id: "garden", groupId: "g", beforeId: "shop", icon: "candidate" };
  const preview = run(move);
  assert.equal(state.workspaces[0].groupId, undefined);
  assert.throws(() => run({ ...move, approved: preview.snapshot, until: 0 }), /expired/);
  assert.throws(() => run({ ...move, id: "parser" }), /parent/);
  assert.throws(() => run({ ...move, beforeId: "notes" }), /destination/);
  assert.throws(() => run({ ...move, icon: "<svg>" }), /Unknown icon/);
  assert.throws(() => run({ ...move, color: "#aa3333" }), /folder color/);
  assert.throws(() => run({ action: "create", id: "fresh", name: "Fresh", path: garden.cwd }), /already/);
  apply({ action: "updateGroup", id: "g", beforeId: "garden", color: "#abcdef", name: "Tools" });
  assert.throws(() => run({ ...move, approved: preview.snapshot, until: Date.now() + 1000 }), /changed/);
  apply(move);
  assert.deepEqual(ids(state.workspaces.filter(w => w.groupId === "g")), ["garden", "parser", "shop"]);
  assert.deepEqual(state.workspaceRailOrder, ["g", "notes"]);
  apply({ action: "update", id: "garden", groupId: "", beforeId: "g" });
  assert.deepEqual(state.workspaceRailOrder, ["garden", "parser", "g", "notes"]);
  const publicRows = run({ action: "list" });
  assert.equal(publicRows.workspaces.find(w => w.id === "garden").icon, "candidate");
  assert.ok(!JSON.stringify(publicRows).includes(garden.cwd));
  const icons = run({ action: "icons" }).icons;
  assert.equal(icons.length, new Set(ids(icons)).size);
  assert.ok(run({ action: "icons", query: "hiring" }).icons.some(i => i.id === "candidate"));
});

(async () => {
  const { moves, order, workspaceAction, cleanup } = await load();
  let failed = 0;
  for (const { name, fn } of TESTS) {
    try {
      await fn({ moves, order, workspaceAction });
      console.log(`PASS ${name}`);
    } catch (err) {
      failed += 1;
      console.error(`FAIL ${name}`);
      console.error(err && err.stack ? err.stack : err);
    }
  }
  cleanup();
  console.log(`\n${TESTS.length - failed}/${TESTS.length} rail-family-moves tests passed`);
  process.exit(failed ? 1 : 0);
})().catch((err) => {
  console.error(err);
  process.exit(1);
});

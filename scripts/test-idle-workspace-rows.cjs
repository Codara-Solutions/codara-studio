#!/usr/bin/env node
"use strict";

// Unit tests for src/renderer/src/components/settings/idle-workspace-rows.ts:
// which workspaces Settings, Sessions, "Idle agents per workspace" lists (only
// those with their own idle time, or just added from the menu), what its
// "Add a workspace" menu offers and in what order, a stored time whose
// workspace is gone, and that a change touches one entry and no other.
//
//   node scripts/test-idle-workspace-rows.cjs

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const esbuild = require("esbuild");

const ROOT = path.resolve(__dirname, "..");

async function load() {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "codara-idle-workspace-rows-"));
  const outfile = path.join(temp, "idle-workspace-rows.cjs");
  await esbuild.build({
    entryPoints: [path.join(ROOT, "src", "renderer", "src", "components", "settings", "idle-workspace-rows.ts")],
    outfile,
    bundle: true,
    platform: "node",
    format: "cjs",
    alias: { "@shared": path.join(ROOT, "src", "shared") },
    logLevel: "silent",
  });
  return { mod: require(outfile), cleanup: () => fs.rmSync(temp, { recursive: true, force: true }) };
}

const project = (id, name) => ({ id, name, cwd: `/projects/${id}` });
const worktree = (id, parentId) => ({
  id,
  name: id,
  cwd: `/worktrees/${id}`,
  copyBranch: { repoCwd: `/projects/${parentId}` },
});

// Three projects with thirty worktrees between them, and one worktree whose
// project is not in Codara.
const WORKSPACES = [
  worktree("wt-orbit-1", "orbit"),
  project("orbit", "Orbit"),
  project("harbor", "Harbor"),
  ...Array.from({ length: 19 }, (_, index) => worktree(`wt-orbit-${index + 2}`, "orbit")),
  ...Array.from({ length: 10 }, (_, index) => worktree(`wt-harbor-${index + 1}`, "harbor")),
  worktree("wt-lost", "gone-project"),
  project("meadow", "Meadow"),
];

async function main() {
  const { mod, cleanup } = await load();
  const { idleWorkspaceLayout, withWorkspaceIdleTime, ORPHAN_WORKTREES_GROUP } = mod;
  try {
    // Nothing stored: no rows, every workspace in the menu.
    {
      const layout = idleWorkspaceLayout(WORKSPACES, {});
      assert.deepEqual(layout.rows, []);
      assert.equal(layout.addable.length, WORKSPACES.length);
      // Projects first, ungrouped, in the saved order.
      assert.deepEqual(
        layout.addable.slice(0, 3).map((choice) => [choice.id, choice.group]),
        [
          ["orbit", undefined],
          ["harbor", undefined],
          ["meadow", undefined],
        ],
      );
      // Then each project's worktrees under it, in the saved order, then the orphan.
      const worktreeIds = layout.addable.slice(3).map((choice) => choice.id);
      assert.deepEqual(worktreeIds.slice(0, 20), ["wt-orbit-1", ...Array.from({ length: 19 }, (_, i) => `wt-orbit-${i + 2}`)]);
      assert.deepEqual(worktreeIds.slice(20, 30), Array.from({ length: 10 }, (_, i) => `wt-harbor-${i + 1}`));
      assert.deepEqual(worktreeIds.slice(30), ["wt-lost"]);
      assert.equal(layout.addable.find((choice) => choice.id === "wt-orbit-7").group, "orbit");
      assert.equal(layout.addable.find((choice) => choice.id === "wt-lost").group, ORPHAN_WORKTREES_GROUP);
      // Headings for projects with worktrees on offer, in order; none for Meadow.
      assert.deepEqual(layout.groups, [
        { id: "orbit", title: "Worktrees of Orbit" },
        { id: "harbor", title: "Worktrees of Harbor" },
        { id: ORPHAN_WORKTREES_GROUP, title: "Other worktrees" },
      ]);
    }

    // Only workspaces with their own time are rows, and they leave the menu.
    {
      const layout = idleWorkspaceLayout(WORKSPACES, { harbor: 0, "wt-orbit-4": 60 });
      assert.deepEqual(layout.rows, [
        { id: "harbor", name: "Harbor", minutes: 0 },
        { id: "wt-orbit-4", name: "wt-orbit-4", parentName: "Orbit", minutes: 60 },
      ]);
      assert.equal(layout.addable.length, WORKSPACES.length - 2);
      assert.equal(layout.addable.some((choice) => choice.id === "harbor" || choice.id === "wt-orbit-4"), false);
    }

    // A workspace just picked from the menu is a row at Default (no minutes)
    // until a time is picked; an id that is no workspace is ignored.
    {
      const layout = idleWorkspaceLayout(WORKSPACES, { harbor: 15 }, ["meadow", "not-a-workspace"]);
      assert.deepEqual(layout.rows, [
        { id: "harbor", name: "Harbor", minutes: 15 },
        { id: "meadow", name: "Meadow" },
      ]);
      assert.equal(layout.addable.some((choice) => choice.id === "meadow"), false);
    }

    // A stored time whose workspace is gone is a row of its own, last, with no
    // name, and is not dropped.
    {
      const layout = idleWorkspaceLayout(WORKSPACES, { "deleted-ws": 0, meadow: 120 });
      assert.deepEqual(layout.rows, [
        { id: "meadow", name: "Meadow", minutes: 120 },
        { id: "deleted-ws", name: null, minutes: 0 },
      ]);
      assert.equal(layout.addable.length, WORKSPACES.length - 1);
    }

    // When every worktree of a project is a row, its heading goes.
    {
      const exceptions = Object.fromEntries(
        Array.from({ length: 10 }, (_, i) => [`wt-harbor-${i + 1}`, 30]),
      );
      const layout = idleWorkspaceLayout(WORKSPACES, exceptions);
      assert.equal(layout.groups.some((group) => group.id === "harbor"), false);
      assert.equal(layout.rows.length, 10);
      assert.ok(layout.rows.every((row) => row.parentName === "Harbor"));
    }

    // A change sets or takes out one entry; every other one is kept as it was,
    // the gone workspace's too.
    {
      const before = Object.freeze({ harbor: 0, "deleted-ws": 45, meadow: 120 });
      assert.deepEqual(withWorkspaceIdleTime(before, "meadow", 15), { harbor: 0, "deleted-ws": 45, meadow: 15 });
      assert.deepEqual(withWorkspaceIdleTime(before, "orbit", 0), { harbor: 0, "deleted-ws": 45, meadow: 120, orbit: 0 });
      assert.deepEqual(withWorkspaceIdleTime(before, "harbor", null), { "deleted-ws": 45, meadow: 120 });
      assert.deepEqual(withWorkspaceIdleTime(before, "deleted-ws", null), { harbor: 0, meadow: 120 });
      assert.deepEqual(before, { harbor: 0, "deleted-ws": 45, meadow: 120 });
    }

    // No workspaces at all: nothing listed, nothing on offer.
    {
      const layout = idleWorkspaceLayout([], {});
      assert.deepEqual(layout, { rows: [], addable: [], groups: [] });
    }

    console.log("idle-workspace-rows: all checks passed");
  } finally {
    cleanup();
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});

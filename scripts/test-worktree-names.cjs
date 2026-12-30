#!/usr/bin/env node
"use strict";

// Unit tests for src/shared/worktree-names.ts: the rail's short worktree
// names, where a long one is cut and what the merged group says.
//
//   node scripts/test-worktree-names.cjs

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const esbuild = require("esbuild");

const ROOT = path.resolve(__dirname, "..");
const temp = fs.mkdtempSync(path.join(os.tmpdir(), "codara-worktree-names-"));
try {
  const outfile = path.join(temp, "worktree-names.cjs");
  esbuild.buildSync({
    entryPoints: [path.join(ROOT, "src", "shared", "worktree-names.ts")],
    outfile,
    bundle: true,
    platform: "node",
    format: "cjs",
    logLevel: "silent",
  });
  const { mergedGroupLabel, shortWorktreeNames, splitWorktreeName } = require(outfile);

  assert.deepEqual(
    shortWorktreeNames(["feat/map", "fix/login", "Hotfix/crash", "codex/pr-12/a", "release/1.2", "maria/map-pins", "main"]),
    ["map", "login", "crash", "pr-12/a", "release/1.2", "maria/map-pins", "main"],
  );
  assert.deepEqual(shortWorktreeNames(["feat/map", "fix/map", "fix/login"]), ["feat/map", "fix/map", "login"], "equal names keep their prefix");
  assert.deepEqual(shortWorktreeNames(["map", "feat/map"]), ["map", "feat/map"]);
  assert.deepEqual(shortWorktreeNames(["feat/", "feature"]), ["feat/", "feature"], "a prefix alone is the name");
  assert.deepEqual(shortWorktreeNames([]), []);
  console.log("PASS short names");

  assert.deepEqual(splitWorktreeName("short-name"), ["short-name", ""]);
  assert.deepEqual(splitWorktreeName("export-calendar-and-mail"), ["export-calendar", "-and-mail"]);
  for (const name of ["export-calendar-and-mail", "x".repeat(60), "photos-📷📷📷📷📷📷📷📷📷📷📷📷"]) {
    const parts = splitWorktreeName(name);
    assert.equal(parts.join(""), name);
    assert.ok(parts.every((part) => !/^[\uDC00-\uDFFF]/.test(part)), "never inside a character");
  }
  console.log("PASS the middle cut");

  assert.equal(mergedGroupLabel(2, ["origin/main", "main"]), "2 already in main");
  assert.equal(mergedGroupLabel(1, ["origin/release/2.0"]), "1 already in release/2.0");
  assert.equal(mergedGroupLabel(2, ["origin/main", "origin/staging"]), "2 merged");
  assert.equal(mergedGroupLabel(2, ["origin/main", undefined]), "2 merged");
  assert.equal(mergedGroupLabel(1, [null]), "1 merged");
  console.log("PASS the merged group's words");
} finally {
  fs.rmSync(temp, { recursive: true, force: true });
}

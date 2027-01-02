#!/usr/bin/env node
"use strict";

// Unit tests for what the phone's workspace list is told about worktrees:
// which are merged (src/main/worktree-cleanup/merged.ts) and which branch a
// folder is on (src/main/remote-access/phone-branches.ts).
//
//   node scripts/test-phone-rail-tree.cjs

const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const esbuild = require("esbuild");

const ROOT = path.resolve(__dirname, "..");
const temp = fs.mkdtempSync(path.join(os.tmpdir(), "codara-phone-rail-"));

async function main() {
  const outfile = path.join(temp, "bundle.cjs");
  const from = (file) => JSON.stringify(path.join(ROOT, "src", file));
  await esbuild.build({
    stdin: {
      contents: `export * from ${from("main/worktree-cleanup/merged.ts")};
        export * from ${from("main/remote-access/phone-branches.ts")};
        export { branchOrCommitFromFiles } from ${from("main/git-checkout-remote.ts")};`,
      resolveDir: ROOT,
    },
    outfile, bundle: true, platform: "node", format: "cjs", logLevel: "silent", alias: { "@shared": path.join(ROOT, "src", "shared") },
  });
  const { rememberMerged, mergedInto, onMergedChanged, createBranchReader, branchOrCommitFromFiles } = require(outfile);

  const all = new Set(["a", "b"]);
  const state = (workspaceId, more = {}) => ({ workspaceId, missing: false, branch: "x", branchGone: false, merge: "merged", target: "origin/main", autoCandidate: false, ...more });
  let changes = 0;
  onMergedChanged(() => changes++);
  rememberMerged([state("a"), state("b", { target: undefined })], all, all);
  assert.deepEqual([mergedInto("a"), mergedInto("b"), changes], ["main", "", 1]);
  rememberMerged([state("a")], all, new Set(["a"]));
  assert.deepEqual([mergedInto("b"), changes], ["", 1], "a read of one project leaves the others, and no news is not told");
  rememberMerged([state("a", { uncommitted: true })], all, new Set(["a"]));
  assert.deepEqual([mergedInto("a"), changes], [undefined, 2], "work that is nowhere else is not merged");
  rememberMerged([state("a", { missing: true, merge: "gone" })], all, new Set(["a"]));
  assert.equal(mergedInto("a"), "main");
  rememberMerged([], all, new Set(["a"]));
  assert.equal(mergedInto("a"), undefined, "one a later read could not find is not called merged");
  rememberMerged([], new Set(["a"]), new Set());
  assert.equal(mergedInto("b"), undefined, "a removed one is forgotten");
  console.log("PASS merged worktrees");

  let reads = 0;
  let answer;
  const branch = createBranchReader(() => { reads++; return new Promise((resolve) => { answer = resolve; }); }, 5);
  assert.deepEqual([await branch("/gone"), await branch("/gone"), reads], [null, null, 1], "a silent drive has one read waiting");
  answer("main");
  await new Promise(setImmediate);
  assert.equal(await branch("/gone"), "main", "its late answer is kept");
  let current = "main";
  const healthy = createBranchReader(async () => { await new Promise(setImmediate); return current; }, 5_000);
  assert.deepEqual(await Promise.all([healthy("/w"), healthy("/w")]), ["main", "main"], "two that ask at once both wait for the answer");
  current = "next";
  assert.deepEqual(await Promise.all([healthy("/w"), healthy("/w")]), ["next", "next"]);
  assert.equal(await createBranchReader(async () => { throw new Error("no"); })("/x"), null);

  const git = (...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: temp, encoding: "utf8" }).trim();
  git("init", "-q", "-b", "trunk");
  git("commit", "-q", "--allow-empty", "-m", "one");
  assert.equal(await branchOrCommitFromFiles(temp), "trunk");
  git("checkout", "-q", "--detach");
  assert.equal(await branchOrCommitFromFiles(temp), git("rev-parse", "HEAD").slice(0, 7));
  console.log("PASS branches");
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
}).finally(() => fs.rmSync(temp, { recursive: true, force: true }));

#!/usr/bin/env node
"use strict";

// Unit tests for the Source Control tree's layout:
// src/renderer/src/components/git/tree/tree-layout.ts (which rows show, the
// lane each sits in, and the lines between them). No React, no Electron.

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const esbuild = require("esbuild");

const ROOT = path.resolve(__dirname, "..");
const MODULE = path.join(ROOT, "src", "renderer", "src", "components", "git", "tree", "tree-layout.ts");

async function load() {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "codara-tree-layout-"));
  const outfile = path.join(temp, "tree-layout.cjs");
  await esbuild.build({
    entryPoints: [MODULE],
    outfile,
    bundle: true,
    platform: "node",
    format: "cjs",
    alias: { "@shared": path.join(ROOT, "src", "shared") },
    logLevel: "silent",
  });
  return { mod: require(outfile), cleanup: () => fs.rmSync(temp, { recursive: true, force: true }) };
}

/** "m3 < m2 b1 : main @origin/main #v1 *" is commit m3 with parents m2 and b1, its refs, and HEAD. */
function log(...lines) {
  return lines.map((line) => {
    const [left, right = ""] = line.split(" : ");
    const [hash, parents = ""] = left.split(/ < ?/);
    const refs = [];
    const refKinds = {};
    let isHead = false;
    for (const word of right.split(" ").filter(Boolean)) {
      if (word === "*") isHead = true;
      else if (word.startsWith("@")) {
        refs.push(word.slice(1));
        refKinds[word.slice(1)] = "remote";
      } else if (word.startsWith("#")) {
        refs.push(word.slice(1));
        refKinds[word.slice(1)] = "tag";
      } else refs.push(word);
    }
    return { graph: "", hash: hash.trim(), parentHashes: parents.split(" ").filter(Boolean), subject: hash, refs, refKinds, isHead };
  });
}

const chain = (prefix, from, to, end) =>
  Array.from({ length: from - to + 1 }, (_, i) => `${prefix}${from - i} < ${from - i === to ? (end ?? "") : `${prefix}${from - i - 1}`}`);

function lay(mod, rows, extra = {}) {
  return mod.layoutTree({ rows, checkouts: [], limit: 20, opened: new Set(), changes: false, headBranch: "main", ...extra });
}

const shape = (layout) =>
  layout.rows.map((row) => {
    if (row.kind === "more") return `more ${row.tips.length}`;
    const mark = `${row.here ? "*" : ""}${row.hollow ? "o" : ""}`;
    const name = row.kind === "tip" ? `tip ${row.tip.branch ?? "?"}` : row.kind === "fold" ? `fold ${row.count}` : row.key;
    return `${row.lane} ${name}${mark ? ` ${mark}` : ""}`;
  });

const joins = (layout) =>
  layout.lines.filter((line) => line.shape !== "straight").map((line) => `${line.shape} ${line.from}>${line.to} ${line.fromLane}>${line.toLane}`);

/** Two lines cross when one passes the other's lane while it bends over it. */
function crossings(layout) {
  const at = new Map(layout.rows.map((row, index) => [row.key, index]));
  const end = (line) => (line.to === null ? layout.rows.length : at.get(line.to));
  const found = [];
  for (const bend of layout.lines) {
    if (bend.fromLane === bend.toLane) continue;
    const y = bend.shape === "merge" ? at.get(bend.from) : end(bend);
    const [low, high] = [bend.fromLane, bend.toLane].sort((a, b) => a - b);
    for (const line of layout.lines) {
      const lane = line.shape === "merge" ? line.toLane : line.fromLane;
      if (lane > low && lane < high && at.get(line.from) < y && end(line) > y) found.push(`${bend.line} over ${line.line}`);
    }
  }
  return found;
}

const TESTS = [];
const test = (name, fn) => TESTS.push({ name, fn });

test("main is the left line and marks where you are", (mod) => {
  const layout = lay(mod, log("m3 < m2 : main @origin/main *", "m2 < m1", "m1 <"));
  assert.deepEqual(shape(layout), ["0 m3 *", "0 m2", "0 m1"]);
  assert.equal(layout.lanes, 0);
  assert.equal(layout.more, false);
  assert.equal(layout.lines.length, 2);
});

test("commits only the remote has are hollow and above you", (mod) => {
  const layout = lay(mod, log("m3 < m2 : @origin/main", "m2 < m1", "m1 < : main *"), { upstream: "origin/main" });
  assert.deepEqual(shape(layout), ["0 m3 o", "0 m2 o", "0 m1 *"]);
});

test("many new commits fold, and you stay in sight", (mod) => {
  const rows = log(`n30 < n29 : @origin/main`, ...chain("n", 29, 1, "m1"), "m1 < : main *");
  const folded = lay(mod, rows, { upstream: "origin/main" });
  assert.deepEqual(shape(folded), ["0 n30 o", "0 n29 o", "0 n28 o", "0 fold 27 o", "0 m1 *"]);
  const opened = lay(mod, rows, { upstream: "origin/main", opened: new Set(["fold:n27"]) });
  assert.equal(opened.rows.length, 31);
});

test("an open branch grows from the commit it left", (mod) => {
  const layout = lay(mod, log("b2 < b1 : feat/x", "m2 < m1 : main *", "b1 < m1", "m1 <"));
  assert.deepEqual(shape(layout), ["1 tip feat/x", "1 b1", "0 m2 *", "0 m1"]);
  assert.deepEqual(joins(layout), ["branch b1>m1 1>0"]);
});

test("the branch that left main first sits outermost, so lines never cross", (mod) => {
  const layout = lay(mod, log("a1 < m1 : old", "b1 < m2 : mid", "c1 < m3 : new", "m3 < m2 : main *", "m2 < m1", "m1 <"));
  assert.deepEqual(shape(layout).slice(0, 3), ["3 tip old", "2 tip mid", "1 tip new"]);
  assert.deepEqual(crossings(layout), []);
});

test("what needs the user comes first, whatever its age", (mod) => {
  const rows = log("a1 < m1 : quiet", "b1 < m1 : failing", "m1 < : main *");
  const layout = lay(mod, rows, { needs: new Map([["failing", 1]]) });
  assert.deepEqual(shape(layout).slice(0, 2).map((row) => row.slice(2)), ["tip failing", "tip quiet"]);
});

test("a merged branch is a loop after its merge", (mod) => {
  const layout = lay(mod, log("m3 < m1 r2 : main *", "r2 < r1", "r1 < m1", "m1 <"));
  assert.deepEqual(shape(layout), ["0 m3 *", "1 r2", "1 r1", "0 m1"]);
  assert.deepEqual(joins(layout), ["merge m3>r2 0>1", "branch r1>m1 1>0"]);
});

test("a long merged branch keeps its first commit and folds the rest", (mod) => {
  const layout = lay(mod, log("m2 < m1 r9 : main *", ...chain("r", 9, 1, "m1"), "m1 <"));
  assert.deepEqual(shape(layout), ["0 m2 *", "1 r9", "1 fold 8", "0 m1"]);
  assert.deepEqual(joins(layout), ["merge m2>r9 0>1", "branch fold:r8>m1 1>0"]);
});

test("loops side by side share a lane, overlapping ones do not, and an open branch passes outside", (mod) => {
  const rows = log(
    "x1 < m1 : open", "m5 < m4 r1 : main *", "r1 < m3", "m4 < m3 s1", "s1 < m2", "m3 < m2", "m2 < m1 t1", "t1 < m1", "m1 <",
  );
  const layout = lay(mod, rows);
  const lane = (key) => layout.rows.find((row) => row.key === key).lane;
  assert.equal(lane("r1"), 1);
  assert.equal(lane("s1"), 2);
  assert.equal(lane("t1"), 1);
  assert.equal(lane("branch:open"), 3);
  assert.deepEqual(crossings(layout).filter((pair) => pair.includes("branch:")), []);
});

test("a long branch folds but never hides HEAD", (mod) => {
  const rows = log(
    "b6 < b5 : @origin/feat/x", "b5 < b4", "b4 < b3 : feat/x *", "b3 < b2", "b2 < b1", "b1 < m1", "m1 < : main",
  );
  const layout = lay(mod, rows, { headBranch: "feat/x", upstream: "origin/feat/x" });
  assert.deepEqual(shape(layout), ["1 tip feat/x o", "1 b5 o", "1 b4 *", "1 fold 3", "0 m1"]);
});

test("a branch and its copy on GitHub are one tip, unless they went apart", (mod) => {
  const same = lay(mod, log("b2 < b1 : feat/x", "b1 < m1 : @origin/feat/x", "m1 < : main *"));
  assert.deepEqual(shape(same), ["1 tip feat/x", "1 b1", "0 m1 *"]);
  const apart = lay(mod, log("b2 < b1 : feat/x", "c1 < b1 : @origin/feat/x", "b1 < m1", "m1 < : main *"));
  assert.deepEqual(apart.rows.filter((row) => row.kind === "tip").map((row) => row.tip.remote), ["origin/feat/x", null]);
  assert.deepEqual(crossings(apart), []);
});

test("local main apart from the shared one is a branch of it", (mod) => {
  const layout = lay(mod, log("l1 < m1 : main *", "o1 < m1 : @origin/main", "m1 <"), { upstream: "origin/main" });
  assert.deepEqual(shape(layout), ["1 tip main *", "0 o1 o", "0 m1"]);
});

test("a branch built on another one grows from it", (mod) => {
  const layout = lay(mod, log("b2 < b1 : top", "a2 < b1 : base", "b1 < m1", "m1 < : main *"));
  assert.deepEqual(crossings(layout), []);
  const bends = joins(layout);
  assert.equal(bends.length, 2);
  assert.ok(bends.some((line) => line.endsWith(">m1 2>0") || line.endsWith(">m1 1>0")));
});

test("a branch that ends inside another one is marked on it", (mod) => {
  const layout = lay(mod, log("b2 < b1 : top", "b1 < m1 : base", "m1 < : main *"));
  assert.deepEqual(shape(layout), ["1 tip top", "1 tip base", "0 m1 *"]);
});

test("a worktree with no commits of its own still shows, joined where it stands", (mod) => {
  const rows = log("m2 < m1 : main *", "m1 < : fresh");
  const layout = lay(mod, rows, { checkouts: [{ id: "w1", branch: "fresh", own: false }] });
  assert.deepEqual(shape(layout), ["1 tip fresh", "0 m2 *", "0 m1"]);
  assert.deepEqual(joins(layout), ["branch branch:fresh>m1 1>0"]);
});

test("your own branch carries the mark and the uncommitted work, first of all", (mod) => {
  const rows = log("a1 < m1 : other", "m1 < : main mine *");
  const layout = lay(mod, rows, {
    headBranch: "mine", changes: true, checkouts: [{ id: "me", branch: "mine", own: true }], needs: new Map([["other", 0]]),
  });
  assert.equal(layout.rows[0].kind, "changes");
  assert.equal(layout.rows[1].tip.branch, "mine");
  assert.equal(layout.rows[1].here, true);
  assert.equal(layout.rows[0].lane, layout.rows[1].lane);
  assert.deepEqual(layout.lines.filter((line) => line.dashed).map((line) => line.to), ["branch:mine"]);
});

test("uncommitted work is not joined across commits Pull still brings", (mod) => {
  const layout = lay(mod, log("m2 < m1 : @origin/main", "m1 < : main *"), { upstream: "origin/main", changes: true });
  assert.equal(layout.rows[0].kind, "changes");
  assert.equal(layout.lines.some((line) => line.dashed), false);
});

test("three branches are drawn and the rest wait under one row", (mod) => {
  const rows = log(...["a", "b", "c", "d", "e"].map((name) => `${name}1 < m1 : ${name}`), "m1 < : main *");
  const layout = lay(mod, rows, { needs: new Map([["e", 0]]) });
  assert.equal(layout.rows.filter((row) => row.kind === "tip").length, 3);
  assert.equal(layout.rows.find((row) => row.kind === "more").tips.length, 2);
  assert.equal(layout.rows[0].tip.branch, "e");
  assert.ok(layout.lanes <= 4);
});

test("an old branch nobody works on waits, and a landed one is gone", (mod) => {
  const rows = log(...chain("m", 30, 3, "m2").map((line, i) => (i === 0 ? `${line} : main *` : line)), "z1 < m1 : stale", "y1 < m1 : squashed", "m2 < m1", "m1 <");
  const layout = lay(mod, rows, { landed: new Set(["squashed"]) });
  assert.equal(layout.rows.some((row) => row.kind === "tip"), false);
  assert.deepEqual(layout.rows.find((row) => row.kind === "more").tips.map((tip) => tip.branch), ["stale"]);
});

test("main shows as many commits as asked, and says when there are more", (mod) => {
  const rows = log("m50 < m49 : main *", ...chain("m", 49, 1));
  const first = lay(mod, rows);
  assert.equal(first.rows.length, 20);
  assert.equal(first.more, true);
  assert.equal(first.lines.filter((line) => line.to === null).length, 1);
  assert.equal(lay(mod, rows, { limit: 60 }).more, false);
});

test("a branch whose start is older than the list runs to the bottom", (mod) => {
  const rows = log("b1 < m1 : feat", "m30 < m29 : main *", ...chain("m", 29, 1));
  const layout = lay(mod, rows);
  assert.ok(layout.lines.some((line) => line.line === "branch:feat" && line.to === null));
});

test("a detached HEAD off every branch is its own tip", (mod) => {
  const layout = lay(mod, log("d1 < m1 : *", "m1 < : main"), { headBranch: null, checkouts: [{ id: "me", branch: null, own: true }] });
  assert.deepEqual(shape(layout), ["1 tip ? *", "0 m1"]);
});

test("GitHub's default branch wins over the usual names, and tags are no branches", (mod) => {
  const rows = log("n2 < n1 : @origin/next @origin/HEAD", "n1 < : main #v1 *");
  assert.equal(lay(mod, rows).trunk, "next");
  assert.equal(lay(mod, rows, { defaultBranch: "main" }).trunk, "main");
  assert.equal(lay(mod, log("t1 < m1 : #v2", "m1 < : main *")).rows.length, 1);
});

test("an empty repository has no rows", (mod) => {
  assert.deepEqual(lay(mod, []).rows, []);
});

(async () => {
  const { mod, cleanup } = await load();
  let failed = 0;
  for (const { name, fn } of TESTS) {
    try {
      await fn(mod);
      console.log(`PASS ${name}`);
    } catch (error) {
      failed += 1;
      console.error(`FAIL ${name}\n${error && error.stack}`);
    }
  }
  cleanup();
  if (failed) process.exit(1);
  console.log(`\n${TESTS.length} tests passed.`);
})();

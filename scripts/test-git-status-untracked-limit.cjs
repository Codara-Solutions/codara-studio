#!/usr/bin/env node
"use strict";

// Unit tests for the status read of src/main/git-ops.ts on a repository with
// a huge untracked list. Studio asks git for every untracked file, and a
// repository holding a data folder of a few hundred thousand files used to
// cost more than a second of main-thread sorting per read. The status now
// lists at most MAX_LISTED_UNTRACKED of them and counts the rest by folder;
// an ordinary status keeps exactly the entries and order it had before.

const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { performance } = require("node:perf_hooks");
const esbuild = require("esbuild");

const ROOT = path.resolve(__dirname, "..");

const GIT_EXEC_STUB = `
  import { execFile } from "node:child_process";
  export const NETWORK_TIMEOUT_MS = 90000;
  export function errorText(err) { return String(err?.stderr || err?.message || err); }
  export function isNotARepo(message) { return /not a git repository/i.test(message); }
  export const readGitText = (cwd, args) => runGit(cwd, args).then((r) => r.stdout.trim(), () => "");
  export function runGit(cwd, args) {
    return new Promise((resolve, reject) => {
      execFile("git", ["-C", cwd, ...args], { maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
        if (err) { err.stderr = stderr; reject(err); return; }
        resolve({ stdout, stderr });
      });
    });
  }
`;

async function load() {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "codara-status-limit-"));
  const outfile = path.join(temp, "git-ops.cjs");
  await esbuild.build({
    entryPoints: [path.join(ROOT, "src", "main", "git-ops.ts")],
    outfile,
    bundle: true,
    platform: "node",
    format: "cjs",
    alias: { "@shared": path.join(ROOT, "src", "shared") },
    plugins: [
      {
        name: "git-exec-stub",
        setup(build) {
          build.onResolve({ filter: /^\.\/git-exec$/ }, () => ({ path: "git-exec", namespace: "stub" }));
          build.onLoad({ filter: /.*/, namespace: "stub" }, () => ({ contents: GIT_EXEC_STUB, loader: "js" }));
        },
      },
    ],
    logLevel: "silent",
  });
  const mod = require(outfile);
  fs.rmSync(temp, { recursive: true, force: true });
  return mod;
}

// The parser as it was before the limit, kept to prove the ordinary case
// did not move and to time the old cost.
function legacyParseStatus(stdout) {
  const mapStatusCode = (code) =>
    ({ A: "added", D: "deleted", R: "renamed", C: "renamed", T: "typechange", U: "conflicted" })[code] ?? "modified";
  const addEntry = (staged, unstaged, xy, p, oldPath) => {
    if (xy[0] && xy[0] !== ".") staged.push({ path: p, oldPath, status: mapStatusCode(xy[0]), staged: true, untracked: false });
    if (xy[1] && xy[1] !== ".") unstaged.push({ path: p, oldPath, status: mapStatusCode(xy[1]), staged: false, untracked: false });
  };
  const records = stdout.split("\0");
  const staged = [];
  const unstaged = [];
  let oid, head, upstream;
  let ahead = 0;
  let behind = 0;
  let hasConflicts = false;
  for (let i = 0; i < records.length; i++) {
    const record = records[i];
    if (!record) continue;
    const type = record[0];
    if (type === "#") {
      if (record.startsWith("# branch.oid ")) oid = record.slice(13).trim();
      else if (record.startsWith("# branch.head ")) head = record.slice(14).trim();
      else if (record.startsWith("# branch.upstream ")) upstream = record.slice(18).trim();
      else if (record.startsWith("# branch.ab ")) {
        const m = record.slice(12).match(/\+(-?\d+)\s+-(-?\d+)/);
        if (m) {
          ahead = Math.abs(Number(m[1]));
          behind = Math.abs(Number(m[2]));
        }
      }
      continue;
    }
    if (type === "1") {
      const m = record.match(/^1 (\S\S) \S+ \S+ \S+ \S+ \S+ \S+ (.+)$/);
      if (m) addEntry(staged, unstaged, m[1], m[2], undefined);
      continue;
    }
    if (type === "2") {
      const m = record.match(/^2 (\S\S) \S+ \S+ \S+ \S+ \S+ \S+ \S+ (.+)$/);
      const origPath = records[i + 1];
      i += 1;
      if (m) addEntry(staged, unstaged, m[1], m[2], origPath || undefined);
      continue;
    }
    if (type === "u") {
      const m = record.match(/^u \S\S \S+ \S+ \S+ \S+ \S+ \S+ \S+ \S+ (.+)$/);
      if (m) {
        unstaged.push({ path: m[1], status: "conflicted", staged: false, untracked: false });
        hasConflicts = true;
      }
      continue;
    }
    if (type === "?") {
      const p = record.slice(2);
      if (p) unstaged.push({ path: p, status: "untracked", staged: false, untracked: true });
    }
  }
  let branch;
  let detached = false;
  if (head && head !== "(detached)") branch = head;
  else if (oid && oid !== "(initial)") {
    branch = oid.slice(0, 7);
    detached = true;
  }
  const sort = (list) => list.sort((a, b) => a.path.localeCompare(b.path, undefined, { sensitivity: "base" }));
  sort(staged);
  sort(unstaged);
  return { isRepo: true, branch, detached, upstream: upstream || undefined, ahead, behind, staged, unstaged, hasConflicts };
}

// Porcelain v2 -z records in git's own order: tracked changes, then
// untracked files, each sorted by bytes.
const OID = "1111111111111111111111111111111111111111";
const changed = (xy, p) => `1 ${xy} N... 100644 100644 100644 ${OID} ${OID} ${p}`;
const renamed = (xy, p, from) => [`2 ${xy} N... 100644 100644 100644 ${OID} ${OID} R100 ${p}`, from];
const conflict = (p) => `u UU N... 100644 100644 100644 100644 ${OID} ${OID} ${OID} ${p}`;
const header = ["# branch.oid " + OID, "# branch.head main", "# branch.upstream origin/main", "# branch.ab +2 -1"];
const byBytes = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const porcelain = (tracked, untracked) =>
  [...header, ...tracked.flat(), ...[...untracked].sort(byBytes).map((p) => `? ${p}`)].join("\0") + "\0";

const TRACKED = [
  changed("M.", "Makefile"),
  changed("MM", "README.md"),
  renamed("R.", "docs/Guide.md", "docs/guide-old.md"),
  changed(".M", "src/App.tsx"),
  changed(".D", "src/old.ts"),
  changed("A.", "src/zeta.ts"),
  conflict("src/Merge.ts"),
  renamed("RM", "src/über.ts", "src/uber.ts"),
  changed(".M", "vendor/Lib.c"),
];

const TESTS = [];
const test = (name, fn) => TESTS.push({ name, fn });

test("an ordinary status keeps every entry in the order it had before", ({ parseStatus }) => {
  const untracked = [
    "readme.txt", "Readme.md", "a.txt", "B.txt", "b.txt", "_draft.md", "10.log", "9.log",
    "Été.md", "ete.md", "src/new/Thing.ts", "src/new/thing.css", "src/NEW.md", "notes/ä.txt",
    "notes/z.txt", "Notes.txt", "dir with space/x y.txt", "vendor/sub/", "a-b.txt", "a_b.txt",
    "A.txt", "zz/1", "ZZ/2", "x.TXT", "x.txt",
  ];
  const stdout = porcelain(TRACKED, untracked);
  const result = parseStatus(stdout);
  assert.deepEqual(result, legacyParseStatus(stdout));
  assert.equal(result.untrackedNotListed, undefined);
  assert.equal(result.unstaged.filter((f) => f.untracked).length, untracked.length);
  assert.equal(result.hasConflicts, true);
});

test("a real repository's status reads the same as before", ({ parseStatus }) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "codara-status-repo-"));
  try {
    const env = { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.invalid" };
    const git = (...args) => execFileSync("git", ["-C", dir, ...args], { env, encoding: "utf8" });
    const put = (file, text = `${file}\n`) => {
      fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
      fs.writeFileSync(path.join(dir, file), text);
    };
    execFileSync("git", ["init", "-q", dir], { env });
    for (const f of ["Alpha.md", "beta.md", "src/Old.ts", "src/keep.ts", "Zed.txt"]) put(f);
    git("add", "-A");
    git("commit", "-q", "-m", "init");
    git("mv", "src/Old.ts", "src/New.ts");
    put("beta.md", "changed\n");
    put("Zed.txt", "staged\n");
    git("add", "Zed.txt");
    put("Zed.txt", "staged then edited\n");
    for (const f of ["alpha.txt", "Beta.txt", "src/lib/A.ts", "src/lib/a.css", "docs/Read Me.md", "_x", "Ä.md", "a.md"]) put(f);
    const stdout = git("status", "--porcelain=v2", "--branch", "--untracked-files=all", "-z");
    const result = parseStatus(stdout);
    assert.deepEqual(result, legacyParseStatus(stdout));
    assert.equal(result.unstaged.filter((f) => f.untracked).length, 8);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// The measured case, scaled up: one data folder holds nearly every file.
function hugeStatus() {
  const untracked = [];
  for (let shard = 0; shard < 196; shard++) {
    const s = String(shard).padStart(3, "0");
    for (let i = 0; i < 1000; i++) untracked.push(`data/shard-${s}/sample-${String(i).padStart(5, "0")}.bin`);
  }
  for (let i = 0; i < 3400; i++) untracked.push(`logs/run-${i % 4}/line-${i}.log`);
  for (let i = 0; i < 600; i++) untracked.push(`src/feature-${i % 30}/File${i}.ts`);
  return { stdout: porcelain(TRACKED, untracked), untracked };
}

// The new read takes about 30 ms on a developer machine, the old one about
// 450 ms in Node and over a second in Studio's main process. CI gives each
// suite only part of a core, so the new read gets five times its time.
const BUDGET_MS = 150;

test("200,000 untracked files: bounded list, counted folders, within the time budget", ({ parseStatus, MAX_LISTED_UNTRACKED }) => {
  const { stdout } = hugeStatus();
  let best = Infinity;
  let result;
  for (let run = 0; run < 3; run++) {
    const started = performance.now();
    result = parseStatus(stdout);
    best = Math.min(best, performance.now() - started);
  }
  const legacyStarted = performance.now();
  const legacy = legacyParseStatus(stdout);
  const legacyMs = performance.now() - legacyStarted;
  console.log(`    200,000 untracked: ${best.toFixed(1)} ms now, ${legacyMs.toFixed(0)} ms before`);

  assert.ok(best < BUDGET_MS, `parse took ${best.toFixed(1)} ms, budget ${BUDGET_MS} ms`);
  assert.ok(legacyMs > BUDGET_MS, `the old parse took only ${legacyMs.toFixed(0)} ms: the budget no longer tells them apart`);
  assert.equal(legacy.unstaged.filter((f) => f.untracked).length, 200_000);

  const listedUntracked = result.unstaged.filter((f) => f.untracked);
  assert.ok(listedUntracked.length <= MAX_LISTED_UNTRACKED);
  assert.equal(listedUntracked.length, 600, "every file outside the two bulk folders is listed");
  assert.ok(listedUntracked.every((f) => f.path.startsWith("src/")));
  assert.deepEqual(result.untrackedNotListed, {
    count: 199_400,
    folders: [
      { path: "data/", count: 196_000 },
      { path: "logs/", count: 3_400 },
    ],
  });
  assert.equal(listedUntracked.length + result.untrackedNotListed.count, 200_000);
  assert.deepEqual(result.staged, legacy.staged, "staged changes are all there, same order");
  assert.deepEqual(
    result.unstaged.filter((f) => !f.untracked),
    legacy.unstaged.filter((f) => !f.untracked),
    "tracked changes are all there, same order",
  );
  const paths = result.unstaged.map((f) => f.path);
  const collator = new Intl.Collator(undefined, { sensitivity: "base" });
  assert.deepEqual(paths, [...paths].sort((a, b) => collator.compare(a, b)));
});

test("the bulk folder is named as deep as it goes", ({ limitUntracked }) => {
  const paths = [];
  for (let i = 0; i < 5000; i++) paths.push(`project/data/part-${i % 7}/f${i}`);
  for (let i = 0; i < 40; i++) paths.push(`project/src/f${i}.ts`);
  paths.push("README.new");
  const { listed, notListed } = limitUntracked(paths, 100);
  assert.equal(listed.length, 41);
  assert.deepEqual(notListed, { count: 5000, folders: [{ path: "project/data/", count: 5000 }] });
});

test("files that no folder explains are listed up to the limit and counted where they are", ({ limitUntracked }) => {
  const flat = Array.from({ length: 2500 }, (_, i) => `f${String(i).padStart(4, "0")}`);
  const { listed, notListed } = limitUntracked([...flat, "small/a", "small/b"], 1000);
  assert.equal(listed.length, 1000);
  assert.deepEqual(listed, flat.slice(0, 1000), "git's order decides which are listed");
  assert.deepEqual(notListed, {
    count: 1502,
    folders: [
      { path: "", count: 1500 },
      { path: "small/", count: 2 },
    ],
  });
});

test("a folder small enough to list is listed, not counted", ({ limitUntracked }) => {
  const paths = ["lib/a.ts", "lib/b.ts", ...Array.from({ length: 1500 }, (_, i) => `x${i}`), "nested-repo/"];
  const { listed, notListed } = limitUntracked(paths, 1000);
  assert.deepEqual(listed, paths.slice(0, 1000));
  assert.deepEqual(notListed, { count: 503, folders: [{ path: "", count: 503 }] });
});

test("at or under the limit the list is returned as is", ({ limitUntracked }) => {
  const paths = Array.from({ length: 1000 }, (_, i) => `a/${i}`);
  const result = limitUntracked(paths, 1000);
  assert.equal(result.listed, paths);
  assert.equal(result.notListed, undefined);
});

test("diff stats count only listed untracked files, keyed from the repository root", async ({ getGitDiffStats }) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "codara-status-stats-"));
  try {
    const env = { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.invalid" };
    execFileSync("git", ["init", "-q", dir], { env });
    execFileSync("git", ["-C", dir, "commit", "-q", "--allow-empty", "-m", "init"], { env });
    fs.mkdirSync(path.join(dir, "pkg"));
    fs.writeFileSync(path.join(dir, "pkg", "two.txt"), "a\nb\n");
    fs.writeFileSync(path.join(dir, "top.txt"), "one\n");
    const stats = await getGitDiffStats(path.join(dir, "pkg"));
    assert.deepEqual(stats.unstaged["pkg/two.txt"], { additions: 2, deletions: 0, binary: false });
    assert.deepEqual(stats.unstaged["top.txt"], { additions: 1, deletions: 0, binary: false });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

(async () => {
  const mod = await load();
  const limitMod = await (async () => {
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), "codara-untracked-limit-"));
    const outfile = path.join(temp, "limit.cjs");
    await esbuild.build({
      entryPoints: [path.join(ROOT, "src", "main", "git-untracked-limit.ts")],
      outfile,
      bundle: true,
      platform: "node",
      format: "cjs",
      alias: { "@shared": path.join(ROOT, "src", "shared") },
      logLevel: "silent",
    });
    const loaded = require(outfile);
    fs.rmSync(temp, { recursive: true, force: true });
    return loaded;
  })();
  const api = { ...mod, ...limitMod };
  let failed = 0;
  for (const { name, fn } of TESTS) {
    try {
      await fn(api);
      console.log(`  ok  ${name}`);
    } catch (err) {
      failed++;
      console.error(`  FAIL ${name}\n${err.stack}`);
    }
  }
  if (failed) {
    console.error(`${failed} of ${TESTS.length} failed`);
    process.exit(1);
  }
  console.log(`all ${TESTS.length} passed`);
})();

#!/usr/bin/env node
"use strict";

// A file path Studio hands to git is a name, never a pattern. `--` ends
// options but git still reads pathspec magic after it, so a file named
// "[ab].ts", "*.ts", "?.ts" or ":a.ts" would also reach a.ts (and b.ts).
// These suites run the real modules against real git in throwaway
// repositories: keeping one side of a conflict, the diff of one file (staged,
// unstaged, untracked folder, inside a commit) and a split-commit group's
// diff each touch only the file they were given. A conflict's path and a
// commit's file come from git, from the repository root, so a workspace
// opened in a folder below the root must reach the same file; the diff tab
// keeps reading its path from the workspace folder.

const assert = require("node:assert/strict");
const { execFileSync, spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const esbuild = require("esbuild");

const ROOT = path.resolve(__dirname, "..");
const SCRATCH = fs.mkdtempSync(path.join(os.tmpdir(), "codara-literal-paths-"));
const EMPTY_CONFIG = path.join(SCRATCH, "gitconfig");
fs.writeFileSync(EMPTY_CONFIG, "");
Object.assign(process.env, {
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: EMPTY_CONFIG,
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@example.invalid",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@example.invalid",
});

// Windows refuses "*", "?" and ":" in file names.
const POSIX_NAMES = process.platform !== "win32";

async function load() {
  const out = await esbuild.build({
    stdin: {
      contents: `
        export { resolveConflict } from "./src/main/git-apply";
        export { computeGitStatus, getGitDiff, readUntrackedAsDiff } from "./src/main/git-ops";
        export { getCommitDetail, getCommitFileDiff } from "./src/main/git-inspect";
        export { groupDiff } from "./src/main/git-split-commits";
      `,
      resolveDir: ROOT,
      loader: "ts",
    },
    bundle: true,
    platform: "node",
    format: "cjs",
    write: false,
    external: ["electron", "cpu-features", "ssh2"],
    alias: { "@shared": path.join(ROOT, "src", "shared") },
    plugins: [
      {
        name: "stubs",
        setup(build) {
          build.onResolve({ filter: /orchestration\/pi-commit-one-shot$|^\.\/storage$|^\.\/inline-ai$/ }, (args) => ({
            path: args.path,
            namespace: "stub",
          }));
          build.onLoad({ filter: /.*/, namespace: "stub" }, () => ({
            contents: `
              export const runSessionlessPiCommitMessage = async () => { throw new Error("no model in tests"); };
              export const loadSettings = async () => ({});
              export const runInlineAiChatCompletion = async () => ({ error: "no model in tests" });
            `,
            loader: "ts",
          }));
        },
      },
    ],
    logLevel: "silent",
  });
  const mod = { exports: {} };
  new Function("module", "exports", "require", out.outputFiles[0].text)(mod, mod.exports, require);
  return mod.exports;
}

function git(root, ...args) {
  return execFileSync("git", ["-C", root, ...args], { encoding: "utf8" });
}

function put(root, file, text) {
  fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
  fs.writeFileSync(path.join(root, file), text);
}

function read(root, file) {
  return fs.readFileSync(path.join(root, file), "utf8");
}

function repo() {
  const root = fs.mkdtempSync(path.join(SCRATCH, "repo-"));
  git(root, "init", "-q", "-b", "main");
  git(root, "config", "commit.gpgsign", "false");
  return root;
}

// Every name holds one line on a base commit, another on "main" and a third
// on "other"; merging "other" leaves all of them conflicted.
function conflicted(names) {
  const root = repo();
  for (const name of names) put(root, name, "base\n");
  git(root, "add", "-A");
  git(root, "commit", "-q", "-m", "base");
  git(root, "checkout", "-q", "-b", "other");
  for (const name of names) put(root, name, `theirs ${name}\n`);
  git(root, "commit", "-q", "-am", "theirs");
  git(root, "checkout", "-q", "main");
  for (const name of names) put(root, name, `ours ${name}\n`);
  git(root, "commit", "-q", "-am", "ours");
  const merge = spawnSync("git", ["-C", root, "merge", "-q", "other"], { encoding: "utf8" });
  assert.notEqual(merge.status, 0, "the merge should stop on conflicts");
  assert.deepEqual(unmerged(root), [...names].sort());
  return root;
}

function unmerged(root) {
  const names = git(root, "ls-files", "-u", "-z")
    .split("\0")
    .filter(Boolean)
    .map((entry) => entry.slice(entry.indexOf("\t") + 1));
  return [...new Set(names)].sort();
}

function staged(root, file) {
  return git(root, "show", `:0:${file}`);
}

const TESTS = [];
const test = (name, fn, enabled = true) => TESTS.push({ name, fn, enabled });

function keepsOnlyTheNamedFile(odd, others, side) {
  return async ({ resolveConflict }) => {
    const root = conflicted([odd, ...others]);
    const result = await resolveConflict(root, odd, side);
    assert.deepEqual(result, { ok: true });
    assert.equal(read(root, odd), `${side} ${odd}\n`);
    assert.equal(staged(root, odd), `${side} ${odd}\n`);
    assert.deepEqual(unmerged(root), [...others].sort(), "the other conflicted files stay unresolved");
    for (const other of others) assert.match(read(root, other), /^<<<<<<< /m, `${other} keeps its conflict markers`);
  };
}

test("keeping a side of [ab].ts leaves a.ts and b.ts conflicted", keepsOnlyTheNamedFile("[ab].ts", ["a.ts", "b.ts"], "theirs"));
test("keeping a side of [ab].ts works for ours too", keepsOnlyTheNamedFile("[ab].ts", ["a.ts", "b.ts"], "ours"));
test("keeping a side of *.ts leaves a.ts conflicted", keepsOnlyTheNamedFile("*.ts", ["a.ts", "b.ts"], "theirs"), POSIX_NAMES);
test("keeping a side of ?.ts leaves a.ts conflicted", keepsOnlyTheNamedFile("?.ts", ["a.ts"], "ours"), POSIX_NAMES);
test("keeping a side of :a.ts leaves a.ts conflicted", keepsOnlyTheNamedFile(":a.ts", ["a.ts"], "theirs"), POSIX_NAMES);

test("a workspace below the root keeps a side of the file the row shows", async ({ resolveConflict }) => {
  const root = conflicted(["sub/[ab].ts", "sub/a.ts", "[ab].ts"]);
  const result = await resolveConflict(path.join(root, "sub"), "sub/[ab].ts", "theirs");
  assert.deepEqual(result, { ok: true });
  assert.equal(read(root, "sub/[ab].ts"), "theirs sub/[ab].ts\n");
  assert.deepEqual(unmerged(root), ["[ab].ts", "sub/a.ts"]);
});

test("a file with no conflict is still refused", async ({ resolveConflict }) => {
  const root = conflicted(["a.ts"]);
  put(root, "[ab].ts", "plain\n");
  const result = await resolveConflict(root, "[ab].ts", "ours");
  assert.deepEqual(result, { ok: false, error: "This file is not in a conflicted state." });
  assert.deepEqual(unmerged(root), ["a.ts"]);
});

// "[ab].ts" and its neighbours a.ts and b.ts are committed, then all three
// change; each diff below must show only "[ab].ts".
function changed() {
  const root = repo();
  for (const name of ["[ab].ts", "a.ts", "b.ts", "sub/[ab].ts", "sub/a.ts"]) put(root, name, `old ${name}\n`);
  git(root, "add", "-A");
  git(root, "commit", "-q", "-m", "base");
  for (const name of ["[ab].ts", "a.ts", "b.ts", "sub/[ab].ts", "sub/a.ts"]) put(root, name, `new ${name}\n`);
  return root;
}

function texts(diff) {
  assert.equal(diff.error, undefined, diff.error);
  return diff.lines.map((line) => line.text);
}

test("the unstaged diff of [ab].ts shows only that file", async ({ getGitDiff }) => {
  const root = changed();
  const lines = texts(await getGitDiff(root, "[ab].ts", { staged: false, untracked: false }));
  assert.ok(lines.includes("+new [ab].ts"), lines.join("\n"));
  assert.deepEqual(lines.filter((line) => /^\+new (?!\[ab\]\.ts$)/.test(line)), []);
});

test("the staged diff of [ab].ts shows only that file", async ({ getGitDiff }) => {
  const root = changed();
  git(root, "add", "-A");
  const lines = texts(await getGitDiff(root, "[ab].ts", { staged: true, untracked: false }));
  assert.ok(lines.includes("+new [ab].ts"), lines.join("\n"));
  assert.deepEqual(lines.filter((line) => /^\+new (?!\[ab\]\.ts$)/.test(line)), []);
});

// Explorer and chat links open a diff with a path from the workspace folder.
test("the diff of [ab].ts from a workspace below the root is that folder's file", async ({ getGitDiff }) => {
  const root = changed();
  const lines = texts(await getGitDiff(path.join(root, "sub"), "[ab].ts", { staged: false, untracked: false }));
  assert.ok(lines.includes("+new sub/[ab].ts"), lines.join("\n"));
  assert.deepEqual(lines.filter((line) => /^\+new (?!sub\/\[ab\]\.ts$)/.test(line)), []);
});

test("an untracked folder named [ab] lists only its own files", async ({ readUntrackedAsDiff }) => {
  const root = repo();
  git(root, "commit", "-q", "--allow-empty", "-m", "base");
  put(root, "[ab]/1.txt", "one\n");
  put(root, "a/2.txt", "two\n");
  put(root, "b/3.txt", "three\n");
  const lines = texts(await readUntrackedAsDiff(root, "[ab]/"));
  assert.deepEqual(lines.filter((line) => line.startsWith("+")), ["+[ab]/1.txt"]);
});

test("an untracked folder named :a lists only its own files", async ({ readUntrackedAsDiff }) => {
  const root = repo();
  git(root, "commit", "-q", "--allow-empty", "-m", "base");
  put(root, ":a/1.txt", "one\n");
  put(root, "a/2.txt", "two\n");
  const lines = texts(await readUntrackedAsDiff(root, ":a/"));
  assert.deepEqual(lines.filter((line) => line.startsWith("+")), ["+:a/1.txt"]);
}, POSIX_NAMES);


test("the diff of [ab].ts inside a commit shows only that file", async ({ getCommitFileDiff }) => {
  const root = changed();
  git(root, "commit", "-q", "-am", "change");
  const lines = texts(await getCommitFileDiff(root, "HEAD", "[ab].ts"));
  assert.ok(lines.includes("+new [ab].ts"), lines.join("\n"));
  assert.deepEqual(lines.filter((line) => /^\+new (?!\[ab\]\.ts$)/.test(line)), []);
});

test("the diff of a commit's file from a workspace below the root is that file's", async ({ getCommitFileDiff }) => {
  const root = changed();
  git(root, "commit", "-q", "-am", "change");
  const lines = texts(await getCommitFileDiff(path.join(root, "sub"), "HEAD", "sub/[ab].ts"));
  assert.ok(lines.includes("+new sub/[ab].ts"), lines.join("\n"));
  assert.deepEqual(lines.filter((line) => /^\+new (?!sub\/\[ab\]\.ts$)/.test(line)), []);
});

test("a commit's file list stays from the root when diff.relative is set", async ({ getCommitDetail, getCommitFileDiff }) => {
  const root = changed();
  git(root, "commit", "-q", "-am", "change");
  git(root, "config", "diff.relative", "true");
  const sub = path.join(root, "sub");
  const result = await getCommitDetail(sub, "HEAD");
  assert.ok(result.ok, result.error);
  const paths = result.detail.files.map((file) => file.path);
  assert.ok(paths.includes("sub/[ab].ts"), paths.join("\n"));
  assert.ok(paths.includes("[ab].ts"), paths.join("\n"));
  const lines = texts(await getCommitFileDiff(sub, "HEAD", "sub/[ab].ts"));
  assert.ok(lines.includes("+new sub/[ab].ts"), lines.join("\n"));
  const above = texts(await getCommitFileDiff(sub, "HEAD", "[ab].ts"));
  assert.ok(above.includes("+new [ab].ts"), above.join("\n"));
});

test("a split-commit group holding [ab].ts diffs only that file", async ({ computeGitStatus, groupDiff }) => {
  const root = changed();
  const status = await computeGitStatus(root);
  const diff = await groupDiff(root, status, ["[ab].ts"]);
  assert.match(diff, /^\+new \[ab\]\.ts$/m);
  assert.doesNotMatch(diff, /^\+new (?!\[ab\]\.ts$)/m);
});

(async () => {
  let failed = 0;
  let skipped = 0;
  try {
    const mod = await load();
    for (const { name, fn, enabled } of TESTS) {
      if (!enabled) {
        skipped += 1;
        console.log(`skip - ${name}`);
        continue;
      }
      try {
        await fn(mod);
        console.log(`ok - ${name}`);
      } catch (err) {
        failed += 1;
        console.error(`not ok - ${name}\n${err.stack ?? err}`);
      }
    }
  } finally {
    fs.rmSync(SCRATCH, { recursive: true, force: true });
  }
  if (failed > 0) {
    console.error(`${failed} of ${TESTS.length} tests failed`);
    process.exit(1);
  }
  console.log(`${TESTS.length - skipped} tests passed${skipped ? `, ${skipped} skipped` : ""}`);
})();

#!/usr/bin/env node
"use strict";

// The per-cwd cache behind the Source Control panel's status, log and diff
// stats reads (makeCachedReader in src/main/git-ops.ts):
// 1. A read that started before a commit and settles after a newer read never
//    puts the pre-commit state back in the cache.
// 2. At most MAX_CACHED_READER_ENTRIES (64) entries, least recently read first out.
// 3. Expired entries leave the cache on the next write, not only when it is full.
// 4. Concurrent callers share one computation.

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const esbuild = require("esbuild");

const ROOT = path.resolve(__dirname, "..");

const GIT_EXEC_STUB = `
  export const NETWORK_TIMEOUT_MS = 90000;
  export function errorText(err) { return String(err?.message || err); }
  export function isNotARepo() { return false; }
  export const readGitText = (cwd, args) => runGit(cwd, args).then((r) => r.stdout.trim(), () => "");
  export function runGit() { throw new Error("no git in this suite"); }
`;

async function load() {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "codara-git-reader-cache-"));
  const outfile = path.join(temp, "git-ops.cjs");
  try {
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
    return require(outfile);
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
}

// A compute whose calls settle only when the test says so, in any order.
function manualCompute() {
  const calls = [];
  const compute = (cwd) =>
    new Promise((resolve) => {
      calls.push({ cwd, resolve });
    });
  return { calls, compute };
}

async function staleReadSettlingLast({ makeCachedReader }) {
  const { calls, compute } = manualCompute();
  const reader = makeCachedReader(5_000, compute);

  const before = reader.read("/repo");
  assert.equal(calls.length, 1);
  // A commit lands: the panel invalidates, then reads again.
  reader.invalidate("/repo");
  const after = reader.read("/repo");
  assert.equal(calls.length, 2, "the read after invalidate starts its own computation");

  calls[1].resolve("after-commit");
  assert.equal(await after, "after-commit");
  calls[0].resolve("before-commit");
  assert.equal(await before, "before-commit", "the old caller still gets its own answer");

  assert.equal(await reader.read("/repo"), "after-commit", "the old read must not overwrite the newer state");
  assert.equal(calls.length, 2, "served from the cache");

  // Invalidate with no newer read: the old flight must not refill the cache.
  const lone = reader.read("/other");
  reader.invalidate("/other");
  calls[2].resolve("stale");
  await lone;
  const fresh = reader.read("/other");
  assert.equal(calls.length, 4, "nothing was cached for /other");
  calls[3].resolve("fresh");
  assert.equal(await fresh, "fresh");
}

async function boundedLru({ makeCachedReader, MAX_CACHED_READER_ENTRIES }) {
  assert.equal(MAX_CACHED_READER_ENTRIES, 64);
  let calls = 0;
  const reader = makeCachedReader(5_000, async (cwd) => {
    calls += 1;
    return `${cwd}#${calls}`;
  });

  const first = await reader.read("/repo/0");
  for (let i = 1; i < 64; i += 1) await reader.read(`/repo/${i}`);
  assert.equal(reader.size(), 64);

  assert.equal(await reader.read("/repo/0"), first, "a hit does not recompute");
  await reader.read("/repo/64");
  assert.equal(reader.size(), 64, "bounded at 64 entries");
  const callsBefore = calls;
  assert.equal(await reader.read("/repo/0"), first, "a recently read entry stays");
  assert.equal(calls, callsBefore);
  await reader.read("/repo/1");
  assert.equal(calls, callsBefore + 1, "the least recently read entry was evicted");

  for (let i = 65; i < 400; i += 1) await reader.read(`/repo/${i}`);
  assert.equal(reader.size(), 64);
}

async function expiredEntriesLeaveOnWrite({ makeCachedReader }, clock) {
  let calls = 0;
  const reader = makeCachedReader(5_000, async (cwd) => {
    calls += 1;
    return `${cwd}#${calls}`;
  });
  for (let i = 0; i < 5; i += 1) await reader.read(`/repo/${i}`);
  assert.equal(reader.size(), 5);

  clock.now += 5_001;
  await reader.read("/repo/new");
  assert.equal(reader.size(), 1, "expired entries are dropped on a write well below the limit");

  const before = calls;
  await reader.read("/repo/0");
  assert.equal(calls, before + 1, "an expired entry is computed again");
}

async function coalescing({ makeCachedReader }) {
  const { calls, compute } = manualCompute();
  const reader = makeCachedReader(5_000, compute);
  const a = reader.read("/repo/live");
  const b = reader.read("/repo/live");
  assert.equal(calls.length, 1, "concurrent reads share one computation");
  calls[0].resolve("v1");
  assert.deepEqual(await Promise.all([a, b]), ["v1", "v1"]);
  assert.equal(reader.size(), 1);
}

async function main() {
  const mod = await load();
  const realNow = Date.now;
  const clock = { now: 10_000 };
  Date.now = () => clock.now;
  try {
    await staleReadSettlingLast(mod);
    await boundedLru(mod);
    await expiredEntriesLeaveOnWrite(mod, clock);
    await coalescing(mod);
  } finally {
    Date.now = realNow;
  }
  console.log("test-git-reader-cache: ok");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

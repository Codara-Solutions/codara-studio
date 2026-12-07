#!/usr/bin/env node
"use strict";

// Verifies the bounded LRU + TTL cache in src/main/git-ops.ts (makeCachedReader):
// 1. Entry count never exceeds MAX_CACHED_READER_ENTRIES (64) across hundreds of cwds.
// 2. Reading an entry refreshes its LRU recency so hot repos survive eviction.
// 3. Expired TTL entries are evicted and recomputed on demand.
// 4. Concurrent callers coalesce onto one compute call, and invalidate() drops
//    stale in-flight results instead of caching pre-mutation data.

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const esbuild = require("esbuild");

const ROOT = path.resolve(__dirname, "..");

async function main() {
  const cacheRoot = path.join(ROOT, "node_modules", ".cache");
  fs.mkdirSync(cacheRoot, { recursive: true });
  const tmp = fs.mkdtempSync(path.join(cacheRoot, "codara-test-git-cache-"));
  try {
    const outfile = path.join(tmp, "git-ops.cjs");
    await esbuild.build({
      entryPoints: [path.join(ROOT, "src/main/git-ops.ts")],
      outfile,
      bundle: true,
      platform: "node",
      format: "cjs",
      packages: "external",
      alias: { "@shared": path.join(ROOT, "src/shared") },
      plugins: [{
        name: "electron-stub",
        setup(build) {
          build.onResolve({ filter: /^electron$/ }, () => ({ path: "electron", namespace: "stub" }));
          build.onLoad({ filter: /.*/, namespace: "stub" }, () => ({
            contents: `module.exports = { app: { getPath: () => ${JSON.stringify(tmp)} } };`,
            loader: "js",
          }));
        },
      }],
      logLevel: "silent",
    });
    const { makeCachedReader, MAX_CACHED_READER_ENTRIES } = require(outfile);
    assert.equal(MAX_CACHED_READER_ENTRIES, 64);

    const realNow = Date.now;
    let fakeNow = 10_000;
    Date.now = () => fakeNow;

    try {
      // 1. Bounded size + LRU recency preservation.
      let calls = 0;
      const reader = makeCachedReader(5_000, async (cwd) => {
        calls += 1;
        return `${cwd}#${calls}`;
      });

      const firstVal = await reader.read("/repo/0");
      for (let i = 1; i < 64; i += 1) await reader.read(`/repo/${i}`);
      assert.equal(reader.size(), 64);

      // Touch /repo/0 to refresh its LRU position before inserting 200 more repos.
      assert.equal(await reader.read("/repo/0"), firstVal);
      await reader.read("/repo/64");
      assert.equal(reader.size(), 64, "cache must remain bounded at 64 entries");
      // /repo/0 survived because it was recently read; /repo/1 was evicted.
      const callsBefore = calls;
      assert.equal(await reader.read("/repo/0"), firstVal);
      assert.equal(calls, callsBefore, "recently used entry must stay cached");
      await reader.read("/repo/1");
      assert.equal(calls, callsBefore + 1, "least-recently-used entry must be evicted");

      for (let i = 65; i < 400; i += 1) await reader.read(`/repo/${i}`);
      assert.ok(reader.size() <= 64, `expected size <= 64 after 400 repos, got ${reader.size()}`);

      // 2. TTL expiry recomputes and clears expired entries.
      fakeNow += 5_001;
      const beforeExpireCalls = calls;
      await reader.read("/repo/399");
      assert.equal(calls, beforeExpireCalls + 1, "expired entry must recompute");

      // 3. Concurrent coalescing + invalidate during in-flight compute.
      let resolvers = [];
      let slowCalls = 0;
      const slowReader = makeCachedReader(5_000, () => {
        slowCalls += 1;
        const n = slowCalls;
        return new Promise((resolve) => resolvers.push(() => resolve(`v${n}`)));
      });
      const p1 = slowReader.read("/repo/live");
      const p2 = slowReader.read("/repo/live");
      assert.equal(slowCalls, 1, "concurrent reads must coalesce");
      // Invalidate while p1/p2 are still running, then resolve the stale flight.
      slowReader.invalidate("/repo/live");
      resolvers.shift()();
      assert.deepEqual(await Promise.all([p1, p2]), ["v1", "v1"]);
      assert.equal(slowReader.size(), 0, "invalidated in-flight read must not populate cache");
      const p3 = slowReader.read("/repo/live");
      assert.equal(slowCalls, 2);
      resolvers.shift()();
      assert.equal(await p3, "v2");
      assert.equal(slowReader.size(), 1);
    } finally {
      Date.now = realNow;
    }

    console.log("test-git-reader-cache: ok");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

main().catch((err) => { console.error(err); process.exit(1); });

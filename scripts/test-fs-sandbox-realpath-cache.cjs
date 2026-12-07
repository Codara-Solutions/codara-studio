#!/usr/bin/env node
"use strict";

// Verifies the bounded TTL realpath cache in src/main/fs-sandbox.ts:
// 1. Repeated setAllowedRoots / setSeededRoots calls within the 5 s TTL skip
//    redundant realpathSync syscalls.
// 2. Added roots, removed-then-readded roots, and expired TTL entries resolve
//    freshly so symlink updates are never stale beyond the TTL.
// 3. Throughput on repeated state syncs is markedly faster than uncached realpathSync.

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { performance } = require("node:perf_hooks");
const esbuild = require("esbuild");

const ROOT = path.resolve(__dirname, "..");

async function main() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "codara-test-fs-sandbox-cache-"));
  try {
    const outfile = path.join(tmp, "fs-sandbox.cjs");
    let realpathCalls = 0;
    let nativeRealpathCalls = 0;

    // Bundle with a thin node:fs spy so every realpathSync call is counted.
    const spyPlugin = {
      name: "fs-spy",
      setup(build) {
        build.onResolve({ filter: /^electron$/ }, () => ({ path: "electron-stub", namespace: "stub" }));
        build.onLoad({ filter: /.*/, namespace: "stub" }, () => ({
          contents: `module.exports = { app: { getPath: () => ${JSON.stringify(tmp)} } };`,
          loader: "js",
        }));
        build.onResolve({ filter: /^node:fs$/ }, () => ({ path: "fs-spy", namespace: "spy" }));
        build.onLoad({ filter: /.*/, namespace: "spy" }, () => ({
          contents: `
            const realFs = require("node:fs");
            const wrapped = (...args) => {
              globalThis.__fsSandboxSpy.realpath += 1;
              return realFs.realpathSync(...args);
            };
            wrapped.native = (...args) => {
              globalThis.__fsSandboxSpy.native += 1;
              return realFs.realpathSync.native(...args);
            };
            module.exports = { ...realFs, realpathSync: wrapped };
          `,
          loader: "js",
        }));
      },
    };
    await esbuild.build({
      entryPoints: [path.join(ROOT, "src/main/fs-sandbox.ts")],
      outfile,
      bundle: true,
      platform: "node",
      format: "cjs",
      packages: "external",
      alias: { "@shared": path.join(ROOT, "src/shared") },
      plugins: [spyPlugin],
      logLevel: "silent",
    });

    const counter = { realpath: 0, native: 0 };
    globalThis.__fsSandboxSpy = counter;
    const realDateNow = Date.now;
    let fakeNow = realDateNow();
    Date.now = () => fakeNow;

    const dirs = Array.from({ length: 10 }, (_, i) => {
      const d = path.join(tmp, `ws-${i}`);
      fs.mkdirSync(d, { recursive: true });
      return d;
    });
    const extra = path.join(tmp, "ws-extra");
    fs.mkdirSync(extra, { recursive: true });

    const sandbox = require(outfile);

    // 1. Initial sync resolves all 10 roots once.
    sandbox.setAllowedRoots(dirs);
    assert.equal(counter.realpath, 10);
    assert.equal(sandbox.isAllowedReadPath(path.join(dirs[0], "a.txt")), true);

    // 2. Repeated identical syncs within TTL perform zero realpathSync calls.
    const afterReadCheck = counter.realpath;
    for (let i = 0; i < 500; i += 1) sandbox.setAllowedRoots(dirs);
    assert.equal(counter.realpath, afterReadCheck, "repeated identical setAllowedRoots must hit cache");

    // 3. Adding a new root resolves only the new root; existing cached roots stay cached.
    sandbox.setAllowedRoots([...dirs, extra]);
    assert.equal(counter.realpath, afterReadCheck + 1, "adding one root should call realpathSync once");
    assert.equal(sandbox.isAllowedReadPath(path.join(extra, "b.txt")), true);

    // 4. Removing and re-adding evicts and resolves freshly.
    const beforeRemove = counter.realpath;
    sandbox.setAllowedRoots(dirs);
    assert.equal(counter.realpath, beforeRemove);
    sandbox.setAllowedRoots([...dirs, extra]);
    assert.equal(counter.realpath, beforeRemove + 1, "re-added root must resolve freshly");

    // 5. After TTL expires (5,001 ms), next sync refreshes all roots.
    const beforeExpire = counter.realpath;
    fakeNow += 5_001;
    sandbox.setAllowedRoots(dirs);
    assert.equal(counter.realpath, beforeExpire + 10, "expired TTL must re-resolve all roots");

    // 6. Throughput guard: 1,000 repeated syncs vs uncached realpathSync baseline.
    Date.now = realDateNow;
    const tUncached0 = performance.now();
    for (let i = 0; i < 1_000; i += 1) {
      for (const d of dirs) fs.realpathSync(d);
    }
    const uncachedMs = performance.now() - tUncached0;

    sandbox.setAllowedRoots(dirs);
    const tCached0 = performance.now();
    for (let i = 0; i < 1_000; i += 1) sandbox.setAllowedRoots(dirs);
    const cachedMs = performance.now() - tCached0;

    assert.ok(cachedMs * 5 < uncachedMs, `expected >= 5x speedup (cached=${cachedMs.toFixed(2)}ms vs uncached=${uncachedMs.toFixed(2)}ms)`);
    console.log(
      `test-fs-sandbox-realpath-cache: ok (1,000x10-root sync: ${uncachedMs.toFixed(2)}ms -> ${cachedMs.toFixed(2)}ms, ${(uncachedMs / Math.max(0.01, cachedMs)).toFixed(1)}x faster)`,
    );
  } finally {
    delete globalThis.__fsSandboxSpy;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

main().catch((err) => { console.error(err); process.exit(1); });

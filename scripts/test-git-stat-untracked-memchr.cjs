"use strict";

// Parity and throughput regression test for untracked file line counting in
// src/main/git-ops.ts:
// 1. 5,000-input fuzz parity between countUntrackedBufferStat and the legacy
//    byte-by-byte loop (empty, trailing LF, missing trailing LF, multi-chunk
//    boundaries, NUL bytes at start/middle/end, UTF-8 multi-byte).
// 2. End-to-end statUntrackedPaths parity across 64 KiB chunk boundaries,
//    > 4 MiB binary cap, missing files, and bounded concurrency.
// 3. Throughput guard: >= 3x speedup over legacy for-of + unbounded Promise.all
//    on 1,000 untracked files (~32 MB).

const assert = require("node:assert/strict");
const fs = require("node:fs");
const fsp = fs.promises;
const os = require("node:os");
const path = require("node:path");
const { performance } = require("node:perf_hooks");
const esbuild = require("esbuild");

const ROOT = path.resolve(__dirname, "..");

const GIT_EXEC_STUB = `
  export const NETWORK_TIMEOUT_MS = 90000;
  export function errorText(err) { return String(err?.message || err); }
  export function isNotARepo() { return false; }
  export async function runGit() { return { stdout: "", stderr: "" }; }
`;

async function loadGitOps() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "codara-test-untracked-"));
  const outfile = path.join(tmp, "git-ops.cjs");
  try {
    await esbuild.build({
      entryPoints: [path.join(ROOT, "src/main/git-ops.ts")],
      outfile,
      bundle: true,
      platform: "node",
      format: "cjs",
      alias: { "@shared": path.join(ROOT, "src/shared") },
      plugins: [
        {
          name: "stub-git-exec",
          setup(build) {
            build.onResolve({ filter: /^\.\/git-exec$/ }, () => ({
              path: "stub:git-exec",
              namespace: "stub",
            }));
            build.onLoad({ filter: /.*/, namespace: "stub" }, () => ({
              contents: GIT_EXEC_STUB,
              loader: "js",
            }));
          },
        },
      ],
      logLevel: "silent",
    });
    return require(outfile);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

function legacyCountBuffer(buffer) {
  if (buffer.includes(0)) return { additions: 0, deletions: 0, binary: true };
  if (buffer.length === 0) return { additions: 0, deletions: 0, binary: false };
  let lines = 0;
  for (const byte of buffer) if (byte === 10) lines++;
  if (buffer[buffer.length - 1] !== 10) lines++;
  return { additions: lines, deletions: 0, binary: false };
}

async function legacyStatAll(cwd, relPaths) {
  const MAX = 4 * 1024 * 1024;
  return Promise.all(
    relPaths.map(async (relPath) => {
      try {
        const abs = path.join(cwd, relPath);
        const size = (await fsp.stat(abs)).size;
        if (size > MAX) return { additions: 0, deletions: 0, binary: true };
        const buffer = await fsp.readFile(abs);
        return legacyCountBuffer(buffer);
      } catch {
        return { additions: 0, deletions: 0, binary: true };
      }
    }),
  );
}

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

async function main() {
  const { countUntrackedBufferStat, statUntrackedPaths } = await loadGitOps();

  // 1. Edge cases + 5,000-input fuzz parity against legacyCountBuffer.
  const edgeBuffers = [
    Buffer.alloc(0),
    Buffer.from("\n"),
    Buffer.from("\n\n\n"),
    Buffer.from("no newline"),
    Buffer.from("one\ntwo"),
    Buffer.from("one\ntwo\n"),
    Buffer.from([0]),
    Buffer.from("abc\x00def\n"),
    Buffer.from("abc\ndef\x00"),
    Buffer.from("cafe\u00e9\n\u2603\n"),
  ];
  for (const buf of edgeBuffers) {
    assert.deepEqual(countUntrackedBufferStat(buf), legacyCountBuffer(buf));
  }

  const rng = mulberry32(0x51a7f00d);
  for (let i = 0; i < 5000; i += 1) {
    const len = Math.floor(rng() * 512);
    const buf = Buffer.allocUnsafe(len);
    const injectNul = rng() < 0.12;
    for (let j = 0; j < len; j += 1) {
      const r = rng();
      if (r < 0.08) buf[j] = 10;
      else buf[j] = 1 + Math.floor(rng() * 254);
    }
    if (injectNul && len > 0) buf[Math.floor(rng() * len)] = 0;
    assert.deepEqual(
      countUntrackedBufferStat(buf),
      legacyCountBuffer(buf),
      `fuzz mismatch at iteration ${i} (len=${len})`,
    );
  }

  // 2. End-to-end file fixture covering chunk boundaries (64 KiB), > 4 MiB,
  //    NUL in chunk 2, missing file, and 1,000-file throughput.
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "codara-untracked-bench-"));
  try {
    const boundaryPaths = [];
    // Exactly 64 KiB ending with LF
    const exact64kLf = Buffer.alloc(65536, 0x61);
    exact64kLf[100] = 10;
    exact64kLf[65535] = 10;
    fs.writeFileSync(path.join(tmpDir, "exact-64k-lf.txt"), exact64kLf);
    boundaryPaths.push("exact-64k-lf.txt");

    // Exactly 64 KiB + 1 byte without trailing LF
    const over64kNoLf = Buffer.alloc(65537, 0x62);
    over64kNoLf[65535] = 10;
    fs.writeFileSync(path.join(tmpDir, "over-64k-nolf.txt"), over64kNoLf);
    boundaryPaths.push("over-64k-nolf.txt");

    // 140 KiB with NUL byte inside the 3rd chunk
    const lateNul = Buffer.alloc(140000, 0x63);
    lateNul[135000] = 0;
    fs.writeFileSync(path.join(tmpDir, "late-nul.bin"), lateNul);
    boundaryPaths.push("late-nul.bin");

    // > 4 MiB oversized file
    fs.writeFileSync(path.join(tmpDir, "oversize.txt"), Buffer.alloc(4 * 1024 * 1024 + 1, 0x64));
    boundaryPaths.push("oversize.txt");

    // Missing file
    boundaryPaths.push("does-not-exist.txt");

    const expectedBoundary = await legacyStatAll(tmpDir, boundaryPaths);
    const actualBoundary = await statUntrackedPaths(tmpDir, boundaryPaths);
    assert.deepEqual(actualBoundary, expectedBoundary, "boundary file parity");

    // 3. Throughput on 1,000 untracked files (~32 MB total).
    const benchDir = path.join(tmpDir, "bench");
    fs.mkdirSync(benchDir);
    const body = "export function computeValue(x: number): number { return x * 2 + 1; }\n".repeat(480);
    const rels = [];
    for (let i = 0; i < 1000; i += 1) {
      const name = `f-${String(i).padStart(4, "0")}.ts`;
      rels.push(name);
      if (i % 100 === 0) fs.writeFileSync(path.join(benchDir, name), Buffer.from([1, 2, 0, 3]));
      else if (i % 100 === 1) fs.writeFileSync(path.join(benchDir, name), "");
      else fs.writeFileSync(path.join(benchDir, name), i % 2 === 0 ? body : body.slice(0, -1));
    }

    // Warm once
    const refStats = await legacyStatAll(benchDir, rels);
    const fastStats = await statUntrackedPaths(benchDir, rels);
    assert.deepEqual(fastStats, refStats, "1,000-file batch parity");

    const oldTimes = [];
    const newTimes = [];
    for (let r = 0; r < 3; r += 1) {
      const t0 = performance.now();
      await legacyStatAll(benchDir, rels);
      oldTimes.push(performance.now() - t0);
      const t1 = performance.now();
      await statUntrackedPaths(benchDir, rels);
      newTimes.push(performance.now() - t1);
    }
    oldTimes.sort((a, b) => a - b);
    newTimes.sort((a, b) => a - b);
    const oldMs = oldTimes[1];
    const newMs = newTimes[1];
    const speedup = oldMs / newMs;
    assert.ok(
      speedup >= 3.0,
      `expected >= 3.0x speedup on 1,000 untracked files, got ${speedup.toFixed(2)}x (${oldMs.toFixed(2)} -> ${newMs.toFixed(2)} ms)`,
    );
    console.log(
      `PASS: untracked stat parity (5000 fuzzed buffers + chunk boundaries + 1000-file batch) + speedup ${oldMs.toFixed(2)} -> ${newMs.toFixed(2)} ms (${speedup.toFixed(2)}x)`,
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

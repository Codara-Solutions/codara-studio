#!/usr/bin/env node
"use strict";

// Parity, fuzz, and throughput regression test for src/main/shell-activity.ts:
// 1. Verifies exact chunk-by-chunk activity parity against the original
//    double-includes + Buffer.concat reference implementation across 50,000
//    randomized chunks including arbitrary byte-boundary splits of OSC 133/633
//    A/B/C/D markers with BEL and ST terminators, ANSI SGR noise, and false
//    OSC prefixes.
// 2. Guards >= 3x throughput speedup over the reference on 40 MiB of realistic
//    4 KiB ANSI-colored PTY chunks (matching the 20-pane burst workload).

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { performance } = require("node:perf_hooks");
const { buildSync } = require("esbuild");

const ROOT = path.resolve(__dirname, "..");
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "codara-shell-activity-fast-"));

// Exact original reference implementation from origin/main (f2034d56).
const REF_MARKER = /\x1b\](?:133|633);([ABCD])(?:;([^\x07\x1b]*))?(?:\x07|\x1b\\)/g;
const REF_CARRY = 16;
function refShellActivity(tail) {
  if (!tail || tail.length === 0) return null;
  const text = tail.toString("latin1");
  let last = null;
  REF_MARKER.lastIndex = 0;
  for (let m = REF_MARKER.exec(text); m; m = REF_MARKER.exec(text)) last = m[1];
  if (last === null) return null;
  return last === "C" ? "running" : "idle";
}
function refChunkShellActivity(chunk) {
  if (!chunk.includes("\x1b]133;") && !chunk.includes("\x1b]633;")) return null;
  return refShellActivity(chunk);
}
function refScanShellChunk(chunk, carry) {
  let activity = refChunkShellActivity(chunk);
  if (activity === null && carry && carry.length > 0) {
    activity = refChunkShellActivity(Buffer.concat([carry, chunk.subarray(0, REF_CARRY * 2)]));
  }
  const tail = chunk.length >= REF_CARRY ? chunk : Buffer.concat([carry ?? Buffer.alloc(0), chunk]);
  return { activity, carry: Buffer.from(tail.subarray(Math.max(0, tail.length - REF_CARRY))) };
}

try {
  const outFile = path.join(tmpDir, "shell-activity.cjs");
  buildSync({
    entryPoints: [path.join(ROOT, "src/main/shell-activity.ts")],
    tsconfig: path.join(ROOT, "tsconfig.node.json"),
    bundle: true,
    platform: "node",
    format: "cjs",
    target: "node22",
    outfile: outFile,
    logLevel: "silent",
  });
  const mod = require(outFile);

  // Deterministic PRNG (xorshift32).
  let seed = 0x51a7c0de;
  const nextU32 = () => {
    seed ^= seed << 13;
    seed ^= seed >>> 17;
    seed ^= seed << 5;
    return seed >>> 0;
  };

  // 1. Deterministic 50,000-chunk fuzz parity test across byte-level splits.
  const tokens = [
    Buffer.from("\x1b[32m[pane-01]\x1b[0m build ok src/app.ts 14ms\r\n"),
    Buffer.from("\x1b]0;window title\x07"),
    Buffer.from("\x1b]8;;https://example.com\x1b\\link\x1b]8;;\x1b\\"),
    Buffer.from("\x1b]133;A\x07"),
    Buffer.from("\x1b]133;B\x07"),
    Buffer.from("\x1b]133;C\x07"),
    Buffer.from("\x1b]133;D;0\x07"),
    Buffer.from("\x1b]133;D;127\x1b\\"),
    Buffer.from("\x1b]633;A\x07"),
    Buffer.from("\x1b]633;C\x1b\\"),
    Buffer.from("\x1b]633;D;1\x07"),
    Buffer.from("\x1b]133;X\x07"),
    Buffer.from("\x1b]999;C\x07"),
    Buffer.from("plain ascii output 0123456789abcdef\n"),
    Buffer.from([0x1b, 0x5d, 0x31, 0x33]),
  ];

  // Build one continuous stream and cut into 50,000 random-sized chunks (1..96 bytes)
  // so markers land across every possible split offset.
  let streamParts = [];
  let streamBytes = 0;
  while (streamBytes < 1_600_000) {
    const t = tokens[nextU32() % tokens.length];
    streamParts.push(t);
    streamBytes += t.length;
  }
  const fullStream = Buffer.concat(streamParts);

  let refCarry = null;
  let newCarry = null;
  let offset = 0;
  let chunksTested = 0;
  let matches = 0;
  while (chunksTested < 50_000 && offset < fullStream.length) {
    const len = 1 + (nextU32() % 48);
    const chunk = fullStream.subarray(offset, Math.min(fullStream.length, offset + len));
    offset += chunk.length;
    const r = refScanShellChunk(chunk, refCarry);
    const n = mod.scanShellChunk(chunk, newCarry);
    assert.equal(
      n.activity,
      r.activity,
      `mismatch at chunk #${chunksTested} (len=${chunk.length}, hex=${chunk.toString("hex")}): got ${n.activity}, expected ${r.activity}`,
    );
    if (n.activity !== null) matches += 1;
    refCarry = r.carry;
    newCarry = n.carry;
    chunksTested += 1;
  }
  assert.ok(chunksTested >= 40_000, `expected >= 40,000 fuzzed chunks, ran ${chunksTested}`);
  assert.ok(matches > 5_000, `expected > 5,000 marker hits in fuzz stream, got ${matches}`);

  // Also test exact single-byte splitting of every valid marker form.
  for (const marker of ["\x1b]133;C\x07", "\x1b]133;D;0\x07", "\x1b]633;C\x1b\\", "\x1b]633;D;42\x1b\\"]) {
    const buf = Buffer.from(`prefix${marker}suffix`);
    let rc = null;
    let nc = null;
    for (let i = 0; i < buf.length; i += 1) {
      const ch = buf.subarray(i, i + 1);
      const r = refScanShellChunk(ch, rc);
      const n = mod.scanShellChunk(ch, nc);
      assert.equal(n.activity, r.activity, `1-byte split mismatch at ${i} for ${JSON.stringify(marker)}`);
      rc = r.carry;
      nc = n.carry;
    }
  }

  // 2. Throughput guard on 40 MiB of 4 KiB ANSI-colored PTY chunks.
  const line = "\x1b[32m[pane-00]\x1b[0m build step ok src/module-0.ts (14ms) 0123456789abcdef\r\n";
  const chunk4k = Buffer.from(line.repeat(56)); // ~4 KiB
  const iterations = 10_000; // ~40 MiB

  // Warmup
  for (let i = 0; i < 500; i += 1) {
    refScanShellChunk(chunk4k, null);
    mod.scanShellChunk(chunk4k, null);
  }

  let c1 = null;
  const tRef0 = performance.now();
  for (let i = 0; i < iterations; i += 1) c1 = refScanShellChunk(chunk4k, c1).carry;
  const refMs = performance.now() - tRef0;

  let c2 = null;
  const tNew0 = performance.now();
  for (let i = 0; i < iterations; i += 1) c2 = mod.scanShellChunk(chunk4k, c2).carry;
  const newMs = performance.now() - tNew0;

  const speedup = refMs / Math.max(0.01, newMs);
  assert.ok(speedup >= 3.0, `expected >= 3x speedup on 40 MiB scan, got ${speedup.toFixed(2)}x (${refMs.toFixed(2)} -> ${newMs.toFixed(2)} ms)`);
  console.log(
    `PASS: shell-activity parity (${chunksTested} fuzzed chunks, ${matches} markers) + 40 MiB throughput ${refMs.toFixed(2)} -> ${newMs.toFixed(2)} ms (${speedup.toFixed(2)}x)`,
  );
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}

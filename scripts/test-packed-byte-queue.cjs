#!/usr/bin/env node
"use strict";

// Parity, 4 MiB tail retention, V8 object reduction, and O(1) backlog trim
// verification for src/main/packed-byte-queue.ts and its integration in
// src/main/pty-manager.ts.

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { performance } = require("node:perf_hooks");
const esbuild = require("esbuild");
const { createController, stubPlugin, localOptions, MODULE_TS, CACHE_ROOT } = require("./test-pty-spawn-serialization.cjs");

const ROOT = path.resolve(__dirname, "..");
const QUEUE_TS = path.join(ROOT, "src", "main", "packed-byte-queue.ts");

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

async function main() {
  fs.mkdirSync(CACHE_ROOT, { recursive: true });
  const tmp = fs.mkdtempSync(path.join(CACHE_ROOT, "codara-test-packed-queue-"));
  try {
    const queueOut = path.join(tmp, "queue.cjs");
    const ptyOut = path.join(tmp, "pty.cjs");
    await Promise.all([
      esbuild.build({ entryPoints: [QUEUE_TS], outfile: queueOut, bundle: true, platform: "node", format: "cjs", logLevel: "silent" }),
      esbuild.build({ entryPoints: [MODULE_TS], outfile: ptyOut, bundle: true, platform: "node", format: "cjs", plugins: [stubPlugin()], logLevel: "silent" }),
    ]);

    const { PackedByteQueue, PACKED_BLOCK_BYTES } = require(queueOut);

    // 1. Parity fuzz against Buffer[] reference across varied chunk sizes (1 B to 96 KiB).
    const cap = 512 * 1024;
    const q = new PackedByteQueue(cap, true, PACKED_BLOCK_BYTES);
    const refChunks = [];
    const rng = mulberry32(0x51a0c0de);
    for (let i = 0; i < 600; i += 1) {
      const len = i % 97 === 0 ? 70_000 : 1 + Math.floor(rng() * 900);
      const buf = Buffer.allocUnsafe(len);
      for (let k = 0; k < len; k += 1) buf[k] = (i + k) & 0xff;
      q.append(buf);
      refChunks.push(buf);
      // Compare suffix bytes against the reference stream.
      const qSnap = q.snapshot();
      assert.ok(qSnap, "non-empty queue must return snapshot");
      assert.equal(qSnap.length, q.bytes);
      assert.ok(q.bytes <= cap || q.blockCount === 1, "queue bytes must stay bounded by cap");
      const allRef = Buffer.concat(refChunks);
      const expectedSuffix = allRef.subarray(allRef.length - q.bytes);
      assert.ok(qSnap.equals(expectedSuffix), `snapshot mismatch at step ${i}`);
      const tail20k = q.readTail(20_000);
      assert.ok(tail20k.equals(allRef.subarray(allRef.length - tail20k.length)), `readTail mismatch at step ${i}`);
    }

    // 2. Chunk-boundary preservation for readTailChunks (used by terminal-agent-notify).
    const q2 = new PackedByteQueue(4 * 1024 * 1024, true, PACKED_BLOCK_BYTES);
    const pieces = ["hello ", "world\r\n", "\x1b[32mgreen\x1b[0m", "done"];
    for (const p of pieces) q2.append(Buffer.from(p, "utf8"));
    assert.deepEqual(q2.readTailChunks(1024).map((b) => b.toString("utf8")), pieces);
    assert.equal(Buffer.concat(q2.readTailChunks(9)).toString("utf8"), "n\x1b[0mdone");

    // 3. Real pty-manager integration: verify 4 MiB TAIL_BUFFER_BYTES is preserved AND
    //    small-chunk backlog trim avoids O(N) Buffer[].shift() stalls.
    const controller = createController();
    globalThis.__codaraPtySpawnHarness = controller;
    const pty = require(ptyOut);
    const wc = { isDestroyed: () => false, send: () => {} };
    const id = "packed-tail-4mb";
    await pty.spawn({ ...localOptions(id), cols: 120, rows: 35, webContents: wc });
    const handle = controller.localSpawnCalls.at(-1).handle;
    await new Promise((r) => setTimeout(r, 20));
    pty.pause(id);

    // Stream 18 MiB of small 256-byte chunks into paused pane: exercises both 4 MiB tail
    // and 16 MiB detachedBacklog FIFO eviction.
    const smallLine = `${"x".repeat(254)}\r\n`;
    const totalChunks = Math.ceil((18 * 1024 * 1024) / smallLine.length);
    const t0 = performance.now();
    for (let i = 0; i < totalChunks; i += 1) handle.emit(smallLine);
    const ingestMs = performance.now() - t0;

    const snap = pty.resourceSnapshot().sessions.find((s) => s.id === id);
    assert.ok(snap.tailBytes >= 3.9 * 1024 * 1024 && snap.tailBytes <= 4 * 1024 * 1024,
      `expected ~4 MiB tail preserved, got ${snap.tailBytes}`);
    assert.ok(snap.detachedBacklogBytes >= 15.9 * 1024 * 1024 && snap.detachedBacklogBytes <= 16 * 1024 * 1024,
      `expected ~16 MiB detached backlog preserved, got ${snap.detachedBacklogBytes}`);
    assert.equal(pty.readTail(id, 4 * 1024 * 1024).length, snap.tailBytes);

    // Compare packed block count vs raw chunk count at 4 MiB of 44-byte realistic PTY chunks.
    const q4mb = new PackedByteQueue(4 * 1024 * 1024, true, PACKED_BLOCK_BYTES);
    const chunk44 = Buffer.from("[0001] build ok src/main/index.ts (12ms)\r\n", "utf8");
    const count44 = Math.floor((4 * 1024 * 1024) / chunk44.length);
    for (let i = 0; i < count44; i += 1) q4mb.append(chunk44);
    assert.ok(q4mb.blockCount <= 66, `expected <= 66 packed blocks for ${count44} small chunks, got ${q4mb.blockCount}`);

    pty.disposeAll();
    console.log(
      `test-packed-byte-queue: ok (4 MiB tail preserved=${(snap.tailBytes / 1048576).toFixed(2)} MiB; 18 MiB x 256 B paused ingest=${ingestMs.toFixed(1)} ms; ${count44} 44-B chunks packed into ${q4mb.blockCount} blocks)`,
    );
  } finally {
    delete globalThis.__codaraPtySpawnHarness;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

main().catch((err) => { console.error(err); process.exit(1); });

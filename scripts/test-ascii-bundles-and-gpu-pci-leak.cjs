#!/usr/bin/env node
"use strict";

// Guards two boot-memory regressions:
// 1. ASCII-only esbuild output in electron.vite.config.ts so V8 stores large
//    main/preload/renderer bundles as 1-byte SeqOneByteString instead of
//    2-byte SeqTwoByteString (~50% script string heap reduction).
// 2. pciDeviceName() in src/main/system-metrics-gpu.ts detaches its short
//    return value from the ~1.4 MB pci.ids database string instead of pinning
//    the entire database behind a V8 SlicedString.

const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { buildSync } = require("esbuild");

const ROOT = path.resolve(__dirname, "..");

// 1. Verify electron.vite.config.ts enables charset: "ascii" on all 4 build targets.
const viteConfig = fs.readFileSync(path.join(ROOT, "electron.vite.config.ts"), "utf8");
const asciiMatches = viteConfig.match(/charset:\s*["']ascii["']/g) ?? [];
assert.ok(
  asciiMatches.length >= 4,
  `expected charset: "ascii" on threadWorkersPlugin, main, preload, and renderer in electron.vite.config.ts (found ${asciiMatches.length})`,
);

// When built artifacts exist, verify main, preload, and renderer entry bundles are pure ASCII.
function firstNonAsciiByte(filePath) {
  const buf = fs.readFileSync(filePath);
  for (let i = 0; i < buf.length; i += 1) {
    if (buf[i] > 0x7f) return { offset: i, byte: buf[i] };
  }
  return null;
}

for (const rel of ["out/main/index.js", "out/preload/index.js"]) {
  const full = path.join(ROOT, rel);
  if (fs.existsSync(full)) {
    const hit = firstNonAsciiByte(full);
    assert.equal(hit, null, `${rel} contains non-ASCII byte at offset ${hit?.offset} (0x${hit?.byte.toString(16)})`);
  }
}
const mainChunksDir = path.join(ROOT, "out/main/chunks");
if (fs.existsSync(mainChunksDir)) {
  for (const file of fs.readdirSync(mainChunksDir).filter((f) => f.endsWith(".js"))) {
    const hit = firstNonAsciiByte(path.join(mainChunksDir, file));
    assert.equal(hit, null, `out/main/chunks/${file} contains non-ASCII byte at offset ${hit?.offset}`);
  }
}
const rendererAssetsDir = path.join(ROOT, "out/renderer/assets");
if (fs.existsSync(rendererAssetsDir)) {
  for (const file of fs.readdirSync(rendererAssetsDir).filter((f) => f.endsWith(".js"))) {
    const hit = firstNonAsciiByte(path.join(rendererAssetsDir, file));
    assert.equal(hit, null, `out/renderer/assets/${file} contains non-ASCII byte at offset ${hit?.offset}`);
  }
}

// 2. Compile system-metrics-gpu.ts and verify pciDeviceName parity + SlicedString detachment.
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "codara-pci-leak-"));
try {
  const gpuBundle = path.join(tmpDir, "gpu.cjs");
  buildSync({
    entryPoints: [path.join(ROOT, "src/main/system-metrics-gpu.ts")],
    tsconfig: path.join(ROOT, "tsconfig.node.json"),
    bundle: true,
    platform: "node",
    format: "cjs",
    target: "node22",
    outfile: gpuBundle,
    logLevel: "silent",
  });

  const { pciDeviceName } = require(gpuBundle);
  const sampleDb = [
    "10de  NVIDIA Corporation",
    "\t2702  AD103 [GeForce RTX 4080 SUPER]",
    "\t1234  Plain Model Without Bracket",
    "8086  Intel Corporation",
    "\ta7a0  Raptor Lake-P [Iris Xe Graphics]",
    "\t7d55  Meteor Lake-P [Intel Graphics]",
    "1002  Advanced Micro Devices, Inc. [AMD/ATI]",
    "\t744c  Navi 31 [Radeon RX 7900 XTX]",
  ].join("\n");

  assert.equal(pciDeviceName(sampleDb, "0x10de", "0x2702"), "GeForce RTX 4080 SUPER");
  assert.equal(pciDeviceName(sampleDb, "0x10de", "0x1234"), "Plain Model Without Bracket");
  assert.equal(pciDeviceName(sampleDb, "0x8086", "0xa7a0"), "Iris Xe Graphics");
  assert.equal(pciDeviceName(sampleDb, "0x8086", "0x7d55"), "Intel Graphics (Meteor Lake-P)");
  assert.equal(pciDeviceName(sampleDb, "0x1002", "0x744c"), "Radeon RX 7900 XTX");
  assert.equal(pciDeviceName(sampleDb, "0xdead", "0xbeef"), null);

  // Retention check in a fresh --expose-gc subprocess: 40 unique 1.5 MiB databases
  // would pin ~60 MiB if pciDeviceName returned a SlicedString into `database`.
  const probeScript = path.join(tmpDir, "probe.cjs");
  fs.writeFileSync(
    probeScript,
    `
const { pciDeviceName } = require(${JSON.stringify(gpuBundle)});
global.gc();
const before = process.memoryUsage().heapUsed;
const kept = [];
const pad = "0000  Padding Vendor Entry With Long Description Line For Heap Test\\n".repeat(22000);
for (let i = 0; i < 40; i += 1) {
  const db = pad + "10de  NVIDIA Corporation\\n\\t2702  AD103 [GeForce RTX 4080 SUPER #" + i + "]\\n";
  const name = pciDeviceName(db, "0x10de", "0x2702");
  if (!name || !name.includes("#" + i)) throw new Error("unexpected name: " + name);
  kept.push(name);
}
global.gc();
global.gc();
const after = process.memoryUsage().heapUsed;
const deltaMb = (after - before) / (1024 * 1024);
console.log(JSON.stringify({ kept: kept.length, deltaMb: Math.round(deltaMb * 100) / 100 }));
if (deltaMb > 8) {
  console.error("SlicedString retention detected: deltaMb=" + deltaMb.toFixed(2));
  process.exit(1);
}
`,
  );
  const out = execFileSync(process.execPath, ["--expose-gc", probeScript], { encoding: "utf8" }).trim();
  const parsed = JSON.parse(out);
  assert.equal(parsed.kept, 40);
  console.log(`PASS: ascii bundles config + pciDeviceName detached retention (40 x 1.5 MiB db => +${parsed.deltaMb} MB retained)`);
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}

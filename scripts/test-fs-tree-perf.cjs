#!/usr/bin/env node
"use strict";

// Parity and throughput verification for plain-JS listDir/listFiles in
// src/main/fs-tree.ts vs the original serial + per-compare localeCompare logic.

const assert = require("node:assert/strict");
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { performance } = require("node:perf_hooks");
const esbuild = require("esbuild");

const ROOT = path.resolve(__dirname, "..");
const SKIPPED = new Set([".git", "node_modules", ".vite-cache", "out", "dist", "build", ".next", ".turbo", "coverage"]);

async function refListFiles(root) {
  const files = [];
  async function walk(dir) {
    if (files.length >= 10000) return;
    const entries = await fsp.readdir(dir, { withFileTypes: true });
    for (const e of entries) {
      if (files.length >= 10000) return;
      const p = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (p !== root && SKIPPED.has(e.name)) continue;
        await walk(p);
        continue;
      }
      if (!e.isFile()) continue;
      files.push({ name: e.name, path: p, isDir: false, ext: path.extname(e.name).replace(/^\./, "").toLowerCase() || undefined });
    }
  }
  await walk(root);
  files.sort((a, b) => a.path.localeCompare(b.path, undefined, { sensitivity: "base" }));
  return { files, truncated: files.length >= 10000 };
}

async function main() {
  const cacheRoot = path.join(ROOT, "node_modules", ".cache");
  fs.mkdirSync(cacheRoot, { recursive: true });
  const tmp = fs.mkdtempSync(path.join(cacheRoot, "codara-test-fs-tree-"));
  const treeRoot = fs.mkdtempSync(path.join(os.tmpdir(), "codara-fs-tree-8k-"));
  try {
    const outfile = path.join(tmp, "fs-tree.cjs");
    await esbuild.build({
      entryPoints: [path.join(ROOT, "src/main/fs-tree.ts")],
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
            contents: `module.exports = { app: { getPath: () => ${JSON.stringify(tmp)} }, shell: {} };`,
            loader: "js",
          }));
        },
      }],
      logLevel: "silent",
    });
    const fsTree = require(outfile);

    // Build an 8,000-file fixture with mixed casing, punctuation, dotfiles, unicode, and skipped dirs.
    for (let d = 0; d < 80; d += 1) {
      const sub = path.join(treeRoot, `pkg-${String(d).padStart(2, "0")}`, "src");
      fs.mkdirSync(sub, { recursive: true });
      for (let f = 0; f < 100; f += 1) {
        const name = f === 0 ? `.env.example` : f === 1 ? `README` : f === 2 ? `café_${d}.ts` : f % 2 === 0 ? `Module_${d}_${f}.TS` : `module-${d}-${f}.ts`;
        fs.writeFileSync(path.join(sub, name), "export const x = 1;\n");
      }
    }
    fs.mkdirSync(path.join(treeRoot, "node_modules", "ignored"), { recursive: true });
    fs.writeFileSync(path.join(treeRoot, "node_modules", "ignored", "skip.js"), "x");
    fs.mkdirSync(path.join(treeRoot, ".git"), { recursive: true });
    fs.writeFileSync(path.join(treeRoot, ".git", "HEAD"), "ref: refs/heads/main\n");

    // Warm page cache once.
    const refRes = await refListFiles(treeRoot);
    const fastRes = await fsTree.listFiles(treeRoot);

    assert.equal(fastRes.files.length, 8_000);
    assert.equal(fastRes.truncated, refRes.truncated);
    assert.deepEqual(fastRes.files, refRes.files, "listFiles output must match reference exactly (including sort order and ext)");

    // Also verify listDir exact parity on a folder with dotfiles, mixed case, and subdirs.
    const sampleDir = path.join(treeRoot, "pkg-00", "src");
    const dirRes = await fsTree.listDir(sampleDir);
    const expectedNames = fs.readdirSync(sampleDir).sort((a, b) => a.localeCompare(b, undefined, { sensitivity: "base" }));
    assert.deepEqual(dirRes.map((e) => e.name), expectedNames, "listDir sort order must match localeCompare");

    // Measure median of 3 runs on 8,000 files.
    const refTimes = [];
    const fastTimes = [];
    for (let r = 0; r < 3; r += 1) {
      const t0 = performance.now();
      await refListFiles(treeRoot);
      refTimes.push(performance.now() - t0);
      const t1 = performance.now();
      await fsTree.listFiles(treeRoot);
      fastTimes.push(performance.now() - t1);
    }
    refTimes.sort((a, b) => a - b);
    fastTimes.sort((a, b) => a - b);
    const refMed = refTimes[1];
    const fastMed = fastTimes[1];
    assert.ok(fastMed * 2.5 < refMed, `expected >= 2.5x plain-JS speedup on 8k files (got ${fastMed.toFixed(2)}ms vs ${refMed.toFixed(2)}ms)`);
    console.log(
      `test-fs-tree-perf: ok (8,000 files exact parity pass; ${refMed.toFixed(2)}ms -> ${fastMed.toFixed(2)}ms, ${(refMed / fastMed).toFixed(2)}x faster)`,
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
    fs.rmSync(treeRoot, { recursive: true, force: true });
  }
}

main().catch((err) => { console.error(err); process.exit(1); });

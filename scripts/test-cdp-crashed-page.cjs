#!/usr/bin/env node
// test-runner: heavy (launches Electron)
"use strict";
// Resizing a browser tab whose page crashed must fail with a message. Electron
// itself dies on it (a null view in the main process), which closed Studio.
//
//   node scripts/test-cdp-crashed-page.cjs

const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const esbuild = require("esbuild");
const { useVirtualDisplay } = require("./virtual-display.cjs");

const ROOT = path.resolve(__dirname, "..");

(async () => {
  await useVirtualDisplay();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "codara-crashed-page-"));
  try {
    const guard = path.join(dir, "guard.cjs");
    esbuild.buildSync({
      entryPoints: [path.join(ROOT, "src/main/browser/cdp-crash-guard.ts")],
      outfile: guard, bundle: true, platform: "node", format: "cjs", external: ["electron"],
    });
    const run = spawnSync(require("electron"), [
      ...(process.platform === "linux" ? ["--no-sandbox"] : []),
      path.join(__dirname, "fixtures", "cdp-crashed-page-app.cjs"),
    ], {
      env: { ...process.env, CRASHED_PAGE_GUARD: guard, CRASHED_PAGE_USER_DATA: path.join(dir, "user-data") },
      encoding: "utf8",
      timeout: 60_000,
    });
    const line = run.stdout.split("\n").find((entry) => entry.startsWith("RESULT "));
    assert.ok(line, `Electron ended with ${run.signal ?? run.status}: ${run.stderr.slice(-800)}`);
    const result = JSON.parse(line.slice("RESULT ".length));
    assert.deepEqual(result.crashed, Array(3).fill("the page crashed; reload it and try again"));
    assert.equal(result.width, 500, "after a reload the tab resizes again");
    assert.equal(run.status, 0);
    console.log("PASS");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});

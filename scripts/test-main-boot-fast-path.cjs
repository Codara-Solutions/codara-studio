#!/usr/bin/env node
"use strict";

// Regression test for PR perf/main-boot-fast-path:
// 1. OS-cache-dir V8 compile cache never touches codaraHome(), preserving
//    ensureCodaraHomeSync()'s one-time legacy home migration.
// 2. Heavy optional main packages (acorn, ajv, @xterm/headless,
//    @xterm/addon-unicode11, ws, ssh-config, smol-toml) are not top-level
//    synchronous requires in out/main/boot.js.
// 3. Startup order of run recovery, scheduler, and board nudge is untouched.

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { buildSync } = require("esbuild");

const ROOT = path.resolve(__dirname, "..");
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "codara-boot-fast-path-"));

try {
  // Extract resolveCompileCacheDir without executing top-level boot side effects.
  const entrySrc = fs.readFileSync(path.join(ROOT, "src/main/compile-cache-entry.ts"), "utf8");
  const withoutSideEffects = entrySrc.replace(/enableMainCompileCache\(\);[\s\S]*$/, "");
  const helperPath = path.join(tmpDir, "compile-cache-helper.cjs");
  buildSync({
    stdin: { contents: withoutSideEffects, resolveDir: path.join(ROOT, "src/main"), loader: "ts" },
    tsconfig: path.join(ROOT, "tsconfig.node.json"),
    bundle: true,
    platform: "node",
    format: "cjs",
    target: "node22",
    outfile: helperPath,
    logLevel: "silent",
  });

  const { resolveCompileCacheDir } = require(helperPath);

  // 1. Platform cache paths stay outside codaraHome().
  const fakeHome = path.join(tmpDir, "fake-home");
  const codaraDefault = path.join(fakeHome, ".codarastudio");
  assert.equal(resolveCompileCacheDir({ CODARA_COMPILE_CACHE: "0" }, "linux", fakeHome), null);

  const linuxDir = resolveCompileCacheDir({ XDG_CACHE_HOME: path.join(fakeHome, ".cache") }, "linux", fakeHome);
  assert.ok(linuxDir && !linuxDir.startsWith(codaraDefault), `linux cache must be outside codaraHome: ${linuxDir}`);

  const macDir = resolveCompileCacheDir({}, "darwin", fakeHome);
  assert.ok(macDir && macDir.includes("Library") && !macDir.startsWith(codaraDefault), `mac cache: ${macDir}`);

  const winDir = resolveCompileCacheDir({ LOCALAPPDATA: path.join(fakeHome, "AppData", "Local") }, "win32", fakeHome);
  assert.ok(winDir && !winDir.startsWith(codaraDefault), `win cache: ${winDir}`);

  // Even if XDG_CACHE_HOME is misconfigured inside codaraHome(), guard redirects away.
  const guarded = resolveCompileCacheDir(
    { XDG_CACHE_HOME: path.join(codaraDefault, "cache"), CODARA_HOME_DIR: codaraDefault },
    "linux",
    fakeHome,
  );
  assert.ok(guarded && !guarded.startsWith(codaraDefault), `guarded cache must not land inside codaraHome: ${guarded}`);

  // 2. Verify enabling compile cache in a fresh home with a legacy .Codara dir
  // never creates .codarastudio before ensureCodaraHomeSync().
  const migHome = path.join(tmpDir, "mig-home");
  fs.mkdirSync(path.join(migHome, ".Codara"), { recursive: true });
  const cacheDir = resolveCompileCacheDir({ XDG_CACHE_HOME: path.join(migHome, ".cache") }, "linux", migHome);
  assert.ok(cacheDir);
  fs.mkdirSync(cacheDir, { recursive: true });
  assert.equal(fs.existsSync(path.join(migHome, ".codarastudio")), false, "compile cache must not create .codarastudio");

  // 3. When built, verify thin index.js + zero eager top-level heavy requires in boot.js.
  const indexOut = path.join(ROOT, "out/main/index.js");
  const bootOut = path.join(ROOT, "out/main/boot.js");
  if (fs.existsSync(indexOut) && fs.existsSync(bootOut)) {
    const indexCode = fs.readFileSync(indexOut, "utf8");
    assert.ok(indexCode.length < 4096, `out/main/index.js should be thin bootstrapper, got ${indexCode.length} bytes`);
    assert.ok(indexCode.includes("enableCompileCache"), "index.js must enable compile cache before loading boot.js");

    const bootCode = fs.readFileSync(bootOut, "utf8");
    // Top-level Rollup CJS requires live in the opening prelude before module definitions.
    const head = bootCode.slice(0, 4096);
    const forbiddenTopLevel = [
      "acorn",
      "ajv",
      "@xterm/headless",
      "@xterm/addon-unicode11",
      "ws",
      "ssh-config",
      "smol-toml",
    ];
    for (const pkg of forbiddenTopLevel) {
      assert.equal(
        head.includes(`require("${pkg}")`) || head.includes(`require('${pkg}')`),
        false,
        `out/main/boot.js must not eagerly require("${pkg}") at top level`,
      );
    }
  }

  // 4. Verify run recovery -> scheduler -> board nudge order is untouched in index.ts.
  const mainSrc = fs.readFileSync(path.join(ROOT, "src/main/index.ts"), "utf8");
  const iRun = mainSrc.indexOf("recoverPendingConversationRewinds");
  const iDirect = mainSrc.indexOf("recoverDirectRuns");
  const iWf = mainSrc.indexOf("recoverWorkflowRuns");
  const iSched = mainSrc.indexOf("startScheduler");
  const iBoard = mainSrc.indexOf("startBoardNudge");
  assert.ok(iRun > 0 && iRun < iDirect && iDirect < iWf && iWf < iSched && iSched < iBoard, "recovery/scheduler/board-nudge startup order must stay intact");

  console.log("PASS: main boot fast-path compile cache isolation, lazy deps, and startup ordering verified");
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}

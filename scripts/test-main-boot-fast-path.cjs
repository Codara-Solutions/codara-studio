#!/usr/bin/env node
"use strict";

// The main boot fast path opens the window before main has started the
// services a new terminal or Cora process needs. This drives the real modules:
// 1. The boot gate: a spawn waits for every part, a failed part still opens
//    it, a part that never settles fails the spawn with a clear error after
//    the time limit, and deferred services never start once quit cleanup ran.
// 2. The agent CLI updater's hold: right after prime() reads the saved state,
//    a terminal's environment keeps a rolled-back tool's own updater off, and
//    the gate opens only then.
// 3. The session registry: agentSession:latestStart answers from the
//    persisted map, never from the empty one the window would see first.
// 4. The V8 compile cache: a private folder only (never a shared temporary
//    folder), old Electron versions pruned, and on the second start V8 reads
//    boot.js from the cache (proven with Node's own cache log).
// 5. Wiring: index.ts primes the updater with the gate instead of deferring
//    it, and the built boot.js keeps heavy optional packages lazy.

const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const esbuild = require("esbuild");

const ROOT = path.resolve(__dirname, "..");

let finished = false;
// The gate's timers are unref'd (they must never keep Electron alive), so an
// await on them alone would let Node exit early and silently: fail instead.
process.on("exit", (code) => {
  if (!finished && code === 0) {
    console.error("main boot fast path: exited before every check ran");
    process.exitCode = 1;
  }
});

async function main() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "codara-boot-fast-path-"));
  const keepAlive = setInterval(() => {}, 1_000);
  try {
    const outfile = path.join(tmp, "modules.cjs");
    await esbuild.build({
      stdin: {
        contents: [
          'export * from "./src/main/boot-gate";',
          'export * from "./src/main/agent-cli-updates/launch-guard";',
          'export { createAgentCliUpdateService } from "./src/main/agent-cli-updates/service";',
          'export * from "./src/main/agent-session-registry";',
          'export * from "./src/main/compile-cache";',
          'export * from "./src/main/compile-cache-flush";',
        ].join("\n"),
        resolveDir: ROOT,
        loader: "ts",
      },
      bundle: true,
      platform: "node",
      format: "cjs",
      target: "node22",
      outfile,
      alias: { "@shared": path.join(ROOT, "src/shared") },
      external: ["electron"],
      logLevel: "silent",
    });
    const m = require(outfile);
    await bootGate(m);
    await updaterHold(m);
    await registryLoaded(m, tmp);
    compileCacheFolders(m, tmp);
    await compileCacheUsedOnSecondStart(tmp);
    wiring();
    finished = true;
    console.log("main boot fast path: ok");
  } finally {
    clearInterval(keepAlive);
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

const tick = () => new Promise((resolve) => setImmediate(resolve));

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function settledState(promise) {
  let state = "pending";
  promise.then(
    () => (state = "resolved"),
    (error) => (state = error),
  );
  await tick();
  await tick();
  return state;
}

async function bootGate(m) {
  // No gate set (a test launch, or before boot): nothing waits.
  m.__resetBootGateForTest();
  assert.equal(await settledState(m.waitForBoot("The terminal")), "resolved");

  // A spawn waits for every part; a failed part still opens the gate.
  const socket = deferred();
  const updater = deferred();
  m.setBootGate({ socket: socket.promise, updater: updater.promise }, 5_000);
  const spawn = m.waitForBoot("The terminal");
  assert.equal(await settledState(spawn), "pending", "waits while the socket and updater start");
  socket.resolve();
  assert.equal(await settledState(spawn), "pending", "still waits for the updater");
  updater.reject(new Error("updater failed"));
  assert.equal(await settledState(spawn), "resolved", "a failed part still opens the gate");
  assert.equal(await settledState(m.waitForBoot("Cora")), "resolved", "later spawns do not wait");

  // A part that never settles fails the spawn after the limit, naming it.
  m.__resetBootGateForTest();
  m.setBootGate({ "the agent socket": new Promise(() => {}), done: Promise.resolve() }, 30);
  await assert.rejects(m.waitForBoot("Cora"), /Cora could not start: Codara is still starting \(the agent socket not ready after 0 s\)/);
  m.__resetBootGateForTest();

  // Deferred services never start once quit cleanup has run.
  let quitting = false;
  const ran = [];
  m.deferBootTask(0, () => ran.push("now"), () => quitting);
  m.deferBootTask(20, () => ran.push("later"), () => quitting);
  m.deferBootTask(20, () => ran.push("after quit"), () => quitting);
  setTimeout(() => (quitting = true), 10);
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.deepEqual(ran, ["now"], "a task due after cleanup started never runs");
  quitting = false;
  m.deferBootTask(10, () => ran.push("later"), () => quitting);
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.deepEqual(ran, ["now", "later"]);
}

async function updaterHold(m) {
  // Claude Code 2.1.327 broke and was rolled back in an earlier launch.
  const state = deferred();
  const service = m.createAgentCliUpdateService({
    inspect: async () => null,
    latest: async () => "0.0.0",
    run: async () => "",
    liveSessions: async () => 0,
    exists: async () => false,
    pi: async () => ({ version: null, pinnedVersion: "0", source: null }),
    autoUpdate: () => true,
    loadState: () => state.promise,
    saveState: async () => {},
    emit: () => {},
    schedule: () => () => {},
    now: () => Date.now(),
    log: () => {},
    holdVendorUpdates: m.holdVendorUpdates,
  });
  m.__resetBootGateForTest();
  // As index.ts does: the gate holds spawns until the hold is known.
  void service.prime();
  m.setBootGate({ "the agent CLI updater": m.vendorHoldKnown() }, 5_000);
  const terminal = m.waitForBoot("The terminal").then(() => m.vendorUpdaterEnv());
  assert.equal(await settledState(terminal), "pending", "a terminal waits while the saved state is read");
  state.resolve({ failed: { claude: "2.1.327" }, notOffered: {}, broken: { claude: "2.1.327" } });
  assert.deepEqual(await terminal, { DISABLE_AUTOUPDATER: "1" }, "the terminal opened right after start keeps Claude's updater off");
  m.__resetBootGateForTest();
}

async function registryLoaded(m, tmp) {
  const dir = path.join(tmp, "home");
  fs.mkdirSync(dir, { recursive: true });
  const saved = {
    paneId: "pane-1",
    runtime: "claude",
    sessionId: "sess-latest",
    transcriptPath: "/tmp/fake-home/t/sess-latest.jsonl",
    cwd: "/tmp/fake-home/repo",
    source: "startup",
    timestamp: "2026-07-15T12:00:00.000Z",
    active: true,
  };
  fs.writeFileSync(path.join(dir, "agent-session-starts.json"), JSON.stringify({ version: 1, entries: [saved] }));

  m.__resetAgentSessionRegistryForTest();
  // The renderer asks before init has read the file: the answer waits.
  const answer = m.agentSessionRegistryLoaded(5_000).then(() => m.latestSessionStart("pane-1"));
  assert.equal(await settledState(answer), "pending", "waits for the registry to load");
  assert.equal(m.latestSessionStart("pane-1"), null, "without the wait the answer would be empty");
  await m.initAgentSessionRegistry({ dir, log: () => {} });
  const rec = await answer;
  assert.equal(rec?.sessionId, "sess-latest", "answers from the persisted map");
  assert.equal(rec?.restoreOnBoot, true);

  // A registry that never loads answers after the limit instead of holding the pane.
  m.__resetAgentSessionRegistryForTest();
  assert.equal(await settledState(m.agentSessionRegistryLoaded(5_000)), "pending");
  const started = Date.now();
  await m.agentSessionRegistryLoaded(30);
  assert.ok(Date.now() - started < 1_000);
  m.__resetAgentSessionRegistryForTest();
}

function compileCacheFolders(m, tmp) {
  const home = path.join(tmp, "fake-home");
  const codaraDefault = path.join(home, ".codarastudio");
  assert.equal(m.resolveCompileCacheDir({ CODARA_COMPILE_CACHE: "0" }, "linux", home), null);
  assert.equal(
    m.resolveCompileCacheDir({ XDG_CACHE_HOME: path.join(home, "xdg") }, "linux", home),
    path.join(home, "xdg", "codara-studio", "v8-compile-cache"),
  );
  assert.equal(m.resolveCompileCacheDir({}, "linux", home), path.join(home, ".cache", "codara-studio", "v8-compile-cache"));
  assert.equal(
    m.resolveCompileCacheDir({ XDG_CACHE_HOME: "relative/cache" }, "linux", home),
    path.join(home, ".cache", "codara-studio", "v8-compile-cache"),
    "a relative XDG_CACHE_HOME is ignored",
  );
  assert.ok(m.resolveCompileCacheDir({}, "darwin", home).includes(path.join("Library", "Caches")));
  // Inside the Codara home: off, never a shared temporary folder instead.
  assert.equal(
    m.resolveCompileCacheDir({ XDG_CACHE_HOME: path.join(codaraDefault, "cache"), CODARA_HOME_DIR: codaraDefault }, "linux", home),
    null,
  );

  // Enabling the cache in a fresh home with a legacy .Codara folder never
  // creates .codarastudio ahead of ensureCodaraHomeSync()'s migration.
  const migHome = path.join(tmp, "mig-home");
  fs.mkdirSync(path.join(migHome, ".Codara"), { recursive: true });
  const migDir = m.resolveCompileCacheDir({ XDG_CACHE_HOME: path.join(migHome, ".cache") }, "linux", migHome);
  assert.equal(m.privateCacheDir(migDir, "linux"), true);
  assert.equal(fs.existsSync(path.join(migHome, ".codarastudio")), false);

  if (process.platform !== "win32") {
    // Created 0700; one of ours others could write to is made 0700; a link is refused.
    assert.equal(fs.statSync(migDir).mode & 0o777, 0o700);
    const shared = path.join(tmp, "shared-cache");
    fs.mkdirSync(shared, { mode: 0o777 });
    fs.chmodSync(shared, 0o777);
    assert.equal(m.privateCacheDir(shared, "linux"), true);
    assert.equal(fs.statSync(shared).mode & 0o777, 0o700, "a world-writable folder of ours is made private");
    const link = path.join(tmp, "linked-cache");
    fs.symlinkSync(migDir, link);
    assert.equal(m.privateCacheDir(link, "linux"), false, "a link is refused");
  }

  // Only other versions' folders go; anything else in the folder stays.
  const root = path.join(tmp, "prune");
  for (const name of ["electron-43.8.6", "electron-42.1.0", "node-22.1.0", "notes"]) fs.mkdirSync(path.join(root, name), { recursive: true });
  assert.deepEqual(m.pruneOtherCompileCaches(root, "electron-43.8.6").sort(), ["electron-42.1.0", "node-22.1.0"]);
  assert.deepEqual(fs.readdirSync(root).sort(), ["electron-43.8.6", "notes"]);
  assert.equal(m.compileCacheVersion({ electron: "43.8.6", node: "22" }), "electron-43.8.6");
}

// The real entry, bundled like out/main/index.js, loading a boot.js twice.
async function compileCacheUsedOnSecondStart(tmp) {
  const app = path.join(tmp, "app");
  fs.mkdirSync(app);
  await esbuild.build({
    entryPoints: [path.join(ROOT, "src/main/compile-cache-entry.ts")],
    bundle: true,
    platform: "node",
    format: "cjs",
    target: "node22",
    outfile: path.join(app, "index.js"),
    logLevel: "silent",
  });
  await esbuild.build({
    entryPoints: [path.join(ROOT, "src/main/compile-cache-flush.ts")],
    bundle: true,
    platform: "node",
    format: "cjs",
    target: "node22",
    outfile: path.join(app, "flush.js"),
    logLevel: "silent",
  });
  // boot.js flushes as main does after first paint and lists the cache
  // folder before exiting: without the flush Node writes it only at exit.
  fs.writeFileSync(
    path.join(app, "boot.js"),
    [
      "const fs = require('node:fs');",
      "const { getCompileCacheDir } = require('node:module');",
      "function fib(n) { return n < 2 ? n : fib(n - 1) + fib(n - 2); }",
      "require('./flush.js').afterFirstPaintCompileCache();",
      "const dir = getCompileCacheDir();",
      "const files = dir ? fs.readdirSync(dir) : [];",
      "process.stdout.write(JSON.stringify({ dir, files, fib: fib(10) }) + '\\n');",
      "",
    ].join("\n"),
  );
  const cacheHome = path.join(tmp, "cache-home");
  const env = {
    PATH: process.env.PATH,
    HOME: path.join(tmp, "run-home"),
    XDG_CACHE_HOME: cacheHome,
    NODE_DEBUG_NATIVE: "COMPILE_CACHE",
  };
  const run = () => {
    const result = spawnSync(process.execPath, [path.join(app, "index.js")], { env, encoding: "utf8", timeout: 30_000 });
    assert.equal(result.status, 0, result.stderr);
    return result;
  };
  const expectedDir = path.join(cacheHome, "codara-studio", "v8-compile-cache", `node-${process.versions.node}`);
  const oldVersion = path.join(cacheHome, "codara-studio", "v8-compile-cache", "electron-1.0.0");
  fs.mkdirSync(oldVersion, { recursive: true });
  const first = run();
  assert.equal(fs.existsSync(oldVersion), false, "the flush removes an older version's cache");
  const report = JSON.parse(first.stdout.trim().split("\n").pop());
  const inUse = report.dir;
  assert.ok(inUse === expectedDir || inUse.startsWith(expectedDir + path.sep), `the cache is on, in the private folder: ${inUse}`);
  assert.ok(report.files.length > 0, "the flush after first paint writes the cache before exit");
  const written = fs.readdirSync(expectedDir, { recursive: true }).filter((name) => fs.statSync(path.join(expectedDir, name)).isFile());
  assert.ok(written.length > 0, "the first start writes the cache");
  const second = run();
  const bootLines = second.stderr.split("\n").filter((line) => line.includes(path.join(app, "boot.js")));
  assert.ok(
    bootLines.some((line) => /success/.test(line)) && bootLines.some((line) => /accepted/.test(line)),
    `the second start reads boot.js from the cache:\n${bootLines.join("\n")}`,
  );

  // Switched off: no folder, no cache.
  const off = spawnSync(process.execPath, [path.join(app, "index.js")], {
    env: { ...env, XDG_CACHE_HOME: path.join(tmp, "off-cache"), CODARA_COMPILE_CACHE: "0" },
    encoding: "utf8",
    timeout: 30_000,
  });
  assert.equal(off.status, 0, off.stderr);
  assert.equal(JSON.parse(off.stdout.trim().split("\n").pop()).dir, undefined);
  assert.equal(fs.existsSync(path.join(tmp, "off-cache")), false);
}

function wiring() {
  const index = fs.readFileSync(path.join(ROOT, "src/main/index.ts"), "utf8");
  assert.doesNotMatch(
    index,
    /scheduleDeferredBoot\([^;]*\n?[^;]*import\("\.\/agent-cli-updates"\)/,
    "the agent CLI updater is not deferred: prime() must run before the first terminal",
  );
  assert.match(index, /setBootGate\(\{[\s\S]{0,200}"the agent CLI updater": agentCliHold/);
  assert.match(index, /setImmediate\(afterFirstPaintCompileCache\)/);
  for (const file of ["src/main/pty-manager.ts", "src/main/orchestration/pi-runtime-electron.ts"]) {
    assert.match(fs.readFileSync(path.join(ROOT, file), "utf8"), /await waitForBoot\(/, `${file} waits on the boot gate`);
  }
  assert.match(fs.readFileSync(path.join(ROOT, "src/main/ipc.ts"), "utf8"), /await agentSessionRegistryLoaded\(\);\s*return latestSessionStart/);

  // When built: a thin entry, and no eager top-level require of heavy optional packages in boot.js.
  const indexOut = path.join(ROOT, "out/main/index.js");
  const bootOut = path.join(ROOT, "out/main/boot.js");
  if (!fs.existsSync(indexOut) || !fs.existsSync(bootOut)) {
    console.log("main boot fast path: out/main not built, bundle checks skipped");
    return;
  }
  const indexCode = fs.readFileSync(indexOut, "utf8");
  assert.ok(indexCode.length < 8192, `out/main/index.js should be a thin entry, got ${indexCode.length} bytes`);
  assert.ok(indexCode.includes("enableCompileCache"), "index.js enables the cache before loading boot.js");
  const head = fs.readFileSync(bootOut, "utf8").slice(0, 4096);
  for (const pkg of ["acorn", "ajv", "@xterm/headless", "@xterm/addon-unicode11", "ws", "ssh-config", "smol-toml"]) {
    assert.equal(head.includes(`require("${pkg}")`), false, `out/main/boot.js must not eagerly require("${pkg}")`);
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});

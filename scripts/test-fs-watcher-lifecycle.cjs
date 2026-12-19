#!/usr/bin/env node
"use strict";

const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const esbuild = require("esbuild");
const { installFakeClock } = require("./fake-clock.cjs");

async function main() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "watch-retry-"));
  const root = path.join(dir, "project");
  fs.mkdirSync(root);
  const bundle = path.join(dir, "watcher.cjs");
  esbuild.buildSync({
    entryPoints: [path.resolve(__dirname, "../src/main/fs-watcher.ts")],
    platform: "node", format: "cjs", outfile: bundle, bundle: true,
  });
  const originalWatch = fs.watch;
  const warn = console.warn;
  const clock = installFakeClock({ start: 0 });
  const watcher = require(bundle);
  const calls = [];
  const warnings = [];
  const sent = [];
  const wc = { id: 1, isDestroyed: () => false, send: (...args) => sent.push(args) };
  const interrupt = () => Object.assign(new Error("interrupted"), { code: "EINTR" });
  const handles = [];
  let failures = 2;
  fs.watch = (dir) => {
    assert.equal(dir, root);
    calls.push(clock.now());
    if (failures > 0) {
      failures--;
      throw interrupt();
    }
    const handle = new EventEmitter();
    handle.close = () => { handle.closed = true; };
    handles.push(handle);
    return handle;
  };
  console.warn = (...args) => warnings.push(args);
  try {
    const ready = watcher.addWatchRoot(wc, root);
    await clock.advance(200);
    assert.deepEqual(calls, [0, 40, 200], "two interrupted opens back off before retrying");
    await ready;
    assert.equal(warnings.length, 0);

    handles[0].emit("change", "rename", "first.txt");
    handles[0].emit("error", interrupt());
    await clock.advance(201);
    assert.equal(handles[0].closed, true);
    assert.equal(handles.length, 2);
    const refresh = ["fs:changed", { root, dirs: [root] }];
    assert.deepEqual(sent, [refresh], "restarting a watcher must not swallow a pending refresh");

    handles[1].emit("change", "rename", "second.txt");
    await clock.advance(201);
    assert.deepEqual(sent, [refresh, refresh], "the replacement delivers new events");
    watcher.removeWatchRoot(wc, root);
    assert.equal(handles[1].closed, true);
    handles[1].emit("change", "rename", "late.txt");
    await clock.advance(201);
    assert.equal(sent.length, 2, "a queued event from a closed watcher stays discarded");

    failures = 4;
    const exhausted = watcher.addWatchRoot(wc, root);
    await clock.advance(500);
    await exhausted;
    assert.equal(failures, 1, "stop after the third interrupted attempt");
    assert.equal(warnings.length, 2);
    assert.deepEqual(warnings.at(-1), [`[fs-watcher] failed to watch ${root}: interrupted`]);
  } finally {
    fs.watch = originalWatch;
    console.warn = warn;
    watcher.disposeAll();
    clock.uninstall();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// A retry left pending on the fake clock does not keep Node alive.
process.exitCode = 1;
main().then(() => { process.exitCode = 0; }, console.error);

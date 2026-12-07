#!/usr/bin/env node
"use strict";

// Verifies the shared 16 ms PTY flush timer in src/main/pty-manager.ts:
// 1. 20 active panes emitting output simultaneously arm 1 shared 16 ms timer,
//    not 20 per-session timers.
// 2. All 20 panes still receive their exact output in order on flush.
// 3. Pausing or disposing every dirty pane cancels the shared timer cleanly.

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const esbuild = require("esbuild");
const { createController, stubPlugin, localOptions, MODULE_TS, CACHE_ROOT } = require("./test-pty-spawn-serialization.cjs");

async function main() {
  fs.mkdirSync(CACHE_ROOT, { recursive: true });
  const tmp = fs.mkdtempSync(path.join(CACHE_ROOT, "codara-test-pty-flush-"));
  try {
    const outfile = path.join(tmp, "pty.cjs");
    await esbuild.build({
      entryPoints: [MODULE_TS],
      outfile,
      bundle: true,
      platform: "node",
      format: "cjs",
      plugins: [stubPlugin()],
      logLevel: "silent",
    });

    const controller = createController();
    globalThis.__codaraPtySpawnHarness = controller;
    const pty = require(outfile);

    const received = new Map();
    const wc = {
      isDestroyed: () => false,
      send: (channel, payload) => {
        const list = received.get(channel) ?? [];
        list.push(payload instanceof Uint8Array ? Buffer.from(payload).toString("utf8") : String(payload));
        received.set(channel, list);
      },
    };

    const PANES = 20;
    const handles = [];
    for (let i = 0; i < PANES; i += 1) {
      const id = `shared-flush-${i}`;
      await pty.spawn({ ...localOptions(id), cols: 120, rows: 35, webContents: wc });
      handles.push({ id, handle: controller.localSpawnCalls.at(-1).handle });
    }
    await new Promise((r) => setTimeout(r, 30));
    received.clear();

    // Spy on 16 ms setTimeout calls while all 20 panes emit chunks simultaneously.
    const realSetTimeout = globalThis.setTimeout;
    const realClearTimeout = globalThis.clearTimeout;
    let flushTimersArmed = 0;
    let flushTimersCleared = 0;
    globalThis.setTimeout = function spiedSetTimeout(fn, delay, ...args) {
      if (delay === 16) flushTimersArmed += 1;
      return realSetTimeout.call(this, fn, delay, ...args);
    };
    globalThis.clearTimeout = function spiedClearTimeout(handle) {
      if (handle) flushTimersCleared += 1;
      return realClearTimeout.call(this, handle);
    };

    try {
      for (let i = 0; i < PANES; i += 1) {
        handles[i].handle.emit(`pane-${i}-chunk-A\r\n`);
        handles[i].handle.emit(`pane-${i}-chunk-B\r\n`);
      }
      assert.equal(flushTimersArmed, 1, `expected 1 shared 16 ms timer across ${PANES} panes, got ${flushTimersArmed}`);

      await new Promise((r) => realSetTimeout(r, 40));
      for (let i = 0; i < PANES; i += 1) {
        const out = (received.get(`pty:data:shared-flush-${i}`) ?? []).join("");
        assert.equal(out, `pane-${i}-chunk-A\r\npane-${i}-chunk-B\r\n`, `pane ${i} output mismatch`);
      }

      // Pausing every dirty pane before the 16 ms tick fires clears the shared timer.
      const armedBefore = flushTimersArmed;
      const clearedBefore = flushTimersCleared;
      for (let i = 0; i < PANES; i += 1) handles[i].handle.emit(`paused-${i}`);
      assert.equal(flushTimersArmed, armedBefore + 1);
      for (let i = 0; i < PANES; i += 1) pty.pause(handles[i].id);
      assert.ok(flushTimersCleared > clearedBefore, "pausing all dirty panes must cancel the shared flush timer");
    } finally {
      globalThis.setTimeout = realSetTimeout;
      globalThis.clearTimeout = realClearTimeout;
      pty.disposeAll();
    }

    console.log(`test-pty-shared-flush-timer: ok (${PANES} panes -> 1 shared 16 ms timer)`);
  } finally {
    delete globalThis.__codaraPtySpawnHarness;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

main().catch((err) => { console.error(err); process.exit(1); });

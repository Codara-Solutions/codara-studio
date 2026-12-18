"use strict";

// Drive the pane adapters with delayed snapshots and count crossings of
// the preload bridge. The real Electron fixture is measure-terminal-notify.cjs.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const esbuild = require("esbuild");
const renderer = path.resolve(__dirname, "../src/renderer/src");
const source = fs.readFileSync(path.join(renderer, "components/Terminal/useTerminalSession.ts"), "utf8");
const turn = () => new Promise((resolve) => setImmediate(resolve));

function between(start, end) {
  const from = source.indexOf(start);
  const to = source.indexOf(end, from);
  assert.ok(from >= 0 && to > from, start);
  return source.slice(from, to);
}

function compile(code, window) {
  const output = esbuild.transformSync(code, { loader: "ts", format: "cjs", target: "node22" });
  const mod = { exports: {} };
  new Function("module", "window", output.code)(mod, window);
  return mod.exports;
}

function load(file, window) {
  return compile(fs.readFileSync(path.join(renderer, file), "utf8"), window);
}

async function panes() {
  const listeners = new Set();
  const reads = [];
  const window = {
    spark: {
      terminalNotify: {
        onState(handler) {
          listeners.add(handler);
          return () => listeners.delete(handler);
        },
        snapshot(paneId) {
          return new Promise((resolve) => reads.push({ paneId, resolve }));
        },
      },
    },
    setInterval: (handler) => handler,
  };
  const { subscribeTerminalAgentState } = load("components/Terminal/terminalAgentEvents.ts", window);
  const mount = compile(`
    module.exports = (sessionId, subscribeTerminalAgentState) => {
      const cleanups = [], observed = [], armed = [];
      let disposed = false, agentStateRevision = 0, agentPhaseRevision = 0;
      const activeRuntime = null, agentPhase = "idle", redetectSuppressedAfterExit = true;
      const visibleRef = { current: true }, readOnlyRef = { current: false };
      const onAgentStateRef = { current: true }, termRef = { current: {} };
      const setAgentRunning = runtime => armed.push(runtime);
      const observeAgentState = state => { agentStateRevision++; observed.push(state); };
      ${between("const offAgentState =", "const osc633Dispose =")}
      ${between("let presenceCheckInflight =", "cleanups.push(() => window.clearInterval(presenceTimer))")}
      return { observed, armed, tick: presenceTimer, dispose() {
        disposed = true;
        for (const cleanup of cleanups) cleanup();
      } };
    };
  `, window);
  const ids = Array.from({ length: 20 }, (_, i) => "pane-" + i);
  const views = ids.map((id) => mount(id, subscribeTerminalAgentState));
  const mirror = mount(ids[0], subscribeTerminalAgentState);
  assert.deepEqual(reads.map((read) => read.paneId), [...ids, ids[0]]);
  assert.equal(listeners.size, 1, "one live subscription shared by all panes and mirrors");
  const states = ids.map((paneId) => ({ paneId, runtime: "claude", state: "working" }));
  const emit = (state) => { for (const handler of listeners) handler(state); };
  for (const state of states) emit(state);
  for (const read of reads.splice(0)) read.resolve([{ paneId: read.paneId, state: "idle" }]);
  await turn();
  views.forEach((view, i) => assert.deepEqual(view.observed, [states[i]], "live state wins over a late mount read"));
  assert.deepEqual(mirror.observed, [states[0]]);
  mirror.dispose();
  views[0].tick();
  views[0].tick();
  assert.deepEqual(reads.map((read) => read.paneId), [ids[0]], "one in-flight read for the silent pane");
  emit({ paneId: ids[0], runtime: null, state: "done" });
  reads.shift().resolve([states[0]]);
  await turn();
  assert.deepEqual(views[0].armed, [], "a late read cannot resurrect an exited agent");
  assert.equal(mirror.observed.length, 1, "the detached mirror stops receiving events");
  views[0].tick();
  reads.shift().resolve([states[0]]);
  await turn();
  assert.deepEqual(views[0].armed, ["claude"], "a fresh read still recovers a silent agent");
  for (const view of views) view.dispose();
  assert.equal(listeners.size, 0);
  const next = mount(ids[0], subscribeTerminalAgentState);
  views[0].dispose();
  emit(states[0]);
  assert.deepEqual(next.observed, [states[0]], "a second cleanup cannot detach a new mount");
  next.dispose();
  reads.shift().resolve([states[0]]);
  await turn();
  assert.equal(next.observed.length, 1);
  assert.equal(listeners.size, 0);
}

async function registry() {
  const calls = [];
  const observed = [];
  const window = { spark: { terminalNotify: {
    sync: (input) => new Promise((resolve, reject) => calls.push({ input, resolve, reject })),
  } } };
  const { createTerminalNotifySync } = load("tabs/terminalNotifySync.ts", window);
  const sync = createTerminalNotifySync();
  const send = (input) => sync.sync(structuredClone(input), (state) => observed.push(state));
  const a = { workspaceId: "a", workspaceName: "A", panes: [{ paneId: "p", tabId: "t", tabTitle: "term", excluded: false }] };
  const b = { workspaceId: "b", workspaceName: "B", panes: [] };
  sync.retain(new Set(["a", "b"]), "a");
  send(a);
  send(b);
  send(a);
  send(b);
  assert.equal(calls.length, 2, "unchanged registries need no in-flight duplicates");
  calls[1].resolve([]);
  a.panes[0].tabTitle = "new title";
  send(a);
  calls[2].resolve(["new"]);
  calls[0].resolve(["old"]);
  await turn();
  assert.deepEqual(observed, ["new"], "superseded replies are ignored");
  send(a);
  send(b);
  assert.equal(calls.length, 3, "new layout objects with identical metadata are skipped");
  a.panes[0].runtimeHint = "codex";
  send(a);
  calls[3].reject(new Error("offline"));
  await turn();
  send(a);
  assert.equal(calls.length, 5, "a failed registration is retried");
  a.panes[0].excluded = true;
  send(a);
  calls[4].reject(new Error("late failure"));
  await turn();
  send(a);
  assert.equal(calls.length, 6, "a late failure cannot clear the new registration");
  a.panes = [];
  send(a);
  assert.equal(calls.length, 7, "closing the last pane sends an empty registry");
  sync.retain(new Set(["b"]), "b");
  send(b);
  assert.equal(calls.length, 8, "returning to a workspace gets fresh chip states");
  sync.retain(new Set(["a", "b"]), "b");
  send(a);
  assert.equal(calls.length, 9, "a discarded workspace gets registered again");
  const pane = { paneId: "p", tabId: "t", tabTitle: "term", excluded: false };
  a.panes = [pane];
  for (const sessionId of ["one", "two", null]) {
    pane.catchUpSession = sessionId ? { runtime: "codex", sessionId } : null;
    send(a);
    send(a);
  }
  assert.equal(calls.length, 12, "session replacement and removal reach main exactly once each");
}

panes().then(registry).then(() => console.log("Terminal status routing and registry checks passed."));

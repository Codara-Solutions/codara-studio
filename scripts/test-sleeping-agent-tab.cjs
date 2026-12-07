#!/usr/bin/env node
"use strict";

// A sleeping agent's tab (agent hibernation) shows that agent, asleep, never
// a plain terminal: in the tab strip (terminalTabAgents, which TabBar's icon
// and asleep mark read) and in the jump palette (buildJumpEntries).
//
//   node scripts/test-sleeping-agent-tab.cjs
//
// Pinned: a pane restored asleep at launch (hydration strips its worker, so
// only its hibernation mark names the agent) and one put to sleep while it
// ran (it keeps its chip) both read as their agent and asleep, for every
// agent kind; an awake agent and a plain shell read as before. The DOM is
// checked end to end in tests/e2e/agent-hibernation.spec.ts.

const assert = require("node:assert/strict");
const path = require("node:path");
const esbuild = require("esbuild");

const ROOT = path.resolve(__dirname, "..");

const reactStub = {
  name: "react-stub",
  setup(build) {
    build.onResolve({ filter: /^react$/ }, (args) => ({ path: args.path, namespace: "stub" }));
    build.onLoad({ filter: /.*/, namespace: "stub" }, () => ({
      contents:
        "export const useCallback = (fn) => fn;\n" +
        "export const useEffect = () => {};\n" +
        "export const useLayoutEffect = () => {};\n" +
        "export const useMemo = (fn) => fn();\n" +
        "export const useRef = (v) => ({ current: v });\n" +
        "export const useState = (v) => [typeof v === 'function' ? v() : v, () => {}];\n",
      loader: "js",
    }));
  },
};

async function load() {
  const out = await esbuild.build({
    stdin: {
      contents: [
        'export { cleanupTransientTerminalState } from "./src/renderer/src/tabs/useTabs";',
        'export { terminalAgentCensus, terminalTabAgents } from "./src/renderer/src/tabs/terminalAgentState";',
        'export { buildJumpEntries } from "./src/renderer/src/components/jump/jump-model";',
      ].join("\n"),
      resolveDir: ROOT,
      loader: "ts",
    },
    tsconfig: path.join(ROOT, "tsconfig.web.json"),
    bundle: true,
    format: "cjs",
    platform: "node",
    write: false,
    logLevel: "silent",
    plugins: [reactStub],
  });
  const mod = { exports: {} };
  new Function("module", "exports", "require", out.outputFiles[0].text)(mod, mod.exports, require);
  return mod.exports;
}

const RUNTIMES = ["claude", "codex", "grok", "pi", "antigravity"];
const CWD = "/tmp/fake-home/project";
const SLEPT_AT = 1_780_000_000_000;

const leaf = (paneId, extra = {}) => ({ kind: "leaf", paneId, cwd: CWD, ...extra });
const split = (a, b) => ({ kind: "split", direction: "horizontal", ratio: 0.5, a, b });
const tab = (id, root) => ({ id, kind: "terminal", title: "terminals", activePaneId: root.paneId ?? root.a.paneId, root });
const session = (runtime, active = true) => ({
  runtime,
  sessionId: "22222222-3333-4444-8555-666666666666",
  cwd: CWD,
  capturedAt: "2026-07-18T00:00:00.000Z",
  active,
});
const chip = (runtime) => ({
  runtime,
  runId: "manual",
  workerTaskId: "manual-p",
  attemptId: "p",
  source: "manual",
  state: "running",
  agentRunning: true,
  runtimeState: "idle",
});

async function main() {
  const { cleanupTransientTerminalState, terminalAgentCensus, terminalTabAgents, buildJumpEntries } = await load();

  // What a relaunch hands the renderer for a pane asleep at quit.
  const restoredAsleep = (runtime, paneId = `p-${runtime}`) => {
    const node = leaf(paneId, {
      agentSession: session(runtime),
      restoreAsleep: { runtime, sleptAt: SLEPT_AT },
      // A worker saved by an older build is stripped all the same.
      worker: chip(runtime),
    });
    cleanupTransientTerminalState(node);
    assert.equal(node.worker, undefined, "hydration strips the worker");
    assert.equal(node.hibernation?.runtime, runtime, "hydration marks the pane asleep");
    return node;
  };
  // A pane put to sleep while Codara runs keeps its chip (App's pty exit
  // leaves a hibernated agent's chip as it was).
  const sleptWhileRunning = (runtime, paneId = `p-${runtime}`) =>
    leaf(paneId, { agentSession: session(runtime), worker: chip(runtime), hibernation: { runtime, sleptAt: SLEPT_AT } });

  for (const runtime of RUNTIMES) {
    assert.deepEqual(terminalTabAgents(tab("t", restoredAsleep(runtime))), { runtimes: [runtime], asleep: true }, runtime);
    assert.deepEqual(terminalTabAgents(tab("t", sleptWhileRunning(runtime))), { runtimes: [runtime], asleep: true }, runtime);
    assert.deepEqual(
      terminalTabAgents(tab("t", leaf("p", { worker: chip(runtime) }))),
      { runtimes: [runtime], asleep: false },
      `${runtime} awake`,
    );
  }
  console.log("PASS restored asleep and put to sleep read as their agent, asleep, for every agent kind");

  // A shell, and a shell whose agent exited to it (its session pointer stays
  // for a later resume), are plain terminals.
  assert.deepEqual(terminalTabAgents(tab("t", leaf("p"))), { runtimes: [], asleep: false });
  assert.deepEqual(
    terminalTabAgents(tab("t", leaf("p", { agentSession: session("codex", false) }))),
    { runtimes: [], asleep: false },
  );
  const exitedHydrated = leaf("p", { agentSession: session("claude", false) });
  cleanupTransientTerminalState(exitedHydrated);
  assert.deepEqual(terminalTabAgents(tab("t", exitedHydrated)), { runtimes: [], asleep: false });
  console.log("PASS a plain shell stays a plain terminal");

  // A split is asleep only when every agent in it sleeps.
  assert.deepEqual(
    terminalTabAgents(tab("t", split(leaf("a", { worker: chip("claude") }), restoredAsleep("codex", "b")))),
    { runtimes: ["claude", "codex"], asleep: false },
  );
  assert.deepEqual(
    terminalTabAgents(tab("t", split(restoredAsleep("codex", "a"), sleptWhileRunning("pi", "b")))),
    { runtimes: ["codex", "pi"], asleep: true },
  );
  assert.deepEqual(
    terminalTabAgents(tab("t", split(restoredAsleep("codex", "a"), leaf("b")))),
    { runtimes: ["codex"], asleep: true },
    "a shell beside a sleeping agent does not wake the tab",
  );
  console.log("PASS a split is asleep only when all its agents sleep");

  // The jump palette lists a sleeping pane as its agent, asleep.
  const ws = { id: "w", name: "project", cwd: CWD };
  const entries = (tabs, extra = {}) =>
    buildJumpEntries({
      workspaces: [ws],
      layouts: [{ workspaceId: "w", tabs, activeTabId: tabs[0].id }],
      activeWorkspaceId: "w",
      ...extra,
    });
  const listed = entries([
    tab("codex-tab", restoredAsleep("codex", "p-codex")),
    tab("pi-tab", sleptWhileRunning("pi", "p-pi")),
    tab("claude-tab", leaf("p-claude", { worker: chip("claude") })),
    tab("shell-tab", leaf("p-shell")),
  ]);
  const byId = (id) => listed.find((entry) => entry.id === id);
  for (const [id, runtime] of [["pane:p-codex", "codex"], ["pane:p-pi", "pi"]]) {
    const entry = byId(id);
    assert.ok(entry, id);
    assert.equal(entry.kind, "agent");
    assert.equal(entry.runtime, runtime);
    assert.equal(entry.status, "asleep");
    assert.equal(entry.tier, 2);
  }
  assert.equal(byId("tab:codex-tab"), undefined, "never listed as a terminal");
  assert.equal(byId("tab:pi-tab"), undefined, "never listed as a terminal");
  assert.equal(byId("pane:p-claude").status, "ready", "an awake agent is unchanged");
  assert.equal(byId("tab:shell-tab").kind, "terminal", "a shell is unchanged");
  console.log("PASS the jump palette lists a sleeping agent as its agent, asleep");

  // Asleep wins over an alert, as on the agent's rail line.
  const alerted = entries([tab("codex-tab", restoredAsleep("codex", "p-codex"))], {
    attention: { w: { "p-codex": { tabId: "codex-tab", kind: "blocked" } } },
  });
  assert.equal(alerted.find((entry) => entry.id === "pane:p-codex").status, "asleep");
  assert.equal(alerted.find((entry) => entry.id === "ws:w").status, null);
  console.log("PASS asleep wins over an alert");

  // terminalAgentCensus unions sleeping panes into agents (both restored-asleep
  // without a worker chip and slept-while-running) and excludes them from working.
  const censusTabs = [
    tab("t-restored", restoredAsleep("codex", "p-restored")),
    tab("t-slept", sleptWhileRunning("pi", "p-slept")),
    tab("t-awake-work", leaf("p-awake-work", { worker: { ...chip("claude"), runtimeState: "working" } })),
    tab("t-awake-idle", leaf("p-awake-idle", { worker: chip("grok") })),
    tab("t-shell", leaf("p-shell")),
  ];
  const census = terminalAgentCensus(
    censusTabs,
    { "p-slept": true, "p-awake-work": true },
    { "p-restored": true, "p-slept": true, "p-awake-work": true },
  );
  assert.equal(census.total, 4, "restored-asleep + slept + 2 awake = 4 agents without double counting");
  assert.equal(census.working, 1, "sleeping panes are excluded from working even if workingPaneIds is stale");
  console.log("PASS terminalAgentCensus counts sleeping panes as agents and never as working");
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});

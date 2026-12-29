#!/usr/bin/env node
"use strict";

// The tab strip offers agent launches through New session. The pane menu,
// commands and status bar continue to call them agents.
//
//   node scripts/test-agent-labels.cjs
//
// tests/e2e/new-tab-menu.spec.ts opens the real menu.

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const ROOT = path.resolve(__dirname, "..");
const read = (...segments) => fs.readFileSync(path.join(ROOT, ...segments), "utf8");

const tabBar = read("src/renderer/src/tabs/TabBar.tsx");
const terminalStack = read("src/renderer/src/tabs/TerminalStack.tsx");
const commands = read("src/renderer/src/shortcuts/commands.ts");
const statusBar = read("src/renderer/src/components/StatusBar.tsx");
const sessionResume = read("src/renderer/src/workers/session-resume.ts");
const launchCommands = read("src/renderer/src/workers/launch-commands.ts");

// ── The tab strip's + menu ─────────────────────────────────────────────────
const pickerStart = tabBar.indexOf('ariaLabel="New tab"');
assert.ok(pickerStart > 0, "the tab strip's + menu is gone from TabBar.tsx");
const picker = tabBar.slice(pickerStart, tabBar.indexOf("</AnchoredMenu>", pickerStart));
const rows = [...picker.matchAll(/role="menuitem" aria-label="([^"]+)"/g)].map((m) => m[1]);
assert.deepEqual(rows, ["Home", "Terminal", "Browser", "Usage"], "agents have their own launcher, not a row here");
assert.doesNotMatch(picker, /New file|FILE_CHOICES/);
assert.match(picker, /<WorkspaceMenuItems /);
assert.match(read("src/renderer/src/tabs/TerminalStack.tsx"), /<WorkspaceMenuItems /);
assert.match(tabBar, /aria-label="New session"/);
const launcher = read("src/renderer/src/components/session-search/SessionLauncher.tsx");
assert.match(launcher, /SESSION_LAUNCHERS\.filter/);
const compiled = { exports: {} };
new Function("module", require("esbuild").buildSync({
  stdin: { contents: launchCommands, resolveDir: ROOT, loader: "ts" }, bundle: true, write: false, format: "cjs", platform: "node",
  alias: { "@shared": path.join(ROOT, "src/shared") },
}).outputFiles[0].text)(compiled);
const { SESSION_LAUNCHERS, workerSessionsRuntime, ANTIGRAVITY_LAUNCH_COMMAND } = compiled.exports;
assert.deepEqual(SESSION_LAUNCHERS.map(([runtime]) => runtime), ["claude", "codex", "grok", "pi", "omp", "antigravity"]);
const id = "0198aaaa-bbbb-7ccc-8ddd-eeeeeeeeeeee";
assert.deepEqual(SESSION_LAUNCHERS.filter(([runtime]) => runtime === "omp"), [["omp", "omp"]]);
assert.equal(compiled.exports.buildAgentResumeCommand({ runtime: "omp", sessionId: id }), `omp --resume ${id}`);
assert.deepEqual(compiled.exports.buildAgentForkCommand("omp", id), { command: `omp --fork ${id}`, sessionId: null });
for (const [runtime, command] of SESSION_LAUNCHERS) {
  assert.equal(command === ANTIGRAVITY_LAUNCH_COMMAND ? "antigravity" : workerSessionsRuntime(command), runtime);
}

// ── A pane's + menu ────────────────────────────────────────────────────────
const addPane = terminalStack.slice(terminalStack.indexOf("function AddPaneMenu("), terminalStack.indexOf("</WhereLaunch>"));
assert.match(addPane, /<span>Terminal<\/span>/);
assert.match(addPane, /<span>Browser<\/span>/);
assert.match(addPane, /SESSION_LAUNCHERS\.filter/);
assert.match(addPane, /<LaunchViewSwitch/);
assert.doesNotMatch(addPane, /_LAUNCH_COMMAND|--yolo|--dangerously/);

// ── Commands: labels and group (the ids are stored keybindings: unchanged) ─
const runtimes = ["Claude", "Codex", "Grok", "Pi"];
for (const runtime of runtimes) {
  for (const [id, label] of [
    [`worker.new${runtime}`, `New ${runtime} agent pane`],
    [`worker.${runtime.toLowerCase()}Sessions`, `Open ${runtime} agent sessions…`],
  ]) {
    const escaped = id.replace(".", "\\.");
    assert.match(commands, new RegExp(`\\| "${escaped}"`), `${id} left CommandId`);
    assert.match(
      commands,
      new RegExp(`id: "${escaped}",\\s*label: "${label}",\\s*group: "Agent",`),
      `${id} reads "${label}" in the Agent group`,
    );
  }
}
assert.doesNotMatch(commands, /"Workers"/, "no Workers group next to Agent");
for (const [, label] of commands.matchAll(/label: "([^"]+)"/g)) {
  assert.doesNotMatch(label, /worker/i, `a command calls an agent a worker: "${label}"`);
}

// ── Status bar counter and the messages that point at the + menu ───────────
const statusChip = read("src/renderer/src/components/status/StatusChip.tsx");
assert.match(statusBar, /<StatusChip [^>]*workerCount=\{workerCount\}/);
assert.match(statusChip, /\$\{agents\} agent\$\{/, "the status chip counts agents");
for (const source of [statusBar, statusChip]) {
  assert.doesNotMatch(source, /"WORKERS"|\bworkers?\b(?=[^\n]*<\/span>)/, "the status bar calls agents workers");
}
assert.match(sessionResume, /reopen the conversation from Sessions\./);
assert.match(launchCommands, /find it in Sessions\./);
for (const source of [sessionResume, launchCommands]) {
  assert.doesNotMatch(source, /\+ > \w+ (?:agent|worker)/, "a message points at a removed + menu row");
}

console.log("PASS New session offers the agents and + opens a Terminal, a Browser or Usage");

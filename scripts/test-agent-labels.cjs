#!/usr/bin/env node
"use strict";

// The agents a user opens as tabs are called agents everywhere they are
// offered: the tab strip's + menu (an AGENTS section with "<Name> agent"
// rows), a pane's + menu, the command palette and keybindings, the status bar
// counter and the messages that point back at the + menu. "Worker" stays the
// word for Cora's own sub-agents inside a run, which these surfaces never show.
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
const pickerStart = tabBar.indexOf('className="spark-tabbar-picker');
assert.ok(pickerStart > 0, "the tab strip's + menu is gone from TabBar.tsx");
const picker = tabBar.slice(pickerStart, tabBar.indexOf("interface TabItemProps", pickerStart));
const sections = [...picker.matchAll(/<PickerSectionLabel label="([^"]+)" \/>/g)].map((m) => m[1]);
assert.deepEqual(sections, ["Workspace", "Agents", "Sessions"], "the + menu's sections");

const agentsBlock = picker.slice(picker.indexOf('label="Agents"'), picker.indexOf('label="Sessions"'));
const rows = [...agentsBlock.matchAll(/<PickerItem\s+label="([^"]+)"/g)].map((m) => m[1]);
assert.deepEqual(rows, ["Claude agent", "Codex agent", "Grok agent", "Pi agent"], "the + menu's agent rows");
assert.match(agentsBlock, /<AntigravityPickerRow\b/, "the Antigravity row sits in the Agents section");
const antigravityRow = tabBar.slice(tabBar.indexOf("function AntigravityPickerRow"));
assert.match(antigravityRow, /<PickerItem\s+label="Antigravity agent"/, "the Antigravity row's label");

for (const [, label] of picker.matchAll(/label="([^"]+)"/g)) {
  assert.doesNotMatch(label, /worker/i, `the + menu calls an agent a worker: "${label}"`);
}

// ── A pane's + menu ────────────────────────────────────────────────────────
const addPane = terminalStack.slice(terminalStack.indexOf("kind: AddPaneKind;"), terminalStack.indexOf('aria-label="Add terminal pane"'));
const paneRows = [...addPane.matchAll(/title: "([^"]+)",\s*hint: "([^"]+)"/g)].map((m) => [m[1], m[2]]);
assert.deepEqual(
  paneRows,
  [
    ["New shell", "default"],
    ["Claude agent", "agent"],
    ["Codex agent", "agent"],
    ["Grok agent", "agent"],
    ["Pi agent", "agent"],
  ],
  "the pane's + menu rows",
);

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
assert.match(statusBar, /\{ l: "AGENTS", v: String\(workerCount\)/);
assert.doesNotMatch(statusBar, /"WORKERS"/);
assert.match(sessionResume, /reopen the conversation from \+ > Antigravity agent\./);
assert.match(launchCommands, /pick it from \+ > Antigravity agent"/);
for (const source of [sessionResume, launchCommands]) {
  assert.doesNotMatch(source, /\+ > \w+ worker/, "a message points at a + menu row that no longer exists");
}

console.log("PASS agents opened as tabs are called agents in the + menus, commands, status bar and messages");

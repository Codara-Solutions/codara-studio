#!/usr/bin/env node
"use strict";

// The Capability Center gives a column to the agents installed on this
// computer only. While that is unknown the table is loading, a lookup that
// finds nothing keeps every column, and an entry only a missing agent holds
// keeps its row, says so, and can still be copied or removed.
//
//   node scripts/test-capability-installed-agents.cjs

const assert = require("node:assert/strict");
const path = require("node:path");
const esbuild = require("esbuild");

const ROOT = path.resolve(__dirname, "..");
const DIR = path.join(ROOT, "src", "renderer", "src", "components", "capabilities");
const file = (name) => JSON.stringify(path.join(DIR, name));
const { outputFiles } = esbuild.buildSync({
  stdin: {
    contents: `export * from ${file("model.ts")};
      export { default as McpSection } from ${file("McpSection.tsx")};
      export { default as SkillsSection } from ${file("SkillsSection.tsx")};
      export { createElement } from "react";
      export { renderToStaticMarkup } from "react-dom/server";`,
    resolveDir: ROOT,
  },
  bundle: true, platform: "node", format: "cjs", write: false, logLevel: "silent", jsx: "automatic",
  loader: { ".css": "empty" },
  alias: { "@shared": path.join(ROOT, "src", "shared") },
});
const mod = { exports: {} };
// eslint-disable-next-line no-new-func
new Function("module", "exports", "require", outputFiles[0].text)(mod, mod.exports, require);
const R = mod.exports;

const ALL = ["claude", "codex", "grok", "pi", "omp", "antigravity"];
assert.equal(R.runtimeColumns(null), null, "unknown is not the same as none");
assert.deepEqual(R.runtimeColumns([]), ALL, "a failed lookup hid every agent");
assert.deepEqual(R.runtimeColumns(["antigravity", "grok", "codex", "claude"]), ["claude", "codex", "grok", "antigravity"]);

const entry = (name, runtime, extra = {}) => ({
  id: `${runtime}:${name}`, sessionKey: `mcp:${name}`, name, runtime, scope: "user", path: `/home/u/.${runtime}/config`,
  syncable: true, canDelete: true, compatibility: "both", mcpTransport: "stdio", mcpSummary: "run", ...extra,
});
const groups = (kind, ...items) => R.groupByName(items, kind);
const INSTALLED = ["claude", "codex", "grok", "antigravity"];
const holders = (...items) => R.missingHolders(groups("mcp", ...items)[0], INSTALLED);
assert.deepEqual(holders(entry("desk", "omp")), ["omp"]);
assert.deepEqual(holders(entry("desk", "omp"), entry("desk", "pi")), ["pi", "omp"]);
assert.deepEqual(holders(entry("desk", "omp"), entry("desk", "claude")), []);
assert.deepEqual(holders(entry("desk", "omp"), entry("desk", "codara")), []);
assert.deepEqual(holders(entry("desk", "claude", { readBy: [] })), [], "an unread file of an installed agent has its own warning");

const noop = () => {};
const status = { state: "available", configPath: "/config" };
const builtin = {
  id: "codara-studio", name: "codara-studio", summary: "s", detail: "d", tools: [], autoManaged: true,
  ...Object.fromEntries(ALL.map((runtime) => [runtime, status])),
};
const shared = {
  loading: false, loadError: null, onRetry: noop, search: "", onSearch: noop, onMore: noop, busy: new Set(),
  onAdd: noop, onRemove: noop, onInstall: noop,
};
const render = (Section, kind, columns, items, extra) => {
  const list = groups(kind, ...items);
  const html = R.renderToStaticMarkup(R.createElement(Section, {
    ...shared, columns, groups: list, totalGroups: list.length, filteredTotal: list.length, ...extra,
  }));
  const head = html.match(/<div class="agent-capability-head[^>]*style="([^"]*)"[^>]*>(.*?)<\/div>/s);
  return {
    html,
    labels: [...head[2].matchAll(/<span[^>]*>(.*?)<\/span>/g)].map((match) => match[1]).filter(Boolean),
    grids: new Set([...html.matchAll(/grid-template-columns:(minmax\(0, 1fr\)[^;"]*)/g)].map((match) => match[1])),
  };
};
const mcp = (columns, items, extra) => render(R.McpSection, "mcp", columns, items, {
  builtins: [builtin], builtinsError: null, onRetryBuiltins: noop, probes: {}, sync: { phase: "idle" },
  targets: ALL.map((runtime) => ({ id: runtime, runtime, scope: "user", path: "/config", label: runtime, format: "json" })),
  importState: { phase: "idle" }, ...extra,
});

const table = mcp(INSTALLED, [entry("desk", "omp"), entry("tickets", "claude")]);
assert.deepEqual(table.labels, ["Server", "Claude", "Codex", "Grok", "Antigravity"]);
assert.equal(table.grids.size, 1, "header, built-in and rows use different grids");
assert.equal([...table.grids][0].match(/76px/g).length, 4);
assert.doesNotMatch(table.html, /Studio tools for (?:Pi|Oh My Pi)"/);
assert.doesNotMatch(table.html, /Pi loads these servers/);
assert.match(table.html, /Antigravity apply to all its sessions/);
assert.match(table.html, /Oh My Pi not installed/);
assert.match(table.html, /aria-label="Add desk to the Claude CLI"/);
assert.match(table.html, /aria-label="Actions for desk"/);

const pending = mcp(null, [entry("tickets", "claude")]);
assert.deepEqual(pending.labels, ["Server"]);
assert.match(pending.html, /Reading your CLI configs/);
assert.match(pending.html, /Checking each CLI&#x27;s config/);
assert.doesNotMatch(pending.html, /tickets|not installed/);

const skill = entry("triage", "claude", { sessionKey: "skill:triage", skillDescription: "d", readBy: ["claude", "grok", "omp"] });
const skills = render(R.SkillsSection, "skill", INSTALLED, [skill]);
assert.deepEqual(skills.labels, ["Skill", "Claude", "Codex", "Grok", "Antigravity"]);
assert.equal(skills.grids.size, 1);
assert.doesNotMatch(skills.html, /Pi/);
assert.match(render(R.SkillsSection, "skill", null, [skill]).html, /Reading the skill folders/);

console.log("PASS Capability Center shows installed agents only");

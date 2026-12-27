#!/usr/bin/env node
"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const readSource = (...args) => fs.readFileSync(...args).replace(/\r\n/g, "\n");
const root = path.join(__dirname, "..");
const rel = (...parts) => readSource(path.join(root, ...parts), "utf8");

const componentsDir = path.join(root, "src", "renderer", "src", "components");
const capabilitiesDir = path.join(componentsDir, "capabilities");
const dialog = rel("src", "renderer", "src", "components", "AgentCapabilitiesDialog.tsx");
const part = (name) => readSource(path.join(capabilitiesDir, name), "utf8");
const model = part("model.ts");
const controls = part("controls.tsx");
const mcpSection = part("McpSection.tsx");
const skillsSection = part("SkillsSection.tsx");
const serverForm = part("McpServerForm.tsx");
// Every file the dialog is made of, for assertions about the whole surface.
const source = [
  dialog,
  ...fs
    .readdirSync(capabilitiesDir)
    .filter((name) => /\.(tsx?|ts)$/.test(name))
    .sort()
    .map(part),
].join("\n");

const settings = rel("src", "renderer", "src", "components", "SettingsDialog.tsx");
const launcher = rel("src", "renderer", "src", "components", "session-search", "SessionLauncher.tsx");
const toolsButton = rel("src", "renderer", "src", "components", "chat", "composer", "CapabilitiesButton.tsx");
const app = rel("src", "renderer", "src", "App.tsx");
const commands = rel("src", "renderer", "src", "shortcuts", "commands.ts");
const styles = rel("src", "renderer", "src", "styles.css");
const preload = rel("src", "preload", "index.ts");
const agentSync = rel("src", "main", "agent-sync.ts");
const ipc = rel("src", "main", "ipc.ts");

let passed = 0;
const check = (name, fn) => {
  fn();
  passed += 1;
  console.log(`ok - ${name}`);
};

check("Tools offers only MCP servers and skills, even for an old deep link", () => {
  assert.match(model, /export type CapabilityTab = "mcp" \| "skills";/);
  assert.match(model, /\{ id: "mcp", label: "MCP servers" \}/);
  assert.match(model, /\{ id: "skills", label: "Skills" \}/);
  assert.match(dialog, /isCapabilityTab\(initialTab\) \? initialTab : "mcp"/);
  assert.doesNotMatch(source, /Legacy jobs?|legacy runner|Pi workers|Cora worker models|agentMcpCoraManagerIds|agentMcpPiWorkerIds/i);
  assert.doesNotMatch(settings, /openCapabilities\("workers"\)/);
});

check("adding, importing and editing CLI assets leave automation assignments alone", () => {
  assert.doesNotMatch(source, /applySettings\(|withPiAssignment\(|\.piMcpPreview\(|window\.spark\.settings\.save\(/);
  assert.match(dialog, /window\.spark\.agents\.importMcp\(/);
  assert.match(dialog, /editorFromDetail\(detail, copies\)/);
  assert.match(dialog, />\s*\n\s*Done\s*\n\s*<\/button>/);
});

check("unsaved drafts are confirmed before Escape, X or the nav drop them", () => {
  assert.match(dialog, /const editorDirty = serverDirty \|\| skillDirty;/);
  assert.match(dialog, /if \(editorDirty\) setConfirmLeave\(action\);/);
  assert.match(dialog, /if \(event\.key !== "Escape"\) return;[\s\S]{0,300}?current\.requestLeave\(/);
  // A click outside the dialog never leaves it: only Escape, X and Done do.
  assert.doesNotMatch(dialog, /onMouseDown=\{\(\) => requestLeave\(/);
  assert.match(dialog, /<div style=\{overlayStyle\}>/);
  assert.match(dialog, /<CloseButton onClick=\{\(\) => requestLeave\(\{ kind: "close" \}\)\} \/>/);
  assert.match(dialog, /requestLeave\(\{ kind: "tab", tab \}\);/);
  assert.match(dialog, /Discard them\?/);
});

check("the MCP and skill tables align their columns", () => {
  // Header and rows share one grid template or the columns stop aligning.
  assert.match(mcpSection, /export const MCP_GRID = /);
  assert.match(skillsSection, /export const SKILL_GRID = /);
  assert.match(mcpSection, /gridTemplateColumns: MCP_GRID/);
  assert.match(skillsSection, /gridTemplateColumns: SKILL_GRID/);
  assert.match(mcpSection, /template=\{MCP_GRID\}/);
  assert.match(skillsSection, /template=\{SKILL_GRID\}/);
  assert.match(skillsSection, /CLI_RUNTIMES\.map\(\(runtime\) => \(\s*<CliCell/);
  assert.match(model, /export const CLI_LABEL: Record<CliRuntime, string> = \{\s*\n\s*claude: "Claude CLI",/);
});

check("the built-in server keeps its row, its controls and a placeholder while loading", () => {
  assert.match(mcpSection, /Codara Studio tools/);
  assert.match(mcpSection, /Set up by you/);
  // Names wrap onto a second line rather than clipping, and badges ride the
  // wrapping meta row, never the name line.
  assert.match(
    controls,
    /export const rowNameStyle: React\.CSSProperties = \{[\s\S]*?WebkitLineClamp: 2,[\s\S]*?overflowWrap: "anywhere",/,
  );
  assert.doesNotMatch(controls, /export const rowNameStyle: React\.CSSProperties = \{[^}]*whiteSpace: "nowrap"/);
  assert.match(
    mcpSection,
    /<div style=\{rowNameStyle\} title="Codara Studio tools">\s*\n\s*Codara Studio tools\s*\n\s*<\/div>/,
  );
  assert.match(
    mcpSection,
    /<span style=\{rowScopeStyle\}>\{builtin\.name\}<\/span>\s*\n\s*<span className="spark-badge is-accent" style=\{badgeStyle\}>\s*\n\s*Built in\s*\n\s*<\/span>\s*\n\s*<span className="spark-badge" style=\{badgeStyle\} title=\{builtin\.tools\.join\(", "\)\}>/,
  );
  // Settings' footprint and grid, and the compact wrap the MCP rows switch to
  // when the pane itself, not the window, leaves the fixed columns too little.
  assert.match(styles, /\.agent-capabilities-surface \{\s*\n\s*position: relative;\s*\n\s*width: min\(1000px, calc\(100vw - 48px\)\);/);
  assert.match(styles, /container: capabilities \/ inline-size;/);
  assert.match(styles, /@container capabilities \(max-width: 760px\) \{\s*\n\s*\.agent-capability-row--runtimes \{\s*\n\s*display: flex !important;/);
});

check("the built-in and the server list use all runtime columns", () => {
  const box = { module: { exports: {} } };
  const compiled = require("esbuild").transformSync(model, { loader: "ts", format: "cjs" });
  require("node:vm").runInNewContext(compiled.code, box);
  const { CLI_RUNTIMES, CLI_LABEL, cliState, groupByName, groupItems } = box.module.exports;
  assert.deepEqual([...CLI_RUNTIMES].map((id) => CLI_LABEL[id]), ["Claude CLI", "Codex CLI", "Grok Build", "Pi", "Oh My Pi", "Antigravity"]);
  const item = { name: "tickets", runtime: "codara", scope: "user", syncable: true, compatibility: "both", mcpTransport: "stdio" };
  const group = (...copies) => groupByName(copies, "mcp")[0];
  const local = group(item);
  for (const cli of CLI_RUNTIMES) assert.equal(cliState(local, cli).kind, "ready", cli);
  for (const cli of ["pi", "omp", "antigravity"]) {
    const installed = group(item, { ...item, runtime: cli, readBy: [cli] });
    assert.equal(cliState(installed, cli).kind, "reads");
    assert.equal(groupItems(installed).length, 2);
    assert.equal(cliState(group({ ...item, scope: "workspace" }), cli).kind, "blocked");
  }
  assert.equal(cliState(group({ ...item, mcpTransport: "sse" }), "antigravity").kind, "blocked");
  assert.match(mcpSection, /CLI_RUNTIMES\.map\(\(runtime\) => \(\s*<BuiltinCliCell/);
  assert.match(mcpSection, /CLI_RUNTIMES\.map\(\(runtime\) => \(\s*<CliCell/);
  assert.match(mcpSection, /disabled=\{busy \|\| unavailable\}/);
  assert.match(dialog, /\.installAsset\(source\.id, target\)/);
});

check("ticks and copy buttons are readable without the column header", () => {
  assert.match(mcpSection, /<VisuallyHidden>\{`\$\{label\}: set up`\}<\/VisuallyHidden>/);
  assert.match(mcpSection, /aria-label=\{\x60Add \$\{group\.name\} to \$\{cliName\(runtime\)\}\x60\}/);
  assert.match(mcpSection, /\{working \? "…" : "\+"\}/);
  assert.match(mcpSection, /<RowActions name=\{group.name\}>/);
  assert.match(skillsSection, /<RowActions name=\{group.name\}>/);
  assert.doesNotMatch(mcpSection, />\s*Copy\s*</);
});

check("the section nav is a real tab list", () => {
  assert.match(dialog, /role="tablist"/);
  assert.match(dialog, /aria-orientation="horizontal"/);
  assert.match(dialog, /role="tab"/);
  assert.match(dialog, /tabIndex=\{active \? 0 : -1\}/);
  assert.match(dialog, /role="tabpanel"/);
  assert.match(dialog, /if \(event\.key === "ArrowRight"\)/);
  assert.match(dialog, /if \(event\.key === "ArrowLeft"\)/);
});

check("results and errors are reported honestly", () => {
  assert.match(model, /export type StatusTone = "ok" \| "error"/);
  assert.match(model, /export interface StatusMessage \{\s*\n\s*tone: StatusTone;/);
  assert.match(dialog, /role=\{status\?\.tone === "error" \? "alert" : "status"\}/);
  // Removing from several runtimes reports each runtime's outcome.
  assert.match(dialog, /Could not remove \$\{group\.name\} from \$\{failures\.join\("; "\)\}/);
  // A per-row result does not follow the user to an unrelated section.
  assert.match(
    dialog,
    /if \(editorBusy\) return;[\s\S]{0,300}?setStatus\(null\);\s*\n\s*setEditor\(null\);\s*\n\s*setActiveTab\(tab\);/,
  );
  // A nav click must not dismiss the form while its save is in flight, and a
  // save that fails after the form closed reports in the footer instead.
  assert.match(dialog, /if \(editorRef\.current\) setEditorError\(message\);/);
  // The MCP nav count includes the pinned built-in rows the pane renders.
  assert.match(dialog, /mcpGroups\.length \+ \(builtins\?\.length \?\? 0\)/);
});

check("lists show loading and failure instead of an empty inventory", () => {
  assert.match(dialog, /loading=\{assets === null && assetsError === null\}/);
  assert.match(dialog, /loadError=\{assets === null \? assetsError : null\}/);
  assert.match(controls, /export function ErrorRow\(/);
  assert.match(controls, /Retry/);
  // "No servers found" is only true once the read has landed.
  assert.match(mcpSection, /\) : loading \? \(\s*\n\s*<LoadingRows/);
  assert.match(skillsSection, /\) : loading \? \(\s*\n\s*<LoadingRows/);
});

check("adding a server explains where it is stored and can be tested first", () => {
  assert.match(serverForm, /Paste a config snippet/);
  assert.match(dialog, /window\.spark\.agents\.parseMcpSnippet\(text\)/);
  assert.match(serverForm, /Codara's own server list/);
  assert.match(serverForm, /Test connection/);
  assert.match(dialog, /\.probeMcp\(\{ cwd: workspaceCwd, draft:/);
  // Secrets are masked until revealed.
  assert.match(model, /export function isSecretPair\(/);
  assert.match(serverForm, /type=\{masked \? "password" : "text"\}/);
  // Editing one copy offers to update the others.
  assert.match(serverForm, /Also update the other copies/);
  assert.match(preload, /parseMcpSnippet: \(text: string\)/);
  assert.match(ipc, /"agents:parseMcpSnippet"/);
});

check("sync previews what it would copy before it writes", () => {
  assert.match(dialog, /\.sync\(\{ cwd: workspaceCwd, dryRun: true \}\)/);
  assert.match(mcpSection, /Sync Claude and Codex/);
  assert.match(agentSync, /dryRun/);
});

check("one header holds the dialog name and tabs above the matrix", () => {
  assert.match(dialog, /<header className="st-topbar agent-capabilities-header">[\s\S]*?Capability Center<\/h2>\s*<nav/);
  for (const [name, text] of [
    ["McpSection.tsx", mcpSection],
    ["SkillsSection.tsx", skillsSection],
  ]) {
    assert.doesNotMatch(text, /<SectionHead\s+detail=/, `${name} repeats the page description`);
  }
  // Rows carry no hover tint, as Settings rows do not.
  assert.doesNotMatch(styles, /\.agent-capability-row:hover/);
});

check("retired vocabulary does not come back", () => {
  assert.doesNotMatch(source, /ControlCluster/);
  assert.doesNotMatch(source, /External CLI configs/);
  assert.doesNotMatch(source, /RuntimeStrip/);
  assert.doesNotMatch(source, /external configs auto-managed/);
  assert.doesNotMatch(source, /In Claude \+ Codex/);
  assert.doesNotMatch(source, /label="Uninstall"/);
  assert.doesNotMatch(source, /"Policy"/);
  assert.doesNotMatch(source, /MCP and skills/);
});

check("results never claim a write that failed", () => {
  assert.match(dialog, /if \(saved\.length === 0\) \{\s*reportEditorProblem\(/);
  assert.match(dialog, /setStatus\(failed\.length > 0 \? failure\(text\) : ok\(text\)\);/);
  assert.match(dialog, /result\.ok && !result\.error \? ok\(parts\.join\(" "\)\) : failure\(/);
});

check("the Capability Center is reachable from New session, the command list and Settings", () => {
  assert.match(launcher, /<CapabilitiesButton launcher onOpen=.*spark:open-capabilities/);
  assert.match(toolsButton, /aria-label="MCP & skills"/);
  assert.match(commands, /\| "capabilities\.open"/);
  assert.match(commands, /id: "capabilities\.open",/);
  assert.match(app, /"capabilities\.open": \(\) => window\.dispatchEvent\(new CustomEvent\("spark:open-capabilities"\)\)/);
  assert.match(settings, /<AgentsSettings\b[^>]*\bonClose=\{onClose\}/);
  assert.match(settings, /Open Capability Center/);
  assert.match(settings, /onClose\(\);\s*\n\s*window\.dispatchEvent\(new CustomEvent\("spark:open-capabilities", \{ detail: \{ tab: "mcp" \} \}\)\);/);
});

check("no new em dashes in the redesigned files", () => {
  for (const [name, text] of [
    ["AgentCapabilitiesDialog.tsx", dialog],
    ...fs.readdirSync(capabilitiesDir).map((file) => [file, part(file)]),
    ["CapabilitiesButton.tsx", toolsButton],
  ]) {
    assert.ok(!/\u2014/.test(text), `${name} contains an em dash`);
  }
});

console.log(`PASS Capability Center UI (${passed} checks)`);

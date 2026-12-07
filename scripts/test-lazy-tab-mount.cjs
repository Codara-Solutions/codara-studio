#!/usr/bin/env node
"use strict";

// Regression test for lazy first-show mounting of hidden editor/view stacks
// and hidden plain-shell terminal tabs (src/renderer/src/tabs/lazyTabMount.ts).

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { buildSync } = require("esbuild");

const ROOT = path.resolve(__dirname, "..");
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "codara-lazy-tab-mount-"));

try {
  const bundlePath = path.join(tmpDir, "lazy-tab-mount.cjs");
  buildSync({
    entryPoints: [path.join(ROOT, "src/renderer/src/tabs/lazyTabMount.ts")],
    tsconfig: path.join(ROOT, "tsconfig.web.json"),
    bundle: true,
    platform: "node",
    format: "cjs",
    target: "node22",
    outfile: bundlePath,
    logLevel: "silent",
  });

  const {
    shouldMountLazyStack,
    shouldMountEditorTab,
    canDeferHiddenTerminalTab,
  } = require(bundlePath);

  const plainLeaf = (paneId, extra = {}) => ({ kind: "leaf", paneId, cwd: "/tmp/proj", ...extra });
  const termTab = (id, root, extra = {}) => ({
    id,
    kind: "terminal",
    title: "terminals",
    root,
    activePaneId: root.kind === "leaf" ? root.paneId : "p1",
    ...extra,
  });
  const editorTab = (id, extra = {}) => ({
    id,
    kind: "editor",
    title: "a.ts",
    path: "/tmp/proj/a.ts",
    entry: { name: "a.ts", path: "/tmp/proj/a.ts", isDir: false, ext: "ts" },
    dirty: false,
    ...extra,
  });

  // 1. shouldMountLazyStack defers hidden restored editor tabs at boot.
  const t0 = termTab("tab-t0", plainLeaf("p0"));
  const e0 = editorTab("tab-e0");
  const e1 = editorTab("tab-e1");
  const tabs = [t0, e0, e1];
  const emptyDock = new Map();

  assert.equal(shouldMountLazyStack("editor", tabs, "tab-t0", emptyDock, false), false);
  assert.equal(shouldMountLazyStack("editor", tabs, "tab-e0", emptyDock, false), true);
  assert.equal(shouldMountLazyStack("editor", tabs, "tab-t0", emptyDock, true), true);
  assert.equal(shouldMountLazyStack("editor", [t0], "tab-t0", emptyDock, true), false);

  // Docked into active terminal tab mounts immediately; docked into hidden terminal tab defers.
  const dockedIntoActive = new Map([["tab-e0", { hostTabId: "tab-t0", leafId: "dock_1" }]]);
  assert.equal(shouldMountLazyStack("editor", tabs, "tab-t0", dockedIntoActive, false), true);
  const dockedIntoHidden = new Map([["tab-e0", { hostTabId: "tab-t1", leafId: "dock_1" }]]);
  assert.equal(shouldMountLazyStack("editor", tabs, "tab-t0", dockedIntoHidden, false), false);

  // Dirty editor tab mounts immediately.
  assert.equal(shouldMountLazyStack("editor", [t0, editorTab("tab-e0", { dirty: true })], "tab-t0", emptyDock, false), true);

  // 2. shouldMountEditorTab keeps visited tabs hot and defers untouched hidden tabs.
  const visited = new Set(["tab-e0"]);
  assert.equal(shouldMountEditorTab(e1, false, null, "tab-t0", visited), false);
  assert.equal(shouldMountEditorTab(e0, false, null, "tab-t0", visited), true);
  assert.equal(shouldMountEditorTab(e1, true, null, "tab-e1", visited), true);
  assert.equal(shouldMountEditorTab(e1, false, "tab-t0", "tab-t0", visited), true);
  assert.equal(shouldMountEditorTab(editorTab("tab-e2", { dirty: true }), false, null, "tab-t0", visited), true);

  // 3. canDeferHiddenTerminalTab: only plain user shells qualify.
  assert.equal(canDeferHiddenTerminalTab(termTab("t-plain", plainLeaf("p1"))), true);
  assert.equal(
    canDeferHiddenTerminalTab(
      termTab("t-split-plain", { kind: "split", direction: "vertical", ratio: 0.5, a: plainLeaf("p1"), b: plainLeaf("p2") }),
    ),
    true,
  );

  // Every agent, worker, hibernation, dock, autorun, phone, or run-owned tab must mount eagerly.
  const eagerCases = [
    ["run-owned worker scope", termTab("t", plainLeaf("p1"), { scope: { kind: "workers", runId: "r1" } })],
    ["docked tab leaf", termTab("t", { kind: "split", direction: "vertical", ratio: 0.5, a: plainLeaf("p1"), b: { kind: "leaf", paneId: "dock_1", content: { type: "tab", tabId: "tab-e0", tabKind: "editor" } } })],
    ["worker metadata", termTab("t", plainLeaf("p1", { worker: { runId: "r1", workerTaskId: "w1", attemptId: "a1", source: "spark", state: "running" } }))],
    ["agentSession", termTab("t", plainLeaf("p1", { agentSession: { runtime: "claude", sessionId: "s1", cwd: "/tmp", capturedAt: "2026-01-01T00:00:00Z", active: true } }))],
    ["bootResume", termTab("t", plainLeaf("p1", { bootResume: true }))],
    ["autorun", termTab("t", plainLeaf("p1", { autorun: "claude" }))],
    ["hibernation", termTab("t", plainLeaf("p1", { hibernation: { runtime: "claude", sleptAt: 1000 } }))],
    ["restoreAsleep", termTab("t", plainLeaf("p1", { restoreAsleep: { runtime: "claude", sleptAt: 1000 } }))],
    ["phone origin", termTab("t", plainLeaf("p1", { origin: { kind: "phone", deviceName: "iPhone" } }))],
    ["openedBy", termTab("t", plainLeaf("p1", { openedBy: "ws-2" }))],
    ["agentOwner", termTab("t", plainLeaf("p1", { agentOwner: { kind: "pane", paneId: "owner-1" } }))],
    ["nativeClaudeProfileId", termTab("t", plainLeaf("p1", { nativeClaudeProfileId: "prof-1" }))],
    ["nativeGrokProfileId", termTab("t", plainLeaf("p1", { nativeGrokProfileId: "prof-2" }))],
  ];
  for (const [label, tab] of eagerCases) {
    assert.equal(canDeferHiddenTerminalTab(tab), false, `must not defer: ${label}`);
  }

  // 4. Verify wiring in App.tsx, EditorStack.tsx, and TerminalStack.tsx.
  const appSrc = fs.readFileSync(path.join(ROOT, "src/renderer/src/App.tsx"), "utf8");
  const edSrc = fs.readFileSync(path.join(ROOT, "src/renderer/src/tabs/EditorStack.tsx"), "utf8");
  const termSrc = fs.readFileSync(path.join(ROOT, "src/renderer/src/tabs/TerminalStack.tsx"), "utf8");
  assert.ok(appSrc.includes("shouldMountLazyStack"), "App.tsx must gate lazy stacks via shouldMountLazyStack");
  assert.ok(edSrc.includes("shouldMountEditorTab"), "EditorStack.tsx must gate hidden editors via shouldMountEditorTab");
  assert.ok(termSrc.includes("canDeferHiddenTerminalTab"), "TerminalStack.tsx must gate hidden plain shells via canDeferHiddenTerminalTab");

  console.log("PASS: lazy tab mount rules and stack wiring verified (" + eagerCases.length + " eager-mount guards)");
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}

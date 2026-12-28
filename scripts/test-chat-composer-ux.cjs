#!/usr/bin/env node
"use strict";

// Native Chat focus and shortcuts.

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const ROOT = path.resolve(__dirname, "..");
const read = (...segments) => fs.readFileSync(path.join(ROOT, ...segments), "utf8");

const composer = read("src/renderer/src/components/chat-engine/Composer.tsx");
const commands = read("src/renderer/src/shortcuts/commands.ts");
const app = read("src/renderer/src/App.tsx");

assert.match(
  read("src/renderer/src/components/chat/composer/CapabilitiesButton.tsx"),
  /title="[^"]*MCP servers[^"]*skills[^"]*"/,
);

// ── Stop ───────────────────────────────────────────────────────────────────
assert.match(commands, /\| "chat\.stop"/);
assert.match(
  commands,
  /id: "chat\.stop",\s*label: "Stop generation in Chat",\s*group: "Agent",\s*defaultChords: \[mod\("\."\)\],/,
);
// No other command may claim Mod+. by default.
assert.equal(commands.match(/mod\("\."\)/g).length, 1, "Mod+. is bound twice");
assert.match(
  app,
  /"chat\.stop": \(\) => \{[\s\S]*?pane\.activePaneId[\s\S]*?\.ce-round\.is-stop/,
);
assert.match(composer, /className="ce-round is-stop"/, "the shortcut presses this button");
assert.doesNotMatch(app, /new CustomEvent\("spark:stop-chat"\)/);

// ── OpenRouter cost in the session inspector ───────────────────────────────
const inspector = read("src/renderer/src/components/SessionInspector.tsx");
assert.match(inspector, /isOpenRouterModelId\(call\.model\)/);
assert.match(inspector, /OpenRouter USD/);

console.log("chat composer ux: ok");

#!/usr/bin/env node
"use strict";

// Native Chat focus, shortcuts and the draft prefill helper.

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const ROOT = path.resolve(__dirname, "..");
const read = (...segments) => fs.readFileSync(path.join(ROOT, ...segments), "utf8");

const composer = read("src/renderer/src/components/Terminal/PaneChatComposer.tsx");
const commands = read("src/renderer/src/shortcuts/commands.ts");
const app = read("src/renderer/src/App.tsx");

// A disabled textarea loses focus during a send.
assert.match(composer, /<textarea data-pane-chat-composer[\s\S]*?readOnly=\{sending\}/);
assert.match(composer, /working \? "Stop generation"/);
assert.match(composer, /onSubmit\(\{ kind: "stop" \}\)/);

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
  /"chat\.stop": \(\) => \{[\s\S]*?pane\.activePaneId[\s\S]*?Stop generation/,
);
assert.doesNotMatch(app, /new CustomEvent\("spark:stop-chat"\)/);

(async () => {
  const esbuild = require("esbuild");
  const out = await esbuild.build({
    entryPoints: [path.join(ROOT, "src/renderer/src/components/chat/composer/prefill-draft.ts")],
    bundle: true,
    format: "cjs",
    platform: "node",
    write: false,
    logLevel: "silent",
    tsconfig: path.join(ROOT, "tsconfig.node.json"),
  });
  const mod = { exports: {} };
  // eslint-disable-next-line no-new-func
  new Function("module", "exports", "require", out.outputFiles[0].text)(mod, mod.exports, require);
  const { prefillDraft } = mod.exports;
  // A lead-in starter runs into the draft.
  assert.equal(
    prefillDraft("  the login loop", "Investigate and fix this bug in the current project: ", { prepend: true }),
    "Investigate and fix this bug in the current project: the login loop",
  );
  // A complete starter must not glue the draft onto its last sentence.
  assert.equal(
    prefillDraft("focus on auth", "Map this project for me.", { prepend: true }),
    "Map this project for me.\n\nfocus on auth",
  );
  assert.equal(prefillDraft("   ", "Map this project for me.", { prepend: true }), "Map this project for me.");
  assert.equal(prefillDraft("draft", "restored", { replace: true }), "restored");
  assert.equal(prefillDraft("draft", "more"), "draft\nmore");
  assert.equal(prefillDraft("draft\n", "more"), "draft\nmore");
  console.log("chat composer ux: ok");
})().catch((error) => {
  console.error(error);
  process.exit(1);
});

#!/usr/bin/env node
// A slash command only counts as typed by the user when it was typed in the
// composer. Text another surface puts there (Unqueue of a queued message an
// agent sent, Undo, a worker's or the whiteboard's "Ask Cora", a paste) stays
// text when sent unchanged. Drives the pure rules in
// src/renderer/src/components/chat/composer/command-provenance.ts.
//
//   node scripts/test-composer-command-provenance.cjs

"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const esbuild = require("esbuild");

const ROOT = path.resolve(__dirname, "..");

let failures = 0;
function check(name, fn) {
  try {
    fn();
    console.log(`PASS ${name}`);
  } catch (error) {
    failures += 1;
    console.log(`FAIL ${name}: ${error.message.split("\n")[0]}`);
  }
}

function loadRules() {
  const file = path.join(ROOT, "src/renderer/src/components/chat/composer/command-provenance.ts");
  if (!fs.existsSync(file)) return null;
  const out = esbuild.buildSync({
    entryPoints: [file], bundle: true, platform: "node", format: "cjs", write: false, logLevel: "silent",
    alias: { "@shared": path.join(ROOT, "src/shared") },
  });
  const mod = { exports: {} };
  new Function("module", "exports", "require", out.outputFiles[0].text)(mod, mod.exports, require);
  return mod.exports;
}
const rules = loadRules();
const need = () => assert.ok(rules, "composer/command-provenance.ts is missing");

check("an unqueued agent /ship sent unchanged is not typed", () => {
  need();
  const recorded = rules.prefilledCommandAfter("", "/ship", null);
  assert.equal(recorded, "ship");
  assert.equal(rules.sentAsTyped(recorded, "/ship"), false);
});

check("editing the arguments keeps it untyped; removing and retyping the command makes it typed", () => {
  need();
  let recorded = rules.prefilledCommandAfter("", "/ship", null);
  recorded = rules.prefilledCommandAfterEdit(recorded, "/ship now");
  assert.equal(rules.sentAsTyped(recorded, "/ship now"), false);
  recorded = rules.prefilledCommandAfterEdit(recorded, "");
  recorded = rules.prefilledCommandAfterEdit(recorded, "/ship");
  assert.equal(rules.sentAsTyped(recorded, "/ship"), true);
});

check("text handed over below the user's own command leaves it typed", () => {
  need();
  const recorded = rules.prefilledCommandAfter("/ship", "/ship\n\nfrom the worker: run the tests", null);
  assert.equal(rules.sentAsTyped(recorded, "/ship\n\nfrom the worker: run the tests"), true);
});

check("a handover put in front of the user's draft owns the first line", () => {
  need();
  const recorded = rules.prefilledCommandAfter("fix the parser", "/ship\nfix the parser", null);
  assert.equal(rules.sentAsTyped(recorded, "/ship\nfix the parser"), false);
});

check("a message with no command is typed as before", () => {
  need();
  assert.equal(rules.sentAsTyped(rules.prefilledCommandAfter("", "Investigate this bug: ", null), "Investigate this bug: x"), true);
});

if (failures > 0) {
  console.log(`${failures} check(s) failed`);
  process.exit(1);
}
console.log("composer command provenance: all checks passed");

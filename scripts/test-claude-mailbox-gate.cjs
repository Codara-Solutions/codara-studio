#!/usr/bin/env node
"use strict";

// Which Claude Code gets the pane mailbox's hooks (src/main/claude-mailbox-gate.ts).

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const esbuild = require("esbuild");

const ROOT = path.resolve(__dirname, "..");
const BINARIES = { "/bin/claude": ["/v/333", "2.1.333"], "/old/claude": ["/v/300", "2.1.300"], "/broken/claude": ["/v/broken", null] };

function fake(version) {
  const t = { binary: "/bin/claude", reads: [], applied: [] };
  t.deps = {
    resolve: async () => t.binary,
    realpath: async (p) => BINARIES[p][0],
    version: version ?? (async (binary) => (t.reads.push(binary), BINARIES[binary][1] ?? Promise.reject(new Error("no version")))),
    apply: async (on) => void t.applied.push(on),
  };
  return t;
}

(async () => {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), "claude-mailbox-gate-test-"));
  try {
    const outfile = path.join(out, "gate.cjs");
    await esbuild.build({ entryPoints: [path.join(ROOT, "src/main/claude-mailbox-gate.ts")], outfile, bundle: true, platform: "node", format: "cjs", logLevel: "silent", alias: { "@shared": path.join(ROOT, "src/shared") } });
    const { claudeKnowsMailbox, createClaudeMailboxGate } = require(outfile);
    for (const [version, on] of [["2.1.331", true], ["2.1.333", true], ["2.2.0", true], ["2.1.330", false], ["2.1.83", false], ["2.1.331-beta.1", false], [null, false], ["x", false]]) {
      assert.equal(claudeKnowsMailbox(version), on, String(version));
    }
    console.log("ok - the mailbox from 2.1.331 on; lower, a pre-release of it or unreadable: not");
    const t = fake();
    const gate = createClaudeMailboxGate(t.deps);
    assert.deepEqual([await gate.check(), await gate.check()], [true, true]);
    assert.deepEqual(t.reads, ["/bin/claude"], "read once for that binary, never per check");
    t.binary = "/old/claude";
    assert.equal(await gate.check(), false, "an older binary: the settings of before");
    t.binary = "/broken/claude";
    assert.deepEqual([await gate.check(), await gate.check(), t.reads.length], [false, false, 3], "unreadable counts as too old, and is not read again");
    t.binary = null;
    assert.equal(await gate.check(), false, "no claude found");
    assert.deepEqual(t.applied, [true, true, false, false, false, false]);
    t.binary = "/broken/claude";
    assert.deepEqual([await gate.note("/v/broken", "2.1.340"), await gate.note("/v/broken", null), t.reads.length], [true, false, 3]);
    console.log("ok - read once per binary; older, unreadable or none: the settings of before; the update service's readings move it");
    let reading, release;
    const [read, held] = [new Promise((r) => (reading = r)), new Promise((r) => (release = r))];
    const slow = fake(async () => (reading(), await held, "2.1.333"));
    const gate2 = createClaudeMailboxGate(slow.deps);
    const first = gate2.check();
    await read;
    const second = gate2.note("/v/333", "2.1.100");
    release();
    assert.deepEqual([await first, await second, slow.applied], [true, false, [true, false]], "a later reading is applied last");
    console.log("ok - checks run one at a time, in order");
    console.log("3 passed");
  } finally {
    fs.rmSync(out, { recursive: true, force: true });
  }
})().catch((err) => {
  console.error(err);
  process.exit(1);
});

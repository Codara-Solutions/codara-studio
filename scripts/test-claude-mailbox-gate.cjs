#!/usr/bin/env node
"use strict";

// Which Claude Code gets the pane mailbox's hooks (src/main/claude-mailbox-gate.ts):
// at or above the floor, its version read once per binary, and the settings
// of before whenever the version is lower or cannot be read.

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const esbuild = require("esbuild");

const ROOT = path.resolve(__dirname, "..");

function gateWith(binaries) {
  const calls = { version: [], applied: [] };
  const state = { binary: "/home/u/.local/bin/claude" };
  return { calls, state, deps: {
    resolve: async () => state.binary,
    realpath: async (p) => binaries[p]?.real ?? p,
    version: async (binary) => {
      calls.version.push(binary);
      const v = binaries[binary]?.version;
      if (typeof v !== "string") throw new Error("no version");
      return v;
    },
    apply: async (on) => void calls.applied.push(on),
  } };
}

(async () => {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), "claude-mailbox-gate-test-"));
  try {
    const outfile = path.join(out, "gate.cjs");
    await esbuild.build({
      entryPoints: [path.join(ROOT, "src", "main", "claude-mailbox-gate.ts")],
      outfile, bundle: true, platform: "node", format: "cjs", logLevel: "silent",
      alias: { "@shared": path.join(ROOT, "src", "shared") },
    });
    const { claudeKnowsMailbox, createClaudeMailboxGate, MAILBOX_MIN_CLAUDE_VERSION } = require(outfile);

    assert.equal(MAILBOX_MIN_CLAUDE_VERSION, "2.1.331");
    for (const [version, on] of [["2.1.331", true], ["2.1.333", true], ["2.2.0", true], ["3.0.0", true], ["2.1.330", false], ["2.1.83", false], ["1.0.128", false], ["2.1.331-beta.1", false], [null, false], ["garbage", false]]) {
      assert.equal(claudeKnowsMailbox(version), on, String(version));
    }
    console.log("ok - the mailbox from 2.1.331 on; lower, a pre-release of it or unreadable: not");

    const t = gateWith({
      "/home/u/.local/bin/claude": { real: "/v/2.1.333", version: "2.1.333" },
      "/opt/old/claude": { real: "/v/2.1.300", version: "2.1.300" },
      "/opt/broken/claude": { real: "/v/broken" },
    });
    const gate = createClaudeMailboxGate(t.deps);
    assert.deepEqual([await gate.check(), await gate.check(), await gate.check()], [true, true, true]);
    assert.deepEqual(t.calls.version, ["/home/u/.local/bin/claude"], "read once for that binary, never per check");
    t.state.binary = "/opt/old/claude";
    assert.equal(await gate.check(), false, "an older binary on the path: the settings of before");
    t.state.binary = "/opt/broken/claude";
    assert.deepEqual([await gate.check(), await gate.check()], [false, false], "a version that cannot be read counts as too old");
    assert.equal(t.calls.version.length, 3, "and is not read again for that binary");
    t.state.binary = null;
    assert.equal(await gate.check(), false, "no claude found");
    assert.deepEqual(t.calls.applied, [true, true, true, false, false, false, false]);
    console.log("ok - the version is read once per binary; an older or unreadable one, or none, gets the settings of before");

    // The update service read the same binary again (after an update or a repair).
    t.state.binary = "/opt/broken/claude";
    assert.equal(await gate.note("/v/broken", "2.1.340"), true);
    assert.equal(t.calls.version.length, 3, "its reading is used, not a new one");
    assert.equal(await gate.note("/v/broken", null), false);
    console.log("ok - the update service's readings move the gate without a version run of its own");

    const slow = gateWith({ "/home/u/.local/bin/claude": { real: "/v/a", version: "2.1.333" } });
    let release;
    let reading;
    const read = new Promise((resolve) => (reading = resolve));
    const held = new Promise((resolve) => (release = resolve));
    const gate2 = createClaudeMailboxGate({ ...slow.deps, version: async () => (reading(), await held, "2.1.333") });
    const first = gate2.check();
    await read;
    const second = gate2.note("/v/a", "2.1.100");
    release();
    assert.deepEqual([await first, await second], [true, false]);
    assert.deepEqual(slow.calls.applied, [true, false], "a later reading is applied last");
    console.log("ok - checks run one at a time, in order");
    console.log("4 passed");
  } finally {
    fs.rmSync(out, { recursive: true, force: true });
  }
})().catch((err) => {
  console.error(err);
  process.exit(1);
});

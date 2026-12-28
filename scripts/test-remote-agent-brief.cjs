#!/usr/bin/env node
"use strict";

// The Catch-up brief of an agent on another machine: read over the pane's own
// connection, never typing into it, and marked old once that connection drops.

const assert = require("node:assert/strict");
const { spawn, spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const esbuild = require("esbuild");

const root = path.join(__dirname, "..");
const out = esbuild.buildSync({
  entryPoints: [path.join(root, "src/main/remote/agent-brief.ts")],
  alias: { "@shared": path.join(root, "src/shared") }, external: ["@xterm/headless"],
  bundle: true, write: false, format: "cjs", platform: "node",
});
const mod = { exports: {} };
new Function("module", "require", out.outputFiles[0].text)(mod, require);
const { readRemoteAgentBrief } = mod.exports;
const target = { paneId: "test", runtime: "codex" };
const screen = "Ready\n›\n? for shortcuts · Context 40% used";
const frame = {
  key: "c".repeat(64), usage: [100, 25], screen,
  messages: [["user", "question"], ["assistant", "password=FAKE_VALUE"]],
};

async function brief() {
  let input = 0, channel = "one", data = { ...frame };
  let during = () => {};
  const requests = [];
  const source = {
    host: "dev", name: "codara-elsewhere", createdAt: 123000, cwd: "/tmp/fake-home/demo",
    channelId: () => channel,
    async run(_program, request, valid) {
      requests.push(request);
      during();
      if (!valid()) throw new Error("channel changed");
      return { code: 0, stdout: JSON.stringify(data) };
    },
  };
  const pty = { remoteAgentSource: () => source, inputRevision: () => input };
  const read = () => readRemoteAgentBrief(pty, target);
  const first = await read();
  assert.deepEqual([first.state, first.stale, first.host], ["idle", false, "dev"]);
  assert.match(first.usage, /100 input .*25 output/);
  assert.deepEqual(first.messages.map(message => message.role), ["user", "assistant"]);
  assert.ok(!JSON.stringify(first).includes("FAKE_VALUE"));
  assert.equal(await read(), first, "two readers a moment apart share one probe");
  assert.equal(requests.length, 1);
  for (const [image, state] of [["Would you like to run this command?\n› 1. Yes, proceed", "blocked"], ["Working\n" + screen.slice(6), "working"]]) {
    data = { ...frame, screen: image };
    input++;
    const next = await read();
    assert.equal(next.state, state);
    assert.equal(!!next.question, state === "blocked");
  }
  data = { ...frame };
  input++;
  const before = await read();
  channel = null;
  const disconnected = await read();
  assert.deepEqual([disconnected.stale, disconnected.state, disconnected.updated], [true, "stalled", before.updated]);
  assert.deepEqual(disconnected.messages, before.messages, "the last brief stays readable");
  channel = "two";
  during = () => { channel = "three"; };
  assert.equal((await read()).stale, true, "an answer from an earlier connection is dropped");
  during = () => {};
  assert.equal((await read()).stale, false);
  data = { screen, key: "short" };
  input++;
  assert.equal((await read()).stale, true, "a malformed answer is not a brief");
  assert.ok(requests.every(request => !("send" in request)), "nothing is ever typed");
  assert.equal(await readRemoteAgentBrief({ ...pty, remoteAgentSource: () => undefined }, target), null, "a local pane");
  assert.equal(await readRemoteAgentBrief(pty, { ...target, runtime: "antigravity" }), null);
}

// Real private tmux and Linux process ownership with a synthetic rollout and
// a copied interpreter standing in for Codex. No user home, CLI or provider.
async function integration() {
  if (process.platform !== "linux" || ["tmux", "script", "python3"].some(name =>
    spawnSync("sh", ["-c", "command -v " + name], { env: { PATH: "/usr/bin:/bin" } }).status)) {
    console.log("SKIP isolated tmux (needs Linux, tmux, script and Python 3)");
    return;
  }
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "studio-brief-test-"));
  const env = { HOME: cwd, PATH: cwd + ":/usr/bin:/bin", SPARK_CHAT_CHANNEL: "demo", TERM: "xterm-256color", LANG: "C.UTF-8" };
  const opts = { cwd, env, encoding: "utf8", timeout: 5000 };
  const uuid = "00000000-0000-4000-8000-000000000001";
  const file = path.join(cwd, "sessions/2026/12/13/rollout-2026-12-13-" + uuid + ".jsonl");
  const event = (type, message) => ({ type: "event_msg", payload: { type, message } });
  let client;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, [{ type: "session_meta", payload: { id: uuid, cwd, source: "cli" } },
      event("user_message", "hello"), event("agent_message", "hi"), event("task_complete")].map(x => JSON.stringify(x)).join("\n") + "\n");
    fs.copyFileSync("/usr/bin/python3", path.join(cwd, "codex"));
    fs.writeFileSync(path.join(cwd, "tmux"), '#!/bin/sh\nshift 2\nexec /usr/bin/tmux -S "$HOME/test.sock" "$@"\n', { mode: 0o700 });
    fs.writeFileSync(path.join(cwd, "fake.py"), [
      "import os, tty, glob",
      "f = open(glob.glob('sessions/*/*/*/*.jsonl')[0], 'a')",
      "tty.setraw(0)",
      "os.write(1, '\\x1b[2J\\x1b[HReady\\r\\n›\\r\\n? for shortcuts · Context 40% used'.encode())",
      "while True: os.read(0, 1)",
    ].join("\n"));
    client = spawn("script", ["-qec", "exec /usr/bin/tmux -S ./test.sock -f /dev/null new-session -s codara-test './codex -IS fake.py'", "/dev/null"], opts);
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("fake agent never became ready")), 3500);
      client.stdout.on("data", chunk => {
        if (chunk.toString().includes("shortcuts")) { clearTimeout(timer); resolve(); }
      });
    });
    const source = {
      host: "test", name: "codara-test", cwd, channelId: () => "demo",
      async run(program, request, valid) {
        assert.ok(valid());
        for (const change of [{ channel: "other" }, { createdAt: 1000 }]) {
          const input = JSON.stringify({ ...request, ...change });
          assert.equal(spawnSync("python3", ["-I", "-S", "-c", program], { ...opts, input }).status, 3);
        }
        const result = spawnSync("python3", ["-I", "-S", "-c", program], { ...opts, input: JSON.stringify(request) });
        assert.equal(result.status, 0, result.stderr);
        return { code: result.status, stdout: result.stdout };
      },
    };
    const snapshot = await readRemoteAgentBrief({ remoteAgentSource: () => source, inputRevision: () => 0 }, target);
    assert.equal(snapshot.stale, false);
    assert.equal(snapshot.state, "idle");
    assert.deepEqual(snapshot.messages.map(m => m.text), ["hello", "hi"]);
  } finally {
    if (client) {
      spawnSync("/usr/bin/tmux", ["-S", "./test.sock", "kill-server"], opts);
      client.kill();
    }
    fs.rmSync(cwd, { force: true, recursive: true });
  }
}

brief().then(integration).then(() => console.log("PASS remote agent brief")).catch(error => {
  console.error(error);
  process.exitCode = 1;
});

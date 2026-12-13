"use strict";

const assert = require("node:assert/strict");
const { spawn, spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const esbuild = require("esbuild");

const root = path.join(__dirname, "..");
const out = esbuild.buildSync({
  entryPoints: [path.join(root, "src/main/remote/agent-chat.ts")],
  alias: { "@shared": path.join(root, "src/shared") }, external: ["@xterm/headless"],
  bundle: true, write: false, format: "cjs", platform: "node",
});
const mod = { exports: {} };
new Function("module", "require", out.outputFiles[0].text)(mod, require);
const { remoteChat } = mod.exports;
const target = { paneId: "test", remote: true, runtime: "codex", sessionId: null };
const screen = "Ready\n›\n? for shortcuts · Context 40% used";
const frame = {
  identity: "a".repeat(64), conversation: "b".repeat(64), key: "c".repeat(64),
  offset: 4242, usage: [100, 25], width: 80, height: 24, screen, idle: true,
  messages: [["user", "question"], ["assistant", "password=FAKE_VALUE"]],
};

async function gates() {
  let input = 0, channel = "one", data = { ...frame };
  const writes = [];
  let during = () => {};
  const source = {
    host: "dev", name: "codara-elsewhere", createdAt: 123000, cwd: "/tmp/fake-home/demo",
    channelId: () => channel,
    async run(program, req, valid) {
      assert.equal(req.name, source.name);
      assert.equal(req.createdAt, source.createdAt);
      assert.ok(!program.includes("Hi there"));
      during();
      if (!valid()) throw new Error("channel changed");
      if (req.send) {
        writes.push(req);
        channel = null;
        throw new Error("dropped");
      }
      return { code: 0, stdout: JSON.stringify(data) };
    },
  };
  const pty = { remoteChatSource: () => source, inputRevision: () => input };
  const chat = remoteChat(pty, target);
  const read = () => chat.read();
  const send = (identity, extras) => chat.send({ ...target, identity, kind: "send", text: "Hi there", ...extras });
  const first = await read();
  assert.equal(first.refusal, null);
  assert.match(first.remote.usage, /100 input .*25 output/);
  assert.ok(!JSON.stringify(first).includes("FAKE_VALUE"));
  assert.ok(first.identity);
  for (const text of ["/model", "!ls", "abc\x1b[201~", "a\tb", ""]) assert.ok(await send(first.identity, { text }));
  assert.ok(await send(first.identity, { images: [new Uint8Array(8)] }));
  input++;
  assert.ok(await send(first.identity));
  for (const [image, state] of [["Would you like to run this command?\n› 1. Yes, proceed", "blocked"],
    ["Working\n" + screen.slice(6), "working"], [screen.replace("›", "› draft"), "idle"]]) {
    data.screen = image;
    input++;
    const next = await read();
    assert.equal(next.state, state);
    assert.ok(next.refusal);
    assert.ok(await send(next.identity));
  }
  input++;
  data.screen = screen;
  const before = await read();
  channel = null;
  assert.ok(await send(before.identity));
  const disconnected = await read();
  assert.equal(disconnected.identity, null);
  assert.equal(disconnected.remote.updated, before.remote.updated);
  assert.equal(disconnected.remote.stale, true);
  channel = "two";
  during = () => { channel = "three"; };
  assert.equal((await read()).identity, null);
  during = () => {};
  const after = await read();
  assert.notEqual(after.identity, before.identity);
  assert.ok(await send(before.identity));
  assert.deepEqual(writes, []);
  assert.match(await send(after.identity), /unconfirmed/);
  channel = "four";
  assert.ok((await read()).remote.pending);
  assert.ok(await send(after.identity));
  data.received = true;
  data.conversation = "d".repeat(64);
  assert.ok((await read()).remote.pending);
  data.conversation = frame.conversation;
  const confirmed = await read();
  assert.equal(confirmed.remote.receipt, after.identity);
  assert.equal(confirmed.remote.pending, false);
  assert.equal(writes.length, 1, "a reconnect never replays input");
}

// Real private tmux and Linux process ownership with a synthetic rollout and
// a copied interpreter standing in for Codex. No user home, CLI or provider.
async function integration() {
  if (process.platform !== "linux" || ["tmux", "script", "python3"].some(name =>
    spawnSync("sh", ["-c", "command -v " + name], { env: { PATH: "/usr/bin:/bin" } }).status)) {
    console.log("SKIP isolated tmux (needs Linux, tmux, script and Python 3)");
    return;
  }
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "studio-chat-test-"));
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
      "import os, tty, json, glob",
      "f = open(glob.glob('sessions/*/*/*/*.jsonl')[0], 'a')",
      "tty.setraw(0)",
      "os.write(1, '\\x1b[2J\\x1b[HReady\\r\\n›\\r\\n? for shortcuts · Context 40% used'.encode())",
      "buf = b''",
      "while True:",
      "    buf += os.read(0, 1)",
      "    if buf.endswith(b'\\r'):",
      "        open('recorded', 'wb').write(buf)",
      "        f.write(json.dumps(dict(type='event_msg', payload=dict(type='user_message',message=buf[6:-7].decode())))+'\\n')",
      "        f.flush()",
      "        buf = b''",
    ].join("\n"));
    client = spawn("script", ["-qec", "exec /usr/bin/tmux -S ./test.sock -f /dev/null new-session -s codara-test './codex -IS fake.py'", "/dev/null"], opts);
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("fake agent never became ready")), 3500);
      client.stdout.on("data", chunk => {
        if (chunk.toString().includes("shortcuts")) { clearTimeout(timer); resolve(); }
      });
    });
    let sent;
    const source = {
      host: "test", name: "codara-test", cwd, channelId: () => "demo",
      async run(program, request, valid) {
        assert.ok(valid());
        if (request.send) {
          sent = request;
          for (const change of [{ channel: "other" }, { key: "stale" }, { createdAt: 1000 }]) {
            const input = JSON.stringify({ ...request, ...change });
            assert.equal(spawnSync("python3", ["-I", "-S", "-c", program], { ...opts, input }).status, 3);
          }
          assert.ok(!fs.existsSync(path.join(cwd, "recorded")));
        }
        const result = spawnSync("python3", ["-I", "-S", "-c", program], { ...opts, input: JSON.stringify(request) });
        assert.equal(result.status, 0, result.stderr);
        return { code: result.status, stdout: result.stdout };
      },
    };
    const chat = remoteChat({ remoteChatSource: () => source, inputRevision: () => 0 }, target);
    const snapshot = await chat.read();
    assert.equal(snapshot.refusal, null);
    assert.deepEqual(snapshot.messages.map(m => m.text), ["hello", "hi"]);
    const text = "Hi there 🧪 " + "'; $HOME";
    assert.equal(await chat.send({ ...target, identity: snapshot.identity, kind: "send", text }), null);
    const next = await chat.read();
    assert.equal(next.remote.receipt, snapshot.identity);
    assert.equal(fs.readFileSync(path.join(cwd, "recorded"), "utf8"), "\x1b[200~" + text + "\x1b[201~\r");
    assert.ok(sent);
  } finally {
    if (client) {
      spawnSync("/usr/bin/tmux", ["-S", "./test.sock", "kill-server"], opts);
      client.kill();
    }
    fs.rmSync(cwd, { force: true, recursive: true });
  }
}

gates().then(integration).then(() => console.log("remote-chat: ok")).catch(error => {
  console.error(error);
  process.exitCode = 1;
});

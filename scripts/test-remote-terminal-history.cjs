#!/usr/bin/env node
"use strict";

// Run the actual guest commands under a private HOME and tmux socket directory.
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const esbuild = require("esbuild");

async function main() {
  if (process.platform === "win32") return;
  const bundle = await esbuild.build({
    entryPoints: ["src/main/remote/terminal-history.ts"],
    bundle: true, write: false, platform: "node", format: "cjs", tsconfig: "tsconfig.node.json",
    external: ["./connections"],
  });
  const mod = { exports: {} };
  const shQuote = (v) => "'" + v.replace(/'/g, "'\\''") + "'";
  new Function("module", "exports", "require", bundle.outputFiles[0].text)(
    mod, mod.exports, (name) => name === "./connections" ? { shQuote } : require(name),
  );
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ssh-history-"));
  const env = { HOME: home, TMUX_TMPDIR: home, PATH: process.env.PATH, LC_ALL: "C" };
  const ws = { id: "ws-1", cwd: "ssh://one/project", remote: { hostId: "one" } };
  let calls = 0;
  let truncate = false;
  const conn = {
    host: { id: "one", host: "example.test", port: 22, username: "user" },
    verifiedHostKey: "test-key",
    async exec(command, options) {
      calls++;
      assert.ok(options.quiet && options.stillAttached());
      assert.ok(!command.includes("HISTORY_MARK"));
      const input = truncate ? options.stdin.slice(0, -2) : options.stdin;
      const result = spawnSync("sh", ["-c", command], { env, input, encoding: "utf8", timeout: 5000 });
      return { code: result.status, stdout: result.stdout };
    },
  };
  const open = (extra = {}) => mod.exports.guestHistory({
    conn, paneId: "test", cwd: ws.cwd, workspace: () => ws, cols: 80, rows: 24, ...extra,
  });
  const tmux = (...args) => spawnSync("tmux", ["-L", "codara", "-f", "/dev/null", ...args], { env, encoding: "utf8", timeout: 5000 });
  let started = false;
  try {
    const pane = open();
    pane.record("disabled");
    await pane.flush();
    assert.equal(await pane.restore(), "");
    assert.equal(calls, 0);
    ws.remote.guestHistory = true;
    pane.record("HISTORY_MARK\r\n\x1b]52;c;ZmFrZQ==\x07\x1b[6n");
    await pane.flush();
    const reopened = open();
    const text = await reopened.restore();
    assert.match(text, /HISTORY_MARK/);
    assert.doesNotMatch(text, /disabled|ZmFrZQ|6n/);
    reopened.record("\x1b[H\x1b[2JSECOND\r\n");
    await reopened.flush();
    assert.match(await open().restore(), /HISTORY_MARK[\s\S]+SECOND/);
    const dir = path.join(home, ".codara-terminal-history");
    assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
    const file = path.join(dir, fs.readdirSync(dir)[0]);
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    const original = fs.readFileSync(file, "utf8");
    truncate = true;
    pane.record("new");
    await pane.flush();
    truncate = false;
    assert.equal(fs.readFileSync(file, "utf8"), original);
    assert.equal(await open({ paneId: "other" }).restore(), "");
    assert.equal(await open({ workspace: () => ({ ...ws, id: "other" }) }).restore(), "");
    assert.equal(open({ cwd: "ssh://one/project/../project-other" }), undefined);
    assert.equal(open({ cwd: "ssh://two/project" }), undefined);
    assert.equal(open({ attachment: { name: "codara-x", hostId: "two", createdAt: 1000 } }), undefined);
    conn.verifiedHostKey = "replacement";
    assert.equal(await pane.restore(), "");
    assert.equal(await open().restore(), "");
    conn.verifiedHostKey = "test-key";
    fs.writeFileSync(file, original.replace(/"key":"\w+"/, '"key":"different"'));
    assert.equal(await open().restore(), "");
    ws.remote.guestHistory = false;
    await pane.flush();
    assert.equal(await pane.restore(), "");
    console.log("ok: opt-in, private atomic snapshot, safe replay, host, workspace and pane isolation");
    if (tmux("-V").status !== 0) return;
    ws.remote.guestHistory = true;
    const start = () => tmux("new-session", "-d", "-s", "codara-test", "-y", "5", "exec sh");
    const result = start();
    assert.equal(result.status, 0, result.stderr);
    started = true;
    const agent = open({ agentPane: true });
    const tag = tmux("set-option", "-t", "=codara-test:", "@codara-history-channel", agent.token);
    assert.equal(tag.status, 0, tag.stderr);
    agent.record("before drop");
    await agent.flush();
    tmux("send-keys", "-t", "=codara-test:", "echo OFFLINE_MARK; seq 30; tmux wait-for -S printed", "Enter");
    tmux("wait-for", "printed");
    assert.match(await agent.restore(true), /OFFLINE_MARK/);
    assert.equal(await agent.restore(true), "");
    assert.match(await open({ agentPane: true }).restore(), /OFFLINE_MARK/);
    const savedOutput = () => {
      const saved = fs.readdirSync(dir).map((name) => fs.readFileSync(path.join(dir, name), "utf8"))
        .filter((content) => content.startsWith("codara-test "));
      assert.equal(saved.length, 1);
      const record = JSON.parse(saved[0].split("\n")[1]);
      return { cols: record.cols, text: Buffer.from(record.raw, "base64").toString() };
    };
    const printPaused = (mark) => {
      ws.remote.guestHistory = false;
      tmux("send-keys", "-t", "=codara-test:", `echo ${mark}; seq 30; echo ${mark}; tmux wait-for -S ${mark}`, "Enter");
      assert.equal(tmux("wait-for", mark).status, 0);
      ws.remote.guestHistory = true;
    };
    // Attaching makes tmux draw the whole screen again, as fresh output.
    const redraw = () => tmux("capture-pane", "-p", "-t", "=codara-test:").stdout;
    printPaused("PAUSED_REOPEN");
    const resumed = open({ agentPane: true, cols: 91 });
    assert.equal(tmux("set-option", "-t", "=codara-test:", "@codara-history-channel", resumed.token).status, 0);
    assert.match(await resumed.restore(), /PAUSED_REOPEN/);
    resumed.record("after reopening");
    await resumed.flush();
    assert.equal(savedOutput().cols, 91);
    assert.doesNotMatch(savedOutput().text, /PAUSED/, "a replay must not be saved");
    printPaused("PAUSED_RECONNECT");
    assert.match(await resumed.restore(true), /PAUSED_RECONNECT/);
    assert.match(redraw(), /PAUSED_RECONNECT/);
    resumed.record(redraw());
    await resumed.flush();
    assert.doesNotMatch(savedOutput().text, /PAUSED/, "a reconnect redraw must not be saved");
    assert.match(await open({ agentPane: true }).restore(), /PAUSED_REOPEN[\s\S]+PAUSED_RECONNECT/);
    console.log("ok: tmux output printed while saving was off is shown but never saved");
    // An agent without a usable tmux has no other copy of its output.
    const oldTmux = path.join(home, "old-tmux");
    fs.mkdirSync(oldTmux);
    fs.writeFileSync(path.join(oldTmux, "tmux"), "#!/bin/sh\necho 'tmux 1.8'\n", { mode: 0o755 });
    env.PATH = `${oldTmux}:${process.env.PATH}`;
    const direct = open({ agentPane: true, paneId: "direct" });
    direct.record("DIRECT_MARK\r\n");
    await direct.flush();
    const directAgain = open({ agentPane: true, paneId: "direct" });
    assert.match(await directAgain.restore(), /DIRECT_MARK/);
    directAgain.record("DIRECT_NEXT\r\n");
    await directAgain.flush();
    assert.match(await open({ agentPane: true, paneId: "direct" }).restore(), /DIRECT_MARK[\s\S]+DIRECT_NEXT/);
    env.PATH = process.env.PATH;
    console.log("ok: an agent without tmux keeps its saved output across restarts");
    const late = open({ agentPane: true });
    late.record("unflushed before replacement");
    tmux("kill-session", "-t", "=codara-test");
    assert.equal(start().status, 0);
    await late.flush();
    agent.record("pending output");
    await agent.flush();
    assert.equal(await open({ agentPane: true }).restore(), "");
    assert.equal(await agent.restore(true), "");
    console.log("ok: guest tmux output during disconnect, reused session name refused");
  } finally {
    if (started) tmux("kill-server");
    fs.rmSync(home, { recursive: true, force: true });
  }
}

main().catch((err) => { console.error(err); process.exitCode = 1; });

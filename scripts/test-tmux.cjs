#!/usr/bin/env node
"use strict";

const assert = require("node:assert/strict");
const { execFileSync, spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const esbuild = require("esbuild");

const ROOT = path.resolve(__dirname, "..");
// Short: the path of a socket has a small limit on macOS.
const TMP = fs.mkdtempSync(path.join(fs.existsSync("/tmp") ? "/tmp" : os.tmpdir(), "cdr-tmux-"));
// The default server of this folder, never the user's own.
process.env.TMUX_TMPDIR = TMP;
delete process.env.TMUX;
delete process.env.TMUX_PANE;

const installed = process.platform !== "win32" && spawnSync("tmux", ["-V"]).status === 0;
const tmux = (...args) => execFileSync("tmux", ["-f", "/dev/null", ...args], { encoding: "utf8" }).trim();

const stubs = {
  name: "tmux-stubs",
  setup(build) {
    build.onResolve({ filter: /binary-resolver$/ }, (args) => ({ path: args.path, namespace: "stub" }));
    build.onLoad({ filter: /.*/, namespace: "stub" }, () => ({
      contents: `import { execFileSync } from "node:child_process";
           export async function findBinaryOutsideNpm() {
             try { return { path: execFileSync("which", ["tmux"], { encoding: "utf8" }).trim(), onPath: true }; } catch { return null; }
           }`,
      loader: "js",
      resolveDir: ROOT,
    }));
  },
};

async function until(read, label) {
  for (let i = 0; i < 100; i += 1) {
    const value = await read();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.fail(`${label} timed out`);
}

async function main() {
  const outfile = path.join(TMP, "tmux.cjs");
  await esbuild.build({
    stdin: { contents: 'export * from "./src/main/tmux"; export * from "./src/shared/tmux";', resolveDir: ROOT, loader: "ts" },
    bundle: true, platform: "node", format: "cjs", outfile, logLevel: "silent",
    alias: { "@shared": path.join(ROOT, "src", "shared") }, plugins: [stubs],
  });
  const mod = require(outfile);

  assert.deepEqual(mod.savedTmuxTarget({ session: "work", other: 1 }), { session: "work" });
  assert.deepEqual(mod.savedTmuxTarget({ session: "a", socket: "/tmp/s" }), { session: "a", socket: "/tmp/s" });
  for (const bad of [null, "work", {}, { session: "" }, { session: "a\nb" }, { session: "a", socket: "s" }, { session: "a", socket: 3 }]) {
    assert.equal(mod.savedTmuxTarget(bad), null, JSON.stringify(bad));
  }
  assert.deepEqual(mod.tmuxServerArgs("tmux attach -t work"), []);
  assert.deepEqual(mod.tmuxServerArgs("/opt/homebrew/bin/tmux -u -T usstyle,hyperlinks -S /tmp/s attach -L no"), ["-S", "/tmp/s"]);
  assert.deepEqual(mod.tmuxServerArgs("tmux -Lmine -f x.conf new"), ["-L", "mine"]);
  assert.equal(mod.tmuxServerArgs("vim tmux"), null);
  console.log("PASS saved targets and command lines are read strictly");

  if (!installed) {
    assert.deepEqual(await mod.tmuxSessions(), []);
    assert.equal(await mod.tmuxAttachCommand({ session: "work" }), null);
    console.log("SKIP tmux is not installed: no sessions, nothing to attach to");
    return;
  }

  assert.deepEqual(await mod.tmuxSessions(), []);
  assert.equal(fs.readdirSync(TMP).some((name) => name.startsWith("tmux-") && fs.readdirSync(path.join(TMP, name)).length > 0), false,
    "asking for sessions starts no server");
  tmux("new-session", "-d", "-s", "it's work", "sleep 300");
  tmux("new-session", "-d", "-s", "other", "sleep 300");
  tmux("new-window", "-t", "other", "sleep 300");
  const sessions = await mod.tmuxSessions();
  assert.deepEqual(sessions.map(({ name, windows, attached }) => [name, windows, attached]), [["it's work", 1, false], ["other", 2, false]]);
  assert.equal(await mod.tmuxAttachCommand({ session: "oth" }), null, "a prefix is another session");
  assert.equal(await mod.tmuxAttachCommand({ session: "other" }), sessions[1].command);
  console.log("PASS sessions are listed and only an exact name attaches");

  // A second server gives the client a terminal; its shell runs the command as a pane's would.
  execFileSync("tmux", ["-L", "terminal", "-f", "/dev/null", "new-session", "-d", `unset TMUX TMUX_PANE; ${sessions[0].command}`]);
  try {
    const pid = Number(await until(() => tmux("list-clients", "-F", "#{client_pid}"), "attach"));
    const command = execFileSync("ps", ["-o", "args=", "-p", String(pid)], { encoding: "utf8" }).trim();
    const view = await mod.tmuxClientView(pid, command);
    const shown = Number(tmux("list-panes", "-t", "it's work", "-F", "#{pane_pid}"));
    assert.deepEqual(view, { target: { session: "it's work" }, visiblePids: [shown], hiddenPids: [] });
    assert.match(tmux("list-clients", "-F", "#{client_termfeatures}"), /usstyle/);
    const socket = tmux("display-message", "-p", "#{socket_path}");
    const [pane, away] = ["it's work", "other"].map((name) => tmux("list-panes", "-t", name, "-F", "#{pane_id}").split("\n")[0]);
    assert.deepEqual(await mod.tmuxPaneClients(`${socket},1,0`, pane), [pid]);
    assert.deepEqual(await mod.tmuxPaneClients(`${socket},1,0`, away), []);
    assert.equal(await mod.tmuxPaneClients("/nowhere,1,0", pane), null);
    assert.equal(await mod.tmuxClientView(process.pid, "node"), null);
    assert.equal((await mod.tmuxSessions())[0].attached, true);
    process.kill(pid, "SIGHUP");
    await until(() => !tmux("list-clients"), "detach");
    assert.equal((await mod.tmuxSessions()).length, 2, "the session outlives its client");
    console.log("PASS a client shows its session, and losing it ends nothing");
  } finally {
    spawnSync("tmux", ["-L", "terminal", "kill-server"]);
  }
}

main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(() => {
    if (installed) spawnSync("tmux", ["kill-server"]);
    fs.rmSync(TMP, { recursive: true, force: true });
  });

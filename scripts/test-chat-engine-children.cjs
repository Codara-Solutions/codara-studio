#!/usr/bin/env node
"use strict";

// What a crashed agent leaves running (src/main/chat-engine/engine-children.ts),
// with real processes: the command it was running is ended, together with what
// that command starts later; a daemon that had already left its tree is not.
//
//   node scripts/test-chat-engine-children.cjs

const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { build } = require("esbuild");

const ROOT = path.resolve(__dirname, "..");
const OUT = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "codara-chat-children-"));
const started = [];
process.on("exit", () => {
  for (const pid of started) try { process.kill(pid, "SIGKILL"); } catch { /* gone */ }
  fs.rmSync(OUT, { recursive: true, force: true });
});

const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
async function until(what, test, ms = 10_000) {
  for (const end = Date.now() + ms; ; await new Promise((resolve) => setTimeout(resolve, 20))) {
    const value = test();
    if (value) return value;
    assert.ok(Date.now() < end, `timed out waiting for ${what}`);
  }
}

// The agent starts a command in a group of its own, and a daemon through a
// shell that ends at once. The command ignores a polite end.
const AGENT = `
  const { spawn } = require("node:child_process");
  const command = spawn(process.execPath, ["-e", "process.on('SIGTERM', () => {}); console.log('up'); setInterval(() => {}, 1000)"], { detached: true, stdio: ["ignore", "pipe", "ignore"] });
  const shell = spawn("sh", ["-c", "sleep 60 >/dev/null 2>&1 & echo $!"], { detached: true, stdio: ["ignore", "pipe", "ignore"] });
  const first = (from, event) => new Promise((resolve) => from.once(event, resolve));
  Promise.all([first(shell.stdout, "data"), first(command.stdout, "data"), first(shell, "exit")]).then(([daemon]) => console.log(command.pid + " " + Number(daemon)));
  setInterval(() => {}, 1000);
`;

async function main() {
  if (process.platform === "win32") return console.log("SKIP: Windows ends a process tree by itself");
  const outfile = path.join(OUT, "children.cjs");
  await build({ entryPoints: [path.join(ROOT, "src/main/chat-engine/engine-children.ts")], outfile, bundle: true, platform: "node", format: "cjs", logLevel: "error" });
  const { AgentChildren } = require(outfile);

  const run = async () => {
    const agent = spawn(process.execPath, ["-e", AGENT], { stdio: ["ignore", "pipe", "inherit"] });
    let said = "";
    agent.stdout.on("data", (chunk) => { said += chunk; });
    const [command, daemon] = (await until("the agent", () => /^\d+ \d+\n/.test(said) && said)).trim().split(" ").map(Number);
    started.push(agent.pid, command, daemon);
    const exited = new Promise((resolve) => agent.once("exit", resolve));
    return { agent, command, daemon, exited };
  };

  let running = true;
  let { agent, command, daemon, exited } = await run();
  let children = new AgentChildren(() => agent.pid, () => running);
  children.watch();
  await until("a look", () => children.seen.some(({ pid }) => pid === command));
  assert.ok(!children.seen.some(({ pid }) => pid === daemon));
  agent.kill("SIGKILL");
  await exited;
  assert.ok(alive(command), "a crash alone leaves it running");
  children.finish(true);
  await children.ended;
  await until("the command to end", () => !alive(command), 1_000);
  assert.ok(alive(daemon));
  console.log("PASS a crash ends the command the agent was running, not a daemon");

  ({ agent, command, daemon, exited } = await run());
  children = new AgentChildren(() => agent.pid, () => running);
  children.watch();
  await until("a look", () => children.seen.length > 0);
  running = false;
  await until("the looks to stop", () => !children.timer && !children.looking);
  children.finish(false);
  children.watch();
  await children.ended;
  assert.ok(!children.timer && alive(command), "an agent that ended by itself is its driver's to clean up");
  console.log("PASS nothing is looked for once nothing runs, and a normal end is left to the driver");
}

main().then(() => process.exit(0), (error) => {
  console.error(error);
  process.exit(1);
});

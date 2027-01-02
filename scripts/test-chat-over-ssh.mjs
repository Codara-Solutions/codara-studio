#!/usr/bin/env node
// An agent on an SSH machine in Chat (src/main/remote/agent-machine.ts). `sh`
// stands in for the machine: each command runs as sshd would run it.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { Duplex } from "node:stream";
import { fileURLToPath } from "node:url";
import { alive, Chat, drivers, folder, until } from "./chat-driver-lab.mjs";

const { MachineTranscripts, piDriver, SshMachine } = drivers;

if (process.platform === "win32") {
  console.log("skip - needs a POSIX shell");
  process.exit(0);
}

const home = folder("there");
const work = path.join(home, "it's work");
mkdirSync(work);
const log = path.join(home, "log");
writeFileSync(log, "");
const fake = path.join(path.dirname(fileURLToPath(import.meta.url)), "chat-driver-fake-pi.mjs");
mkdirSync(path.join(home, ".local", "bin"), { recursive: true });
const binary = path.join(home, ".local", "bin", "pi");
// It starts something of its own, which outlives it unless it is ended too.
writeFileSync(binary, `#!/bin/sh\ncase "$*" in *--version*) ;; *) (trap "" HUP; exec sleep 600) >/dev/null 2>&1 & echo $! >> "${home}/children" ;; esac\n"${process.execPath}" "${fake}" "$@"\n`);
chmodSync(binary, 0o755);
writeFileSync(path.join(home, ".profile"), `echo "loud profile"\nexport FAKE_LOG="${log}"\nexport CLAUDE_CONFIG_DIR="${home}/moved"\nexport LC_ALL=xx_XX.UTF-8\n`);

// Most servers give their users bash, which treats an agent's streams in its own way.
const shell = existsSync("/bin/bash") ? "/bin/bash" : "/bin/sh";
const open = new Set();
// The server's process over the command may be another user's, which refuses every signal.
let foreign = false;
async function connection(command, opened) {
  if (foreign) command = command.replaceAll('kill -0 "$PPID"', "false");
  // As sshd does, a process of its own stands over the command, and goes with the connection.
  const sshd = `const c = require("child_process").spawn("sh", ["-c", process.argv[1]], { detached: true, stdio: "inherit" });
    c.on("exit", (code, signal) => signal ? process.kill(process.pid, signal) : process.exit(code));`;
  const child = spawn(process.execPath, ["-e", sshd, command], { env: { PATH: "/usr/bin:/bin", HOME: home, SHELL: shell } });
  const channel = new Duplex({
    read() {}, write: (chunk, _encoding, done) => { child.stdin.write(chunk, () => done()); }, final: (done) => { child.stdin.end(done); },
  });
  let dropped = false;
  child.stdin.on("error", () => undefined);
  channel.stderr = child.stderr;
  channel.push("Welcome to the machine\n");
  child.stdout.on("data", (chunk) => { if (!dropped) channel.push(chunk); });
  channel.close = () => { child.kill("SIGKILL"); };
  channel.drop = () => { dropped = true; child.kill("SIGKILL"); channel.push(null); channel.destroy(); };
  child.on("close", (code, signal) => {
    open.delete(channel);
    if (dropped) return;
    channel.emit("exit", code, signal?.slice(3));
    channel.push(null);
    channel.destroy();
  });
  open.add(channel);
  opened(channel);
}
const started = () => readFileSync(log, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line)).filter((entry) => entry.start);
const children = () => readFileSync(path.join(home, "children"), "utf8").trim().split("\n").map(Number);

try {
  const machine = new SshMachine("testhost", { command: connection });
  assert.equal(await piDriver.unsupported("pi", {}, machine), null);

  const options = { binary: "pi", cwd: work, env: {}, machine };
  let chat = await Chat.open(piDriver, options);
  const { start, gate } = started()[0];
  assert.equal(gate, true, "the permission extension is on the machine");
  const sent = await chat.send("hello", { files: [path.join(work, "a b")] });
  assert.equal(await sent.ended(), "done");
  assert.equal(chat.of("assistant").at(-1).text, "Hello\u2028you");
  const { pid } = started()[0];
  await chat.session.close();
  await until(() => !alive(pid), "the agent to be gone");
  await until(() => children().every((child) => !alive(child)), "what the agent started to be gone");
  assert.ok(!existsSync(start.at(-1)), "the extension is removed there");
  assert.equal(machine.lost, false);

  const moved = path.join(home, "moved", "projects", "work");
  mkdirSync(moved, { recursive: true });
  writeFileSync(path.join(moved, "talk.jsonl"), "{}\n");
  const transcripts = new MachineTranscripts(machine);
  const copy = await transcripts.fetch("talk");
  assert.equal(readFileSync(copy, "utf8"), "{}\n", "found where the shell files there put Claude's folder");
  await transcripts.remove();
  assert.ok(!existsSync(copy));

  chat = await Chat.open(piDriver, options);
  process.kill(started().at(-1).pid, "SIGKILL");
  await until(() => chat.exits.length, "the chat to see the crash");
  await until(() => children().every((child) => !alive(child)), "what a crashed agent started to be gone", 20_000);
  assert.equal(machine.lost, false);

  foreign = true;
  await Chat.open(piDriver, options);
  foreign = false;
  const apart = started().at(-1).pid;
  // Longer than the watcher waits before it ends an agent it thinks is cut off.
  await new Promise((resolve) => setTimeout(resolve, 9_000));
  assert.ok(alive(apart), "a server process of another user is not a lost connection");

  chat = await Chat.open(piDriver, options);
  for (const channel of open) channel.drop();
  await until(() => chat.exits.length, "the chat to end with the connection");
  assert.equal(machine.lost, true, "the chat can say that the connection went, not the agent");
  await until(() => [...children(), apart, started().at(-1).pid].every((left) => !alive(left)), "the machine to end what the connection left", 20_000);
  console.log("chat over ssh: all passed");
} finally {
  await Chat.closeAll();
}

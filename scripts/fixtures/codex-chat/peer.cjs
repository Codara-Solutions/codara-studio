#!/usr/bin/env node
// Stands where the codex binary does. With CODEX_CHAT_RECORD it passes the real
// one through and writes both directions down; with CODEX_CHAT_REPLAY it plays
// such a file back and checks that the driver still says the same things.
const { spawn } = require("node:child_process");
const { appendFileSync, readFileSync, realpathSync } = require("node:fs");
const { isDeepStrictEqual } = require("node:util");
const readline = require("node:readline");

const { CODEX_CHAT_RECORD: record, CODEX_CHAT_REPLAY: replay, CODEX_CHAT_BINARY: binary } = process.env;

if (record) {
  const child = spawn(binary, process.argv.slice(2), { stdio: ["pipe", "pipe", "inherit"] });
  const tap = (from, to, key) => readline.createInterface({ input: from }).on("line", line => {
    appendFileSync(record, `{"${key}":${line}}\n`);
    to.write(`${line}\n`);
  });
  tap(process.stdin, child.stdin, "out").on("close", () => child.stdin.end());
  tap(child.stdout, process.stdout, "in");
  child.on("exit", code => process.exit(code ?? 1));
} else {
  const local = value => value.replaceAll("{{CWD}}", realpathSync(process.cwd())).replaceAll("{{HOME}}", process.env.CODEX_HOME);
  const steps = readFileSync(replay, "utf8").trim().split("\n").map(line => JSON.parse(local(line)));
  const received = [];
  // Ids the driver draws at random are only the same within one run.
  const renamed = new Map();
  const rename = frame => [...renamed].reduce((text, [from, to]) => text.replaceAll(from, to), JSON.stringify(frame));
  let next = 0;
  const fail = reason => {
    process.stderr.write(`replay ${replay}: ${reason}\n`);
    appendFileSync(process.env.CODEX_CHAT_FAILURE, `${reason}\n`);
    process.exit(1);
  };
  const advance = () => {
    for (; next < steps.length; next++) {
      const { in: inbound, out: expected, killed } = steps[next];
      if (killed) return process.kill(process.pid, "SIGKILL");
      if (inbound) {
        process.stdout.write(`${rename(inbound)}\n`);
        continue;
      }
      const index = received.findIndex(frame => frame.method === expected.method && (expected.method ? true : frame.id === expected.id));
      if (index < 0) return;
      const [frame] = received.splice(index, 1);
      const [was, is] = [expected.params?.clientUserMessageId, frame.params?.clientUserMessageId];
      if (was && is && was !== is) renamed.set(was, is);
      if (expected.id !== frame.id) fail(`request ids diverged at ${expected.method}`);
      if (!isDeepStrictEqual(JSON.parse(rename(expected)), frame)) fail(`expected ${rename(expected).slice(0, 1500)}\ngot ${JSON.stringify(frame).slice(0, 1500)}`);
    }
    if (received.length > 0) fail(`unexpected ${JSON.stringify(received[0]).slice(0, 500)}`);
  };
  readline.createInterface({ input: process.stdin }).on("line", line => {
    received.push(JSON.parse(line));
    advance();
  }).on("close", () => {
    if (next < steps.length && steps.slice(next).some(step => step.out)) fail(`the driver never sent ${JSON.stringify(steps[next].out).slice(0, 500)}`);
    process.exit(0);
  });
  advance();
}

// test-runner: heavy
"use strict";

// Real terminal input drives Pi. Only the inner Claude binary is a fixture.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");

async function main() {
  if (process.platform === "win32") return;
  const pty = require("node-pty");
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "pi-claude-"));
  const file = path.join(home, "invocations");
  const root = path.resolve(__dirname, "..");
  const pi = process.env.CODARA_TEST_PI_CLI;
  const entry = path.join(root, "node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js");
  fs.writeFileSync(path.join(home, "claude"), [
    "#!/bin/sh",
    'printf "%s\\n" "launch [$*]" >> "$HOME/invocations"',
    "echo ENTERED_CLAUDE",
  ].join("\n"), { mode: 0o700 });
  const flags = ["--no-session", "-ne", "--no-tools", "--no-mcp", "--no-context-files", "--no-skills",
    "--extension", path.join(root, "resources/pi-cora/studio.ts")];
  const proc = pty.spawn(pi || process.execPath, pi ? flags : [entry, ...flags], {
    cwd: home, cols: 120, rows: 35, env: {
      HOME: home, SPARK_HOME_DIR: home, TERM: "xterm-256color", LANG: "C.UTF-8",
      PATH: [home, path.dirname(pi || process.execPath), "/usr/bin", "/bin"].join(":"),
      PI_OFFLINE: "1", PI_CODING_AGENT_DIR: path.join(home, "pi"),
    },
  });
  const exit = new Promise((resolve) => proc.onExit(resolve));
  let output = "";
  let check;
  const seen = (pattern) => new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error("Waiting for " + pattern + "\n" + output.slice(-550))), 12000);
    check = () => {
      if (!pattern.test(output)) return;
      clearTimeout(timeout);
      check = undefined;
      output = "";
      resolve();
    };
    check();
  });
  proc.onData((data) => {
    output += data.replace(/\x1b\[[\d;?]*[a-zA-Z]/g, "");
    check?.();
  });
  try {
    await seen(/pi v|Pi v|\/help|No model|ctrl\+/i);
    for (const command of ["/claude", "/claude resume"]) {
      proc.write(command + "\r");
      await seen(/ENTERED_CLAUDE/);
      await seen(/ctrl\+|No model|\/help|tokens|pi v/i);
    }
    assert.equal(fs.readFileSync(file, "utf8"), "launch []\nlaunch [--resume]\n");
    console.log("Pi started Claude Code twice and regained the terminal after both exits.");
  } finally {
    proc.kill();
    await exit;
    fs.rmSync(home, { recursive: true, force: true });
  }
}
main().catch((error) => { console.error(error); process.exitCode = 1; });

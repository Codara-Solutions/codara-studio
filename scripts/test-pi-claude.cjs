// test-runner: heavy
"use strict";

// Real terminal input drives offline Pi. Only the two inner CLIs are fixtures.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");

function loadTs(file, env = {}) {
  const { code } = require("esbuild").transformSync(fs.readFileSync(require.resolve(file), "utf8"), {
    loader: "ts", format: "cjs", platform: "node",
  });
  const mod = { exports: {} };
  require("node:vm").runInNewContext(code, { require, module: mod, process: { env, platform: process.platform } });
  return mod.exports;
}

function checkGuards(home) {
  const extension = "../resources/pi-cora/studio-claude.ts";
  const { followClaude, registerStudioClaude } = loadTs(extension);
  const { CLAUDE_CLI_CREDENTIAL_OVERRIDE_ENV_NAMES } = loadTs("../src/main/orchestration/claude-cli-profile-environment.ts");
  for (const key of CLAUDE_CLI_CREDENTIAL_OVERRIDE_ENV_NAMES) {
    const env = { SPARK_FOLLOW_ACTIVE_ACCOUNT: "1", [key]: "FAKE_override" };
    const before = { ...env };
    followClaude(home, env);
    assert.deepEqual(env, before, key);
  }
  const env = { SPARK_FOLLOW_ACTIVE_ACCOUNT: "0" };
  followClaude(home, env);
  assert.equal(env.CLAUDE_CONFIG_DIR, undefined);
  const pi = { registerCommand(name) { assert.fail("Unexpected command in isolated Pi: " + name); } };
  loadTs(extension, { SPARK_PI_ISOLATED: "1" }).registerStudioClaude(pi, home);
  fs.writeFileSync(path.join(home, "spark-preferences.json"), JSON.stringify({ piSessionProfileId: "personal" }));
  registerStudioClaude(pi, home);
}

async function withPi(home, overrides, test) {
  const pty = require("node-pty");
  const root = path.resolve(__dirname, "..");
  const pi = process.env.CODARA_TEST_PI_CLI;
  const entry = path.join(root, "node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js");
  const flags = ["--no-session", "-ne", "--no-tools", "--no-mcp", "--no-context-files", "--no-skills",
    "--extension", path.join(root, "resources/pi-cora/studio.ts")];
  const proc = pty.spawn(pi || process.execPath, pi ? flags : [entry, ...flags], {
    cwd: home, cols: 120, rows: 35, env: {
      HOME: home, SPARK_HOME_DIR: home, SPARK_FOLLOW_ACTIVE_ACCOUNT: "1", TERM: "xterm-256color", LANG: "C.UTF-8",
      PATH: [home, path.dirname(pi || process.execPath), "/usr/bin", "/bin"].join(":"),
      PI_OFFLINE: "1", PI_CODING_AGENT_DIR: path.join(home, "pi"), ...overrides,
    },
  });
  const exit = new Promise((resolve) => proc.onExit(resolve));
  let output = "";
  let check;
  const seen = (pattern) => new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error("Waiting for " + pattern + "\n" + output.slice(-550))), 12000);
    check = () => {
      const match = pattern.exec(output);
      if (!match) return;
      clearTimeout(timeout);
      check = undefined;
      output = output.slice(match.index + match[0].length);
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
    await test(async (command, expected) => {
      output = "";
      proc.write(command + "\r");
      if (expected instanceof RegExp) return seen(expected);
      await seen(/ENTERED_NATIVE_CLI/);
      await seen(/ctrl\+|No model|\/help|tokens|pi v/i);
      const file = path.join(home, "invocations");
      assert.equal(fs.readFileSync(file, "utf8"), expected + "\n");
      fs.writeFileSync(file, "");
    });
  } finally {
    proc.kill();
    await exit;
  }
}

async function main() {
  if (process.platform === "win32") return;
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pi claude ")));
  const live = path.join(home, "claude-cli", "live", "home");
  const personal = path.join(home, "personal");
  const pointer = path.join(home, "shell", "active-cli-env");
  let revision = 0;
  const select = (...lines) => fs.writeFileSync(pointer,
    [`codara-active-cli-env 2 ${++revision}`, ...lines, ""].join("\n"));
  const active = "CLAUDE_CONFIG_DIR=" + live;
  const dialog = "CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG=1";
  try {
    fs.mkdirSync(path.dirname(pointer));
    fs.mkdirSync(live, { recursive: true });
    for (const cli of ["claude", "agy"]) {
      fs.writeFileSync(path.join(home, cli), [
        "#!/bin/sh",
        '[ -t 0 ] && [ -t 1 ] && [ -z "$PI_CODING_AGENT_DIR$INJECTED" ] || exit 1',
        `echo "${cli} [$*] [$CLAUDE_CONFIG_DIR] [$CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG]" >> "$HOME/invocations"`,
        "echo ENTERED_NATIVE_CLI",
      ].join("\n"), { mode: 0o700 });
    }

    await withPi(home, { CLAUDE_CONFIG_DIR: personal, SPARK_PERSONAL_CLAUDE_CONFIG_DIR: personal }, async (run) => {
      await run("/claude", `claude [] [${personal}] []`);
      select(active, dialog, "INJECTED=1");
      await run("/claude resume", `claude [--resume] [${live}] [1]`);
      await run("/agy", `agy [] [${personal}] []`);
      await run("/agy --print private", /Use \/agy,/);
      await run("/claude private", /Use \/claude or \/claude resume/);
      select(active);
      await run("/claude", `claude [] [${live}] []`);
      select();
      await run("/claude", `claude [] [${personal}] []`);
      for (const value of [home, live + "/../other", live + "/other"]) {
        select("CLAUDE_CONFIG_DIR=" + value, dialog);
        await run("/claude", `claude [] [${personal}] []`);
      }
      select(active, active, dialog);
      await run("/claude", `claude [] [${personal}] []`);
      fs.writeFileSync(pointer, "broken header\n" + active);
      await run("/claude", `claude [] [${personal}] []`);
      fs.writeFileSync(pointer, "codara-active-cli-env 1 11\n" + active);
      await run("/claude", `claude [] [${live}] []`);
    });
    await withPi(home, { CLAUDE_CONFIG_DIR: live, SPARK_CLAUDE_ACCOUNT_DIALOG_SET: "1",
      CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG: "1" }, async (run) => {
      select();
      await run("/claude", "claude [] [] []");
    });
    select(active, dialog);
    await withPi(home, { CLAUDE_CONFIG_DIR: personal }, (run) => run("/claude", `claude [] [${personal}] []`));
    checkGuards(home);
    console.log("PASS offline Pi followed Claude switches, respected overrides and regained the terminal after both CLIs.");
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
}
main().catch((error) => { console.error(error); process.exitCode = 1; });

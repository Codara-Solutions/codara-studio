#!/usr/bin/env node
"use strict";

// Running plain Studio shells follow the Active account. The bundled bash,
// zsh and PowerShell prompt hooks re-read <codaraHome>/shell/active-cli-env
// when its revision changed and export or unset CLAUDE_CONFIG_DIR,
// CODEX_HOME and GROK_HOME under one rule: a value is only written when the
// variable is unset or already inside Codara's directory for that CLI, and
// only a value inside that directory is ever accepted. This suite drives the real scripts in a real
// interactive shell (stdin piped, prompts still fire precmd) with a temp
// SPARK_HOME_DIR, rewriting the pointer between prompts the way main does,
// and asserts the environment converges:
//
//   - managed -> personal -> managed follows,
//   - a user-set value outside the root survives every switch,
//   - an unchanged revision is not re-read, a bad value, a corrupt file and a
//     missing file are ignored silently,
//   - a shell without SPARK_FOLLOW_ACTIVE_ACCOUNT never changes,
//   - SPARK_NO_SHELL_INTEGRATION=1 installs nothing.
//
// bash runs against /bin/bash (3.2 on macOS) and a newer bash when one is on
// the machine; the pwsh case runs only when pwsh is on PATH.
//
//   node scripts/test-shell-integration-active-env.cjs

const assert = require("node:assert/strict");
const { spawn, spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const ROOT = path.resolve(__dirname, "..");
const INTEGRATION = path.join(ROOT, "resources", "shell-integration");
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "codara-shell-active-env-"));
const HOME = path.join(TMP, "home");
const CODARA = path.join(TMP, "codara");
const POINTER = path.join(CODARA, "shell", "active-cli-env");
const CLAUDE_A = path.join(CODARA, "claude-cli", "accounts", "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1");
const CLAUDE_B = path.join(CODARA, "claude-cli", "accounts", "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1");
const CLAUDE_C = path.join(CODARA, "claude-cli", "accounts", "cccccccc-cccc-4ccc-8ccc-ccccccccccc1");
const GROK_G = path.join(CODARA, "grok-cli", "accounts", "dddddddd-dddd-4ddd-8ddd-ddddddddddd1");
const CLAUDE_LIVE = path.join(CODARA, "claude-cli", "live", "home");
const CODEX_X = path.join(CODARA, "codex-cli", "accounts", "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee1", "home");
const CODEX_Y = path.join(CODARA, "codex-cli", "accounts", "ffffffff-ffff-4fff-8fff-fffffffffff1", "home");
const PERSONAL_CODEX = path.join(TMP, "personal", "codex home");
const USER_OWN = path.join(TMP, "elsewhere", "mine");
const PERSONAL_CLAUDE = path.join(TMP, "personal", "claude home");
const PERSONAL_GROK = path.join(TMP, "personal", "grok home");
const STEP_TIMEOUT_MS = 15000;

for (const dir of [HOME, path.dirname(POINTER), CLAUDE_A, CLAUDE_B, CLAUDE_C, GROK_G, CLAUDE_LIVE, CODEX_X, CODEX_Y]) {
  fs.mkdirSync(dir, { recursive: true });
}
// A user's own DEBUG trap (bash-preexec, iTerm2, Starship all install one)
// must keep firing after the follow trap is chained in front of it. The body
// carries a single quote so the `trap -p` unquoting is exercised too. Like
// bash-preexec, the user's setup then replaces the DEBUG trap again from the
// first prompt, after the rcfile ran, so the follow must win the trap back.
const userTrap = (counter) => `trap '${counter}=$((${counter}+1)); __USER_DEBUG_QUOTE="it'"'"'s"' DEBUG`;
fs.writeFileSync(
  path.join(HOME, ".bashrc"),
  [
    userTrap("__USER_DEBUG_COUNT"),
    "__user_late_install() {",
    `  ${userTrap("__USER_LATE_COUNT")}`,
    '  PROMPT_COMMAND="${PROMPT_COMMAND//trap - DEBUG; __user_late_install/:}"',
    "}",
    'PROMPT_COMMAND="${PROMPT_COMMAND:+$PROMPT_COMMAND; }trap - DEBUG; __user_late_install"',
    "",
  ].join("\n"),
);

let passes = 0;
function pass(name) {
  passes += 1;
  console.log(`PASS ${name}`);
}

// ---------------------------------------------------------------------------
// Pointer writes, shaped like active-cli-env-pointer.ts: header line first,
// then the selector lines, tmp + rename.
// ---------------------------------------------------------------------------

let revision = 1000;
function writePointer(selectors, options = {}) {
  const rev = options.revision ?? ++revision;
  const lines = [`codara-active-cli-env 2 ${rev}`];
  if (selectors.claude) lines.push(`CLAUDE_CONFIG_DIR=${selectors.claude}`);
  if (selectors.dialog) lines.push("CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG=1");
  if (selectors.codex) lines.push(`CODEX_HOME=${selectors.codex}`);
  if (selectors.grok) lines.push(`GROK_HOME=${selectors.grok}`);
  writeRaw(`${lines.join("\n")}\n`);
}
function writeRaw(content) {
  const tmp = `${POINTER}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, content, { mode: 0o600 });
  fs.renameSync(tmp, POINTER);
}
function removePointer() {
  fs.rmSync(POINTER, { force: true });
}

// ---------------------------------------------------------------------------
// Materialize the bundled scripts the way shell-init.ts does.
// ---------------------------------------------------------------------------

const ZDOTDIR = path.join(TMP, "zsh");
fs.mkdirSync(ZDOTDIR, { recursive: true });
for (const [source, target] of [
  ["zshenv.zsh", ".zshenv"],
  ["zprofile.zsh", ".zprofile"],
  ["zlogin.zsh", ".zlogin"],
  ["zshrc.zsh", ".zshrc"],
]) {
  fs.copyFileSync(path.join(INTEGRATION, source), path.join(ZDOTDIR, target));
}
const BASHRC = path.join(TMP, "bash", "bashrc");
fs.mkdirSync(path.dirname(BASHRC), { recursive: true });
fs.copyFileSync(path.join(INTEGRATION, "bashrc.bash"), BASHRC);
const PS1 = path.join(TMP, "powershell", "spark.ps1");
fs.mkdirSync(path.dirname(PS1), { recursive: true });
fs.copyFileSync(path.join(INTEGRATION, "spark.ps1"), PS1);

// ---------------------------------------------------------------------------
// Interactive shell driver: commands go in over stdin one at a time; each
// probe prints @@<id>:<claude>|<grok>@@ and the driver waits for it. The
// echoed command line (zsh emits it through OSC 633;E) still carries the
// literal %s, so the match requires an expanded value.
// ---------------------------------------------------------------------------

class ShellDriver {
  constructor(exe, args, env) {
    this.output = "";
    this.exited = null;
    this.child = spawn(exe, args, {
      cwd: HOME,
      env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.child.stdout.on("data", (chunk) => {
      this.output += chunk.toString("latin1");
    });
    this.child.stderr.on("data", (chunk) => {
      this.output += chunk.toString("latin1");
    });
    this.exit = new Promise((resolve) => {
      this.child.on("exit", (code, signal) => {
        this.exited = { code, signal };
        resolve(this.exited);
      });
    });
  }

  send(line) {
    this.child.stdin.write(`${line}\n`);
  }

  // Run a shell mutation and WAIT for it to have executed. The scenarios
  // rewrite the pointer right after mutating the environment; without this
  // barrier a slow runner can apply the rewrite's follow (armed by the DEBUG
  // trap or preexec of the mutation command itself) before the mutation runs,
  // which then clobbers the followed value with the revision already
  // consumed. The printf indirection keeps the marker out of any echo of the
  // command line itself.
  async sendAndSettle(line) {
    this.syncSeq = (this.syncSeq ?? 0) + 1;
    const id = this.syncSeq;
    this.send(line);
    this.send(`printf '@@settled%s@@\\n' ${id}`);
    await this.waitFor(new RegExp(`@@settled${id}@@`));
  }

  async waitFor(pattern) {
    const started = Date.now();
    for (;;) {
      const match = this.output.match(pattern);
      if (match) return match;
      if (this.exited) {
        throw new Error(`shell exited before ${pattern} appeared:\n${this.output}`);
      }
      if (Date.now() - started > STEP_TIMEOUT_MS) {
        throw new Error(`timed out waiting for ${pattern}:\n${this.output}`);
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }

  // The pointer is rewritten while the shell already waits at a drawn
  // prompt, exactly like a switch made in Settings. The probe is the very
  // next command and must already see it: the hook runs before the fork
  // (zsh preexec, bash DEBUG trap), not only before the next prompt.
  async probe(id) {
    this.send(
      `printf '@@${id}:%s|%s@@\\n' "\${CLAUDE_CONFIG_DIR-unset}" "\${GROK_HOME-unset}"`,
    );
    const match = await this.waitFor(new RegExp(`@@${id}:([^@%]*)\\|([^@%]*)@@`));
    return { claude: match[1], grok: match[2] };
  }

  async probeCodex(id) {
    this.send(`printf '@@${id}:%s@@\\n' "\${CODEX_HOME-unset}"`);
    const match = await this.waitFor(new RegExp(`@@${id}:([^@%]*)@@`));
    return match[1];
  }

  async close() {
    this.send("exit");
    const result = await Promise.race([
      this.exit,
      new Promise((resolve) => setTimeout(() => resolve(null), STEP_TIMEOUT_MS)),
    ]);
    if (!result) {
      this.child.kill("SIGKILL");
      await this.exit;
    }
  }
}

function baseEnv(extra) {
  // The driving process may itself run inside a Codara pane with a managed
  // CLAUDE_CONFIG_DIR exported; the shells under test start from a clean env.
  const env = {
    PATH: process.env.PATH,
    HOME,
    TERM: "xterm-256color",
    LANG: "C",
    LC_ALL: "C",
    SPARK_HOME_DIR: CODARA,
    SPARK_USER_ZDOTDIR: HOME,
    ...extra,
  };
  return env;
}

const SHELLS = [];
if (fs.existsSync("/bin/bash")) {
  SHELLS.push({ label: "/bin/bash", exe: "/bin/bash", args: ["--rcfile", BASHRC, "-i"] });
}
for (const candidate of ["/opt/homebrew/bin/bash", "/usr/local/bin/bash"]) {
  if (fs.existsSync(candidate)) {
    SHELLS.push({ label: candidate, exe: candidate, args: ["--rcfile", BASHRC, "-i"] });
  }
}
if (fs.existsSync("/bin/zsh")) {
  SHELLS.push({ label: "zsh", exe: "/bin/zsh", args: ["-i"], env: { ZDOTDIR } });
}

// ---------------------------------------------------------------------------
// Scenarios.
// ---------------------------------------------------------------------------

async function followScenario(shell) {
  writePointer({ claude: CLAUDE_A });
  const driver = new ShellDriver(
    shell.exe,
    shell.args,
    baseEnv({ ...shell.env, SPARK_FOLLOW_ACTIVE_ACCOUNT: "1", CLAUDE_CONFIG_DIR: CLAUDE_A }),
  );
  let step = 0;
  const expect = async (claude, grok, why) => {
    step += 1;
    const seen = await driver.probe(`s${step}`);
    assert.deepEqual(seen, { claude, grok }, `${shell.label}: ${why}`);
  };
  try {
    await expect(CLAUDE_A, "unset", "spawn-time selector survives the first prompt");
    let lateAtStart = 0;
    if (shell.exe.endsWith("bash")) {
      driver.send("printf '@@late:%s@@\\n' \"${__USER_LATE_COUNT-0}\"");
      lateAtStart = Number((await driver.waitFor(/@@late:(\d+)@@/))[1]);
    }

    writePointer({});
    await expect("unset", "unset", "a personal default unsets the spawn-time selector");

    writePointer({ claude: CLAUDE_B, grok: GROK_G });
    await expect(CLAUDE_B, GROK_G, "a managed default exports both selectors");

    writePointer({ claude: CLAUDE_A, grok: GROK_G });
    await expect(CLAUDE_A, GROK_G, "a switch between managed accounts follows");

    await driver.sendAndSettle(`export CLAUDE_CONFIG_DIR=${JSON.stringify(USER_OWN)}`);
    writePointer({ claude: CLAUDE_C, grok: GROK_G });
    await expect(USER_OWN, GROK_G, "a user-set value outside the root is never touched");

    writePointer({ claude: CLAUDE_C });
    await expect(USER_OWN, "unset", "a personal Grok default unsets GROK_HOME, the user value stays");

    writePointer({ claude: CLAUDE_C, grok: GROK_G }, { revision });
    await expect(USER_OWN, "unset", "an unchanged revision is not re-read");

    writePointer({ claude: "/etc", grok: `${path.join(CODARA, "grok-cli", "accounts")}/../evil` });
    await expect(USER_OWN, "unset", "values outside the managed root are refused");

    writeRaw(`codara-active-cli-env 2 ${++revision}\nGROK_HOME=${GROK_G}\u0001x\n`);
    await expect(USER_OWN, "unset", "a value with a control character is refused");

    writeRaw("garbage\nGROK_HOME=" + GROK_G + "\n");
    await expect(USER_OWN, "unset", "a corrupt header is ignored");

    removePointer();
    await expect(USER_OWN, "unset", "a missing file is ignored");

    writePointer({ grok: GROK_G });
    await expect(USER_OWN, GROK_G, "the hook recovers once the file is back");

    await driver.sendAndSettle("unset CLAUDE_CONFIG_DIR");
    writePointer({ claude: CLAUDE_B, grok: GROK_G });
    await expect(CLAUDE_B, GROK_G, "an unset variable is followed again");

    if (shell.exe.endsWith("bash")) {
      driver.send(
        "printf '@@dbg:%s|%s|%s@@\\n' \"${__USER_DEBUG_COUNT-unset}\" \"${__USER_LATE_COUNT-unset}\" \"${__USER_DEBUG_QUOTE-unset}\"",
      );
      const dbg = await driver.waitFor(/@@dbg:([^@%|]*)\|([^@%|]*)\|([^@%]*)@@/);
      assert.ok(Number(dbg[1]) > 5, `${shell.label}: the user's own DEBUG trap must keep firing (count ${dbg[1]})`);
      assert.ok(
        Number(dbg[2]) >= lateAtStart + 10,
        `${shell.label}: the trap the user's setup installs later must keep firing (count ${lateAtStart} -> ${dbg[2]})`,
      );
      assert.equal(dbg[3], "it's", `${shell.label}: the chained trap body keeps its quotes`);
    }
  } finally {
    await driver.close();
  }
  assert.ok(
    !/No such file|active-cli-env/.test(driver.output),
    `${shell.label}: the hook must stay silent (output mentioned the pointer):\n${driver.output}`,
  );
  pass(`${shell.label}: running shell follows managed -> personal -> managed and keeps user values`);
}

// "Continue Claude sessions after a switch" in a plain Codara shell: Codara
// never exports CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG. Its `claude` wrapper adds
// it to that one call while the shell is in the live slot and the pointer has
// the dialog line. A claude that skips the wrapper gets nothing from Codara
// (the dialog shows, the safe side), and a value the person set reaches
// claude unchanged in every form. The fake claude prints @@<id>:<value>@@
// from its own environment; run-claude is a script that runs it.
const DIALOG_ON = { claude: CLAUDE_LIVE, dialog: true };
const FAKE_BIN = path.join(TMP, "fake-bin");
const AGENT_ARGS = path.join(TMP, "agent-args");
fs.mkdirSync(FAKE_BIN, { recursive: true });
fs.mkdirSync(AGENT_ARGS, { recursive: true });
fs.writeFileSync(
  path.join(FAKE_BIN, "claude"),
  `#!/bin/sh\nprintf '@@%s:%s@@\\n' "$1" "\${CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG-unset}"\n`,
  { mode: 0o755 },
);
fs.writeFileSync(path.join(FAKE_BIN, "run-claude"), '#!/bin/sh\nclaude "$@"\n', { mode: 0o755 });
const DIALOG_SPAWN_ENV = {
  SPARK_FOLLOW_ACTIVE_ACCOUNT: "1",
  CLAUDE_CONFIG_DIR: CLAUDE_LIVE,
  SPARK_AGENT_ARGS_DIR: AGENT_ARGS,
  PATH: `${FAKE_BIN}${path.delimiter}${process.env.PATH}`,
};

// Each step: [pointer to write first or null, command (`env` prints the
// shell's own value) or a mutation (no id), what claude or env sees].
const DIALOG_STEPS = (own, live) => {
  const skipWrapper = (value) => [
    [null, `env CLAUDE_CONFIG_DIR=${own} claude`, value, "env CLAUDE_CONFIG_DIR=<own home> claude"],
    [null, "command claude", value, "command claude"],
    [null, "run-claude", value, "a script that runs claude"],
    [null, `CLAUDE_CONFIG_DIR=${own} claude`, value, "an own home prefixed to claude"],
    [null, "ANTHROPIC_API_KEY=sk-test claude", value, "an own key prefixed to claude"],
  ];
  return [
    [DIALOG_ON, "env", "unset", "printenv at the start shows nothing of Codara's"],
    [null, "claude", "1", "claude through the wrapper in the live slot gets it"],
    [null, "env", "unset", "for that call only"],
    ...skipWrapper("unset"),
    [null, `export CLAUDE_CONFIG_DIR=${own}; claude`, "unset", "an own home exported on the same line"],
    [null, `export CLAUDE_CONFIG_DIR=${live}`],
    [null, "CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG=0 claude", "0", "the person's own prefixed 0"],
    [null, "export CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG=0"],
    [null, "claude", "0", "the person's exported 0 through the wrapper"],
    ...skipWrapper("0"),
    [null, "export CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG=1"],
    ...skipWrapper("1"),
    [null, "unset CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG"],
    [{}, "env", "unset", "printenv after a switch to the System login"],
    [null, "claude", "unset", "and claude there"],
    [DIALOG_ON, "env", "unset", "printenv after a switch back to a managed account"],
    [null, "claude", "1", "claude there"],
    [{ claude: CLAUDE_LIVE }, "env", "unset", "printenv after the setting is turned off"],
    [null, "claude", "unset", "claude with the setting off"],
    [DIALOG_ON, "claude", "1", "the setting on again"],
    [null, 'claude() { command claude "$@"; }'],
    [null, "claude", "unset", "a claude function of the person's own"],
  ];
};

async function dialogScenario(shell) {
  await runDialogSteps(shell, DIALOG_SPAWN_ENV, DIALOG_STEPS(JSON.stringify(USER_OWN), JSON.stringify(CLAUDE_LIVE)));
  pass(`${shell.label}: Codara never exports the dialog variable; its claude wrapper adds it to one call in the live slot`);
}

// The shell left in an agent pane after Claude Code exits inherits the
// pane's whole environment: Codara's CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG=1
// and its mark. The follow hook drops that pair once the shell is off the
// slot the pointer allows or has a login of the person's own, so a `claude
// -c` there after a switch to the System login, with the setting off, or on
// an own key asks again. Each list starts a fresh agent shell.
const AGENT_LEFTOVER_ENV = {
  ...DIALOG_SPAWN_ENV,
  SPARK_NO_SHELL_INTEGRATION: "1",
  CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG: "1",
  SPARK_CLAUDE_ACCOUNT_DIALOG_SET: "1",
};
const AGENT_LEFTOVER_STEPS = (own) => [
  [
    [DIALOG_ON, "env", "1", "the agent's value stays while the shell is in the live slot with the setting on"],
    [null, "command claude", "1", "and a claude there keeps it"],
    [{}, "claude", "unset", "claude -c after a switch to the System login"],
    [null, "command claude", "unset", "command claude after that switch"],
    [null, "env", "unset", "the shell no longer carries Codara's value"],
    [DIALOG_ON, "env", "unset", "a switch back does not export it again"],
    [null, "claude", "1", "the wrapper adds it to one call again"],
  ],
  [
    [{ claude: CLAUDE_LIVE }, "claude", "unset", "claude after the setting is turned off"],
    [null, "command claude", "unset", "command claude with the setting off"],
  ],
  [
    [DIALOG_ON, "env", "1", "kept before the own key"],
    [null, "export ANTHROPIC_API_KEY=sk-test"],
    [null, "command claude", "unset", "command claude on the person's own key"],
    [null, "unset ANTHROPIC_API_KEY"],
    [null, "claude", "1", "the wrapper decides once the key is gone"],
  ],
  [
    [DIALOG_ON, "env", "1", "kept before the own home"],
    [null, `export CLAUDE_CONFIG_DIR=${own}`],
    [null, "command claude", "unset", "command claude on the person's own home"],
  ],
];

async function agentLeftoverScenario(shell) {
  for (const steps of AGENT_LEFTOVER_STEPS(JSON.stringify(USER_OWN))) await runDialogSteps(shell, AGENT_LEFTOVER_ENV, steps);
  // An integrated pane loads this file before the agent starts (zsh -ic):
  // the agent's value is kept there.
  const { SPARK_NO_SHELL_INTEGRATION: _off, ...integrated } = AGENT_LEFTOVER_ENV;
  await runDialogSteps(shell, integrated, AGENT_LEFTOVER_STEPS(JSON.stringify(USER_OWN))[0]);
  await runDialogSteps(shell, { ...AGENT_LEFTOVER_ENV, CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG: "0" }, [
    [{}, "env", "0", "a value the person changed stays; only the mark goes"],
    [null, "claude", "0", "and claude sees it"],
  ]);
  pass(`${shell.label}: the shell left after an agent drops Codara's dialog value once it is off the allowed slot`);
}

async function runDialogSteps(shell, env, steps) {
  writePointer(DIALOG_ON);
  const driver = new ShellDriver(shell.exe, shell.args, baseEnv({ ...shell.env, ...env }));
  try {
    for (const [i, [pointer, line, want, why]] of steps.entries()) {
      if (pointer) writePointer(pointer);
      if (want === undefined) {
        await driver.sendAndSettle(line);
        continue;
      }
      driver.send(
        line === "env" ? `printf '@@d${i}:%s@@\\n' "\${CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG-unset}"` : `${line} d${i}`,
      );
      const got = (await driver.waitFor(new RegExp(`@@d${i}:([^@%]*)@@`)))[1];
      assert.equal(got, want, `${shell.label}: ${why}`);
    }
  } finally {
    await driver.close();
  }
}

// The wrapper's list of variables that pick the person's own Claude login is
// CLAUDE_CLI_CREDENTIAL_OVERRIDE_ENV_NAMES, name for name, in all three shells.
function ownLoginNamesScenario() {
  const ts = fs.readFileSync(path.join(ROOT, "src", "main", "orchestration", "claude-cli-profile-environment.ts"), "utf8");
  const set = ts.slice(ts.indexOf("CLAUDE_CLI_CREDENTIAL_OVERRIDE_ENV_NAMES = new Set(["), ts.indexOf("]);"));
  const want = [...set.matchAll(/"([A-Z_]+)"/g)].map((m) => m[1]).sort();
  assert.ok(want.length > 30, "the TypeScript list was read");
  const between = (text, start, end) => text.slice(text.indexOf(start), text.indexOf(end, text.indexOf(start)));
  for (const [file, start, end, pattern] of [
    ["bashrc.bash", "_spark_claude_own_login() {", "\n}", /\$\{([A-Z_]+)-\}/g],
    ["zshrc.zsh", "_spark_claude_own_login() {", "\n}", /\$\{([A-Z_]+)-\}/g],
    ["spark.ps1", "$Global:__SparkClaudeOwnLoginNames = @(", ")", /'([A-Z_]+)'/g],
  ]) {
    const body = between(fs.readFileSync(path.join(INTEGRATION, file), "utf8"), start, end);
    const got = [...body.matchAll(pattern)].map((m) => m[1]).filter((name) => name !== "CLAUDE_CONFIG_DIR" && !name.startsWith("__")).sort();
    assert.deepEqual(got, want, `${file}: the own-login names match claude-cli-profile-environment.ts`);
  }
  pass("the wrappers' own-login names match CLAUDE_CLI_CREDENTIAL_OVERRIDE_ENV_NAMES");
}

// Codex follows the same way, from the Codex accounts directory only, and
// the Claude live slot is accepted under claude-cli/.
async function codexScenario(shell) {
  writePointer({ codex: CODEX_X });
  const driver = new ShellDriver(
    shell.exe,
    shell.args,
    baseEnv({ ...shell.env, SPARK_FOLLOW_ACTIVE_ACCOUNT: "1", SPARK_PERSONAL_CODEX_HOME: PERSONAL_CODEX }),
  );
  try {
    assert.equal(await driver.probeCodex("x1"), CODEX_X, `${shell.label}: an unset CODEX_HOME follows a managed default`);
    writePointer({ codex: CODEX_Y, claude: CLAUDE_LIVE });
    assert.equal(await driver.probeCodex("x2"), CODEX_Y, `${shell.label}: a Codex switch follows`);
    assert.deepEqual(await driver.probe("x2c"), { claude: CLAUDE_LIVE, grok: "unset" }, `${shell.label}: the live slot is followed`);
    writePointer({});
    assert.equal(await driver.probeCodex("x3"), PERSONAL_CODEX, `${shell.label}: the System login restores the custom home`);
    writePointer({ codex: path.join(CODARA, "grok-cli", "accounts", "x") });
    assert.equal(await driver.probeCodex("x4"), PERSONAL_CODEX, `${shell.label}: a value outside codex-cli/accounts is refused`);
    await driver.sendAndSettle(`export CODEX_HOME=${JSON.stringify(USER_OWN)}`);
    writePointer({ codex: CODEX_X });
    assert.equal(await driver.probeCodex("x5"), USER_OWN, `${shell.label}: a user-set CODEX_HOME is never touched`);
  } finally {
    await driver.close();
  }
  pass(`${shell.label}: CODEX_HOME follows the pointer under the same rules`);
}

async function noFlagScenario(shell) {
  writePointer({ claude: CLAUDE_B, grok: GROK_G });
  const driver = new ShellDriver(shell.exe, shell.args, baseEnv({ ...shell.env }));
  try {
    assert.deepEqual(await driver.probe("n1"), { claude: "unset", grok: "unset" });
    writePointer({ claude: CLAUDE_A, grok: GROK_G });
    assert.deepEqual(await driver.probe("n2"), { claude: "unset", grok: "unset" });
  } finally {
    await driver.close();
  }
  pass(`${shell.label}: a shell without SPARK_FOLLOW_ACTIVE_ACCOUNT never changes`);
}

async function customPersonalScenario(shell) {
  writePointer({ claude: CLAUDE_A, grok: GROK_G });
  const driver = new ShellDriver(shell.exe, shell.args, baseEnv({
    ...shell.env,
    SPARK_FOLLOW_ACTIVE_ACCOUNT: "1",
    CLAUDE_CONFIG_DIR: CLAUDE_A,
    GROK_HOME: GROK_G,
    SPARK_PERSONAL_CLAUDE_CONFIG_DIR: PERSONAL_CLAUDE,
    SPARK_PERSONAL_GROK_HOME: PERSONAL_GROK,
  }));
  try {
    assert.deepEqual(await driver.probe("c1"), { claude: CLAUDE_A, grok: GROK_G });
    writePointer({});
    assert.deepEqual(await driver.probe("c2"), { claude: PERSONAL_CLAUDE, grok: PERSONAL_GROK });
    writePointer({ claude: CLAUDE_B, grok: GROK_G });
    assert.deepEqual(await driver.probe("c3"), { claude: CLAUDE_B, grok: GROK_G });
    await driver.sendAndSettle(`export CLAUDE_CONFIG_DIR=${JSON.stringify(USER_OWN)}`);
    writePointer({});
    assert.deepEqual(await driver.probe("c4"), { claude: USER_OWN, grok: PERSONAL_GROK });
  } finally {
    await driver.close();
  }
  pass(`${shell.label}: custom personal homes survive account switches and manual overrides`);
}

// Agent panes: SPARK_NO_SHELL_INTEGRATION=1 skips every OSC emitter, but a
// pane that carries the follow flag still follows the pointer (the shell
// left behind after `claude` exits is where the user types the next one).
async function followOnlyScenario(shell) {
  writePointer({ claude: CLAUDE_A });
  const driver = new ShellDriver(
    shell.exe,
    shell.args,
    baseEnv({
      ...shell.env,
      SPARK_FOLLOW_ACTIVE_ACCOUNT: "1",
      SPARK_NO_SHELL_INTEGRATION: "1",
      CLAUDE_CONFIG_DIR: CLAUDE_A,
    }),
  );
  try {
    assert.deepEqual(await driver.probe("f1"), { claude: CLAUDE_A, grok: "unset" });
    writePointer({});
    assert.deepEqual(await driver.probe("f2"), { claude: "unset", grok: "unset" }, `${shell.label}: agent pane follows to personal`);
    writePointer({ claude: CLAUDE_B, grok: GROK_G });
    assert.deepEqual(await driver.probe("f3"), { claude: CLAUDE_B, grok: GROK_G }, `${shell.label}: agent pane follows a managed switch`);
  } finally {
    await driver.close();
  }
  assert.ok(
    !/\x1b\]133|\x1b\]7;|\x1b\]633/.test(driver.output),
    `${shell.label}: no OSC marker may be emitted with integration off:\n${driver.output}`,
  );
  pass(`${shell.label}: SPARK_NO_SHELL_INTEGRATION=1 with the follow flag follows without emitting markers`);
}

async function noIntegrationScenario(shell) {
  writePointer({});
  const driver = new ShellDriver(
    shell.exe,
    shell.args,
    baseEnv({
      ...shell.env,
      SPARK_NO_SHELL_INTEGRATION: "1",
      CLAUDE_CONFIG_DIR: CLAUDE_A,
    }),
  );
  try {
    assert.deepEqual(await driver.probe("i1"), { claude: CLAUDE_A, grok: "unset" });
    writePointer({ claude: CLAUDE_B });
    assert.deepEqual(await driver.probe("i2"), { claude: CLAUDE_A, grok: "unset" }, `${shell.label}: a worker pane never follows`);
  } finally {
    await driver.close();
  }
  assert.ok(
    !/\x1b\]133|\x1b\]7;|\x1b\]633/.test(driver.output),
    `${shell.label}: no OSC marker may be emitted with integration off:\n${driver.output}`,
  );
  pass(`${shell.label}: SPARK_NO_SHELL_INTEGRATION=1 without the flag installs no integration and never follows`);
}

// PowerShell: the hook lives in Global:Prompt; a driver script dot-sources the
// bundled file, rewrites the pointer and calls Prompt between probes, so the
// case does not depend on how a non-console host schedules prompts.
function pwshScenario() {
  const quote = (value) => `'${value.replace(/'/g, "''")}'`;
  const probe = (id) =>
    `Write-Output ("@@${id}:" + $(if ($env:CLAUDE_CONFIG_DIR) { $env:CLAUDE_CONFIG_DIR } else { 'unset' }) + "|" + $(if ($env:GROK_HOME) { $env:GROK_HOME } else { 'unset' }) + "@@")`;
  const pointer = (rev, lines) =>
    `[System.IO.File]::WriteAllText(${quote(POINTER)}, "codara-active-cli-env 2 ${rev}\`n${lines.map((l) => `${l}\`n`).join("")}")`;
  const script = [
    `$ErrorActionPreference = 'Continue'`,
    `Remove-Item Env:SPARK_NO_SHELL_INTEGRATION,Env:SPARK_SHELL_INTEGRATION_LOADED -ErrorAction SilentlyContinue`,
    `$env:SPARK_HOME_DIR = ${quote(CODARA)}`,
    `$env:SPARK_FOLLOW_ACTIVE_ACCOUNT = '1'`,
    `$env:CLAUDE_CONFIG_DIR = ${quote(CLAUDE_A)}`,
    `Remove-Item Env:SPARK_PERSONAL_CLAUDE_CONFIG_DIR,Env:SPARK_PERSONAL_GROK_HOME -ErrorAction SilentlyContinue`,
    `Remove-Item Env:GROK_HOME -ErrorAction SilentlyContinue`,
    pointer(1, [`CLAUDE_CONFIG_DIR=${CLAUDE_A}`]),
    `. ${quote(PS1)}`,
    `Prompt | Out-Null`,
    probe("p1"),
    pointer(2, []),
    `Prompt | Out-Null`,
    probe("p2"),
    pointer(3, [`CLAUDE_CONFIG_DIR=${CLAUDE_B}`, `GROK_HOME=${GROK_G}`]),
    `Prompt | Out-Null`,
    probe("p3"),
    `$env:CLAUDE_CONFIG_DIR = ${quote(USER_OWN)}`,
    pointer(4, [`CLAUDE_CONFIG_DIR=${CLAUDE_C}`]),
    `Prompt | Out-Null`,
    probe("p4"),
    pointer(4, [`CLAUDE_CONFIG_DIR=${CLAUDE_C}`, `GROK_HOME=${GROK_G}`]),
    `Prompt | Out-Null`,
    probe("p5"),
    pointer(5, [`CLAUDE_CONFIG_DIR=/etc`, `GROK_HOME=${path.join(CODARA, "grok-cli", "accounts")}/../evil`]),
    `Prompt | Out-Null`,
    probe("p6"),
    `[System.IO.File]::WriteAllText(${quote(POINTER)}, "garbage\`n")`,
    `Prompt | Out-Null`,
    probe("p7"),
    `Remove-Item -LiteralPath ${quote(POINTER)} -Force`,
    `Prompt | Out-Null`,
    probe("p8"),
    pointer(6, [`GROK_HOME=${GROK_G}`]),
    `Prompt | Out-Null`,
    probe("p9"),
    `$env:SPARK_PERSONAL_CLAUDE_CONFIG_DIR = ${quote(PERSONAL_CLAUDE)}`,
    `$env:SPARK_PERSONAL_GROK_HOME = ${quote(PERSONAL_GROK)}`,
    `$env:CLAUDE_CONFIG_DIR = ${quote(CLAUDE_A)}`,
    pointer(7, []),
    `Prompt | Out-Null`,
    probe("p10"),
    pointer(8, [`CLAUDE_CONFIG_DIR=${CLAUDE_B}`, `GROK_HOME=${GROK_G}`]),
    `Prompt | Out-Null`,
    probe("p11"),
    `$env:CLAUDE_CONFIG_DIR = ${quote(USER_OWN)}`,
    pointer(9, []),
    `Prompt | Out-Null`,
    probe("p12"),
  ].join("\n");
  const driverFile = path.join(TMP, "powershell", "drive.ps1");
  fs.writeFileSync(driverFile, `${script}\n`);
  const result = spawnSync("pwsh", ["-NoLogo", "-NoProfile", "-NonInteractive", "-File", driverFile], {
    cwd: HOME,
    env: { ...process.env, HOME, SPARK_HOME_DIR: CODARA },
    encoding: "utf8",
    timeout: 60000,
  });
  const out = `${result.stdout}${result.stderr}`;
  const read = (id) => {
    const match = out.match(new RegExp(`@@${id}:([^@]*)\\|([^@]*)@@`));
    assert.ok(match, `pwsh: probe ${id} missing:\n${out}`);
    return { claude: match[1], grok: match[2] };
  };
  assert.deepEqual(read("p1"), { claude: CLAUDE_A, grok: "unset" });
  assert.deepEqual(read("p2"), { claude: "unset", grok: "unset" });
  assert.deepEqual(read("p3"), { claude: CLAUDE_B, grok: GROK_G });
  assert.deepEqual(read("p4"), { claude: USER_OWN, grok: "unset" });
  assert.deepEqual(read("p5"), { claude: USER_OWN, grok: "unset" }, "unchanged revision not re-read");
  assert.deepEqual(read("p6"), { claude: USER_OWN, grok: "unset" }, "values outside the root refused");
  assert.deepEqual(read("p7"), { claude: USER_OWN, grok: "unset" }, "corrupt header ignored");
  assert.deepEqual(read("p8"), { claude: USER_OWN, grok: "unset" }, "missing file ignored");
  assert.deepEqual(read("p9"), { claude: USER_OWN, grok: GROK_G }, "recovers once the file is back");
  assert.deepEqual(read("p10"), { claude: PERSONAL_CLAUDE, grok: PERSONAL_GROK }, "personal restores the custom homes");
  assert.deepEqual(read("p11"), { claude: CLAUDE_B, grok: GROK_G }, "restored personal homes can follow another switch");
  assert.deepEqual(read("p12"), { claude: USER_OWN, grok: PERSONAL_GROK }, "manual overrides remain untouched");
  pass("pwsh: Global:Prompt follows the pointer under the same rules");
  pwshDialogScenario(quote, pointer);
}

// The same steps in PowerShell, which has no prefix form: `& (Get-Command
// claude -CommandType Application)` skips the wrapper as `command claude`
// does, and a value set for one call is set and removed around it.
function pwshDialogScenario(quote, pointer) {
  pwshDialogRun(quote, pointer, "dialog", {}, DIALOG_STEPS(quote(USER_OWN), quote(CLAUDE_LIVE)), false);
  pass("pwsh: Codara never sets the dialog variable in the shell; its claude wrapper adds it to one call in the live slot");
  // pwsh agent panes never load spark.ps1; a pane that loads it (the agent
  // typed into an integrated pane) keeps the pair until the same drop.
  const { SPARK_NO_SHELL_INTEGRATION: _off, ...leftover } = AGENT_LEFTOVER_ENV;
  AGENT_LEFTOVER_STEPS(quote(USER_OWN)).forEach((steps, n) => pwshDialogRun(quote, pointer, `leftover${n}`, leftover, steps, true));
  pwshDialogRun(quote, pointer, "leftover-own", { ...leftover, CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG: "0" }, [
    [{}, "env", "0", "a value the person changed stays; only the mark goes"],
    [null, "claude", "0", "and claude sees it"],
  ], true);
  pass("pwsh: an agent's dialog value goes once the shell is off the allowed slot");
}

// promptEach: call Prompt before every step, as an interactive shell does
// after each command line.
function pwshDialogRun(quote, pointer, tag, extraEnv, steps, promptEach) {
  const own = quote(USER_OWN);
  const live = quote(CLAUDE_LIVE);
  const once = (name, value, line) => `$env:${name} = ${value}; ${line}; Remove-Item Env:${name}`;
  const pwshLine = (line, id = "") => {
    const claude = `claude ${id}`;
    const app = `& (Get-Command claude -CommandType Application | Select-Object -First 1) ${id}`;
    const forms = {
      "env": `Write-Output ("@@${id}:" + $(if ($null -ne $env:CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG) { $env:CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG } else { 'unset' }) + "@@")`,
      "claude": claude,
      [`env CLAUDE_CONFIG_DIR=${own} claude`]: `${once("CLAUDE_CONFIG_DIR", own, app)}; $env:CLAUDE_CONFIG_DIR = ${live}`,
      "command claude": app,
      "run-claude": `& ${quote(path.join(FAKE_BIN, "run-claude"))} ${id}`,
      [`CLAUDE_CONFIG_DIR=${own} claude`]: `${once("CLAUDE_CONFIG_DIR", own, claude)}; $env:CLAUDE_CONFIG_DIR = ${live}`,
      "ANTHROPIC_API_KEY=sk-test claude": once("ANTHROPIC_API_KEY", "'sk-test'", claude),
      [`export CLAUDE_CONFIG_DIR=${own}; claude`]: `$env:CLAUDE_CONFIG_DIR = ${own}; ${claude}`,
      [`export CLAUDE_CONFIG_DIR=${live}`]: `$env:CLAUDE_CONFIG_DIR = ${live}`,
      [`export CLAUDE_CONFIG_DIR=${own}`]: `$env:CLAUDE_CONFIG_DIR = ${own}`,
      "CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG=0 claude": once("CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG", "'0'", claude),
      "export CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG=0": "$env:CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG = '0'",
      "export CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG=1": "$env:CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG = '1'",
      "unset CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG": "Remove-Item Env:CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG",
      "export ANTHROPIC_API_KEY=sk-test": "$env:ANTHROPIC_API_KEY = 'sk-test'",
      "unset ANTHROPIC_API_KEY": "Remove-Item Env:ANTHROPIC_API_KEY",
      'claude() { command claude "$@"; }': "function Global:claude { & (Get-Command claude -CommandType Application | Select-Object -First 1) @args }",
    };
    assert.ok(line in forms, `pwsh: no PowerShell form for ${line}`);
    return forms[line];
  };
  const lines = (selectors) => [
    ...(selectors.claude ? [`CLAUDE_CONFIG_DIR=${selectors.claude}`] : []),
    ...(selectors.dialog ? ["CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG=1"] : []),
  ];
  const script = [
    `$ErrorActionPreference = 'Continue'`,
    `Remove-Item Env:SPARK_NO_SHELL_INTEGRATION,Env:SPARK_SHELL_INTEGRATION_LOADED,Env:SPARK_PERSONAL_CLAUDE_CONFIG_DIR,Env:CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG,Env:SPARK_CLAUDE_ACCOUNT_DIALOG_SET,Env:ANTHROPIC_API_KEY -ErrorAction SilentlyContinue`,
    `$env:SPARK_HOME_DIR = ${quote(CODARA)}`,
    ...Object.entries({ ...DIALOG_SPAWN_ENV, ...extraEnv }).map(([k, v]) => `$env:${k} = ${quote(v)}`),
    `. ${quote(PS1)}`,
    ...steps.flatMap(([selectors, line, want], i) => [
      ...(selectors ? [pointer(201 + i, lines(selectors))] : []),
      ...(selectors || promptEach ? ["Prompt | Out-Null"] : []),
      want === undefined ? pwshLine(line) : pwshLine(line, `q${i}`),
    ]),
  ].join("\n");
  const driverFile = path.join(TMP, "powershell", `drive-${tag}.ps1`);
  fs.writeFileSync(driverFile, `${script}\n`);
  const result = spawnSync("pwsh", ["-NoLogo", "-NoProfile", "-NonInteractive", "-File", driverFile], {
    cwd: HOME,
    env: { ...process.env, HOME, SPARK_HOME_DIR: CODARA },
    encoding: "utf8",
    timeout: 60000,
  });
  const out = `${result.stdout}${result.stderr}`;
  for (const [i, [, , want, why]] of steps.entries()) {
    if (want === undefined) continue;
    const match = out.match(new RegExp(`@@q${i}:([^@]*)@@`));
    assert.ok(match, `pwsh: probe q${i} missing:\n${out}`);
    assert.equal(match[1], want, `pwsh ${tag}: ${why}`);
  }
}

// ---------------------------------------------------------------------------
// Source pins: the hook contract every script must keep.
// ---------------------------------------------------------------------------

function sourcePins() {
  const scripts = {
    "bashrc.bash": fs.readFileSync(path.join(INTEGRATION, "bashrc.bash"), "utf8"),
    "zshrc.zsh": fs.readFileSync(path.join(INTEGRATION, "zshrc.zsh"), "utf8"),
    "spark.ps1": fs.readFileSync(path.join(INTEGRATION, "spark.ps1"), "utf8"),
  };
  for (const name of Object.keys(scripts)) scripts[name] = scripts[name].replace(/\r\n/g, "\n");
  for (const [name, text] of Object.entries(scripts)) {
    assert.ok(text.includes("SPARK_FOLLOW_ACTIVE_ACCOUNT"), `${name} gates on the follow flag`);
    assert.ok(text.includes("active-cli-env"), `${name} reads the pointer`);
    assert.ok(text.includes("codara-active-cli-env"), `${name} requires the header word`);
    assert.ok(!/\beval\b/.test(text), `${name} must never eval the pointer`);
    assert.ok(!/Invoke-Expression|\biex\b/.test(text), `${name} must never invoke the pointer`);
    assert.ok(text.includes("CODEX_HOME"), `${name} follows CODEX_HOME`);
    assert.ok(!/(?:source|\.)\s+"\$file"/.test(text), `${name} must never source the pointer`);
  }
  for (const name of ["bashrc.bash", "zshrc.zsh"]) {
    const text = scripts[name];
    assert.ok(text.includes('"$claude_root"?*'), `${name} accepts only values under claude-cli/`);
    assert.ok(text.includes('"$codex_root"?*'), `${name} accepts only values under codex-cli/accounts/`);
    assert.ok(text.includes('"$grok_root"?*'), `${name} accepts only values under grok-cli/accounts/`);
    assert.ok(!/\$\(/.test(text.slice(text.indexOf("_spark_follow_active_account()"), text.indexOf("_spark_precmd()"))), `${name} hook forks nothing`);
    assert.ok(!/mapfile|declare -A|typeset -A/.test(text), `${name} stays bash 3.2 safe`);
  }
  assert.ok(
    scripts["spark.ps1"].indexOf("__Spark-FollowActiveAccount\n") > scripts["spark.ps1"].indexOf("function Global:Prompt"),
    "spark.ps1 calls the hook from Global:Prompt",
  );
  assert.ok(
    scripts["spark.ps1"].indexOf("__Spark-FollowActiveAccount\n", scripts["spark.ps1"].indexOf("__SparkAcceptLine = {")) <
      scripts["spark.ps1"].indexOf("::AcceptLine($key, $arg)"),
    "spark.ps1 re-reads the pointer on Enter before AcceptLine",
  );
  assert.ok(
    /_spark_preexec\(\) \{\n\s*_spark_follow_active_account/.test(scripts["zshrc.zsh"]),
    "zshrc.zsh follows the pointer in preexec",
  );
  assert.ok(
    /_spark_follow_trap_hit\(\) \{\n\s*__SPARK_FOLLOW_TRAP_HIT=1\n\s*_spark_follow_active_account/.test(scripts["bashrc.bash"]) &&
      scripts["bashrc.bash"].includes('__SPARK_FOLLOW_TRAP="_spark_follow_trap_hit \\"\\$_\\"${body:+;$body}"'),
    "bashrc.bash follows the pointer from a chained DEBUG trap",
  );
  assert.ok(
    scripts["bashrc.bash"].includes(
      '}__SPARK_FOLLOW_TRAP_HIT=; [ -n \\"\\$__SPARK_FOLLOW_TRAP_HIT\\" ] || { _spark_follow_trap_for \\"\\$(trap -p DEBUG)\\";',
    ),
    "bashrc.bash re-chains its DEBUG trap from the prompt when another hook replaced it",
  );
  const pty = fs.readFileSync(path.join(ROOT, "src", "main", "pty-manager.ts"), "utf8");
  const paneEnv = fs.readFileSync(path.join(ROOT, "src", "main", "pane-environment.ts"), "utf8");
  assert.ok(pty.includes('env.SPARK_FOLLOW_ACTIVE_ACCOUNT = "1"'), "pty-manager exports the flag");
  assert.ok(paneEnv.includes("delete env.SPARK_FOLLOW_ACTIVE_ACCOUNT"), "a pane strips an inherited flag");
  assert.ok(pty.includes("agentShellFollowsActiveAccount: true"), "pty-manager flags user agent panes to follow once the agent exits");
  assert.ok(pty.includes("`--rcfile ${shQuote(rcfile)} -i`"), "a bash agent pane's post-agent shell loads the bundled rcfile");
  assert.ok(paneEnv.includes("env.SPARK_HOME_DIR = codaraHome()"), "a pane exports the home the hook reads");
  // The hooks compare byte-exact prefixes against $SPARK_HOME_DIR, and the
  // pointer values are built from the resolved home: main must export a
  // resolved value or a trailing slash in an override breaks the follow.
  const home = fs.readFileSync(path.join(ROOT, "src", "main", "codara-home.ts"), "utf8");
  assert.ok(home.includes("path.resolve(override.trim())"), "codaraHome() normalizes the override like the managed roots do");
  pass("source pins: the three hooks keep the contract");
}

async function main() {
  sourcePins();
  const pwsh = spawnSync(process.platform === "win32" ? "where" : "which", ["pwsh"], { encoding: "utf8" });
  assert.ok(SHELLS.length > 0 || pwsh.status === 0, "no supported shell found to drive");
  ownLoginNamesScenario();
  for (const shell of SHELLS) {
    await followScenario(shell);
    await dialogScenario(shell);
    await agentLeftoverScenario(shell);
    await codexScenario(shell);
    await customPersonalScenario(shell);
    await noFlagScenario(shell);
    await followOnlyScenario(shell);
    await noIntegrationScenario(shell);
  }
  if (pwsh.status === 0) {
    pwshScenario();
  } else {
    console.log("SKIP pwsh: not on PATH");
  }
  console.log(`\nPASS shell integration active env: ${passes} checks`);
}

main()
  .then(() => process.exit(0))
  .catch((error) => {
    console.error(error);
    process.exit(1);
  })
  .finally(() => {
    fs.rmSync(TMP, { recursive: true, force: true });
  });

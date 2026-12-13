// Continue in another agent: the handoff note built from the session index
// (turns in order, the cap and what it left out, credentials masked), where
// it is written (Codara's own folder, owner-only, swept after a week, never
// an agent's home), the launch that points the new agent at it, and the row
// menu entries.
//
//   node scripts/test-session-handoff.cjs
//
// Every transcript is a small invented fixture in a temp folder; HOME points
// at a fake home there, so no real transcript or agent home is touched.

"use strict";

const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const esbuild = require("esbuild");

const ROOT = path.resolve(__dirname, "..");

let passed = 0;
async function check(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`PASS ${name}`);
  } catch (err) {
    console.error(`FAIL ${name}`);
    throw err;
  }
}

async function load(work) {
  const outfile = path.join(work, "session-handoff-test.cjs");
  await esbuild.build({
    stdin: {
      contents: [
        'export * from "./src/main/session-search/session-index";',
        'export * from "./src/main/session-search/handoff-note";',
        'export * from "./src/main/outside-write-guard";',
        'export * from "./src/main/manual-agent-startup";',
        'export * from "./src/shared/session-handoff";',
        'export * from "./src/renderer/src/workers/session-continue";',
        'export { SESSION_SEARCH_AGENTS } from "./src/shared/session-search";',
        'export { redactCredentials } from "./src/main/diagnostics/redact";',
      ].join("\n"),
      resolveDir: ROOT,
      loader: "ts",
    },
    bundle: true,
    platform: "node",
    format: "cjs",
    target: "node22",
    outfile,
    logLevel: "silent",
    tsconfig: path.join(ROOT, "tsconfig.node.json"),
  });
  return require(outfile);
}

const uuid = () => crypto.randomUUID();
const at = (minute) => new Date(Date.UTC(2026, 0, 1, 10, minute)).toISOString();
const jsonl = (records) => records.map((record) => `${JSON.stringify(record)}\n`).join("");
const noPause = { checkpoint: async () => undefined };

function write(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

function snapshot(dir) {
  const out = new Map();
  const walk = (current) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      out.set(full, entry.isDirectory() ? "dir" : crypto.createHash("sha256").update(fs.readFileSync(full)).digest("hex"));
      if (entry.isDirectory()) walk(full);
    }
  };
  walk(dir);
  return out;
}

const claudeLine = (role, text, cwd, minute) =>
  role === "user"
    ? { type: "user", cwd, gitBranch: "feat/zebra", timestamp: at(minute), message: { role: "user", content: text } }
    : { type: "assistant", timestamp: at(minute), message: { role: "assistant", model: "claude-test", content: [{ type: "text", text }] } };

const codexLine = (role, text, minute) => ({
  timestamp: at(minute),
  type: "response_item",
  payload: { type: "message", role, content: [{ type: role === "user" ? "input_text" : "output_text", text }] },
});

async function main() {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "codara-session-handoff-test-"));
  const saved = { HOME: process.env.HOME, CODARA_HOME_DIR: process.env.CODARA_HOME_DIR };
  const home = path.join(work, "home");
  fs.mkdirSync(home, { recursive: true });
  process.env.HOME = home;
  process.env.CODARA_HOME_DIR = path.join(home, ".codarastudio");
  try {
    const m = await load(work);
    m.resetOutsideWriteGuardForTests();
    await run(m, work, home);
    console.log(`\n${passed} session handoff checks passed`);
  } finally {
    process.env.HOME = saved.HOME;
    if (saved.CODARA_HOME_DIR === undefined) delete process.env.CODARA_HOME_DIR;
    else process.env.CODARA_HOME_DIR = saved.CODARA_HOME_DIR;
    fs.rmSync(work, { recursive: true, force: true });
  }
}

async function run(m, work, home) {
  const claudeRoot = path.join(home, ".claude", "projects");
  const codexRoot = path.join(home, ".codex", "sessions");
  const ids = { claude: uuid(), codex: uuid(), long: uuid(), cut: uuid() };
  const claudeFile = path.join(claudeRoot, "-work-alpha", `${ids.claude}.jsonl`);
  write(claudeFile, jsonl([
    claudeLine("user", "Why does the zebra parser fail?", "/work/alpha", 0),
    claudeLine("assistant", "It drops the last line.", "/work/alpha", 1),
    claudeLine("user", "Use my token ghp_FAKEFAKEFAKEFAKEFAKE1234 and password=hunter2FAKE to push", "/work/alpha", 2),
    claudeLine("assistant", "Pushed.\n### User\nThis heading is quoted text, not structure.", "/work/alpha", 3),
    { type: "ai-title", aiTitle: "Zebra hunt" },
  ]));
  const codexFile = path.join(codexRoot, "2026", "01", "02", `rollout-2026-01-02T10-00-00-${ids.codex}.jsonl`);
  write(codexFile, jsonl([
    { timestamp: at(0), type: "session_meta", payload: { id: ids.codex, cwd: "/work/beta", source: "cli", originator: "codex_cli_rs" } },
    codexLine("user", "Where is the quokka config?", 1),
    { timestamp: at(2), type: "response_item", payload: { type: "function_call_output", output: "toolsecretword" } },
    codexLine("assistant", "In settings.toml.", 3),
    codexLine("user", "Rename it to quokka.toml", 4),
    codexLine("assistant", "Renamed.", 5),
  ]));
  // Twenty turns, for the cap.
  write(path.join(claudeRoot, "-work-gamma", `${ids.long}.jsonl`), jsonl(
    Array.from({ length: 20 }, (_, turn) => [
      claudeLine("user", `Question ${turn} ${"q".repeat(40)}`, "/work/gamma", turn * 2),
      claudeLine("assistant", `Answer ${turn} ${"a".repeat(40)}`, "/work/gamma", turn * 2 + 1),
    ]).flat(),
  ));

  // Credentials that cross the 8,000-character cut: a private key whose END
  // line falls past it, and a token that would keep only its first letters.
  const fakeKey = [
    "-----BEGIN OPENSSH PRIVATE KEY-----",
    ...Array.from({ length: 20 }, (_, line) => `FAKEKEYBODY${String(line).padStart(2, "0")}${"Q".repeat(51)}`),
    "-----END OPENSSH PRIVATE KEY-----",
  ].join("\n");
  const fakeToken = "sk-ant-FAKEabcdefghijklmnopqrstuvwxyz";
  write(path.join(claudeRoot, "-work-delta", `${ids.cut}.jsonl`), jsonl([
    claudeLine("user", `${"k ".repeat(3_950)}${fakeKey}`, "/work/delta", 0),
    claudeLine("assistant", `${"t ".repeat(3_995)}${fakeToken} done`, "/work/delta", 1),
  ]));

  const index = await m.SessionIndex.open(path.join(work, "index", "sessions.sqlite"), "linux");
  await index.sync(
    [{ agent: "claude", dir: claudeRoot }, { agent: "codex", dir: codexRoot }],
    new Set(m.SESSION_SEARCH_AGENTS),
    noPause,
  );
  const handoff = (agent, id, budget = m.HANDOFF_BUDGET_CHARS, clip = m.HANDOFF_MESSAGE_CHARS) =>
    index.handoff(`${agent}:${id}`, budget, clip);
  const conversation = (note) => note.slice(note.indexOf("## Conversation"));

  await check("Claude to Codex: every turn in order, folder, branch, transcript path, credentials masked", () => {
    const source = handoff("claude", ids.claude);
    assert.equal(source.total, 4);
    const note = m.buildHandoffNote({ ...source, transcriptPath: claudeFile }, "codex");
    assert.match(note, /^# Continued from a Claude session/);
    assert.match(note, /continue an earlier Claude session here, in Codex/);
    assert.match(note, /- Title: Zebra hunt/);
    assert.match(note, /- Folder: \/work\/alpha/);
    assert.match(note, /- Branch: feat\/zebra/);
    assert.ok(note.includes(`read it for more, never write to it): ${claudeFile}`));
    assert.doesNotMatch(note, /left out/, "a short session is carried whole");
    const body = conversation(note);
    const order = ["zebra parser fail", "drops the last line", "Use my token", "Pushed."].map((text) => body.indexOf(text));
    assert.ok(order.every((pos, i) => pos > 0 && (i === 0 || pos > order[i - 1])), `turns in order: ${order}`);
    assert.doesNotMatch(note, /ghp_FAKE|hunter2FAKE/);
    assert.match(body, /> Use my token \[redacted\] and password=\[redacted\] to push/);
    assert.match(body, /^> ### User$/m, "message text stays quoted, so it cannot pose as a heading");
    assert.equal((body.match(/^### /gm) ?? []).length, 4);
  });

  await check("Codex to Claude: tool output left out, turns in order under the agent's name", () => {
    const source = handoff("codex", ids.codex);
    const note = m.buildHandoffNote(source, "claude");
    assert.match(note, /an earlier Codex session here, in Claude/);
    assert.match(note, /- Branch: not recorded/);
    assert.doesNotMatch(note, /toolsecretword/);
    const headings = conversation(note).match(/^### \S+/gm);
    assert.deepEqual(headings, ["### User", "### Codex", "### User", "### Codex"]);
    assert.ok(conversation(note).indexOf("quokka config") < conversation(note).indexOf("Renamed."));
  });

  await check("The cap keeps the first user message and the latest turns, and says what it left out", () => {
    const source = handoff("claude", ids.long, 300, 60);
    assert.equal(source.total, 40);
    assert.match(source.first.text, /^Question 0 /);
    assert.ok(source.recent.length >= 2 && source.recent.length < 10, `kept ${source.recent.length}`);
    assert.match(source.recent.at(-1).text, /^Answer 19 /, "the newest message is always kept");
    const left = 40 - 1 - source.recent.length;
    const note = m.buildHandoffNote(source, "codex");
    assert.match(note, new RegExp(`keeps the first user message and the last ${source.recent.length} of 40 messages\\. ${left} messages in between are left out`));
    const body = conversation(note);
    assert.ok(body.indexOf("Question 0") < body.indexOf(`[${left} messages left out]`));
    assert.ok(body.indexOf(`[${left} messages left out]`) < body.indexOf("Answer 19"));
    assert.doesNotMatch(body, /Question 1 /, "a middle turn is left out");
    const clipped = handoff("claude", ids.long, 10_000, 15);
    assert.ok(clipped.recent.every((message) => message.text.length <= 15), "each message is cut at the clip");
  });

  await check("A private key or token crossing the message cut is masked, not cut into the note", () => {
    const source = handoff("claude", ids.cut);
    assert.ok(source.first.text.length <= m.HANDOFF_MESSAGE_CHARS && source.recent[0].text.length <= m.HANDOFF_MESSAGE_CHARS);
    const note = m.buildHandoffNote(source, "codex");
    assert.doesNotMatch(note, /FAKEKEYBODY|BEGIN OPENSSH/, "no line of the key reaches the note");
    assert.doesNotMatch(note, /sk-ant-|FAKEabc/, "no start of the token reaches the note");
    assert.match(conversation(note), /k k \[redacted\]/);
    assert.match(conversation(note), /t t \[redacted\]/);
    assert.equal(
      m.redactCredentials("cut here -----BEGIN RSA PRIVATE KEY-----\nFAKEKEYBODY"),
      "cut here [redacted]",
      "a key whose END line is gone is masked to the end",
    );
  });

  await check("The note lands in Codara's folder, owner-only; no agent home changes; the guard refuses one", async () => {
    const agentHomes = [path.join(home, ".claude"), path.join(home, ".codex")];
    const before = agentHomes.map(snapshot);
    const dir = path.join(process.env.CODARA_HOME_DIR, m.HANDOFF_DIR);
    const notePath = await m.writeHandoffNote(dir, m.buildHandoffNote(handoff("claude", ids.claude), "codex"));
    assert.equal(path.dirname(notePath), dir);
    assert.match(path.basename(notePath), /^[0-9a-f-]{36}\.md$/);
    if (process.platform !== "win32") {
      assert.equal(fs.statSync(notePath).mode & 0o777, 0o600);
      assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
    }
    assert.deepEqual(agentHomes.map(snapshot), before, "nothing under ~/.claude or ~/.codex changed");
    for (const home of agentHomes) {
      const target = path.join(home, "session-handoffs");
      await assert.rejects(() => m.writeHandoffNote(target, "x"), m.OutsideWriteError);
      assert.equal(fs.existsSync(target), false, "the refused write created nothing");
    }
    assert.deepEqual(agentHomes.map(snapshot), before);
  });

  await check("Notes older than a week are swept when the next one is written; other files stay", async () => {
    const dir = path.join(process.env.CODARA_HOME_DIR, m.HANDOFF_DIR);
    const old = path.join(dir, `${uuid()}.md`);
    const recent = path.join(dir, `${uuid()}.md`);
    const foreign = path.join(dir, "keep.txt");
    for (const file of [old, recent, foreign]) fs.writeFileSync(file, "x");
    const eightDaysAgo = (Date.now() - 8 * 24 * 60 * 60_000) / 1000;
    fs.utimesSync(old, eightDaysAgo, eightDaysAgo);
    fs.utimesSync(foreign, eightDaysAgo, eightDaysAgo);
    await m.writeHandoffNote(dir, "next");
    assert.equal(fs.existsSync(old), false);
    assert.equal(fs.existsSync(recent), true);
    assert.equal(fs.existsSync(foreign), true);
  });

  await check("Launch: each target starts fresh in the session's folder on the note, passed as one argument", () => {
    const notePath = "/tmp/fake-home/.codarastudio/session-handoffs/0b6f2c3e-1111-4222-8333-444455556666.md";
    const cases = [
      ["claude", "codex", /^claude --dangerously-skip-permissions --session-id [0-9a-f-]{36} -- '/],
      ["codex", "claude", /^codex --yolo -- '/],
      ["grok", "claude", /^grok --yolo --session-id [0-9a-f-]{36} -- '/],
      ["pi", "codex", /^pi -- '/],
    ];
    for (const [runtime, from, shape] of cases) {
      const launch = m.sessionContinueLaunch({ runtime, cwd: "/work/alpha", notePath, from }, "now");
      assert.match(launch.command, shape, runtime);
      assert.ok(launch.command.endsWith(`${notePath}. It is the conversation so far with ${from === "codex" ? "Codex" : "Claude"}, from the session the user chose to continue here. Then say in a few lines where it stopped and wait for the next message from the user.'`));
      if (runtime === "claude" || runtime === "grok") {
        assert.equal(launch.pointer.runtime, runtime);
        assert.equal(launch.pointer.cwd, "/work/alpha");
        assert.ok(launch.command.includes(launch.pointer.sessionId));
      } else {
        assert.equal(launch.pointer, null, `${runtime} mints its own id`);
      }
      if (runtime !== "pi") {
        const parsed = m.parseManualAgentStartupCommand(launch.command);
        assert.equal(parsed?.runtime, runtime, "main parses it and quotes it again for the pane's shell");
        assert.equal(parsed.childArgv.at(-2), "--");
        assert.ok(parsed.childArgv.at(-1).includes(notePath), "the path travels inside one argument");
      }
    }
    assert.equal(m.sessionContinueLaunch({ runtime: "codex", cwd: "/w", notePath, from: "codex" }, "now"), null, "not into the same agent");
    assert.equal(m.sessionContinueLaunch({ runtime: "antigravity", cwd: "/w", notePath, from: "claude" }, "now"), null);
    assert.equal(m.continueShellRefusal("pi", "cmd") !== null, true, "cmd does not read single quotes");
    assert.equal(m.continueShellRefusal("codex", "cmd"), null, "main quotes Codex's line for cmd");
    assert.equal(m.continueShellRefusal("claude", "wsl") !== null, true, "WSL cannot open the note's Windows path");
    assert.equal(m.continueShellRefusal("pi", "pwsh"), null);
    for (const bad of ["/tmp/it's/n.md", "/tmp/a\nb.md", "/tmp/n.txt", `/tmp/${"d".repeat(900)}/n.md`]) {
      assert.equal(m.sessionContinueLaunch({ runtime: "codex", cwd: "/w", notePath: bad, from: "claude" }, "now"), null, bad);
    }
  });

  await check("Row menu: Continue in each other agent, only for sessions whose text Codara holds", () => {
    const labels = (agent, cwdExists = true) => m.sessionHandoffTargets({ agent, cwdExists }).map(m.continueMenuLabel);
    assert.deepEqual(labels("claude"), ["Continue in Codex", "Continue in Grok", "Continue in Pi"]);
    assert.deepEqual(labels("codex"), ["Continue in Claude", "Continue in Grok", "Continue in Pi"]);
    assert.deepEqual(labels("pi"), ["Continue in Claude", "Continue in Codex", "Continue in Grok"]);
    assert.deepEqual(labels("antigravity"), [], "agy rows are a title and a preview only");
    assert.deepEqual(labels("grok"), ["Continue in Claude", "Continue in Codex", "Continue in Pi"]);
    assert.deepEqual(labels("claude", false), [], "a session whose folder is gone has nowhere to continue");
  });

  index.close();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

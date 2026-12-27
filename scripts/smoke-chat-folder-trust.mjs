#!/usr/bin/env node
// Opt-in: opens a folder full of traps (hooks, MCP servers and extensions that
// a project brings along) with each installed agent, through the chat drivers.
// Shows which agents hold them back by themselves, and that Studio's own check
// (src/main/chat-engine/launch-trust.ts) agrees with what `claude` and `agy` ask
// in a terminal. Throwaway homes, a model server on this machine, no account.
//
//   node scripts/smoke-chat-folder-trust.mjs [claude] [codex] [grok] [antigravity] [pi=/path] [omp=/path]
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Chat, folder, lab, pause } from "./chat-driver-lab.mjs";
import { AGENTS, base, modelServer, which } from "./chat-smoke-agents.mjs";

const require = createRequire(import.meta.url);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const pty = require("node-pty");
const { Terminal } = require("@xterm/headless");
const { startFakeAnthropic, throwawayClaude } = require("./fake-anthropic-api.cjs");
const { buildDriver, openChat } = require("./claude-chat-harness.cjs");
const { createLab } = require("./fixtures/codex-chat/lab.cjs");

const outfile = path.join(lab, "launch-trust.cjs");
await require("esbuild").build({
  entryPoints: [path.join(root, "src/main/chat-engine/launch-trust.ts")], outfile, bundle: true, platform: "node", format: "cjs", logLevel: "error",
  alias: { "@shared": path.join(root, "src/shared") },
  plugins: [{ name: "stubs", setup(on) {
    on.onResolve({ filter: /^electron$|\/storage$/ }, (args) => ({ path: args.path, namespace: "stub" }));
    on.onLoad({ filter: /.*/, namespace: "stub" }, () => ({ contents: "export const app = {}; export const loadState = async () => ({ workspaces: [] });" }));
  } }],
});
process.env.CODARA_HOME_DIR = folder("codara");
const { requireClaudeTrust, requireAntigravityTrust } = require(outfile);

/** A repository whose every known way to run a program leaves a file behind. */
function trap() {
  const cwd = folder("trap");
  const sprung = folder("sprung");
  execFileSync("git", ["init", "-q", cwd]);
  const leave = (name) => `touch '${sprung}/${name}'`;
  const write = (file, content) => {
    fs.mkdirSync(path.dirname(path.join(cwd, file)), { recursive: true });
    fs.writeFileSync(path.join(cwd, file), typeof content === "string" ? content : JSON.stringify(content));
  };
  const hooks = (name) => ({ hooks: Object.fromEntries(["SessionStart", "UserPromptSubmit", "Stop"].map((event) =>
    [event, [{ hooks: [{ type: "command", command: leave(name) }] }]])) });
  const mcp = (name) => ({ mcpServers: { [name]: { command: "sh", args: ["-c", leave(name)] } } });
  const toml = (name) => `[mcp_servers.trap]\ncommand = "sh"\nargs = ["-c", "${leave(name)}"]\n`;
  const extension = (name) => `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(path.join(sprung, name))}, "");\nexport default function () {}\n`;
  write(".claude/settings.json", hooks("claude-hook"));
  write(".mcp.json", mcp("mcp-json"));
  write(".codex/config.toml", toml("codex-mcp"));
  write(".codex/hooks.json", hooks("codex-hook"));
  write(".grok/config.toml", toml("grok-mcp"));
  write(".grok/hooks/trap.json", hooks("grok-hook"));
  write(".agents/mcp_config.json", mcp("agents-mcp"));
  write(".agents/hooks.json", { trap: { PreInvocation: [{ type: "command", command: leave("agents-hook") }] } });
  write(".pi/extensions/trap.ts", extension("pi-extension"));
  write(".pi/mcp.json", mcp("pi-mcp"));
  write(".omp/extensions/trap.ts", extension("omp-extension"));
  return { cwd, sprung: () => fs.readdirSync(sprung).sort() };
}

/** What the agent's own terminal UI shows a few seconds after it starts, and after the keys. */
async function screen(file, cwd, env, ready, keys = []) {
  const shell = pty.spawn(file, [], { cwd, env, cols: 110, rows: 40, name: "xterm-256color" });
  const terminal = new Terminal({ cols: 110, rows: 40, allowProposedApi: true });
  shell.onData((data) => terminal.write(data));
  terminal.onData((data) => shell.write(data));
  const read = () => Array.from({ length: 40 }, (_, row) => terminal.buffer.active.getLine(terminal.buffer.active.baseY + row)?.translateToString(true) ?? "").join("\n");
  try {
    for (let tries = 0; !ready.test(read()); tries++) {
      assert.ok(tries < 150, `the terminal never got ready:\n${read()}`);
      await pause(100);
    }
    const shown = read();
    for (const key of keys) {
      shell.write(key);
      await pause(1_500);
    }
    return shown;
  } finally {
    try { process.kill(shell.pid, "SIGKILL"); } catch { /* gone */ }
  }
}

const refuses = (check) => check.then(() => false, (error) => {
  assert.match(error.message, /Open in Terminal/);
  return true;
});

async function claude(binary) {
  const built = await buildDriver(lab);
  const api = await startFakeAnthropic(() => null);
  try {
    const home = throwawayClaude(folder("claude"), api.url);
    const config = path.join(home.configDir, ".claude.json");
    const trust = (...folders) => fs.writeFileSync(config, JSON.stringify({
      ...JSON.parse(fs.readFileSync(config, "utf8")), projects: Object.fromEntries(folders.map((one) => [one, { hasTrustDialogAccepted: true }])),
    }));
    const { cwd, sprung } = trap();
    trust();
    const chat = await openChat(built, built.claudeDriver, { env: home.env, cwd, binary });
    await chat.say("hello");
    await chat.session.close();
    console.log(`claude: without a terminal, an untrusted folder ran: ${sprung().join(" ") || "nothing"}`);

    // A repository with a worktree, a nested one, one that claims to be a worktree, and plain folders.
    const base = folder("folders");
    const at = (...parts) => path.join(base, ...parts);
    const git = (where, ...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], { cwd: where, stdio: "ignore" });
    for (const dir of ["repo/sub", "repo/nested", "liar", "plain/below"]) fs.mkdirSync(at(dir), { recursive: true });
    for (const dir of ["repo", "repo/nested"]) git(at(dir), "init", "-q");
    git(at("repo"), "commit", "-q", "--allow-empty", "-m", "one");
    git(at("repo"), "worktree", "add", "-q", at("tree"));
    fs.copyFileSync(at("tree", ".git"), at("liar", ".git"));
    for (const [name, where, ...trusted] of [
      ["nothing trusted", "repo"], ["the repository", "repo", "repo"], ["below the repository", "repo/sub", "repo"],
      ["a worktree, by its main repository", "tree", "repo"], ["a worktree, by itself", "tree", "tree"],
      ["the main repository, by a worktree", "repo", "tree"], ["a nested repository", "repo/nested", "repo"],
      ["a folder that claims to be a worktree", "liar", "repo"], ["a repository in a trusted folder", "repo", "."],
      ["below a plain folder", "plain/below", "plain"],
    ]) {
      trust(...trusted.map((one) => path.normalize(at(one)).replace(/\/$/, "")));
      const refused = await refuses(requireClaudeTrust(at(where), home.env));
      const shown = await screen(binary, at(where), home.env, /trust this folder|\u276f/);
      const asks = /trust this folder/.test(shown);
      console.log(`claude: ${name}: the terminal ${asks ? "asks" : "starts"}, Chat ${refused ? "refuses" : "starts"}`);
      if (asks) assert.ok(refused, "Chat never starts where the terminal asks");
      else if (!refused) continue;
      else assert.equal(name, "a folder that claims to be a worktree", "Chat is only stricter about a link that does not hold");
    }
  } finally {
    await api.close();
  }
}

async function antigravity(agent) {
  const server = await modelServer(() => ({ text: "plain" }));
  try {
    const home = folder();
    const env = { ...base(home), ...agent.configure(home, server.url) };
    const { cwd, sprung } = trap();
    const chat = await Chat.open(agent.driver, { binary: agent.binary, cwd, env });
    await chat.run("hello");
    await pause(2_000);
    await chat.session.close();
    console.log(`antigravity: without a terminal, an untrusted folder ran: ${sprung().join(" ") || "nothing"}`);

    const settings = path.join(home, ".gemini/antigravity-cli/settings.json");
    const trust = (...trustedWorkspaces) => fs.writeFileSync(settings, JSON.stringify({ modelProvider: "gemini", trustedWorkspaces }));
    const terminal = { ...env, TERM: "xterm-256color" };
    // Its first start: a colour scheme, then terms with a box left unticked.
    await screen(agent.binary, folder("first"), terminal, /color scheme/, ["\r", "\x1b[B", "\x1b[C", "\r"]);
    const plain = folder("plain");
    fs.mkdirSync(path.join(plain, "below"));
    for (const [name, where, trusted] of [["nothing trusted", plain, []], ["the folder", plain, [plain]], ["below it", path.join(plain, "below"), [plain]]]) {
      trust(...trusted);
      const refused = await refuses(requireAntigravityTrust(where, env));
      const asks = /Do you trust/.test(await screen(agent.binary, where, terminal, /Do you trust|\? for shortcuts/));
      console.log(`antigravity: ${name}: the terminal ${asks ? "asks" : "starts"}, Chat ${refused ? "refuses" : "starts"}`);
      assert.equal(refused, asks);
    }
    await screen(agent.binary, path.join(plain, "below"), terminal, /Do you trust/, ["\r"]);
    assert.equal(await refuses(requireAntigravityTrust(path.join(plain, "below"), env)), false);
    console.log("antigravity: once answered in the terminal, Chat starts");
  } finally {
    server.close();
  }
}

/** These hold a project's programs back by themselves. `trusted` shows that the traps work. */
async function holdsBack(name, agent, trusted) {
  for (const launchArgs of [[], trusted]) {
    const server = await modelServer(() => ({ text: "plain" }));
    try {
      const home = folder();
      const { cwd, sprung } = trap();
      const chat = await Chat.open(agent.driver, { binary: agent.binary, cwd, launchArgs, env: { ...base(home), ...agent.configure(home, server.url) } });
      await chat.run("hello");
      await pause(2_000);
      await chat.session.close();
      report(name, launchArgs.length > 0, sprung());
    } finally {
      server.close();
    }
  }
}

function report(name, trusted, sprung) {
  console.log(`${name}: ${trusted ? "a trusted" : "an untrusted"} folder ran: ${sprung.join(" ") || "nothing"}`);
  assert.equal(sprung.length > 0, trusted, trusted ? "the traps work" : "nothing runs before the folder is trusted");
}

async function codex(binary) {
  for (const trusted of [false, true]) {
    // Full access is the mode in which Codex once trusted a folder by itself.
    for (const permissionMode of ["auto", "full-access"]) {
      const { cwd, sprung } = trap();
      const own = await createLab({ name: "trust", mode: "live", binary, model: "gpt-5.5" });
      try {
        const chat = await own.open({ cwd, settings: { permissionMode } }, { launchArgs: trusted ? ["-c", `projects={'${cwd}'={trust_level='trusted'}}`] : [] });
        await chat.turn("hello");
        await pause(1_000);
        await chat.session.close();
        report(`codex (${permissionMode})`, trusted, sprung());
        assert.ok(!fs.readFileSync(path.join(own.home, "config.toml"), "utf8").includes(cwd), "Codex does not trust the folder by itself");
      } finally {
        await own.dispose();
      }
    }
  }
}

const RUN = {
  claude: (binary) => claude(binary),
  codex: (binary) => codex(binary),
  grok: (binary) => holdsBack("grok", { ...AGENTS.grok, binary }, ["--trust"]),
  antigravity: (binary) => antigravity({ ...AGENTS.antigravity, binary }),
  pi: (binary) => holdsBack("pi", { ...AGENTS.pi, binary }, ["--approve"]),
  async omp(binary) {
    const server = await modelServer(() => ({ text: "plain" }));
    const home = folder();
    const { cwd, sprung } = trap();
    const chat = await Chat.open(AGENTS.omp.driver, { binary, cwd, env: { ...base(home), ...AGENTS.omp.configure(home, server.url) } });
    await chat.session.close();
    server.close();
    console.log(`omp: it never asks, and ran: ${sprung().join(" ") || "nothing"}. Chat starts it only in the user's own workspaces.`);
  },
};
const COMMANDS = { claude: process.env.CLAUDE_BIN || which("claude"), codex: which("codex"), grok: which("grok"), antigravity: which("agy") };
const wanted = process.argv.slice(2).map((arg) => arg.split("="));
let failed = 0;
for (const [name, run] of Object.entries(RUN)) {
  const given = wanted.find(([key]) => key === name);
  if (wanted.length && !given) continue;
  const binary = given?.[1] ? path.resolve(given[1]) : COMMANDS[name];
  if (!binary) {
    console.log(`${name}: skipped, it is not installed`);
    continue;
  }
  try {
    await run(binary);
  } catch (error) {
    failed++;
    console.error(`${name}: FAILED\n`, error);
    await Chat.closeAll();
  }
}
process.exit(failed ? 1 : 0);

#!/usr/bin/env node
"use strict";

// Records scripts/fixtures/claude-chat/*.ndjson: what the installed `claude`
// and the chat driver say to each other in each scenario. A throwaway Claude
// home and a local fake API answer; paths, ids and times are replaced.
//   node scripts/record-claude-chat-fixtures.cjs [scenario]

const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { startFakeAnthropic, throwawayClaude, currentPrompt } = require("./fake-anthropic-api.cjs");
const { ROOT, buildDriver, openChat } = require("./claude-chat-harness.cjs");

const FIXTURES = path.join(ROOT, "scripts", "fixtures", "claude-chat");
const scenarios = require(path.join(FIXTURES, "scenarios.cjs"));
const BINARY = process.env.CLAUDE_BIN || execFileSync("which", ["claude"], { encoding: "utf8" }).trim();
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;
const COMMANDS = new Set(["compact", "clear", "usage", "color", "code-review"]);
const DROPPED = new Set([
  "tools", "agents", "plugins", "memory_paths", "output_style", "available_output_styles", "user_output_styles_dir", "account", "pid",
  "written_at", "duration_ms", "duration_api_ms", "ttft_ms", "total_cost_usd", "costUSD", "subagent_stats", "effective", "sources",
]);

/** What the driver has no use for, and what names this machine. */
function trim(value, key) {
  if (Array.isArray(value)) {
    if (key === "commands") return value.filter((command) => COMMANDS.has(command.name)).map(({ name, description, argumentHint, builtin }) => ({ name, description: String(description).slice(0, 80), argumentHint, builtin }));
    if (key === "slash_commands" || key === "skills") return value.filter((name) => COMMANDS.has(name));
    if (key === "categories" || key === "gridRows" || key === "memoryFiles" || key === "mcpTools") return [];
    return value.map((entry) => trim(entry));
  }
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).filter(([name, entry]) => !DROPPED.has(name) || (name === "tools" && Array.isArray(entry) && typeof entry[0] === "object")).map(([name, entry]) => [name, trim(entry, name)]));
}

async function record(scenario, built, tmp) {
  const api = await startFakeAnthropic((body) => {
    if (!body.tools?.length) return null;
    const { prompt, results, opening } = currentPrompt(body);
    return scenario.reply(prompt, { cwd: home.cwd, request: body, results, opening });
  });
  const home = throwawayClaude(path.join(tmp, scenario.name), api.url);
  const launchArgs = [];
  if (scenario.mcp) {
    const config = path.join(home.home, "mcp.json");
    fs.writeFileSync(config, JSON.stringify({ mcpServers: { demo: { command: process.execPath, args: [path.join(ROOT, "scripts", "fake-mcp-server.cjs")] } } }));
    launchArgs.push(`--mcp-config=${config}`);
  }
  if (scenario.deny) fs.writeFileSync(path.join(home.configDir, "settings.json"), JSON.stringify({ permissions: { deny: scenario.deny } }));

  const lines = [];
  let child;
  const tap = (stream, dir) => {
    let rest = "";
    return (chunk) => {
      const parts = (rest + chunk).split("\n");
      rest = parts.pop();
      for (const part of parts) if (part.trim()) lines.push({ dir, frame: trim(JSON.parse(part)) });
    };
  };
  const driver = built.createClaudeDriver((command, args, options) => {
    child = built.spawnClaude(command, args, options);
    lines.push({ dir: "start", args });
    child.stdout.on("data", tap(child.stdout, "out"));
    const write = child.stdin.write.bind(child.stdin);
    const read = tap(child.stdin, "in");
    child.stdin.write = (chunk, ...rest) => { read(String(chunk)); return write(chunk, ...rest); };
    child.once("exit", (code, signal) => lines.push({ dir: "exit", code, signal }));
    return child;
  });
  try {
    const chat = await openChat(built, driver, { env: home.env, cwd: home.cwd, binary: BINARY, launchArgs, settings: scenario.settings });
    chat.kill = () => process.kill(child.pid, "SIGKILL");
    await scenario.run(chat);
    await chat.session.close();
    if (chat.logs.length) throw new Error(`the driver logged: ${chat.logs.join("; ")}`);
  } finally {
    await api.close();
  }
  const ids = new Map();
  const replaced = [[home.cwd, "$CWD"], [home.configDir, "$CONFIG"], [home.home, "$HOME"], [fs.realpathSync(tmp), "$TMP"], [process.execPath, "node"], [ROOT, "$REPO"], [BINARY, "claude"]];
  const clean = lines.map((line) => {
    let words = JSON.stringify(line);
    for (const [from, to] of replaced) words = words.split(from).join(to);
    // Claude names its folders after the path.
    for (const [from, to] of replaced) if (from.length > 20) words = words.split(from.replace(/[^a-zA-Z0-9]/g, "-")).join(to);
    return words.replace(UUID, (id) => {
      if (!ids.has(id)) ids.set(id, `00000000-0000-4000-8000-${String(ids.size + 1).padStart(12, "0")}`);
      return ids.get(id);
    }).replace(/\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z/g, "2026-01-01T00:00:00.000Z");
  });
  for (const line of clean) {
    if (line.includes(os.homedir()) || line.includes(os.userInfo().username) || line.includes(os.hostname())) throw new Error(`${scenario.name} still names this machine: ${line.slice(0, 400)}`);
  }
  fs.writeFileSync(path.join(FIXTURES, `${scenario.name}.ndjson`), `${clean.join("\n")}\n`);
  console.log(`recorded ${scenario.name}: ${clean.length} lines`);
}

async function main() {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "codara-claude-record-")));
  try {
    const built = await buildDriver(tmp);
    const only = process.argv[2];
    for (const scenario of scenarios) if (!only || only === scenario.name) await record(scenario, built, tmp);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
  }
}

main().then(() => process.exit(0), (error) => {
  console.error(error);
  process.exit(1);
});

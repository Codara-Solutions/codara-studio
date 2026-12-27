#!/usr/bin/env node
"use strict";

// Opt-in: drives the installed `claude` through the chat driver, then opens the
// same session with `claude --resume` in a terminal, back and forth. It uses a
// throwaway Claude home and a local fake API: no login, network or subscription.
//   npm run smoke:claude-chat-driver            CLAUDE_BIN=/path/to/claude to pick one

const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const pty = require("node-pty");
const { startFakeAnthropic, throwawayClaude, currentPrompt, sleep } = require("./fake-anthropic-api.cjs");
const { ROOT, buildDriver, openChat } = require("./claude-chat-harness.cjs");

const TMP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "codara-claude-chat-")));
const BINARY = process.env.CLAUDE_BIN || execFileSync("which", ["claude"], { encoding: "utf8" }).trim();
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");

// Odd enough to find among the machine's other processes.
const SERVER = `300.${process.pid}`;

const say = (text) => ({ blocks: [{ type: "text", text }] });
let calls = 0;
const use = (name, input) => ({ blocks: [{ type: "tool_use", id: `toolu_smoke_${++calls}`, name, input }] });

function reply(cwd) {
  return (body) => {
    if (!body.tools?.length) return say("A title");
    const { prompt: text, results, message } = currentPrompt(body);
    if (results) {
      const wrote = /plans\/[^\s]+\.md/.test(results.at(-1)) && results.length === 1 && text.includes("PLAN");
      return wrote ? use("ExitPlanMode", {}) : say("After the tool.");
    }
    if (text.includes("WRITE")) return use("Write", { file_path: path.join(cwd, "made.txt"), content: "one\ntwo\n" });
    if (text.includes("QUESTION")) return use("AskUserQuestion", { questions: [{ question: "Which colour?", header: "Colour", multiSelect: false, options: [{ label: "Red", description: "warm" }, { label: "Blue", description: "cold" }] }] });
    // In plan mode Claude is told which file the plan goes in.
    if (text.includes("PLAN")) return use("Write", { file_path: /(\/[^\s"`]+\/plans\/[^\s"`]+?\.md)/.exec(JSON.stringify(body))[1], content: "# Plan\n\n1. Do it\n" });
    if (text.includes("SLOW")) return { ...say("one two three four five six seven eight nine"), delayMs: 1_500 };
    if (text.includes("SLEEP")) return use("Bash", { command: "sleep 30", description: "Sleep" });
    if (text.includes("SERVER")) return use("Bash", { command: `sleep ${SERVER}`, description: "Dev server", run_in_background: true });
    if (text.includes("picture")) return say(`I see ${JSON.stringify(message).includes("image/png") ? "a picture" : "nothing"}.`);
    return say(`Answer to: ${text.slice(0, 60)}`);
  };
}

const plain = (output) => output.replace(/\u001b\[(\d*)C/g, (_, count) => " ".repeat(Number(count) || 1)).replace(/\u001b(\[[0-9;?<>=]*[ -/]*[@-~]|\][^\u0007]*(\u0007|\u001b\\)|[()][A-Z0-9]|.)/g, "");

/** A real terminal session: waits for each text in turn, types, and exits. */
async function terminal(home, args, steps) {
  const shell = pty.spawn(BINARY, args, { cwd: home.cwd, env: home.env, cols: 120, rows: 60, name: "xterm-256color" });
  let output = "";
  const exited = new Promise((resolve) => shell.onExit(({ exitCode }) => resolve(exitCode)));
  shell.onData((data) => { output += data; });
  const seen = async (words) => {
    const end = Date.now() + 20_000;
    while (!plain(output).replace(/\s+/g, "").includes(words.replace(/\s+/g, ""))) {
      if (Date.now() > end) throw new Error(`the terminal never showed "${words}":\n${plain(output).slice(-1500)}`);
      await sleep(50);
    }
  };
  try {
    await steps({ seen, output: () => plain(output), exited, async type(words) {
      shell.write(words);
      await sleep(300);
      shell.write("\r");
    } });
    shell.write("\u0003");
    await sleep(200);
    shell.write("\u0003");
    return await Promise.race([exited, sleep(10_000).then(() => { throw new Error("claude did not exit"); })]);
  } finally {
    try { process.kill(shell.pid, "SIGKILL"); } catch { /* gone */ }
  }
}

const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const under = (folder) => execFileSync("ps", ["-axww", "-o", "pid=,command="], { encoding: "utf8" }).split("\n").filter((line) => line.includes(folder) && !line.includes("smoke-claude-chat-driver"));

async function main() {
  const version = execFileSync(BINARY, ["--version"], { encoding: "utf8" }).trim();
  console.log(`claude: ${version}`);
  const built = await buildDriver(TMP);
  const api = await startFakeAnthropic(() => null);
  const home = throwawayClaude(path.join(TMP, "claude"), api.url);
  api.reply = reply(home.cwd);
  const hooked = path.join(TMP, "hooked");
  fs.writeFileSync(path.join(home.configDir, "CLAUDE.md"), "HOUSE RULE");
  fs.writeFileSync(path.join(home.configDir, "settings.json"), JSON.stringify({ hooks: { UserPromptSubmit: [{ hooks: [{ type: "command", command: `touch '${hooked}'` }] }] } }));
  const mcp = path.join(TMP, "mcp.json");
  fs.writeFileSync(mcp, JSON.stringify({ mcpServers: { demo: { command: process.execPath, args: [path.join(ROOT, "scripts", "fake-mcp-server.cjs")] } } }));
  let child;
  const driver = built.createClaudeDriver((command, args, options) => (child = built.spawnClaude(command, args, options)));
  const open = (extra = {}) => openChat(built, driver, { env: home.env, cwd: home.cwd, binary: BINARY, launchArgs: [`--mcp-config=${mcp}`], ...extra });
  const pass = (what) => console.log(`  ok  ${what}`);
  const texts = (chat, type) => chat.view.items.filter((item) => item.type === type).map((item) => item.text);
  try {
    assert.equal(await driver.unsupported(BINARY, home.env), null);

    let chat = await open();
    assert.ok(chat.view.models.length > 0 && chat.view.commands.some(({ name }) => name === "compact"));
    let closed = await chat.session.close();
    assert.equal(closed.nativeSessionId, null, "nothing was said");
    pass("a chat closed before its first message has no session to resume");

    chat = await open();
    await chat.say("/usage");
    closed = await chat.session.close();
    console.log(`      after only /usage: ${closed.nativeSessionId ? "session" : "null"}`);
    if (closed.nativeSessionId) await terminal(home, ["--resume", closed.nativeSessionId], ({ seen }) => seen("/usage"));
    pass("what close() says about a chat with only a local command is what claude --resume does");

    chat = await open();
    assert.equal(await chat.say("look at this picture", { images: [{ name: "dot.png", mime: "image/png", bytes: new Uint8Array(PNG) }] }), "done");
    assert.ok(texts(chat, "assistant").includes("I see a picture."));
    assert.ok(fs.existsSync(hooked) && JSON.stringify(api.requests.at(-1)).includes("HOUSE RULE"));
    pass("picture, with the user's own CLAUDE.md and hooks");

    await chat.say("WRITE a file", {}, async () => {
      const request = await chat.request("approval");
      assert.equal(request.changes[0].kind, "add");
      assert.ok(request.options.some(({ role }) => role === "allow-always"));
      await chat.answer(request, { type: "approval", optionId: "allow" });
    });
    assert.equal(fs.readFileSync(path.join(home.cwd, "made.txt"), "utf8"), "one\ntwo\n");
    assert.equal(chat.find("tool", (item) => item.kind === "edit").status, "done");
    pass("approval");

    await chat.say("a QUESTION please", {}, async () => {
      const request = await chat.request("question");
      await chat.answer(request, { type: "question", answers: { [request.questions[0].id]: [request.questions[0].options[1].id] } });
    });
    assert.equal(chat.find("tool", (item) => item.title === "Which colour?").output, "Blue");
    pass("question");

    assert.equal(await chat.say("SLOW answer", {}, async () => {
      await chat.until("text", (view) => view.items.some((item) => item.type === "assistant" && item.streaming));
      await chat.session.stop();
    }), "stopped");
    assert.equal(await chat.say("still there?"), "done");
    pass("stop, then another turn");

    assert.equal(await chat.say("WRITE again", {}, async () => {
      await chat.request("approval");
      await chat.session.stop();
    }), "stopped");
    assert.equal(chat.view.requests.length, 0);
    assert.equal(chat.view.items.filter((item) => item.type === "tool").at(-1).status, "stopped");
    assert.equal(await chat.say("SLEEP", {}, async () => {
      await chat.until("the command", (view) => view.items.some((item) => item.title === "sleep 30" && item.status === "running"));
      await chat.session.steer({ text: "never read" }, crypto.randomUUID());
      await chat.session.stop();
    }), "stopped");
    await chat.until("the unread message to be named", () => chat.find("notice", (item) => item.text.includes("never read")));
    assert.ok(!texts(chat, "user").includes("never read"));
    assert.equal(await chat.say("and now?"), "done");
    pass("stop while a question is open, and with a message Claude has not read");

    await chat.session.configure({ permissionMode: "plan" });
    await chat.say("PLAN it", {}, async () => {
      const request = await chat.request("plan");
      assert.match(request.text, /Do it/);
      await chat.answer(request, { type: "plan", optionId: "default" });
    });
    assert.equal(chat.find("plan").state, "accepted");
    assert.equal(chat.view.settings.permissionMode, "default");
    pass("plan");

    if (chat.view.capabilities.mcpApps) {
      assert.ok((await chat.session.mcp.listTools("demo")).some(({ name, _meta }) => name === "show_board" && _meta.ui.resourceUri));
      const [called] = await Promise.all([
        chat.session.mcp.callTool("demo", "show_board", { title: "T" }),
        chat.request("approval").then((request) => chat.answer(request, { type: "approval", optionId: "allow" })),
      ]);
      assert.deepEqual(called.structuredContent, { title: "T" });
      assert.match((await chat.session.mcp.readResource("demo", "ui://demo/board")).contents[0].text, /Board/);
      pass("MCP App calls reach the server through Claude, with its own permission check");
    } else console.log("      this Claude Code cannot check an app's calls itself: no MCP Apps");

    await chat.say("start the SERVER");
    assert.deepEqual(chat.session.background().map(({ title }) => title), ["Dev server"]);
    const pid = child.pid;
    const session = chat.view.nativeSessionId;
    const count = chat.view.items.length;
    closed = await chat.session.close();
    assert.equal(closed.nativeSessionId, session);
    assert.ok(!alive(pid));
    assert.equal(under(`sleep ${SERVER}`).length, 0);
    pass("close ends Claude and the server it left running");

    const said = [];
    for (let round = 1; round <= 3; round++) {
      await terminal(home, ["--resume", session], async ({ seen, type }) => {
        await seen(said.at(-1) ?? "start the SERVER");
        await type(`terminal ${round}`);
        await seen(`Answer to: terminal ${round}`);
      });
      said.push(`terminal ${round}`);
      chat = await open({ nativeSessionId: session });
      const users = texts(chat, "user");
      for (const words of ["look at this picture", "WRITE a file", "SLOW answer", ...said]) assert.ok(users.includes(words), `round ${round}: "${words}" is in the history`);
      assert.ok(chat.view.items.length >= count, "the history is complete");
      assert.equal(new Set(chat.view.items.map(({ id }) => id)).size, chat.view.items.length);
      assert.equal(chat.find("tool", (item) => item.kind === "edit").changes[0].added, 2);
      await chat.say(`chat ${round}`);
      said.push(`chat ${round}`);
      assert.equal((await chat.session.close()).nativeSessionId, session);
    }
    pass("three round trips through claude --resume, with the full history each time");

    chat = await open({ nativeSessionId: session });
    const target = chat.find("user", (item) => item.text === "terminal 3");
    const { nativeSessionId: fork } = await chat.session.fork(chat.find("user", (item) => item.text === "chat 2").id);
    assert.equal((await chat.session.rewind(target.id)).text, "terminal 3");
    closed = await chat.session.close();
    assert.notEqual(closed.nativeSessionId, session);
    for (const id of [fork, closed.nativeSessionId]) {
      await terminal(home, ["--resume", id], async ({ seen, output }) => {
        await seen("Answer to: chat 2");
        assert.ok(!output().includes("terminal 3"));
      });
    }
    pass("a branch and an unsent rewind open in the terminal without the dropped turns");

    chat = await open({ nativeSessionId: session });
    await chat.session.rewind(chat.find("user", (item) => item.text === "terminal 3").id);
    await chat.say("instead of three");
    assert.equal((await chat.session.close()).nativeSessionId, session);
    await terminal(home, ["--resume", session], async ({ seen, output }) => {
      await seen("Answer to: instead of three");
      assert.ok(!output().includes("terminal 3"));
    });
    pass("a rewound conversation goes on in the same session");

    chat = await open({ nativeSessionId: session });
    const sending = chat.session.send({ text: "SLOW one, then a crash" }, crypto.randomUUID());
    await sending;
    await chat.until("text", (view) => view.items.some((item) => item.type === "assistant" && item.streaming));
    process.kill(child.pid, "SIGKILL");
    await chat.until("the crash", () => chat.exits.length);
    assert.equal(chat.exits[0].expected, false);
    assert.ok(!chat.view.items.some((item) => item.streaming));
    assert.ok(texts(chat, "user").includes("SLOW one, then a crash"), "the open chat keeps what was sent");
    assert.equal((await chat.session.close()).nativeSessionId, session);
    chat = await open({ nativeSessionId: session });
    // Claude writes a message down only once its answer comes, so a kill before that loses it for Claude too.
    assert.ok(texts(chat, "user").includes("instead of three"));
    assert.equal(await chat.say("after the crash"), "done");
    await chat.session.close();
    await terminal(home, ["--resume", session], ({ seen }) => seen("Answer to: after the crash"));
    pass("a killed Claude is reported, and its session opens again in both");

    chat = await open();
    await chat.say("before");
    await chat.say("/clear");
    await chat.say("after clear");
    assert.deepEqual(texts(chat, "user"), ["after clear"]);
    closed = await chat.session.close();
    await terminal(home, ["--resume", closed.nativeSessionId], ({ seen }) => seen("Answer to: after clear"));
    pass("/clear moves to a session the terminal can open");

    const stop = new AbortController();
    const opening = open({ signal: stop.signal });
    setTimeout(() => stop.abort(), 30);
    await assert.rejects(opening, /closed/);
    assert.ok(!child || !alive(child.pid));
    pass("closing while it starts ends the process");
    assert.deepEqual(chat.logs, []);
    console.log(`PASS claude chat driver against ${version}`);
  } finally {
    await api.close();
    for (const line of [...under(TMP), ...under(`sleep ${SERVER}`)]) { try { process.kill(Number.parseInt(line, 10), "SIGKILL"); } catch { /* gone */ } }
    fs.rmSync(TMP, { recursive: true, force: true, maxRetries: 5 });
  }
}

main().then(() => process.exit(0), (error) => {
  console.error(error);
  process.exit(1);
});

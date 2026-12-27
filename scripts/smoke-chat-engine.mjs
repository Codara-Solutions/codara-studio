#!/usr/bin/env node
// Opt-in: the whole chat engine (registry, queue, store and drivers, as Studio
// loads them) with the installed agents. Throwaway homes and a model server on
// this machine: no account, no subscription. One conversation per agent goes
// through pictures, approvals, the queue, stops, background work, a crash,
// closes, the agent's own CLI in between, and reopening. After every close, all
// processes the agent had started must be gone.
//
//   node scripts/smoke-chat-engine.mjs [claude] [codex] [grok] [antigravity] [pi=/path] [omp=/path]
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { alive, folder, lab, pause, until } from "./chat-driver-lab.mjs";
import { AGENTS, base, modelServer, PNG, which } from "./chat-smoke-agents.mjs";

const require = createRequire(import.meta.url);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const { startFakeAnthropic, throwawayClaude, currentPrompt } = require("./fake-anthropic-api.cjs");
const { startModel, message, call } = require("./fixtures/codex-chat/model.cjs");

process.env.CODARA_HOME_DIR = folder("codara");
const outfile = path.join(lab, "engine.cjs");
const sdk = pathToFileURL(path.join(root, "node_modules/@anthropic-ai/claude-agent-sdk/sdk.mjs")).href;
await require("esbuild").build({
  stdin: {
    contents: `
      export { ChatRegistry } from "./src/main/chat-engine/registry";
      export { ChatFileStore } from "./src/main/chat-engine/store";
      export { loadChatDriver } from "./src/main/chat-engine/engine-modules";
      export { descendantProcessesWithCommands } from "./src/main/owned-process-tree";
      export { applyChatEvent } from "@shared/chat-engine";`,
    resolveDir: root, loader: "ts",
  },
  outfile, bundle: true, platform: "node", format: "cjs", logLevel: "error", alias: { "@shared": path.join(root, "src/shared") },
  plugins: [{ name: "stubs", setup(on) {
    on.onResolve({ filter: /^@anthropic-ai\/claude-agent-sdk$/ }, () => ({ path: sdk, external: true }));
    on.onResolve({ filter: /^electron$|\/chat-visuals\// }, (args) => ({ path: args.path, namespace: "stub" }));
    on.onLoad({ filter: /.*/, namespace: "stub" }, () => ({ contents: "export const app = {};" }));
  } }],
});
const engine = require(outfile);

const ok = (result) => { assert.equal(result.ok, true, result.error); return result.value; };
const refused = (result, words) => { assert.equal(result.ok, false, "expected a refusal"); assert.match(result.error, words); };
const picture = { name: "dot.png", mime: "image/png", bytes: new Uint8Array(PNG) };
// Found among all processes of the machine by a number nothing else sleeps for.
const napping = (seconds) => `${seconds}.${process.pid}`;
const napped = (seconds) => execFileSync("ps", ["-axww", "-o", "pid=,command="], { encoding: "utf8" }).split("\n").filter((line) => line.includes(`sleep ${napping(seconds)}`));

// ---- One model for every agent: the last Q word of a message says what to do.

function answerTo(prompt, hasResult, agent) {
  const word = prompt.replaceAll("\\n", " ").match(/\bQ[a-z]{4,9}\b/g)?.at(-1);
  if (hasResult) return { text: "after the tool" };
  switch (word) {
    case "Qtouch": return { tool: agent.ask(`echo out && echo x > '${agent.outside}'`) };
    case "Qdeny": return { tool: agent.ask(`echo out && echo x > '${agent.outside}-denied'`) };
    case "Qshort": return { tool: agent.wait("sleep 3") };
    case "Qlong": return { tool: agent.wait(`sleep ${napping(401)}`) };
    case "Qserve": return { tool: agent.serve(`sleep ${napping(402)}`) };
    default: return { text: `answer to ${word}` };
  }
}

const SETUPS = {
  async claude(binary) {
    let calls = 0;
    const bash = (command, more = {}) => ["Bash", { command, description: "A command", ...more }];
    const agent = { binary, ask: (command) => bash(command), wait: (command) => bash(command), serve: (command) => bash(command, { run_in_background: true }) };
    const api = await startFakeAnthropic((body) => {
      if (!body.tools?.length) return null;
      const { prompt, results } = currentPrompt(body);
      const { text, tool } = answerTo(prompt, !!results, agent);
      return { blocks: [tool ? { type: "tool_use", id: `toolu_engine_${++calls}`, name: tool[0], input: tool[1] } : { type: "text", text }] };
    });
    const { env, cwd } = throwawayClaude(folder("claude"), api.url);
    const mcp = path.join(folder("mcp"), "mcp.json");
    fs.writeFileSync(mcp, JSON.stringify({ mcpServers: { demo: { command: process.execPath, args: [path.join(root, "scripts/fake-mcp-server.cjs")] } } }));
    return Object.assign(agent, {
      env, cwd, launchArgs: [`--mcp-config=${mcp}`], permissionMode: "default", sent: () => JSON.stringify(api.requests), close: api.close,
      resume: (id) => ["-p", "Qterminal", "--resume", id],
    });
  },
  async codex(binary) {
    const command = (cmd, more = {}) => ["exec_command", { cmd, ...more }];
    const agent = {
      binary, ask: (cmd) => command(cmd, { sandbox_permissions: "require_escalated", justification: "May I?" }),
      wait: (cmd) => command(cmd, { yield_time_ms: 30_000 }), serve: (cmd) => command(cmd, { yield_time_ms: 300 }),
    };
    const model = await startModel();
    model.route = (body) => {
      const input = body.input ?? [];
      const at = input.findLastIndex((item) => item.role === "user" && /\bQ[a-z]{4,9}\b/.test(JSON.stringify(item.content)));
      const { text, tool } = answerTo(JSON.stringify(input[at]?.content ?? ""), input.slice(at + 1).some((item) => /_output$/.test(item.type)), agent);
      return tool ? { items: [call(...tool)] } : message(text);
    };
    const home = folder("codex");
    const cwd = folder("work");
    fs.writeFileSync(path.join(home, "config.toml"), `model = "gpt-5.5"\nmodel_provider = "lab"\ncheck_for_update_on_startup = false\n[model_providers.lab]\nname = "lab"\n` +
      `base_url = "http://127.0.0.1:${model.port}/v1"\nwire_api = "responses"\nrequires_openai_auth = false\n[projects."${cwd}"]\ntrust_level = "trusted"\n` +
      `[mcp_servers.demo]\ncommand = "node"\nargs = [${JSON.stringify(path.join(root, "scripts/fake-mcp-server.cjs"))}]\n`);
    return Object.assign(agent, {
      env: { ...base(home), CODEX_HOME: home }, cwd, launchArgs: [], permissionMode: "auto", sent: () => JSON.stringify(model.requests), close: model.close,
      resume: (id) => ["exec", "resume", "--skip-git-repo-check", id, "Qterminal"],
    });
  },
};
for (const name of ["grok", "antigravity", "pi", "omp"]) {
  SETUPS[name] = async (binary) => {
    const known = AGENTS[name];
    const patient = (command) => {
      const [tool, args] = known.run(command);
      if (name === "antigravity") return [tool, { ...args, WaitMsBeforeAsync: 10_000 }];
      // Oh My Pi has a sleep of its own, which is no process.
      return [tool, name === "omp" ? { command: `/bin/${command}` } : args];
    };
    const agent = { binary, ask: known.run, wait: patient, serve: known.background };
    const server = await modelServer(({ user, result, all }) => {
      // Antigravity adds notes of its own after what the user wrote.
      const note = user.includes("<SYSTEM_MESSAGE>");
      return answerTo(note ? all : user, !!result, agent);
    });
    const home = folder();
    return Object.assign(agent, {
      env: { ...base(home), ...known.configure(home, server.url) }, cwd: folder("work"), launchArgs: [], permissionMode: known.ask,
      sent: () => JSON.stringify(server.seen), close: server.close, resume: known.resume,
    });
  };
}

// ---- A renderer: it holds what the engine sent, and nothing else ----------

class Pane {
  constructor(registry, agent, runtime) { Object.assign(this, { registry, agent, runtime }); }

  async open(more = {}) {
    this.view = ok(await this.registry.open({
      runtime: this.runtime, cwd: this.agent.cwd, paneId: "pane", settings: { permissionMode: this.agent.permissionMode }, ...more,
    }));
    this.id = this.view.id;
    this.pid = this.registry.peek(this.id).pid;
    assert.ok(alive(this.pid), "the engine names the agent's process");
    return this;
  }

  receive(envelope) {
    if (envelope.id !== this.id || envelope.seq <= this.view.seq) return;
    assert.equal(envelope.seq, this.view.seq + 1, "no event is missing");
    this.view = engine.applyChatEvent(this.view, envelope);
  }

  of(type) { return this.view.items.filter((item) => item.type === type); }
  said() { return this.of("user").map((item) => item.text); }
  until(what, test, ms = 25_000) {
    return until(() => test(this.view), what, ms).catch((error) => {
      throw new Error(`${error.message}\n${this.view.state} ${this.view.error ?? ""}\n${this.view.items.slice(-5).map((item) => JSON.stringify(item).slice(0, 300)).join("\n")}`);
    });
  }
  send(text, more = {}, options = {}) { return this.registry.send(this.id, { text, ...more }, options); }

  /** Sends, says yes to whatever is asked, and waits for the chat to rest. */
  async run(text, more) {
    const answers = this.of("assistant").length;
    assert.deepEqual(ok(await this.send(text, more)), { delivery: "accepted" });
    await this.rest(text);
    return this.of("assistant").slice(answers).map((item) => item.text);
  }
  async rest(what) { await this.allowing(`the end of "${what}"`, (view) => view.state === "idle" && view.turnId === null); }
  async allowing(what, test) {
    await this.until(what, (view) => {
      for (const request of view.requests) void this.answer(request, "allow");
      return test(view);
    });
  }
  async answer(request, role) {
    return this.registry.respond(this.id, request.id, { type: "approval", optionId: request.options.find((option) => option.role === role).id });
  }
  /** A command is really running, not only announced. */
  napping(seconds) { return this.allowing("the command to run", () => napped(seconds).length > 0); }

  async tree() {
    const below = await engine.descendantProcessesWithCommands(this.pid);
    assert.ok(below, "the process list can be read");
    return [this.pid, ...below.map((entry) => entry.pid)];
  }
  async close(options) {
    const processes = await this.tree();
    const handoff = ok(await this.registry.close(this.id, options));
    const left = processes.filter(alive);
    assert.deepEqual(left.map((pid) => execFileSync("ps", ["-o", "command=", "-p", String(pid)], { encoding: "utf8" })), [], "the close left processes");
    assert.deepEqual([...napped(401), ...napped(402)], []);
    this.closed = processes.length;
    return handoff;
  }
}

async function smoke(runtime, binary) {
  const step = (text) => console.log(`${runtime}: ${text}`);
  const agent = await SETUPS[runtime](binary);
  agent.outside = path.join(folder("outside"), "made");
  const logs = [];
  let released = 0;
  let pane = null;
  const registry = new engine.ChatRegistry({
    store: new engine.ChatFileStore(folder("store")),
    loadDriver: engine.loadChatDriver,
    prepare: async () => ({ binary, env: agent.env, launchArgs: agent.launchArgs, release: () => { released++; } }),
    publish: (envelope) => pane?.receive(envelope),
    log: (message) => logs.push(message),
  });
  try {
    pane = await new Pane(registry, agent, runtime).open();
    assert.equal(pane.view.state, "idle");

    assert.deepEqual(await pane.run("Qpicture", { images: [picture] }), ["answer to Qpicture"]);
    // Oh My Pi encodes it again.
    assert.match(agent.sent(), runtime === "omp" ? /data:image\/\w+;base64/ : new RegExp(PNG.toString("base64").replace(/[+]/g, "\\+")), "the model got the picture");
    assert.ok(pane.of("user")[0].images[0].url.startsWith("data:image/png;base64,"));
    step("a picture");

    for (const [word, role] of [["Qtouch", "allow"], ["Qdeny", "deny"]]) {
      ok(await pane.send(word));
      const [request] = await pane.until("the approval", (view) => view.requests.length > 0 && view.requests);
      assert.equal(pane.view.state, "waiting");
      const chosen = request.options.some((option) => option.role === role) ? role : "stop";
      const both = await Promise.all([pane.answer(request, chosen), pane.answer(request, chosen)]);
      assert.deepEqual(both.map((result) => result.ok), [true, false], "a request is answered once");
      await pane.rest(word);
      const { status } = pane.of("tool").at(-1);
      if (role === "allow") assert.equal(status, "done");
      else assert.match(status, /declined|stopped/);
    }
    assert.ok(fs.existsSync(agent.outside) && !fs.existsSync(`${agent.outside}-denied`));
    step("an approval given, and one refused");

    ok(await pane.send("Qshort"));
    await pane.allowing("the command", () => pane.of("tool").at(-1)?.status === "running" && pane.view.requests.length === 0);
    for (const text of ["Qsecond", "Qfirst", "Qgone"]) assert.deepEqual(ok(await pane.send(text, text === "Qfirst" ? { images: [picture] } : {})), { delivery: "queued" });
    const [second, first, gone] = pane.view.queue;
    ok(await registry.reorderQueue(pane.id, [first.id, gone.id, second.id]));
    ok(await registry.editQueued(pane.id, second.id, { text: "Qsecond Qedited" }));
    assert.equal(ok(await registry.unqueue(pane.id, gone.id)).text, "Qgone");
    await pane.allowing("the queue to empty", (view) => view.queue.length === 0 && view.state === "idle");
    assert.deepEqual(pane.said().slice(-3), ["Qshort", "Qfirst", "Qsecond Qedited"]);
    assert.equal(new Set(pane.of("user").slice(-3).map((item) => item.turnId)).size, 3, "each queued message has its own turn");
    assert.deepEqual(pane.of("assistant").slice(-2).map((item) => item.text), ["answer to Qfirst", "answer to Qedited"]);
    step("queued messages, rearranged and edited, sent in order");

    ok(await pane.send("Qlong"));
    await pane.napping(401);
    ok(await pane.send("Qheld"));
    ok(await registry.stop(pane.id));
    await pane.until("the stop", (view) => view.state === "idle");
    assert.equal(pane.view.turns[pane.of("user").at(-1).turnId].status, "stopped");
    assert.deepEqual([pane.view.queue.map((entry) => entry.text), pane.view.queueHeld], [["Qheld"], true]);
    await until(() => napped(401).length === 0, "the stopped command to end", 5_000);
    ok(await registry.unqueue(pane.id, pane.view.queue[0].id));
    step("stop ends the command and holds the queue");

    refused(await registry.open({ runtime, cwd: agent.cwd, paneId: "other", nativeSessionId: pane.view.nativeSessionId }), /already open/);
    if (agent.serve) {
      await pane.run("Qserve");
      await pane.napping(402);
      assert.equal(pane.view.capabilities.stopBackground, true);
      const server = pane.of("tool").findLast((item) => item.background && item.status === "running");
      ok(await registry.stopBackground(pane.id, [server.id]));
      await pane.allowing("the server to stop", (view) => view.state === "idle" && view.items.find((item) => item.id === server.id).status === "stopped");
      assert.deepEqual(napped(402), []);
      await pane.run("Qserve");
      await pane.napping(402);
      refused(await registry.close(pane.id), /Still running/);
      step("a server left running can be stopped, and is named before a close");
    }

    ok(await pane.send("Qlong"));
    await pane.napping(401);
    ok(await pane.send("Qheld", { images: [picture] }));
    refused(await registry.close(pane.id), /still working/);
    let handoff = await pane.close({ force: true });
    const id = handoff.nativeSessionId;
    assert.ok(id);
    assert.equal(released, 1);
    step(`closed: all ${pane.closed} processes are gone`);

    let said = pane.said();
    await pane.open({ nativeSessionId: id, settings: handoff.settings });
    assert.deepEqual(pane.said(), said);
    assert.deepEqual([pane.view.queue.map((entry) => entry.text), pane.view.queueHeld], [["Qheld"], true], "the queue comes back, and waits");
    assert.deepEqual(ok(await registry.unqueue(pane.id, pane.view.queue[0].id)).images[0].bytes, picture.bytes);
    assert.ok(pane.view.items.every((item) => !item.streaming && item.status !== "running"));
    step("reopened with its history and its queue");

    ok(await pane.send("Qlong"));
    await pane.napping(401);
    // The engine looks for running commands a moment after one starts.
    await pause(1_000);
    const crashed = await pane.tree();
    process.kill(pane.pid, "SIGKILL");
    await pane.until("the crash to show", (view) => view.state === "failed");
    assert.match(pane.view.error, /\w/);
    assert.ok(pane.view.items.every((item) => !item.streaming && item.status !== "running"));
    await until(() => !crashed.some(alive), "what the crash left behind to end", 8_000).catch(() => {
      throw new Error(`the crash left ${crashed.filter(alive).map((pid) => execFileSync("ps", ["-o", "command=", "-p", String(pid)], { encoding: "utf8" })).join()}`);
    });
    refused(await pane.send("Qlost"), /\w/);
    said = pane.said();
    await pane.open({ nativeSessionId: id, settings: handoff.settings });
    assert.deepEqual(pane.said(), said, "nothing is lost or repeated");
    assert.deepEqual(await pane.run("Qback"), ["answer to Qback"]);
    step("killed in the middle of a command, and reopened in the same pane");

    handoff = await pane.close();
    assert.equal(handoff.nativeSessionId, id);
    const printed = await new Promise((resolve) => {
      execFile(binary, agent.resume(id), { cwd: agent.cwd, env: agent.env, timeout: 40_000 }, (error, stdout, stderr) => resolve(error ? `failed: ${stderr}` : stdout)).stdin.end();
    });
    assert.match(printed, /answer to Qterminal/);
    await pane.open({ nativeSessionId: id, settings: handoff.settings });
    assert.deepEqual(pane.said(), [...said, "Qback", "Qterminal"]);
    assert.deepEqual(await pane.run("Qlast"), ["answer to Qlast"]);
    step("continued by its own CLI, and back in Chat");

    ok(await pane.send("Qlong"));
    await pane.napping(401);
    const running = await pane.tree();
    const started = Date.now();
    assert.equal(await registry.closeAll(2_500), 0, "a quit waits for every agent");
    assert.deepEqual(running.filter(alive), []);
    assert.deepEqual(napped(401), []);
    step(`a quit in the middle of a command leaves nothing (${Date.now() - started} ms)`);
    assert.deepEqual(logs, []);
  } finally {
    await registry.closeAll(5_000);
    await agent.close();
  }
}

const COMMANDS = { claude: process.env.CLAUDE_BIN || which("claude"), codex: which("codex"), grok: which("grok"), antigravity: which("agy") };
const wanted = process.argv.slice(2).map((arg) => arg.split("="));
let failed = 0;
for (const runtime of Object.keys(SETUPS)) {
  const given = wanted.find(([key]) => key === runtime);
  if (wanted.length && !given) continue;
  const binary = given?.[1] ? path.resolve(given[1]) : COMMANDS[runtime];
  if (!binary) {
    console.log(`${runtime}: skipped, it is not installed`);
    continue;
  }
  await smoke(runtime, binary).catch((error) => {
    failed++;
    console.error(`${runtime}: FAILED\n`, error);
  });
}
process.exit(failed ? 1 : 0);

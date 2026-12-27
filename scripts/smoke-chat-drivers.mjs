#!/usr/bin/env node
// Drives the installed `grok` and `agy` (and `pi` or `omp` when their path is
// given) through Studio's chat drivers, with a throwaway HOME and a model
// server on this machine. It needs no account and uses none.
//
//   node scripts/smoke-chat-drivers.mjs [grok] [antigravity] [pi=/path] [omp=/path]
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import http from "node:http";
import path from "node:path";
import { alive, Chat, drivers, folder, pause, until } from "./chat-driver-lab.mjs";

// 32 by 32: Grok drops a picture of fewer than 512 pixels.
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAIAAAD8GO2jAAAAKUlEQVR4nO3NsQkAAAgDsB7W//Esr3AQAtmTaU9FIBAIBAKBQCAQfAkWAwwATMGYEdYAAAAASUVORK5CYII=", "base64");

/** Answers OpenAI chat completions and Gemini alike. `script` sees the last message and the newest user text. */
async function modelServer(script) {
  const seen = [];
  let calls = 0;
  const server = http.createServer((request, response) => {
    let raw = "";
    request.on("data", (chunk) => { raw += chunk; });
    request.on("end", async () => {
      const gemini = /generateContent/i.test(request.url);
      if (!gemini && !request.url.includes("chat/completions")) {
        response.writeHead(200, { "content-type": "application/json" });
        return response.end(JSON.stringify({ models: [], data: [] }));
      }
      const body = JSON.parse(raw || "{}");
      const messages = body.messages ?? body.contents ?? [];
      const isResult = (message) => message?.role === "tool" || JSON.stringify(message ?? "").includes("functionResponse");
      const last = messages.at(-1);
      const user = JSON.stringify(messages.filter((message) => message.role === "user" && !isResult(message)).at(-1) ?? "");
      seen.push({ messages, user, result: isResult(last) ? JSON.stringify(last) : null });
      const answer = script({ user, result: isResult(last) ? JSON.stringify(last) : null, all: JSON.stringify(messages) }) ?? { text: "plain" };
      if (answer.status) {
        response.writeHead(answer.status, { "content-type": "application/json" });
        return response.end(JSON.stringify({ error: { code: answer.status, message: answer.text, status: "INVALID_ARGUMENT" } }));
      }
      response.writeHead(200, { "content-type": "text/event-stream" });
      const send = (value) => response.write(`data: ${JSON.stringify(value)}\n\n`);
      const openai = (delta, finish = null) => send({ id: "c", object: "chat.completion.chunk", created: 1, model: body.model, choices: [{ index: 0, delta, finish_reason: finish }] });
      const google = (parts, finish) => send({ candidates: [{ index: 0, content: { role: "model", parts }, ...(finish ? { finishReason: "STOP" } : {}) }], usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 10, totalTokenCount: 110 } });
      if (answer.think) gemini ? google([{ text: answer.think, thought: true }]) : openai({ role: "assistant", reasoning_content: answer.think });
      for (const part of answer.text?.match(/.{1,12}/gs) ?? []) {
        if (response.destroyed) return;
        gemini ? google([{ text: part }]) : openai({ role: "assistant", content: part });
        if (answer.delay) await pause(answer.delay);
      }
      if (answer.tool) {
        const [name, args] = answer.tool;
        gemini ? google([{ functionCall: { name, args } }])
          : openai({ role: "assistant", tool_calls: [{ index: 0, id: `call_${++calls}`, type: "function", function: { name, arguments: JSON.stringify(args) } }] });
      }
      if (gemini) google([{ text: "" }], true);
      else {
        openai({}, answer.tool ? "tool_calls" : "stop");
        send({ choices: [], usage: { prompt_tokens: 1200, completion_tokens: 30, total_tokens: 1230 } });
      }
      response.end(gemini ? undefined : "data: [DONE]\n\n");
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { url: `http://127.0.0.1:${server.address().port}`, seen, close: () => { server.closeAllConnections(); server.close(); } };
}

const base = (home) => ({ PATH: process.env.PATH, HOME: home, TERM: "dumb", TMPDIR: folder("tmp") });
const which = (name) => { try { return execFileSync("/usr/bin/which", [name], { encoding: "utf8" }).trim(); } catch { return null; } };
const openaiModel = (url) => ({ baseUrl: `${url}/v1`, apiKey: "FAKE_key", api: "openai-completions" });
const details = { id: "fake", name: "Fake", reasoning: true, input: ["text", "image"], contextWindow: 100000, maxTokens: 4000, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };

const AGENTS = {
  grok: {
    driver: drivers.grokDriver, binary: which("grok"), signIn: /grok login/,
    configure(home, url) {
      mkdirSync(path.join(home, ".grok"), { recursive: true });
      writeFileSync(path.join(home, ".grok/config.toml"), `[models]\ndefault = "fake"\n[model.fake]\nmodel = "fake"\nname = "Fake"\nbase_url = "${url}/v1"\napi_key = "FAKE_key"\ncontext_window = 100000\n`);
      return {};
    },
    run: (command) => ["run_terminal_command", { command, description: "a command" }],
    background: (command) => ["run_terminal_command", { command, description: "a server", block_until_ms: 0 }],
    edit: () => ["search_replace", { file_path: "a.txt", old_string: "two", new_string: "2" }],
    question: ["ask_user_question", { questions: [{ question: "Which?", options: [{ label: "A", description: "a" }, { label: "B", description: "b" }] }] }],
    todo: ["todo_write", { todos: [{ id: "1", content: "do x", status: "in_progress" }, { id: "2", content: "do y", status: "pending" }], merge: false }],
    resume: (id) => ["-p", "Qterminal", "-r", id],
    ask: "default",
  },
  antigravity: {
    driver: drivers.antigravityDriver, binary: which("agy"), signIn: /`agy`/,
    configure(home, url) {
      mkdirSync(path.join(home, ".gemini/antigravity-cli"), { recursive: true });
      writeFileSync(path.join(home, ".gemini/antigravity-cli/settings.json"), JSON.stringify({ modelProvider: "gemini" }));
      return { GEMINI_API_KEY: "FAKE_key", GOOGLE_GEMINI_BASE_URL: url };
    },
    run: (command) => ["run_command", { CommandLine: command, WaitMsBeforeAsync: 3000, toolSummary: "run" }],
    background: (command) => ["run_command", { CommandLine: command, WaitMsBeforeAsync: 500, IsDaemon: true, toolSummary: "serve" }],
    question: ["ask_question", { questions: [{ question: "Which?", options: ["A", "B"], is_multi_select: false }] }],
    todo: ["update_steps", { steps: [{ title: "do x", status: "in_progress" }, { title: "do y", status: "pending" }] }],
    resume: (id) => ["--no-server", "--conversation", id, "-p", "Qterminal"],
    ask: "default",
  },
  pi: {
    driver: drivers.piDriver, signIn: /\/login/,
    configure(home, url) {
      mkdirSync(path.join(home, ".pi/agent"), { recursive: true });
      writeFileSync(path.join(home, ".pi/agent/models.json"), JSON.stringify({ providers: { fake: { ...openaiModel(url), models: [details] } } }));
      writeFileSync(path.join(home, ".pi/agent/settings.json"), JSON.stringify({ defaultProvider: "fake", defaultModel: "fake" }));
      return {};
    },
    run: (command) => ["bash", { command }],
    edit: () => ["edit", { path: "a.txt", edits: [{ oldText: "two", newText: "2" }] }],
    resume: (id) => ["-p", "--session", id, "Qterminal"],
    ask: "ask",
  },
  omp: {
    driver: drivers.ompDriver, signIn: /`omp`/,
    configure(home, url) {
      mkdirSync(path.join(home, ".omp/agent"), { recursive: true });
      const model = Object.entries(openaiModel(url)).map(([key, value]) => `    ${key}: ${value}\n`).join("");
      writeFileSync(path.join(home, ".omp/agent/models.yml"), `providers:\n  fake:\n${model}    models:\n      - ${JSON.stringify(details)}\n`);
      writeFileSync(path.join(home, ".omp/agent/config.yml"), "modelRoles:\n  default: fake/fake\n");
      return {};
    },
    run: (command) => ["bash", { command }],
    question: ["ask", { questions: [{ id: "q", question: "Which?", options: [{ label: "A" }, { label: "B" }] }] }],
    todo: ["todo", { op: "init", list: [{ phase: "P", items: ["do x", "do y"] }] }],
    resume: (id) => ["-p", "--resume", id, "Qterminal"],
    ask: "default",
  },
};

async function smoke(name, agent) {
  const step = (text) => console.log(`${name}: ${text}`);
  const { driver, binary } = agent;
  const bare = folder();
  assert.equal(await driver.unsupported(binary, base(bare)), null, "the installed version is supported");
  await assert.rejects(Chat.open(driver, { binary, cwd: folder("work"), env: base(bare) }), agent.signIn);
  step("without a sign-in, opening says so");

  const home = folder();
  const cwd = folder("work");
  writeFileSync(path.join(cwd, "a.txt"), "one\ntwo\nthree\n");
  let runs = 0;
  const server = await modelServer(({ user, result }) => {
    if (user.includes("Qlong")) return { text: "slow ".repeat(60), delay: 100 };
    if (user.includes("Qerror")) return { status: 400, text: "no such model" };
    if (/summar|compact/i.test(user) && !user.includes("Q")) return { text: "A thorough summary of the whole conversation so far. ".repeat(20) };
    if (result) return { text: `after ${result.length > 0}` };
    if (user.includes("Qrun")) return { tool: agent.run(`echo out && echo x > made${runs++}`) };
    if (user.includes("Qbackground")) return { tool: agent.background("sleep 317") };
    if (user.includes("Qedit")) return { tool: agent.edit() };
    if (user.includes("Qask")) return { tool: agent.question };
    if (user.includes("Qtodo")) return { tool: agent.todo };
    return { think: "hmm", text: "plain answer" };
  });
  try {
    const env = { ...base(home), ...agent.configure(home, server.url) };
    const options = { binary, cwd, env };
    let chat = await Chat.open(driver, { ...options, settings: { permissionMode: agent.ask } });
    const { capabilities } = chat.session;
    step(`opened, ${chat.snapshot.models.length} models, ${Object.entries(capabilities).filter(([, value]) => value === true).map(([key]) => key).join(" ")}, modes ${capabilities.permissionModes.map((mode) => mode.id).join(" ")}`);
    assert.equal((await chat.session.close()).nativeSessionId, null, "an empty chat has nothing to resume");

    chat = await Chat.open(driver, { ...options, settings: { permissionMode: agent.ask } });
    assert.equal(await chat.run("Qhello", { images: [{ name: "dot.png", mime: "image/png", bytes: PNG }] }), "done");
    assert.ok(server.seen.some((entry) => /Qhello/.test(entry.user) && /image_url|inlineData/.test(JSON.stringify(entry.messages))), "the picture reached the model");
    assert.equal(chat.of("assistant").at(-1).text, "plain answer");
    assert.equal(chat.of("reasoning").at(-1).text, "hmm");
    assert.ok(chat.snapshot.usage.contextTokens > 0, "usage");
    step("text, thinking, a picture and usage");

    let turn = await chat.send("Qrun one");
    let request = await chat.request("approval");
    assert.equal(request.kind, "command");
    assert.match(request.title, /^echo out/);
    await chat.session.respond(request.id, { type: "approval", optionId: request.options.find((option) => option.role === "allow").id });
    assert.equal(await turn.ended(), "done");
    let tool = chat.of("tool").at(-1);
    assert.deepEqual([tool.kind, tool.status, tool.output?.trim(), tool.exitCode ?? 0], ["command", "done", "out", 0]);
    assert.ok(existsSync(path.join(cwd, "made0")));

    turn = await chat.send("Qrun two");
    request = await chat.request("approval");
    await chat.session.respond(request.id, { type: "approval", optionId: request.options.find((option) => option.role === "deny").id });
    await turn.ended();
    assert.equal(chat.of("tool").at(-1).status, "declined");
    assert.equal(existsSync(path.join(cwd, "made1")), false);
    step("a command allowed, and one denied");

    if (agent.edit) {
      turn = await chat.send("Qedit");
      request = await chat.request("approval");
      await chat.session.respond(request.id, { type: "approval", optionId: request.options.find((option) => option.role === "allow").id });
      assert.equal(await turn.ended(), "done");
      assert.match(chat.of("tool").at(-1).changes[0].diff, /-two\n\+2\n/);
      assert.match(readFileSync(path.join(cwd, "a.txt"), "utf8"), /one\n2\n/);
      step("an edit with its diff");
    }
    if (agent.question) {
      turn = await chat.send("Qask");
      request = await chat.request("question");
      assert.match(request.questions[0].text, /Which\?/);
      const [option] = request.questions[0].options;
      await chat.session.respond(request.id, { type: "question", answers: { [request.questions[0].id]: [option.id] } });
      assert.equal(await turn.ended(), "done");
      const reply = server.seen.findLast((entry) => entry.user.includes("Qask") && entry.result);
      assert.match(reply.result, /Which\?.*A|"A"|A/);
      turn = await chat.send("Qask again");
      request = await chat.request("question");
      await chat.session.respond(request.id, { type: "question", answers: {}, declined: true });
      await turn.ended();
      step("a question answered, and one declined");
    }
    if (agent.todo) {
      await chat.run("Qtodo");
      // Grok checks its list off by itself when the turn ends.
      const shown = chat.events.find((event) => event.item?.type === "todo").item;
      assert.deepEqual(shown.steps, [{ text: "do x", status: "running" }, { text: "do y", status: "pending" }]);
      step("a task list");
    }
    assert.equal(await chat.run("Qerror"), "error");
    assert.match(chat.of("notice").at(-1).text, /no such model/);
    step("a model error");

    turn = await chat.send("Qlong story");
    await until(() => /slow slow/.test(chat.of("assistant").at(-1)?.text ?? ""), "text");
    await chat.session.steer({ text: "steer note" }, "steered");
    assert.equal(chat.of("user").at(-1).steered, true);
    await pause(300);
    await chat.session.stop();
    assert.equal(await turn.ended(), "stopped");
    step("steered, then stopped");

    if (capabilities.compact) {
      const refusal = await chat.session.compact().then(() => "", (error) => ` (${error.message})`);
      await until(() => chat.snapshot.turnId === null, "compaction", 30_000);
      step(`compact: ${chat.of("compact").at(-1)?.status}${refusal}`);
    }
    if (agent.background) {
      turn = await chat.send("Qbackground");
      // Some agents know that sleeping changes nothing, and do not ask.
      request = await until(() => chat.snapshot.requests[0] ?? !chat.snapshot.turnId, "the command");
      if (request !== true) await chat.session.respond(request.id, { type: "approval", optionId: request.options.find((option) => option.role === "allow").id });
      await turn.ended();
      assert.deepEqual(chat.session.background().map((entry) => entry.title), ["sleep 317"]);
      step("a command left running is named");
    }
    const id = chat.snapshot.nativeSessionId;
    const users = chat.of("user").length;
    const fork = await chat.session.fork();
    assert.notEqual(fork.nativeSessionId, id);
    const early = await chat.session.fork(chat.of("user")[0].id).catch((error) => error.message);
    let forked = null;
    if (typeof early !== "string") {
      forked = await Chat.open(driver, { ...options, nativeSessionId: early.nativeSessionId });
      assert.deepEqual(forked.of("user").map((item) => item.text), ["Qhello"]);
      await forked.session.close();
    }
    step(`branched${forked ? ", also from the first message" : ` (from a message: ${early})`}`);

    if (capabilities.rewind) {
      const target = chat.of("user").find((item) => item.text === "Qrun two");
      assert.deepEqual((await chat.session.rewind(target.id)).text, "Qrun two");
      await chat.run("Qafter rewind");
      assert.doesNotMatch(JSON.stringify(server.seen.at(-1).messages), /Qrun two/);
      step("went back to an earlier message");
    }
    const { pid } = chat.session.client?.process ?? chat.session.process;
    const closed = await chat.session.close();
    assert.equal(alive(pid), false);
    assert.equal(chat.exits.length, 1);
    assert.equal(chat.exits[0].expected, true);
    assert.ok(closed.nativeSessionId);
    assert.throws(() => execFileSync("/usr/bin/pgrep", ["-f", "sleep 317"]), "nothing it started is left");

    chat = await Chat.open(driver, { ...options, nativeSessionId: closed.nativeSessionId, settings: closed.settings });
    if (!capabilities.rewind) assert.equal(chat.of("user").length, users);
    assert.equal(chat.of("user")[0].text, "Qhello");
    assert.ok(chat.of("tool").some((item) => item.kind === "command" && item.output?.trim() === "out"));
    assert.ok(chat.items.every((item) => !item.streaming && item.status !== "running"));
    await chat.session.close();
    step("closed, and opened again with its history");

    const said = await new Promise((resolve) => {
      execFile(binary, agent.resume(closed.nativeSessionId), { cwd, env, timeout: 40_000 }, (error, stdout, stderr) => resolve(error ? `failed ${stderr}` : stdout)).stdin.end();
    });
    assert.match(said, /plain answer/);
    assert.ok(server.seen.map((entry) => JSON.stringify(entry.messages)).some((sent) => sent.includes("Qterminal") && sent.includes("Qhello")), "it knew the conversation");
    chat = await Chat.open(driver, { ...options, nativeSessionId: closed.nativeSessionId });
    assert.equal(chat.of("user").at(-1).text, "Qterminal");
    await chat.session.close();
    step("continued by its own CLI in a terminal, and back in Chat");

    await assert.rejects(Chat.open(driver, { ...options, nativeSessionId: "019b0000-0000-7000-8000-000000000000" }), (error) => {
      step(`an unknown session: ${error.message.split("\n")[0]}`);
      return true;
    });
  } finally {
    server.close();
  }
}

const wanted = process.argv.slice(2).map((arg) => arg.split("="));
let failed = 0;
for (const [name, agent] of Object.entries(AGENTS)) {
  const given = wanted.find(([key]) => key === name);
  if (wanted.length && !given) continue;
  if (given?.[1]) agent.binary = path.resolve(given[1]);
  if (!agent.binary) {
    console.log(`${name}: skipped, it is not installed`);
    continue;
  }
  try {
    await smoke(name, agent);
  } catch (error) {
    failed++;
    console.error(`${name}: FAILED\n`, error);
    if (process.env.CHAT_SMOKE_EVENTS) console.error(Chat.opened.at(-1)?.events.slice(-40).map((event) => JSON.stringify(event).slice(0, 400)).join("\n"));
    await Chat.closeAll();
  }
}
process.exit(failed ? 1 : 0);

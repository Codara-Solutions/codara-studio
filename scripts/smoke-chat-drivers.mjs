#!/usr/bin/env node
// Drives the installed `grok` and `agy` (and `pi` or `omp` when their path is
// given) through Studio's chat drivers, with a throwaway HOME and a model
// server on this machine. It needs no account and uses none.
//
//   node scripts/smoke-chat-drivers.mjs [grok] [antigravity] [pi=/path] [omp=/path]
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { alive, Chat, folder, pause, until } from "./chat-driver-lab.mjs";
import { AGENTS, base, modelServer, PNG } from "./chat-smoke-agents.mjs";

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
      if (capabilities.stopBackground) {
        const left = chat.of("tool").at(-1);
        await chat.session.stopBackground([left.id]);
        assert.deepEqual(chat.session.background(), []);
        assert.equal(chat.of("tool").find((item) => item.id === left.id).status, "stopped");
        assert.throws(() => execFileSync("/usr/bin/pgrep", ["-f", "sleep 317"]), "the command itself is gone");
        await until(() => chat.snapshot.turnId === null, "what it says about that");
        step("and can be stopped");
      }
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

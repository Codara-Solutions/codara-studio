#!/usr/bin/env node
// What the Chat shows of the subagents of Grok, Antigravity and Oh My Pi:
// their rows, their own steps, their questions, their end, and a resume.
import assert from "node:assert/strict";
import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Chat, drivers, folder, until } from "./chat-driver-lab.mjs";

const fake = path.join(path.dirname(fileURLToPath(import.meta.url)), "chat-driver-fake-acp.mjs");
const binary = path.join(folder("bin"), "agent");
writeFileSync(binary, `#!/bin/sh\nexec "${process.execPath}" "${fake}" "$@"\n`);
chmodSync(binary, 0o755);

function setup(style, mode) {
  const cwd = folder("work");
  const log = path.join(cwd, "log");
  writeFileSync(log, "");
  return {
    options: { binary, cwd, env: { PATH: process.env.PATH, HOME: cwd, FAKE_LOG: log, FAKE_STYLE: style, ...(mode ? { FAKE_MODE: mode } : {}) } },
    heard: () => readFileSync(log, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line)),
  };
}
const agents = (chat) => chat.of("tool").filter((item) => item.kind === "subagent");
const agent = (chat, title) => agents(chat).findLast((item) => item.title === title);
const below = (chat, row) => chat.items.filter((item) => item.parentId === row.id);
const allow = (chat, request) => chat.session.respond(request.id, { type: "approval", optionId: "yes" });

async function grok() {
  const { options, heard } = setup("grok");
  const chat = await Chat.open(drivers.grokDriver, options);
  assert.equal(chat.snapshot.capabilities.stopBackground, true);

  // Two at once, announced in the other order, using the same call id: each keeps its own steps.
  assert.equal(await chat.run("agents"), "done");
  const [one, two] = [agent(chat, "Read one"), agent(chat, "Read two")];
  assert.deepEqual([one.status, one.output, one.agent], ["done", "one is fine", { runtime: "grok", model: "grok-small", task: "Read one please" }]);
  assert.deepEqual([two.status, two.output], ["error", "the model is down"]);
  for (const [row, name] of [[one, "kid-1"], [two, "kid-2"]]) {
    assert.deepEqual(below(chat, row).map((item) => [item.type, item.text ?? item.title, item.turnId === row.turnId]), [["assistant", `${name} looks`, true], ["tool", "ls", true]]);
  }
  assert.equal(chat.of("todo").length, 0, "a subagent's plan is not the chat's");
  assert.equal(chat.of("user").length, 1, "a subagent's prompt is not the user's message");

  // Its question belongs to its own step.
  const turn = await chat.send("agentasks");
  let request = await chat.request("approval");
  const asking = chat.items.find((item) => item.id === request.itemId);
  assert.deepEqual([request.detail, asking.parentId], ["rm x", agent(chat, "Asks").id]);
  await allow(chat, request);
  assert.equal(await turn.ended(), "done");
  assert.equal(heard().find((line) => line.childAnswer).childAnswer.outcome.optionId, "yes");

  // One that outlives the turn: still running, may still ask, and then answers.
  await chat.run("agentbackground");
  assert.deepEqual([agent(chat, "Long look").status, agent(chat, "Long look").background], ["running", true]);
  assert.deepEqual(chat.session.background().map((entry) => entry.title), ["Long look"]);
  request = await chat.request("approval");
  assert.deepEqual([request.turnId, chat.snapshot.turnId], [null, null], "its question starts no turn of the chat");
  const ends = chat.ends().length;
  await chat.run("hello");
  assert.equal(chat.snapshot.requests.length, 1, "another turn's end does not answer for it");
  assert.equal(chat.ends().length, ends + 1);
  await allow(chat, request);
  await until(() => agent(chat, "Long look").status === "done", "the background subagent");
  assert.equal(agent(chat, "Long look").output, "a long answer");
  assert.equal(chat.session.background().length, 0);

  await chat.run("agentstop");
  await chat.session.stopBackground([agent(chat, "Endless").id]);
  await until(() => agent(chat, "Endless").status === "stopped", "the stopped subagent");
  await chat.run("background");
  await chat.session.stopBackground();
  assert.deepEqual(chat.of("tool").at(-1).status, "stopped", "one the agent no longer has is not left running");

  // A subagent of a subagent.
  await chat.run("agentnested");
  const [outer, inner] = [agent(chat, "Outer"), agent(chat, "Inner")];
  assert.deepEqual([inner.parentId, inner.status, inner.output, below(chat, inner).length], [outer.id, "done", "inner done", 2]);
  assert.ok(below(chat, inner).every((item) => item.status !== "running" && !item.streaming));
  await chat.session.close();

  const resumed = await Chat.open(drivers.grokDriver, { ...setup("grok", "subagents").options, nativeSessionId: "s-1" });
  assert.deepEqual(agents(resumed).map((item) => [item.title, item.status, item.output, item.agent.model]), [
    ["Front", "done", "front answer", "grok-small"], ["Behind", "done", "late answer", "grok-small"], ["Lost", "stopped", undefined, "grok-small"],
  ]);
  assert.deepEqual(resumed.of("user").map((item) => item.text), ["start them"], "Grok's notes to itself are not the user's");
  await resumed.session.close();
  console.log("grok subagents: ok");
}

async function antigravity() {
  const chat = await Chat.open(drivers.antigravityDriver, setup("antigravity").options);
  let turn = await chat.send("agents");
  let request = await chat.request("approval");
  const row = agent(chat, "Checker");
  assert.deepEqual([row.status, row.detail, row.agent], ["running", "Checker the folder", { runtime: "antigravity" }]);
  assert.equal(chat.items.find((item) => item.id === request.itemId).parentId, row.id);
  await allow(chat, request);
  await turn.ended();
  assert.equal(agent(chat, "Checker").status, "done");
  assert.deepEqual(below(chat, row).map((item) => [item.title, item.status, item.output]), [["ls conv-1", "done", "x\n"]]);

  // Nothing says whose steps these are, so they are not put below a guess.
  turn = await chat.send("agentpair");
  for (let index = 0; index < 2; index++) {
    request = await until(() => chat.snapshot.requests[0], "an approval");
    assert.equal(chat.items.find((item) => item.id === request.itemId).parentId, undefined);
    await allow(chat, request);
  }
  await turn.ended();
  assert.equal(agent(chat, "Tester").agent.model, "flash");
  assert.ok(agents(chat).every((item) => item.status === "done"));

  await chat.run("agentfails");
  assert.deepEqual([agent(chat, "Broken").status, agent(chat, "Broken").output], ["error", "Prompt is required"]);
  await chat.session.close();

  const resumed = await Chat.open(drivers.antigravityDriver, { ...setup("antigravity", "subagents").options, nativeSessionId: "s-1" });
  assert.deepEqual(agents(resumed).map((item) => [item.title, item.detail, item.status]), [["Checker", "Look", "done"]]);
  await resumed.session.close();
  console.log("antigravity subagents: ok");
}

async function omp() {
  const chat = await Chat.open(drivers.ompDriver, setup("omp").options);
  await chat.run("agents");
  assert.deepEqual(agents(chat).map((item) => [item.title, item.detail, item.status, item.background, item.agent]), ["One", "Two"].map((name) => [name, `${name} it`, "running", true, { runtime: "omp", model: "fake/small", effort: "high" }]));
  assert.deepEqual(chat.session.background().map((entry) => entry.title), ["One", "Two"]);
  // Another turn while they work: their reports still find their rows.
  await chat.run("hello");
  await until(() => agents(chat).every((item) => item.status !== "running"), "both subagents");
  assert.deepEqual(agents(chat).map((item) => [item.status, item.output]), [["done", "first\nsecond"], ["error", "quota"]]);
  assert.equal(chat.of("tool").length, 2, "the call itself is not shown beside its subagents");
  await chat.run("agentfails");
  assert.deepEqual([chat.of("tool").at(-1).status, chat.of("tool").at(-1).output], ["error", "Not a batch"]);
  await chat.session.close();

  const resumed = await Chat.open(drivers.ompDriver, { ...setup("omp", "subagents").options, nativeSessionId: "s-1" });
  assert.deepEqual(agents(resumed).map((item) => [item.title, item.status]), [["One", "done"], ["Two", "error"], ["Three", "stopped"], ["Lost", "stopped"]]);
  assert.deepEqual(resumed.of("user").map((item) => item.text), ["start them"]);
  await resumed.session.close();
  console.log("omp subagents: ok");
}

try {
  await Promise.all([grok(), antigravity(), omp()]);
} finally {
  await Chat.closeAll();
}

#!/usr/bin/env node
// The Grok, Antigravity and Oh My Pi chat drivers against a scripted agent.
import assert from "node:assert/strict";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { alive, Chat, drivers, folder, pause, until } from "./chat-driver-lab.mjs";

const { grokDriver, antigravityDriver, ompDriver, DeliveryUncertainError, questionForm, fileChange } = drivers;
const fake = path.join(path.dirname(fileURLToPath(import.meta.url)), "chat-driver-fake-acp.mjs");
const bin = folder("bin");
const binary = path.join(bin, "agent");
writeFileSync(binary, `#!/bin/sh\nexec "${process.execPath}" "${fake}" "$@"\n`);
chmodSync(binary, 0o755);

const STYLES = { grok: grokDriver, antigravity: antigravityDriver, omp: ompDriver };

function setup(style, mode, extra = {}) {
  const cwd = folder("work");
  const log = path.join(cwd, "log");
  writeFileSync(log, "");
  const env = { PATH: process.env.PATH, HOME: cwd, FAKE_LOG: log, FAKE_STYLE: style, ...(mode ? { FAKE_MODE: mode } : {}), ...extra };
  return { options: { binary, cwd, env }, heard: () => readFileSync(log, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line)) };
}
const last = (chat, type) => chat.of(type).at(-1);

/** An approval shows all the agent said it would do, or cannot be allowed. */
async function approvals(style) {
  const calls = [
    { kind: "execute", title: "run", rawInput: { command: "echo ok # note\nrm -rf x", is_background: true } },
    { name: "mcp__db__run", title: "db", rawInput: { sql: "DROP TABLE users" } },
    { name: "deploy", title: "Deploy", kind: "other", rawInput: { target: "prod\u202E" } },
    { kind: "edit", title: "Edit", rawInput: { file_path: "/w/a", old_string: "two", new_string: "three", replace_all: true } },
    { kind: "edit", title: "Edit", rawInput: { Path: "/w/a", Content: "new" } },
    { kind: "edit", title: "Edit", rawInput: { path: "/w/a", patch: "evil" } },
    { kind: "other", title: "Do something" },
    { kind: "other", title: "No arguments", rawInput: {} },
    { kind: "delete", title: "Delete", locations: [{ path: "/w/a" }] },
    { name: "call_mcp_tool", title: "db", rawInput: { ServerName: "db", ToolName: "run", Arguments: { sql: "DROP" }, Extra: 1 } },
  ];
  const chat = await Chat.open(STYLES[style], setup(style, null, { FAKE_APPROVALS: JSON.stringify(calls) }).options);
  const turn = await chat.send("approvals");
  const shown = [];
  for (const _call of calls) {
    shown.push(await chat.request("approval"));
    await chat.session.respond(shown.at(-1).id, { type: "approval", optionId: "no" });
  }
  await turn.ended();
  const [command, mcp, custom, edit, write, patch, unknown, none, remove, wrapped] = shown;
  assert.deepEqual([command.title, command.detail, command.reason], ["Run this command?", "echo ok # note\nrm -rf x", 'Other arguments: {"is_background":true}']);
  assert.equal(mcp.detail, 'Server: db\nTool: run\nArguments: {\n  "sql": "DROP TABLE users"\n}');
  assert.equal(custom.detail, '{\n  "target": "prod[U+202E]"\n}');
  assert.match(edit.changes[0].diff, /-two\n\+three/);
  assert.match(edit.reason, /"replace_all":true/);
  assert.match(write.changes[0].diff, /\+new/);
  assert.match(write.reason, /replaces all/);
  assert.match(patch.detail, /"patch": "evil"/);
  assert.deepEqual(unknown.options.map((option) => option.role), ["deny"]);
  assert.match(unknown.reason, /did not say what it would do/);
  assert.deepEqual([none.detail, none.options.length], ["No arguments", 2]);
  assert.deepEqual([remove.detail, remove.options.length], ["Delete /w/a", 2]);
  assert.match(wrapped.detail, /"sql": "DROP"/);
  if (style === "antigravity") assert.match(wrapped.reason, /"Extra":1/);
  await chat.session.close();
}

async function common(style) {
  const driver = STYLES[style];
  const { options, heard } = setup(style);
  assert.equal(driver.runtime, style);
  assert.equal(await driver.unsupported(binary, options.env), null);
  assert.match(await driver.unsupported(binary, { ...options.env, FAKE_VERSION: "agent 0.0.1" }), /too old/);
  assert.match(await driver.unsupported("/usr/bin/false", options.env), /could not start/);

  // Opening gives models and settings before it resolves, and an empty chat saves nothing.
  let chat = await Chat.open(driver, options);
  assert.equal(chat.snapshot.nativeSessionId, "s-1");
  assert.deepEqual(chat.snapshot.models.map((model) => model.id), ["m1", "m2"]);
  assert.deepEqual(chat.snapshot.models[0].efforts.map((effort) => effort.id), ["low", "high"]);
  assert.equal(chat.snapshot.settings.model, "m1");
  assert.equal(chat.snapshot.settings.effort, "low");
  assert.equal(chat.snapshot.settings.permissionMode, "default");
  assert.deepEqual(chat.snapshot.capabilities, chat.session.capabilities);
  assert.deepEqual(await chat.session.close(), { nativeSessionId: null, settings: chat.snapshot.settings });
  assert.deepEqual(chat.exits, [{ expected: true }]);

  chat = await Chat.open(driver, { ...options, settings: { model: "m2", effort: "high", permissionMode: "plan" } });
  assert.deepEqual([chat.snapshot.settings.model, chat.snapshot.settings.effort, chat.snapshot.settings.permissionMode], ["m2", "high", "plan"]);
  await chat.session.close();
  chat = await Chat.open(driver, { ...options, settings: { model: "retired" } });
  assert.equal(last(chat, "notice").level, "warning");
  await assert.rejects(chat.session.configure({ model: "retired" }), /does not offer/);

  // A turn: thinking, two replies, usage. U+2028 inside a reply is no line end.
  const { clientId, ended } = await chat.send("hello", { files: ["/w/a b.txt"], images: [{ name: "i", mime: "image/png", bytes: Buffer.from("img") }], appContext: [{ key: "k", text: "note" }] });
  assert.equal(await ended(), "done");
  assert.deepEqual(chat.items.slice(1).map(({ type, text }) => [type, text]), [["user", "hello"], ["reasoning", "thinking"], ["assistant", "Hello\u2028there"], ["assistant", "Second"]]);
  assert.equal(last(chat, "user").clientId, clientId);
  assert.ok(chat.items.every((item) => !item.streaming));
  if (style !== "grok") assert.deepEqual(chat.snapshot.usage, { contextTokens: 50, contextWindow: 1000, inputTokens: 40, outputTokens: 10 });
  const sent = heard().findLast((message) => message.method === "session/prompt").params.prompt;
  assert.equal(sent[0].text, "hello\n\n<app-context key=\"k\">\nnote\n</app-context>");
  assert.deepEqual(sent.slice(1), [{ type: "image", mimeType: "image/png", data: "aW1n" }, { type: "resource_link", uri: "file:///w/a%20b.txt", name: "a b.txt" }]);

  const two = ["one", "two"].map((name) => ({ name, mime: "image/png", bytes: Buffer.from(name) }));
  await chat.run("make [Image 1] like [Image 2]", { images: two });
  assert.deepEqual(heard().findLast((message) => message.method === "session/prompt").params.prompt.map((block) => block.text ?? Buffer.from(block.data, "base64").toString()),
    ["make [Image 1] like [Image 2]", "one", "two"]);

  await chat.run("", { skill: { name: "review" } });
  assert.equal(heard().findLast((message) => message.method === "session/prompt").params.prompt[0].text, "/review");
  await assert.rejects(chat.session.send({ text: "" }, "x"), /nothing to send/);

  // Approvals.
  for (const [optionId, status] of [["yes", "done"], ["no", "declined"]]) {
    const turn = await chat.send("approve");
    const request = await chat.request("approval");
    assert.deepEqual([request.kind, request.title, request.detail, request.reason, request.itemId.startsWith("tool:t1")], ["command", "Run this command?", "rm x", "remove", true]);
    assert.deepEqual(request.options.map((option) => option.role), ["allow", "allow-always", "deny"]);
    await assert.rejects(chat.session.respond(request.id, { type: "approval", optionId: "other" }), /not one of the choices/);
    await assert.rejects(chat.session.respond(request.id, { type: "question", answers: {} }), /does not fit/);
    await chat.session.respond(request.id, { type: "approval", optionId });
    await assert.rejects(chat.session.respond(request.id, { type: "approval", optionId }), /already answered/);
    assert.equal(await turn.ended(), "done");
    assert.equal(last(chat, "tool").status, status);
    assert.equal(last(chat, "tool").output, optionId === "yes" ? "line\n" : undefined);
    assert.match(last(chat, "assistant").text, new RegExp(`"optionId":"${optionId}"`));
    assert.equal(chat.snapshot.requests.length, 0);
  }
  assert.ok(chat.events.some((event) => event.type === "delta" && event.text === "ne"), "growing output is sent as a delta");

  // A form no question can hold.
  let turn = await chat.send("form");
  let request = await chat.request("elicitation");
  assert.deepEqual(request.schema.properties, { count: { type: "integer" } });
  await chat.session.respond(request.id, { type: "elicitation", action: "accept", content: { count: 2 } });
  await turn.ended();
  assert.equal(last(chat, "assistant").text, `{"action":"accept","content":{"count":2}}`);

  // Edits, an MCP tool, and a call id used twice.
  await chat.run("edit");
  const tools = chat.of("tool").slice(-4);
  assert.deepEqual(tools[0].changes, [{ path: "/w/f", kind: "update", diff: "--- a/w/f\n+++ b/w/f\n@@ -1,2 +1,2 @@\n a\n-b\n+c\n", added: 1, removed: 1 }]);
  assert.equal(tools[1].changes[0].kind, "add");
  assert.deepEqual([tools[2].kind, tools[2].title, tools[2].mcp], ["mcp", "srv: do_it", { server: "srv", tool: "do_it", arguments: { q: 1 } }]);
  assert.deepEqual([tools[3].title, tools[3].id === tools[0].id], ["Again", false]);
  await chat.run("list");
  assert.deepEqual(last(chat, "todo").steps.map((step) => step.status), ["done", "running", "pending"]);

  // What this build does not know, and what makes no sense.
  assert.equal(await chat.run("weird"), "done");
  assert.equal(last(chat, "assistant").text, "still here");
  assert.ok(!chat.of("assistant").some((item) => item.text.includes("subagent")));
  assert.deepEqual(chat.snapshot.commands, [{ name: "fine", kind: "command" }]);
  assert.equal(heard().find((message) => message.unknown).unknown.error.code, -32601);
  assert.equal(last(chat, "tool").status, "done", "a call without an end finishes with its turn");

  // Errors: refused before a turn, and failed inside one.
  const count = chat.items.length;
  await assert.rejects(chat.session.send({ text: "refuse" }, "r"), (error) => !(error instanceof DeliveryUncertainError) && /bad prompt/.test(error.message));
  await assert.rejects(chat.session.send({ text: "nologin" }, "r"), /not signed in|no model it can use/);
  assert.equal(chat.items.length, count);
  assert.equal(chat.snapshot.turnId, null);
  assert.equal(await chat.run("fail"), "error");
  assert.match(last(chat, "notice").text, /the model is down/);
  assert.equal(last(chat, "notice").canRetry, true);

  // Stop, with a running tool and with an open question.
  turn = await chat.send("hang");
  await assert.rejects(chat.session.send({ text: "more" }, "m"), /still working/);
  await chat.session.stop();
  assert.equal(await turn.ended(), "stopped");
  assert.equal(last(chat, "tool").status, "stopped");
  turn = await chat.send("hangask");
  await chat.request("approval");
  await chat.session.stop();
  assert.equal(await turn.ended(), "stopped");
  assert.equal(chat.snapshot.requests.length, 0);
  assert.deepEqual(heard().find((message) => message.cancelled).cancelled, { outcome: { outcome: "cancelled" } });
  await chat.session.stop();

  // A command that Stop ended reads as stopped, told before the turn's end or after it. One that had failed stays failed.
  turn = await chat.send("failstop");
  await until(() => last(chat, "tool").title === "after", "the commands");
  await chat.session.stop();
  assert.equal(await turn.ended(), "stopped");
  await until(() => chat.snapshot.title === "all told", "the last report");
  assert.deepEqual(chat.of("tool").slice(-3).map(({ title, status }) => [title, status]), [["broken", "error"], ["before", "stopped"], ["after", "stopped"]]);

  // The rest of a stopped reply joins it and begins no turn; a reply of its own does.
  for (const words of ["tail", "tailnamed"]) {
    turn = await chat.send(words);
    await until(() => last(chat, "assistant").text === "working", "the reply");
    await chat.session.stop();
    const { turnId } = last(chat, "user");
    await until(() => chat.of("assistant").some((item) => item.turnId === turnId && item.text === "working tail" && !item.streaming), "the rest of it");
    const begun = () => chat.events.filter((event) => event.type === "turn-started").length;
    if (words === "tail") assert.deepEqual([chat.snapshot.turnId, begun()], [null, chat.ends().length]);
    else {
      await until(() => last(chat, "assistant").text === "news", "the next reply");
      assert.equal(last(chat, "assistant").turnId, chat.snapshot.turnId);
      await chat.session.stop();
    }
  }

  // What the user writes with a refusal reaches the agent, once.
  const told = () => heard().filter((message) => message.method && JSON.stringify(message.params).includes("steer clear"));
  turn = await chat.send("declined");
  request = await chat.request("approval");
  await chat.session.respond(request.id, { type: "approval", optionId: "no", message: "steer clear of it" });
  await turn.ended();
  await until(() => last(chat, "user").text === "steer clear of it" && told().length && !chat.snapshot.turnId, "the note");
  assert.deepEqual(told().map(({ method }) => method), [style === "omp" ? "_session/steering" : "session/prompt"]);
  assert.equal(last(chat, "user").steered, style === "grok" ? undefined : true);

  // The agent goes on by itself after its turn, as when a background job ends.
  await chat.run("wake");
  const turns = chat.ends().length;
  await until(() => last(chat, "assistant").text === "woke up" && chat.snapshot.turnId, "the agent to wake");
  assert.equal(await until(() => chat.ends()[turns], "its turn to end", 8_000), "done");

  await chat.run("helper");
  assert.deepEqual([last(chat, "tool").kind, last(chat, "tool").agent, last(chat, "tool").outputTruncated], ["subagent", { runtime: style, model: "small" }, true]);
  assert.deepEqual(chat.snapshot.capabilities.permissionModes.filter((mode) => mode.isDefault).map((mode) => mode.id), ["default"]);
  await chat.session.compact();
  await until(() => chat.snapshot.turnId === null, "the compaction");
  assert.equal(last(chat, "compact").status, "done");
  assert.deepEqual(await chat.session.fork(), { nativeSessionId: "s-2" });

  // Close waits for everything the agent started, also a child that ignores signals.
  await chat.run("child");
  const child = Number(last(chat, "assistant").text);
  const { pid } = heard().findLast((message) => message.start);
  assert.ok(alive(child) && alive(pid));
  assert.equal((await chat.session.close()).nativeSessionId, "s-1");
  assert.ok(!alive(child) && !alive(pid));
  assert.deepEqual(chat.exits, [{ expected: true }]);
  await assert.rejects(chat.session.send({ text: "late" }, "l"), /not running/);

  // Resume.
  chat = await Chat.open(driver, { ...options, nativeSessionId: "s-1" });
  assert.deepEqual(chat.items.map((item) => [item.id, item.type, item.text ?? item.title, item.status]), [
    ["u0", "user", "first", undefined], ["u0.0", "assistant", "one", undefined], ["u1", "user", "second", undefined],
    ["u2", "user", "third", undefined], ["tool:old", "tool", "ls", "stopped"],
    ...(style === "grok" ? [["u3.0", "assistant", "woken", undefined]] : []),
  ]);
  assert.deepEqual(chat.items[0].files, ["/w/f.txt"]);
  assert.deepEqual(chat.of("user").map((item) => item.timeUnknown), [true, true, undefined]);
  assert.equal(chat.of("user")[2].at, 1_000);
  assert.equal(chat.snapshot.turnId, null);
  assert.equal((await chat.session.close()).nativeSessionId, "s-1");
  await assert.rejects(Chat.open(driver, { ...options, nativeSessionId: "gone" }), /no longer has this conversation/);

  // Crashes: during a turn, and before the message was acknowledged.
  chat = await Chat.open(driver, options);
  assert.equal(await chat.run("crash"), "error");
  await until(() => chat.exits.length, "the exit");
  assert.equal(chat.exits[0].expected, false);
  assert.match(chat.exits[0].message, /stopped unexpectedly \(exit code 3\)/);
  await chat.session.close();
  assert.equal(chat.exits.length, 1);
  chat = await Chat.open(driver, options);
  await assert.rejects(chat.session.send({ text: "vanish" }, "v"), DeliveryUncertainError);
  assert.equal(chat.of("user").length, 0);

  // Opening that cannot work ends the process and says why.
  for (const [mode, reason] of [["nologin", /sign/], ["future", /protocol/], ["dies", /config\.toml is broken/]]) {
    const failing = setup(style, mode);
    await assert.rejects(Chat.open(driver, failing.options), reason);
    assert.ok(!alive(failing.heard()[0].pid));
  }
  const silent = setup(style, "silent");
  const controller = new AbortController();
  const opening = Chat.open(driver, { ...silent.options, signal: controller.signal });
  await until(() => silent.heard().length > 1, "initialize");
  controller.abort();
  await assert.rejects(opening, /closed before it had started/);
  assert.ok(!alive(silent.heard()[0].pid));
  console.log(`${style}: ok`);
}

async function grok() {
  const { options, heard } = setup("grok");
  const chat = await Chat.open(grokDriver, options);
  assert.deepEqual(heard()[0].start, ["agent", "--no-leader", "stdio"]);
  assert.deepEqual(chat.snapshot.models[0], { id: "m1", label: "M1", images: true, defaultEffort: "low", efforts: [{ id: "low", label: "Low" }, { id: "high", label: "High" }] });

  let turn = await chat.send("ask");
  let request = await chat.request("question");
  assert.equal(request.fromAgent, true, "Grok's own tool");
  assert.deepEqual(request.questions[0], { id: "q0", text: "Which?", multiple: true, allowOther: true, options: [{ id: "A", label: "A", description: "first" }, { id: "B", label: "B" }] });
  await chat.session.respond(request.id, { type: "question", answers: { q0: ["A", "mine"] } });
  await turn.ended();
  assert.deepEqual(JSON.parse(last(chat, "assistant").text), { outcome: "accepted", answers: { "Which?": ["A", "mine"] } });
  for (const response of [{ answers: {}, declined: true }, { answers: { q0: [] } }]) {
    turn = await chat.send("ask");
    request = await chat.request("question");
    await chat.session.respond(request.id, { type: "question", ...response });
    await turn.ended();
    assert.deepEqual(JSON.parse(last(chat, "assistant").text), { outcome: "cancelled" });
  }

  for (const [response, reply, state] of [
    [{ optionId: "approve" }, { outcome: "approved" }, "accepted"], [{ optionId: "revise", message: "smaller" }, { outcome: "cancelled", feedback: "smaller" }, "rejected"],
  ]) {
    turn = await chat.send("plan");
    request = await chat.request("plan");
    assert.deepEqual([request.text, last(chat, "plan").state], ["# The plan", "proposed"]);
    await chat.session.respond(request.id, { type: "plan", ...response });
    await turn.ended();
    assert.deepEqual(JSON.parse(last(chat, "assistant").text), reply);
    assert.equal(last(chat, "plan").state, state);
  }

  // Approving everything is only taken at session setup.
  turn = await chat.send("hang");
  await assert.rejects(chat.session.configure({ permissionMode: "always-approve" }), /Wait for Grok/);
  await chat.session.steer({ text: "also this", files: ["/w/x"] }, "steer-1");
  assert.deepEqual([last(chat, "user").text, last(chat, "user").steered], ["also this", true]);
  assert.equal(heard().at(-1).params.text, "also this\nAttached: /w/x");
  await chat.session.stop();
  await chat.session.configure({ permissionMode: "always-approve" });
  assert.equal(chat.snapshot.settings.permissionMode, "always-approve");
  assert.deepEqual(heard().findLast((message) => message.method === "session/resume").params._meta, { yoloMode: true });
  await chat.session.configure({ permissionMode: "plan" });
  assert.deepEqual(heard().findLast((message) => message.method === "session/resume").params._meta, { yoloMode: false });
  assert.equal(heard().at(-1).params.modeId, "plan");
  await assert.rejects(chat.session.steer({ text: "late" }, "steer-2"), /already finished/);

  await chat.run("background");
  assert.deepEqual(chat.session.background().map((entry) => entry.title), ["serve"]);
  assert.equal(last(chat, "tool").status, "running");
  await until(() => chat.session.background().length === 0, "the end of the background command");
  assert.deepEqual([last(chat, "tool").status, last(chat, "tool").exitCode], ["done", 0]);

  await chat.run("serve");
  await assert.rejects(chat.session.stopBackground(["other"]), /no longer running/);
  await chat.session.stopBackground([last(chat, "tool").id]);
  assert.deepEqual([last(chat, "tool").status, chat.session.background()], ["stopped", []]);
  // Its own report of that end arrives during the next turn.
  const rows = chat.of("tool").length;
  await chat.run("report");
  assert.deepEqual([last(chat, "assistant").text, chat.of("tool").length, last(chat, "tool").status], ["reported", rows, "stopped"]);

  await chat.run("quick");
  assert.deepEqual([last(chat, "tool").title, last(chat, "tool").status, last(chat, "tool").exitCode, chat.session.background()], ["quick", "done", 0, []]);

  turn = await chat.send("stopserve");
  await until(() => chat.session.background().length, "the background command");
  const before = chat.ends().length;
  await chat.session.stop();
  await until(() => chat.ends().length === before + 2, "the turn its end begins");
  assert.deepEqual([chat.ends().slice(before), last(chat, "assistant").text], [["stopped", "done"], "built"]);
  await chat.session.compact();
  assert.deepEqual([last(chat, "compact").tokensBefore, last(chat, "compact").tokensAfter], [900, 80]);

  // Grok's own numbering skips prompts, so the words decide.
  for (const text of ["hello", "list", "edit"]) await chat.run(text);
  const list = chat.of("user").findLast((item) => item.text === "list");
  assert.deepEqual(await chat.session.fork(last(chat, "todo").turnId === list.turnId ? list.id : ""), { nativeSessionId: "s-2" });
  assert.deepEqual(heard().findLast((message) => message.method === "_x.ai/rewind/execute").params, { sessionId: "s-2", targetPromptIndex: 3, force: true, mode: "conversation_only" });
  assert.deepEqual(await chat.session.rewind(list.id), { text: "list" });
  assert.deepEqual(heard().at(-1).params, { sessionId: "s-1", targetPromptIndex: 2, force: true, mode: "conversation_only" });
  await assert.rejects(chat.session.rewind(list.id), /no longer has this message/);
  await chat.run("hello again");
  assert.ok(Number(last(chat, "user").id.slice(1)) > Number(list.id.slice(1)), "an id is never used twice");
  await chat.session.close();
  console.log("grok extensions: ok");
}

/** Antigravity has no flag for Studio's server: it gets it with each session. */
async function studioTools() {
  const calls = [{ name: "mcp_codara-studio_codara_session_start", title: "Run mcp_codara-studio_codara_session_start", kind: "other", rawInput: { runtime: "claude", brief: "Say the time" } }];
  const { options, heard } = setup("antigravity", null, { FAKE_APPROVALS: JSON.stringify(calls), SPARK_AGENT_TOKEN: "FAKE_token" });
  const mcpServer = { name: "codara-studio", command: "/bin/node", args: ["server.js"], env: { ELECTRON_RUN_AS_NODE: "1" } };
  const chat = await Chat.open(antigravityDriver, { ...options, mcpServer });
  const given = {
    mcpServers: [{ name: "codara-studio", command: "/bin/node", args: ["server.js"], env: [{ name: "ELECTRON_RUN_AS_NODE", value: "1" }] }],
    _meta: { antigravity: { eagerMcpServers: ["codara-studio"] } },
  };
  assert.deepEqual(heard().find((message) => message.method === "session/new").params, { cwd: options.cwd, ...given });
  assert.ok(!JSON.stringify(heard()).includes("FAKE_token"), "the pane's token is never sent");

  const turn = await chat.send("approvals");
  const asked = await chat.request("approval");
  assert.equal(asked.title, "codara-studio: codara_session_start");
  assert.match(asked.detail, /Say the time/);
  await chat.session.respond(asked.id, { type: "approval", optionId: "no" });
  await turn.ended();
  const { kind, mcp } = last(chat, "tool");
  assert.deepEqual([kind, mcp], ["mcp", { server: "codara-studio", tool: "codara_session_start", arguments: calls[0].rawInput }]);

  await chat.run("hello");
  await chat.run("list");
  await chat.session.fork(chat.of("user").at(-2).id);
  const { params } = heard().findLast((message) => message.method === "session/fork");
  assert.deepEqual([params.mcpServers, params._meta], [given.mcpServers, { ...given._meta, jetbrains: { air: { fork: { messageId: params._meta.jetbrains.air.fork.messageId } } } }]);
  await chat.session.close();
}

/** Its CLI can only skip permissions for a whole process, so the chat answers for the user. */
async function bypass() {
  const mode = "bypassPermissions";
  const { options, heard } = setup("antigravity", null, { FAKE_REFUSED_MODE: "plan" });
  const chat = await Chat.open(antigravityDriver, options);
  assert.deepEqual(chat.snapshot.capabilities.permissionModes.map(({ id, dangerous }) => [id, !!dangerous]), [["default", false], ["plan", false], [mode, true]]);
  const allowed = { outcome: { outcome: "selected", optionId: "yes" } };
  const asks = async () => {
    const turn = await chat.send("approve");
    const asked = await chat.request("approval");
    await chat.session.respond(asked.id, { type: "approval", optionId: "no" });
    await turn.ended();
  };
  await asks();

  await chat.session.configure({ permissionMode: mode });
  assert.equal(chat.snapshot.settings.permissionMode, mode);
  assert.equal(heard().at(-1).params.modeId, "default", "Antigravity never hears of a mode it does not have");
  assert.equal(await chat.run("approve"), "done");
  // Once, never always: that would outlast the mode.
  assert.deepEqual(JSON.parse(last(chat, "assistant").text), allowed);
  assert.deepEqual([last(chat, "tool").status, last(chat, "tool").exitCode], ["done", 0]);

  // What only the user can answer is still asked, and so is a call that offers no "once".
  for (const [text, type, response] of [["form", "elicitation", { action: "decline" }], ["declined", "approval", { optionId: "no", message: "steer clear of it" }]]) {
    const turn = await chat.send(text);
    await chat.session.respond((await chat.request(type)).id, { type, ...response });
    await turn.ended();
  }

  await assert.rejects(chat.session.configure({ permissionMode: "plan" }), /no such mode/);
  assert.equal(chat.snapshot.settings.permissionMode, "default", "a refused change leaves the chat asking");
  await asks();
  await chat.session.close();

  const again = await Chat.open(antigravityDriver, { ...options, nativeSessionId: "s-1", settings: { permissionMode: mode } });
  assert.equal(again.snapshot.settings.permissionMode, mode, "a reopened chat keeps it");
  await again.run("approve");
  assert.deepEqual(JSON.parse(last(again, "assistant").text), allowed);
  await again.session.close();
  console.log("antigravity bypass: ok");
}

async function antigravity() {
  const { options, heard } = setup("antigravity");
  const chat = await Chat.open(antigravityDriver, options);
  assert.deepEqual(heard()[0].start, ["acp"]);
  // The first prompt ends when the second takes over; the turn goes on until that one ends.
  const turn = await chat.send("slow");
  await chat.session.steer({ text: "steer it" }, "steer-1");
  assert.equal(await turn.ended(), "done");
  assert.equal(chat.ends().length, 1);
  assert.equal(last(chat, "user").steered, true);
  assert.equal(last(chat, "assistant").text, "steered");
  assert.equal(await chat.run("saiderror"), "error");
  assert.equal(last(chat, "notice").text, "Antigravity: Error 400");
  await chat.run("hello");
  await chat.run("list");
  await chat.session.fork(chat.of("user").at(-2).id);
  assert.deepEqual(heard().findLast((message) => message.method === "session/fork").params._meta, { jetbrains: { air: { fork: { messageId: "r2" } } } });
  await questions(chat);
  await chat.run("daemon");
  const { daemon } = heard().find((message) => message.daemon);
  assert.deepEqual([last(chat, "tool").status, last(chat, "tool").background], ["running", true]);
  await chat.session.stopBackground();
  assert.deepEqual([last(chat, "tool").status, chat.session.background(), alive(daemon)], ["stopped", [], false]);
  await chat.session.close();
  assert.deepEqual(heard().find((message) => message.method === "session/new").params, { cwd: options.cwd, mcpServers: [] });
  await studioTools();
  console.log("antigravity extensions: ok");

  // It says only that the quota is used up; the account says until when, for the chat's own models.
  const limited = await Chat.open(antigravityDriver, setup("antigravity").options);
  await limited.run("quota");
  await until(() => last(limited, "notice")?.limit?.resetsAt, "the reset of the quota");
  assert.equal(last(limited, "notice").limit.resetsAt, Date.parse("2099-01-01T05:00:00Z"));
  await limited.session.close();
}

async function omp() {
  const { options, heard } = setup("omp");
  const chat = await Chat.open(ompDriver, { ...options, launchArgs: ["--extension", "x"] });
  assert.deepEqual(heard()[0].start, ["acp", "--extension", "x"]);
  const turn = await chat.send("hang");
  await chat.session.steer({ text: "also" }, "steer-1");
  assert.equal(last(chat, "user").steered, true);
  await chat.session.stop();
  await turn.ended();
  await questions(chat);
  await chat.session.close();
  console.log("omp extensions: ok");
}

async function questions(chat) {
  for (const [answers, reply] of [
    [{ one: ["b"], many: ["x", "y"] }, { action: "accept", content: { one: "b", many: ["x", "y"] } }],
    [{ one: ["my own"] }, { action: "accept", content: { one__other: "my own" } }],
    [{}, { action: "decline" }],
  ]) {
    const turn = await chat.send("ask");
    const request = await chat.request("question");
    assert.equal(request.fromAgent, undefined, "a form can also be an extension's or a tool server's");
    assert.deepEqual(request.questions.map(({ id, text, multiple, allowOther }) => [id, text, multiple, allowOther]), [["one", "One?", false, true], ["many", "Many?", true, false]]);
    await chat.session.respond(request.id, { type: "question", answers });
    await turn.ended();
    assert.deepEqual(JSON.parse(last(chat, "assistant").text), reply);
  }
}

// ---- Parts -----------------------------------------------------------------
assert.equal(questionForm("m", { properties: { n: { type: "number" } } }), null);
assert.equal(questionForm("m", null), null);
assert.equal(questionForm("Go?", { properties: { value: { type: "string", enum: ["Yes", "No"] } } }).questions[0].text, "Go?");
assert.equal(fileChange("f", "same\n", "same\n").diff, undefined);
const long = Array.from({ length: 30 }, (_, index) => `l${index}`);
const changed = long.with(1, "A").with(28, "B");
const { diff, added, removed } = fileChange("f", long.join("\n"), changed.join("\n"), 10);
assert.deepEqual([added, removed, diff.match(/^@@.*@@$/gm)], [2, 2, ["@@ -10,5 +10,5 @@", "@@ -35,5 +35,5 @@"]]);
assert.match(fileChange("f", null, "x\n").diff, /^--- \/dev\/null\n\+\+\+ b\/f\n@@ -0,0 \+1,1 @@\n\+x\n$/);

// An agent that ignores its closed input and SIGTERM is still ended.
{
  const { options, heard } = setup("grok", "stubborn");
  const chat = await Chat.open(grokDriver, options);
  await chat.session.close();
  assert.ok(!alive(heard()[0].pid));
}
await pause(0);
assert.ok(existsSync(fake));
try {
  await Promise.all(Object.keys(STYLES).map(common));
  await Promise.all(Object.keys(STYLES).map(approvals));
  await Promise.all([grok(), antigravity(), bypass(), omp()]);
} finally {
  await Chat.closeAll();
}

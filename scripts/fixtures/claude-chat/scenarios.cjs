"use strict";

// What the recorder does with the real `claude` and what the suite repeats
// against the recording: the same steps and the same checks. `reply` is the
// model's side and only runs while recording.

const assert = require("node:assert/strict");
const path = require("node:path");

const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
const APP = "ui://demo/board";

const text = (value) => ({ type: "text", text: value });
let calls = 0;
const tool = (name, input) => ({ type: "tool_use", id: `toolu_${String(++calls).padStart(4, "0")}`, name, input });
const blocks = (...list) => ({ blocks: list });

const by = (chat, type, test = () => true) => chat.view.items.filter((item) => item.type === type && test(item));
const one = (chat, type, test) => {
  const found = by(chat, type, test);
  assert.equal(found.length, 1, `one ${type} item, got ${found.length}`);
  return found[0];
};
const allow = (chat, optionId = "allow") => chat.request("approval").then((request) => chat.answer(request, { type: "approval", optionId }));
const streaming = (chat) => chat.until("streamed text", (view) => view.items.some((item) => item.type === "assistant" && item.streaming));

const scenarios = [
  {
    name: "tools",
    reply(prompt, { cwd, results }) {
      if (prompt.includes("think")) return blocks({ type: "thinking", thinking: "Let me think about it." }, text("Here is the answer."));
      if (prompt.includes("picture")) return blocks(text("A dot."));
      if (prompt.includes("write")) return results ? blocks(text("Written.")) : blocks(tool("Write", { file_path: path.join(cwd, "made.txt"), content: "one\ntwo\n" }));
      if (prompt.includes("change")) return results ? blocks(text("Changed.")) : blocks(tool("Edit", { file_path: path.join(cwd, "made.txt"), old_string: "two", new_string: "three" }));
      if (prompt.includes("fail")) return results ? blocks(text("It failed.")) : blocks(tool("Bash", { command: "echo out; exit 3", description: "Fail" }));
      if (prompt.includes("no")) return results ? blocks(text("All right.")) : blocks(tool("Bash", { command: "node never.js", description: "Run it" }));
      return null;
    },
    async run(chat) {
      assert.equal(chat.view.nativeSessionId, null, "no session before the first message");
      assert.ok(chat.view.models.some((model) => model.isDefault && model.efforts.length));
      assert.equal(chat.view.settings.permissionMode, "default");
      const clientId = "3f0c2a3e-7a0e-4a63-9d0c-5a8f6c1b2d3e";
      assert.equal(await chat.say("think first", { clientId }), "done");
      assert.ok(chat.view.nativeSessionId);
      assert.equal(one(chat, "user").clientId, clientId);
      assert.deepEqual(by(chat, "reasoning").map((item) => [item.text, item.streaming]), [["Let me think about it.", false]]);
      assert.deepEqual(by(chat, "assistant").map((item) => [item.text, item.streaming]), [["Here is the answer.", false]]);
      assert.ok(chat.events.filter((event) => event.type === "delta").length >= 2, "text arrives in parts");
      assert.equal(chat.view.usage.contextTokens, 1540);
      assert.ok(chat.view.usage.contextWindow > 100_000);

      await chat.say("a picture", { images: [{ name: "dot.png", mime: "image/png", bytes: new Uint8Array(Buffer.from(PNG, "base64")) }] });
      assert.equal(by(chat, "user").at(-1).images[0].url, `data:image/png;base64,${PNG}`);

      await chat.say("write a file", {}, async () => {
        const request = await chat.request("approval");
        assert.equal(request.kind, "edit");
        assert.match(request.changes[0].diff, /^--- \/dev\/null\n\+\+\+ b\/made\.txt\n@@ -0,0 \+1,2 @@\n\+one\n\+two\n$/);
        assert.deepEqual(request.options.map(({ role }) => role), ["allow", "allow-always", "deny", "stop"]);
        await chat.answer(request, { type: "approval", optionId: request.options[1].id });
      });
      const written = one(chat, "tool", (item) => item.title === "made.txt");
      assert.deepEqual([written.kind, written.status, written.changes[0].kind, written.changes[0].added], ["edit", "done", "add", 2]);
      assert.equal(chat.view.settings.permissionMode, "acceptEdits", "the suggestion was to accept edits");

      await chat.say("change it");
      const [change] = by(chat, "tool", (item) => item.title === "made.txt").at(-1).changes;
      assert.deepEqual([change.kind, change.added, change.removed], ["update", 1, 1]);
      assert.match(change.diff, /-two\n\+three/);

      await chat.say("fail please", {}, () => allow(chat));
      const failed = one(chat, "tool", (item) => item.title.startsWith("echo out"));
      assert.deepEqual([failed.kind, failed.status, failed.exitCode, failed.output], ["command", "error", 3, "out"]);

      await chat.say("say no", {}, () => allow(chat, "deny"));
      assert.equal(one(chat, "tool", (item) => item.title === "node never.js").status, "declined");
    },
  },
  {
    name: "questions",
    reply(prompt, { results, request }) {
      if (prompt.includes("ask") || prompt.includes("skip")) {
        return results ? blocks(text("Thanks.")) : blocks(tool("AskUserQuestion", { questions: [
          { question: "Which colour?", header: "Colour", multiSelect: false, options: [{ label: "Red", description: "warm" }, { label: "Blue", description: "cold" }] },
          { question: "Which sizes?", header: "Sizes", multiSelect: true, options: [{ label: "S", description: "small" }, { label: "L", description: "large" }] },
        ] }));
      }
      if (prompt.includes("plan")) {
        const done = results?.length ?? 0;
        if (done === 0) return blocks(tool("Write", { file_path: /(\/[^\s"`]+\/plans\/[^\s"`]+?\.md)/.exec(JSON.stringify(request))[1], content: "# Plan\n\n1. Do it\n" }));
        return done === 1 || results.at(-1).includes("Change the plan") ? blocks(tool("ExitPlanMode", {})) : blocks(text("On it."));
      }
      return null;
    },
    async run(chat) {
      await chat.say("ask me", {}, async () => {
        const request = await chat.request("question");
        const [colour, sizes] = request.questions;
        assert.deepEqual([colour.header, colour.multiple, sizes.multiple, colour.options[1].description], ["Colour", false, true, "cold"]);
        await chat.answer(request, { type: "question", answers: { [colour.id]: ["a dark green"], [sizes.id]: sizes.options.map(({ id }) => id) } });
      });
      assert.equal(one(chat, "tool").output, "a dark green\nS, L");
      await chat.say("skip it", {}, async () => chat.answer(await chat.request("question"), { type: "question", answers: {} }));
      assert.equal(by(chat, "tool").at(-1).status, "declined");

      await chat.session.configure({ permissionMode: "plan" });
      assert.equal(chat.view.settings.permissionMode, "plan");
      await chat.say("plan it", {}, async () => {
        const first = await chat.request("plan");
        assert.match(first.text, /1\. Do it/);
        assert.equal(chat.find("plan").state, "proposed");
        await chat.answer(first, { type: "plan", optionId: "deny", message: "shorter" });
        const second = await chat.until("the plan again", (view) => view.requests.find((request) => request.type === "plan" && request.id !== first.id));
        await chat.answer(second, { type: "plan", optionId: "acceptEdits" });
      });
      assert.deepEqual(by(chat, "plan").map(({ state }) => state), ["rejected", "accepted"]);
      assert.equal(chat.view.settings.permissionMode, "acceptEdits");
    },
  },
  {
    // The newest models are not given these tools, in the terminal neither.
    name: "todo",
    settings: { model: "claude-opus-4-6" },
    reply(prompt, { results }) {
      switch (results?.length ?? 0) {
        case 0: return blocks(tool("ToolSearch", { query: "select:TaskCreate,TaskUpdate" }));
        case 1: return blocks(tool("TaskCreate", { subject: "First", description: "a" }), tool("TaskCreate", { subject: "Second", description: "b" }));
        case 3: return blocks(tool("TaskUpdate", { taskId: "1", status: "completed" }), tool("TaskUpdate", { taskId: "2", status: "in_progress" }));
        default: return blocks(text("Listed."));
      }
    },
    async run(chat) {
      await chat.say("make a list");
      assert.deepEqual(one(chat, "todo").steps, [{ text: "First", status: "done" }, { text: "Second", status: "running" }]);
      assert.equal(by(chat, "tool").length, 0);
    },
  },
  {
    name: "stop-and-steer",
    reply(prompt, { results }) {
      if (prompt.includes("slow")) return { ...blocks(text("one two three four five six")), delayMs: 700 };
      if (prompt.includes("wait") && !results) return blocks(tool("Bash", { command: "sleep 2", description: "Wait" }));
      if (prompt.includes("hang")) return blocks(tool("Bash", { command: "sleep 30", description: "Hang" }));
      return blocks(text("Fine."));
    },
    async run(chat) {
      const running = (title) => chat.until(`${title} to run`, (view) => view.items.some((item) => item.type === "tool" && item.title === title && item.status === "running"));
      assert.equal(await chat.say("slow one", {}, async () => { await streaming(chat); await chat.session.stop(); }), "stopped");
      assert.ok(!chat.view.items.some((item) => item.streaming));
      assert.equal(by(chat, "notice").length, 0, "a stop is not an error");
      assert.equal(await chat.say("hang on", {}, async () => { await running("sleep 30"); await chat.session.stop(); }), "stopped");
      assert.equal(one(chat, "tool").status, "stopped");

      assert.equal(await chat.say("wait a bit", {}, async () => {
        await running("sleep 2");
        await chat.session.steer({ text: "and be brief" }, "11111111-2222-4333-8444-555555555555");
      }), "done");
      const steered = by(chat, "user").at(-1);
      assert.deepEqual([steered.text, steered.steered, steered.turnId], ["and be brief", true, by(chat, "user").at(-2).turnId]);
      await assert.rejects(chat.session.steer({ text: "too late" }, "11111111-2222-4333-8444-666666666666"), /finished/);
    },
  },
  {
    name: "background",
    reply(prompt, { results, opening }) {
      if (opening.includes("SUBWORK")) return results ? blocks(text("Sub report.")) : blocks(text("Looking."), tool("Bash", { command: "echo sub", description: "Look" }));
      if (prompt.includes("server")) return results ? blocks(text("Serving.")) : blocks(tool("Bash", { command: "sleep 30", description: "Serve", run_in_background: true }));
      if (prompt.includes("command")) return results ? blocks(text("Started.")) : blocks(tool("Bash", { command: "sleep 1; echo woke", description: "Wait", run_in_background: true }));
      if (prompt.includes("agent")) return results ? blocks(text("Sent.")) : blocks(tool("Task", { description: "Look around", prompt: "SUBWORK", subagent_type: "general-purpose" }));
      return blocks(text("It is done."));
    },
    async run(chat) {
      const woken = async (say, title) => {
        const before = chat.turns.length;
        await chat.session.send({ text: say }, "aaaaaaaa-0000-4000-8000-00000000000" + before);
        await chat.until(`${title} to end`, (view) => view.items.some((item) => item.type === "tool" && item.title === title && item.status === "done"));
        await chat.until("the answer Claude gives by itself", (view) => !view.turnId && chat.turns.length === before + 2);
      };
      await woken("a command", "sleep 1; echo woke");
      const command = one(chat, "tool");
      assert.deepEqual([command.background, command.exitCode], [true, 0]);
      assert.equal(by(chat, "user").length, 1, "nobody wrote the message that woke it");
      assert.equal(new Set(by(chat, "assistant").map(({ turnId }) => turnId)).size, 2);
      await woken("an agent", "Look around");
      const agent = one(chat, "tool", (item) => item.kind === "subagent");
      assert.deepEqual([agent.detail, agent.output, agent.background], ["general-purpose", "Sub report.", true]);
      assert.deepEqual(chat.view.items.filter((item) => item.parentId === agent.id).map((item) => item.type === "tool" ? [item.title, item.status] : item.text), ["Looking.", ["echo sub", "done"], "Sub report."]);
      assert.deepEqual(agent.agent.runtime, "claude");
      assert.ok(agent.agent.model, "Claude says which model the subagent runs");
      assert.deepEqual(chat.session.background(), []);
      await assert.rejects(chat.session.stopBackground([command.id]), /no longer running/);
      await chat.say("a server");
      assert.deepEqual(chat.session.background().map(({ title }) => title), ["Serve"]);
      const server = by(chat, "tool").at(-1);
      assert.deepEqual([server.status, server.background], ["running", true]);
      await chat.session.stopBackground([server.id]);
      await chat.until("the server to stop", (view) => !view.turnId && view.items.find(({ id }) => id === server.id).status === "stopped");
      assert.deepEqual(chat.session.background(), []);
      assert.ok(chat.events.length > 0);
    },
  },
  {
    name: "resumed",
    reply(prompt, { results, opening, request }) {
      if (opening.includes("SUBWORK")) {
        const again = prompt.includes("AGAIN");
        return results ? blocks(text(again ? "Second report." : "First report."))
          : blocks(tool("Bash", { command: again ? "sleep 1; echo again" : "echo first", description: "Look" }));
      }
      if (prompt === "an agent") return results ? blocks(text("Sent.")) : blocks(tool("Agent", { description: "Look around", prompt: "SUBWORK", subagent_type: "general-purpose" }));
      if (prompt === "more") {
        const [, to] = /agentId: (\w+)/.exec(JSON.stringify(request.messages));
        return results ? blocks(text("Asked again.")) : blocks(tool("SendMessage", { to, summary: "Look again", message: "AGAIN" }));
      }
      return blocks(text("It is done."));
    },
    async run(chat) {
      const agent = () => one(chat, "tool", (item) => item.kind === "subagent");
      const steps = () => chat.view.items.filter((item) => item.parentId === agent().id).map((item) => item.type === "tool" ? [item.title, item.status, item.output] : item.text);
      const settled = (report) => chat.until(`"${report}" and the answer to it`, (view) => !view.turnId && agent().output === report && chat.turns.length % 2 === 0);
      await chat.say("an agent");
      await settled("First report.");
      await chat.say("more");
      // The turn is over and the same agent works again.
      assert.deepEqual([agent().status, agent().background, agent().output, agent().endedAt], ["running", true, undefined, undefined]);
      assert.ok(agent().resumedAt >= agent().at);
      assert.deepEqual(chat.session.background().map(({ title }) => title), ["Look around"]);
      await settled("Second report.");
      assert.equal(agent().status, "done");
      assert.deepEqual(steps(), [["echo first", "done", "first"], "First report.", ["sleep 1; echo again", "done", "again"], "Second report."]);
      assert.deepEqual(by(chat, "tool", (item) => !item.parentId).map(({ title }) => title), ["Look around", "SendMessage"]);
    },
  },
  {
    name: "mcp",
    mcp: true,
    deny: ["mcp__demo__echo"],
    reply(prompt, { results }) {
      if (results) return blocks(text("Done."));
      if (prompt.includes("board")) return blocks(tool("mcp__demo__show_board", { title: "T" }));
      return blocks(tool("mcp__demo__ask_user", {}));
    },
    async run(chat) {
      assert.equal(chat.session.capabilities.mcpApps, false, "not known before Claude lists what it supports");
      await chat.say("show the board", {}, () => allow(chat));
      assert.equal(chat.view.capabilities.mcpApps, true);
      const board = one(chat, "tool");
      assert.deepEqual([board.kind, board.title, board.detail, board.status], ["mcp", "show_board", "demo", "done"]);
      assert.deepEqual(board.mcp, {
        server: "demo", tool: "show_board", arguments: { title: "T" }, resourceUri: APP,
        result: { content: [{ type: "text", text: "{\"title\":\"T\"}" }], structuredContent: { title: "T" }, _meta: { view: "board" } },
      });
      await chat.say("ask me", {}, async () => {
        await allow(chat);
        const request = await chat.request("elicitation");
        assert.deepEqual([request.server, request.message, request.schema.required], ["demo", "Which colour?", ["colour"]]);
        await chat.answer(request, { type: "elicitation", action: "accept", content: { colour: "red" } });
      });
      assert.match(by(chat, "tool").at(-1).output, /"colour":"red"/);

      const { mcp } = chat.session;
      const tools = await mcp.listTools("demo");
      assert.deepEqual(tools.find(({ name }) => name === "show_board")._meta, { ui: { resourceUri: APP } });
      const [answer] = await Promise.all([mcp.callTool("demo", "show_board", { title: "again" }), allow(chat)]);
      assert.deepEqual(answer, { content: [{ type: "text", text: "Board shown" }], structuredContent: { title: "again" }, _meta: { view: "board" } });
      assert.equal((await mcp.readResource("demo", APP)).contents[0].uri, APP);
      await assert.rejects(mcp.callTool("other", "x", {}), /not connected/);
      // Refused by the rule in the user's own settings, without a question.
      const refused = await mcp.callTool("demo", "echo", { text: "x" }).then((result) => result.isError === true, () => true);
      assert.ok(refused);
      assert.equal(chat.view.requests.length, 0);
    },
  },
  {
    name: "commands-and-errors",
    reply(prompt) {
      if (/summary/i.test(prompt)) return blocks(text("<summary>Short summary</summary>"));
      if (prompt.includes("limit")) return { status: 429, error: { type: "rate_limit_error", message: "This request would exceed your account's rate limit." }, headers: { "retry-after": "100000" } };
      if (prompt.includes("bad")) return { status: 400, error: { type: "invalid_request_error", message: "Bad thing" } };
      return blocks(text("Hello."));
    },
    async run(chat) {
      await chat.say("hello");
      const session = chat.view.nativeSessionId;
      assert.equal(await chat.say("limit"), "error");
      assert.equal(await chat.say("bad"), "error");
      const [limited, bad] = by(chat, "notice");
      assert.deepEqual([limited.level, limited.canRetry, bad.level, bad.canRetry], ["error", true, "error", undefined]);
      assert.match(limited.text, /rate limit/);
      assert.match(bad.text, /Bad thing/);
      await chat.say("/usage");
      assert.match(by(chat, "assistant").at(-1).text, /\S/);
      await chat.session.compact();
      assert.equal(one(chat, "compact").status, "done");
      assert.ok(!by(chat, "user").some((item) => item.text.includes("compact")));
      await chat.say("/clear");
      assert.deepEqual(chat.view.items, []);
      assert.notEqual(chat.view.nativeSessionId, session);
      await chat.say("hello again");
      assert.deepEqual(by(chat, "user").map((item) => item.text), ["hello again"]);
    },
  },
  {
    name: "settings",
    settings: { model: "sonnet", effort: "low", permissionMode: "acceptEdits" },
    reply: () => blocks(text("Hello.")),
    async run(chat) {
      const { model, effort, permissionMode } = chat.view.settings;
      assert.deepEqual({ model, effort, permissionMode }, { model: "sonnet", effort: "low", permissionMode: "acceptEdits" });
      await chat.session.configure({ model: "opus", effort: "high" });
      assert.deepEqual([chat.view.settings.model, chat.view.settings.effort], ["opus", "high"]);
      const note = { key: "board 1", text: "The user picked row 2." };
      await chat.say("hello", { appContext: [note], files: ["/tmp/a file.txt"] });
      await chat.say("same note", { appContext: [note] });
      assert.deepEqual(by(chat, "user").map(({ text: words, files }) => [words, files]), [["hello", ["/tmp/a file.txt"]], ["same note", undefined]]);
      assert.equal(chat.view.settings.model, "opus");
    },
  },
  {
    name: "crash",
    crash: true,
    reply: () => ({ ...blocks(text("one two three four five six")), delayMs: 700 }),
    async run(chat) {
      await chat.session.send({ text: "go" }, "99999999-0000-4000-8000-000000000001");
      await streaming(chat);
      chat.kill();
      await chat.until("the crash", () => chat.exits.length);
      assert.equal(chat.exits[0].expected, false);
      assert.match(chat.exits[0].message, /stopped unexpectedly/);
      assert.ok(!chat.view.items.some((item) => item.streaming));
      await assert.rejects(chat.session.send({ text: "more" }, "x"), /not running/);
    },
  },
];

// A new chat otherwise starts in Auto, whose safety check the made-up model cannot answer.
module.exports = scenarios.map((scenario) => ({ ...scenario, settings: { permissionMode: "default", ...scenario.settings } }));

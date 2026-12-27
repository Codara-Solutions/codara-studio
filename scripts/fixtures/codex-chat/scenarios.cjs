// Each scenario runs unchanged against the real codex and against its recording.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { message, call, patch } = require("./model.cjs");

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
const image = { name: "dot.png", mime: "image/png", bytes: new Uint8Array(PNG) };
const find = (items, type) => items.find(item => item.type === type);
const tool = (items, kind) => items.find(item => item.type === "tool" && item.kind === kind);
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
// Newer models reach their tools through a script.
const script = input => ({ items: [{ type: "custom_tool_call", name: "exec", namespace: "functions", input }] });
const shell = (cmd, more = "") => script(`const r = await tools.exec_command({ cmd: ${JSON.stringify(cmd)}${more} }); text(r.output)`);

const tools = {
  model: "gpt-5.5",
  config: `[mcp_servers.demo]\ncommand = "node"\nargs = [${JSON.stringify(path.join(__dirname, "mcp-demo.cjs"))}]\ndisabled_tools = ["hidden"]\n`,
  async run(lab) {
    const { model } = lab;
    const chat = await lab.open();
    const { session } = chat;
    assert.equal(chat.snapshot.nativeSessionId, undefined, "an empty thread cannot be resumed yet");
    assert.equal(chat.snapshot.settings.model, "gpt-5.5");
    assert.equal(chat.snapshot.settings.permissionMode, "auto");
    assert.equal(session.capabilities.rewind, true);
    const known = chat.snapshot.models.find(entry => entry.id === "gpt-5.5");
    assert.ok(known.efforts.length > 2 && known.fastMode && known.images);
    await chat.until(snapshot => snapshot.commands?.some(command => command.kind === "skill" && command.path));

    // Text, a picture, a file and thinking.
    model.queue.push({ items: [{ type: "reasoning", text: "Looking at it" }, { type: "message", text: "A small red dot." }] });
    let { items } = await chat.turn({ text: "What is this?", images: [image], files: ["/tmp/a b.txt"], appContext: [{ key: "map", text: "zoomed in" }] });
    assert.equal(chat.snapshot.nativeSessionId?.length, 36);
    const user = find(items, "user");
    assert.deepEqual([user.id, user.clientId, user.text, user.files, user.delivery], ["client-1-1", "client-1-1", "What is this?", ["/tmp/a b.txt"], "accepted"]);
    assert.ok(user.images[0].url.startsWith("data:image/png;base64,"));
    assert.deepEqual([find(items, "assistant").text, find(items, "assistant").streaming], ["A small red dot.", false]);
    assert.equal(find(items, "reasoning").text, "Looking at it");
    assert.ok(chat.events.filter(event => event.type === "delta").length > 2);
    assert.ok(chat.snapshot.usage.contextTokens > 0 && chat.snapshot.usage.contextWindow > 0);
    if (lab.live) {
      const sent = JSON.stringify(model.requests.at(-1).input);
      assert.ok(sent.includes(PNG.toString("base64")) && sent.includes("zoomed in"));
    }

    // A command with output, then one that has to ask.
    model.queue.push({ items: [call("exec_command", { cmd: "echo one; sleep 0.3; echo two" })] });
    ({ items } = await chat.turn("Run it"));
    let command = tool(items, "command");
    assert.deepEqual([command.title, command.status, command.exitCode, command.output], ["echo one; sleep 0.3; echo two", "done", 0, "one\ntwo\n"]);

    const ask = { cmd: `touch ${lab.home}/outside`, sandbox_permissions: "require_escalated", justification: "May I?", prefix_rule: ["touch"] };
    model.queue.push({ items: [call("exec_command", ask)] });
    await chat.start("Touch it");
    let request = await chat.request("approval");
    assert.deepEqual([request.kind, request.detail, request.reason], ["command", ask.cmd, "May I?"]);
    assert.deepEqual(request.options.map(option => option.role), ["allow", "allow-always", "stop"]);
    await assert.rejects(session.respond(request.id, { type: "approval", optionId: "decline" }), /did not offer/);
    await session.respond(request.id, { type: "approval", optionId: request.options[0].id });
    await chat.ended(3);
    assert.equal(chat.snapshot.requests.length, 0);
    if (lab.live) assert.ok(fs.existsSync(`${lab.home}/outside`));

    model.queue.push({ items: [call("exec_command", ask)] });
    await chat.start("Touch it again");
    request = await chat.request("approval");
    await session.respond(request.id, { type: "approval", optionId: request.options.at(-1).id });
    assert.equal((await chat.ended(4)).status, "stopped");

    // A checklist and file edits.
    model.queue.push({ items: [call("update_plan", { plan: [{ step: "one", status: "in_progress" }, { step: "two", status: "pending" }] })] });
    ({ items } = await chat.turn("Plan"));
    assert.deepEqual(find(items, "todo").steps, [{ text: "one", status: "running" }, { text: "two", status: "pending" }]);
    model.queue.push(
      { items: [patch("*** Add File: a.txt\n+hello\n+world")] },
      { items: [patch("*** Update File: a.txt\n*** Move to: b.txt\n@@\n hello\n-world\n+there")] },
    );
    ({ items } = await chat.turn("Edit"));
    const [added, moved] = items.filter(item => item.kind === "edit").map(item => item.changes[0]);
    assert.deepEqual([added.kind, added.added, added.removed], ["add", 2, 0]);
    assert.ok(added.diff.includes("+++ b/a.txt\n@@ -0,0 +1,2 @@\n+hello\n+world\n"));
    assert.deepEqual([moved.kind, path.basename(moved.movedTo), moved.added, moved.removed], ["move", "b.txt", 1, 1]);
    assert.ok(!moved.diff.includes("Moved to"));

    await session.configure({ permissionMode: "read-only" });
    assert.equal(chat.snapshot.settings.permissionMode, "read-only");
    model.queue.push({ items: [patch("*** Update File: b.txt\n@@\n hello\n-there\n+again")] });
    await chat.start("Edit again");
    request = await chat.request("approval");
    assert.deepEqual([request.kind, request.changes[0].added], ["edit", 1]);
    await session.respond(request.id, { type: "approval", optionId: "decline" });
    await chat.ended(7);
    assert.equal(chat.snapshot.items.filter(item => item.kind === "edit").at(-1).status, "declined");
    await session.configure({ permissionMode: "auto" });

    // MCP: a tool with a view, one that asks, one that needs approval, and the web.
    model.queue.push({ items: [call("show", { q: 1 }, "mcp__demo")] }, { items: [call("ask", { q: 1 }, "mcp__demo")] });
    await chat.start("Use the server");
    request = await chat.request("elicitation");
    assert.deepEqual([request.server, request.message, request.schema.required], ["demo", "Your name?", ["name"]]);
    await session.respond(request.id, { type: "elicitation", action: "accept", content: { name: "Ada" } });
    await chat.ended(8);
    const [shown, asked] = chat.snapshot.items.filter(item => item.kind === "mcp");
    assert.deepEqual([shown.mcp.server, shown.mcp.tool, shown.mcp.resourceUri, shown.mcp.result.structuredContent], ["demo", "show", "ui://demo/view.html", { value: 42 }]);
    assert.ok(asked.output.includes("Ada"));

    model.queue.push({ items: [call("wipe", {}, "mcp__demo")] });
    await chat.start("Wipe");
    request = await chat.request("approval");
    assert.equal(request.kind, "tool");
    assert.ok(request.options.some(option => option.role === "deny"));
    await session.respond(request.id, { type: "approval", optionId: "decline" });
    await chat.ended(9);

    model.queue.push({ items: [{ type: "web_search_call", id: "ws_1", status: "completed", action: { type: "search", query: "weather", queries: ["weather"] } }, { type: "message", text: "Sunny" }] });
    ({ items } = await chat.turn("Weather?"));
    assert.deepEqual([tool(items, "web").title, tool(items, "web").status], ["weather", "done"]);

    // The same server, as an open MCP App uses it.
    const listed = await session.mcp.listTools("demo");
    assert.equal(listed.find(entry => entry.name === "show")._meta.ui.resourceUri, "ui://demo/view.html");
    assert.equal((await session.mcp.readResource("demo", "ui://demo/view.html")).contents[0].text, "<p>demo view</p>");
    assert.deepEqual((await session.mcp.callTool("demo", "show", { q: 2 })).structuredContent, { value: 42 });
    await assert.rejects(session.mcp.callTool("demo", "hidden", {}));
    const closed = await session.close();
    assert.equal(closed.nativeSessionId, chat.snapshot.nativeSessionId);
    assert.deepEqual(chat.exits, [{ expected: true }]);
  },
};

const FULL = { "x-codex-primary-used-percent": "100", "x-codex-primary-window-minutes": "300", "x-codex-primary-reset-at": "4102444800", "x-codex-secondary-used-percent": "40", "x-codex-secondary-window-minutes": "10080", "x-codex-secondary-reset-at": "4102900000" };

const turns = {
  model: "gpt-6.1-sol",
  async run(lab) {
    const { model } = lab;
    const chat = await lab.open();
    const { session } = chat;

    // A message added to the running turn.
    let release;
    const steer = new Promise(resolve => { release = resolve; });
    model.queue.push(async () => { await steer; return message("first part"); }, message("after steer"));
    await chat.start("Begin");
    await assert.rejects(session.send({ text: "too early" }, "x"), /still working/);
    await session.steer({ text: "Also this" }, "steer-1");
    release();
    await chat.ended(1);
    const steered = chat.snapshot.items.find(item => item.clientId === "steer-1");
    assert.deepEqual([steered.steered, steered.delivery, steered.text], [true, "accepted", "Also this"]);
    await assert.rejects(session.steer({ text: "late" }, "y"), /new message/);

    // Stop ends the turn and the command it was running.
    // Codex only streams what a command prints after its first moment.
    model.queue.push(shell("sleep 0.5; echo begin; sleep 30"));
    await chat.start("Stop me");
    await chat.until(({ items }) => items.some(item => item.type === "tool" && item.output?.includes("begin")), "the command to start");
    await session.stop();
    assert.equal((await chat.ended(2)).status, "stopped");
    assert.equal(tool(chat.snapshot.items, "command").status, "stopped");

    // A server that outlives its turn is named before a close.
    model.queue.push(shell("echo server; sleep 25", ", yield_time_ms: 300"));
    await chat.turn("Serve");
    assert.deepEqual(session.background().map(entry => entry.title), ["echo server; sleep 25"]);
    await assert.rejects(session.stopBackground(["other"]), /no longer running/);
    await session.stopBackground([session.background()[0].id]);
    assert.deepEqual([session.background(), chat.snapshot.items.findLast(item => item.type === "tool").status], [[], "stopped"]);

    // Fast mode and effort reach the model and stay.
    await session.configure({ fastMode: true, effort: "high" });
    assert.deepEqual([chat.snapshot.settings.fastMode, chat.snapshot.settings.effort], [true, "high"]);
    await chat.turn("Fast");
    if (lab.live) assert.deepEqual([model.requests.at(-1).service_tier, model.requests.at(-1).reasoning.effort], ["priority", "high"]);
    await session.configure({ fastMode: false });
    await chat.turn("Slow");
    if (lab.live) assert.notEqual(model.requests.at(-1).service_tier, "priority");
    assert.equal(chat.snapshot.settings.fastMode, false);

    // Retries show while they last, then the failure.
    const broken = { status: 500, json: { error: { message: "boom" } } };
    model.queue.push(broken, broken, broken, broken);
    let { status, items } = await chat.turn("Fail");
    model.queue.length = 0;
    assert.equal(status, "error");
    assert.ok(chat.events.some(event => event.type === "item" && event.item.id.startsWith("retry:")));
    assert.deepEqual(items.filter(item => item.type === "notice").map(item => [item.level, item.canRetry]), [["error", true]]);

    model.queue.push({ status: 429, json: { error: { type: "usage_limit_reached", message: "The usage limit has been reached", plan_type: "pro", resets_at: 4102444800 } }, headers: FULL });
    ({ status, items } = await chat.turn("Limit"));
    assert.equal(status, "error");
    assert.deepEqual(find(items, "notice").limit, { label: "5-hour limit", resetsAt: 4102444800000 });
    assert.deepEqual(chat.snapshot.usage.limits.map(limit => [limit.label, limit.usedPercent]), [["5-hour limit", 100], ["Weekly limit", 40]]);

    const count = chat.turns();
    model.queue.push(message("summary"));
    await session.compact();
    await chat.ended(count + 1);
    const compacted = find(chat.snapshot.items, "compact");
    assert.equal(compacted.status, "done");
    assert.ok(compacted.tokensBefore > 0 && compacted.tokensAfter > 0 && compacted.tokensAfter === chat.snapshot.usage.contextTokens);

    // Copy up to a message, then go back to it.
    const fast = chat.snapshot.items.find(item => item.type === "user" && item.text === "Fast");
    const copy = await session.fork(fast.id);
    assert.notEqual(copy.nativeSessionId, chat.snapshot.nativeSessionId);
    assert.deepEqual(await session.rewind(fast.id), { text: "Fast" });
    assert.equal(chat.snapshot.items.filter(item => item.type === "user").at(-1).text, "Serve");
    await assert.rejects(session.rewind("steer-1"), /already running/);
    assert.equal((await chat.turn("After")).status, "done");
    await session.close();
    assert.equal(chat.exits.length, 1);

    // The copy opens in another process, up to and including that message.
    const forked = await lab.open({ nativeSessionId: copy.nativeSessionId });
    assert.equal(forked.snapshot.items.filter(item => item.type === "user").at(-1).text, "Fast");
    await forked.session.close();

    // A process that dies mid-turn.
    const again = await lab.open({ nativeSessionId: chat.snapshot.nativeSessionId, settings: { effort: "low" } });
    assert.deepEqual(again.snapshot.items.filter(item => item.type === "user").map(item => item.text), ["Begin", "Also this", "Stop me", "Serve", "After"]);
    assert.equal(again.snapshot.settings.effort, "low");
    model.queue.push(shell("sleep 1; echo dying; sleep 30"));
    await again.start("Die");
    await again.until(({ items }) => items.some(item => item.type === "tool" && item.output?.includes("dying")), "the command to start");
    again.kill();
    await again.until((_, { exits }) => exits.length > 0, "the exit");
    assert.equal(again.exits[0].expected, false);
    assert.equal(again.snapshot.turnId, null);
    assert.equal(again.events.filter(event => event.type === "turn-ended").at(-1).status, "error");
    assert.ok(again.snapshot.items.every(item => item.status !== "running" && !item.streaming));
    await assert.rejects(again.session.send({ text: "hello" }, "z"));
    await again.session.close();

    const after = await lab.open({ nativeSessionId: chat.snapshot.nativeSessionId });
    assert.equal(after.snapshot.items.filter(item => item.type === "user").at(-1).text, "Die");
    assert.equal((await after.turn("Alive")).status, "done");
    await after.session.close();
  },
};

const plans = {
  model: "gpt-6.1-sol",
  async run(lab) {
    const { model } = lab;
    const chat = await lab.open({ settings: { permissionMode: "plan" } });
    const { session } = chat;
    assert.equal(chat.snapshot.settings.permissionMode, "plan");
    model.queue.push({ items: [call("request_user_input", { questions: [{ id: "q1", header: "Color", question: "Which?", options: [{ label: "Red", description: "warm" }, { label: "Blue", description: "cold" }] }] }, "functions")] }, message("<proposed_plan>\n# Paint\n- red\n</proposed_plan>"));
    await chat.start("Plan a wall");
    const { id, questions } = await chat.request("question");
    assert.deepEqual([questions[0].text, questions[0].options.map(option => option.id), questions[0].allowOther], ["Which?", ["Red", "Blue"], true]);
    await session.respond(id, { type: "question", answers: { q1: ["Red"] } });
    await chat.ended(1);
    if (lab.live) assert.ok(JSON.stringify(model.requests.at(-1).input).includes("Red"));
    const plan = await chat.request("plan");
    assert.ok(plan.text.includes("# Paint"));
    await session.respond(plan.id, { type: "plan", optionId: "implement" });
    await chat.ended(2);
    assert.equal(chat.snapshot.settings.permissionMode, "auto");
    assert.equal(find(chat.snapshot.items, "plan").state, "accepted");

    // A subagent's work sits under its own row.
    model.route = body => {
      const input = JSON.stringify(body.input);
      if (!input.includes("/root/helper") || input.includes("call_spawn")) return null;
      return input.includes("childcmd") ? message("child result") : shell("echo childcmd");
    };
    model.queue.push(
      { items: [{ ...call("spawn_agent", { task_name: "helper", message: "do the thing", fork_turns: "none" }, "collaboration"), call_id: "call_spawn" }] },
      { items: [call("wait_agent", { timeout_ms: 10_000 }, "collaboration")] },
    );
    await chat.turn("Delegate");
    model.route = null;
    const agent = await chat.until(({ items }) => items.find(item => item.kind === "subagent" && item.status === "done"));
    assert.deepEqual([agent.title, agent.output], ["helper", "child result"]);
    assert.equal(chat.snapshot.items.find(item => item.parentId === agent.id && item.kind === "command").output, "childcmd\n");
    assert.equal(agent.agent.runtime, "codex");

    // One that outlives the turn can be stopped by itself.
    model.route = body => {
      const input = JSON.stringify(body.input);
      if (!input.includes("/root/slow") || input.includes("call_slow")) return null;
      return shell("sleep 26");
    };
    model.queue.push({ items: [{ ...call("spawn_agent", { task_name: "slow", message: "take your time", fork_turns: "none" }, "collaboration"), call_id: "call_slow" }] });
    await chat.turn("Delegate slowly");
    const slow = await chat.until(({ items }) => items.find(item => item.kind === "subagent" && item.title === "slow" && items.some(step => step.parentId === item.id && step.kind === "command")));
    assert.equal(slow.status, "running");
    await session.stopBackground([slow.id]);
    await chat.until(({ items }) => items.every(item => item.type !== "tool" || item.status !== "running"), "the subagent to stop");
    assert.equal(chat.snapshot.items.find(item => item.id === slow.id).status, "stopped");
    model.route = null;
    for (let turn = 0; turn < 32; turn++) await chat.turn(`Filler ${turn}`);
    await session.close();

    // The whole conversation comes back, page by page.
    const back = await lab.open({ nativeSessionId: chat.snapshot.nativeSessionId });
    assert.equal(back.snapshot.earlier, true);
    const page = await back.session.earlier(back.snapshot.items[0].id);
    assert.equal(page.earlier, false);
    const items = [...page.items, ...back.snapshot.items];
    assert.equal(new Set(items.map(item => item.id)).size, items.length);
    assert.deepEqual(items.filter(item => item.type === "user").map(item => item.text), ["Plan a wall", "Implement the plan.", "Delegate", "Delegate slowly", ...Array.from({ length: 32 }, (_, turn) => `Filler ${turn}`)]);
    assert.equal(find(items, "plan").state, "accepted");
    const restored = items.find(item => item.kind === "subagent");
    assert.equal(items.find(item => item.parentId === restored.id && item.kind === "command").output, "childcmd\n");
    await back.session.close();
  },
};

module.exports = { scenarios: { tools, turns, plans }, PNG, image, shell, pause };

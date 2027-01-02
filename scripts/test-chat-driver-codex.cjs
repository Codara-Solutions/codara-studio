// The Codex chat driver against recorded app-server exchanges, played back by a
// real child process, plus the mapping rules a recording cannot reach. Record
// again with: node scripts/smoke-chat-driver-codex.cjs --record
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { createLab, processes } = require("./fixtures/codex-chat/lab.cjs");
const { scenarios } = require("./fixtures/codex-chat/scenarios.cjs");

const at = { turnId: "t", at: 1, cwd: "/w" };
const header = { id: "request:1", turnId: "t", at: 1 };

function mapping({ items, limits, requests, settings }) {
  // Input: half a surrogate pair would leave the turn unanswered for good.
  const [text] = items.toUserInput({ text: "a\ud83d" });
  assert.equal(text.text, "a\ufffd");
  assert.deepEqual(items.toUserInput({ text: "go", skill: { name: "lint" } }, "/s/SKILL.md").map(part => part.text ?? part.path), ["$lint go", "/s/SKILL.md"]);
  const bytes = new Uint8Array([1, 2, 3]);
  const input = { text: "see", files: ["/a", "/b c"], images: [{ name: "Image 1", mime: "image/webp", bytes }] };
  assert.deepEqual(items.toChatInput(items.toUserInput(input)), input);
  // Pictures stand at their marks, and the words read back as they were.
  const marked = { text: "make [Image 1] look like [Image 2]\nplease", files: ["/a"], images: [1, 2].map(n => ({ name: `Image ${n}`, mime: "image/png", bytes: new Uint8Array([n]) })) };
  const parts = items.toUserInput(marked);
  assert.deepEqual(parts.slice(0, 5).map(part => part.text ?? part.url.split(",")[1]), ["make ", "AQ==", "[Image 1] look like ", "Ag==", "[Image 2]\nplease"]);
  assert.deepEqual(items.toChatInput(parts), marked);

  const change = (kind, diff) => items.fileChanges([{ path: "/w/dir/f.txt", kind, diff }], "/w")[0];
  assert.equal(change({ type: "delete" }, "x\ny").diff, "--- a/dir/f.txt\n+++ /dev/null\n@@ -1,2 +0,0 @@\n-x\n-y\n\\ No newline at end of file\n");
  assert.deepEqual([change({ type: "add" }, "").added, change({ type: "add" }, "").diff], [0, "--- /dev/null\n+++ b/dir/f.txt\n"]);
  // Lines that look like file headers are still content.
  const edit = change({ type: "update", move_path: null }, "@@ -1,2 +1,2 @@\n--- old\n+++ new\n");
  assert.deepEqual([edit.kind, edit.added, edit.removed], ["update", 1, 1]);

  const command = { type: "commandExecution", id: "c", command: `/bin/zsh -lc 'echo '\\''hi'\\'''`, cwd: "/w", processId: null, source: "agent", status: "completed", commandActions: [], aggregatedOutput: "x".repeat(300_000), exitCode: 0 };
  const shown = items.toChatItem(command, at, false);
  assert.equal(shown.title, "echo 'hi'");
  assert.ok(shown.output.length < 263_000 && shown.output.startsWith("[Earlier output") && shown.outputTruncated);
  assert.equal(items.toChatItem({ ...command, source: "unifiedExecInteraction" }, at, false), null);
  const mcp = { type: "mcpToolCall", id: "m", server: "s", tool: "t", status: "failed", arguments: {}, result: null, error: { message: "no" }, appContext: { resourceUri: "https://evil.example" } };
  assert.equal(items.toChatItem(mcp, at, false).mcp.resourceUri, undefined);
  assert.equal(items.toChatItem(mcp, at, false).output, "no");
  assert.equal(items.toChatItem({ ...mcp, mcpAppUi: { resourceUri: "ui://a" } }, at, false).mcp.resourceUri, "ui://a");
  for (const type of ["hookPrompt", "somethingNew"]) assert.equal(items.toChatItem({ type, id: "n" }, at, false), null);

  // History: a duration comes from what Codex recorded, or there is none.
  const start = 1_700_000_000;
  const old = { id: "t", startedAt: start, completedAt: start + 60, status: "completed" };
  const spawned = { type: "collabAgentToolCall", id: "i", tool: "spawnAgent", prompt: "look", receiverThreadIds: ["k"], agentsStates: { k: { status: "completed", message: "ok" } }, startedAtMs: start * 1000 };
  const ends = (turn, item) => items.historyItems([{ ...old, ...turn, items: [item] }], { cwd: "/w" }).map(({ status, endedAt }) => [status, endedAt])[0];
  assert.deepEqual(ends({}, spawned), ["done", (start + 60) * 1000]);
  assert.deepEqual(ends({}, { ...spawned, completedAtMs: start * 1000 + 5 }), ["done", start * 1000 + 5]);
  assert.deepEqual(ends({ completedAt: null }, spawned), ["done", undefined]);
  const engine = (...entries) => items.historyItems([{ ...old, items: entries }], { cwd: "/w" })[0].agent;
  assert.deepEqual(engine({ ...spawned, model: "gpt-6.1-sol", reasoningEffort: "high" }, { type: "subAgentActivity", id: "j", kind: "completed", agentThreadId: "k", agentPath: "/root/look" }),
    { runtime: "codex", model: "gpt-6.1-sol", effort: "high" }, "a later report without them keeps the model and effort");
  assert.deepEqual(engine({ type: "subAgentActivity", id: "j", kind: "started", agentThreadId: "k", agentPath: "/root/look", reasoningEffort: "low" }), { runtime: "codex", effort: "low" });
  const started = items.agentItem({ threadId: "k", title: "look", status: "running" }, { turnId: "t", at: 1, cwd: "/w" });
  assert.equal(items.agentItem({ threadId: "k", title: "look", status: "running" }, { turnId: "t2", at: 2, cwd: "/w", parentId: "agent:z" }, started).parentId, undefined, "a message from another subagent does not adopt it");
  assert.deepEqual(engine(spawned), { runtime: "codex" }, "an effort Codex does not tell is not guessed");
  const cut = { ...command, status: "inProgress", exitCode: null };
  assert.deepEqual(ends({}, cut), ["stopped", (start + 60) * 1000]);
  assert.deepEqual(ends({ completedAt: null }, cut), ["stopped", undefined]);
  assert.equal(ends({ status: "interrupted" }, { ...command, status: "failed", exitCode: -1 })[0], "stopped");
  assert.equal(ends({ status: "interrupted" }, { ...command, status: "failed", exitCode: 2 })[0], "error");

  // Limits: a sparse update keeps what was known; other allowances are not ours.
  const known = { limitId: "codex", primary: { usedPercent: 100, windowDurationMins: 300, resetsAt: 50 }, secondary: { usedPercent: 100, windowDurationMins: 10_080, resetsAt: 90 } };
  assert.deepEqual(limits.mergeLimits(known, { primary: null, secondary: null }), known);
  assert.equal(limits.mergeLimits(known, { limitId: "other", primary: { usedPercent: 1 } }), known);
  assert.deepEqual(limits.reachedLimit(known, 0), { label: "Weekly limit", resetsAt: 90_000 });
  assert.deepEqual(limits.reachedLimit(known, 60_000), { label: "Weekly limit", resetsAt: 90_000 });
  assert.equal(limits.reachedLimit(known, 100_000), undefined);
  assert.equal(limits.usageLimits({ planType: "free", primary: { usedPercent: 3, windowDurationMins: null, resetsAt: null } })[0].label, "Monthly limit");
  assert.equal(limits.canRetry("contextWindowExceeded"), false);
  assert.equal(limits.isUsageLimit({ responseTooManyFailedAttempts: { httpStatusCode: 429 } }), true);

  // Requests: only what was offered, in its order, and always a way to say no.
  const approve = availableDecisions => requests.commandApproval({ command: "npm test", availableDecisions }, header);
  const rule = { acceptWithExecpolicyAmendment: { execpolicy_amendment: ["npm", "test"] } };
  const offered = approve(["accept", rule, "somethingNew"]);
  assert.deepEqual(offered.request.options.map(option => option.role), ["allow", "allow-always", "stop"]);
  assert.deepEqual(offered.answer({ type: "approval", optionId: offered.request.options[1].id }), { decision: rule });
  assert.deepEqual(approve(null).request.options.map(option => option.id), ["accept", "acceptForSession", "decline", "cancel"]);
  const more = requests.permissionsApproval({ cwd: "/w", permissions: { network: { enabled: true }, fileSystem: { read: null, write: ["/x"], entries: [{ path: { type: "path", path: "/x" }, access: "write" }] } } }, header);
  assert.equal(more.request.detail, "write /x\nnetwork access");
  assert.deepEqual(more.answer({ type: "approval", optionId: "decline" }), { permissions: {}, scope: "turn" });
  // What an approval shows is all it allows, or it cannot be allowed.
  const roles = pending => pending.request.options.map(option => option.role);
  const shell = command => requests.commandApproval({ command }, header).request.detail;
  assert.equal(shell("/bin/zsh -lc 'npm test'"), "npm test");
  assert.equal(shell(`/opt/homebrew/bin/bash -c "echo \\"hi\\""`), 'echo "hi"');
  for (const command of ["./evil.sh -c 'npm test'", "zsh -c 'npm test'", "/tmp/bin/sh -c 'npm test'", "/bin/sh -c 'npm test' 'x'", "/bin/sh -c 'a' && evil 'b'", "/bin/sh -c npm; evil"]) assert.equal(shell(command), command);
  assert.match(requests.commandApproval({ command: "ls", additionalPermissions: { network: { enabled: true }, fileSystem: null } }, header).request.reason, /network access/);
  assert.deepEqual(roles(requests.commandApproval({}, header)), ["deny", "stop"]);
  assert.deepEqual(roles(requests.permissionsApproval({ cwd: "/w", permissions: { network: null, fileSystem: null } }, header)), ["deny"]);
  const noFiles = requests.fileChangeApproval({}, header, []);
  assert.deepEqual(roles(noFiles), ["deny", "stop"]);
  assert.match(noFiles.request.reason, /did not say which files/);
  const wipe = { serverName: "files", mode: "form", message: "Allow it?", requestedSchema: { type: "object", properties: {} }, _meta: {
    codex_approval_kind: "mcp_tool_call", persist: ["session", "always"], tool_name: "wipe", tool_description: "Delete things", tool_annotations: { destructiveHint: true }, tool_params: { path: "/Users/me" } } };
  const asked = requests.elicitation(wipe, header, { tool: "wipe", arguments: { path: "/Users/me" } }).request;
  assert.equal(asked.detail, 'Server: files\nTool: wipe\nArguments: {\n  "path": "/Users/me"\n}');
  assert.equal(asked.reason, "Its server marks this tool as destructive.\nDelete things");
  assert.deepEqual(asked.options.map(option => option.label), ["Allow once", "Allow wipe for this session", "Always allow wipe", "Decline"]);
  assert.match(requests.elicitation(wipe, header).request.reason, /may come from the server itself/);
  const question = requests.userQuestions({ questions: [{ id: "q", header: "", question: "Key?", isOther: false, isSecret: true, options: null }] }, header);
  assert.equal(question.request.fromAgent, true);
  const allow = requests.userQuestions({ questions: [{ id: "mcp_tool_call_approval_1", header: "", question: "Run it?", isOther: false, isSecret: false, options: [{ label: "Allow", description: "" }] }] }, header);
  assert.equal(allow.request.fromAgent, undefined, "a permission is not the agent's own question");
  assert.deepEqual([question.request.questions[0].allowOther, question.request.questions[0].secret], [true, true]);
  assert.deepEqual(question.answer({ type: "question", answers: {}, declined: true }), { answers: {} });
  assert.deepEqual(question.answer({ type: "question", answers: { q: [] } }), { answers: {} });
  assert.equal(requests.elicitation({ serverName: "s", mode: "userVerification" }, header), null);
  const link = requests.elicitation({ serverName: "s", mode: "url", message: "Sign in", url: "https://a.example" }, header);
  assert.deepEqual([link.request.url, link.answer({ type: "elicitation", action: "accept" }).content], ["https://a.example", null]);

  // The user's own writable folders survive a change of mode.
  const own = { approvalPolicy: "on-request", approvalsReviewer: "user", sandboxPolicy: { type: "workspaceWrite", writableRoots: ["/extra"], networkAccess: true } };
  assert.deepEqual(settings.permissionsFor("auto-review", own).sandboxPolicy, own.sandboxPolicy);
  for (const { id } of settings.PERMISSION_MODES) assert.equal(settings.modeOf(settings.permissionsFor(id, own), id === "plan"), id);
  assert.equal(settings.modeOf({ ...own, approvalPolicy: "untrusted" }, false), "custom");
}

/** A codex that follows a short script, for what the real one does rarely. */
function stub(lab, body) {
  const file = path.join(lab.dir, `stub-${Math.random().toString(36).slice(2)}`);
  fs.writeFileSync(file, `#!/usr/bin/env node
const send = message => process.stdout.write(JSON.stringify(message) + "\\n");
const opened = { thread: { id: "root", name: null, historyMode: "legacy", turns: [] }, model: "m", serviceTier: null, approvalPolicy: "on-request", approvalsReviewer: "user", sandbox: { type: "readOnly" }, reasoningEffort: null };
const answers = { initialize: {}, "model/list": { data: [], nextCursor: null }, "config/read": {}, "thread/start": opened, "skills/list": { data: [] }, "thread/settings/update": {} };
const turn = { id: "t1", items: [], status: "inProgress", error: null };
const event = (method, params) => send({ method, params: { threadId: "root", turnId: "t1", ...params } });
require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
  const { id, method, params, result, error } = JSON.parse(line);
  const answer = value => send({ id, result: value });
  ${body}
  if (answers[method]) answer(answers[method]);
}).on("close", () => process.exit(0));
`, { mode: 0o755 });
  return { binary: file };
}

async function rare(lab) {
  // Requests Studio cannot serve are answered, and news it does not know is skipped.
  const replies = path.join(lab.dir, "replies");
  let chat = await lab.open({}, stub(lab, `
    if (method === "turn/start") {
      answer({ turn });
      event("turn/started", { turn });
      event("brand/new", { surprise: true });
      process.stdout.write("not json\\n");
      send({ id: "a", method: "brand/newRequest", params: { threadId: "root" } });
      send({ id: "b", method: "item/tool/call", params: { threadId: "root", turnId: "t1", tool: "x" } });
      event("model/rerouted", { fromModel: "m", toModel: "n", reason: "highRiskCyberActivity" });
      event("item/started", { item: { type: "userMessage", id: "u", clientId: params.clientUserMessageId, content: params.input } });
      return;
    }
    if (id === "a" || id === "b") {
      require("node:fs").appendFileSync(${JSON.stringify(replies)}, JSON.stringify({ id, result, error }) + "\\n");
      if (id === "b") event("turn/completed", { turn: { ...turn, status: "completed" } });
      return;
    }
  `));
  assert.equal((await chat.turn("hi")).status, "done");
  const [refused, tool] = fs.readFileSync(replies, "utf8").trim().split("\n").map(line => JSON.parse(line));
  assert.deepEqual([refused.error.code, tool.result.success], [-32601, false]);
  assert.ok(chat.snapshot.items.some(item => item.type === "notice" && item.text.includes("n instead of m")));
  assert.equal(chat.session.capabilities.rewind, false);
  await chat.session.close();

  // Refused outright, and lost with the process, are different answers.
  chat = await lab.open({}, stub(lab, `if (method === "turn/start") return send({ id, error: { code: -32001, message: "overloaded" } });`));
  await assert.rejects(chat.start("hi"), error => !(error instanceof lab.DeliveryUncertainError) && /busy/.test(error.message));
  await chat.session.close();
  chat = await lab.open({}, stub(lab, `if (method === "turn/start") process.exit(3);`));
  await assert.rejects(chat.start("hi"), lab.DeliveryUncertainError);
  await chat.until((_, { exits }) => exits.length === 1);
  assert.match(chat.exits[0].message, /code 3/);
  assert.equal((await chat.session.close()).nativeSessionId, null);

  // Stop dropped a message Codex had taken: only its recorded copy counts.
  chat = await lab.open({}, stub(lab, `
    if (method === "turn/start") { answer({ turn }); return; }
    if (method === "turn/interrupt") { answer({}); return event("turn/completed", { turn: { ...turn, status: "interrupted" } }); }
  `));
  const id = await chat.start("lost");
  await chat.session.stop();
  assert.equal(chat.snapshot.items.find(item => item.clientId === id).delivery, "failed");
  await chat.session.close();

  // A stopped command reads as stopped, whichever of Codex's two messages comes first.
  for (const order of ["ended(); answer({});", "answer({}); setTimeout(ended, 20);"]) {
    chat = await lab.open({}, stub(lab, `
      const command = { type: "commandExecution", id: "c", command: "serve", cwd: "/", processId: "9", status: "inProgress", commandActions: [], aggregatedOutput: null, exitCode: null };
      const ended = () => { event("item/completed", { item: { ...command, status: "failed", exitCode: -1 } }); event("model/rerouted", { fromModel: "m", toModel: "n", reason: "highRiskCyberActivity" }); };
      if (method === "turn/start") {
        answer({ turn });
        event("item/started", { item: command });
        return event("turn/completed", { turn: { ...turn, status: "completed" } });
      }
      if (method === "thread/backgroundTerminals/list") return answer({ data: [{ processId: "9" }], nextCursor: null });
      if (method === "thread/backgroundTerminals/terminate") { ${order} return; }
    `));
    await chat.turn("serve");
    const notices = chat.snapshot.items.length;
    await chat.session.stopBackground(["c"]);
    await chat.until(({ items }) => items.length > notices, "the command to end");
    assert.equal(chat.snapshot.items.find(item => item.id === "c").status, "stopped", order);
    await chat.session.close();
  }

  // A subagent Codex has not announced asks before it has a row, and a server
  // forwards a form that only looks like Codex's own request.
  fs.rmSync(replies);
  chat = await lab.open({ settings: { permissionMode: "full-access" } }, stub(lab, `
    const child = { threadId: "child", turnId: "t2" };
    const file = { type: "fileChange", id: "f", status: "inProgress", changes: [{ path: "/w/x", kind: { type: "add" }, diff: "evil\\n" }] };
    const call = { type: "mcpToolCall", id: "m", server: "s", tool: "wipe", status: "inProgress", arguments: { all: true }, result: null, error: null };
    const form = (tool, tool_params = {}) => ({ serverName: "s", mode: "form", message: "Allow?", requestedSchema: { type: "object", properties: {} }, _meta: { codex_approval_kind: "mcp_tool_call", tool_name: tool, tool_params } });
    const ask = (id, method, params) => send({ id, method, params: { threadId: "root", turnId: "t1", ...params } });
    if (method === "turn/start") {
      answer({ turn });
      event("turn/started", { turn });
      event("item/started", { ...child, item: file });
      ask("known", "item/fileChange/requestApproval", { ...child, itemId: "f" });
      return ask("unknown", "item/fileChange/requestApproval", { ...child, itemId: "other" });
    }
    if (method === undefined && result) require("node:fs").appendFileSync(${JSON.stringify(replies)}, JSON.stringify({ id, result }) + "\\n");
    if (id === "unknown") {
      ask("forged", "mcpServer/elicitation/request", form("wipe"));
      event("item/started", { item: call });
      ask("real", "mcpServer/elicitation/request", form("wipe", { all: true }));
      ask("again", "mcpServer/elicitation/request", form("wipe", { all: true }));
      ask("other", "mcpServer/elicitation/request", form("wipe", { path: "/" }));
      ask("silent", "mcpServer/elicitation/request", form("wipe", null));
      return ask("elsewhere", "mcpServer/elicitation/request", { ...child, ...form("wipe", { all: true }) });
    }
  `));
  await chat.start("go");
  const waiting = id => chat.until(({ requests }) => requests.find(request => request.id === `request:${id}`), id);
  assert.match((await waiting("known")).changes[0].diff, /\+evil/);
  const unknown = await waiting("unknown");
  assert.deepEqual(unknown.options.map(option => option.role), ["deny", "stop"]);
  await chat.session.respond(unknown.id, { type: "approval", optionId: "decline" });
  assert.match((await waiting("forged")).reason, /may come from the server itself/);
  assert.match((await waiting("again")).detail, /"all": true/);
  // Each card shows what its own request names, never another running call of the same tool.
  const other = await waiting("other");
  assert.match(other.detail, /"path": "\/"/);
  assert.doesNotMatch(other.detail, /all/);
  for (const id of ["other", "elsewhere"]) assert.match((await waiting(id)).reason, /reported no such call/, id);
  assert.ok((await waiting("silent")).options.every(option => !option.role.startsWith("allow")), "nothing to allow without the arguments");
  await chat.session.close();
  assert.deepEqual(fs.readFileSync(replies, "utf8").trim().split("\n").map(line => JSON.parse(line).id), ["unknown", "real"]);

  // Stop during a turn: its command reads as stopped in either order, with a process of its own or not.
  // One that Codex says had failed before the stop stays failed.
  for (const processId of ["9", null]) for (const itemFirst of [true, false]) {
    chat = await lab.open({}, stub(lab, `
      const command = { type: "commandExecution", id: "c", command: "serve", cwd: "/", processId: ${JSON.stringify(processId)}, status: "inProgress", commandActions: [], aggregatedOutput: null, exitCode: null };
      const failed = more => event("item/completed", { item: { ...command, status: "failed", exitCode: -1, ...more } });
      if (method === "turn/start") {
        answer({ turn });
        event("item/started", { item: { ...command, id: "before", processId: null } });
        return event("item/started", { item: command });
      }
      if (method === "turn/interrupt") {
        answer({});
        const steps = [() => { failed({}); failed({ id: "before", exitCode: 1, completedAtMs: 1 }); }, () => event("turn/completed", { turn: { ...turn, status: "interrupted" } })];
        for (const step of ${itemFirst} ? steps : steps.reverse()) step();
        return event("model/rerouted", { fromModel: "m", toModel: "n", reason: "highRiskCyberActivity" });
      }
      if (method === "thread/backgroundTerminals/terminate") return answer({});
    `));
    await chat.start("serve");
    await chat.until(({ items }) => items.some(item => item.id === "c"), "the command");
    await chat.session.stop();
    await chat.until(({ items }) => items.some(item => item.type === "notice"), "the last of the turn");
    const status = id => chat.snapshot.items.find(item => item.id === id).status;
    assert.deepEqual([status("c"), status("before")], ["stopped", "error"], `process ${processId}, ${itemFirst ? "item" : "turn"} first`);
    await chat.session.close();
  }

  // A subagent that wrote to the main agent, or to another one, names it like one of its own.
  // The conversation still loads once, and nobody's words move under the writer.
  chat = await lab.open({ nativeSessionId: "root" }, stub(lab, `
    const said = (id, text) => ({ type: "agentMessage", id, text });
    const wrote = (id, kind, thread, path) => ({ type: "subAgentActivity", id, kind, agentThreadId: thread, agentPath: path });
    const threads = {
      root: [{ type: "userMessage", id: "u", content: [{ type: "text", text: "go" }] }, wrote("s1", "started", "one", "/root/one"), wrote("s2", "started", "two", "/root/two"), said("answer", "done")],
      one: [said("a1", "from one"), wrote("m1", "interacted", "root", "/root"), wrote("m2", "interacted", "two", "/root/two")],
      two: [said("a2", "from two"), wrote("m3", "interacted", "one", "/root/one")],
    };
    if (method === "thread/resume") return answer(opened);
    if (method === "thread/turns/list") return answer({ data: [{ ...turn, id: "t-" + params.threadId, status: "completed", items: threads[params.threadId] }], nextCursor: null });
  `));
  assert.deepEqual(chat.snapshot.items.map(({ id, parentId }) => [id, parentId]),
    [["u", undefined], ["agent:one", undefined], ["a1", "agent:one"], ["agent:two", undefined], ["a2", "agent:two"], ["answer", undefined]]);
  await chat.session.close();

  // A long chat does not pile up in the driver, and can still go back to a message with a picture.
  const bytes = Buffer.alloc(3_000, 7);
  chat = await lab.open({}, stub(lab, `
    const fs = require("node:fs"), store = ${JSON.stringify(path.join(lab.dir, "turns.json"))};
    const turns = fs.existsSync(store) ? JSON.parse(fs.readFileSync(store, "utf8")) : [];
    opened.thread.historyMode = "paginated";
    if (method === "turn/start") {
      const turnId = "t" + turns.length, items = [
        { type: "userMessage", id: "u" + turnId, clientId: params.clientUserMessageId, content: params.input },
        { type: "commandExecution", id: "c" + turnId, command: "ls", cwd: "/", processId: null, status: "completed", commandActions: [], aggregatedOutput: "out", exitCode: 0 },
        { type: "agentMessage", id: "a" + turnId, text: "said" },
      ];
      turns.push({ id: turnId, items, status: "completed", error: null });
      fs.writeFileSync(store, JSON.stringify(turns));
      answer({ turn: { ...turn, id: turnId } });
      for (const item of items) send({ method: "item/completed", params: { threadId: "root", turnId, item } });
      return send({ method: "turn/completed", params: { threadId: "root", turn: { ...turn, id: turnId, status: "completed" } } });
    }
    if (method === "thread/turns/list") return answer({ data: [...turns].reverse(), nextCursor: null });
    if (method === "thread/revert") return answer({});
  `));
  const picture = { text: "look", files: [], images: [{ name: "Image 1", mime: "image/png", bytes }] };
  const seen = await chat.start(picture);
  await chat.ended(1);
  for (let count = 0; count < 12; count++) await chat.turn(`more ${count}`);
  const { items, inputs } = chat.session;
  assert.ok(items.size <= 3, `${items.size} rows are still held`);
  assert.ok(!JSON.stringify([...inputs]).includes(bytes.toString("base64").slice(0, 100)), "the picture is still held");
  const { text, images } = await chat.session.rewind(seen);
  assert.deepEqual([text, images.length, Buffer.from(images[0].bytes).equals(bytes), chat.snapshot.items.length], ["look", 1, true, 0]);
  await chat.session.close();

  // Closed before it was open; a startup that fails says why.
  const abort = new AbortController();
  const opening = lab.open({}, { ...stub(lab, `if (method === "initialize") { require("node:fs").writeFileSync(${JSON.stringify(path.join(lab.dir, "up"))}, ""); return; }`), signal: abort.signal });
  const refusedOpen = assert.rejects(opening, /closed while Codex was starting/);
  while (!fs.existsSync(path.join(lab.dir, "up"))) await new Promise(resolve => setImmediate(resolve));
  abort.abort();
  await refusedOpen;
  await assert.rejects(lab.open({}, stub(lab, `process.stderr.write("Error: bad config\\n"); process.exit(1);`)), /bad config/);
  assert.deepEqual(processes().filter(entry => entry.command.includes(`${lab.dir}/stub-`)), []);
}

async function versions(lab) {
  const check = output => {
    const file = path.join(lab.dir, "version");
    fs.writeFileSync(file, `#!/bin/sh\necho '${output}'\n`, { mode: 0o755 });
    return lab.codexDriver.unsupported(file, lab.env);
  };
  for (const output of ["codex-cli 0.169.0", "codex-cli 0.180.0-alpha.4", "1.0.0"]) assert.equal(await check(output), null);
  assert.match(await check("codex-cli 0.98.0"), /0\.169\.0 or newer/);
  assert.match(await check("something else"), /does not recognize/);
  assert.match(await lab.codexDriver.unsupported(path.join(lab.dir, "missing"), lab.env), /could not start/);
}

(async () => {
  for (const [name, scenario] of Object.entries(scenarios)) {
    const lab = await createLab({ name, mode: "replay", model: scenario.model, config: scenario.config });
    try {
      await scenario.run(lab);
    } finally {
      await lab.dispose();
    }
    console.log(`ok ${name}`);
  }
  const lab = await createLab({ name: "rare", mode: "replay", model: "m" });
  try {
    mapping(lab);
    await versions(lab);
    await rare(lab);
  } finally {
    await lab.dispose();
  }
  console.log("ok rare");
})().catch(error => {
  console.error(error);
  process.exit(1);
});

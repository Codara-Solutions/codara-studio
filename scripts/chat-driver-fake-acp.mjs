// A scripted Agent Client Protocol agent for test-chat-driver-acp.mjs. The
// words of a prompt say what it does; FAKE_STYLE says whose dialect it speaks.
import { spawn } from "node:child_process";
import { appendFileSync } from "node:fs";
import { subagentScripts } from "./chat-driver-fake-subagents.mjs";

const { FAKE_LOG, FAKE_STYLE: style, FAKE_MODE: mode } = process.env;
const args = process.argv.slice(2);
if (args.includes("--version")) { console.log(process.env.FAKE_VERSION ?? "fake 99.0.0"); process.exit(0); }
if (args.includes("--help")) { console.log(process.env.FAKE_VERSION ? "Usage" : "  stdio  Run over stdio\n  --no-leader"); process.exit(0); }
if (args[0] === "login") { console.log("Signed in as someone@example.com (Google)"); process.exit(0); }
if (args[0] === "usage") {
  const bucket = (window, remaining_fraction, reset_time) => ({ window, remaining_fraction, reset_time });
  console.log(JSON.stringify({ command: { data: { groups: [
    { name: "Gemini Models", buckets: [bucket("weekly", 0.4, "2099-01-04T00:00:00Z"), bucket("5h", 1, "2099-01-01T01:00:00Z")] },
    { name: "Claude and GPT models", buckets: [bucket("5h", 0, "2099-01-01T05:00:00Z")] },
  ] } } }));
  process.exit(0);
}

const SESSION = "s-1";
const write = (value) => process.stdout.write(`${JSON.stringify(value)}\n`);
const note = (value) => appendFileSync(FAKE_LOG, `${JSON.stringify(value)}\n`);
const update = (value, sessionId = SESSION, meta) => write({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: value, ...(meta ? { _meta: meta } : {}) } });
const say = (text, messageId) => update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text }, ...(messageId ? { messageId } : {}) });
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const waiting = new Map();
let asked = 0;
const ask = (method, params) => new Promise((resolve) => {
  // From zero, as Grok counts: an id that is falsy is still an id.
  const id = asked++;
  waiting.set(id, resolve);
  write({ jsonrpc: "2.0", id, method, params: { sessionId: SESSION, ...params } });
});

const option = (id, category, currentValue, values) => ({ id, category, type: "select", currentValue, options: values.map((value) => ({ value, name: value.toUpperCase() })) });
let options = [option("model", "model", "m1", ["m1", "m2"]), option("effort-id", "thought_level", "low", ["low", "high"])];
let cancel = null;
const subagents = subagentScripts({ style, session: SESSION, write, update, say, ask, pause, note });
/** Ends a turn that waits for a message to join it. */
let joined = null;

const TURNS = {
  async hello() {
    update({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "thinking" }, messageId: "r1" });
    say("Hel", "r1");
    say("lo\u2028there", "r1");
    say("Second", "r2");
    update({ sessionUpdate: "usage_update", used: 50, size: 1000 });
    return { stopReason: "end_turn", usage: { inputTokens: 40, outputTokens: 10 } };
  },
  async approve() {
    update({ sessionUpdate: "tool_call", toolCallId: "t1", title: "run", kind: "execute", status: "pending", rawInput: { command: "rm x", description: "remove" } });
    const answer = await ask("session/request_permission", {
      toolCall: { toolCallId: "t1", kind: "execute" },
      options: [{ optionId: "yes", name: "Yes", kind: "allow_once" }, { optionId: "all", name: "Always", kind: "allow_always" }, { optionId: "no", name: "No", kind: "reject_once" }],
    });
    const allowed = answer.outcome.optionId === "yes" || answer.outcome.optionId === "all";
    update({ sessionUpdate: "tool_call_update", toolCallId: "t1", status: "in_progress", rawOutput: { output: "li" } });
    if (allowed) update({ sessionUpdate: "tool_call_update", toolCallId: "t1", status: "in_progress", rawOutput: { output: "line" } });
    update({ sessionUpdate: "tool_call_update", toolCallId: "t1", status: allowed ? "completed" : "failed", rawOutput: { output: allowed ? "line\n" : "denied", exit_code: allowed ? 0 : 1 } });
    say(JSON.stringify(answer));
  },
  // One permission request per case: what the tool call says, and what the request repeats.
  async approvals() {
    const cases = JSON.parse(process.env.FAKE_APPROVALS);
    for (const [index, call] of cases.entries()) {
      update({ sessionUpdate: "tool_call", toolCallId: `ap${index}`, status: "pending", ...call });
      await ask("session/request_permission", { toolCall: { toolCallId: `ap${index}` }, options: [{ optionId: "yes", name: "Yes", kind: "allow_once" }, { optionId: "no", name: "No", kind: "reject_once" }] });
    }
  },
  async declined() {
    // Before the answer: the user's note can arrive in the same read as the refusal.
    const met = new Promise((resolve) => { joined = resolve; });
    await ask("session/request_permission", { toolCall: { toolCallId: "t4", title: "x" }, options: [{ optionId: "no", name: "No", kind: "reject_once" }] });
    // Grok ends the turn on a refusal; the others go on.
    if (style === "grok") return { stopReason: "cancelled" };
    await met;
  },
  async ask() {
    say(JSON.stringify(await ask("elicitation/create", { mode: "form", message: "Pick", requestedSchema: { type: "object", properties: {
      one: { type: "string", title: "One?", oneOf: [{ const: "a", title: "A" }, { const: "b", title: "B" }] }, one__other: { type: "string", title: "Other" },
      many: { type: "array", title: "Many?", items: { anyOf: [{ const: "x", title: "X" }, { const: "y", title: "Y" }] } },
    } } })));
  },
  async form() {
    say(JSON.stringify(await ask("elicitation/create", { mode: "form", message: "How many?", requestedSchema: { type: "object", properties: { count: { type: "integer" } } } })));
  },
  async hang() {
    update({ sessionUpdate: "tool_call", toolCallId: "t2", title: "wait", kind: "execute", status: "in_progress", rawInput: { command: "wait" } });
    await new Promise((resolve) => { cancel = resolve; });
    return { stopReason: "cancelled" };
  },
  // As Oh My Pi does: what still runs is reported as failed before the prompt ends.
  async failstop() {
    update({ sessionUpdate: "tool_call", toolCallId: "s1", title: "broken", kind: "execute", status: "failed", rawInput: { command: "broken" } });
    update({ sessionUpdate: "tool_call", toolCallId: "s2", title: "before", kind: "execute", status: "in_progress", rawInput: { command: "before" } });
    update({ sessionUpdate: "tool_call", toolCallId: "s3", title: "after", kind: "execute", status: "in_progress", rawInput: { command: "after" } });
    await new Promise((resolve) => { cancel = resolve; });
    update({ sessionUpdate: "tool_call_update", toolCallId: "s2", status: "failed", rawOutput: { output: "aborted" } });
    setImmediate(() => {
      update({ sessionUpdate: "tool_call_update", toolCallId: "s3", status: "failed", rawOutput: { output: "aborted" } });
      update({ sessionUpdate: "session_info_update", title: "all told" });
    });
    return { stopReason: "cancelled" };
  },
  async tail() { return tail(); },
  async tailnamed() { return tail("r7", "r8"); },
  async hangask() {
    const [answer] = await Promise.all([
      ask("session/request_permission", { toolCall: { toolCallId: "t3", title: "x" }, options: [{ optionId: "yes", name: "Yes", kind: "allow_once" }] }),
      new Promise((resolve) => { cancel = resolve; }),
    ]);
    note({ cancelled: answer });
    return { stopReason: "cancelled" };
  },
  async crash() { say("about to"); await pause(20); process.exit(3); },
  async vanish() { process.exit(3); },
  async refuse() { throw { code: -32602, message: "bad prompt" }; },
  async nologin() { throw { code: -32000, message: "Authentication required" }; },
  async fail() { say("trying"); throw { code: -32603, message: "Internal error", data: { message: "the model is down" } }; },
  async saiderror() { say("\n\u26a0 agent executor error: generating and executing: Error 400\n"); },
  async weird() {
    process.stdout.write("Welcome to the agent\n[1,2]\n42\n{\"jsonrpc\":\n");
    for (const value of [null, 7, {}, { sessionUpdate: "from_the_future", stuff: [1] }, { sessionUpdate: "agent_message_chunk" },
      { sessionUpdate: "agent_message_chunk", content: { type: "text", text: 5 } }, { sessionUpdate: "tool_call", toolCallId: 9 },
      { sessionUpdate: "tool_call", toolCallId: "odd", title: null, content: "x", rawInput: [1], locations: {} }, { sessionUpdate: "plan", entries: "none" },
      { sessionUpdate: "available_commands_update", availableCommands: [null, { name: "" }, { name: "/fine" }] }, { sessionUpdate: "config_option_update", configOptions: [{ id: 1 }, null, ...options] },
      { sessionUpdate: "tool_call_update", toolCallId: "never-seen", status: "completed" }, { sessionUpdate: "usage_update", used: "many" }]) update(value);
    write({ jsonrpc: "2.0", method: "session/update" });
    write({ jsonrpc: "2.0", method: "_vendor/unknown", params: { sessionId: SESSION } });
    write({ jsonrpc: "2.0", id: 999, result: {} });
    write({ jsonrpc: "2.0", id: 998, error: "text" });
    update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "from a subagent" } }, "another-session");
    note({ unknown: await ask("vendor/unknown", {}) });
    say("still here");
  },
  async edit() {
    update({ sessionUpdate: "tool_call", toolCallId: "e1", title: "Edit f", kind: "edit", status: "completed", content: [{ type: "diff", path: "/w/f", oldText: "a\nb\n", newText: "a\nc\n" }] });
    update({ sessionUpdate: "tool_call", toolCallId: "e2", title: "Write g", kind: "edit", status: "completed", content: [{ type: "diff", path: "/w/g", newText: "n\n" }] });
    update({ sessionUpdate: "tool_call", toolCallId: "e3", name: "mcp__srv__do_it", title: "x", status: "completed", rawInput: { q: 1 }, content: [{ type: "content", content: { type: "text", text: "ok" } }] });
    // A model server that numbers its calls from zero again.
    update({ sessionUpdate: "tool_call", toolCallId: "e1", title: "Again", kind: "read", status: "completed" });
  },
  async list() { update({ sessionUpdate: "plan", entries: [{ content: "a", status: "completed" }, { content: "b", status: "in_progress" }, { content: "c", status: "pending" }] }); },
  async helper() {
    update({ sessionUpdate: "tool_call", toolCallId: "h1", name: "task", title: "Look around", kind: "other", status: "completed", rawInput: { model: "small" }, rawOutput: "x".repeat(200_001) });
  },
  async daemon() {
    const daemon = spawn("sleep", ["331"], { stdio: "ignore" });
    note({ daemon: daemon.pid });
    update({ sessionUpdate: "tool_call", toolCallId: "d1", title: "sleep 331", kind: "execute", status: "in_progress", rawInput: { CommandLine: "sleep 331", IsDaemon: true } });
  },
  async wake() { setTimeout(() => say("woke up"), 100); },
  async child() {
    const child = spawn(process.execPath, ["-e", "process.on('SIGTERM',()=>{});process.on('SIGHUP',()=>{});setInterval(()=>{},1000);console.log('up')"], { stdio: ["ignore", "pipe", "ignore"], detached: true });
    await new Promise((resolve) => child.stdout.once("data", resolve));
    say(String(child.pid));
  },
  async quota() { return { stopReason: "refusal" }; },
  async slow() { say("slow"); await new Promise((resolve) => { cancel = resolve; }); return { stopReason: "end_turn" }; },
  async "/compact"() { update({ sessionUpdate: "usage_update", used: 5, size: 1000 }); },
};

/** Goes on for a moment after the stop. With names, a reply of its own follows. */
async function tail(messageId, next) {
  say("working", messageId);
  await new Promise((resolve) => { cancel = resolve; });
  setImmediate(() => { say(" tail", messageId); if (next) say("news", next); });
  return { stopReason: "cancelled" };
}

const replay = () => {
  const user = (text, extra = {}) => update({ sessionUpdate: "user_message_chunk", content: { type: "text", text }, ...extra });
  user("first");
  update({ sessionUpdate: "user_message_chunk", content: { type: "resource_link", uri: "file:///w/f.txt", name: "f.txt" } });
  say("one");
  user("second\n\n<app-context key=\"k\">\nnote\n</app-context>");
  update({ sessionUpdate: "user_message_chunk", content: { type: "text", text: "third" } }, SESSION, { agentTimestampMs: 1_000 });
  update({ sessionUpdate: "tool_call", toolCallId: "old", title: "ls", kind: "execute", status: "in_progress", rawInput: { command: "ls" } });
  if (style !== "grok") return;
  user("<system-reminder>\nBackground task done\n</system-reminder>");
  say("woken");
};

const METHODS = {
  initialize: () => mode === "silent" ? new Promise(() => {}) : { protocolVersion: mode === "future" ? 9 : 1, _meta: { steering: { supported: true } }, agentCapabilities: { loadSession: true, promptCapabilities: { image: true }, sessionCapabilities: { fork: {} } } },
  "session/new": () => {
    if (mode === "nologin") throw { code: -32000, message: "Authentication required" };
    if (mode === "dies") { console.error("Error: config.toml is broken"); process.exit(1); }
    return { sessionId: SESSION, configOptions: options, modes: { currentModeId: "default", availableModes: [{ id: "default", name: "Default" }, { id: "plan", name: "Plan" }] },
      ...(style === "grok" ? { models: { availableModels: [{ modelId: "m1", _meta: { totalContextTokens: 1000, supportsReasoningEffort: true, reasoningEfforts: [{ value: "low", label: "Low", default: true }, { value: "high", label: "High" }] } }, { modelId: "m2", _meta: {} }] } } : {}) };
  },
  "session/load": ({ sessionId }) => {
    if (sessionId !== SESSION) throw { code: -32002, message: `Session not found: ${sessionId}` };
    if (mode === "subagents") subagents.replay();
    else replay();
    const { sessionId: _own, ...setup } = METHODS["session/new"]();
    return setup;
  },
  "session/resume": () => ({}),
  "session/set_mode": ({ modeId }) => {
    if (modeId === process.env.FAKE_REFUSED_MODE) throw { code: -32602, message: "no such mode" };
    return {};
  },
  "session/set_config_option": ({ configId, value }) => {
    options = options.map((entry) => entry.id === configId ? { ...entry, currentValue: value } : entry);
    return { configOptions: options };
  },
  "session/fork": () => ({ sessionId: "s-2" }),
  "session/close": () => ({}),
  "_session/steering": () => {
    joined?.();
    return { outcome: cancel || joined ? "injected" : "promptRequired" };
  },
  "_x.ai/subagent/cancel": ({ subagentId }) => subagents.cancelAgent(subagentId),
  "_x.ai/task/kill": () => ({ result: { outcome: "not_found" } }),
  "_x.ai/interject": () => ({ result: { status: "queued" } }),
  "_x.ai/compact_conversation": () => {
    write({ jsonrpc: "2.0", method: "_x.ai/session_notification", params: { sessionId: SESSION, update: { sessionUpdate: "auto_compact_completed", tokens_before: 900, tokens_after: 80 } } });
    return {};
  },
  "_x.ai/task/kill": ({ taskId }) => {
    // As Grok does: the news comes before the answer, and calls it a failure.
    if (taskId === "k2") write({ jsonrpc: "2.0", method: "_x.ai/session_notification", params: { sessionId: SESSION, update: { sessionUpdate: "background_tasks", tasks: [{ task_id: "k2", status: "failed" }] } } });
    return { result: { taskId, outcome: taskId === "k2" ? "killed" : "not_found" } };
  },
  "_x.ai/session/fork": () => ({ newSessionId: "s-2" }),
  "_x.ai/rewind/points": () => ({ rewind_points: [{ prompt_index: 0, prompt_preview: "hello" }, { prompt_index: 2, prompt_preview: "list" }, { prompt_index: 3, prompt_preview: "edit" }] }),
  "_x.ai/rewind/execute": () => ({ success: true }),
  async "session/prompt"({ prompt }) {
    const said = prompt.find((block) => block.type === "text")?.text ?? "";
    const [word] = said.split(" ");
    if (word === "steer") {
      // Antigravity: the running prompt ends, and this one owns the rest.
      cancel?.();
      joined?.();
      await pause(20);
      say("steered");
      return { stopReason: "end_turn" };
    }
    const custom = style === "grok" && GROK[word];
    return (await (custom || subagents.turns[word] || TURNS[word] || TURNS.hello)()) ?? { stopReason: "end_turn" };
  },
};

const event = (method, value) => write({ jsonrpc: "2.0", method, params: { sessionId: SESSION, update: value } });
const GROK = {
  async ask() { say(JSON.stringify(await ask("_x.ai/ask_user_question", { toolCallId: "q", questions: [{ question: "Which?", multiSelect: true, options: [{ label: "A", description: "first" }, { label: "B" }] }] }))); },
  async plan() { say(JSON.stringify(await ask("_x.ai/exit_plan_mode", { toolCallId: "p", planContent: "# The plan" }))); },
  async serve() {
    write({ jsonrpc: "2.0", method: "_x.ai/task_backgrounded", params: { sessionId: SESSION, update: { sessionUpdate: "task_backgrounded", tool_call_id: "b2", task_id: "k2" } } });
    update({ sessionUpdate: "tool_call", toolCallId: "b2", title: "serve", kind: "execute", status: "completed", rawInput: { command: "serve" }, rawOutput: { type: "BackgroundTaskStarted", task_id: "k2" } });
  },
  /** The call behind `serve` reports its end a turn late. */
  async report() {
    update({ sessionUpdate: "tool_call_update", toolCallId: "b2", status: "failed", rawOutput: { exit_code: -1 } });
    say("reported");
  },
  /** Over before Grok has said that it runs in the background. */
  async quick() {
    update({ sessionUpdate: "tool_call", toolCallId: "b3", title: "quick", kind: "execute", rawInput: { command: "quick" } });
    event("_x.ai/task_backgrounded", { sessionUpdate: "task_backgrounded", tool_call_id: "b3", task_id: "k3" });
    event("_x.ai/session_notification", { sessionUpdate: "background_tasks", tasks: [{ task_id: "k3", status: "completed", exit_code: 0 }] });
    update({ sessionUpdate: "tool_call_update", toolCallId: "b3", status: "completed", rawOutput: { type: "BackgroundTaskStarted", task_id: "k3" } });
  },
  /** Stopped while a command goes on, whose end wakes Grok. */
  async stopserve() {
    update({ sessionUpdate: "tool_call", toolCallId: "b4", title: "build", kind: "execute", status: "completed", rawInput: { command: "build" }, rawOutput: { type: "BackgroundTaskStarted", task_id: "k4" } });
    event("_x.ai/task_backgrounded", { sessionUpdate: "task_backgrounded", tool_call_id: "b4", task_id: "k4" });
    await new Promise((resolve) => { cancel = resolve; });
    setImmediate(() => {
      event("_x.ai/session_notification", { sessionUpdate: "background_tasks", tasks: [{ task_id: "k4", status: "completed", exit_code: 0 }] });
      say("built");
      event("_x.ai/session_notification", { sessionUpdate: "turn_completed" });
    });
    return { stopReason: "cancelled" };
  },
  async background() {
    update({ sessionUpdate: "tool_call", toolCallId: "b1", title: "serve", kind: "execute", rawInput: { command: "serve" } });
    event("_x.ai/task_backgrounded", { sessionUpdate: "task_backgrounded", tool_call_id: "b1", task_id: "k1" });
    update({ sessionUpdate: "tool_call_update", toolCallId: "b1", status: "completed", rawOutput: { type: "BackgroundTaskStarted", task_id: "k1" }, content: [{ type: "content", content: { type: "text", text: "Background task started" } }] });
    setTimeout(() => event("_x.ai/session_notification", { sessionUpdate: "background_tasks", tasks: [{ task_id: "k1", status: "completed", exit_code: 0 }] }), 300);
  },
};

if (mode === "stubborn") process.on("SIGTERM", () => {});
note({ start: args, pid: process.pid });
let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  const lines = buffer.split("\n");
  buffer = lines.pop();
  for (const line of lines) void receive(JSON.parse(line));
});
process.stdin.on("end", () => { if (mode !== "stubborn") process.exit(0); });
if (mode === "stubborn") setInterval(() => {}, 1000);

async function receive(message) {
  note(message);
  if (message.method === undefined) {
    waiting.get(message.id)?.(message.result ?? { error: message.error });
    waiting.delete(message.id);
    return;
  }
  if (message.method === "session/cancel") return cancel?.();
  if (message.method === "session/prompt" && !message.params.prompt[0].text?.startsWith("steer")) cancel = joined = null;
  try {
    const result = await METHODS[message.method]?.(message.params);
    if (result === undefined) throw { code: -32601, message: "Method not found" };
    write({ jsonrpc: "2.0", id: message.id, result });
  } catch (error) {
    write({ jsonrpc: "2.0", id: message.id, error });
  }
}

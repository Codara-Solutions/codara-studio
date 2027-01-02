// A scripted `pi --mode rpc` for test-chat-driver-pi.mjs and tests/e2e/chat-visual-stream.spec.ts.
import { spawn } from "node:child_process";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

const { FAKE_LOG, FAKE_MODE: mode, HOME } = process.env;
const args = process.argv.slice(2);
if (args.includes("--version")) { console.log(process.env.FAKE_VERSION ?? "99.0.0"); process.exit(0); }
const write = (value) => process.stdout.write(`${JSON.stringify(value)}\n`);
const note = (value) => appendFileSync(FAKE_LOG, `${JSON.stringify(value)}\n`);
const gate = args[args.lastIndexOf("--extension") + 1];
note({ start: args, pid: process.pid, gate: existsSync(gate) });

const resumed = args.includes("--session") ? args[args.indexOf("--session") + 1] : null;
if (resumed && resumed !== "p-1") { console.error(`No session found matching '${resumed}'`); process.exit(1); }
let sessionId = "p-1";
let level = "low";
let model = "m1";
const file = () => path.join(HOME, `${sessionId}.jsonl`);
const models = [{ provider: "prov", id: "m1", name: "One", input: ["text", "image"] }, { provider: "prov", id: "x/m2", name: "Two", input: ["text"] }];
const user = (id, parentId, text) => ({ type: "message", id, parentId, timestamp: "2026-01-02T03:04:05.000Z", message: { role: "user", content: [{ type: "text", text }] } });
const entries = [
  user("e1", null, "first"),
  { type: "message", id: "e2", parentId: "e1", message: { role: "assistant", content: [{ type: "thinking", thinking: "hm" }, { type: "text", text: "one" }, { type: "toolCall", id: "t0", name: "bash", arguments: { command: "ls" } }, { type: "toolCall", id: "cut", name: "bash", arguments: { command: "sleep" } }] } },
  { type: "message", id: "e3", parentId: "e2", message: { role: "toolResult", toolCallId: "t0", toolName: "bash", content: [{ type: "text", text: "a.txt" }], isError: false } },
  user("left", "e3", "abandoned"),
  { type: "compaction", id: "e4", parentId: "e3", tokensBefore: 700 },
  user("e5", "e4", "second\n\n<app-context key=\"k\">\nn\n</app-context>"),
];
let leafId = "e5";
const leaves = new Map();
let abort = null;
let queue = [];
/** What happens around a steer that comes just as the run ends: before its answer, and after it. */
let closing = null;
const waiting = new Map();
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let asked = 0;
const ui = (request) => new Promise((resolve) => {
  const id = `ui-${asked++}`;
  waiting.set(id, resolve);
  write({ type: "extension_ui_request", id, ...request });
});
const event = (assistantMessageEvent) => write({ type: "message_update", assistantMessageEvent });
const say = (text, more = {}) => {
  event({ type: "text_delta", contentIndex: 0, delta: text });
  write({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text }], stopReason: "stop", usage: { totalTokens: 12, input: 10, output: 2 }, ...more } });
};
const tool = async (name, input) => {
  write({ type: "tool_execution_start", toolCallId: "t1", toolName: name, args: input });
  const answer = await ui({ method: "select", title: `codara-studio-approval:${JSON.stringify({ toolCallId: "t1", tool: name, input })}`, options: ["allow", "deny"] });
  const allowed = answer.value === "allow";
  write({ type: "tool_execution_update", toolCallId: "t1", partialResult: { content: [{ type: "text", text: "li" }] } });
  const patch = name === "edit" ? { details: { patch: "--- f\n+++ f\n@@ -1,1 +1,1 @@\n-a\n+b\n" } } : {};
  write({ type: "tool_execution_end", toolCallId: "t1", isError: !allowed, result: { content: [{ type: "text", text: "line" }], structuredContent: { exit_code: 0 }, ...patch } });
  say(JSON.stringify(answer));
};

/** One call of Studio's MCP server, started by this process as Pi starts it. */
const studioTool = (name, args) => new Promise((resolve, reject) => {
  const server = spawn(process.execPath, [process.env.FAKE_MCP], { stdio: ["pipe", "pipe", "inherit"] });
  let output = "";
  server.on("error", reject);
  server.stdout.on("data", (chunk) => {
    output += chunk;
    const answer = output.split("\n").slice(0, -1).map((line) => JSON.parse(line)).find((message) => message.id === 2);
    if (!answer) return;
    server.kill();
    resolve(answer.result ?? answer.error);
  });
  for (const message of [
    { id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "pi", version: "1" } } },
    { method: "notifications/initialized" },
    { id: 2, method: "tools/call", params: { name, arguments: args } },
  ]) server.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
});

const TURNS = {
  /** Writes FAKE_PAGE as a model does, stops at the end until FAKE_GO exists, then makes the call. */
  async page() {
    const args = { title: "Dinner", html: readFileSync(process.env.FAKE_PAGE, "utf8") };
    const toolName = "mcp__codara-studio__codara_html_render";
    event({ type: "toolcall_start", contentIndex: 0, id: "page", toolName });
    const json = JSON.stringify(args);
    for (let at = 0; at < json.length; at += 23) {
      if (at + 23 >= json.length) while (!existsSync(process.env.FAKE_GO)) await pause(50);
      event({ type: "toolcall_delta", contentIndex: 0, delta: json.slice(at, at + 23) });
      await pause(10);
    }
    write({ type: "tool_execution_start", toolCallId: "page", toolName, args });
    const result = await studioTool("codara_html_render", args);
    note({ rendered: result });
    write({ type: "tool_execution_end", toolCallId: "page", isError: result.isError === true, result });
    say("Enjoy the meal.");
  },
  async draw() {
    for (const [index, toolName, delta] of [[0, "bash", '{"command":"ls"}'], [1, "mcp__codara-studio__codara_html_render", '{"title":"T","html":"<p>hi"}']]) {
      event({ type: "toolcall_start", contentIndex: index, id: `d${index}`, toolName });
      event({ type: "toolcall_delta", contentIndex: index, delta });
      event({ type: "toolcall_end", contentIndex: index, toolCall: {} });
    }
    say("done");
  },
  async hello() {
    event({ type: "thinking_delta", contentIndex: 0, delta: "hmm" });
    event({ type: "text_delta", contentIndex: 1, delta: "Hel" });
    event({ type: "text_delta", contentIndex: 1, delta: "lo\u2028you" });
    write({ type: "message_end", message: { role: "assistant", stopReason: "stop", usage: { totalTokens: 12, input: 10, output: 2 } } });
  },
  bash: () => tool("bash", { command: "rm x" }),
  approvals: async () => { for (const [name, input] of JSON.parse(process.env.FAKE_APPROVALS)) await tool(name, input); },
  read: () => tool("read", { path: "f" }),
  edit: () => tool("edit", { path: "f", edits: [{ oldText: "a", newText: "b" }] }),
  async dialogs() {
    const answers = [await ui({ method: "select", title: "Which?", options: ["A", "B"] }), await ui({ method: "confirm", title: "Sure", message: "Go on?" }), await ui({ method: "input", title: "Name?" }), await ui({ method: "editor", title: "Text?" })];
    write({ type: "extension_ui_request", id: "n", method: "notify", message: "heads up", notifyType: "warning" });
    write({ type: "extension_ui_request", id: "s", method: "setStatus", statusKey: "k", statusText: "v" });
    say(JSON.stringify(answers));
  },
  // As the subagent extension Pi ships as an example reports them.
  async agents() {
    const tasks = [{ agent: "scout", task: "Look around" }, { agent: "tester", task: "Run it" }];
    const answer = (text) => ({ messages: [{ role: "assistant", content: [{ type: "text", text }] }] });
    const at = (...results) => ({ content: [{ type: "text", text: "2 agents" }], details: { results: tasks.map((entry, index) => ({ ...entry, ...results[index] })) } });
    write({ type: "tool_execution_start", toolCallId: "t9", toolName: "subagent", args: { tasks } });
    write({ type: "tool_execution_update", toolCallId: "t9", partialResult: at({ exitCode: -1, model: "small" }, { exitCode: -1 }) });
    await ui({ method: "confirm", title: "Both run?" });
    write({ type: "tool_execution_end", toolCallId: "t9", isError: false, result: at({ exitCode: 0, model: "small", ...answer("All quiet") }, { exitCode: 1, stderr: "It broke" }) });
    say("done");
  },
  async expire() { void ui({ method: "input", title: "Quick?", timeout: 50 }); await pause(150); },
  async hang() { event({ type: "text_delta", contentIndex: 0, delta: "wait" }); await new Promise((resolve) => { abort = resolve; }); return true; },
  late: () => TURNS.hang(),
  // Pi has ended the run when the steer comes; "gap": and says so only after it has answered.
  async finish() { await new Promise((resolve) => { say("nearly"); closing = { before: resolve }; }); },
  async gap() { await new Promise((resolve) => { say("nearly"); closing = { after: resolve }; }); },
  // Something else in Pi begins a run in that moment, which reads the message.
  async taken() { await new Promise((resolve) => { say("nearly"); closing = { before: resolve, after: () => { write({ type: "agent_start" }); queue = []; say("read it"); write({ type: "agent_settled" }); } }; }); },
  async failstop() {
    write({ type: "tool_execution_start", toolCallId: "f1", toolName: "bash", args: { command: "broken" } });
    write({ type: "tool_execution_end", toolCallId: "f1", isError: true, result: { content: [{ type: "text", text: "no" }] } });
    write({ type: "tool_execution_start", toolCallId: "f2", toolName: "bash", args: { command: "sleep" } });
    await new Promise((resolve) => { abort = resolve; });
    write({ type: "tool_execution_end", toolCallId: "f2", isError: true, result: { content: [{ type: "text", text: "aborted" }] } });
    return true;
  },
  async fail() { say("", { stopReason: "error", errorMessage: "400 bad model" }); },
  async retry() { say("", { stopReason: "error", errorMessage: "503" }); write({ type: "auto_retry_start" }); say("better"); },
  async crash() { event({ type: "text_delta", contentIndex: 0, delta: "x" }); await pause(20); process.exit(4); },
  async weird() {
    process.stdout.write("warning: something\n[]\n{\"type\":\n");
    for (const value of [{ type: "from_the_future" }, { type: "message_update" }, { type: "message_update", assistantMessageEvent: { type: "text_delta", delta: 3 } }, { type: "message_end" },
      { type: "tool_execution_start" }, { type: "tool_execution_end", toolCallId: "never" }, { type: "tool_execution_update", toolCallId: 4 }, { type: "extension_ui_request" },
      { type: "response", id: "other", success: true }, { type: "response" }, { type: "session_info_changed", name: "Title" }]) write(value);
    say("still here");
  },
};

const run = async (word) => {
  write({ type: "agent_start" });
  const aborted = await (TURNS[word] ?? TURNS.hello)();
  if (!existsSync(file())) writeFileSync(file(), "");
  abort = null;
  write({ type: "agent_settled", aborted: aborted === true });
};

const COMMANDS = {
  get_state: () => ({ sessionId, sessionFile: file(), model: models.find((entry) => entry.id === model), thinkingLevel: level }),
  get_available_models: () => ({ models: mode === "nologin" ? [] : models }),
  get_available_thinking_levels: () => ({ levels: ["low", "high"] }),
  get_commands: () => ({ commands: [{ name: "mcp", description: "Servers", source: "extension", sourceInfo: { scope: "temporary" } }, { name: "skill:x", source: "skill", sourceInfo: { path: "/s/x", scope: "user" } }] }),
  get_entries: () => ({ entries, leafId }),
  get_session_stats: () => ({ contextUsage: { tokens: 20, contextWindow: 1000 } }),
  set_model: ({ modelId }) => { if (!models.some((entry) => entry.id === modelId)) throw new Error("Model not found"); model = modelId; },
  set_thinking_level: (command) => { level = command.level; },
  prompt: ({ message }) => {
    const [word] = message.split(" ");
    if (word === "refuse") throw new Error("no key for this provider");
    if (word === "/mcp") return { disposition: "handled" };
    const id = `n${entries.length}`;
    entries.push(user(id, leafId, message));
    leafId = id;
    // Pi answers first and starts its run later; "late" makes that gap wide.
    setTimeout(() => run(word), word === "late" ? 150 : 0);
    return { disposition: "started" };
  },
  steer: async ({ message }) => {
    queue.push(message);
    closing?.before?.();
    await new Promise(setImmediate);
    return { disposition: "queued" };
  },
  clear_queue: () => { const steering = queue; queue = []; return { steering, followUp: [] }; },
  abort: () => { abort?.(); },
  compact: async () => { await pause(20); return { summary: "s", tokensBefore: 900, estimatedTokensAfter: 80 }; },
  fork: ({ entryId }) => {
    if (!entries.some((entry) => entry.id === entryId)) throw new Error("Invalid entry");
    leaves.set(sessionId, leafId);
    sessionId = `p-fork-${entryId}`;
    leafId = entries.find((entry) => entry.id === entryId).parentId;
    return { text: "", cancelled: false };
  },
  clone: () => { leaves.set(sessionId, leafId); sessionId = "p-clone"; return { cancelled: false }; },
  switch_session: ({ sessionPath }) => { sessionId = path.basename(sessionPath, ".jsonl"); leafId = leaves.get(sessionId); return { cancelled: false }; },
};

let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  const lines = buffer.split("\n");
  buffer = lines.pop();
  for (const line of lines) void receive(JSON.parse(line));
});
process.stdin.on("end", () => process.exit(0));

async function receive(command) {
  note(command);
  if (command.type === "extension_ui_response") return waiting.get(command.id)?.(command);
  if (mode === "silent") return;
  try {
    const data = await COMMANDS[command.type](command);
    write({ id: command.id, type: "response", command: command.type, success: true, data });
    if (command.type === "steer" && closing) {
      const { after } = closing;
      closing = null;
      after?.();
    }
  } catch (error) {
    write({ id: command.id, type: "response", command: command.type, success: false, error: error.message });
  }
}

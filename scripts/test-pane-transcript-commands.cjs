#!/usr/bin/env node
"use strict";

// The commands of a turn, read back from each CLI's own session file: which
// ones ran, which ones failed, and never a credential, a prompt or output.

const assert = require("node:assert/strict");
const path = require("node:path");
const esbuild = require("esbuild");

const root = path.join(__dirname, "..");
const { outputFiles } = esbuild.buildSync({
  stdin: {
    contents: 'export * from "./pane-transcript"; export * from "./session-search/transcript-parsers";',
    resolveDir: path.join(root, "src/main"),
  },
  write: false, platform: "node", format: "cjs", bundle: true,
  alias: { "@shared": path.join(root, "src/shared") },
});
const compiled = { exports: {} };
new Function("module", "require", outputFiles[0].text)(compiled, require);
const { boundHistory, projectTurnHistory, transcriptEntry, initialTranscriptState } = compiled.exports;
function read(runtime, rows) {
  const state = initialTranscriptState();
  const entries = rows.map(row => transcriptEntry(JSON.stringify(row), runtime, state)).filter(Boolean);
  return projectTurnHistory(entries, boundHistory(entries));
}
const listed = turn => turn.commands.map(command => [command.title, command.failed]);

const item = payload => ({ type: "response_item", payload });
const event = payload => ({ type: "event_msg", payload });
const user = text => item({ type: "message", role: "user", content: text });
const reply = text => item({ type: "message", role: "assistant", content: text });
const call = (id, cmd) => item({ type: "function_call", call_id: id, name: "exec_command", arguments: JSON.stringify({ cmd }) });
const result = (id, output) => item({ type: "function_call_output", call_id: id, output });
const rollback = event({ type: "thread_rolled_back", num_turns: 1 });
{
  const hidden = ["env API_KEY=FAKE_HIDDEN npm test", "node -e 'FAKE_HIDDEN'", "cat /tmp/fake-home/.env", "printenv FAKE_HIDDEN",
    "bash -lc 'FAKE_HIDDEN'", "tool --prompt FAKE_HIDDEN", "cat <<FAKE_HIDDEN"];
  const rows = [...hidden, "npm run typecheck"].flatMap((command, i) => [call("s" + i, command), result("s" + i, "FAKE_HIDDEN")]);
  const { turns } = read("codex", [user("Check"), ...rows, call("t", "curl --token FAKE_HIDDEN example.test")]);
  assert.equal(turns[0].commands.length, 2, "only commands that cannot show a secret or a prompt are kept");
  assert.deepEqual(listed(turns[0])[0], ["npm run typecheck", false]);
  assert.match(turns[0].commands[1].title, /\[redacted\]/);
  assert.doesNotMatch(JSON.stringify(turns), /FAKE_HIDDEN|\.env/);
}
{
  const applied = path => event({ type: "patch_apply_end", call_id: path, success: true, changes: { [path]: { type: "add", content: "new line" } } });
  const before = [
    user("Run tests"), reply("Starting"), call("a", "npm test"), call("b", "pwd"), result("b", "/work"),
    result("a", "Chunk ID: x\nWall time: 0.27 seconds\nProcess exited with code 1\nOutput:\nFailed"),
    applied("kept.ts"), reply("Failed"), user("Try again"), applied("discarded.ts"), call("c", "npm test"),
  ];
  const { turns } = read("codex", before);
  assert.deepEqual(turns.map(turn => [turn.index, listed(turn), turn.files]), [
    [0, [["npm test", true], ["pwd", false]], ["kept.ts"]], [3, [["npm test", false]], ["discarded.ts"]],
  ]);
  const rolled = read("codex", [...before, rollback, user("Replacement"), result("c", "lost"), call("a", "ls")]);
  assert.deepEqual(rolled.turns[0], turns[0]);
  assert.deepEqual([listed(rolled.turns[1]), rolled.turns[1].files], [[["ls", false]], []]);
}
{
  // One command as a call, an event pair and an output.
  const { turns } = read("codex", [
    user("Check"), call("a", "npm test"),
    event({ type: "exec_command_begin", call_id: "a", command: ["bash", "-lc", "npm test"] }),
    event({ type: "exec_command_end", call_id: "a", exit_code: 2 }), result("a", "duplicate"),
  ]);
  assert.deepEqual(listed(turns[0]), [["npm test", true]]);
}
{
  const completed = (type, id, fields) => event({ type: "item_completed", item: { type, id, ...fields } });
  const wrapped = 'text(await tools.exec_command({cmd:"npm test"}))';
  const { turns } = read("codex", [
    user("Run the checks"),
    item({ type: "custom_tool_call", name: "exec", call_id: "wrapper", input: wrapped }),
    completed("CommandExecution", "exec-1", { command: ["zsh", "-lc", "npm test"], status: "failed", exit_code: 1 }),
    completed("McpToolCall", "mcp-1", { tool: "preview_screenshot", arguments: "private arguments" }),
    item({ type: "custom_tool_call_output", call_id: "wrapper", output: "private result" }),
    item({ type: "custom_tool_call", name: "exec", call_id: "second", input: "private code" }),
    item({ type: "custom_tool_call", name: "exec", call_id: "third", input: wrapped.replace("npm test", "pwd") }),
  ]);
  assert.deepEqual(listed(turns[0]), [["npm test", true], ["pwd", false]], "a wrapped command counts once, with its own result");
  assert.doesNotMatch(JSON.stringify(turns), /private/);
}
{
  const { turns } = read("codex", [
    user("Test"), call("cmd", "npm test"), result("cmd", "Wall time: 1 seconds\nProcess running with session ID 12\nOutput:\nfirst"),
    item({ type: "function_call", name: "write_stdin", arguments: '{"session_id":12,"chars":""}', call_id: "poll" }),
    result("poll", JSON.stringify({ output: "second", metadata: { exit_code: 1, duration_seconds: 2 } })),
  ]);
  assert.deepEqual(listed(turns[0]), [["npm test", true]], "a poll settles the command it waited for");
}
{
  const message = (uuid, parentUuid, type, content) => ({ uuid, parentUuid, type, message: { content } });
  const use = (id, name, input) => ({ type: "tool_use", id, name, input });
  const { turns } = read("claude", [
    message("a", null, "user", "First"),
    message("b", "a", "assistant", [use("m", "Agent", { prompt: "private" })]),
    message("d", "b", "user", "Discard"),
    message("e", "d", "assistant", [use("t", "Bash", { command: "old" })]),
    message("f", "b", "user", "Second"),
    message("g", "f", "assistant", [use("r", "Read", { file_path: "app.js" }), use("s", "Bash", { command: "ls" })]),
    message("h", "g", "user", [{ type: "tool_result", tool_use_id: "s", content: "error", is_error: true }]),
    { ...message("i", "h", "assistant", [use("u", "Bash", { command: "side" })]), isSidechain: true },
  ]);
  assert.deepEqual(turns.map(turn => [turn.index, listed(turn)]), [[1, [["ls", true]]]], "the active branch only");
}
{
  const message = (id, parentId, role, content, extra) => ({ type: "message", id, parentId, message: { role, content, ...extra } });
  const rows = [
    message("a", null, "user", "Test"),
    message("b", "a", "assistant", [{ type: "toolCall", id: "x", name: "bash", arguments: { command: "pwd" } }]),
    message("c", "b", "toolResult", [{ type: "text", text: "OK" }], { toolCallId: "x", isError: true }),
  ];
  for (const runtime of ["pi", "omp"]) assert.deepEqual(listed(read(runtime, rows).turns[0]), [["pwd", true]]);
  const { turns } = read("grok", [
    { type: "user", content: "Try it" },
    { type: "assistant", content: [], tool_calls: [{ id: "x", name: "run_terminal_cmd", arguments: '{"command":"npm test"}' }] },
    { type: "tool_result", tool_call_id: "x", content: "private", is_error: true },
  ]);
  assert.deepEqual(listed(turns[0]), [["npm test", true]]);
}
{
  const rows = Array.from({ length: 600 }, (_, i) => [call("c" + i, "echo " + i), result("c" + i, "short")]).flat();
  const { turns, messages } = read("codex", [user("Long test"), ...rows]);
  assert.equal(messages[0].text, "Long test", "a burst of commands never pushes out its own prompt");
  assert.deepEqual([turns[0].commands.length, turns[0].commands.at(-1).title], [256, "echo 599"]);
}
console.log("PASS transcript commands: results, branches, redaction and bounds");

const assert = require("node:assert/strict");
const path = require("node:path");
const esbuild = require("esbuild");

const root = path.join(__dirname, "..");
const { outputFiles } = esbuild.buildSync({
  stdin: {
    contents: 'export * from "./pane-transcript"; export * from "./pane-chat-activity"; export * from "./session-search/transcript-parsers";',
    resolveDir: path.join(root, "src/main"),
  },
  write: false, platform: "node", format: "cjs", bundle: true,
  alias: { "@shared": path.join(root, "src/shared") },
});
const compiled = { exports: {} };
new Function("module", "require", outputFiles[0].text)(compiled, require);
const { boundHistory, projectChatHistory, transcriptEntry, initialTranscriptState } = compiled.exports;
function read(runtime, rows) {
  const state = initialTranscriptState();
  const entries = rows.map(row => transcriptEntry(JSON.stringify(row), runtime, state)).filter(Boolean);
  return projectChatHistory(entries, boundHistory(entries));
}

const at = seconds => 1_800_000_000 + seconds;
const item = (payload, seconds = 0) => ({ type: "response_item", timestamp: at(seconds), payload });
const event = payload => ({ type: "event_msg", payload });
const user = text => item({ type: "message", role: "user", content: text });
const reply = text => item({ type: "message", role: "assistant", content: text });
const call = (id, cmd, seconds) => item({ type: "function_call", call_id: id, name: "exec_command",
  arguments: JSON.stringify({ cmd }) }, seconds);
const result = (id, output, seconds) => item({ type: "function_call_output", call_id: id, output }, seconds);
const rollback = event({ type: "thread_rolled_back", num_turns: 1 });
{
  const row = (uuid, parentUuid, type, content) => ({ uuid, parentUuid, type, message: { role: type, content } });
  const text = text => [{ type: "text", text }];
  const prompt = "Prepare a sample.";
  const progress = "Checking the format.";
  const instruction = "Choose /tmp/fake-home/example.csv and confirm.";
  const followup = "The preview has finished.";
  const { messages, turns } = read("claude", [
    row("a", null, "user", text(prompt)),
    row("b", "a", "assistant", text(progress)),
    row("c", "b", "assistant", [{ type: "tool_use", id: "s", name: "Bash", input: { command: "pwd" } }]),
    row("d", "c", "user", [{ type: "tool_result", tool_use_id: "s", content: "/work" }]),
    row("e", "d", "assistant", text(instruction)),
    { ...row("f", "e", "user", text("Private stop hook feedback")), isMeta: true },
    row("g", "f", "assistant", text(followup)),
  ]);
  assert.deepEqual(messages.map(m => m.text), [prompt, progress, instruction, followup]);
  assert.deepEqual(turns.map(t => t.steps.map(step => step.after)), [[1]]);
}
{
  const commands = [
    ["env API_KEY=FAKE_HIDDEN capped npm run typecheck", "Check types"],
    ["node -e 'FAKE_HIDDEN'", "Run Node.js script"],
    ["cat /tmp/fake-home/.env", "Read file"],
    ["printenv FAKE_HIDDEN", "Check environment"],
    ["env KEY=FAKE_HIDDEN git diff --stat", "Review changes"],
    ["env -u WAYLAND_DISPLAY xvfb-run -a npm test", "Run tests"],
    ["cd /tmp/fake-home && node -e 'FAKE_HIDDEN'", "Run Node.js script"],
    ["bash -lc 'FAKE_HIDDEN'", "Run shell script"],
    ["FAKE_HIDDEN --prompt FAKE_HIDDEN", "Run terminal command"],
  ];
  const rows = commands.flatMap(([command], i) => [call("s" + i, command), result("s" + i, "FAKE_HIDDEN")]);
  const { turns } = read("codex", [user("Check"), ...rows]);
  assert.deepEqual(turns[0].steps.map(step => step.title), commands.map(([, title]) => title));
  assert.doesNotMatch(JSON.stringify(turns), /FAKE_HIDDEN|\.env|WAYLAND_DISPLAY/);
  assert.equal(compiled.exports.paneToolActivity("Bash: node -e 'FAKE_HIDDEN'"), "Run Node.js script");
  assert.equal(compiled.exports.paneToolActivity("bash: env FAKE_HIDDEN"), "Run terminal command");
}
{
  const native = type => event({ type, item: { type: "ContextCompaction", id: "c" } });
  const start = [user("Check"), call("n", "pwd"), native("item_started")];
  assert.equal(read("codex", start).turns[0].steps.at(-1).title, "Compacting context");
  assert.equal(read("codex", [...start, call("resume", "pwd")]).turns[0].steps[1].status, "unknown");
  const done = [...start, { type: "compacted", payload: { message: "private" } },
    event({ type: "context_compacted" }), native("item_completed"), reply("Ready")];
  const { turns } = read("codex", done);
  assert.deepEqual(turns[0].steps.map(s => s.title), ["pwd", "Context compacted"]);
  assert.equal(turns[0].steps.at(-1).status, "done");
  assert.doesNotMatch(JSON.stringify(turns), /private/);
  assert.deepEqual(read("codex", [...done, rollback, user("New")]).turns, []);
  const prompt = { type: "user", message: { role: "user", content: "Check" } };
  for (const [runtime, rows] of [
    ["pi", [{ ...prompt, type: "message" }, { type: "compaction", summary: "private" }]],
    ["claude", [prompt, { type: "system", subtype: "compact_boundary", content: "private" }]],
  ]) {
    const snapshot = read(runtime, rows);
    assert.deepEqual(snapshot.turns[0].steps.map(step => step.kind), ["compact"]);
    assert.doesNotMatch(JSON.stringify(snapshot), /private/);
  }
}
{
  const applied = path => event({ type: "patch_apply_end", call_id: path, success: true,
    changes: { [path]: { type: "add", content: "new line" } } });
  const before = [
    user("Run tests"), reply("Starting"), call("a", "npm test", 1), call("b", "pwd", 2),
    result("b", "/work", 3), result("a", "Chunk ID: x\nWall time: 0.27 seconds\nProcess exited with code 1\nOutput:\nFailed", 4),
    applied("kept.ts"), reply("Failed"), user("Try again"), applied("discarded.ts"), call("c", "npm test"),
  ];
  const { turns } = read("codex", before);
  assert.deepEqual(turns.map(t => t.index), [0, 3]);
  assert.deepEqual(turns[0].steps.map(s => [s.title, s.after, s.output, s.status, s.at, s.durationMs]), [
    ["npm test", 1, "Failed", "error", at(1) * 1000, 270],
    ["pwd", 1, "/work", "done", at(2) * 1000, 1000],
    ["Edit", 1, undefined, "done", undefined, undefined],
  ]);
  assert.equal(turns[1].steps[1].status, "running");
  for (const end of [event({ type: "task_complete" }), event({ type: "turn_aborted" }), reply("Finished"), user("Next")]) {
    assert.equal(read("codex", [...before, end]).turns[1].steps[1].status, "unknown");
  }
  const rolled = read("codex", [...before, rollback, user("Replacement"), result("c", "lost"), call("a", "ls")]);
  assert.deepEqual(rolled.turns[1].steps.map(s => [s.title, s.after, s.output]), [["ls", 3, undefined]]);
  assert.deepEqual(turns.map(turn => turn.files.map(file => file.path)), [["kept.ts"], ["discarded.ts"]]);
  assert.deepEqual(rolled.turns[0].files, turns[0].files);
  assert.equal(rolled.turns[1].files, undefined);
  assert.deepEqual(rolled.removed.map(m => m.text), ["Try again"]);
}
{
  const rows = [
    user("Check"), call("a", "npm test"),
    event({ type: "exec_command_begin", call_id: "a", command: ["bash", "-lc", "npm test"] }),
    event({ type: "exec_command_end", call_id: "a", exit_code: 0,
      duration: { secs: 1, nanos: 120000000 }, aggregated_output: "OK" }),
    result("a", "duplicate"), item({ type: "custom_tool_call", name: "apply_patch", call_id: "b",
      input: "*** Begin Patch\n*** Update File: app.ts\n@@\n+private body\n*** End Patch" }),
    item({ type: "custom_tool_call_output", call_id: "b", output: "OK" }),
    item({ type: "web_search_call", id: "c", status: "completed", action: { query: "docs" } }),
  ];
  const [turn] = read("codex", rows).turns;
  assert.deepEqual(turn.steps.map(s => [s.kind, s.title, s.detail, s.status]), [
    ["command", "npm test", undefined, "done"], ["edit", "Edit", "app.ts", "done"], ["search", "Search", "docs", "done"],
  ]);
  assert.equal(turn.steps[0].durationMs, 1120);
  assert.equal(turn.steps[0].output, "OK");
  assert.doesNotMatch(JSON.stringify(turn), /private body/);
}
{
  const completed = (type, id, fields) => event({ type: "item_completed", item: { type, id, ...fields } });
  const rows = [
    user("Run the checks"),
    item({ type: "custom_tool_call", name: "exec", call_id: "wrapper", input: "private script" }),
    completed("CommandExecution", "exec-1", { command: ["zsh", "-lc", "npm test"], status: "failed",
      exit_code: 1, duration: { secs: 2, nanos: 0 }, aggregated_output: "One test failed" }),
    completed("McpToolCall", "mcp-1", { tool: "preview_screenshot", arguments: "private arguments", result: "private bytes" }),
    completed("Reasoning", "other", { raw_content: "private reasoning" }),
    completed("FileChange", "edit-1", { changes: { "app.ts": { type: "add", content: "fixed" } }, status: "completed" }),
    item({ type: "custom_tool_call_output", call_id: "wrapper", output: "private result" }),
    reply("Retrying"),
    item({ type: "custom_tool_call", name: "exec", call_id: "second", input: "private code" }),
  ];
  const [turn] = read("codex", rows).turns;
  assert.deepEqual(turn.steps.map(s => [s.title, s.status]), [
    ["npm test", "error"], ["preview screenshot", "done"], ["Edit", "done"], ["Run tool", "running"],
  ]);
  assert.equal(turn.steps[0].durationMs, 2000);
  assert.equal(turn.steps[0].output, "One test failed");
  assert.equal(turn.files[0].path, "app.ts");
  assert.doesNotMatch(JSON.stringify(turn), /private/);
}
{
  const rows = [
    user("Test"), call("cmd", "npm test"), result("cmd", "Wall time: 1 seconds\nProcess running with session ID 12\nOutput:\nfirst"),
    item({ type: "function_call", name: "write_stdin", arguments: '{"session_id":12,"chars":""}', call_id: "poll" }),
    result("poll", JSON.stringify({ output: "second", metadata: { exit_code: 0, duration_seconds: 2 } })),
  ];
  const steps = read("codex", rows).turns[0].steps;
  assert.deepEqual(steps.map(s => [s.title, s.status, s.durationMs, s.output]), [["npm test", "done", 3000, "first\nsecond"]]);
}
{
  const message = (uuid, parentUuid, type, content) => ({ uuid, parentUuid, type, message: { content } });
  const use = (id, name, input) => ({ type: "tool_use", id, name, input });
  const done = (tool_use_id, content, is_error = false) => ({ type: "tool_result", tool_use_id, content, is_error });
  const rows = [
    message("a", null, "user", "First"),
    message("b", "a", "assistant", [{ type: "thinking", thinking: "private" }, use("m", "Agent", { prompt: "private" })]),
    message("c", "b", "user", [done("m", "private")]),
    message("d", "c", "user", "Discard"),
    message("e", "d", "assistant", [use("t", "Bash", { command: "old" })]),
    message("f", "c", "user", "Second"),
    message("g", "f", "assistant", [use("r", "Read", { file_path: "app.js" }), use("s", "Bash", { command: "ls" })]),
    message("h", "g", "user", [done("s", [{ type: "text", text: "error" }], true), done("r", "private")]),
    { ...message("i", "h", "assistant", [use("t", "Bash", { command: "side" })]), isSidechain: true },
  ];
  const { turns } = read("claude", rows);
  assert.deepEqual(turns.map(t => t.index), [0, 1]);
  assert.deepEqual(turns.flatMap(t => t.steps.map(s => [s.title, s.detail, s.status, s.output])), [
    ["Agent", undefined, "done", undefined], ["Read", "app.js", "done", undefined], ["ls", undefined, "error", "error"],
  ]);
  assert.doesNotMatch(JSON.stringify(turns), /private/);
}
{
  const output = "\u001b[33mTest\u001b[0m\nPASSWORD='FAKE_HIDDEN words'\nCookie: session=FAKE_HIDDEN";
  const rows = [
    user("Test"),
    call("x", "curl --token FAKE_HIDDEN example.test"), result("x", output),
    call("y", "cat .env"), result("y", "FAKE_HIDDEN"),
    call("z", "printenv"), result("z", "FAKE_HIDDEN"),
    item({ type: "reasoning", summary: [{ type: "summary_text", text: "FAKE_HIDDEN" }] }),
    item({ type: "custom_tool_call", name: "exec", call_id: "r", input: 'text(await tools.exec_command({cmd:"pwd"}))' }),
    item({ type: "custom_tool_call_output", call_id: "r", output: [{ type: "input_text", text: "/work" }] }),
    item({ type: "custom_tool_call", name: "exec", call_id: "f", input: 'text("FAKE_HIDDEN")' }),
    result("f", "FAKE_HIDDEN"),
  ];
  const [turn] = read("codex", rows).turns;
  assert.doesNotMatch(JSON.stringify(turn), /FAKE_HIDDEN/);
  assert.match(turn.steps[0].title, /\[redacted\]/);
  assert.match(turn.steps[0].output, /^Test\n/);
  assert.deepEqual(turn.steps.slice(1).map(s => s.output), [undefined, undefined, "/work", undefined]);
}
{
  const rows = Array.from({ length: 600 }, (_, i) => [call("c" + i, "echo " + i), result("c" + i, "short")]).flat();
  const large = Array.from({ length: 20 }, (_, i) => [call("big" + i, "npm test"), result("big" + i, "x".repeat(9000))]).flat();
  const { turns, messages } = read("codex", [user("Long test"), ...rows, ...large]);
  assert.equal(messages[0].text, "Long test");
  assert.equal(turns[0].index, 0);
  assert.ok(turns[0].steps.length <= 256);
  assert.equal(turns[0].steps.at(-1).output.length, 4000);
  assert.ok(turns[0].steps.reduce((n, s) => n + (s.output?.length || 0), 0) <= 64000);
  const trimmed = read("codex", [
    user("Outside"), call("discard", "ls"), ...Array.from({ length: 119 }, () => reply("Progress")), user("Inside"), call("keep", "pwd"),
  ]);
  assert.deepEqual(trimmed.turns.map(t => [t.index, t.steps[0].title]), [[119, "pwd"]]);
}
{
  const message = (id, parentId, role, content, extra) => ({ type: "message", id, parentId, message: { role, content, ...extra } });
  const tool = (id, name, args) => ({ type: "toolCall", id, name, arguments: args });
  const rows = [
    message("a", null, "user", "Test"),
    message("b", "a", "assistant", [{ type: "text", text: "Checking" }, tool("x", "bash", { command: "pwd" })]),
    message("c", "b", "toolResult", [{ type: "text", text: "OK" }], { toolCallId: "x", isError: false }),
    message("d", "a", "assistant", [tool("y", "edit", { path: "config", newText: "private" })]),
  ];
  const [edit] = read("pi", rows).turns[0].steps;
  assert.equal(edit.detail, "config");
  assert.equal(edit.after, 0);
  const restored = read("pi", rows.concat(message("e", "c", "assistant", "Done", { stopReason: "stop" })));
  assert.deepEqual(restored.turns[0].steps.map(s => [s.title, s.after, s.output, s.status]), [["pwd", 1, "OK", "done"]]);
}
{
  const { turns } = read("grok", [
    { type: "user", content: "Try it" },
    { type: "assistant", content: [], tool_calls: [
      { id: "x", name: "grep", arguments: '{"pattern":"notice"}' },
      { id: "y", name: "read_file", arguments: '{"target_file":"app.js"}' },
    ] },
    { type: "tool_result", tool_call_id: "x", content: "private" },
    { type: "tool_result", tool_call_id: "y", content: "private" },
  ]);
  assert.deepEqual(turns[0].steps.map(s => [s.kind, s.detail, s.status]), [
    ["search", "notice", "done"], ["read", "app.js", "done"],
  ]);
  assert.doesNotMatch(JSON.stringify(turns), /private/);
}

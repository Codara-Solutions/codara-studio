const assert = require("node:assert/strict");
const path = require("node:path");
const esbuild = require("esbuild");

const { outputFiles } = esbuild.buildSync({
  entryPoints: [path.join(__dirname, "../src/main/pane-chat-files.ts")],
  write: false, platform: "node", format: "cjs", bundle: true,
  alias: { "@shared": path.join(__dirname, "../src/shared") },
});
const compiled = { exports: {} };
new Function("module", outputFiles[0].text)(compiled);
const { parsePaneEditEvents, paneTurnFiles, boundPaneEditHistory } = compiled.exports;
const entry = (runtime, row) => ({ editEvents: parsePaneEditEvents(runtime, row) });
const files = (runtime, ...rows) => paneTurnFiles(rows.map(row => entry(runtime, row)));
const codex = (...rows) => files("codex", ...rows);
const event = payload => ({ type: "event_msg", payload });
const response = payload => ({ type: "response_item", payload });
const applied = (call_id, changes, extra) => event({ type: "patch_apply_end", call_id, success: true, changes, ...extra });
const updated = (unified_diff, move_path) => ({ type: "update", unified_diff, move_path });
const patch = "@@ -3,2 +3,3 @@\n context\n-old\n+new\n+next";
const changes = { "a.ts": updated("--- a/a.ts\n+++ b/a.ts\n" + patch + "\n", "b.ts") };
const moved = { path: "b.ts", previousPath: "a.ts", added: 2, removed: 1, patch };
const success = applied("1", changes);
const item = status => event({ type: "item_completed", item: { type: "FileChange", id: "1", status, changes } });
assert.deepEqual(codex(success, success, item("completed")), [moved]);
assert.equal(codex(item("failed")), undefined);
assert.equal(codex(applied("1", changes, { success: false })), undefined);
assert.equal(codex(applied("1", changes, { status: "declined" })), undefined);
assert.equal(codex(event({ type: "patch_apply_begin", call_id: "1", changes })), undefined);
assert.deepEqual(codex(applied("2", {
  "new": { type: "add", content: "a\r\n\r\n" },
  "gone": { type: "delete", content: "z" },
  "opaque": { type: "delete" },
  "markers": updated("@@ -1 +1 @@\n---old\n+++new\n\\ No newline at end of file\n"),
})), [
  { path: "new", added: 2, removed: 0, patch: "+a\n+" },
  { path: "gone", added: 0, removed: 1, patch: "-z" },
  { path: "opaque" },
  { path: "markers", added: 1, removed: 1, patch: "@@ -1 +1 @@\n---old\n+++new\n\\ No newline at end of file" },
]);
const partial = codex(applied("1", { "short": updated("@@ -1 +1 @@\n-old\n") }))[0];
assert.equal(partial.added, undefined);
assert.equal(partial.truncated, true);

const input = ["*** Begin Patch", "*** Update File: a.ts", "*** Move to: b.ts", "@@", "-old", "+new",
  "*** Add File: c.ts", "+created", "*** Delete File: gone.ts", "*** End Patch"].join("\n");
const call = response({ type: "custom_tool_call", name: "apply_patch", call_id: "1", input });
const output = "Success. Updated the following files:\nM b.ts\nA c.ts\nD gone.ts\n";
const result = response({ type: "custom_tool_call_output", call_id: "1", output });
assert.equal(codex(call), undefined);
assert.equal(codex(result, call), undefined);
assert.equal(codex(call, response({ ...result.payload, output: "apply_patch verification failed" })), undefined);
assert.equal(codex(response({ ...call.payload, name: "exec_command" }), result), undefined);
assert.deepEqual(codex(call, result, result), [
  { path: "b.ts", previousPath: "a.ts", added: 1, removed: 1, patch: "@@\n-old\n+new" },
  { path: "c.ts", added: 1, removed: 0, patch: "+created" }, { path: "gone.ts" },
]);
assert.deepEqual(codex(call, result, success), [moved], "the applied event supersedes the proposed patch");
assert.deepEqual(codex(
  response({ type: "function_call", name: "apply_patch", call_id: "1", arguments: JSON.stringify({ patch: input }) }),
  response({ type: "function_call_output", call_id: "1", output: JSON.stringify({ output, metadata: { exit_code: 0 } }) }),
), codex(call, result));
assert.deepEqual(codex(success, applied("2", { "b.ts": updated(patch) })), [
  { ...moved, added: 4, removed: 2, patch: patch + "\n" + patch },
]);

const claude = (...rows) => files("claude", ...rows);
const target = "/tmp/fake-home/demo.ts";
const replacement = { file_path: target, old_string: "header\nold\ntail", new_string: "header\nnew\ntail" };
const use = (id, name, input) => ({ type: "assistant", message: { content: [{ type: "tool_use", id, name, input }] } });
const done = (id, toolUseResult, is_error = false) => ({
  type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, is_error, content: "ignored" }] }, toolUseResult,
});
const edit = use("1", "Edit", replacement);
const summary = { path: target, added: 1, removed: 1, patch: "@@\n-old\n+new" };
assert.deepEqual(claude(edit, done("1")), [summary]);
assert.equal(claude(edit, done("1", {}, true)), undefined);
assert.equal(claude(edit, done("2")), undefined);
assert.equal(claude({ ...edit, isSidechain: true }, done("1")), undefined);
assert.equal(claude(use("1", "Read", replacement), done("1")), undefined);
assert.equal(claude(edit, {
  type: "user", message: { content: [{ type: "tool_result", tool_use_id: "1", content: "File missing" }] },
}), undefined);
assert.equal(claude(edit, done("1", {
  structuredPatch: [{ oldStart: 2, oldLines: 1, newStart: 2, newLines: 1, lines: ["-partial"] }],
}))[0].added, undefined);
assert.deepEqual(claude(edit, done("1", {
  filePath: target, originalFile: "never show this", structuredPatch: [
    { oldStart: 3, newStart: 3, oldLines: 2, newLines: 3, lines: [" context", "-old", "+new", "+next"] },
  ],
})), [{ path: target, added: 2, removed: 1, patch }]);
const write = use("2", "Write", { file_path: target, content: "not necessarily new" });
assert.deepEqual(claude(write, done("2")), [{ path: target }]);
assert.deepEqual(claude(write, done("2", { type: "create", filePath: target, content: "actual\n" })),
  [{ path: target, added: 1, removed: 0, patch: "+actual" }]);
assert.deepEqual(claude(use("1", "Edit", { ...replacement, replace_all: true }), done("1")), [{ path: target }]);
assert.deepEqual(claude(edit, done("1"), write, done("2")), [{ path: target, patch: summary.patch, truncated: true }]);

const pi = message => ({ type: "message", message });
const tool = pi({ role: "assistant", content: [
  { type: "toolCall", id: "1", name: "edit", arguments: { path: target, edits: [{ oldText: "old", newText: "new" }] } },
] });
const returned = (details, isError = false) => pi({ role: "toolResult", toolCallId: "1", details, isError });
assert.deepEqual(files("pi", tool, returned()), [summary]);
assert.deepEqual(files("pi", tool, returned({ patch: "--- a\n+++ b\n" + patch, diff: "ignored" })),
  [{ path: target, patch, added: 2, removed: 1 }]);
assert.deepEqual(files("pi", tool, returned({ diff: "   ...\n- 3 old\n+ 3 new" })), [summary]);
assert.equal(files("pi", tool, returned({ patch }, true)), undefined);
const grok = { type: "assistant", tool_calls: [{ id: "1", name: "search_replace", arguments: JSON.stringify(replacement) }] };
const grokResult = { type: "tool_result", tool_call_id: "1", content: "The file " + target + " has been updated successfully." };
assert.deepEqual(files("grok", grok, grokResult), [summary]);
assert.equal(files("grok", grok, { ...grokResult, content: "Permission denied" }), undefined);
assert.equal(files("grok", grok, { ...grokResult, is_error: true }), undefined);

const hidden = applied("3", {
  ".env.local": { type: "add", content: "PRIVATE_VALUE" },
  ".ssh/config": { type: "add", content: "PRIVATE_VALUE" },
  "config.ts": { type: "add", content: 'password="private PRIVATE_VALUE"' },
  "bad\nname": { type: "add", content: "PRIVATE_VALUE" },
  "normal": updated("@@ -1 +1 @@\n-old\n+PRIVATE_VALUE", "credentials.json"),
});
const sanitized = entry("codex", hidden);
assert.ok(!JSON.stringify(sanitized).includes("PRIVATE_VALUE"));
assert.deepEqual(paneTurnFiles([sanitized]).map(file => file.path), [".env.local", ".ssh/config", "config.ts", "credentials.json"]);
const large = Array.from({ length: 30 }, (_, i) =>
  entry("codex", applied(String(i), { ["file-" + i]: { type: "add", content: "line\n".repeat(3000) } })));
const prior = large[0];
boundPaneEditHistory(large);
assert.ok(paneTurnFiles([prior])[0].patch, "an older cached array is not mutated");
assert.equal(paneTurnFiles([large[0]])[0].patch, undefined);
const limited = paneTurnFiles(large);
assert.ok(limited.every(file => file.added === 3000 && file.removed === 0 && file.truncated));
assert.ok(limited.reduce((sum, file) => sum + (file.patch?.length ?? 0), 0) <= 48_000);
assert.equal(codex(applied("4", Object.fromEntries(Array.from({ length: 120 }, (_, i) =>
  [String(i), { type: "delete" }])))).length, 64);
console.log("Pane Chat files: recorded edits, success, deduplication, redaction and bounds passed");

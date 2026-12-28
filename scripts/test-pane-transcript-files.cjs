#!/usr/bin/env node
"use strict";

// The files of a turn, from edits each CLI confirmed it applied.

const assert = require("node:assert/strict");
const path = require("node:path");
const esbuild = require("esbuild");

const { outputFiles } = esbuild.buildSync({
  entryPoints: [path.join(__dirname, "../src/main/pane-transcript-files.ts")],
  write: false, platform: "node", format: "cjs", bundle: true,
  alias: { "@shared": path.join(__dirname, "../src/shared") },
});
const compiled = { exports: {} };
new Function("module", outputFiles[0].text)(compiled);
const { parseEditEvents, turnFiles, boundEditHistory } = compiled.exports;
const entry = (runtime, row) => ({ editEvents: parseEditEvents(runtime, row) });
const files = (runtime, ...rows) => turnFiles(rows.map(row => entry(runtime, row)));
const codex = (...rows) => files("codex", ...rows);
const event = payload => ({ type: "event_msg", payload });
const response = payload => ({ type: "response_item", payload });
const applied = (call_id, changes, extra) => event({ type: "patch_apply_end", call_id, success: true, changes, ...extra });
const updated = (unified_diff, move_path) => ({ type: "update", unified_diff, move_path });
const patch = "@@ -3,2 +3,3 @@\n context\n-old\n+new\n+next";
const changes = { "a.ts": updated("--- a/a.ts\n+++ b/a.ts\n" + patch + "\n", "b.ts") };
const success = applied("1", changes);
const item = status => event({ type: "item_completed", item: { type: "FileChange", id: "1", status, changes } });
assert.deepEqual(codex(success, success, item("completed")), ["b.ts"], "a moved file is listed where it is now");
assert.deepEqual(codex(item("failed")), []);
assert.deepEqual(codex(applied("1", changes, { success: false })), []);
assert.deepEqual(codex(applied("1", changes, { status: "declined" })), []);
assert.deepEqual(codex(event({ type: "patch_apply_begin", call_id: "1", changes })), []);
assert.deepEqual(codex(applied("2", { new: { type: "add", content: "a" }, gone: { type: "delete" }, odd: { type: "other" } })), ["new", "gone"]);
assert.deepEqual(codex(applied("2", { "a.ts": { type: "add", content: "a" } }), success), ["b.ts"]);

const input = ["*** Begin Patch", "*** Update File: a.ts", "*** Move to: b.ts", "@@", "-old", "+new",
  "*** Add File: c.ts", "+created", "*** Delete File: gone.ts", "*** End Patch"].join("\n");
const call = response({ type: "custom_tool_call", name: "apply_patch", call_id: "1", input });
const output = "Success. Updated the following files:\nM b.ts\nA c.ts\nD gone.ts\n";
const result = response({ type: "custom_tool_call_output", call_id: "1", output });
assert.deepEqual(codex(call), [], "a proposed patch is not an edit");
assert.deepEqual(codex(result, call), []);
assert.deepEqual(codex(call, response({ ...result.payload, output: "apply_patch verification failed" })), []);
assert.deepEqual(codex(response({ ...call.payload, name: "exec_command" }), result), []);
assert.deepEqual(codex(call, result, result), ["b.ts", "c.ts", "gone.ts"]);
assert.deepEqual(codex(call, result, success), ["b.ts"], "the applied event supersedes the proposed patch");
assert.deepEqual(codex(
  response({ type: "function_call", name: "apply_patch", call_id: "1", arguments: JSON.stringify({ patch: input }) }),
  response({ type: "function_call_output", call_id: "1", output: JSON.stringify({ output, metadata: { exit_code: 0 } }) }),
), codex(call, result));

const claude = (...rows) => files("claude", ...rows);
const target = "/tmp/fake-home/demo.ts";
const replacement = { file_path: target, old_string: "old", new_string: "new" };
const use = (id, name, input) => ({ type: "assistant", message: { content: [{ type: "tool_use", id, name, input }] } });
const done = (id, toolUseResult, is_error = false) => ({
  type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, is_error, content: "ignored" }] }, toolUseResult,
});
const edit = use("1", "Edit", replacement);
assert.deepEqual(claude(edit, done("1")), [target]);
assert.deepEqual(claude(edit, done("1", { filePath: target })), [target]);
assert.deepEqual(claude(edit, done("1"), use("2", "Write", { file_path: target }), done("2")), [target], "listed once");
assert.deepEqual(claude(edit, done("1", {}, true)), []);
assert.deepEqual(claude(edit, done("2")), []);
assert.deepEqual(claude({ ...edit, isSidechain: true }, done("1")), []);
assert.deepEqual(claude(use("1", "Read", replacement), done("1")), []);
assert.deepEqual(claude(edit, {
  type: "user", message: { content: [{ type: "tool_result", tool_use_id: "1", content: "File missing" }] },
}), []);

const pi = message => ({ type: "message", message });
const tool = pi({ role: "assistant", content: [{ type: "toolCall", id: "1", name: "edit", arguments: { path: target } }] });
const returned = isError => pi({ role: "toolResult", toolCallId: "1", isError });
assert.deepEqual(files("pi", tool, returned(false)), [target]);
assert.deepEqual(files("pi", tool, returned(true)), []);
const grok = { type: "assistant", tool_calls: [{ id: "1", name: "search_replace", arguments: JSON.stringify(replacement) }] };
const grokResult = { type: "tool_result", tool_call_id: "1", content: "The file " + target + " has been updated successfully." };
assert.deepEqual(files("grok", grok, grokResult), [target]);
assert.deepEqual(files("grok", grok, { ...grokResult, content: "Permission denied" }), []);
assert.deepEqual(files("grok", grok, { ...grokResult, is_error: true }), []);

const secret = entry("codex", applied("3", { "config.ts": { type: "add", content: "FAKE_PRIVATE" }, "bad\nname": { type: "add" } }));
assert.doesNotMatch(JSON.stringify(secret), /FAKE_PRIVATE/, "contents never leave the parser");
assert.deepEqual(turnFiles([secret]), ["config.ts"]);
assert.equal(codex(applied("4", Object.fromEntries(Array.from({ length: 120 }, (_, i) => [String(i), { type: "delete" }])))).length, 64);
const large = Array.from({ length: 600 }, (_, i) => entry("codex", applied(String(i), { [i + "/" + "x".repeat(450)]: { type: "add" } })));
const oldest = large[0];
boundEditHistory(large);
assert.equal(turnFiles([oldest]).length, 1, "an older cached entry is not mutated");
assert.equal(turnFiles([large[0]]).length, 0);
assert.equal(turnFiles([large.at(-1)]).length, 1);
console.log("PASS transcript files: applied edits, moves, failures, redaction and bounds");

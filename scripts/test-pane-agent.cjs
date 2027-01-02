#!/usr/bin/env node
"use strict";

// What Studio knows about an agent in a terminal: its session transcript,
// the agents it started, and the few lines Studio may type at its prompt.

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const esbuild = require("esbuild");

const root = path.join(__dirname, "..");
// The session lookup resolves symlinks, including /var on macOS.
const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "studio-pane-agent-")));
let taskHints = [];
let closedCodexId;
const shell = { generationId: "first", pid: 10, createdAt: 10, remote: false };
const state = { runtime: "claude", state: "idle", attached: true, lastOutputAt: 25, lastSubmitAt: 12 };
let chip;
let record;
let group = 20;
let command;
let change = () => {};
let screen = null;
let input = 0;
let rollout = null;
let daemon = false;
let agy;
let grok;
let agyIdle = true;
let spawnCwd = dir;
let children = [];
let ended = [];
let runs = [];
let tasks = [];
let closed = null;
let painted = null;
const writes = [];
const userInput = [];
let beforeStat;
const mocks = {
  "node:fs/promises": { ...fs.promises, stat: async file => { beforeStat?.(file); return fs.promises.stat(file); } },
  "./pty-manager": {
    readTailChunks: () => painted ? [Buffer.from(painted)] : [], tap: () => () => {},
    sessionDimensions: () => ({ cols: 100, rows: 24 }),
    sessionCwd: () => spawnCwd,
    hibernationSessionInfo: () => ({ ...shell }),
    inputRevision: () => input,
    nativeGrokProfileId: () => undefined,
    write: (...args) => { input++; writes.push(args); },
  },
  "./terminal-agent-notify": {
    terminalAgentTaskHints: () => taskHints,
    codexAgentClosed: (pane, path, agent) => pane === "demo" && path === record.transcriptPath && agent === closedCodexId,
    terminalPanePlacement: () => ({ workspaceId: "workspace", tabId: "tab" }),
    terminalAgentHibernationEvidence: () => state, terminalAgentSessionLive: () => ({ ...state, state: chip || state.state }),
    noteTerminalUserInput: (...args) => userInput.push(args), prepareTerminalAgentComposer: async () => {},
    codexRewindScreen: () => screen,
  },
  "./agent-session-registry": { latestSessionStart: () => record, recordSessionStart: next => { record = next; } },
  "./session-inbox-live": { inboxPanes: ([paneId]) => [{ paneId, runtime: state.runtime, conversationId: id, workspaceId: "workspace" }] },
  "./agent-session-store": {
    agentSessions: () => ({ hasRelations: () => true, bindAntigravity: () => {}, parentOf: () => null,
      load: async () => {}, startedBy: () => ended, view: () => ({}), state: row => ({ status: row.status, detail: null }),
      get: () => ({ nativeSessionId: "previous", paneId: "delegated" }), notePaneClosed: pane => { closed = pane; },
      childrenFor: (parent, workspace) => {
      assert.deepEqual(parent, { paneId: "demo", runtime: state.runtime, sessionId: id });
      assert.equal(workspace, "workspace");
      return [...children];
    } }),
  },
  "./catch-up-ipc": { catchUpAgentRuns: () => runs },
  "./codex-session-tracker": {
    openRollouts: async () => new Map(daemon ? [] : [[20, ["live"]]]),
    sessionFromOpenRollouts: async () => rollout,
    openCodexChildren: () => [{ id: "agent-1", name: "review" }],
  },
  "./antigravity-presence": {
    antigravityOpenConversations: async () => agy,
    antigravityActivityVerdict: id => ({ ok: agyIdle && agy.includes(id) }),
  },
  "./terminal-foreground": { foregroundProcessGroup: async () => { change(); return group; } },
  "./owned-process-tree": {
    descendantProcessesWithCommands: async pid => pid === 20 ? tasks : [{ parentPid: 10, pid: 20, startedAt: "now", command }],
    processStartMs: Date.parse,
  },
  "./session-search/service": { resolveSessionRoots: async () => [{ agent: state.runtime, dir: fs.realpathSync(dir) }] },
  "./orchestration/grok-sessions": {
    resolveGrokSessionGroupDir: async cwd => cwd, grokHomeDir: () => dir,
    activeGrokSessions: async (home, pid, createdAt) => {
      assert.deepEqual([home, pid, createdAt], [dir, 20, shell.createdAt]);
      return grok;
    },
  },
  "./pi-session-tracker": { findPiSessionFile: async () => null },
};

const { outputFiles } = esbuild.buildSync({
  stdin: { contents: 'export * from "./pane-agent"; export * from "./pane-transcript-reader"; export * from "./codex-terminal-screen"; export * from "./codex-rewind";', resolveDir: path.join(root, "src/main") },
  write: false, platform: "node", format: "cjs", bundle: true, external: [...Object.keys(mocks), "@xterm/headless"],
  supported: { "dynamic-import": false },
  alias: { "@shared": path.join(root, "src/shared") },
});
const compiled = { exports: {} };
new Function("module", "require", "process", outputFiles[0].text)(
  compiled, (name) => mocks[name] ?? require(name), { ...process, platform: "darwin" },
);
const { readPaneChildren, replyToPaneAgent, paneTranscript, wakeInboxRecipient } = compiled.exports;
const id = "00000000-0000-4000-8000-000000000001";
const prompt = "Check the change";
const reply = "    indented\n      code";
function line(runtime, role, text) {
  const part = { type: "text", text };
  const message = { role, content: [part] };
  switch (runtime) {
    case "codex": return { type: "response_item", payload: { type: "message", ...message } };
    case "pi": return { type: "message", message };
    case "grok": return { type: role, content: [part] };
    case "claude": return { type: role, message };
  }
}

function jsonl(rows) {
  return rows.map(row => JSON.stringify(row) + "\n").join("");
}

async function checkHistory(runtime, file) {
  const read = focused => paneTranscript("demo", runtime, id, focused);
  const shown = async () => texts((await read(true)).messages);
  const user = text => line(runtime, "user", text);
  const assistant = text => line(runtime, "assistant", text);
  const texts = messages => messages.map(message => message.text);
  const write = (...rows) => fs.writeFileSync(file, jsonl(rows));
  const append = (...rows) => fs.appendFileSync(file, jsonl(rows));
  const expect = async (active, removed = [], complete = true) => {
    const snapshot = await read();
    assert.ok(snapshot, runtime);
    assert.deepEqual(texts(snapshot.messages), active, runtime + " active");
    assert.deepEqual(texts(snapshot.removed), removed, runtime + " removed");
    assert.equal(snapshot.complete, complete, runtime + " complete");
    assert.equal(await read(), snapshot, "unchanged history reuses its snapshot");
    return snapshot;
  };
  assert.equal(await paneTranscript("demo", runtime, "../elsewhere"), null);
  write();
  assert.equal(await read(), null, "an empty file could be in the middle of a rewrite");
  write(user("old"));
  await expect(["old"]);
  const longer = "A replacement longer than the previous transcript";
  write(user(longer), assistant("answer"));
  await expect([longer, "answer"]);
  const toolOutput = { type: "tool", text: "z".repeat(8192) };
  write(user("AAA"), toolOutput);
  await expect(["AAA"]);
  write(user("BBB"), toolOutput, assistant("answer"));
  await expect(["BBB", "answer"]);
  fs.appendFileSync(file, '{"type":');
  await expect(["BBB", "answer"], [], false);
  fs.appendFileSync(file, "broken}\n");
  assert.equal(await read(), null, "invalid JSON cannot confirm a removal");
  write(user("keep"), assistant(123));
  assert.equal(await read(), null, "malformed messages cannot prove removal");
  write(...Array.from({ length: 130 }, (_, i) => user(String(i))));
  await expect(Array.from({ length: 120 }, (_, i) => String(i + 10)), [], false);
  append(assistant("tail"));
  assert.equal((await read()).complete, false, "append must remember omitted history");
  if (runtime === "claude" || runtime === "codex") {
    const codex = runtime === "codex";
    const event = (type, fields) => ({ type: "event_msg", payload: { type, ...fields } });
    const linked = (row, uuid, parentUuid) => ({ ...row, uuid, parentUuid });
    const progress = assistant("Checking");
    const final = text => {
      const row = assistant(text);
      if (codex) row.payload.phase = "final_answer";
      else row.message.stop_reason = "end_turn";
      return row;
    };
    const summary = { type: "system", subtype: "stop_hook_summary" };
    const start = codex ? [user("prompt"), progress] :
      [linked(user("prompt"), "u", null), linked(progress, "p", "u")];
    if (codex) progress.payload.phase = "commentary";
    else progress.message.stop_reason = "tool_use";
    const draft = linked(final("incomplete"), "a", "p");
    const feedback = codex ? [
      { type: "response_item", payload: { type: "message", role: "user", content: [
        { type: "input_text", text: '<hook_prompt hook_run_id="stop:1:example">retry</hook_prompt>' },
      ] } },
      event("item_completed", { item: { type: "HookPrompt", fragments: [{ hookRunId: "stop:1:example" }] } }),
    ] : [
      linked({ ...user("Stop hook feedback"), isMeta: true, rowSource: "hook" }, "m", "a"),
      linked({ type: "attachment", attachment: { type: "hook_blocking_error", hookEvent: "Stop" } }, "b", "m"),
      linked(summary, "s", "b"),
    ];
    const tool = codex
      ? { type: "response_item", payload: { type: "function_call", call_id: "check", name: "exec_command",
        arguments: JSON.stringify({ cmd: "npm test" }) } }
      : linked({ type: "assistant", message: { role: "assistant", content: [
        { type: "tool_use", id: "check", name: "Bash", input: { command: "npm test" } },
      ] } }, "call", "s");
    const result = codex
      ? { type: "response_item", payload: { type: "function_call_output", call_id: "check", output: "OK" } }
      : linked({ type: "user", message: { role: "user", content: [
        { type: "tool_result", tool_use_id: "check", content: "OK" },
      ] } }, "result", "call");
    const corrected = linked(final("complete"), "c", "result");
    const finished = codex ? event("task_complete", { last_agent_message: "complete" }) : linked(summary, "end", "c");
    const stream = [...start, draft, ...feedback, tool, result, corrected, finished];
    write(...start);
    const visible = ["prompt", "Checking"];
    assert.deepEqual(await shown(), visible);
    for (const row of stream.slice(start.length)) {
      append(row);
      if (row === draft || row === corrected) assert.equal((await read()).finalStatus, "pending");
      if (row === feedback.at(-1)) assert.equal((await read()).finalStatus, "retry");
      if (row === tool || row === result) {
        assert.deepEqual((await read()).turns[0].commands, [{ title: "npm test", failed: false }]);
      }
      if (row === finished) visible.push("complete");
      assert.deepEqual(await shown(), visible, runtime + " stream " + row.type);
    }
    write();
    assert.equal(await read(), null);
    write(...stream);
    assert.equal((await expect(visible)).finalStatus, "complete");
    write(...start, linked(final("complete"), "c", "p"), finished);
    await expect(visible);
    write(...start, draft);
    await expect(visible.slice(0, 2));
    const now = Date.now;
    try {
      Date.now = () => now() + 60_000;
      await expect([...visible.slice(0, 2), "incomplete"]);
      append(...feedback);
      await expect(visible.slice(0, 2));
    } finally { Date.now = now; }
    if (codex) {
      append(event("turn_aborted"));
      await expect(visible.slice(0, 2));
      append(event("thread_rolled_back", { num_turns: 1 }));
      assert.deepEqual((await read()).messages, [], "a hook prompt never consumes a rewind");
    } else {
      append(linked({ ...assistant("Failed"), isApiErrorMessage: true }, "error", "s"));
      await expect(["prompt", "Checking", "Failed"]);
      append(linked(assistant("different branch"), "new", "p"));
      assert.deepEqual(texts((await read()).messages), ["prompt", "Checking", "different branch"]);
    }
  }
  {
    const rows = [];
    const expected = [];
    const link = (row, key, parent) => runtime === "pi" ? { ...row, id: key, parentId: parent }
      : runtime === "claude" ? { ...row, uuid: key, parentUuid: parent } : row;
    for (let i = 0; i < 40; i++) {
      let parent = i ? "reply-" + (i - 1) : null;
      if (i === 25) {
        if (runtime === "claude") {
          rows.push(link({ type: "system", subtype: "compact_boundary", logicalParentUuid: parent }, "boundary", null),
            link({ ...user("hidden summary"), isCompactSummary: true }, "summary", "boundary"));
        } else if (runtime === "pi") rows.push(link({ type: "compaction", summary: "hidden summary" }, "summary", parent));
        else if (runtime === "grok") rows.push({ ...user("hidden summary"), synthetic_reason: "compaction" });
        else rows.push({ type: "compacted", payload: { message: "hidden summary" } });
        parent = "summary";
      }
      expected.push("Request " + i, "Reply " + i);
      rows.push(link(user("Request " + i), "request-" + i, parent), link(assistant("Reply " + i), "reply-" + i, "request-" + i));
    }
    write(...rows);
    assert.deepEqual(await shown(), expected, runtime + " restores both sides of compaction");
  }
  if (runtime === "codex") {
    write(user("First"), assistant("Answer"));
    await shown();
    append(assistant("New reply"));
    const canonical = fs.realpathSync(file);
    let stats = 0;
    beforeStat = path => {
      if (path === canonical && ++stats === 2) append(user("Another request"));
    };
    assert.deepEqual((await shown()).slice(-2), ["New reply", "Another request"],
      "an append during a read must not erase the visible transcript");
    beforeStat = undefined;
  }
  if (runtime === "pi" || runtime === "claude") {
    const link = (text, id, parent) => ({ ...user(text), ...(runtime === "pi" ? { id, parentId: parent } : { uuid: id, parentUuid: parent }) });
    write(link("original", "0", null),
      ...Array.from({ length: 1100 }, (_, i) => link("discarded", "old-" + i, "0")),
      ...Array.from({ length: 24 }, (_, i) => link(String(i), String(i + 1), String(i))));
    await expect(Array.from({ length: 24 }, (_, i) => String(i)), [], false);
  }
  if (runtime === "pi") {
    const reply = (text, stopReason) => {
      const row = assistant(text);
      row.message.stopReason = stopReason;
      return row;
    };
    write(user("brief"), reply("I will check.", "toolUse"), { type: "message", message: { role: "toolResult" } });
    assert.equal((await expect(["brief", "I will check."])).piFinal, false);
    for (const reason of ["aborted", "error", "length", "stop"]) {
      append(reply("", reason));
      assert.equal((await expect(["brief", "I will check."])).piFinal, false);
    }
    append(reply("Verified.", "stop"));
    assert.equal((await expect(["brief", "I will check.", "Verified."])).piFinal, true);
  }
  if (runtime === "grok") return;
  if (runtime === "claude" || runtime === "codex") {
    const data = "A".repeat(9 * 1024 * 1024);
    const photo = user("Large photo 🏔");
    if (runtime === "codex") {
      photo.payload.content.unshift({ type: "input_image", image_url: "data:image/png;base64," + data });
    } else {
      photo.message.content.unshift({ type: "image", source: { type: "base64", media_type: "image/png", data } });
    }
    write(user("Earlier"), photo, assistant("Result"));
    assert.deepEqual(await shown(), ["Earlier", runtime === "claude" ? "[Image #1]Large photo 🏔" : "Large photo 🏔", "Result"]);
    if (runtime === "codex") {
      append({ type: "event_msg", payload: { type: "thread_rolled_back", num_turns: 1 } });
      await expect(["Earlier"], ["Large photo 🏔", "Result"]);
    }
  }
  if (runtime !== "claude") {
    const header = session => runtime === "pi" ? { type: "session", id: session }
      : { type: "session_meta", payload: { id: session, source: "cli" } };
    write(header("other"), user("wrong session"));
    assert.equal(await read(), null);
    write(header(id));
    await expect([]);
  }
  const cold = async (snapshot) => {
    const second = path.join(path.dirname(file), "cold", path.basename(file));
    fs.mkdirSync(path.dirname(second));
    fs.copyFileSync(file, second);
    record.transcriptPath = second;
    assert.deepEqual(await read(), snapshot, "a cold read finds the same branch and dropped messages");
    record.transcriptPath = file;
  };
  if (runtime === "codex") {
    // The usual 4 MiB read would start inside these tools, hiding the
    // request even though the assistant is still working on it.
    const bulk = Array.from({ length: 520 }, () => toolOutput);
    write(user("older"), assistant("earlier result"), user("still working"), ...bulk, assistant("progress"));
    const partial = await read();
    assert.equal(partial.complete, false);
    assert.deepEqual(texts(partial.messages), ["progress"]);
    assert.deepEqual(await shown(), ["older", "earlier result", "still working", "progress"]);
    const recovered = await expect(["older", "earlier result", "still working", "progress"]);
    assert.equal(await paneTranscript("demo", runtime, id, true), recovered, "a second visible read uses the cache");
    append(assistant("next progress"));
    await expect(["older", "earlier result", "still working", "progress", "next progress"]);
    const rollback = num_turns => ({ type: "event_msg", payload: { type: "thread_rolled_back", num_turns } });
    const largeTool = jsonl([{ type: "tool", text: "z".repeat(1024 * 1024) }]);
    write(user("first"), assistant("answer"), user("discarded"));
    for (let i = 0; i < 25; i++) fs.appendFileSync(file, largeTool);
    append(rollback(1));
    assert.deepEqual(await shown(), ["first", "answer"],
      "a rollback across a sparse tail must reach the prior conversation");
    append(...Array.from({ length: 24 }, (_, i) => user("continued " + i)));
    assert.deepEqual(await shown(), ["first", "answer", ...Array.from({ length: 24 }, (_, i) => "continued " + i)],
      "the visible history spans a gap larger than the focused read budget");
    const day = path.join(path.dirname(file), "pages", "sessions", "2026", "12", "13");
    fs.mkdirSync(day, { recursive: true });
    const original = path.join(day, path.basename(file));
    const meta = { type: "session_meta", payload: { id, source: "cli", history_mode: "paginated" }, ordinal: 0 };
    let prefix = jsonl([meta, { ...user("Original 🐈"), ordinal: 1 }, { ...assistant("Original reply"), ordinal: 2 }]);
    fs.writeFileSync(original, prefix + jsonl([{ ...user("Rewound"), ordinal: 3 }]));
    let thread_id = id;
    for (let ordinal = 3; ordinal < 14; ordinal++) {
      const history_base = { thread_id, end_byte_offset: Buffer.byteLength(prefix), end_ordinal_exclusive: ordinal };
      prefix = jsonl([{ ...meta, payload: { ...meta.payload, history_base }, ordinal }]);
      thread_id = "00000000-0000-4000-8000-" + String(ordinal).padStart(12, "0");
      record.transcriptPath = original.replace(".jsonl", "_" + thread_id + ".jsonl");
      fs.writeFileSync(record.transcriptPath, prefix);
    }
    assert.deepEqual(await shown(), ["Original 🐈", "Original reply"],
      "a cold open can follow over eight empty continuations without leaking a rewound message");
    fs.appendFileSync(record.transcriptPath, jsonl(Array.from({ length: 24 }, (_, i) => user("continued " + i))));
    assert.deepEqual(await shown(), ["Original 🐈", "Original reply", ...Array.from({ length: 24 }, (_, i) => "continued " + i)]);
    fs.writeFileSync(original, jsonl([{ ...meta, payload: { ...meta.payload, id: "another" } }]));
    for (let i = 0; i < 5; i++) fs.appendFileSync(original, largeTool);
    fs.appendFileSync(original, jsonl([{ ...user("Wrong owner"), ordinal: 6 }]));
    const history_base = { thread_id: id, end_byte_offset: fs.statSync(original).size, end_ordinal_exclusive: 7 };
    fs.writeFileSync(record.transcriptPath, jsonl([{ ...meta, payload: { ...meta.payload, history_base }, ordinal: 7 }]));
    assert.deepEqual(await shown(), [], "an ancestor header must match even when the tail starts after it");
    record.transcriptPath = file;
    write(user("keep"), assistant("kept"), user("first"), assistant("progress"), assistant("done"),
      user("second"), { type: "event_msg", payload: { type: "user_message", message: "second" } });
    await expect(["keep", "kept", "first", "progress", "done", "second"]);
    append(rollback(2), user("replacement"));
    const removed = ["first", "progress", "done", "second"];
    await cold(await expect(["keep", "kept", "replacement"], removed));
    append(rollback(1));
    await expect(["keep", "kept"], [...removed, "replacement"]);
    append(rollback(1));
    await expect([], ["keep", "kept", ...removed, "replacement"]);
    append(rollback(-1));
    assert.equal(await read(), null, "bad turn count");
    const image = { type: "message", role: "user", content: [{ type: "input_image" }] };
    write(user("keep"), { type: "response_item", payload: image }, assistant("image answer"));
    append(rollback(1));
    await expect(["keep"], ["[Image #1]", "image answer"]);
    const photo = { ...image, content: [
      { type: "input_text", text: '<image name=[Image #1] path="/tmp/fake-home/demo.png">' },
      { type: "input_image" }, { type: "input_text", text: "</image>" },
      { type: "input_text", text: "[Image #1] Check the caption" },
    ] };
    write({ type: "response_item", payload: photo });
    const [caption] = (await read()).messages;
    assert.equal(caption.text.trim(), "[Image #1] Check the caption");
    return;
  }
  const linked = (row, key, parent) => runtime === "pi" ? { ...row, id: key, parentId: parent }
    : { ...row, uuid: key, parentUuid: parent };
  const tool = runtime === "pi" ? { type: "model_change" }
    : { type: "user", message: { role: "user", content: [{ type: "tool_result" }] } };
  write(linked(user("keep"), "a", null), linked(assistant("kept"), "b", "a"), linked(tool, "tool", "b"),
    linked(user("old prompt"), "c", "tool"), linked(assistant("old answer"), "d", "c"));
  if (runtime === "claude") {
    append(linked({ ...assistant("side task"), isSidechain: true }, "side", "a"),
      linked({ type: "system", subtype: "turn_duration" }, "meta", null));
  }
  await expect(["keep", "kept", "old prompt", "old answer"]);
  append(linked(user("new prompt"), "e", "tool"), linked(assistant("new answer"), "f", "e"));
  await cold(await expect(["keep", "kept", "new prompt", "new answer"], ["old prompt", "old answer"]));
  append(linked(user("resumed"), "g", "d"));
  await expect(["keep", "kept", "old prompt", "old answer", "resumed"], ["new prompt", "new answer"]);
  append(linked(user("restart"), "h", null));
  await expect(["restart"], ["keep", "kept", "old prompt", "old answer", "new prompt", "new answer", "resumed"]);
  append(linked(user("orphan"), "i", "unknown"));
  await expect(["orphan"], [], false);
}

// The reply must land in an empty prompt, never in a menu or a draft.
async function checkPrompt(runtime, send) {
  const rule = "─".repeat(100);
  const paint = async (content, footer = "  ? for shortcuts") => {
    const glyph = runtime === "claude" ? "❯ " : "› ";
    const rows = [rule, glyph + content, rule, footer];
    painted = "\x1b[?1049h\x1b[2J" + rows.map((row, i) => "\x1b[" + (21 + i) + ";1H" + row).join("") + "\x1b[22;3H";
    if (runtime !== "codex") return;
    screen.write(painted);
    await screen.settled();
  };
  if (runtime === "codex") screen = new compiled.exports.CodexTerminalScreen(100, 24);
  try {
    await paint("");
    assert.equal(await send("hello"), null, runtime + " empty prompt");
    assert.equal(writes.length, 1);
    writes.length = 0;
    await paint("half a thought");
    assert.match(await send("hello"), /draft at the prompt/);
    await paint("[Image #1]");
    assert.match(await send("hello"), /still holds an image/);
    await paint("1. Default", "  ↑/↓ to navigate · enter to save · esc to cancel");
    assert.match(await send("hello"), /menu is open/);
    assert.deepEqual(writes, []);
  } finally {
    painted = null;
    screen?.dispose();
    screen = null;
  }
}

async function check() {
  for (const runtime of ["claude", "codex", "pi", "grok", "antigravity"]) {
    const target = { paneId: "demo", runtime, sessionId: id };
    state.runtime = runtime;
    command = runtime === "antigravity" ? "agy" : runtime;
    agy = [id];
    grok = [id];
    const store = path.join(dir, runtime);
    fs.mkdirSync(store);
    const file = runtime === "grok" ? path.join(dir, id, "chat_history.jsonl")
      : path.join(store, ({ claude: "", codex: "rollout-date-", pi: "time_" })[runtime] + id + ".jsonl");
    record = runtime === "antigravity" || runtime === "grok" ? null : { runtime, sessionId: id, active: true, transcriptPath: file };
    children = [{ id: "as-child", runtime: "pi", status: "needs_you" }];
    assert.equal((await readPaneChildren(target))[0].id, "as-child", runtime + " can be a parent");
    const gone = (id, rest) => ({ id, runtime: "codex", model: "m", title: id, status: "closed", promptAt: 1, closedAt: 5, turnEndedAt: null, chat: {}, ...rest });
    ended = [gone("as-child", { status: "needs_you", closedAt: null }), gone("as-old"), gone("as-new", { status: "finished", turnEndedAt: 9, stopped: true }), gone("as-lost", { status: "working", closedAt: null })];
    runs = runtime === "claude" ? [{ id: "x", title: "Docs", state: "done", at: 7 }] : [];
    assert.deepEqual((await readPaneChildren({ ...target, summaries: true })).map(row => row.id).filter(row => row !== "native-agent-1"),
      ["as-child", "as-new", ...(runs.length ? ["native-x"] : []), "as-old"], "those that ended follow, newest first");
    children = [];
    const past = (await readPaneChildren(target)).filter(row => row.id !== "native-agent-1");
    assert.deepEqual(past.map(row => [row.id, row.status, !!row.panel, !!row.stopped, row.endedAt]), [["as-new", "finished", true, true, 9], ["as-old", "closed", true, false, 5]]);
    ended = [];
    runs = [];
    children = [{ id: "as-child", runtime: "pi", status: "needs_you" }];
    if (!record) {
      assert.equal((await readPaneChildren({ ...target, sessionId: null }))[0].id, "as-child");
      assert.deepEqual(await readPaneChildren({ ...target, sessionId: "other" }), []);
      children = [{ id: "as-child", runtime, paneId: "delegated", status: "working" }];
      closed = null;
      assert.deepEqual(await readPaneChildren(target), [], "a reused tab is no longer the same child");
      assert.equal(closed, "delegated");
    }
    children = [];
    if (runtime !== "antigravity") {
      const read = async (session = id) => (await paneTranscript("demo", runtime, session, true))?.messages;
      if (runtime === "grok") fs.mkdirSync(path.dirname(file));
      const user = JSON.stringify(line(runtime, "user", prompt));
      const assistant = JSON.stringify(line(runtime, "assistant", reply));
      fs.writeFileSync(file, user + '\n{"type":"tool","text":"hidden"}\n' + assistant.slice(0, 10));
      assert.deepEqual((await read()).map(m => m.text), [prompt], runtime);
      fs.appendFileSync(file, assistant.slice(10) + "\n");
      const shown = await read();
      assert.deepEqual(shown.map(m => [m.role, m.text]), [["user", prompt], ["assistant", reply]]);
      if (runtime === "grok") {
        spawnCwd = null;
        assert.equal(await read(), undefined, "no PTY names the session folder");
        spawnCwd = dir;
      }
      if (runtime === "codex") {
        tasks = [{ pid: 50, parentPid: 40, startedAt: "Mon Dec 14 12:00:00 2026",
          command: "python3 /bin/claude-bare --model fable --effort high" }];
        rollout = record;
        assert.equal((await readPaneChildren(target)).length, 1, "idle sessions skip the process tree");
        state.state = "working";
        const active = await readPaneChildren(target);
        assert.deepEqual(active.map(row => row.runtime), ["codex", "claude"]);
        assert.deepEqual([active[1].model, active[1].effort], ["fable", "high"]);
        rollout = { sessionId: "other" };
        assert.deepEqual((await readPaneChildren(target)).map(row => row.runtime), ["codex"], "a different rollout cannot adopt the command");
        state.state = "idle";
        rollout = null;
        tasks = [];
        taskHints = [{ kind: "agent", id: "agent-1", label: "review", model: "gpt-6.1-sol high" }];
        assert.deepEqual((await readPaneChildren(target)).map(row => [row.status, row.model, row.effort]), [["working", "gpt-6.1-sol", "high"]], "one row for the active agent");
        taskHints = [];
        assert.deepEqual((await readPaneChildren(target)).map(row => row.status), ["available"], "finished but still loaded");
        closedCodexId = "agent-1";
        assert.deepEqual(await readPaneChildren(target), [], "a closed thread cannot return as available while its file stays open");
        closedCodexId = undefined;
      }
      if (runtime === "claude") {
        children = [{ id: "as-test", status: "working" }];
        assert.equal((await readPaneChildren(target))[0].status, "working");
        children = [{ id: "as-test", status: "finished" }];
        taskHints = [{ kind: "shell", id: "other" }, { id: "agent-1", kind: "agent", label: "Review parser" }];
        const roster = await readPaneChildren(target);
        assert.equal(roster.length, 2);
        assert.equal(roster[0].status, "finished", "an idle tab still exists");
        assert.equal(roster[1].title, "Review parser");
        record.restoreOnBoot = true;
        assert.deepEqual(await readPaneChildren(target), [], "a stale restore pointer is not a parent");
        record.restoreOnBoot = false;
        assert.deepEqual(await readPaneChildren({ ...target, sessionId: "switched" }), []);
        group = 10;
        assert.deepEqual(await readPaneChildren(target), [], "the agent is no longer in front");
        group = 20;
        taskHints = [];
        children = [];
      }
      assert.equal(await read("different"), undefined);
      assert.equal(await read("../elsewhere"), undefined);
      fs.writeFileSync(file, user + "\n");
      assert.equal((await read()).length, 1, "truncation drops the older tail");
      await checkHistory(runtime, file);
      if (runtime === "claude") {
        fs.writeFileSync(file, JSON.stringify({ type: "tool", text: "z".repeat(5 * 1024 * 1024) }) + "\n" + assistant + "\n");
        assert.deepEqual((await read()).map(m => m.text), [reply],
          "the first complete answer survives a seek into an oversized tool event");
        assert.equal((await paneTranscript("demo", runtime, id)).complete, false, "a seek is never a full transcript");
      }
    }
    const send = text => replyToPaneAgent(target, text);
    assert.equal(await send("hello\r\nworld\x1b[201~\x03"), null, runtime);
    assert.deepEqual(userInput.pop(), writes.at(-1), "Catch-up must recognize the reply as typed by the user");
    assert.deepEqual(writes.pop(), ["demo", "\x1b[200~hello\nworld[201~\x1b[201~\r"]);
    for (const text of ["", "  ", "x".repeat(32_001), null]) assert.match(await send(text), /between 1 and 32,000/);
    for (const text of ["/clear", " !rm file"]) assert.match(await send(text), /commands in the terminal/);
    assert.ok(await replyToPaneAgent({ ...target, sessionId: "../elsewhere" }, "hello"));
    const twice = await Promise.all([send("one"), send("two")]);
    assert.deepEqual(twice, [null, "A message is already on its way."]);
    assert.equal(writes.length, 1);
    writes.length = 0;
    state.state = "working";
    assert.match(await send("hello"), /Wait for the agent to finish/);
    state.state = "idle";
    change = () => { input++; };
    assert.ok(await send("hello"), "the user started typing during the check");
    change = () => {};
    chip = "launching";
    assert.equal(await send("hello"), null, "a restored agent is ready before its first message");
    assert.equal(writes.length, 1);
    writes.length = 0;
    chip = null;
    assert.deepEqual(writes, []);
    if (runtime === "claude" || runtime === "codex") await checkPrompt(runtime, send);
    const news = { runtime: "codex", result: false, count: 1 };
    let told = 0;
    const inbox = { news: () => news, notifyIdle: (_pane, _address, notify) => { notify(news); return true; }, told: () => { told++; } };
    const peer = { ...target, process: "20@1000", conversationId: id, lastInput: 12 };
    const wake = () => wakeInboxRecipient(inbox, peer, "in-test");
    Object.assign(state, { chipState: "idle", lastUserInputAt: 12, lastSubmitAt: 12 });
    const previousRollout = rollout;
    if (runtime === "codex") {
      assert.ok(await wake(), "cannot verify the active rollout");
      rollout = record;
    }
    state.lastComposerEditAt = 30;
    assert.ok(await wake(), "leave terminal drafts alone");
    state.lastComposerEditAt = 0;
    state.screenDialog = true;
    assert.ok(await wake(), "do not submit into an approval dialog");
    state.screenDialog = false;
    change = () => { input++; };
    assert.ok(await wake(), "the user started typing during the check");
    change = () => {};
    assert.deepEqual(writes, []);
    assert.equal(await wake(), null, runtime + " accepts idle notice");
    const notice = userInput.pop();
    assert.equal(notice[1], undefined, "a notice is not a user reply");
    assert.match(notice[2], /^Studio inbox: Codex left you a message\./);
    assert.equal(notice[4], true, "a notice is marked as Studio's own");
    assert.deepEqual(writes.pop(), ["demo", "\x1b[200~" + notice[2] + "\x1b[201~\r"]);
    Object.assign(state, { chipState: "background", backgroundRunning: 1, scheduledWork: "a wake-up" });
    assert.equal(await wake(), null, "work left running does not hold an idle prompt");
    Object.assign(state, { chipState: "idle", backgroundRunning: 0, scheduledWork: null });
    writes.pop();
    userInput.pop();
    // Claude Code takes a notice as a hook's, so a draft or a turn does not hold it.
    const mailbox = [];
    const leave = outcome => ({ mailbox: async (_pane, text) => { mailbox.push(text); return outcome; } });
    state.lastComposerEditAt = 30;
    for (const outcome of ["taken", "unsure", "not-ready"]) {
      const refused = await wakeInboxRecipient(inbox, peer, "in-test", leave(outcome));
      assert.equal(refused === null, runtime === "claude" && outcome !== "not-ready", runtime + " " + outcome);
    }
    assert.deepEqual([mailbox.length, told], runtime === "claude" ? [3, 2] : [0, 0]);
    for (const text of mailbox) assert.match(text, /the user did not type it.*Studio inbox: /);
    state.lastComposerEditAt = 0;
    assert.deepEqual(writes, [], "nothing was typed over the draft");
    state.state = "working";
    assert.ok(await wake(), "busy turns are left alone");
    rollout = previousRollout;
    state.state = "idle";
    state.state = "blocked";
    assert.ok(await send("hello"));
    state.state = "idle";
    state.lastComposerEditAt = 30;
    state.lastSubmitAt = 12;
    assert.ok(await send("hello"));
    state.lastComposerEditAt = 0;
    for (group of [10, 21, null]) assert.ok(await send("hello"), "shell, different foreground job or no evidence");
    group = 20;
    change = () => { shell.generationId = "second"; };
    assert.ok(await send("hello"), "replaced PTY during the probe");
    change = () => {};
    shell.generationId = "first";
    record = { runtime, sessionId: "new", active: true };
    agy = ["new"];
    assert.ok(await send("hello"));
    command = "node something-else.js " + runtime;
    record.sessionId = id;
    agy = [id];
    assert.ok(await send("hello"));
    assert.deepEqual(writes, [], "refused delivery must never write bytes");
  }
  await checkRewind();
}

async function checkRewind() {
  const runtime = "codex";
  const target = { paneId: "demo", runtime, sessionId: id };
  command = state.runtime = runtime;
  const day = path.join(dir, runtime, "sessions", "2026", "12", "13");
  fs.mkdirSync(day, { recursive: true });
  const file = path.join(day, "rollout-2026-12-13T10-00-00-" + id + ".jsonl");
  const segment = file.replace(".jsonl", "_00000000-0000-4000-8000-000000000002.jsonl");
  const header = { type: "session_meta", payload: { id, source: "cli", history_mode: "paginated" }, ordinal: 0 };
  const prefix = jsonl([header, { ...line(runtime, "user", "keep 🐈"), ordinal: 1 },
    { ...line(runtime, "assistant", "first reply"), ordinal: 2 }]);
  const prompt = "Check it\nand confirm";
  const original = prefix + jsonl([{ ...line(runtime, "user", prompt), ordinal: 3 },
    { ...line(runtime, "assistant", "second reply"), ordinal: 4 }]);
  const history_base = { thread_id: id, end_byte_offset: Buffer.byteLength(prefix), end_ordinal_exclusive: 3 };
  const branch = jsonl([{ ...header, ordinal: 3, payload: { ...header.payload, history_base } }]);
  fs.writeFileSync(file, original);
  fs.writeFileSync(segment, branch);
  record = { ...target, active: true, transcriptPath: file };
  rollout = { sessionId: id, transcriptPath: file };
  screen = new compiled.exports.CodexTerminalScreen(100, 20);
  const rule = "─".repeat(100);
  const placeholder = "\x1b[2mAsk Codex to do anything\x1b[0m";
  const picker = "Browsing transcript · ↑↓/jk scroll · ←→/hl prompts · ^t details · ↵ rewind · esc back";
  function paint(mode, text = "Check it", shaded = false) {
    const selected = mode === "selected";
    const draft = mode === "reverted";
    const history = draft ? "• Conversation reverted to this point. File changes are unchanged."
      : "\x1b[2m› \x1b[0m" + (selected ? "\x1b[7m" : "") + text + "\r\n  and confirm\x1b[0m";
    const body = draft ? "› " + text + "\r\n  and confirm" : (selected ? "\x1b[2m" : "") + "› " + placeholder;
    const shade = row => "\x1b[48;2;30;30;30m" + row.replace("\x1b[0m", "") +
      " ".repeat(100 - row.replace(/\x1b\[\d+m/g, "").length) + "\x1b[0m";
    const box = shaded ? ["", ...body.split("\r\n"), ""].map(shade) : [rule, body, rule];
    screen.write("\x1b[?1049h\x1b[H\x1b[2J" + history + "\x1b[" + (draft ? 15 : 16) + ";1H" +
      [...box, "  GPT-6.2-Sol default · ~", selected ? picker : "  ? for shortcuts"].join("\r\n") +
      (selected ? "" : draft ? "\x1b[17;14H" : "\x1b[17;3H"));
  }
  async function reset() {
    paint("idle");
    await screen.settled();
  }
  try {
    const together = await Promise.all([paneTranscript("demo", runtime, id), paneTranscript("demo", runtime, id)]);
    assert.ok(together[0]);
    assert.equal(together[0], together[1], "two readers share the same cold history read");
    await reset();
    for (const fault of ["other session", "same path", "different profile", "different screen", "none"]) {
      paint("selected");
      await screen.settled();
      const observed = screen;
      const before = record;
      const updated = compiled.exports.followTerminalRewind(record, screen);
      rollout = { sessionId: fault === "other session" ? "another" : id, transcriptPath: fault === "same path" ? file : segment };
      if (fault === "different profile") record = { ...before, nativeCodexProfileId: "other" };
      if (fault === "different screen") screen = null;
      observed.write("\x1b[?25l");
      await observed.settled();
      assert.equal(record.transcriptPath, file, "the native picker has not confirmed the change");
      screen = observed;
      paint("reverted", "An earlier selection", true);
      if (fault === "different screen") screen = null;
      assert.equal(await updated, fault === "none", fault);
      screen = observed;
      assert.equal(record.transcriptPath, fault === "none" ? segment : file, fault);
      if (fault === "none") {
        assert.deepEqual((await paneTranscript("demo", runtime, id, true)).messages.map(m => m.text), ["keep 🐈", "first reply"]);
      }
      assert.deepEqual(writes, [], "observing Terminal never types a key");
      record = before;
      rollout = { sessionId: id, transcriptPath: file };
      await reset();
    }
    record.transcriptPath = segment;
    const snapshot = await paneTranscript("demo", runtime, id);
    assert.deepEqual(snapshot.messages.map(m => m.text), ["keep 🐈", "first reply"]);
    assert.ok(snapshot.complete);
    assert.equal(fs.readFileSync(file, "utf8"), original);
    assert.equal(fs.readFileSync(segment, "utf8"), branch);
    fs.appendFileSync(segment, jsonl([line(runtime, "user", "replacement")]));
    assert.deepEqual((await paneTranscript("demo", runtime, id, true)).messages.map(m => m.text), ["keep 🐈", "first reply", "replacement"]);
    fs.writeFileSync(segment, branch.replace('"end_ordinal_exclusive":3', '"end_ordinal_exclusive":4'));
    assert.equal((await paneTranscript("demo", runtime, id)).complete, false, "mismatched parent cannot prove removal");
  } finally {
    screen.dispose();
  }
}

check().finally(() => fs.rmSync(dir, { recursive: true, force: true }));

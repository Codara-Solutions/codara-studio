const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const esbuild = require("esbuild");

const root = path.join(__dirname, "..");
// The session lookup resolves symlinks, including /var on macOS.
const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "studio-pane-chat-")));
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
let onKey = () => {};
let agy;
let grok;
let agyIdle = true;
let onExit;
let spawnCwd = dir;
let children = [];
let tasks = [];
let closed = null;
const writes = [];
const userInput = [];
let shadowed;
let beforeStat;
const mocks = {
  "node:fs/promises": { ...fs.promises, stat: async file => { beforeStat?.(file); return fs.promises.stat(file); } },
  "./pane-chat-discovery": { paneChatCommandCollision: async (_, text) => text.split(" ")[0] === shadowed },
  "./pty-manager": {
    readTailChunks: () => [], tap: () => () => {},
    sessionDimensions: () => ({ cols: 100, rows: 24 }),
    sessionCwd: () => spawnCwd,
    hibernationSessionInfo: () => ({ ...shell }),
    inputRevision: () => input,
    nativeGrokProfileId: () => undefined,
    onExit: (_, handler) => { onExit = handler; return () => { onExit = null; }; },
    write: (...args) => { input++; writes.push(args); onKey(args[1]); },
  },
  "./terminal-agent-notify": {
    terminalAgentTaskHints: () => taskHints,
    codexAgentClosed: (pane, path, agent) => pane === "demo" && path === record.transcriptPath && agent === closedCodexId,
    terminalPanePlacement: () => ({ workspaceId: "workspace", tabId: "tab" }),
    terminalAgentHibernationEvidence: () => state, terminalAgentSessionLive: () => ({ ...state, state: chip || state.state }),
    noteTerminalUserInput: (...args) => userInput.push(args), prepareTerminalAgentComposer: async () => {},
    codexRewindScreen: () => screen, noteCodexRewindTransferred: () => { state.lastComposerEditAt = 0; },
  },
  "./agent-session-registry": { latestSessionStart: () => record, recordSessionStart: next => { record = next; } },
  "./session-inbox-live": { inboxPanes: ([paneId]) => [{ paneId, runtime: state.runtime, conversationId: id, workspaceId: "workspace" }] },
  "./agent-session-store": {
    agentSessions: () => ({ hasRelations: () => true, bindAntigravity: () => {}, parentOf: () => null,
      get: () => ({ nativeSessionId: "previous", paneId: "delegated" }), notePaneClosed: pane => { closed = pane; },
      childrenFor: (parent, workspace) => {
      assert.deepEqual(parent, { paneId: "demo", runtime: state.runtime, sessionId: id });
      assert.equal(workspace, "workspace");
      return [...children];
    } }),
  },
  "./codex-session-tracker": {
    openRollouts: async () => new Map(daemon ? [] : [[20, ["live"]]]),
    sessionFromOpenRollouts: async () => rollout,
    openCodexChildren: () => [{ id: "agent-1", name: "review" }],
  },
  "./antigravity-usage": {
    antigravityUsage: conversation => {
      assert.equal(conversation, id);
      return { usageScope: "request", inputTokens: 32, outputTokens: 11 };
    },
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
  stdin: { contents: 'export * from "./pane-chat"; export * from "../shared/pane-chat-commands"; export * from "../shared/pane-chat"; export * from "./pane-chat-messages"; export * from "./codex-terminal-screen"; export * from "./codex-rewind";', resolveDir: path.join(root, "src/main") },
  write: false, platform: "node", format: "cjs", bundle: true, external: [...Object.keys(mocks), "@xterm/headless"],
  supported: { "dynamic-import": false },
  alias: { "@shared": path.join(root, "src/shared") },
});
const compiled = { exports: {} };
new Function("module", "require", "process", outputFiles[0].text)(
  compiled, (name) => mocks[name] ?? require(name), { ...process, platform: "darwin" },
);
const { readPaneChildren, readPaneChat, actOnPaneChat, paneChatMessages, paneTranscript } = compiled.exports;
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

function longChat() {
  return Array.from({ length: 1000 }, (_, i) => [
    line("codex", "user", "Review proposal " + i),
    line("codex", "assistant", "## Reply " + i + "\n\n**Result** looks good.\n\n- Checked paths\n- Tested changes"),
  ]).flat();
}

async function checkHistory(runtime, file) {
  const read = () => paneTranscript("demo", runtime, id);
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
    assert.equal(await paneChatMessages("demo", runtime, id), snapshot.messages, "Chat uses the same revision");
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
  const target = { paneId: "demo", sessionId: id, runtime, incremental: true };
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
    let view = await readPaneChat(target);
    const visible = ["prompt", "Checking"];
    assert.deepEqual(texts(view.messages), visible);
    for (const row of stream.slice(start.length)) {
      append(row);
      const delta = await readPaneChat({ ...target, revision: view.revision });
      view = compiled.exports.mergePaneChat(view, delta);
      if (row === draft || row === corrected) assert.equal((await read()).finalStatus, "pending");
      if (row === feedback.at(-1)) assert.equal((await read()).finalStatus, "retry");
      if (row === tool || row === result) {
        assert.equal(view.turns[0].steps[0].status, row === tool ? "running" : "done");
        assert.equal(view.turns[0].steps[0].after, 1);
      }
      if (row === finished) visible.push("complete");
      assert.deepEqual(texts(view.messages), visible, runtime + " stream " + row.type);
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
  const allPages = async () => {
    let page = await readPaneChat(target);
    const all = texts(page.messages);
    const visited = new Set();
    while (page.earlier) {
      assert.ok(!visited.has(page.earlier), "each page moves back");
      visited.add(page.earlier);
      page = await readPaneChat({ ...target, revision: page.revision, before: page.earlier });
      assert.ok(page.messages.length, runtime + " earlier message");
      all.unshift(...texts(page.messages));
    }
    return all;
  };
  {
    const rows = [];
    const expected = [];
    const link = (row, key, parent) => runtime === "pi" ? { ...row, id: key, parentId: parent }
      : runtime === "claude" ? { ...row, uuid: key, parentUuid: parent } : row;
    for (let i = 0; i < 80; i++) {
      let parent = i ? "reply-" + (i - 1) : null;
      if (i === 55) {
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
    assert.deepEqual(await allPages(), expected, runtime + " restores both sides of compaction");
  }
  if (runtime === "codex") {
    const rows = longChat();
    write(...rows);
    const live = await readPaneChat(target);
    assert.equal(live.messages.length, 24);
    const page = { ...target, revision: live.revision };
    const { mergePaneChat } = compiled.exports;
    assert.equal(mergePaneChat(live, await readPaneChat(page)), live, "a warm switch reuses the visible messages");
    const second = await readPaneChat({ ...page, before: live.earlier });
    const third = await readPaneChat({ ...page, before: second.earlier });
    const all = texts(live.messages);
    let before = live.earlier;
    while (before && all.length < rows.length) {
      const earlier = await readPaneChat({ ...page, before });
      assert.equal(earlier.revision, page.revision);
      assert.ok(earlier.messages.length && earlier.messages.length <= 24);
      all.unshift(...texts(earlier.messages));
      before = earlier.earlier;
    }
    assert.equal(before, undefined, "the first turn ends the walk");
    assert.deepEqual(all, rows.map(row => row.payload.content[0].text), "every turn exactly once, beyond the cache");
    append(user("Follow up"));
    const delta = await readPaneChat(page);
    assert.deepEqual(texts(delta.messages), ["Follow up"]);
    assert.deepEqual(texts(mergePaneChat(live, delta).messages), texts((await readPaneChat(target)).messages));
    assert.deepEqual((await readPaneChat({ ...page, before: live.earlier })).messages, [], "old cursors expire");
    const browse = before => readPaneChat({ ...target, revision: delta.revision, before });
    assert.deepEqual((await browse(live.earlier)).messages, second.messages, "a sliding tail keeps the same boundary");
    assert.deepEqual((await browse(second.earlier)).messages, third.messages, "browsing can continue across a verified append");
    const cursor = (await readPaneChat(target)).earlier;
    append({ type: "event_msg", payload: { type: "token_count" } });
    const update = await readPaneChat(target);
    assert.equal(update.earlier, cursor, "tool traffic cannot evict browsed pages by allocating duplicate cursors");
    append({ type: "event_msg", payload: { type: "thread_rolled_back", num_turns: 2 } }, user("Replacement"));
    const rewound = await readPaneChat({ ...target, revision: delta.revision });
    assert.deepEqual((await readPaneChat({ ...target, revision: rewound.revision, before: second.earlier })).messages,
      [], "a rollback cannot reuse an old cursor");
    append(assistant("New reply"));
    const canonical = fs.realpathSync(file);
    let stats = 0;
    beforeStat = path => {
      if (path === canonical && ++stats === 2) append(user("Another request"));
    };
    const refreshed = await readPaneChat(target);
    beforeStat = undefined;
    assert.deepEqual(texts(refreshed.messages.slice(-2)), ["New reply", "Another request"],
      "an append during a read must not erase the visible transcript");
    write(user("Replacement"), assistant("New branch"));
    const replacement = await readPaneChat({ ...target, revision: delta.revision });
    assert.equal(replacement.reuse, undefined);
    assert.deepEqual(texts(mergePaneChat(delta, replacement).messages), ["Replacement", "New branch"]);
  }
  if (runtime === "pi" || runtime === "claude") {
    const link = (text, id, parent) => ({ ...user(text), ...(runtime === "pi" ? { id, parentId: parent } : { uuid: id, parentUuid: parent }) });
    write(link("original 🐈", "0", null), link("discarded", "x", "0"),
      ...Array.from({ length: 120 }, (_, i) => link(String(i), String(i + 1), String(i))));
    const live = await readPaneChat(target);
    let earlier = live;
    for (let i = 0; i < 5; i++) {
      earlier = await readPaneChat({ ...target, revision: live.revision, before: earlier.earlier });
      assert.ok(!texts(earlier.messages).includes("discarded"), "a page boundary must not resurrect an abandoned branch");
    }
    assert.deepEqual(texts(earlier.messages), ["original 🐈"]);
    assert.equal(earlier.earlier, undefined);
    write(link("original", "0", null),
      ...Array.from({ length: 1100 }, (_, i) => link("discarded", "old-" + i, "0")),
      ...Array.from({ length: 24 }, (_, i) => link(String(i), String(i + 1), String(i))));
    assert.deepEqual(await allPages(), ["original", ...Array.from({ length: 24 }, (_, i) => String(i))],
      "the active parent can precede more abandoned rows than fit in the cache");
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
    assert.deepEqual(texts(await paneChatMessages("demo", runtime, id)), ["Earlier", runtime === "claude" ? "[Image #1]Large photo 🏔" : "Large photo 🏔", "Result"]);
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
    assert.deepEqual(texts(await paneChatMessages("demo", runtime, id)), ["older", "earlier result", "still working", "progress"]);
    const recovered = await expect(["older", "earlier result", "still working", "progress"]);
    assert.equal(await paneTranscript("demo", runtime, id, true), recovered, "a second visible read uses the cache");
    append(assistant("next progress"));
    await expect(["older", "earlier result", "still working", "progress", "next progress"]);
    const rollback = num_turns => ({ type: "event_msg", payload: { type: "thread_rolled_back", num_turns } });
    const largeTool = jsonl([{ type: "tool", text: "z".repeat(1024 * 1024) }]);
    write(user("first"), assistant("answer"), user("discarded"));
    for (let i = 0; i < 25; i++) fs.appendFileSync(file, largeTool);
    append(rollback(1));
    assert.deepEqual(texts((await readPaneChat(target)).messages), ["first", "answer"],
      "a rollback across a sparse tail must reach the prior conversation");
    append(...Array.from({ length: 24 }, (_, i) => user("continued " + i)));
    assert.deepEqual(await allPages(), ["first", "answer", ...Array.from({ length: 24 }, (_, i) => "continued " + i)],
      "older pages traverse a gap larger than the focused read budget");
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
    assert.deepEqual(await allPages(), ["Original 🐈", "Original reply"],
      "a cold open can follow over eight empty continuations without leaking a rewound message");
    fs.appendFileSync(record.transcriptPath, jsonl(Array.from({ length: 24 }, (_, i) => user("continued " + i))));
    assert.deepEqual(await allPages(), ["Original 🐈", "Original reply", ...Array.from({ length: 24 }, (_, i) => "continued " + i)]);
    fs.writeFileSync(original, jsonl([{ ...meta, payload: { ...meta.payload, id: "another" } }]));
    for (let i = 0; i < 5; i++) fs.appendFileSync(original, largeTool);
    fs.appendFileSync(original, jsonl([{ ...user("Wrong owner"), ordinal: 6 }]));
    const history_base = { thread_id: id, end_byte_offset: fs.statSync(original).size, end_ordinal_exclusive: 7 };
    fs.writeFileSync(record.transcriptPath, jsonl([{ ...meta, payload: { ...meta.payload, history_base }, ordinal: 7 }]));
    assert.deepEqual(await allPages(), [], "an ancestor header must match even when the tail starts after it");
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
    assert.equal((await read()).lastPromptHasImage, true);
    append(rollback(1));
    assert.equal((await expect(["keep"], ["[Image #1]", "image answer"])).lastPromptHasImage, false);
    const photo = { ...image, content: [
      { type: "input_text", text: '<image name=[Image #1] path="/tmp/fake-home/demo.png">' },
      { type: "input_image" }, { type: "input_text", text: "</image>" },
      { type: "input_text", text: "[Image #1] Check the caption" },
    ] };
    write({ type: "response_item", payload: photo });
    const [caption] = (await read()).messages;
    assert.equal(caption.text.trim(), "[Image #1] Check the caption");
    assert.equal((await read()).imagePromptText, "[Image #1] Check the caption");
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

async function checkImages(target, identity) {
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64");
  const send = (images, text = "") => actOnPaneChat({ ...target, identity, kind: "send", text, images });
  const temp = process.env.TMPDIR;
  const previousRollout = rollout;
  process.env.TMPDIR = dir;
  try {
    if (target.runtime === "codex") {
      const saved = record;
      record = null;
      const fresh = { ...target, sessionId: null };
      const first = { ...fresh, identity: (await readPaneChat(fresh)).identity, kind: "send", text: "", images: [png] };
      screen = new compiled.exports.CodexTerminalScreen(100, 20);
      screen.write("› Ask Codex to do anything\r\n  ? for shortcuts");
      await screen.settled();
      assert.match(await actOnPaneChat(first), /Wait for the Codex model/);
      assert.equal(writes.length, 0, "a shortcut-only composer accepts paths as plain text");
      screen.write("\r\x1b[Kgpt-5.4 default · ~/project");
      await screen.settled();
      assert.equal(await actOnPaneChat(first), null);
      const pathSent = writes.pop()[1].slice(6, -7);
      assert.deepEqual(fs.readFileSync(pathSent), png);
      assert.equal(path.dirname(path.dirname(pathSent)), dir);
      fs.rmSync(path.dirname(pathSent), { recursive: true, force: true });
      userInput.pop();
      screen.dispose();
      screen = null;
      record = saved;
      rollout = { sessionId: "switched" };
      assert.ok(await send([png]), "refuse images after a Codex session switch");
      rollout = { sessionId: id, transcriptPath: record.transcriptPath };
    }
    if (target.runtime === "grok") {
      grok = [id, "switched"];
      assert.ok(await send([png]), "a second Grok tab makes the destination ambiguous");
      grok = [id];
    }
    for (const bad of [[], ["/tmp/fake-home/file.png"], [png, new Uint8Array(2)], Array(13).fill(png)]) {
      assert.match(await send(bad, "caption"), /images/);
    }
    assert.ok(await send([png], "/model"), "never turn an image into a command");
    change = () => { input++; };
    assert.ok(await send([png]), "typing in Terminal prevents the paste and removes the private copies");
    change = () => {};
    assert.deepEqual(writes, []);
    assert.deepEqual(fs.readdirSync(dir).filter(name => name.startsWith("codara-chat-")), []);
    const markerText = "Here [Image #1] then [Image #2] and [Image #3] finally";
    const offsets = [1, 2, 3].map(i => markerText.indexOf("[Image #" + i + "]"));
    const ordered = imageOffsets => actOnPaneChat({ ...target, identity, kind: "send", text: markerText,
      images: [png, png, png], imageOffsets });
    assert.ok(await ordered([0, ...offsets.slice(1)]), "reject tampered attachment positions");
    assert.ok(await ordered(offsets.slice(1)), "reject a missing attachment");
    assert.equal(await ordered(offsets), null);
    const line = writes.pop()[1].replace(/\x1b\[(?:200|201)~/g, "");
    assert.ok(!line.includes("  "), "a caption already separated by spaces keeps its spacing");
    assert.match(line, /^Here .*?\/1\.png then .*?\/2\.png and .*?\/3\.png finally\r$/, target.runtime);
    userInput.pop();
    const staged = fs.readdirSync(dir).filter(name => /^codara-chat-[\w-]+$/.test(name));
    assert.equal(staged.length, 1);
    fs.rmSync(path.join(dir, staged[0]), { recursive: true, force: true });
    for (const text of ["", "caption with spaces"]) {
      assert.equal(await send([png, png], text), null);
      const data = writes.pop()[1];
      assert.deepEqual(userInput.pop(), ["demo", "\x1b[200~" + (text || "Image") + "\x1b[201~\r"]);
      const paths = [...data.matchAll(/\/[^\x1b\n]*?\/codara-chat-[\w-]+\/\d\.png/g)].map(match => match[0]);
      assert.equal(paths.length, 2);
      assert.notEqual(paths[0], paths[1]);
      for (const name of paths) {
        assert.deepEqual(fs.readFileSync(name), png);
        if (process.platform !== "win32") assert.equal(fs.statSync(name).mode & 0o077, 0);
      }
      const blocks = ["codex", "claude"].includes(target.runtime) ? [...paths, text].filter(Boolean)
        : [[text, ...paths].filter(Boolean).join("\n\n")];
      assert.equal(data, blocks.map(value => "\x1b[200~" + value + "\x1b[201~").join("") + "\r");
      const staged = path.dirname(paths[0]);
      assert.equal(path.dirname(staged), dir);
      fs.rmSync(staged, { recursive: true, force: true });
    }
  } finally {
    rollout = previousRollout;
    if (temp === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = temp;
  }
}

async function checkCommands(target, identity) {
  const { runtime } = target;
  const submit = text => actOnPaneChat({ ...target, identity, kind: "command", text });
  const send = text => actOnPaneChat({ ...target, identity, kind: "send", text });
  const effort = { codex: "/model", pi: "/thinking" }[runtime] ?? "/effort";
  assert.equal(compiled.exports.paneChatEffort(runtime), effort);
  const menu = compiled.exports.paneChatCommands(runtime).map(item => item.text);
  assert.equal(menu[0], "/model");
  assert.ok(menu.includes(effort));
  assert.equal(menu.includes("/effort"), effort === "/effort");
  const expectInput = (text, enter) => {
    assert.deepEqual(userInput.pop(), writes.at(-1), "the notifier sees the actual user input");
    assert.deepEqual(writes.pop(), ["demo", "\x1b[200~" + text + "\x1b[201~" + (enter ? "\r" : "")], runtime);
  };
  assert.equal(menu.at(-1), "/");
  assert.equal(await submit("/"), null);
  assert.deepEqual(writes.pop(), ["demo", "/"], "native typeahead gets one key without Enter");
  for (const text of [...menu.slice(0, -1), "/model fixture-model", "/model provider/model"]) {
    assert.ok(await send(text), "never deliver a command as a chat message");
    assert.equal(await submit(text), null);
    expectInput(text, true);
  }
  shadowed = "/model";
  assert.equal(await submit("/model demo"), null);
  expectInput("/model demo", false);
  shadowed = undefined;
  for (const text of ["/skill:review test", "/unknown", "/undo", "/rewind", "/compact", "/model /rewind"]) {
    assert.ok(await send(text));
    assert.equal(await submit(text), null);
    expectInput(text, false);
  }
  for (const text of ["/tmp/example.txt please", "Explain /model"]) {
    assert.ok(await submit(text));
    assert.equal(await send(text), null);
    expectInput(text, true);
  }
  for (const text of ["/model\r", "/model\nnext", "/model\x1b[201~", "/model\tother", "/mo\0del"]) {
    assert.ok(await submit(text));
  }
  for (const value of ["working", "blocked", "done"]) {
    state.state = value;
    assert.ok(await submit("/model"));
  }
  state.state = "idle";
  state.lastComposerEditAt = 30;
  state.lastSubmitAt = 12;
  assert.ok(await submit("/model"), "foreign draft");
  state.lastComposerEditAt = 0;
  change = () => { input++; };
  assert.ok(await submit("/model"), "a key during the foreground check cancels the command");
  change = () => {};
  assert.ok(await actOnPaneChat({ ...target, identity: "old", kind: "command", text: "/model" }));
  assert.deepEqual(writes, [], "refused commands never write");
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
    if (process.env.CODARA_PROFILE_PANE_CHAT === "1") {
      if (runtime !== "codex") continue;
      fs.writeFileSync(file, jsonl(longChat()));
      return require("./profile-pane-chat.cjs")(target, readPaneChat);
    }
    children = [{ id: "as-child", runtime: "pi", status: "needs_you" }];
    assert.equal((await readPaneChildren(target))[0].id, "as-child", runtime + " can be a parent");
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
      if (runtime === "grok") fs.mkdirSync(path.dirname(file));
      const user = JSON.stringify(line(runtime, "user", prompt));
      const assistant = JSON.stringify(line(runtime, "assistant", reply));
      fs.writeFileSync(file, user + '\n{"type":"tool","text":"hidden"}\n' + assistant.slice(0, 10));
      assert.deepEqual((await paneChatMessages("demo", runtime, id)).map(m => m.text), [prompt], runtime);
      fs.appendFileSync(file, assistant.slice(10) + "\n");
      const shown = await paneChatMessages("demo", runtime, id);
      assert.deepEqual(shown.map(m => [m.role, m.text]), [["user", prompt], ["assistant", reply]]);
      const { revision } = await readPaneChat(target);
      assert.ok(revision);
      if (runtime === "grok") {
        spawnCwd = null;
        assert.deepEqual((await readPaneChat(target)).messages, [], "no PTY names the session folder");
        assert.deepEqual((await readPaneChat({ ...target, savedCwd: dir })).messages.map(m => m.text), [prompt, reply],
          "a sleeping pane reads from its saved folder");
        spawnCwd = dir;
        assert.equal((await readPaneChat({ ...target, savedCwd: "/elsewhere" })).messages.length, 2, "a live PTY names its own folder");
      }
      if (runtime === "codex") {
        tasks = [{ pid: 50, parentPid: 40, startedAt: "Mon Dec 14 12:00:00 2026",
          command: "python3 /bin/claude-bare --model fable --effort high" }];
        rollout = record;
        assert.equal((await readPaneChildren(target)).length, 1, "idle sessions skip the process tree");
        state.state = "working";
        const active = await readPaneChildren(target);
        assert.deepEqual(active.map(row => row.runtime), ["codex", "claude"]);
        assert.equal(active[1].model, "fable · high");
        rollout = { sessionId: "other" };
        assert.deepEqual((await readPaneChildren(target)).map(row => row.runtime), ["codex"], "a different rollout cannot adopt the command");
        state.state = "idle";
        rollout = null;
        tasks = [];
        taskHints = [{ kind: "agent", id: "agent-1", label: "review" }];
        assert.deepEqual((await readPaneChildren(target)).map(row => row.status), ["working"], "one row for the active agent");
        taskHints = [];
        assert.deepEqual((await readPaneChildren(target)).map(row => row.status), ["available"], "finished but still loaded");
        closedCodexId = "agent-1";
        assert.deepEqual(await readPaneChildren(target), [], "a closed thread cannot return as available while its file stays open");
        closedCodexId = undefined;
      }
      if (runtime === "claude") {
        children = [{ id: "as-test", status: "working" }];
        const working = await readPaneChat({ ...target, revision });
        assert.deepEqual(working.messages, []);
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
      const { identity } = await readPaneChat(target);
      const rewind = { ...target, identity, revision, kind: "rewind" };
      if (runtime === "codex") assert.ok(await actOnPaneChat(rewind), "no blind keystrokes to unobserved Codex");
      else await checkNativePicker(target, rewind);
      assert.deepEqual((await readPaneChat({ ...target, revision })).messages, [], "unchanged history stays local");
      assert.deepEqual(await paneChatMessages("demo", runtime, "different"), []);
      assert.deepEqual(await paneChatMessages("demo", runtime, "../elsewhere"), []);
      fs.writeFileSync(file, user + "\n");
      assert.ok(await actOnPaneChat(rewind), "a stale revision can never rewind a newer prompt");
      assert.equal((await paneChatMessages("demo", runtime, id)).length, 1, "truncation drops the older tail");
      if (runtime === "codex") {
        fs.appendFileSync(file, jsonl([{ type: "response_item", payload: {
          type: "function_call", call_id: "one", name: "exec_command", arguments: '{"cmd":"pwd"}',
        } }]));
        const started = await readPaneChat(target);
        assert.equal(started.turns[0].steps[0].status, "running");
        assert.equal((await readPaneChat({ ...target, revision: started.revision })).turns, undefined);
        fs.appendFileSync(file, jsonl([{ type: "response_item", payload: {
          type: "function_call_output", call_id: "one", output: "/work",
        } }]));
        const ended = await readPaneChat({ ...target, revision: started.revision });
        assert.notEqual(ended.revision, started.revision);
        assert.deepEqual(ended.messages, started.messages);
        assert.equal(ended.turns[0].steps[0].output, "/work");
      }
      await checkHistory(runtime, file);
      await checkInfo(target, file);
      if (runtime === "claude") {
        fs.writeFileSync(file, JSON.stringify({ type: "tool", text: "z".repeat(5 * 1024 * 1024) }) + "\n" + assistant + "\n");
        assert.deepEqual((await paneChatMessages("demo", runtime, id)).map(m => m.text), [reply],
          "the first complete answer survives a seek into an oversized tool event");
        assert.equal((await paneTranscript("demo", runtime, id)).complete, false, "a seek is never a full transcript");
      }
    } else {
      const { identity, revision } = await readPaneChat(target);
      assert.equal(revision, 0, "Antigravity has no transcript");
      const details = { ...target, identity, details: true };
      assert.equal(await compiled.exports.readPaneChatInfo({ ...target, identity }), null);
      assert.deepEqual(await compiled.exports.readPaneChatInfo(details),
        { usageScope: "request", inputTokens: 32, outputTokens: 11 });
      agy = ["other"];
      assert.equal(await compiled.exports.readPaneChatInfo(details), null, "never transfer counts after switching");
      agy = [id];
      await checkNativePicker(target, { ...target, identity, revision, kind: "rewind" });
    }
    const { identity } = await readPaneChat(target);
    assert.ok(identity, runtime);
    assert.equal(await compiled.exports.paneChatIdentityMatches({ ...target, identity }), true);
    assert.equal(await compiled.exports.paneChatIdentityMatches({ ...target, identity: "old" }), false);
    if (runtime === "claude" || runtime === "codex") {
      const observed = [];
      const inspect = () => compiled.exports.inspectPaneChatTasks({ ...target, identity }, pid => observed.push(pid));
      const previous = rollout;
      rollout = record;
      await inspect();
      record.restoreOnBoot = true;
      await inspect();
      record.restoreOnBoot = false;
      if (runtime === "codex") {
        rollout = { sessionId: "new", transcriptPath: "elsewhere" };
        await inspect();
      }
      rollout = previous;
      assert.deepEqual(observed, [20], "only the active conversation can own Chat tasks");
    }
    await checkCommands(target, identity);
    if (process.platform !== "win32") await checkImages(target, identity);
    const send = { ...target, identity, kind: "send", text: "hello\r\nworld\x1b[201~\x03" };
    assert.equal(await actOnPaneChat(send), null);
    assert.deepEqual(userInput.pop(), writes.at(-1), "Catch-up must recognize the Chat submission as typed by the user");
    assert.deepEqual(writes.pop(), ["demo", "\x1b[200~hello\nworld[201~\x1b[201~\r"]);
    state.state = "working";
    assert.ok(await actOnPaneChat(send));
    state.state = "idle";
    assert.equal(await actOnPaneChat({ ...send, text: "follow up" }), null);
    assert.deepEqual(writes.pop(), ["demo", "\x1b[200~follow up\x1b[201~\r"]);
    chip = "launching";
    assert.equal((await readPaneChat(target)).state, "idle", "restored idle agent before first message");
    chip = null;
    const inbox = { notifyIdle: (_pane, _address, notify) => { notify(); return true; } };
    const peer = { ...target, process: "20@1000", conversationId: id, lastInput: 12 };
    const wake = () => compiled.exports.wakeInboxRecipient(inbox, peer, "in-test");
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
    assert.match(notice[2], /^Studio inbox:/);
    assert.equal(notice[4], true, "a notice is marked as Studio's own");
    assert.deepEqual(writes.pop(), ["demo", "\x1b[200~" + notice[2] + "\x1b[201~\r"]);
    state.state = "working";
    assert.ok(await wake(), "busy turns are left alone");
    rollout = previousRollout;
    if (runtime === "grok") {
      const stop = { ...target, identity, kind: "stop" };
      assert.ok(await actOnPaneChat(stop), "no active turn");
      state.turnActive = true;
      state.lastComposerEditAt = 30;
      assert.ok(await actOnPaneChat(stop), "protect a terminal draft");
      state.lastComposerEditAt = 0;
      state.state = "idle";
      chip = "working";
      assert.ok(await actOnPaneChat(stop), "idle despite stale chip");
      chip = null;
      state.state = "working";
      change = () => { input++; };
      assert.ok(await actOnPaneChat(stop), "no interruption after new input");
      change = () => {};
      assert.deepEqual(writes, []);
    }
    assert.equal(await actOnPaneChat({ ...target, identity, kind: "stop" }), null);
    assert.deepEqual(writes.pop(), ["demo", runtime === "grok" ? "\x03" : "\x1b"]);
    if (runtime === "grok") {
      state.turnActive = false;
      state.state = "idle";
      assert.match((await readPaneChat(target)).refusal, /interrupted message/);
      assert.ok(await actOnPaneChat(send), "Ctrl+C may have restored the prompt");
      assert.equal(await actOnPaneChat({ ...target, identity, kind: "finish-rewind", input }), null);
    }
    state.state = "blocked";
    assert.ok(await actOnPaneChat(send));
    state.state = "idle";
    state.lastComposerEditAt = 30;
    state.lastSubmitAt = 12;
    assert.ok(await actOnPaneChat(send));
    state.lastComposerEditAt = 0;
    for (group of [10, 21, null]) assert.ok(await actOnPaneChat(send), "shell, different foreground job or no evidence");
    group = 20;
    change = () => { shell.generationId = "second"; };
    assert.ok(await actOnPaneChat(send), "replaced PTY during the probe");
    change = () => {};
    shell.generationId = "first";
    record = { runtime, sessionId: "new", active: true };
    agy = ["new"];
    assert.ok(await actOnPaneChat(send));
    command = "node something-else.js " + runtime;
    record.sessionId = id;
    agy = [id];
    assert.ok(await actOnPaneChat(send));
    assert.deepEqual(writes, [], "refused delivery must never write bytes");
  }
  await checkModels();
  await checkRewind();
}

async function checkInfo(target, file) {
  const { runtime } = target;
  const { readPaneChatInfo } = compiled.exports;
  const write = (...rows) => fs.writeFileSync(file, jsonl(rows));
  const append = (...rows) => fs.appendFileSync(file, jsonl(rows));
  const user = line(runtime, "user", prompt);
  const answer = line(runtime, "assistant", reply);
  write(user);
  const { identity } = await readPaneChat(target);
  const read = (details = true) => readPaneChatInfo({ ...target, identity, details });
  if (runtime === "codex") rollout = { sessionId: id, transcriptPath: file };
  assert.equal(await read(), null, "no invented data without observations");
  const request = {
    model: "fixture-model", effort: "high", contextTokens: 127,
    usageScope: "request", inputTokens: 120, outputTokens: 7, cachedTokens: 80,
  };
  if (runtime === "claude" || runtime === "pi") {
    const linked = (row, key, parent) => runtime === "pi" ? { ...row, id: key, parentId: parent }
      : { ...row, uuid: key, parentUuid: parent };
    const usage = runtime === "pi"
      ? { input: 20, cacheRead: 80, cacheWrite: 20, output: 7, totalTokens: 127 }
      : { input_tokens: 20, cache_read_input_tokens: 80, cache_creation_input_tokens: 20, output_tokens: 7 };
    const assistant = { ...answer, message: { ...answer.message, model: request.model, usage } };
    const initial = runtime === "pi" ? { type: "thinking_level_change", thinkingLevel: "high" } : user;
    if (runtime === "claude") Object.assign(assistant, { sessionId: id, effort: "low", perTurnEffort: "high" });
    write(linked(initial, "a", null), linked(assistant, "b", "a"), linked(assistant, "c", "b"),
      linked({ ...assistant, message: { ...assistant.message, model: "other", usage: {} } }, "d", "c"),
      linked(user, "e", "c"));
    if (runtime === "claude") {
      append({ ...assistant, isSidechain: true, effort: "low", message: { ...assistant.message, model: "side" } });
    }
    assert.deepEqual(await read(), request, runtime + " active branch, no duplicate usage");
    assert.equal(await read(), await read(), "unchanged tail uses the cached result");
    if (runtime === "pi") {
      append(linked({ type: "model_change", modelId: "next" }, "f", "e"));
      assert.deepEqual(await read(), { ...request, model: "next" });
    } else {
      append({ ...assistant, sessionId: "different" });
      assert.equal(await read(), null, "another session cannot supply the live model");
      write(assistant);
    }
    append(runtime === "pi" ? linked({ type: "compaction" }, "g", "f") : { type: "system", subtype: "compact_boundary" });
    assert.equal(await read(), null, "pre-compaction request cannot establish current context");
    write({ ...assistant, message: { ...assistant.message, model: "bad\nname", usage: { ...usage, output: -1, output_tokens: -1 } },
      perTurnEffort: "bad\x1b" });
    assert.equal(await read(), null, "malformed counters and control characters stay out of IPC");
    const header = runtime === "pi" ? { type: "session", id } : { type: "system", sessionId: id };
    const tool = runtime === "pi" ? { type: "message", message: { role: "toolResult" } }
      : { type: "user", message: { role: "user", content: [{ type: "tool_result" }] } };
    write(header, linked(initial, "a", null), linked(assistant, "b", "a"),
      linked({ ...tool, data: "x".repeat(1100000) }, "c", "b"), linked(user, "d", "c"));
    assert.equal(await read(false), null, "a background read stays in the normal tail");
    assert.deepEqual(await read(), request, runtime + " recovers through a large tool result");
    append(linked(user, "e", "a"));
    assert.equal((await read())?.usageScope, undefined, "a rewind must not restore the discarded request");
    write(linked(initial, "a", null), linked(assistant, "b", "a"));
  }
  if (runtime === "codex") {
    const header = { type: "session_meta", payload: { id, source: "cli" } };
    const context = { type: "turn_context", payload: { model: request.model, effort: request.effort } };
    const last = { input_tokens: 120, cached_input_tokens: 80, output_tokens: 7, reasoning_output_tokens: 4, total_tokens: 127 };
    const total = { input_tokens: 1220, cached_input_tokens: 500, output_tokens: 144, total_tokens: 1364 };
    const event = info => ({ type: "event_msg", payload: { type: "token_count", info } });
    const report = event({ model_context_window: 250000, last_token_usage: last, total_token_usage: total });
    write(header, user, context, event({ last_token_usage: last }));
    assert.deepEqual(await read(), request);
    append(report, report, event(null));
    const expected = { ...request, contextWindow: 250000, usageScope: "session", inputTokens: 1220, cachedTokens: 500, outputTokens: 144 };
    assert.deepEqual(await read(), expected, "native totals and last context are distinct");
    fs.appendFileSync(file, '{"type":"compacted"');
    assert.deepEqual(await read(), expected, "leave a partial event for the next read");
    fs.appendFileSync(file, "}\n");
    assert.equal((await read()).contextTokens, undefined);
    append({ type: "event_msg", payload: { type: "thread_rolled_back", num_turns: 1 } });
    assert.equal(await read(), null);
    write({ ...header, payload: { id: "another", source: "cli" } }, context, report);
    assert.equal(await read(), null, "mismatched header");
    write(header, { ...header, payload: { id: "another", source: "cli" } }, report);
    assert.equal(await read(), null, "a second header makes the report ambiguous");
    const tool = { type: "tool", text: "z".repeat(1100000) };
    write({ ...header, payload: { id, source: { subagent: "review" } } }, tool, tool, tool, context, tool, report);
    assert.equal(await read(), null, "tail seeks cannot hide a subagent header");
    write(header, tool, tool, tool, context, tool, report);
    assert.deepEqual(await read(), expected, "seek past an oversized tool event");
    rollout.sessionId = "other";
    assert.equal(await read(), null, "switched rollout");
    rollout.sessionId = id;
    const day = path.join(path.dirname(file), "info", "sessions", "2026", "12", "13");
    fs.mkdirSync(day, { recursive: true });
    const parent = path.join(day, path.basename(file));
    const middleId = "00000000-0000-4000-8000-000000000002";
    const middle = parent.replace(".jsonl", "_" + middleId + ".jsonl");
    const resumed = parent.replace(".jsonl", "_00000000-0000-4000-8000-000000000003.jsonl");
    const branch = (thread_id, prefix, ordinal) => ({ ...header, ordinal, payload: { ...header.payload,
      history_base: { thread_id, end_byte_offset: Buffer.byteLength(prefix), end_ordinal_exclusive: ordinal } } });
    const prefix = jsonl([{ ...header, instructions: tool.text }, context, report, tool, tool, tool, tool,
      { type: "event_msg", payload: { type: "thread_settings_applied" }, ordinal: 7 }]);
    fs.writeFileSync(parent, prefix + jsonl([event({ last_token_usage: last })]));
    const continued = jsonl([branch(id, prefix, 8)]);
    fs.writeFileSync(middle, continued);
    const active = branch(middleId, continued, 9);
    fs.writeFileSync(resumed, jsonl([active, event(null)]));
    record.transcriptPath = rollout.transcriptPath = resumed;
    assert.equal(await read(false), null, "background reads do not chase continuations");
    assert.deepEqual(await read(), expected, "follow only the active prefix through empty Codex segments");
    fs.appendFileSync(resumed, jsonl([{ type: "compacted" }]));
    const compacted = { ...expected };
    delete compacted.contextTokens;
    assert.deepEqual(await read(), compacted, "a continuation cannot restore pre-compaction context");
    fs.writeFileSync(parent, prefix.replace('"ordinal":7', '"ordinal":6'));
    assert.equal(await read(), null, "a changed ancestor invalidates cached usage and must match its ordinal");
    fs.writeFileSync(parent, prefix.replace(id, middleId));
    assert.equal(await read(), null, "an ancestor header must match even beyond the normal tail");
    fs.writeFileSync(parent, prefix);
    if (process.platform !== "win32") {
      const linkId = "00000000-0000-4000-8000-000000000004";
      fs.symlinkSync(parent, parent.replace(".jsonl", "_" + linkId + ".jsonl"));
      fs.writeFileSync(resumed, jsonl([branch(linkId, prefix, 8)]));
      assert.equal(await read(), null, "a symlink cannot supply inherited usage");
      fs.writeFileSync(resumed, jsonl([active]));
    }
    fs.appendFileSync(resumed, jsonl([{ type: "event_msg", payload: { type: "thread_rolled_back", num_turns: 1 } }]));
    assert.equal(await read(), null, "a segment rollback blocks inherited counts");
    fs.appendFileSync(resumed, jsonl([event({ last_token_usage: last })]));
    assert.equal((await read()).usageScope, "request", "fresh reports take precedence");
    record.transcriptPath = rollout.transcriptPath = file;
  }
  if (runtime === "grok") {
    const updates = path.join(path.dirname(file), "updates.jsonl");
    const summary = path.join(path.dirname(file), "summary.json");
    const model = { model: "fixture-model", effort: "high" };
    const settings = { current_model_id: model.model, reasoning_effort: model.effort };
    fs.writeFileSync(summary, JSON.stringify({ ...settings, info: { id: "other" } }));
    assert.equal(await read(), null, "an unrelated summary cannot establish the model");
    fs.writeFileSync(summary, JSON.stringify({ ...settings, info: { id } }));
    assert.deepEqual(await read(), model, "Grok records its selection before the first answer");
    fs.writeFileSync(summary, "x".repeat(66000));
    assert.equal(await read(), null, "ignore oversized summaries");
    write(user, { ...answer, model_id: model.model, reasoning_effort: model.effort });
    assert.deepEqual(await read(), model);
    const update = (sessionId, sessionUpdate) => ({
      method: "_x.ai/session/update", params: { sessionId, update: { sessionUpdate,
        usage: { inputTokens: 120, outputTokens: 7, cachedReadTokens: 80, totalTokens: 127, modelCalls: 3 } } },
    });
    fs.writeFileSync(updates, jsonl([update("wrong", "turn_completed")]));
    assert.deepEqual(await read(), model);
    fs.appendFileSync(updates, jsonl([update(id, "turn_completed")]));
    assert.deepEqual(await read(), { ...model, usageScope: "turn", inputTokens: 120, outputTokens: 7, cachedTokens: 80 },
      "a multi-request turn cannot describe current context");
    fs.appendFileSync(updates, jsonl([update(id, "rewind_marker")]));
    assert.deepEqual(await read(), model);
    const single = update(id, "turn_completed");
    single.params.update.usage.modelCalls = 1;
    fs.appendFileSync(updates, jsonl([single]));
    assert.equal((await read()).contextTokens, 127, "a single model request can report context");
    const cancelled = update(id, "turn_completed");
    cancelled.params.update.stop_reason = "cancelled";
    delete cancelled.params.update.usage;
    fs.appendFileSync(updates, jsonl([cancelled]));
    assert.equal((await read()).contextTokens, 127, "cancelling without a model call preserves the last report");
    fs.appendFileSync(updates, jsonl([{ method: "session/update", data: "x".repeat(1100000) }]));
    assert.deepEqual(await read(false), model);
    assert.equal((await read()).contextTokens, 127, "restore a completed turn before a large Grok update");
    fs.appendFileSync(updates, jsonl([update(id, "rewind_marker")]));
    assert.deepEqual(await read(), model, "do not recover across a Grok rewind");
    fs.writeFileSync(summary, JSON.stringify({ ...settings, current_model_id: "new", info: { id } }));
    assert.equal((await read()).model, "new", "current model selection supersedes prior response");
    grok = [id, "other"];
    assert.equal(await read(), null, "ambiguous Grok tab");
    grok = [id];
  }
  assert.ok(await read());
  assert.equal(await readPaneChatInfo({ ...target, identity: "old" }), null);
  assert.equal(await readPaneChatInfo({ ...target, identity, sessionId: "../other" }), null);
  let probes = 0;
  change = () => { if (++probes === 2) shell.generationId = "second"; };
  assert.equal(await read(), null, "replaced PTY during lookup");
  shell.generationId = "first";
  change = () => {};
  rollout = null;
  assert.deepEqual(writes, [], "details never type into the agent");
}

async function checkNativePicker(target, rewind) {
  const { runtime } = target;
  const esc = ["demo", "\x1b"];
  const send = { ...target, identity: rewind.identity, kind: "send", text: "keep me" };
  state.turnActive = true;
  assert.ok(await actOnPaneChat(rewind));
  state.turnActive = false;
  state.lastComposerEditAt = 30;
  assert.ok(await actOnPaneChat(rewind));
  state.lastComposerEditAt = 0;
  if (runtime === "grok") {
    for (grok of [null, [], [id, "other"], ["other"]]) assert.ok(await actOnPaneChat(rewind));
    grok = [id];
  }
  if (runtime === "antigravity") {
    agyIdle = false;
    assert.ok(await actOnPaneChat(rewind));
    agyIdle = true;
    assert.ok(await actOnPaneChat({ ...rewind, revision: 1 }));
    for (agy of [null, [], [id, "other"], ["other"]]) assert.ok(await actOnPaneChat(rewind));
    agy = [id];
  }
  assert.deepEqual(writes, [], runtime + " never submits into a busy or ambiguous session");
  onKey = () => queueMicrotask(() => { input++; });
  assert.ok(await actOnPaneChat(rewind));
  assert.deepEqual(writes.splice(0), [esc], "any intervening input cancels the second press");
  onKey = () => {};
  assert.equal(await actOnPaneChat(rewind), null);
  assert.deepEqual(writes.splice(0), [esc, esc], runtime + " only opens the native picker with separate escapes");
  assert.match((await readPaneChat(target)).refusal, /restored draft/);
  assert.equal((await readPaneChat(target)).rewindInput, undefined, "no interaction with the picker yet");
  assert.ok(await actOnPaneChat(send));
  assert.ok(await actOnPaneChat(rewind));
  input++;
  const finish = { ...target, identity: rewind.identity, kind: "finish-rewind", input };
  assert.equal((await readPaneChat(target)).rewindInput, input);
  input++;
  assert.ok(await actOnPaneChat(finish), "stale acknowledgment");
  assert.ok(await actOnPaneChat(send));
  if (runtime === "pi") onExit();
  else assert.equal(await actOnPaneChat({ ...finish, input }), null);
  assert.equal(onExit, null);
  assert.equal((await readPaneChat(target)).refusal, null);
  assert.deepEqual(writes, [], "a handoff cannot choose an option or submit the restored draft");
}

async function checkModels() {
  const { handlePaneChatModels, CodexTerminalScreen } = compiled.exports;
  const pty = mocks["./pty-manager"];
  const keys = () => writes.splice(0).map(([, data]) => data);
  const model = "\x1b[200~/model\x1b[201~\r";
  const thinking = "\x1b[200~/thinking\x1b[201~\r";
  const esc = "\x1b", down = esc + "[B", right = esc + "[C";
  const at = (y, x = 1) => esc + "[" + y + ";" + x + "H";
  const rule = "─".repeat(100);
  const frame = (rows, y, x = 3) => esc + "[2J" + Object.entries(rows)
    .map(([line, content]) => at(line) + content).join("") + at(y, x);
  const alternate = esc + "[?1049h";
  const codex = (body = "", effort = "low", text = "") => frame({
    5: body, 20: rule, 21: "› " + text, 22: rule,
    23: (body ? "GPT-6.2-Astra " : "GPT-6.2-Sol ") + effort + " · ~/work", 24: "? for shortcuts",
  }, 21);
  const cli = (next = false) => frame({
    12: "Select Model and Effort",
    15: (next ? "  " : "› ") + "1. GPT-6.2-Sol (current)  Original",
    16: (next ? "› " : "  ") + "2. GPT-6.2-Astra          Another",
    24: "enter select · esc back",
  }, 24, 24);
  const levels = (high = false) => frame({
    14: "Select Reasoning Level for GPT-6.2-Astra",
    17: (high ? "  " : "› ") + "1. Low (default) (current)  Fast",
    18: "  2. Medium         Balanced",
    19: (high ? "› " : "  ") + "3. High           Thorough",
    24: "enter default · s session · esc back",
  }, 24, 38);
  const enter = "\r";
  let emit;
  let idle;
  let target;
  const list = () => handlePaneChatModels(target);
  const apply = (model, effort) => handlePaneChatModels(target, { ...target, model, effort });
  async function setup(runtime, content) {
    state.runtime = command = runtime;
    record = { runtime, sessionId: id, active: true, transcriptPath: "test" };
    rollout = { sessionId: id, transcriptPath: "test" };
    const pane = { paneId: "demo", runtime, sessionId: id };
    target = { ...pane, identity: (await readPaneChat(pane)).identity };
    idle = content;
    pty.readTailChunks = () => [Buffer.from(alternate + idle)];
    pty.tap = (_, listener) => { emit = listener; return () => { emit = null; }; };
  }
  function respond(paints) {
    onKey = data => {
      assert.ok(paints[data], "unexpected key " + JSON.stringify(data));
      emit(Buffer.from(paints[data]));
    };
  }
  await setup("codex", codex());
  screen = new CodexTerminalScreen(100, 24);
  emit = data => screen.write(data);
  emit(alternate + idle);
  const next = "gpt-6.2-astra";
  const select = () => apply(next, "high");
  const codexKeys = {
    [model]: cli(), [esc]: idle, [down]: cli(true), [enter]: levels(), [down + down]: levels(true),
    s: codex("• Model changed to gpt-6.2-astra high for this session only", "high"),
  };
  respond(codexKeys);
  shadowed = "/model";
  assert.ok((await list()).refusal, "a project override must not run as a picker");
  shadowed = undefined;
  assert.ok((await select()).refusal, "no picker inventory");
  for (const field of ["turnActive", "pendingDone", "screenDialog", "codexAwaitingIdle"]) {
    state[field] = true;
    assert.ok((await list()).refusal, field);
    state[field] = false;
  }
  rollout.sessionId = "other";
  assert.ok((await list()).refusal, "a different open session");
  rollout.sessionId = id;
  assert.ok((await handlePaneChatModels({ ...target, identity: "old" })).refusal);
  emit(codex("", "low", "foreign draft"));
  assert.ok((await list()).refusal);
  assert.deepEqual(keys(), []);
  emit(idle);
  const listing = list();
  assert.ok(await actOnPaneChat({ ...target, kind: "send", text: "overlap" }));
  const available = await listing;
  assert.deepEqual(available.models.map(m => m.id), ["gpt-6.2-sol", next]);
  assert.equal(available.model, "gpt-6.2-sol");
  assert.deepEqual(keys(), [model, esc]);
  input++;
  assert.ok((await select()).refusal, "terminal input invalidates the inventory");
  assert.deepEqual(keys(), []);
  for (const [name, level] of [[next, "high\r"], ["bad\r", "low"], [next, "unknown"]]) {
    await list();
    assert.ok((await apply(name, level)).refusal);
    assert.deepEqual(keys(), [model, esc], "invalid choices never reach the terminal");
  }
  await list();
  onKey = data => {
    emit(codexKeys[data]);
    if (data === down) queueMicrotask(() => { input++; });
  };
  assert.ok((await select()).refusal);
  assert.deepEqual(keys(), [model, esc, model, down], "no Enter after user interaction");
  assert.match((await readPaneChat(target)).refusal, /model picker/);
  assert.ok(await actOnPaneChat({ ...target, kind: "send", text: "leave the menu alone" }));
  input++;
  assert.match((await readPaneChat(target)).refusal, /model picker/, "a focus report cannot release the handoff");
  assert.ok(await actOnPaneChat({ ...target, kind: "send", text: "do not submit" }));
  emit(idle);
  assert.equal(await actOnPaneChat({ ...target, kind: "finish-rewind", input }), null);
  respond(codexKeys);
  await list();
  assert.equal((await select()).refusal, null);
  assert.ok((await select()).refusal, "an inventory is single-use");
  assert.deepEqual(keys(), [model, esc, model, down, enter, down + down, "s"]);

  // With a background color response, Codex 0.177 shades its input and
  // animates its padding. A new pane has no saved transcript yet.
  const fill = text => esc + "[48;2;45;45;45m" + text + esc + "[0m";
  const shaded = (body = "", draft = "", pad = "⠁", y = 21) => frame({
    // Astra colors the animated padding dots. A typed dot keeps the default foreground.
    5: body, 20: fill(esc + "[38;2;95;95;95m" + pad.padEnd(100)),
    21: fill("› " + (draft ? draft.padEnd(98) : esc + "[2m" + "Ask Codex to do anything".padEnd(98))),
    22: fill(" ".repeat(100)), 23: "  GPT-6.3-Astra " + (body ? "high" : "low") + " fast · ~/work",
    24: "  ← for agents · ? for shortcuts",
  }, y);
  const fresh = { paneId: "demo", runtime: "codex", sessionId: null };
  state.lastUserInputAt = 12;
  record = null;
  rollout = null;
  target = { ...fresh, identity: (await readPaneChat(fresh)).identity };
  const migration = frame({
    2: "Meet GPT-6 Sol", 7: "› 1. Try new model", 8: "  2. Use existing model",
    10: "enter/esc confirm · ^c quit",
  }, 10);
  for (const content of [shaded("", "foreign draft"), shaded("", "⠁"), shaded("", "", "bad padding"),
      shaded("", "", "⠁", 20), shaded("Resuming session…"), migration]) {
    emit(content);
    assert.ok((await list()).refusal);
    assert.deepEqual(keys(), [], "an unverified Codex prompt cannot open /model");
  }
  const astra = "gpt-6.3-astra";
  const astraModels = cli().replace("GPT-6.2-Sol", "GPT-6.3-Astra").replace("GPT-6.2-Astra", "GPT-6.2-Sol");
  const astraLevels = high => levels(high).replace("GPT-6.2-Astra", "GPT-6.3-Astra");
  respond({
    [model]: astraModels, [esc]: shaded("", "", "⠂"), [enter]: astraLevels(false),
    [down + down]: astraLevels(true), s: shaded("• Model changed to gpt-6.3-astra high for this session only"),
  });
  emit(shaded());
  const initial = await list();
  assert.equal(initial.model, astra);
  assert.equal(initial.effort, "low");
  assert.equal((await apply(astra, "high")).refusal, null);
  assert.deepEqual(keys(), [model, esc, model, enter, down + down, "s"]);
  assert.deepEqual(await compiled.exports.readPaneChatInfo(target), { model: "GPT-6.3-Astra", effort: "high" });

  const firstPage = frame({
    12: "Select Model and Effort", 15: "› 1. GPT-6.3-Astra (current)  Original",
    16: "  2. GPT-6.2-Sol              Another", 23: "↓", 24: "enter select · esc back",
  }, 24, 24);
  const lastPage = frame({
    12: "Select Model and Effort", 14: "↑", 15: "  2. GPT-6.2-Sol  Another",
    16: "›     GPT-5.5      Older", 24: "enter select · esc back",
  }, 24, 24);
  const olderLevels = levels().replace("GPT-6.2-Astra", "GPT-5.5");
  const scrolledKeys = {
    [model]: firstPage, [down + down]: lastPage, [esc]: shaded(), [enter]: olderLevels,
    s: shaded("• Model changed to gpt-5.5 low for this session only").replace("GPT-6.3-Astra high", "GPT-5.5 low"),
  };
  respond(scrolledKeys);
  const full = await list();
  assert.deepEqual(full.models.map(m => m.id), [astra, "gpt-6.2-sol", "gpt-5.5"]);
  assert.equal((await apply("gpt-5.5", "low")).refusal, null);
  assert.deepEqual(keys(), [model, down + down, esc, model, down + down, enter, "s"]);
  const homeKey = esc + "[H";
  respond({ ...scrolledKeys, [model]: lastPage.replace("GPT-5.5  ", "GPT-5.5 (current)  "),
    [homeKey]: firstPage.replace(" (current)", "") });
  assert.equal((await list()).model, "gpt-5.5", "a picker starting on the last page retains its current model");
  assert.deepEqual(keys(), [model, homeKey, down + down, esc]);

  const advanced = high => frame({
    14: "Select Reasoning Level for GPT-6.3-Astra",
    17: (high ? "› " : "  ") + "1. High  Thorough",
    18: (high ? "  " : "› ") + "2. More reasoning… (current)  Max and Ultra consume usage limits faster",
    24: high ? "enter default · s session · esc back" : "enter select · esc back",
  }, 24, 38);
  const up = esc + "[A";
  const max = shaded().replace("low fast", "max");
  emit(max);
  let reasoningOpen = false;
  onKey = data => {
    if (data === model) return emit(astraModels);
    if (data === enter && !reasoningOpen) {
      reasoningOpen = true;
      return emit(advanced(false));
    }
    assert.equal(data, esc);
    emit(reasoningOpen ? astraModels : max);
    reasoningOpen = false;
  };
  await list();
  assert.ok((await apply(astra, "max")).refusal);
  assert.deepEqual(keys(), [model, esc], "advanced levels cannot be requested through Chat");
  await list();
  assert.ok((await apply(astra)).refusal);
  assert.deepEqual(keys(), [model, esc, model, enter, esc, esc], "no implicit choice on a cost warning");
  respond({
    [model]: astraModels, [esc]: max, [enter]: advanced(false), [up]: advanced(true),
    s: shaded("• Model changed to gpt-6.3-astra high for this session only"),
  });
  assert.equal((await list()).effort, "max");
  assert.equal((await apply(astra, "high")).refusal, null);
  assert.deepEqual(keys(), [model, esc, model, enter, up, "s"], "never enter the advanced reasoning submenu");
  screen.dispose();
  screen = null;

  const claude = (reply = "") => frame({
    8: "❯ /model", 9: reply, 21: rule, 22: "❯ ", 23: rule, 24: "manual mode on · ? for shortcuts",
  }, 22);
  const picker = (sonnet = false, high = false) => frame({
    10: "▔".repeat(100), 11: "Select model",
    14: (sonnet ? "  " : "❯ ") + "1. Opus ✔   Opus 5.5 · Larger",
    15: (sonnet ? "❯ " : "  ") + "2. Sonnet   Sonnet 5.5 · Smaller",
    22: high ? "● High effort ←/→ to adjust" : "◐ Medium effort (default) ←/→ to adjust",
    24: "↑/↓ to navigate · s to use this session only · enter to save · esc to cancel",
  }, sonnet ? 15 : 14);
  await setup("claude", claude());
  respond({
    [model]: picker(), [esc]: idle, [down]: picker(true), [right]: picker(true, true),
    s: claude("⎿  Set model to Sonnet 5.5 for this session only with high effort"),
  });
  assert.equal((await list()).effort, "medium");
  assert.equal((await apply("sonnet", "high")).refusal, null);
  assert.deepEqual(keys(), [model, esc, model, down, right, "s"], "never Enter on Claude's default setting");
  assert.equal(emit, null);

  const pi = (more, level = "medium", y = 21) => frame({
    20: rule, 22: rule, 23: "~/work", 24: "0.0%/272k (auto)     demo • " + level, ...more,
  }, y, y === 21 ? 1 : 3);
  const piFooter = "Enter to select · Ctrl+S to set as default · Escape/Ctrl+C to cancel";
  const options = high => pi({
    8: rule, 10: "Thinking Level", 14: "> ", 16: (high ? "" : "→ ") + "✓ medium    Moderate reasoning",
    17: (high ? "→ " : "") + "  high      Deep reasoning", 20: "", 21: piFooter,
  }, "medium", 14);
  await setup("pi", pi({}));
  respond({
    [model]: pi({ 14: ">", 16: "→ ✓ demo [local] · default", 17: "    demo (Example 1) [other]", 20: "", 21: piFooter }, "medium", 14),
    [esc]: idle, [thinking]: options(false), [down]: options(true), [enter]: pi({ 9: "Thinking level: high" }, "high"),
  });
  shadowed = "/thinking";
  assert.ok((await list()).refusal);
  shadowed = undefined;
  const piList = await list();
  assert.deepEqual(piList.models.map(m => [m.id, m.efforts]), [["local/demo", ["medium", "high"]], ["other/demo", []]]);
  assert.equal((await apply("local/demo", "high")).refusal, null);
  assert.deepEqual(keys(), [model, esc, thinking, esc, model, esc, thinking, down, enter]);
  const scrolled = pi({ 14: ">", 16: "  demo [other]", 17: "→ next [local] · default", 18: "  new [local]", 20: "", 21: piFooter }, "medium", 14);
  respond({
    [model]: pi({ 14: ">", 16: "→ ✓ demo [local]", 17: "  demo [other]", 18: "  next [local] · default", 20: "", 21: piFooter }, "medium", 14),
    [esc]: idle, [thinking]: options(false), [down + down]: scrolled,
    [enter]: pi({ 9: "Model: next", 24: "0.0%/272k (auto)     next • high" }),
  });
  assert.equal((await list()).models.length, 3);
  assert.equal((await apply("local/next")).refusal, null);
  assert.deepEqual(keys(), [model, esc, thinking, esc, model, down + down, enter]);
  assert.equal(emit, null);
  onKey = () => {};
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
  const action = async () => {
    const { identity, revision } = await readPaneChat(target);
    return { ...target, identity, revision, kind: "rewind" };
  };
  const keys = () => writes.splice(0).map(([, data]) => data);
  const esc = "\x1b\x1b";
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
    assert.equal(compiled.exports.rewindFrame(screen, prompt), "empty");
  }
  try {
    const together = await Promise.all([paneTranscript("demo", runtime, id), paneTranscript("demo", runtime, id)]);
    assert.ok(together[0]);
    assert.equal(together[0], together[1], "Chat and Catch-up share the same cold history read");
    const start = await action();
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
        assert.deepEqual((await readPaneChat(target)).messages.map(m => m.text), ["keep 🐈", "first reply"]);
      }
      assert.deepEqual(keys(), [], "observing Terminal never types a key");
      record = before;
      rollout = { sessionId: id, transcriptPath: file };
      await reset();
    }
    for (const field of ["turnActive", "pendingDone", "codexAwaitingIdle", "screenDialog"]) {
      state[field] = true;
      assert.ok(await actOnPaneChat(start));
      state[field] = false;
    }
    rollout.sessionId = "other";
    assert.ok(await actOnPaneChat(start));
    rollout.sessionId = id;
    state.lastComposerEditAt = 30;
    assert.ok(await actOnPaneChat(start));
    state.lastComposerEditAt = 0;
    assert.deepEqual(keys(), []);
    for (const fault of ["selection", "session", "input", "process", "turn", "history"]) {
      await reset();
      onKey = () => {
        paint("selected", fault === "selection" ? "Wrong prompt" : "Check it");
        if (fault === "session") record.sessionId = "other";
        if (fault === "process") shell.generationId = "replaced";
        if (fault === "turn") state.state = "working";
        if (fault === "input") queueMicrotask(() => { input++; });
        if (fault === "history") fs.appendFileSync(file, jsonl([line(runtime, "user", "unexpected turn")]));
      };
      assert.ok(await actOnPaneChat(await action()), fault);
      assert.deepEqual(keys(), [esc], "no Enter after changed " + fault);
      assert.match((await readPaneChat(target)).refusal ?? "", /rewind|verify/, fault);
      record.sessionId = id;
      shell.generationId = "first";
      state.state = "idle";
    }
    fs.writeFileSync(file, original);
    await reset();
    daemon = true;
    fs.utimesSync(segment, 10, 10);
    command = "codex resume different";
    assert.ok(await actOnPaneChat(await action()));
    assert.deepEqual(keys(), [], "a daemon-backed TUI must have resumed this exact session");
    command = "codex resume " + id + " --yolo";
    onKey = data => {
      if (data === esc) paint("selected");
      if (data === "\r") paint("reverted", "A different draft");
    };
    assert.ok(await actOnPaneChat(await action()));
    assert.deepEqual(keys(), [esc, "\r"], "leave unexpected draft alone");
    // Codex 0.177 uses a solid fill instead of rules when the terminal
    // reports a background color. Interruption leaves the composer empty.
    const outputs = Array.from({ length: 5 }, () => ({ type: "response_item",
      payload: { type: "function_call_output", output: "x".repeat(1024 * 1024) } }));
    fs.writeFileSync(file, original + jsonl([...outputs, { type: "event_msg", payload: { type: "turn_aborted" } }]));
    paint("idle", "Check it", true);
    await screen.settled();
    assert.equal(compiled.exports.rewindFrame(screen, prompt), "empty", "solid Codex composer after interrupt");
    for (const edit of ["\x1b[16;100H ", "\x1b[18;1H ", "\x1b[17;3H\x1b[48;2;30;30;30munsent\x1b[0m"]) {
      paint("idle", "Check it", true);
      screen.write(edit + "\x1b[17;3H");
      await screen.settled();
      assert.ok(await actOnPaneChat(await action()));
      assert.deepEqual(keys(), [], "no Escape on a partial fill or a visible draft");
    }
    paint("idle", "Check it", true);
    await screen.settled();
    onKey = () => paint("selected", "Wrong prompt", true);
    assert.ok(await actOnPaneChat(await action()));
    assert.deepEqual(keys(), [esc], "the shaded layout still needs a matching highlighted prompt");
    paint("idle", "Check it", true);
    await screen.settled();
    onKey = data => {
      if (data === esc) paint("selected", "Check it", true);
      else if (data === "\r") {
        fs.writeFileSync(segment, branch);
        paint("reverted", "Check it", true);
      } else paint("idle", "Check it", true);
    };
    assert.equal(await actOnPaneChat(await action()), null, "resume and rewind a large interrupted turn");
    assert.deepEqual(keys(), [esc, "\r", "\x15\x15\x15"]);
    assert.equal(record.transcriptPath, segment);
    record.transcriptPath = file;
    const image = { type: "message", role: "user", content: [{ type: "input_image" }] };
    fs.writeFileSync(file, original + jsonl([{ type: "response_item", payload: image }]));
    assert.equal((await readPaneChat(target)).lastPromptHasImage, true);
    assert.ok(await actOnPaneChat(await action()));
    assert.deepEqual(keys(), [], "an unlabelled image must not rewind the previous turn");
    image.content.push({ type: "input_text", text: "[Image #1] " + prompt });
    fs.writeFileSync(file, original + jsonl([{ type: "response_item", payload: image }]));
    assert.equal((await readPaneChat(target)).lastPromptHasImage, true);
    onKey = () => paint("selected", "[Image #2] Check it", true);
    assert.ok(await actOnPaneChat(await action()), "a different image chip is not a match");
    assert.deepEqual(keys(), [esc]);
    await reset();
    onKey = () => paint("selected", "[Image #1] Check it", true);
    assert.equal(await actOnPaneChat(await action()), null);
    assert.deepEqual(keys(), [esc], "leave image confirmation and the restored native draft in Terminal");
    input++;
    paint("reverted", "[Image #1] Check it", true);
    await screen.settled();
    assert.match((await readPaneChat(target)).refusal, /restored draft/);
    assert.equal((await readPaneChat(target)).rewindInput, undefined, "a restored draft cannot release the handoff");
    await reset();
    const { identity } = await readPaneChat(target);
    assert.equal(await actOnPaneChat({ ...target, identity, kind: "finish-rewind", input }), null);
    fs.appendFileSync(file, jsonl([line(runtime, "user", prompt)]));
    assert.equal((await readPaneChat(target)).lastPromptHasImage, false);
    fs.writeFileSync(file, original);
    daemon = false;
    command = "codex";
    await reset();
    onKey = data => {
      if (data === esc) paint("selected");
      else if (data === "\r") {
        state.lastComposerEditAt = 30;
        rollout.transcriptPath = segment;
        paint("reverted");
      } else paint("idle");
    };
    const current = await action();
    const result = actOnPaneChat(current);
    assert.ok(await actOnPaneChat(current), "overlapping rewind refused");
    assert.equal(await result, null);
    assert.deepEqual(keys(), [esc, "\r", "\x15\x15\x15"]);
    assert.equal(record.transcriptPath, segment);
    const snapshot = await paneTranscript("demo", runtime, id);
    assert.deepEqual(snapshot.messages.map(m => m.text), ["keep 🐈", "first reply"]);
    assert.ok(snapshot.complete);
    assert.ok(await actOnPaneChat(current), "no replay on the new branch");
    assert.deepEqual(keys(), []);
    assert.equal(fs.readFileSync(file, "utf8"), original);
    assert.equal(fs.readFileSync(segment, "utf8"), branch);
    fs.appendFileSync(segment, jsonl([line(runtime, "user", "replacement")]));
    assert.deepEqual((await paneChatMessages("demo", runtime, id)).map(m => m.text), ["keep 🐈", "first reply", "replacement"]);
    fs.writeFileSync(segment, branch.replace('"end_ordinal_exclusive":3', '"end_ordinal_exclusive":4'));
    assert.equal((await paneTranscript("demo", runtime, id)).complete, false, "mismatched parent cannot prove removal");
  } finally {
    screen.dispose();
  }
}

check().finally(() => fs.rmSync(dir, { recursive: true, force: true }));

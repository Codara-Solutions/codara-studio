const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const esbuild = require("esbuild");

const root = path.join(__dirname, "..");
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "studio-pane-chat-"));
const shell = { generationId: "first", pid: 10, createdAt: 10, remote: false };
const state = { runtime: "claude", state: "idle", attached: true, lastOutputAt: 25 };
let chip;
let record;
let group = 20;
let command;
let change = () => {};
let agy;
const writes = [];
const userInput = [];
const mocks = {
  "./pty-manager": {
    sessionCwd: () => dir,
    hibernationSessionInfo: () => ({ ...shell }),
    write: (...args) => writes.push(args),
  },
  "./terminal-agent-notify": {
    terminalAgentHibernationEvidence: () => state, terminalAgentSessionLive: () => ({ ...state, state: chip || state.state }),
    noteTerminalUserInput: (...args) => userInput.push(args), prepareTerminalAgentComposer: async () => {},
  },
  "./agent-session-registry": { latestSessionStart: () => record },
  "./antigravity-presence": { antigravityOpenConversations: async () => agy },
  "./terminal-foreground": { foregroundProcessGroup: async () => { change(); return group; } },
  "./owned-process-tree": { descendantProcessesWithCommands: async () => [{ parentPid: 10, pid: 20, startedAt: "now", command }] },
  "./session-search/service": { resolveSessionRoots: async () => [{ agent: state.runtime, dir: fs.realpathSync(dir) }] },
  "./orchestration/grok-sessions": { resolveGrokSessionGroupDir: async () => dir },
  "./pi-session-tracker": { findPiSessionFile: async () => null },
};

const { outputFiles } = esbuild.buildSync({
  stdin: { contents: 'export * from "./pane-chat"; export * from "./pane-chat-messages";', resolveDir: path.join(root, "src/main") },
  write: false, platform: "node", format: "cjs", bundle: true, external: Object.keys(mocks),
  supported: { "dynamic-import": false },
  alias: { "@shared": path.join(root, "src/shared") },
});
const compiled = { exports: {} };
new Function("module", "require", "process", outputFiles[0].text)(
  compiled, (name) => mocks[name] ?? require(name), { platform: "darwin" },
);
const { readPaneChat, actOnPaneChat, paneChatMessages, paneTranscript } = compiled.exports;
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
  if (runtime === "grok") return;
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
    const rollback = num_turns => ({ type: "event_msg", payload: { type: "thread_rolled_back", num_turns } });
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
    write(user("keep"), { type: "response_item", payload: image }, assistant("image answer"), rollback(1));
    await expect(["keep"], ["image answer"]);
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

async function check() {
  for (const runtime of ["claude", "codex", "pi", "grok", "antigravity"]) {
    const target = { paneId: "demo", runtime, sessionId: id };
    state.runtime = runtime;
    command = runtime === "antigravity" ? "agy" : runtime;
    agy = [id];
    const store = path.join(dir, runtime);
    fs.mkdirSync(store);
    const file = runtime === "grok" ? path.join(dir, id, "chat_history.jsonl")
      : path.join(store, ({ claude: "", codex: "rollout-date-", pi: "time_" })[runtime] + id + ".jsonl");
    record = { runtime, sessionId: id, active: true, transcriptPath: file };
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
      assert.deepEqual((await readPaneChat({ ...target, revision })).messages, [], "unchanged history stays local");
      assert.deepEqual(await paneChatMessages("demo", runtime, "different"), []);
      assert.deepEqual(await paneChatMessages("demo", runtime, "../elsewhere"), []);
      fs.writeFileSync(file, user + "\n");
      assert.equal((await paneChatMessages("demo", runtime, id)).length, 1, "truncation drops the older tail");
      await checkHistory(runtime, file);
      if (runtime === "claude") {
        fs.writeFileSync(file, JSON.stringify({ type: "tool", text: "z".repeat(5 * 1024 * 1024) }) + "\n" + assistant + "\n");
        assert.deepEqual((await paneChatMessages("demo", runtime, id)).map(m => m.text), [reply],
          "the first complete answer survives a seek into an oversized tool event");
        assert.equal((await paneTranscript("demo", runtime, id)).complete, false, "a seek is never a full transcript");
      }
    }
    const { identity } = await readPaneChat(target);
    assert.ok(identity, runtime);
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
    state.state = "working";
    assert.equal(await actOnPaneChat({ ...target, identity, kind: "stop" }), null);
    assert.deepEqual(writes.pop(), ["demo", "\x1b"]);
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
    record.sessionId = "new";
    agy = ["new"];
    assert.ok(await actOnPaneChat(send));
    command = "node something-else.js " + runtime;
    record.sessionId = id;
    agy = [id];
    assert.ok(await actOnPaneChat(send));
    assert.deepEqual(writes, [], "refused delivery must never write bytes");
  }
}

check().finally(() => fs.rmSync(dir, { recursive: true, force: true }));

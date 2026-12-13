// Real detached jobs under an isolated fake CLI. The only process handle
// ever handed to the stop helper belongs to this suite.
const assert = require("node:assert/strict");
const { fork, spawn } = require("node:child_process");
const { once } = require("node:events");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const esbuild = require("esbuild");

const sessionId = "test-session";
const owner = { paneId: "pane", sessionId, identity: "generation" };

function agent() {
  const jobs = new Map();
  process.on("message", request => {
    const { name, output, detached = true, env = {} } = request;
    if (request.status) {
      process.send([...jobs].filter(([, job]) => job.exitCode === null && !job.signalCode).map(([id]) => id));
      return;
    }
    if (request.waitFor) {
      const job = jobs.get(request.waitFor);
      if (job.exitCode === null && !job.signalCode) job.once("exit", (_, signal) => process.send(signal));
      else process.send(job.signalCode);
      return;
    }
    const fd = output && fs.openSync(output, "a");
    const job = spawn("/bin/bash", ["-c", "read -t 25 -u 3 || :"], {
      env, detached, stdio: ["ignore", fd || "ignore", fd || "ignore", "pipe"],
    });
    if (fd) fs.closeSync(fd);
    jobs.set(name, job);
    job.on("spawn", () => process.send(job.pid));
  });
  process.once("disconnect", () => {
    for (const job of jobs.values()) job.kill();
  });
}

async function test(dir) {
  let hints = [];
  let cli;
  let inspections = 0;
  let changed = false;
  const mocks = {
    "./pane-chat": {
      inspectPaneChatTasks: async (target, commit) => {
        inspections++;
        if (target.identity === owner.identity && target.sessionId === sessionId &&
            (!changed || inspections === 1)) commit(cli?.pid || 100);
      },
    },
    "./terminal-agent-notify": { terminalAgentTaskHints: () => hints },
  };
  const main = path.join(__dirname, "../src/main");
  const { outputFiles } = esbuild.buildSync({
    stdin: {
      contents: 'export * from "./pane-chat-tasks"; export * from "./codex-rollout-tail";',
      resolveDir: main,
    },
    write: false, platform: "node", format: "cjs", bundle: true, external: Object.keys(mocks),
    alias: { "@shared": path.join(main, "../shared") },
  });
  const compiled = { exports: {} };
  new Function("module", "require", outputFiles[0].text)(compiled, name => mocks[name] ?? require(name));
  const { readPaneChatTasks: read, stopPaneChatTask: stop, CodexRolloutTail } = compiled.exports;
  const codex = { ...owner, runtime: "codex" };
  const claude = { ...owner, runtime: "claude" };

  const rollout = path.join(dir, "rollout.jsonl");
  const tail = new CodexRolloutTail(rollout);
  const event = payload => JSON.stringify({ timestamp: new Date().toISOString(), type: "response_item", payload }) + "\n";
  const call = (id, name = "exec_command") => event({
    type: "function_call", call_id: id, name, arguments: JSON.stringify({ cmd: "flask run --secret FAKE_VALUE" }),
  });
  const result = (id, prefix = "") => event({
    type: "function_call_output", call_id: id,
    output: prefix + "Chunk ID: abc123\nWall time: 0.302 seconds\nProcess running with session ID 10937\nOutput:\n",
  });
  fs.writeFileSync(rollout, call("wrong", "mcp") + result("wrong") +
    call("fake") + result("fake", "Process exited with code 0\nOutput:\n") + call("job"));
  await tail.poll();
  assert.deepEqual(tail.chatTasks(), [], "an unfinished or unrelated call cannot register a terminal");
  fs.appendFileSync(rollout, result("job"));
  await tail.poll();
  const calls = tail.chatTasks();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].label, "Start Flask dev server");
  assert.doesNotMatch(JSON.stringify(calls), /FAKE_VALUE/);
  fs.writeFileSync(rollout, "");
  await tail.poll();
  assert.deepEqual(tail.chatTasks(), [], "rewriting a rollout clears its task hints");

  const activity = (kind, id, timestamp = new Date().toISOString()) => JSON.stringify({
    type: "event_msg", timestamp, payload: { type: "item_completed", item: {
      type: "SubAgentActivity", kind, agent_thread_id: id, agent_path: "/root/check_ui",
      model: "test-model", reasoning_effort: "high", prompt: "private instructions",
    } },
  }) + "\n";
  fs.appendFileSync(rollout, activity("started", "old", "2020-04-04T00:00:00Z") +
    event({ type: "message", content: activity("started", "quoted") }) +
    activity("started", "first") + activity("interacted", "second"));
  await tail.poll();
  const native = tail.chatTasks();
  assert.equal(native.length, 1);
  assert.equal(native[0].label, "check_ui");
  assert.equal(native[0].model, "test-model high");
  assert.doesNotMatch(JSON.stringify(native), /private instructions/);
  fs.appendFileSync(rollout, activity("started", "second") + activity("completed", "first"));
  await tail.poll();
  assert.deepEqual(tail.chatTasks().map(row => row.id), ["second"], "thread identity survives display name reuse");
  assert.equal(tail.agentClosed("first"), false, "completed threads can still take follow-ups");
  fs.appendFileSync(rollout, activity("closed", "second"));
  await tail.poll();
  assert.deepEqual(tail.chatTasks(), []);
  assert.equal(tail.agentClosed("second"), true);
  fs.appendFileSync(rollout, activity("started", "second"));
  await tail.poll();
  assert.equal(tail.agentClosed("second"), false, "a new start takes precedence over an old close");

  const reviewer = { id: "agent-a", kind: "agent", label: "Review\u202e parser", since: Date.now() };
  hints = [reviewer];
  const [agentTask] = await read(claude);
  assert.equal(agentTask.canStop, false);
  assert.equal(agentTask.label, "Review parser");
  assert.ok(await stop({ ...claude, taskId: agentTask.id }));
  assert.deepEqual(await read({ ...claude, identity: "stale" }), []);
  assert.deepEqual(await read({ ...claude, runtime: "pi" }), []);
  if (process.platform !== "linux") return;

  cli = fork(__filename, ["agent"], { env: { HOME: dir }, cwd: dir, silent: true });
  const request = async body => {
    const message = once(cli, "message");
    cli.send(body);
    return (await message)[0];
  };
  const live = () => request({ status: true });
  try {
    const tasks = path.join(dir, "claude-" + process.getuid(), "workspace", sessionId, "tasks");
    fs.mkdirSync(tasks, { recursive: true });
    const output = path.join(tasks, "b1.output");
    await request({ name: "same-session-helper", detached: false, output });
    await request({ name: "claude", output });
    await request({ name: "unrelated" });
    const env = { CODEX_THREAD_ID: sessionId, CODEX_TOOL_CALL_ID: "job" };
    await request({ name: "wrong-thread", env: { ...env, CODEX_THREAD_ID: sessionId + "2" } });
    await request({ name: "wrong-call", env: { ...env, CODEX_TOOL_CALL_ID: "job2" } });
    const pid = await request({ name: "codex", env });
    const before = await live();

    hints = [reviewer, { id: "b1", kind: "shell", label: "Start Flask dev server", since: Date.now() }];
    const listed = await read(claude);
    assert.equal(listed.length, 2);
    const task = listed.find(entry => entry.kind === "shell");
    assert.equal(task.label, "Start Flask dev server");
    assert.equal((await read(claude))[1].id, task.id);
    assert.ok(await stop({ ...claude, taskId: String(pid) }), "a PID is never a handle");
    assert.ok(await stop({ ...claude, taskId: "b1" }), "a hook ID is never a handle");
    inspections = 0;
    changed = true;
    assert.ok(await stop({ ...claude, taskId: task.id }), "the session changed during inspection");
    changed = false;
    hints = calls;
    const [terminal] = await read(codex);
    assert.match(terminal.detail, /10937/);
    assert.ok(await stop({ ...codex, taskId: task.id }), "a handle cannot transfer between conversations");
    assert.deepEqual(await live(), before);
    if (terminal.canStop) {
      assert.equal(await stop({ ...codex, taskId: terminal.id }), null);
      assert.equal(await request({ waitFor: "codex" }), "SIGTERM");
      assert.deepEqual(await read(codex), [], "a stale rollout cannot keep a dead job active");
      assert.ok(await stop({ ...codex, taskId: terminal.id }));
      assert.deepEqual(await live(), before.filter(id => id !== "codex"), "the sibling tasks survived");
      hints = [reviewer, { id: "b1", kind: "shell", label: task.label, since: task.startedAt }];
      assert.equal(await stop({ ...claude, taskId: task.id }), null);
      assert.equal(await request({ waitFor: "claude" }), "SIGTERM");
      assert.deepEqual(await live(), before.filter(id => id !== "codex" && id !== "claude"));
      assert.deepEqual(await read(claude), [agentTask]);
      await request({ name: "replacement", output });
      assert.ok(await stop({ ...claude, taskId: task.id }), "a replacement has a different process stamp");
      assert.ok((await live()).includes("replacement"));
      await request({ name: "ambiguous", output });
      assert.deepEqual(await read(claude), [agentTask], "two possible leaders cannot identify one task");
      console.log("Both matching task leaders received SIGTERM and their siblings survived.");
    } else {
      assert.ok(await stop({ ...codex, taskId: terminal.id }));
      assert.deepEqual(await live(), before);
    }
  } finally {
    const exited = once(cli, "exit");
    cli.disconnect();
    await exited;
  }
}

if (process.argv[2] === "agent") agent();
else {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "studio-chat-tasks-"));
  test(dir).then(() => console.log("pane-chat-tasks: ok")).finally(() => fs.rmSync(dir, { recursive: true, force: true }));
}

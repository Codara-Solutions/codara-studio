// "Open in Chat", main side (src/main/chat-engine/handoff.ts): what it refuses,
// what it asks about, and that it answers ok only once the terminal's processes
// are confirmed gone. Also the commands a chat's settings turn into, and that
// main's startup parser accepts exactly those. No process is listed or stopped.
//
//   node scripts/test-chat-handoff-main.cjs

const path = require("node:path");
const os = require("node:os");
const fs = require("node:fs");
const assert = require("node:assert/strict");
const esbuild = require("esbuild");

const ROOT = path.resolve(__dirname, "..");
const MIN = 60_000;
const STUBS = /(^electron|\/(e2e-background|pty-manager|preferences-store|system-metrics|workspace-status|notify|agent-session-registry|terminal-agent-notify|studio-terminal-share|agent-session-store|cross-workspace-ipc|session-relay|file-log))$/;

async function load(dir, contents, name) {
  const outfile = path.join(dir, `${name}.cjs`);
  await esbuild.build({
    stdin: { contents, resolveDir: path.join(ROOT, "src"), loader: "ts" },
    bundle: true, platform: "node", format: "cjs", outfile, logLevel: "silent",
    alias: { "@shared": path.join(ROOT, "src/shared") },
    plugins: [{
      name: "stubs",
      setup(build) {
        build.onResolve({ filter: STUBS }, (args) => ({ path: args.path, namespace: "stub" }));
        build.onLoad({ filter: /.*/, namespace: "stub" }, () => ({
          contents: "module.exports = new Proxy({}, { get: (_, key) => (key === '__esModule' ? true : () => null) });",
        }));
      },
    }],
  });
  return require(outfile);
}

function setup() {
  let now = 1_000 * MIN;
  const start = now - 200 * MIN;
  const t = {
    session: { generationId: "gen-1", pid: 100, remote: false, createdAt: start, lastInputAt: 0, lastOutputAt: 0, ttyPath: "/dev/ttys1" },
    evidence: {
      excluded: false, disposing: false, attached: true, runtime: "claude", state: "idle", chipState: "idle",
      turnActive: false, pendingDone: false, pendingToolCalls: 0, backgroundRunning: 0, teammatesActive: 0,
      codexAwaitingIdle: false, lastUserInputAt: 0, lastComposerEditAt: 0, lastSubmitAt: 0, lastOutputAt: 0,
    },
    processes: [
      { pid: 100, parentPid: 1, startMs: start, command: "/bin/zsh -il" },
      { pid: 101, parentPid: 100, startMs: start, command: "node /usr/local/bin/claude" },
    ],
    quits: [], interrupts: 0, onQuit: () => { t.processes = []; t.session = null; return true; },
  };
  t.start = start;
  t.deps = {
    session: () => t.session && { ...t.session },
    evidence: () => t.evidence && { ...t.evidence },
    sessionWork: () => t.work ?? null,
    inbox: { unread: () => t.unread === true, refresh: async () => {} },
    listProcesses: async () => { t.duringList?.(); if (t.listFails) throw new Error("ps"); return t.processes; },
    terminalPids: async () => t.processes.map((entry) => entry.pid),
    watchedOnPhone: () => t.phone === true,
    quit: async (paneId, generationId) => { t.quits.push(generationId); return t.onQuit(); },
    interrupt: () => { t.interrupts += 1; t.onInterrupt?.(); },
    sleep: async (ms) => { now += ms; t.onSleep?.(); },
    now: () => now, log: () => {},
  };
  return t;
}

async function main() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "chat-handoff-main-"));
  process.on("exit", () => fs.rmSync(dir, { recursive: true, force: true }));
  const mod = await load(dir, `export * from "./main/chat-engine/handoff";`, "handoff");
  let failures = 0;
  const test = async (name, run) => {
    mod.resetChatHandoffForTests();
    try { await run(setup()); console.log(`PASS ${name}`); }
    catch (error) { failures += 1; console.log(`FAIL ${name}\n${error.stack}`); }
  };
  const release = (t, extra = {}) => mod.releaseTerminal({ paneId: "p1", runtime: "claude", action: "stop", ...extra }, t.deps);
  const risks = (result) => { assert.equal(result.kind, "confirm", JSON.stringify(result)); return result.risks.map((risk) => risk.id); };

  await test("an idle agent is stopped on its own generation and confirmed gone", async (t) => {
    assert.deepEqual(await release(t), { ok: true });
    assert.deepEqual(t.quits, ["gen-1"]);
  });
  await test("check never stops anything", async (t) => {
    assert.deepEqual(await release(t, { action: "check" }), { ok: true });
    assert.deepEqual(t.quits, []);
  });
  await test("no pty is already free", async (t) => {
    t.session = null;
    assert.deepEqual(await release(t), { ok: true });
  });
  await test("remote, phone and malformed requests are refused", async (t) => {
    t.session.remote = true;
    assert.equal((await release(t)).kind, "refused");
    t.session.remote = false;
    t.phone = true;
    assert.equal((await release(t)).kind, "refused");
    t.phone = false;
    for (const bad of [null, {}, { paneId: "p1", runtime: "bash", action: "stop" }, { paneId: "p1", runtime: "claude", action: "kill" }]) {
      assert.equal((await mod.releaseTerminal(bad, t.deps)).kind, "refused");
    }
    assert.deepEqual(t.quits, []);
  });
  await test("a working agent is busy, one waiting for an answer says so", async (t) => {
    Object.assign(t.evidence, { state: "working", chipState: "working", turnActive: true });
    assert.deepEqual(await release(t), { ok: false, kind: "busy", waitingForUser: false });
    Object.assign(t.evidence, { state: "blocked", chipState: "blocked" });
    assert.deepEqual(await release(t), { ok: false, kind: "busy", waitingForUser: true });
    assert.deepEqual(t.quits, []);
  });
  await test("an Enter the agent never worked on does not read as a turn for good", async (t) => {
    const enter = t.deps.now();
    Object.assign(t.evidence, { turnActive: true, structured: true, lastSubmitAt: enter, lastOutputAt: enter + 1_000, settledAt: enter });
    assert.equal((await release(t, { action: "check" })).kind, "busy", "the answer may still be coming");
    await t.deps.sleep(6_000);
    assert.equal((await release(t, { action: "check" })).ok, true);
    t.evidence.structured = false;
    assert.equal((await release(t, { action: "check" })).kind, "busy", "a screen alone cannot say so");
    Object.assign(t.evidence, { structured: true, state: "working", chipState: "working" });
    assert.equal((await release(t, { action: "check" })).kind, "busy");
  });

  await test("a turn that starts while the processes are listed is not cut off", async (t) => {
    t.duringList = () => Object.assign(t.evidence, { state: "working", chipState: "working", turnActive: true });
    assert.equal((await release(t)).kind, "busy");
    assert.deepEqual(t.quits, []);
  });
  await test("unlistable processes refuse", async (t) => {
    t.listFails = true;
    assert.equal((await release(t)).kind, "refused");
    assert.deepEqual(t.quits, []);
  });
  await test("background work, schedules, subagents, inbox and typed text are asked about", async (t) => {
    Object.assign(t.evidence, { chipState: "background", backgroundRunning: 1, scheduledWork: "wakeup", lastComposerEditAt: 5 });
    t.work = "active-child";
    t.unread = true;
    const asked = risks(await release(t));
    assert.deepEqual(asked, ["background", "scheduled", "subagent", "typed-text", "inbox"]);
    assert.equal((await release(t, { accepted: asked.slice(1) })).kind, "confirm");
    assert.deepEqual(t.quits, []);
    assert.deepEqual(await release(t, { accepted: asked }), { ok: true });
  });
  await test("a program the agent left running is named", async (t) => {
    t.processes.push({ pid: 110, parentPid: 101, startMs: t.start + 100 * MIN, command: "node /w/node_modules/.bin/vite" });
    const result = await release(t);
    assert.deepEqual(risks(result), ["programs"]);
    assert.match(result.risks[0].text, /node vite/);
    assert.deepEqual(await release(t, { accepted: ["programs"] }), { ok: true });
  });
  await test("a conversation that was used but not saved is asked about", async (t) => {
    assert.deepEqual(await release(t, { action: "check", startsNew: true }), { ok: true });
    t.evidence.lastSubmitAt = 5;
    assert.deepEqual(risks(await release(t, { startsNew: true })), ["new-conversation"]);
  });
  await test("a bare shell is released without a question", async (t) => {
    t.processes = t.processes.slice(0, 1);
    t.evidence = null;
    assert.deepEqual(await release(t), { ok: true });
  });
  await test("a process still alive after the stop is never reported gone, until it is", async (t) => {
    t.onQuit = () => { t.session = null; return true; };
    assert.match((await release(t)).error, /still closing/);
    assert.deepEqual(await mod.terminalOwner("p1", "claude", t.deps), { pty: false, agent: true });
    assert.equal((await release(t)).kind, "refused");
    t.listFails = true;
    assert.match((await release(t)).error, /could not confirm/);
    t.listFails = false;
    t.processes = [{ pid: 101, parentPid: 1, startMs: t.start + 9, command: "vim" }];
    assert.deepEqual(await release(t), { ok: true });
    assert.deepEqual(await mod.terminalOwner("p1", "claude", t.deps), { pty: false, agent: false });
  });
  await test("the daemon a plain Codex leaves behind does not hold the terminal", async (t) => {
    t.evidence.runtime = "codex";
    const daemon = [
      { pid: 102, parentPid: 101, startMs: t.start, command: "/h/app-server-daemon/releases/1/bin/codex app-server --listen unix:// --managed-daemon" },
      { pid: 103, parentPid: 101, startMs: t.start, command: "/h/app-server-daemon/releases/1/bin/codex app-server daemon pid-update-loop" },
    ];
    t.processes = [t.processes[0], { pid: 101, parentPid: 100, startMs: t.start, command: "codex resume abc" }, ...daemon];
    t.onQuit = () => { t.processes = daemon.map((entry) => ({ ...entry, parentPid: 1 })); t.session = null; return true; };
    assert.deepEqual(await release(t, { runtime: "codex" }), { ok: true });
    assert.deepEqual(await mod.terminalOwner("p1", "codex", t.deps), { pty: false, agent: false });
  });

  await test("a pty that restarted meanwhile is left alone", async (t) => {
    t.onQuit = () => false;
    assert.match((await release(t)).error, /restarted/);
  });
  await test("two stops at once stop once", async (t) => {
    const results = await Promise.all([release(t), release(t)]);
    assert.deepEqual(results, [{ ok: true }, { ok: true }]);
    assert.equal(t.quits.length, 1);
  });
  await test("interrupt presses once, waits, and says when nothing stopped", async (t) => {
    Object.assign(t.evidence, { state: "working", chipState: "working", turnActive: true });
    assert.match((await release(t, { action: "interrupt" })).error, /did not stop/);
    t.onInterrupt = () => Object.assign(t.evidence, { state: "idle", chipState: "idle", turnActive: false });
    assert.deepEqual(await release(t, { action: "interrupt" }), { ok: true });
    assert.equal(t.interrupts, 2);
    assert.deepEqual(t.quits, []);
  });
  await test("terminalOwner sees the agent, a bare shell and an unreadable list", async (t) => {
    assert.deepEqual(await mod.terminalOwner("p1", "claude", t.deps), { pty: true, agent: true });
    assert.deepEqual(await mod.terminalOwner("p1", "codex", t.deps), { pty: true, agent: false });
    t.listFails = true;
    assert.deepEqual(await mod.terminalOwner("p1", "claude", t.deps), { pty: true, agent: null });
  });

  const commands = await load(dir, `export * from "./renderer/src/workers/launch-commands"; export * from "./main/manual-agent-startup";`, "commands");
  const parsers = Object.entries(commands).filter(([key]) => /^parse.*Startup/.test(key));
  const accepted = (line) => parsers.some(([, parse]) => { try { return parse(line); } catch { return null; } });
  await test("settings become flags main accepts, and asking first is never dropped", async () => {
    const id = "11111111-2222-3333-4444-555555555555";
    const pointer = (runtime) => ({ runtime, sessionId: id, cwd: "/w", capturedAt: "x" });
    const cases = [
      ["claude", { model: "sonnet[1m]", effort: "high", permissionMode: "plan" }, false, /^claude --permission-mode plan .*--model 'sonnet\[1m\]' --effort high$/],
      ["claude", { permissionMode: "bypassPermissions" }, false, /--dangerously-skip-permissions/],
      ["claude", {}, true, /--permission-mode default/],
      ["codex", { model: "gpt-5", effort: "high" }, true, /--ask-for-approval on-request --sandbox workspace-write.* -m gpt-5 -c model_reasoning_effort=high$/],
      ["codex", { model: "gpt-5" }, false, /--yolo/],
      ["grok", { model: "grok-4" }, true, /^(?!.*yolo).*--model grok-4$/],
      ["pi", { model: "anthropic/claude", effort: "high" }, false, /--model anthropic\/claude --thinking high$/],
      ["omp", { effort: "low" }, false, /--thinking low$/],
    ];
    for (const [runtime, settings, asks, expected] of cases) {
      for (const base of [commands.agentLaunchCommand(runtime), commands.buildAgentResumeCommand(pointer(runtime))]) {
        const line = commands.withChatSettings(base, runtime, settings, asks);
        assert.match(line, expected);
        if (asks) assert.doesNotMatch(line, /dangerously|yolo/);
        assert.ok(accepted(line), `main does not know: ${line}`);
      }
    }
    const unsafe = commands.withChatSettings("claude --dangerously-skip-permissions", "claude", { model: "x; rm -rf /", effort: "$(id)", permissionMode: "a b" });
    assert.equal(unsafe, "claude --dangerously-skip-permissions");
    for (const line of [
      "claude", "claude --permission-mode plan --dangerously-skip-permissions", "claude --permission-mode nope",
      "codex --sandbox danger-full-access --ask-for-approval on-request", "codex --yolo --sandbox workspace-write",
      "codex --ask-for-approval on-request", "grok --model x",
    ]) assert.ok(!accepted(line), `main accepts: ${line}`);
  });

  if (failures) process.exit(1);
  console.log("chat handoff main: all passed");
}

main().catch((error) => { console.error(error); process.exit(1); });

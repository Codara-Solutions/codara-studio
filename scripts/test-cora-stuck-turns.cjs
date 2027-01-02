// Four ways a Cora chat used to end stuck or aborted. In each one the chat
// must end up processing the user's message or telling them plainly what
// happened: never an error with no way forward, never a minute of silence.
//
//   1. The user sends a message while a manager turn runs: it waits as a
//      queued message and the next turn carries it.
//   2. The user presses Send now in a direct chat: the pass that runs stops
//      quietly and the next pass carries the message.
//   3. Pi answers that it is already processing when Studio sends a turn's
//      prompt (its process is busy with a run Studio did not start, or is
//      still finishing a turn a Stop could not end): the message is processed
//      by a fresh process.
//   4. A worker already finished but Cora's codara_wait_for_workers never
//      returns: within a minute Cora is told to read the results and answers.
//
// Real run-store.ts, pi-backend.ts and pi-rpc-client.ts. Pi is a fake agent
// process: pi-rpc-client's spawn returns an in-memory child that speaks Pi's
// RPC protocol (JSON lines on stdin and stdout, the same responses and events
// as Pi), scripted per case. Every timer and Date run on scripts/fake-clock.cjs,
// so minutes of Cora's timeouts pass without waiting.
//
//   node scripts/test-cora-stuck-turns.cjs

"use strict";

const { completeStubExports } = require("./run-store-stub-exports.cjs");
const { installFakeClock } = require("./fake-clock.cjs");
const { EventEmitter } = require("node:events");
const { PassThrough, Writable } = require("node:stream");
const path = require("node:path");
const fs = require("node:fs");
const os = require("node:os");
const esbuild = require("esbuild");

const ROOT = path.resolve(__dirname, "..");
const ORCH = path.join(ROOT, "src", "main", "orchestration");
const RUN_STORE_TS = path.join(ORCH, "run-store.ts");
const PI_RPC_CLIENT_TS = path.join(ORCH, "pi-rpc-client.ts");
const STORAGE_TS = path.join(ROOT, "src", "main", "storage.ts");
const CACHE = path.join(ROOT, "node_modules", ".cache", "cora-stuck-turns-test");
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), "cora-stuck-turns-"));
const WS = "ws-stuck-turns";
const MODEL = "gpt-5.6-sol";
const ACCOUNT = "5b7e2c10-8d4a-4f3b-9e21-6c0d1a2b3f45";
// Pi's own words (agent-session.js) when a prompt reaches a streaming session.
const PI_BUSY = "Agent is already processing. Specify streamingBehavior ('steer' or 'followUp') to queue the message.";

process.env.CODARA_HOME_DIR = HOME;
process.env.SPARK_HOME_DIR = HOME;
delete process.env.CODARA_FAKE_PI_WORKERS;

// ── The fake Pi process ────────────────────────────────────────────────────
// One per PiRpcClient.start(). `script` decides what a run does; the default
// answers every prompt with one short assistant message.
const pis = [];
let nextPid = 41_000;
const harness = {
  // (pi, prompt) => async run body; `pi` has say/tool/hold helpers.
  script: null,
  // (pi) => void, called as a fake Pi process starts to exit.
  onExit: null,
};

class FakePi extends EventEmitter {
  constructor(plan) {
    super();
    this.plan = plan;
    this.role = plan.env.CODARA_FAKE_ROLE;
    this.pid = nextPid++;
    this.exitCode = null;
    this.signalCode = null;
    this.prompts = [];
    this.aborts = 0;
    this.run = null;
    this.messageSeq = 0;
    this.toolSeq = 0;
    this.buffer = "";
    this.stdout = new PassThrough();
    this.stderr = new PassThrough();
    this.stdin = new Writable({
      write: (chunk, _encoding, callback) => {
        this.buffer += chunk.toString("utf8");
        for (let newline = this.buffer.indexOf("\n"); newline >= 0; newline = this.buffer.indexOf("\n")) {
          const line = this.buffer.slice(0, newline);
          this.buffer = this.buffer.slice(newline + 1);
          if (line.trim()) this.handle(JSON.parse(line));
        }
        callback();
      },
      final: (callback) => {
        this.exit(0, null);
        callback();
      },
    });
    pis.push(this);
    setImmediate(() => this.emit("spawn"));
  }

  get alive() {
    return this.exitCode === null && this.signalCode === null;
  }

  send(record) {
    if (this.alive) this.stdout.write(`${JSON.stringify(record)}\n`);
  }

  respond(command, data) {
    this.send({ type: "response", id: command.id, command: command.type, success: true, ...(data === undefined ? {} : { data }) });
  }

  reject(command, error) {
    this.send({ type: "response", id: command.id, command: command.type, success: false, error });
  }

  handle(command) {
    if (command.type === "get_state") return this.respond(command, { sessionId: this.plan.sessionId });
    if (command.type === "abort") return this.abort(command);
    if (command.type === "prompt") {
      this.prompts.push(command);
      if (this.run) {
        if (!command.streamingBehavior) return this.reject(command, PI_BUSY);
        return this.respond(command, { disposition: "queued" });
      }
      this.respond(command, { disposition: "started" });
      return this.startRun(command.message);
    }
    if (command.type === "get_last_assistant_text") return this.respond(command, { text: null });
    return this.respond(command, {});
  }

  // A run Studio can see the start of. `body` gets helpers; when it returns
  // the run ends with agent_end and agent_settled, as Pi ends one.
  startRun(message, body = harness.script) {
    const run = { aborted: false, abortWaiters: [], ignoresAbort: false, settled: false };
    this.run = run;
    this.send({ type: "agent_start" });
    const helpers = {
      pi: this,
      message,
      say: (text) => this.say(run, text),
      tool: (name, args) => this.toolStart(run, name, args),
      toolEnd: (id, result) => this.toolEnd(run, id, result),
      // Resolves "released" when the test releases it, "aborted" when Studio
      // aborts the run.
      hold: () => new Promise((resolve) => {
        run.release = () => resolve("released");
        run.abortWaiters.push(() => resolve("aborted"));
      }),
      ignoreAbort: () => {
        run.ignoresAbort = true;
      },
    };
    const work = body ? body(helpers) : this.say(run, "Done.");
    Promise.resolve(work).then(() => this.endRun(run), () => this.endRun(run));
    return run;
  }

  say(run, text) {
    if (run.aborted || !this.alive) return;
    const id = `m-${this.pid}-${++this.messageSeq}`;
    this.send({ type: "message_start", message: { role: "assistant", id } });
    this.send({ type: "message_update", message: { role: "assistant", id }, assistantMessageEvent: { type: "text_delta", delta: text } });
    this.send({
      type: "message_end",
      message: { role: "assistant", id, content: [{ type: "text", text }], stopReason: "stop", usage: { input: 10, output: 5 } },
    });
  }

  toolStart(run, name, args = {}) {
    const id = `t-${this.pid}-${++this.toolSeq}`;
    this.send({ type: "tool_execution_start", toolCallId: id, toolName: name, args });
    return id;
  }

  toolEnd(run, id, result = "ok") {
    this.send({ type: "tool_execution_end", toolCallId: id, toolName: "tool", result: { content: [{ type: "text", text: result }] }, isError: false });
  }

  endRun(run) {
    if (run.settled) return;
    run.settled = true;
    if (this.run === run) this.run = null;
    this.send({ type: "agent_end", messages: [] });
    this.send({ type: "agent_settled", aborted: run.aborted });
    for (const waiter of run.abortResponses ?? []) waiter();
  }

  // Pi answers abort only once the session is idle again. A run whose tool
  // ignores the abort keeps the session busy, and the answer waits.
  abort(command) {
    this.aborts += 1;
    const run = this.run;
    if (!run) return this.respond(command, {});
    (run.abortResponses ??= []).push(() => this.respond(command, {}));
    if (run.ignoresAbort) return;
    run.aborted = true;
    for (const wake of run.abortWaiters.splice(0)) wake();
  }

  kill(signal = "SIGTERM") {
    this.exit(null, signal);
    return true;
  }

  exit(code, signal) {
    if (!this.alive) return;
    harness.onExit?.(this);
    this.exitCode = code;
    this.signalCode = signal;
    this.stdout.end();
    this.stderr.end();
    this.emit("exit", code, signal);
    setImmediate(() => this.emit("close", code, signal));
  }
}

globalThis.__stuckTurnsSpawn = (_command, _args, options) => new FakePi({ env: options.env, sessionId: options.env.CODARA_FAKE_SESSION });

// ── Stubs ──────────────────────────────────────────────────────────────────
const noopModule = (file, overrides) => {
  const source = fs.readFileSync(file, "utf8");
  const names = new Set();
  for (const match of source.matchAll(/export\s+(?:async\s+)?function\s+([A-Za-z_$][\w$]*)/g)) names.add(match[1]);
  return [
    overrides,
    ...[...names].filter((name) => !new RegExp(`export (async )?function ${name}\\b`).test(overrides))
      .map((name) => `export function ${name}() { return undefined; }`),
  ].join("\n");
};

const STUBS = {
  electron: `const noop = () => {};
export const app = { getPath: () => ${JSON.stringify(HOME)}, getVersion: () => "0.0.0", getName: () => "codara", isPackaged: false, on: noop, whenReady: () => Promise.resolve(), setName: noop };
export class BrowserWindow { static getAllWindows() { return []; } }
export class Notification { static isSupported() { return false; } show() {} on() {} }
export const ipcMain = { on: noop, handle: noop, removeHandler: noop };
export const shell = { openPath: noop, openExternal: noop, showItemInFolder: noop };
export const dialog = { showOpenDialog: noop, showMessageBox: noop };
export const clipboard = { readText: () => "", writeText: noop, readImage: () => null };
export const nativeImage = { createFromPath: () => null, createFromBuffer: () => null };
export const nativeTheme = { on: noop };
export const safeStorage = { isEncryptionAvailable: () => false };
export const webContents = { getAllWebContents: () => [] };
export default { app };`,
  "node-pty": `export function spawn() { throw new Error("node-pty is stubbed"); }
export function exists() { return false; }
export default { spawn, exists };`,
  // The launcher's account, auth and MCP work is not under test: plans come
  // back ready for the fake process.
  "./pi-runtime-electron": `const ACCOUNT = ${JSON.stringify(ACCOUNT)};
export async function resolveCodaraPiExecutionAccount(input) {
  return { accountProfileId: input?.preferredAccountProfileId ?? ACCOUNT, provider: input?.provider ?? "openai-codex", configDir: "/tmp/fake-home/pi" };
}
export async function resolveCodaraPiFastMode() { return false; }
export async function resolveCodaraOpenRouterApiKey() { return undefined; }
export function markUserPiRuntimeFailed() {}
export async function cleanupPiMcpBridgeConfig() {}
export async function listCodaraPiSkillNames() { return new Set(); }
export function codaraPiPaths() { return { home: "/tmp/fake-home/pi", configDir: "/tmp/fake-home/pi" }; }
const plan = (role, options, sessionId, extraEnv = {}) => ({
  command: "fake-pi", args: [], cwd: options.cwd,
  env: { CODARA_FAKE_ROLE: role, CODARA_FAKE_SESSION: sessionId, ...extraEnv },
  provider: options.provider, accountProfileId: options.accountProfileId, model: options.model,
  thinking: options.thinking, sessionId, fastMode: false, mcpConfigPath: null,
});
export async function createCodaraPiLaunchPlan(options) { return plan("manager", options, options.sessionId); }
export async function createCodaraPiWorkerLaunchPlan(options) {
  return plan("worker", options, options.runId + "-" + options.attemptId, {
    CODARA_FAKE_REPORT: options.directTask?.finalReportPath ?? "",
  });
}`,
  "../pty-manager": noopModule(path.join(ROOT, "src", "main", "pty-manager.ts"), `export function exists() { return true; }
export async function waitForResize() { return true; }`),
  // Wrappers around the real modules, keyed outside "./" so the export
  // completion leaves their re-exports alone.
  "wrap:worker-model-availability": `export * from ${JSON.stringify(path.join(ORCH, "worker-model-availability.ts"))};
export async function coraWorkerModelAvailability() { return { connected: [${JSON.stringify(MODEL)}], disconnected: [] }; }`,
  "wrap:pi-account-router": `export * from ${JSON.stringify(path.join(ORCH, "pi-account-router.ts"))};
export async function rankImplicitPiAccounts() { return []; }`,
  "pi-rpc-spawn": `export function spawn(...args) { return globalThis.__stuckTurnsSpawn(...args); }`,
  "pi-rpc-process-tree": `export function captureOwnedProcessTree() { return { pids: [] }; }
export function isOwnedProcessTreeAlive() { return false; }
export function signalOwnedProcessTree() { return 0; }`,
};

const stubPlugin = {
  name: "cora-stuck-turns-stubs",
  setup(build) {
    build.onResolve({ filter: /^(node:)?child_process$/ }, (args) =>
      args.importer === PI_RPC_CLIENT_TS ? { path: "pi-rpc-spawn", namespace: "stub" } : undefined);
    build.onResolve({ filter: /^\.\.\/owned-process-tree$/ }, (args) =>
      args.importer === PI_RPC_CLIENT_TS ? { path: "pi-rpc-process-tree", namespace: "stub" } : undefined);
    build.onResolve({ filter: /^(electron|node-pty|\.\/pi-runtime-electron|\.\.\/pty-manager)$/ }, (args) => ({ path: args.path, namespace: "stub" }));
    build.onResolve({ filter: /^\.\/(worker-model-availability|pi-account-router)$/ }, (args) =>
      args.importer === RUN_STORE_TS ? { path: `wrap:${args.path.slice(2)}`, namespace: "stub" } : undefined);
    build.onLoad({ filter: /.*/, namespace: "stub" }, (args) => ({
      contents: completeStubExports(args.path, STUBS[args.path]),
      loader: "ts",
      resolveDir: ORCH,
    }));
  },
};

// ── Checks and waiting ─────────────────────────────────────────────────────
let failures = 0;
function check(name, cond, detail) {
  if (!cond) failures += 1;
  console.log(`${cond ? "PASS" : "FAIL"} ${name}${cond || detail === undefined ? "" : ` - ${detail}`}`);
}
let completed = false;
process.on("exit", (code) => {
  fs.rmSync(HOME, { recursive: true, force: true });
  if (!completed && code === 0) {
    console.log("FAIL the harness exited before finishing its checks");
    process.exitCode = 1;
  }
});

const clock = installFakeClock({ start: Date.parse("2026-11-20T10:00:00.000Z") });
const realTick = () => new Promise((resolve) => clock.real.setTimeout(resolve, 1));

// These wait on real disk work. In larger steps the clock is past the limit
// before a busy machine has read its files.
const STARTING = 10;

/**
 * Advance the fake clock in `stepMs` steps until `condition` holds or
 * `withinMs` of fake time has passed. Real file I/O gets a real tick between
 * steps; no step waits on real time.
 */
async function until(condition, withinMs, stepMs = 250) {
  const deadline = clock.now() + withinMs;
  for (;;) {
    for (let i = 0; i < 4; i += 1) {
      if (await condition()) return true;
      await realTick();
    }
    if (clock.now() >= deadline) return Boolean(await condition());
    await clock.advance(Math.min(stepMs, deadline - clock.now()));
  }
}

function readRun(runId) {
  return JSON.parse(fs.readFileSync(path.join(HOME, "runs", runId, "run.json"), "utf8"));
}

function completeLines(text) {
  return text.slice(0, text.lastIndexOf("\n") + 1).split("\n").filter(Boolean);
}

function readEvents(runId) {
  const file = path.join(HOME, "runs", runId, "events.jsonl");
  if (!fs.existsSync(file)) return [];
  // The run appends while a check polls this file: a last line without its
  // newline is still being written and is read on the next poll.
  const text = fs.readFileSync(file, "utf8");
  return completeLines(text).map((line) => JSON.parse(line));
}

function writeRun(run) {
  fs.mkdirSync(path.join(HOME, "runs", run.id), { recursive: true });
  fs.writeFileSync(path.join(HOME, "runs", run.id, "run.json"), JSON.stringify(run, null, 2));
  return run.id;
}

/** Everything the chat shows the user for a run, as text. */
function visibleText(runId) {
  const run = readRun(runId);
  return [
    ...run.humanMessages.filter((entry) => entry.author !== "user").map((entry) => entry.message ?? ""),
    ...run.sparkCalls.map((call) => `${call.chatReply ?? ""} ${call.error ?? ""}`),
    ...readEvents(runId).filter((event) => /backend_notice|chat_turn|spark_call|system_note|run\./.test(event.type)).map((event) => event.message ?? ""),
  ].join("\n");
}

const piFor = (sessionPrefix) => pis.filter((pi) => pi.plan.sessionId?.startsWith(sessionPrefix));
const managers = () => pis.filter((pi) => pi.role === "manager");
const prompted = (text) => managers().filter((pi) => pi.prompts.some((p) => p.message.includes(text)));

async function bundle() {
  fs.mkdirSync(CACHE, { recursive: true });
  const entry = path.join(CACHE, "entry.ts");
  fs.writeFileSync(entry, `export * from ${JSON.stringify(RUN_STORE_TS)};
export { loadSettings, saveSettings } from ${JSON.stringify(STORAGE_TS)};
export { piBackend } from ${JSON.stringify(path.join(ORCH, "pi-backend.ts"))};
`);
  const outfile = path.join(CACHE, "run-store.cjs");
  await esbuild.build({
    entryPoints: [entry],
    bundle: true,
    platform: "node",
    format: "cjs",
    outfile,
    logLevel: "silent",
    packages: "external",
    tsconfig: path.join(ROOT, "tsconfig.node.json"),
    plugins: [stubPlugin],
  });
  return require(outfile);
}

function managedRun(id, overrides = {}) {
  const at = new Date(clock.now() - 60_000).toISOString();
  return {
    id,
    title: id,
    status: "paused",
    executionMode: "managed",
    chatBackend: "pi",
    chatMode: "auto",
    chatModel: MODEL,
    workspaceId: WS,
    cwd: HOME,
    artifactDir: path.join(HOME, "runs", id, "artifacts"),
    createdAt: at,
    updatedAt: at,
    conversationEpoch: 1,
    autopilot: { status: "paused", lastAction: "force_paused", stopReason: "Paused", pausedAt: at, updatedAt: at },
    steps: [],
    workerTasks: [],
    workerAttempts: [],
    humanMessages: [],
    sparkCalls: [],
    plans: [],
    assumptions: [],
    ...overrides,
  };
}

async function main() {
  fs.mkdirSync(path.join(HOME, "runs"), { recursive: true });
  const store = await bundle();

  check(
    "0: an event line still being written is left for the next read",
    JSON.stringify(completeLines('{"a":1}\n{"b":2}\n{"c":"ha')) === '["{\\"a\\":1}","{\\"b\\":2}"]' && completeLines('{"c":"ha').length === 0 && completeLines("").length === 0,
  );
  {
    const tornRun = "run-torn-event-line";
    fs.mkdirSync(path.join(HOME, "runs", tornRun), { recursive: true });
    fs.writeFileSync(path.join(HOME, "runs", tornRun, "events.jsonl"), '{"a":1}\n{"b":2}\n{"c":"ha');
    check("0: the event reader itself skips it instead of throwing", JSON.stringify(readEvents(tornRun)) === '[{"a":1},{"b":2}]');
  }

  // ── 1. A message sent while a manager turn runs ──────────────────────────
  {
    const FIRST = "Summarize the release notes.";
    const QUEUED = "Also list the breaking changes.";
    let held;
    harness.script = async ({ message, say, hold }) => {
      if (message.includes(FIRST) && !message.includes(QUEUED)) {
        held = hold;
        await hold();
        say("Here is the summary.");
        return;
      }
      say(message.includes(QUEUED) ? "Two breaking changes: none in the API, one in the config." : "Done.");
    };
    const runId = writeRun(managedRun("run-s1", {
      humanMessages: [{ id: "msg-s1", runId: "run-s1", author: "user", kind: "note", message: FIRST, attachments: [], createdAt: new Date(clock.now()).toISOString(), deliveryState: "queued", intent: "turn", conversationEpoch: 1 }],
    }));
    await store.resumeRun({ runId });
    check("1: the first turn reached Pi", await until(() => prompted(FIRST).length === 1 && held, 10_000, STARTING));
    await store.addRunMessage({ runId, author: "user", kind: "note", message: QUEUED });
    const queued = readRun(runId).humanMessages.find((entry) => entry.message === QUEUED);
    check("1: the message sent mid-turn waits as queued", queued?.deliveryState === "queued", queued?.deliveryState);
    const live = managers().find((pi) => pi.run);
    live.run.release();
    const answered = await until(() => /Two breaking changes/.test(visibleText(runId)), 60_000);
    check("1: the next turn carried the queued message and Cora answered it", answered, visibleText(runId).slice(-300));
    const acknowledged = () => readRun(runId).humanMessages.find((entry) => entry.message === QUEUED)?.deliveryState;
    check("1: the queued message is acknowledged", await until(() => acknowledged() === "acknowledged", 5_000, STARTING), acknowledged());
    check("1: it reached Pi exactly once", managers().reduce((n, pi) => n + pi.prompts.filter((p) => p.message.includes(QUEUED)).length, 0) === 1);
    check("1: no turn failed", !readRun(runId).sparkCalls.some((call) => call.status === "failed"),
      JSON.stringify(readRun(runId).sparkCalls.map((call) => [call.status, call.error])));
  }

  // ── 2. Send now in a direct chat ─────────────────────────────────────────
  // A direct chat has no manager: each pass is one Pi worker, here the real
  // runPiWorkerSession on a fake Pi process.
  {
    const FIRST = "Rename the counter in the example.";
    const QUEUED = "Also cover the empty list.";
    harness.script = async ({ pi, message, say, tool, toolEnd, hold }) => {
      const id = tool("bash", { command: "npm test" });
      if (!message.includes(QUEUED) && (await hold()) === "aborted") return;
      toolEnd(id, "12 passing");
      fs.writeFileSync(pi.plan.env.CODARA_FAKE_REPORT, JSON.stringify({
        status: "complete",
        summary: message.includes(QUEUED) ? "Covered the empty list." : "Renamed the counter.",
        files_changed: [],
        commands_run: [{ command: "npm test", exit_code: 0, summary: "12 passing" }],
        tests: [{ command: "npm test", result: "passed" }],
        proof: [], risks: [], followups: [], handoff: [],
      }));
      say(message.includes(QUEUED) ? "The empty list is covered now." : "Renamed.");
    };
    const cwd = fs.mkdtempSync(path.join(HOME, "direct-"));
    const run = await store.startAutopilot({
      workspaceId: WS,
      workspaceName: "direct",
      cwd,
      initialUserNote: FIRST,
      executionStrategy: "direct",
      chatModel: MODEL,
      chatMode: "auto",
    });
    const runId = run.id;
    check("2: the chat runs on the direct lane", run.executionMode === "direct", run.executionMode);
    const workers = () => pis.filter((pi) => pi.role === "worker" && pi.plan.sessionId.startsWith(runId));
    check("2: its first pass reached Pi", await until(() => workers()[0]?.run?.release, 10_000, STARTING),
      JSON.stringify(readRun(runId).workerAttempts.map((attempt) => [attempt.status, attempt.error])));
    await store.addRunMessage({ runId, author: "user", kind: "note", message: QUEUED });
    const queued = readRun(runId).humanMessages.find((entry) => entry.message === QUEUED);
    check("2: the message sent mid-pass waits as queued", queued?.deliveryState === "queued", queued?.deliveryState);
    let sendNowError = null;
    await store.deliverQueuedMessagesNow(runId).catch((error) => { sendNowError = error; });
    check("2: Send now does not throw", sendNowError === null, String(sendNowError));
    const done = await until(() => {
      const state = readRun(runId);
      return state.status === "complete" && state.workerAttempts.length === 2;
    }, 60_000);
    const after = readRun(runId);
    check("2: the next pass ran and the chat settled complete", done,
      JSON.stringify({ status: after.status, attempts: after.workerAttempts.map((attempt) => [attempt.status, attempt.error]) }));
    check("2: the first pass's Pi process was stopped", workers()[0] && !workers()[0].alive);
    check("2: the next pass's prompt carries the message", workers()[1]?.prompts[0]?.message.includes(QUEUED));
    const stopped = after.workerAttempts[0];
    check("2: the stopped pass is a Send now stop, not a failure",
      stopped?.status === "cancelled" && stopped?.interruptedBy === "send_now",
      JSON.stringify({ status: stopped?.status, interruptedBy: stopped?.interruptedBy, error: stopped?.error }));
    const delivered = after.humanMessages.find((entry) => entry.message === QUEUED);
    check("2: the message is acknowledged", delivered?.deliveryState === "acknowledged", delivered?.deliveryState);
    check("2: no error was shown for the stopped pass",
      !after.humanMessages.some((entry) => entry.author !== "user" && /fail|error|interrupted/i.test(entry.message ?? "")),
      JSON.stringify(after.humanMessages.filter((entry) => entry.author !== "user").map((entry) => entry.message)));
  }

  // ── 3. Pi answers that it is already processing ──────────────────────────
  // 3a: the chat's Pi process is busy with a run Studio never started (it
  // shows no turn of its own), so Pi refuses the next turn's prompt.
  {
    const FIRST = "What does the build script do?";
    const NEXT = "And the lint script?";
    harness.script = async ({ message, say }) => {
      say(message.includes(NEXT) ? "It runs the linter on src." : "It bundles the app.");
    };
    const runId = writeRun(managedRun("run-s3a", {
      humanMessages: [{ id: "msg-s3a", runId: "run-s3a", author: "user", kind: "note", message: FIRST, attachments: [], createdAt: new Date(clock.now()).toISOString(), deliveryState: "queued", intent: "turn", conversationEpoch: 1 }],
    }));
    await store.resumeRun({ runId });
    check("3a: the first turn answered", await until(() => /bundles the app/.test(visibleText(runId)) && readRun(runId).status === "complete", 30_000),
      JSON.stringify({ status: readRun(runId).status, text: visibleText(runId).slice(-200) }));
    const first = prompted(FIRST)[0];
    // A run nobody in Studio asked for, still streaming.
    first.startRun("", async ({ hold, ignoreAbort }) => { ignoreAbort(); await hold(); });
    const sentAt = clock.now();
    await store.addRunMessage({ runId, author: "user", kind: "note", message: NEXT });
    const answered = await until(() => /runs the linter/.test(visibleText(runId)), 60_000);
    check("3a: the message is processed within a minute", answered,
      JSON.stringify({ status: readRun(runId).status, text: visibleText(runId).slice(-400) }));
    check("3a: Pi refused the busy process's prompt", first.prompts.some((p) => p.message.includes(NEXT)));
    check("3a: a fresh process took the turn and the busy one was stopped",
      prompted(NEXT).some((pi) => pi !== first && pi.alive) && !first.alive);
    check("3a: the run did not fail or park", !["failed", "paused", "blocked", "cancelled"].includes(readRun(runId).status), readRun(runId).status);
    check("3a: Pi's refusal never reached the chat", !/already processing|streamingBehavior/.test(visibleText(runId)), visibleText(runId).slice(-400));
    check("3a: within 60 s of the message", clock.now() - sentAt <= 60_000, `${clock.now() - sentAt} ms`);
  }

  // 3c: Stop pressed while the busy process is being replaced: the turn
  // must not start again on a fresh process.
  {
    const FIRST = "Summarise the open issues.";
    const NEXT = "Only the labelled ones.";
    harness.script = async ({ message, say }) => {
      say(message.includes(NEXT) ? "Two are labelled." : "There are five.");
    };
    const runId = writeRun(managedRun("run-s3c", {
      humanMessages: [{ id: "msg-s3c", runId: "run-s3c", author: "user", kind: "note", message: FIRST, attachments: [], createdAt: new Date(clock.now()).toISOString(), deliveryState: "queued", intent: "turn", conversationEpoch: 1 }],
    }));
    await store.resumeRun({ runId });
    check("3c: the first turn answered", await until(() => /five/.test(visibleText(runId)) && readRun(runId).status === "complete", 30_000));
    const first = prompted(FIRST)[0];
    first.startRun("", async ({ hold, ignoreAbort }) => { ignoreAbort(); await hold(); });
    let stopped = false;
    harness.onExit = (pi) => {
      if (pi !== first || stopped) return;
      stopped = true;
      void store.forcePauseRun(runId);
    };
    await store.addRunMessage({ runId, author: "user", kind: "note", message: NEXT });
    await until(() => stopped && readRun(runId).status === "paused", 30_000);
    await until(() => false, 30_000, 1_000);
    harness.onExit = null;
    check("3c: Stop came in while the busy process was being stopped", stopped && first.prompts.some((p) => p.message.includes(NEXT)));
    check("3c: no fresh process was prompted after Stop", prompted(NEXT).every((pi) => pi === first),
      `${prompted(NEXT).filter((pi) => pi !== first).length} fresh process(es) prompted`);
    check("3c: the chat is paused", readRun(runId).status === "paused", readRun(runId).status);
  }

  // 3b: Send now while the turn waits on a worker whose wait ignores the
  // abort: Pi stays busy finishing it, which is how a message was refused
  // as "already processing" for 25 minutes.
  {
    const FIRST = "Fix the flaky upload test.";
    const NEXT = "Skip the upload test for now.";
    harness.script = async ({ message, say, tool, hold, ignoreAbort }) => {
      if (message.includes(NEXT)) return say("Skipped it; the suite is green.");
      tool("codara_wait_for_workers", { worker_task_ids: ["wt-s3b"] });
      ignoreAbort();
      await hold();
    };
    const runId = writeRun(managedRun("run-s3b", {
      humanMessages: [{ id: "msg-s3b", runId: "run-s3b", author: "user", kind: "note", message: FIRST, attachments: [], createdAt: new Date(clock.now()).toISOString(), deliveryState: "queued", intent: "turn", conversationEpoch: 1 }],
    }));
    await store.resumeRun({ runId });
    check("3b: the turn is waiting on its worker", await until(() => prompted(FIRST)[0]?.run, 10_000, STARTING));
    const waiting = prompted(FIRST)[0];
    await store.addRunMessage({ runId, author: "user", kind: "note", message: NEXT });
    const sentAt = clock.now();
    await store.deliverQueuedMessagesNow(runId);
    const answered = await until(() => /Skipped it/.test(visibleText(runId)), 60_000);
    check("3b: the message is processed within a minute", answered,
      JSON.stringify({ status: readRun(runId).status, text: visibleText(runId).slice(-400) }));
    check("3b: the busy process was never prompted with it", !waiting.prompts.some((p) => p.message.includes(NEXT)));
    check("3b: within 60 s of Send now", clock.now() - sentAt <= 60_000, `${clock.now() - sentAt} ms`);
    check("3b: Pi's refusal never reached the chat", !/already processing|streamingBehavior/.test(visibleText(runId)));
  }

  // ── 4. A worker finished but Cora's wait never returns ───────────────────
  // The worker's task is accepted with its report on disk; the manager's
  // codara_wait_for_workers call for it is in flight and its result never
  // comes back.
  {
    const FIRST = "Add a changelog entry for the release.";
    const at = new Date(clock.now() - 30_000).toISOString();
    const runDir = path.join(HOME, "runs", "run-s4");
    const reportPath = path.join(runDir, "attempts", "att-s4", "final-report.json");
    fs.mkdirSync(path.dirname(reportPath), { recursive: true });
    fs.writeFileSync(reportPath, JSON.stringify({
      status: "complete", summary: "Added the changelog entry.", files_changed: [{ path: "CHANGELOG.md", reason: "entry" }],
      commands_run: [], tests: [], proof: [], risks: [], followups: [], handoff: [],
    }));
    let resumed = null;
    harness.script = async ({ message, say, tool, hold }) => {
      if (message.includes(FIRST)) {
        tool("codara_wait_for_workers", { worker_task_ids: ["wt-s4"] });
        await hold();
        return;
      }
      resumed = message;
      say("The changelog entry is in: CHANGELOG.md has the new release.");
    };
    const runId = writeRun(managedRun("run-s4", {
      steps: [{ id: "step-s4", runId: "run-s4", title: "Changelog", goal: "Add the entry", status: "complete", kind: "worker_batch", acceptanceCriteria: [], createdAt: at, updatedAt: at }],
      workerTasks: [{
        id: "wt-s4", runId: "run-s4", stepId: "step-s4", title: "Changelog entry", description: "Add the entry.",
        status: "accepted", runtimePreference: "codex", allowedPaths: [], forbiddenPaths: [], canRunParallel: false,
        createdAt: at, updatedAt: at,
      }],
      workerAttempts: [{
        id: "att-s4", runId: "run-s4", workerTaskId: "wt-s4", status: "succeeded", runtime: "codex",
        startedAt: at, finishedAt: at, finalReportPath: reportPath, createdAt: at, updatedAt: at,
      }],
      humanMessages: [{ id: "msg-s4", runId: "run-s4", author: "user", kind: "note", message: FIRST, attachments: [], createdAt: at, deliveryState: "queued", intent: "turn", conversationEpoch: 1 }],
    }));
    await store.resumeRun({ runId });
    check("4: the manager is waiting on the finished worker", await until(() => prompted(FIRST)[0]?.run, 10_000, STARTING));
    const waitingSince = clock.now();
    const told = await until(() => /changelog entry is in/.test(visibleText(runId)), 60_000);
    check("4: within a minute Cora answers with the worker's result", told,
      JSON.stringify({ status: readRun(runId).status, waitedMs: clock.now() - waitingSince, text: visibleText(runId).slice(-300) }));
    check("4: Cora was told the worker it waited for has finished", /wt-s4/.test(resumed ?? "") && /finished/i.test(resumed ?? ""), resumed ?? "(no prompt)");
    check("4: the turn did not fail", !readRun(runId).sparkCalls.some((call) => call.status === "failed"),
      JSON.stringify(readRun(runId).sparkCalls.map((call) => [call.status, call.error])));
  }

  // 4c: when a wait counts as settled: replacement tasks, verifiers, manual review.
  {
    const task = (id, status, extra = {}) => ({ id, status, runtimePreference: "codex", ...extra });
    const settled = (tasks, ids) => store.workerWaitSettled({ workerTasks: tasks }, ids);
    check("4c: an accepted task is settled", settled([task("a", "accepted")], ["a"]));
    check("4c: a running task is not", !settled([task("a", "running")], ["a"]));
    check("4c: a failed task replaced by a running one is not",
      !settled([task("a", "failed"), task("b", "running", { supersedesTaskId: "a" })], ["a"]));
    check("4c: ... and is once the replacement settles",
      settled([task("a", "failed"), task("b", "accepted", { supersedesTaskId: "a" })], ["a"]));
    check("4c: an accepted task whose verifier still runs is not",
      !settled([task("a", "accepted", { verifierBrief: "Check it" }), task("v", "running", { autoVerifierForTaskId: "a" })], ["a"]));
    check("4c: an accepted task still due a verifier is not",
      !settled([task("a", "accepted", { verifierBrief: "Check it" })], ["a"]));
    check("4c: ... and is once the verifier settles",
      settled([task("a", "accepted", { verifierBrief: "Check it" }), task("v", "accepted", { autoVerifierForTaskId: "a" })], ["a"]));
    check("4c: a manual task waiting for review is settled",
      settled([task("a", "needs_review", { runtimePreference: "manual" })], ["a"]));
    check("4c: an unknown task or no task is not", !settled([task("a", "accepted")], ["zz"]) && !settled([task("a", "accepted")], []));
    check("4c: every task must settle", !settled([task("a", "accepted"), task("b", "running")], ["a", "b"]));
  }

  // 4b: a wait on a worker that is still running is left alone.
  {
    const FIRST = "Bump the dependencies.";
    const at = new Date(clock.now() - 30_000).toISOString();
    harness.script = async ({ message, say, tool, hold }) => {
      if (!message.includes(FIRST)) return say("Unexpected prompt.");
      tool("codara_wait_for_workers", { worker_task_ids: ["wt-s4b"] });
      await hold();
    };
    const runId = writeRun(managedRun("run-s4b", {
      steps: [{ id: "step-s4b", runId: "run-s4b", title: "Deps", goal: "Bump", status: "running", kind: "worker_batch", acceptanceCriteria: [], createdAt: at, updatedAt: at }],
      workerTasks: [{
        id: "wt-s4b", runId: "run-s4b", stepId: "step-s4b", title: "Bump deps", description: "Bump.",
        status: "running", runtimePreference: "codex", allowedPaths: [], forbiddenPaths: [], canRunParallel: false,
        createdAt: at, updatedAt: at,
      }],
      humanMessages: [{ id: "msg-s4b", runId: "run-s4b", author: "user", kind: "note", message: FIRST, attachments: [], createdAt: at, deliveryState: "queued", intent: "turn", conversationEpoch: 1 }],
    }));
    await store.resumeRun({ runId });
    check("4b: the manager is waiting on the running worker", await until(() => prompted(FIRST)[0]?.run, 10_000, STARTING));
    const waiting = prompted(FIRST)[0];
    await until(() => false, 120_000, 1_000);
    check("4b: two minutes on, the wait was not cut", waiting.aborts === 0 && waiting.prompts.length === 1 && waiting.run,
      JSON.stringify({ aborts: waiting.aborts, prompts: waiting.prompts.length }));
    await store.forcePauseRun(runId);
  }

  completed = true;
  if (failures > 0) {
    console.log(`\n${failures} check(s) failed`);
    process.exit(1);
  }
  console.log("\ncora stuck turns: ok");
  process.exit(0);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});

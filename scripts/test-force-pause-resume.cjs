// Regression harness for Resume-after-force-pause (run-msojtvqk-qjklvo).
//
// Shape of the bug: Stop force-pauses a run — every worker PTY is killed and
// its attempts are committed as cancelled — and the following Resume did
// nothing. resumeRun only routed to a fresh manager chat turn for a parked
// chat turn or a file-mention message; a force-paused run fell through to
// sendResumeSignals, which writes ESC/continue into worker handles that no
// longer exist, then committed status "running". With a pi/auto manager
// runHasMcpManager() exempts the run from the driver scheduler, so nothing at
// all was scheduled: run.json ended at status "running", last spark call
// failed, no active worker, no autopilot cycle. Wedged on the Stop button.
//
// Secondary: forcePauseRun kills PTYs and then commits the attempts as
// "cancelled", but the killed session's own exit also lands in
// launchWorkerAttempt's finish path. Whichever side of the commit that write
// landed on, one of the two orderings recorded a phantom failure (the
// reference run: attempt-msok8193 failed/exit 1 "Pi worker runtime stopped."
// during the pause), so Resume and the report surfaces showed a step that
// "failed" when it had merely been interrupted.
//
// Four layers are pinned here:
//   1. the chat route — the REAL run-store.ts, driven over a fabricated
//      run.json with the manager backend stubbed at backend-registry (the one
//      seam every provider goes through), asserting a force-paused resume with
//      zero live workers dispatches a mode="chat" manager turn whose prompt
//      names the interrupted attempts (id, task title, step) so the manager
//      can relaunch them;
//   2. the driver invariant: once resumeRun's scheduled chat turn settles on a
//      paused run, the run is never left "running" with no driver: no
//      in-flight spark call, no scheduled manager turn, no live worker.
//      Asserted for a chat turn that settles the run AND for one whose
//      provider call dies. resumeRun itself returns before that turn runs, so
//      the UI never waits a whole turn on the Resume button;
//   3. the kill race — workerExitInterruptedByForcePause reports "interrupted"
//      for both orderings of the race (pause window still open; pause commit
//      already landed on the attempt) and only for those, plus a source pin
//      that launchWorkerAttempt's finish path routes attempt status, task
//      status and the report review through it;
//   4. attribution — the note is authored "user" only so the manager turn
//      consumes it, so it carries resumeNote:true (the boardNote house
//      pattern): the timeline renders it as a system row instead of the user's
//      own bubble, and isHeuristicUserMessage never reads it as user intent.
//
//   node scripts/test-force-pause-resume.cjs
//
// Bundles the REAL run-store.ts against electron/node-pty/provider stubs and
// drives it over run.json files under a throwaway CODARA_HOME_DIR — the same
// technique as scripts/test-run-resume-guard.cjs.
//
// Exits non-zero on any failed assertion.

const { completeStubExports } = require("./run-store-stub-exports.cjs");
const path = require("node:path");
const fs = require("node:fs");
const os = require("node:os");
const esbuild = require("esbuild");

const ROOT = path.resolve(__dirname, "..");
const RUN_STORE_TS = path.join(ROOT, "src", "main", "orchestration", "run-store.ts");
const USER_INTENT_TS = path.join(ROOT, "src", "main", "orchestration", "user-intent.ts");
// Bundles live under node_modules so the externalized runtime deps (ssh2 and
// friends) still resolve from the file that requires them.
const CACHE = path.join(ROOT, "node_modules", ".cache", "cora-force-pause-resume-test");

const ELECTRON_STUB = `const noop = () => {};
export const app = { getPath: () => "/tmp", getAppPath: () => process.cwd(), getVersion: () => "0.0.0", getName: () => "codara", isPackaged: false, on: noop, whenReady: () => Promise.resolve(), setName: noop };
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
export default { app };`;

const PTY_STUB = `export function spawn() { throw new Error("node-pty is stubbed in this harness"); }
export function exists() { return false; }
export default { spawn, exists };`;

// The whole provider fleet behind one seam: run-store reaches every manager
// backend through getBackend, so a stub here means no real CLI, no network,
// and a place to observe the mode + prompt of every manager turn the store
// dispatches. disposeManagerSessions runs INSIDE forcePauseRun's kill window,
// which is exactly where the kill-race assertions need to look.
const BACKEND_REGISTRY_STUB = `const backend = (kind) => ({
  kind,
  displayName: "stub backend",
  async requestManagerDecision(input, onStream) {
    return globalThis.__coraManagerStub(input, onStream);
  },
  async disposeChat() {},
  interruptChat() {},
});
export function getBackend(kind) { return backend(kind); }
export function listBackends() { return []; }
export async function disposeManagerSessions(runId) {
  await globalThis.__coraDisposeHook?.(runId);
}`;

// Account resolution is the only other thing a manager turn touches before the
// backend call, and a throwaway CODARA_HOME_DIR has no connected accounts.
const PI_RUNTIME_STUB = `export async function listCodaraPiSkillNames() { return new Set(); }
export async function resolveCodaraPiExecutionAccount() {
  // Account resolution runs before the backend call. A throw here is recorded
  // as the turn's own failed SparkCall and goes through the startup-failure
  // policy, and the resume path must still leave a driver. The harness arms it
  // per case.
  if ((globalThis.__coraAccountFailures ?? 0) > 0) {
    globalThis.__coraAccountFailures -= 1;
    throw new Error("stub: no connected Pi account for this provider");
  }
  // Shape-checked downstream: the frozen profile id must be a lowercase UUIDv4.
  return {
    accountProfileId: "3f9a1c72-6b0e-4a2d-9c11-5e7d8a4b2f10",
    provider: "anthropic",
    configDir: "/tmp/cora-stub-pi",
  };
}
export async function resolveCodaraPiRuntime() { throw new Error("pi runtime is stubbed"); } export async function resolveCodaraPiLibrary() { throw new Error("pi runtime is stubbed"); } export async function resolveUserPiRuntime() { throw new Error("pi runtime is stubbed"); }
export function codaraPiPaths() { return { home: "/tmp/cora-stub-pi" }; }
export async function cleanupPiMcpBridgeConfig() {}
export async function createCodaraPiWorkerLaunchPlan() {
  // Armed only by the launching-stop case: hold the launch inside its startup
  // window until the test has stopped the run, then hand back a usable plan.
  if (!globalThis.__coraWorkerPlanHook) throw new Error("pi worker launch is stubbed");
  await globalThis.__coraWorkerPlanHook();
  return {
    provider: "anthropic",
    model: "claude-opus-5",
    thinking: "high",
    sessionId: "stub-session",
    mcpConfigPath: null,
    accountProfileId: "3f9a1c72-6b0e-4a2d-9c11-5e7d8a4b2f10",
  };
}`;

// The worker's display PTY and its Pi process, observable instead of real.
const PTY_MANAGER_STUB = `const noop = () => {};
export function exists() { return false; }
export async function spawn(opts) { (globalThis.__coraPtySpawns ??= []).push(opts.id); }
export function resize() {}
export async function waitForResize() {}
export async function waitForSpawn() { return false; }
export function publishOutput() {}
export function killImmediate(id) { (globalThis.__coraPtyKills ??= []).push(id); }
export function dispose() {}
export function onExit() { return noop; }
export function readTail() { return ""; }
export function tap() { return noop; }
export function write() {}`;

const PI_RPC_CLIENT_STUB = `export class PiRpcClient {
  async start() { globalThis.__coraPiStarts = (globalThis.__coraPiStarts ?? 0) + 1; }
  async prompt() { globalThis.__coraPiPrompts = (globalThis.__coraPiPrompts ?? 0) + 1; }
  onEvent() { return () => {}; }
  state() { return { phase: "running" }; }
  async abort() {}
  async stop() {}
}`;

const STUBS = {
  electron: ELECTRON_STUB,
  "node-pty": PTY_STUB,
  "./backend-registry": BACKEND_REGISTRY_STUB,
  "./pi-runtime-electron": PI_RUNTIME_STUB,
  "../pty-manager": PTY_MANAGER_STUB,
  "./pi-rpc-client": PI_RPC_CLIENT_STUB,
};

const stubPlugin = {
  name: "cora-force-pause-stubs",
  setup(build) {
    build.onResolve({ filter: /^(electron|node-pty|\.\/backend-registry|\.\/pi-runtime-electron|\.\.\/pty-manager|\.\/pi-rpc-client)$/ }, (args) => ({
      path: args.path,
      namespace: "stub",
    }));
    build.onLoad({ filter: /.*/, namespace: "stub" }, (args) => ({
      contents: completeStubExports(args.path, STUBS[args.path]),
      loader: "js",
    }));
  },
};

async function bundle(entry, name, opts = {}) {
  fs.mkdirSync(CACHE, { recursive: true });
  const outfile = path.join(CACHE, name);
  await esbuild.build({
    entryPoints: [entry],
    bundle: true,
    platform: "node",
    format: "cjs",
    outfile,
    logLevel: "silent",
    tsconfig: path.join(ROOT, "tsconfig.node.json"),
    ...opts,
  });
  return require(outfile);
}

let failures = 0;
function check(name, cond, detail) {
  if (!cond) failures += 1;
  console.log(`${cond ? "PASS" : "FAIL"} ${name}${cond || detail === undefined ? "" : ` - ${detail}`}`);
}

// A harness that stops early must never look like a pass. If main() drops a
// promise that nothing ever resolves, node drains its loop and exits 0 with no
// output at all; this turns that into a loud failure.
let completed = false;
process.on("exit", (code) => {
  if (!completed && code === 0) {
    console.log("FAIL the harness exited before finishing its checks");
    process.exitCode = 1;
  }
});

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), "cora-force-pause-resume-"));
const WS = "ws-force-pause-test";
const PAUSED_AT = "2026-08-11T09:00:00.000Z";
const NOW = "2026-08-11T09:00:05.000Z";

// The reported configuration: pi + auto, i.e. runHasMcpManager() true, which is
// what made the old fallback schedule nothing at all.
function forcePausedRun(id, overrides = {}) {
  return {
    id,
    title: "force pause resume",
    status: "paused",
    executionMode: "managed",
    chatBackend: "pi",
    chatMode: "auto",
    workspaceId: WS,
    cwd: HOME,
    artifactDir: path.join(HOME, "runs", id, "artifacts"),
    createdAt: PAUSED_AT,
    updatedAt: PAUSED_AT,
    conversationEpoch: 1,
    autopilot: {
      status: "paused",
      lastAction: "force_paused",
      stopReason: "Force-paused by user",
      pausedAt: PAUSED_AT,
      updatedAt: PAUSED_AT,
    },
    steps: [
      {
        id: "step-3",
        runId: id,
        index: 3,
        title: "Wire the parser",
        status: "running",
        acceptanceCriteria: [],
        createdAt: PAUSED_AT,
        updatedAt: PAUSED_AT,
      },
    ],
    workerTasks: [
      {
        id: "task-parser",
        runId: id,
        stepId: "step-3",
        title: "Implement the tokenizer",
        status: "cancelled",
        taskClass: "feature",
        createdBy: "spark",
        createdAt: PAUSED_AT,
        updatedAt: PAUSED_AT,
      },
    ],
    workerAttempts: [
      {
        id: "attempt-msok8193",
        runId: id,
        workerTaskId: "task-parser",
        attemptNumber: 1,
        runtime: "claude",
        cwd: HOME,
        status: "cancelled",
        startedAt: PAUSED_AT,
        finishedAt: PAUSED_AT,
      },
    ],
    humanMessages: [
      {
        id: "msg-1",
        runId: id,
        author: "user",
        kind: "note",
        message: "build the parser",
        attachments: [],
        createdAt: PAUSED_AT,
        deliveryState: "acknowledged",
        intent: "turn",
        conversationEpoch: 1,
      },
    ],
    sparkCalls: [
      {
        id: "spark-interrupted",
        runId: id,
        mode: "chat",
        model: "stub-model",
        status: "failed",
        error: "Manager turn interrupted by force pause.",
        conversationEpoch: 1,
        createdAt: PAUSED_AT,
        completedAt: PAUSED_AT,
      },
    ],
    plans: [],
    assumptions: [],
    ...overrides,
  };
}

function writeRun(run) {
  const dir = path.join(HOME, "runs", run.id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "run.json"), JSON.stringify(run, null, 2));
  return run.id;
}

function readRun(runId) {
  return JSON.parse(fs.readFileSync(path.join(HOME, "runs", runId, "run.json"), "utf8"));
}

function readEvents(runId) {
  const file = path.join(HOME, "runs", runId, "events.jsonl");
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      try {
        return JSON.parse(line);
      } catch {
        return null;
      }
    })
    .filter(Boolean);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Poll until a condition holds (scheduled drivers hand off through
// setTimeout(0) and a commit or two). Returns the final verdict rather than
// throwing, so a regression surfaces as a FAIL instead of a hung harness.
async function waitFor(condition, ms = 3000) {
  const start = Date.now();
  while (Date.now() - start < ms) {
    if (condition()) return true;
    await sleep(25);
  }
  return Boolean(condition());
}

const RESUME_NOTE_HEADER = "[Cora resume — worker attempts interrupted by the pause]";
const isResumeNote = (message) => message.message.startsWith(RESUME_NOTE_HEADER);
const findResumeNote = (run) => run.humanMessages.find(isResumeNote);
const resumeNotes = (run) => run.humanMessages.filter(isResumeNote);

// A manager turn that blocks on a human question: it settles the run without
// spawning a worker (nothing here can spawn a real PTY) and without cascading
// into another turn.
function askUserResult() {
  return {
    decision: {
      status: "ask_user",
      summary: "stub turn",
      question: "Stub harness: which way should the parser go?",
      questionCategory: "irreducible_product_scope",
      questionReason: "The stub backend always blocks so the harness settles.",
      steps: [],
      tasks: [],
    },
    durationMs: 1,
    model: "stub-model",
  };
}

// Every manager turn any run dispatches, keyed by run: a scheduled driver from
// one scenario lands while the next one is running, so a single shared log
// would mix them up.
const managerCalls = new Map();
const managerBehavior = new Map();
const callsFor = (runId) => managerCalls.get(runId) ?? [];

globalThis.__coraManagerStub = async (input) => {
  const runId = input.run.id;
  const calls = callsFor(runId);
  calls.push({ mode: input.mode, prompt: input.prompt });
  managerCalls.set(runId, calls);
  const behavior = managerBehavior.get(runId);
  return behavior ? behavior(calls) : askUserResult();
};

// A promise the harness can open by hand, so a scenario can park a manager turn
// mid-flight and inspect the run while it is genuinely "running".
function gate() {
  let open;
  const opened = new Promise((resolve) => {
    open = resolve;
  });
  return { opened, open: () => open() };
}

// Never await a gate bare: if the regression under test is "no manager turn is
// dispatched", the gate is never opened, node's event loop drains and the
// process exits 0 having printed NOTHING — a silent pass. Every wait is bounded
// and reports its verdict so the missing turn surfaces as a FAIL.
function gateOpened(g, ms = 3000) {
  return Promise.race([g.opened.then(() => true), sleep(ms).then(() => false)]);
}

/**
 * The post-condition from the design doc: after a resume, a run that says
 * "running" must have SOMETHING driving it — an in-flight manager call, a
 * scheduled manager turn (observed here as a backend call arriving AFTER
 * resumeRun returned), or a live worker (impossible in this harness: node-pty
 * is stubbed, so the run may never be left depending on one).
 *
 * A run that settled (blocked/paused/complete/failed) satisfies it trivially,
 * which is why `runningInvariantChecks` counts the evaluations that actually
 * observed a "running" run — the harness asserts at the end that the invariant
 * was exercised on a live run and not merely on settled ones.
 */
let runningInvariantChecks = 0;
function driverInvariant(run, callsAfterResumeReturned) {
  if (run.status !== "running") return { ok: true, why: `settled as ${run.status}` };
  runningInvariantChecks += 1;
  const inFlightCall = run.sparkCalls.some((call) => call.status === "started" && !call.completedAt);
  if (inFlightCall) return { ok: true, why: "running, manager call in flight" };
  if (callsAfterResumeReturned > 0) return { ok: true, why: "running, manager turn scheduled" };
  return { ok: false, why: "running with no spark call, no scheduled manager turn, no worker" };
}

async function main() {
  process.env.CODARA_HOME_DIR = HOME;
  fs.mkdirSync(path.join(HOME, "runs"), { recursive: true });

  const runStore = await bundle(RUN_STORE_TS, "run-store.cjs", {
    plugins: [stubPlugin],
    packages: "external",
  });
  // The plan rewriters' view of "what the user said": the synthetic resume note
  // must be invisible to it, exactly like the board note (see user-intent.ts).
  const userIntent = await bundle(USER_INTENT_TS, "user-intent.cjs", {
    packages: "external",
  });

  // ── 1. a force-paused resume drives the run through a chat turn ──────────
  // The turn is parked mid-flight so the invariant can be observed on a run
  // that is genuinely "running" — a settled run satisfies it for free.
  const runId = writeRun(forcePausedRun("run-force-pause-chat"));
  const chatTurnEntered = gate();
  const releaseChatTurn = gate();
  managerBehavior.set(runId, async (calls) => {
    if (calls.length === 1) {
      chatTurnEntered.open();
      await releaseChatTurn.opened;
    }
    return askUserResult();
  });
  const resumeReturned = await runStore.resumeRun({ runId }).catch((error) => {
    check("resumeRun does not throw on a force-paused run", false, error?.message);
    return readRun(runId);
  });
  check(
    "resumeRun returns the running snapshot before its chat turn finishes",
    resumeReturned.status === "running" && callsFor(runId).length <= 1,
    `${resumeReturned.status} calls=${callsFor(runId).length}`,
  );
  const chatTurnDispatched = await gateOpened(chatTurnEntered);
  const midFlight = chatTurnDispatched ? readRun(runId) : null;
  check(
    "the resumed run is running with its chat turn in flight",
    Boolean(midFlight) &&
      midFlight.status === "running" &&
      midFlight.sparkCalls.some(
        (call) => call.mode === "chat" && call.status === "started" && !call.completedAt,
      ),
    midFlight
      ? `${midFlight.status} / ${JSON.stringify(midFlight.sparkCalls.map((c) => `${c.mode}:${c.status}`))}`
      : "no chat turn was dispatched",
  );
  const midInvariant = midFlight
    ? driverInvariant(midFlight, 0)
    : { ok: false, why: "no chat turn was dispatched" };
  check(`the driver invariant holds on the live run (${midInvariant.why})`, midInvariant.ok);
  releaseChatTurn.open();
  await runStore.settleScheduledManagerWork(runId);
  const resumed = readRun(runId);
  const chatCalls = callsFor(runId);

  check(
    "a force-paused resume dispatches a manager turn",
    chatCalls.length >= 1,
    `calls=${chatCalls.length}`,
  );
  check(
    "the resume routes through the CHAT turn, not the signal fallback",
    chatCalls[0]?.mode === "chat",
    chatCalls[0]?.mode,
  );
  const persisted = readRun(runId);
  check(
    "the chat turn is recorded on the run",
    persisted.sparkCalls.some((call) => call.mode === "chat" && call.id !== "spark-interrupted"),
    JSON.stringify(persisted.sparkCalls.map((call) => `${call.id}:${call.mode}:${call.status}`)),
  );
  const resumeEvent = readEvents(runId).find(
    (event) => event.type === "run.resumed" && event.payload?.route === "chat",
  );
  check("the resume is journalled as the chat route", Boolean(resumeEvent), "no run.resumed route=chat event");
  check(
    "the resume event names the interrupted attempts",
    (resumeEvent?.payload?.interruptedAttemptIds ?? []).includes("attempt-msok8193"),
    JSON.stringify(resumeEvent?.payload?.interruptedAttemptIds),
  );

  // The manager owns retry bookkeeping, so the turn has to be TOLD what the
  // pause killed. Anything less and "Resume" resumes nothing.
  const chatPrompt = chatCalls[0]?.prompt ?? "";
  check(
    "the chat turn's prompt names the interrupted attempt id",
    chatPrompt.includes("attempt-msok8193"),
    chatPrompt.slice(0, 400),
  );
  check(
    "the chat turn's prompt names the interrupted task",
    chatPrompt.includes("Implement the tokenizer") && chatPrompt.includes("task-parser"),
  );
  check("the chat turn's prompt names the step", chatPrompt.includes('Step 3 "Wire the parser"'));
  check(
    "the chat turn's prompt asks for the interrupted work to be re-issued",
    /re-issue the work/i.test(chatPrompt),
  );

  // The context rides the house pattern for synthetic manager input: one
  // queued user note, claimed by the turn that consumed it. Every assertion
  // below is guarded on the note EXISTING: without the guard a regression that
  // stops minting it crashes the harness here and the sections after this one
  // (the kill race, the source pins) never run at all.
  const resumeNote = findResumeNote(persisted);
  check("the resume note is persisted as manager input", Boolean(resumeNote), "no resume note found");
  check(
    "the resume note was claimed by the chat turn",
    Boolean(resumeNote?.backendTurnId) &&
      persisted.sparkCalls.some(
        (call) => call.id === resumeNote.backendTurnId && call.mode === "chat",
      ),
    resumeNote?.backendTurnId,
  );
  check(
    "the resume note is no longer queued once delivered",
    Boolean(resumeNote) && resumeNote.deliveryState !== "queued",
    resumeNote ? resumeNote.deliveryState : "no resume note found",
  );

  // It is authored "user" for delivery only. Everything that reads the
  // conversation as the user's own words must be able to tell it apart, the
  // same way it tells a board note apart.
  check(
    "the resume note is flagged resumeNote so no surface reads it as the user",
    resumeNote?.resumeNote === true,
    JSON.stringify({ author: resumeNote?.author, resumeNote: resumeNote?.resumeNote }),
  );
  check(
    "resume notes are not heuristic user messages",
    Boolean(resumeNote) && userIntent.isHeuristicUserMessage(resumeNote) === false,
    resumeNote ? undefined : "no resume note found",
  );
  check(
    "latestUserRunMessageText skips the resume note",
    userIntent.latestUserRunMessageText(persisted) === "build the parser",
    userIntent.latestUserRunMessageText(persisted),
  );
  check(
    "a real user note is still heuristic user text",
    userIntent.isHeuristicUserMessage(
      persisted.humanMessages.find((message) => message.id === "msg-1"),
    ) === true,
  );

  check(
    "the settled run reports the state its chat turn reached",
    resumed.status === "blocked" && persisted.status === "blocked",
    `${resumed.status}/${persisted.status}`,
  );
  const chatCallsAtReturn = chatCalls.length;
  await sleep(200);
  const invariant = driverInvariant(readRun(runId), callsFor(runId).length - chatCallsAtReturn);
  check(`post-resume driver invariant holds (${invariant.why})`, invariant.ok);

  // ── 2. the invariant survives a chat turn whose provider call dies ───────
  // This is the exact wedge from the reference run: status "running", last
  // spark call failed, no worker, nothing scheduled. The resume must still
  // leave a driver behind.
  const deadId = "run-force-pause-dead-turn";
  const deadDriverEntered = gate();
  const releaseDeadDriver = gate();
  managerBehavior.set(deadId, async (calls) => {
    if (calls.length === 1) throw new Error("stub provider died mid-turn");
    // Park the scheduled driver so the invariant is observed while the run is
    // still "running" and that turn is genuinely in flight.
    if (calls.length === 2) {
      deadDriverEntered.open();
      await releaseDeadDriver.opened;
    }
    return askUserResult();
  });
  writeRun(forcePausedRun(deadId));
  const afterDead = await runStore.resumeRun({ runId: deadId });
  await waitFor(() => callsFor(deadId).length >= 1);
  const deadTurnCalls = callsFor(deadId);
  check(
    "a dead chat turn still took the chat route first",
    deadTurnCalls[0]?.mode === "chat",
    deadTurnCalls[0]?.mode,
  );
  check(
    "a resume whose chat turn died leaves the run running (the old wedge state)",
    afterDead.status === "running",
    afterDead.status,
  );
  // Only the chat turn itself counts; the driver after it may already be in.
  const deadCallsAtReturn = 1;
  // The scheduler hands off through setTimeout(0); give it a moment to land.
  const deadDriverArrived = await waitFor(() => callsFor(deadId).length > deadCallsAtReturn);
  check(
    "a resume whose chat turn died still schedules a driver",
    deadDriverArrived,
    `calls=${callsFor(deadId).length}, status=${afterDead.status}`,
  );
  const deadMidFlight = readRun(deadId);
  const deadInvariant = driverInvariant(
    deadMidFlight,
    callsFor(deadId).length - deadCallsAtReturn,
  );
  check(`post-resume driver invariant holds after a dead turn (${deadInvariant.why})`, deadInvariant.ok);
  releaseDeadDriver.open();
  await waitFor(() => readRun(deadId).status !== "running");

  // ── 3. a paused run with no interrupted attempt still resumes cleanly ────
  const bareId = writeRun(
    forcePausedRun("run-force-pause-bare", {
      steps: [],
      workerTasks: [],
      workerAttempts: [],
      autopilot: {
        status: "paused",
        lastAction: "paused_by_user",
        stopReason: "Paused by user",
        pausedAt: PAUSED_AT,
        updatedAt: PAUSED_AT,
      },
    }),
  );
  await runStore.resumeRun({ runId: bareId });
  await runStore.settleScheduledManagerWork(bareId);
  const bareCalls = callsFor(bareId);
  check("a paused run with no workers routes to chat too", bareCalls[0]?.mode === "chat", bareCalls[0]?.mode);
  const barePersisted = readRun(bareId);
  check("no interrupted attempts means no resume note", resumeNotes(barePersisted).length === 0);
  const bareCallsAtReturn = bareCalls.length;
  await sleep(200);
  const bareInvariant = driverInvariant(
    readRun(bareId),
    callsFor(bareId).length - bareCallsAtReturn,
  );
  check(`post-resume driver invariant holds with no prior work (${bareInvariant.why})`, bareInvariant.ok);

  // Sending a message is also Resume, but the genuine queued turn is already
  // all the manager input it needs. A generic synthetic resume note would
  // duplicate that request in the same prompt.
  const messageResumeId = writeRun(
    forcePausedRun("run-message-resume", {
      steps: [],
      workerTasks: [],
      workerAttempts: [],
      humanMessages: [
        {
          id: "msg-message-resume",
          runId: "run-message-resume",
          author: "user",
          kind: "note",
          message: "continue with the browser",
          attachments: [],
          intent: "turn",
          deliveryState: "queued",
          conversationEpoch: 1,
          createdAt: PAUSED_AT,
        },
      ],
    }),
  );
  await runStore.resumeRun({
    runId: messageResumeId,
    triggerMessageId: "msg-message-resume",
  });
  await runStore.settleScheduledManagerWork(messageResumeId);
  const messageResumePersisted = readRun(messageResumeId);
  const messageResumePrompt = callsFor(messageResumeId)[0]?.prompt ?? "";
  check(
    "message-triggered Resume does not add a synthetic duplicate turn",
    resumeNotes(messageResumePersisted).length === 0,
    JSON.stringify(resumeNotes(messageResumePersisted)),
  );
  check(
    "message-triggered Resume delivers the genuine user request once",
    (messageResumePrompt.match(/continue with the browser/g) ?? []).length === 1 &&
      !messageResumePrompt.includes("The user resumed this run"),
    messageResumePrompt.slice(0, 500),
  );

  // ── 3a. interrupted workers with a session are offered as continuable ────
  // A worker the pause cut off, one the app quit killed (boot recovery records
  // it failed with interruptedBy "app_restart"), and one that failed on its
  // own. The first two are listed with their session continuable through
  // follow_up_of; the third is not interrupted work at all.
  const continueId = "run-pause-continuable";
  const continueTask = (id, title, status) => ({
    id,
    runId: continueId,
    stepId: "step-3",
    title,
    status,
    taskClass: "feature",
    createdBy: "spark",
    createdAt: PAUSED_AT,
    updatedAt: PAUSED_AT,
  });
  const continueAttempt = (id, workerTaskId, status, extra) => ({
    id,
    runId: continueId,
    workerTaskId,
    attemptNumber: 1,
    runtime: "claude",
    model: "claude-sonnet-5",
    cwd: HOME,
    status,
    startedAt: PAUSED_AT,
    finishedAt: PAUSED_AT,
    ...extra,
  });
  writeRun(
    forcePausedRun(continueId, {
      workerTasks: [
        continueTask("task-paused", "Port the lexer", "cancelled"),
        continueTask("task-restarted", "Port the printer", "failed"),
        continueTask("task-broken", "Port the checker", "failed"),
      ],
      workerAttempts: [
        continueAttempt("attempt-paused", "task-paused", "cancelled", {
          interruptedBy: "pause",
          piSessionId: "run-pause-continuable-attempt-paused",
          contextTokens: 120_000,
        }),
        continueAttempt("attempt-restarted", "task-restarted", "failed", {
          interruptedBy: "app_restart",
          piSessionId: "run-pause-continuable-attempt-restarted",
          error: "the app closed while this worker was running; its process is gone",
        }),
        continueAttempt("attempt-broken", "task-broken", "failed", {
          piSessionId: "run-pause-continuable-attempt-broken",
          error: "tsc failed",
        }),
      ],
    }),
  );
  await runStore.resumeRun({ runId: continueId });
  await runStore.settleScheduledManagerWork(continueId);
  const continuePrompt = callsFor(continueId)[0]?.prompt ?? "";
  check(
    "a pause-interrupted worker with a session is listed as continuable",
    /task task-paused, attempt attempt-paused \(attempt #1, interrupted, continuable on claude\)/.test(continuePrompt),
    continuePrompt.slice(0, 900),
  );
  check(
    "a worker the app restart killed is listed as continuable too",
    /task task-restarted, attempt attempt-restarted \(attempt #1, interrupted, continuable on claude\)/.test(
      continuePrompt,
    ),
  );
  check(
    "the note tells the manager how to continue them",
    /follow_up_of set to that task id/.test(continuePrompt) && /app restart/.test(continuePrompt),
  );
  check(
    "a worker that failed on its own is not presented as interrupted",
    // The run-state block lists every task; only the interrupted list matters.
    !/task task-broken, attempt attempt-broken/.test(continuePrompt) &&
      !/task-broken[^\n]*(?:interrupted|continuable)/.test(continuePrompt),
  );

  // ── 3b. a run paused with its manager turn still in flight keeps that turn ──
  // The soft pauseRun path never kills the turn, so the run already has a
  // driver; a second concurrent chat turn would race the first one's decision.
  const liveTurnId = writeRun(
    forcePausedRun("run-paused-live-turn", {
      workerTasks: [],
      workerAttempts: [],
      autopilot: {
        status: "paused",
        lastAction: "paused_by_user",
        stopReason: "Paused by user",
        pausedAt: PAUSED_AT,
        updatedAt: PAUSED_AT,
      },
      sparkCalls: [
        {
          id: "spark-live",
          runId: "run-paused-live-turn",
          mode: "chat",
          model: "stub-model",
          status: "started",
          conversationEpoch: 1,
          createdAt: PAUSED_AT,
        },
      ],
    }),
  );
  const afterLiveTurn = await runStore.resumeRun({ runId: liveTurnId });
  await sleep(200);
  check(
    "a resume never opens a second turn against a live manager call",
    callsFor(liveTurnId).length === 0,
    `calls=${callsFor(liveTurnId).length}`,
  );
  const liveInvariant = driverInvariant(readRun(liveTurnId), callsFor(liveTurnId).length);
  check(
    `post-resume driver invariant holds with a live turn (${liveInvariant.why})`,
    liveInvariant.ok,
    afterLiveTurn.status,
  );

  // ── 3c. a turn whose account cannot be resolved still leaves a driver ──
  // An unresolvable account throws before the backend is asked. It must not
  // escape resumeRun with "running" already committed (no driver, and no
  // Resume button left to try again); it is recorded as the turn's own failed
  // SparkCall instead, so the startup-failure policy owns it.
  const throwId = "run-resume-turn-throws";
  const throwDriverEntered = gate();
  const releaseThrowDriver = gate();
  managerBehavior.set(throwId, async (calls) => {
    if (calls.length === 1) {
      throwDriverEntered.open();
      await releaseThrowDriver.opened;
    }
    return askUserResult();
  });
  writeRun(forcePausedRun(throwId));
  globalThis.__coraAccountFailures = 1; // exactly the resume's own chat turn
  let throwEscaped = null;
  let afterThrow = null;
  try {
    afterThrow = await runStore.resumeRun({ runId: throwId });
  } catch (error) {
    throwEscaped = error;
  }
  check(
    "a manager turn that throws before its SparkCall does not escape resumeRun",
    throwEscaped === null,
    throwEscaped?.message,
  );
  // The chat turn is scheduled, so the injected failure must outlive resumeRun.
  await waitFor(() =>
    readEvents(throwId).some((event) => event.type === "spark_call.failed"),
  );
  globalThis.__coraAccountFailures = 0;
  check(
    "the failed resume turn is journalled as its own failed call",
    readEvents(throwId).some((event) => event.type === "spark_call.failed"),
    JSON.stringify(readEvents(throwId).map((event) => event.type)),
  );
  const throwDriverArrived = await waitFor(() => callsFor(throwId).length > 0);
  check(
    "a resume whose turn threw still schedules a driver",
    throwDriverArrived,
    `calls=${callsFor(throwId).length}, status=${afterThrow?.status}`,
  );
  const throwMidFlight = readRun(throwId);
  const throwInvariant = driverInvariant(throwMidFlight, callsFor(throwId).length);
  check(
    `post-resume driver invariant holds after a thrown turn (${throwInvariant.why})`,
    throwInvariant.ok,
  );
  // The note the throwing turn never claimed is still queued, so the scheduled
  // driver picks it up instead of the interrupted work being forgotten.
  check(
    "the interrupted-attempt context survives to the scheduled driver",
    (callsFor(throwId)[0]?.prompt ?? "").includes("attempt-msok8193"),
    (callsFor(throwId)[0]?.prompt ?? "").slice(0, 200),
  );
  releaseThrowDriver.open();
  await waitFor(() => readRun(throwId).status !== "running");

  // ── 3d. Stop → Resume → Stop must not put the note in the user's composer ──
  const undoId = writeRun(forcePausedRun("run-resume-then-stop"));
  await runStore.resumeRun({ runId: undoId });
  await runStore.settleScheduledManagerWork(undoId);
  const undoPersisted = readRun(undoId);
  check(
    "the resume note is on the run before the second Stop",
    Boolean(findResumeNote(undoPersisted)),
    "no resume note found",
  );
  const undone = await runStore.stopAndUndoPending(undoId);
  check(
    "Stop after a resume never restores the synthetic note into the composer",
    !(undone.restoredText ?? "").includes(RESUME_NOTE_HEADER),
    JSON.stringify(undone.restoredText),
  );
  // Rewinding PAST the note is correct — it is undelivered manager input like
  // any other pending turn — so the note leaves the transcript with it; only
  // the composer restore had to learn to skip it.
  check("Stop after a resume rewinds past the synthetic note", resumeNotes(readRun(undoId)).length === 0);
  check(
    "Stop after a resume lands the undo",
    readRun(undoId).autopilot?.lastAction === "undo",
    JSON.stringify(readRun(undoId).autopilot),
  );

  // ── 3e. automation runs keep the signal path (nudgeBoardManager's rule) ────
  const automationId = writeRun(
    forcePausedRun("run-automation-paused", {
      automationId: "automation-1",
      autopilot: {
        status: "paused",
        lastAction: "paused_by_user",
        stopReason: "Paused by user",
        pausedAt: PAUSED_AT,
        updatedAt: PAUSED_AT,
      },
    }),
  );
  await runStore.resumeRun({ runId: automationId });
  await sleep(200);
  // The automation loop owns an automation's drive, and it has no
  // conversational manager to hand a synthetic note to — so no chat turn and no
  // note, exactly like nudgeBoardManager refuses to nudge one.
  check(
    "an automation run never takes the chat route",
    callsFor(automationId).length === 0,
    `calls=${callsFor(automationId).length}`,
  );
  check(
    "an automation run gets no synthetic resume note",
    resumeNotes(readRun(automationId)).length === 0,
  );

  // ── 3f. a resume note stranded by a second Stop is superseded, not stacked ──
  // forcePauseRun re-homes input a live call OWNED; a note that was queued and
  // never claimed keeps its old epoch, where queuedManagerInputMessages can
  // never see it again.
  const strandedId = writeRun(
    forcePausedRun("run-stranded-resume-note", {
      conversationEpoch: 2,
      humanMessages: [
        {
          id: "msg-1",
          runId: "run-stranded-resume-note",
          author: "user",
          kind: "note",
          message: "build the parser",
          attachments: [],
          createdAt: PAUSED_AT,
          deliveryState: "acknowledged",
          intent: "turn",
          conversationEpoch: 1,
        },
        {
          id: "msg-stranded-note",
          runId: "run-stranded-resume-note",
          author: "user",
          kind: "note",
          resumeNote: true,
          message: `${RESUME_NOTE_HEADER}\nstale list from the previous resume`,
          intent: "turn",
          deliveryState: "queued",
          conversationEpoch: 1,
          createdAt: PAUSED_AT,
        },
      ],
      sparkCalls: [
        {
          id: "spark-interrupted",
          runId: "run-stranded-resume-note",
          mode: "chat",
          model: "stub-model",
          status: "failed",
          error: "Manager turn interrupted by force pause.",
          conversationEpoch: 2,
          createdAt: PAUSED_AT,
          completedAt: PAUSED_AT,
        },
      ],
    }),
  );
  await runStore.resumeRun({ runId: strandedId });
  await runStore.settleScheduledManagerWork(strandedId);
  const strandedPersisted = readRun(strandedId);
  const strandedNotes = resumeNotes(strandedPersisted);
  check(
    "the stranded note is superseded rather than left queued forever",
    strandedNotes.find((note) => note.id === "msg-stranded-note")?.deliveryState === "cancelled",
    strandedNotes.find((note) => note.id === "msg-stranded-note")?.deliveryState,
  );
  const freshNote = strandedNotes.find((note) => note.id !== "msg-stranded-note");
  check(
    "a fresh, deliverable note is written in the current epoch",
    Boolean(freshNote) && (freshNote.conversationEpoch ?? 0) === 2,
    JSON.stringify({ found: Boolean(freshNote), epoch: freshNote?.conversationEpoch }),
  );
  check(
    "the fresh note carries the CURRENT interrupted attempt, not the stale text",
    Boolean(freshNote?.message.includes("attempt-msok8193")),
  );
  check("exactly one resume note is ever live", strandedNotes.length === 2, `notes=${strandedNotes.length}`);

  // ...but a note still queued in the CURRENT epoch is live input: a second
  // resume must not stack another one on top of it.
  const liveNoteId = writeRun(
    forcePausedRun("run-live-resume-note", {
      humanMessages: [
        {
          id: "msg-live-note",
          runId: "run-live-resume-note",
          author: "user",
          kind: "note",
          resumeNote: true,
          message: `${RESUME_NOTE_HEADER}\nalready queued for the next turn`,
          intent: "turn",
          deliveryState: "queued",
          conversationEpoch: 1,
          createdAt: PAUSED_AT,
        },
      ],
    }),
  );
  await runStore.resumeRun({ runId: liveNoteId });
  await runStore.settleScheduledManagerWork(liveNoteId);
  check(
    "a resume note still queued in this conversation is not duplicated",
    resumeNotes(readRun(liveNoteId)).length === 1,
    `notes=${resumeNotes(readRun(liveNoteId)).length}`,
  );

  // ── 4. the kill race: a worker that dies inside a force pause is cancelled ──
  const raceId = writeRun(
    forcePausedRun("run-force-pause-race", {
      status: "running",
      autopilot: { status: "running", lastAction: "resumed_by_user", updatedAt: NOW },
      workerTasks: [
        {
          id: "task-parser",
          runId: "run-force-pause-race",
          stepId: "step-3",
          title: "Implement the tokenizer",
          status: "running",
          taskClass: "feature",
          createdBy: "spark",
          createdAt: PAUSED_AT,
          updatedAt: PAUSED_AT,
        },
      ],
      workerAttempts: [
        {
          id: "attempt-msok8193",
          runId: "run-force-pause-race",
          workerTaskId: "task-parser",
          attemptNumber: 1,
          runtime: "claude",
          cwd: HOME,
          status: "running",
          startedAt: PAUSED_AT,
        },
      ],
      sparkCalls: [],
    }),
  );

  const insidePauseWindow = [];
  globalThis.__coraDisposeHook = (disposingRunId) => {
    // disposeManagerSessions is forcePauseRun's FIRST teardown step, so this
    // fires before any PTY is killed — the earliest an exit can race the pause.
    insidePauseWindow.push({
      runId: disposingRunId,
      liveWorkerExit: runStore.workerExitInterruptedByForcePause({
        runId: disposingRunId,
        exitCode: 1,
        attemptStatus: "running",
      }),
      cleanExit: runStore.workerExitInterruptedByForcePause({
        runId: disposingRunId,
        exitCode: 0,
        attemptStatus: "running",
      }),
      otherRun: runStore.workerExitInterruptedByForcePause({
        runId: "run-some-other-run",
        exitCode: 1,
        attemptStatus: "running",
      }),
    });
  };
  const paused = await runStore.forcePauseRun(raceId);
  globalThis.__coraDisposeHook = undefined;

  check("force pause commits the run as paused", paused.status === "paused", paused.status);
  check("the force pause opened its window", insidePauseWindow.length === 1);
  check(
    "an attempt that dies inside the pause window records as interrupted",
    insidePauseWindow[0]?.liveWorkerExit === true,
  );
  check(
    "a clean exit inside the pause window is never rewritten",
    insidePauseWindow[0]?.cleanExit === false,
  );
  check(
    "the pause window is scoped to its own run",
    insidePauseWindow[0]?.otherRun === false,
  );
  check(
    "the window closes once the pause is committed",
    runStore.workerExitInterruptedByForcePause({
      runId: raceId,
      exitCode: 1,
      attemptStatus: "running",
    }) === false,
  );
  // The other ordering of the same race: the pause commit already cancelled the
  // attempt and the killed session's exit lands afterwards. It must not
  // overwrite "cancelled" with "failed".
  check(
    "an exit landing after the pause commit keeps the cancelled verdict",
    runStore.workerExitInterruptedByForcePause({
      runId: raceId,
      exitCode: 1,
      attemptStatus: "cancelled",
    }) === true,
  );
  // ...and a genuine failure outside any pause is still a failure.
  check(
    "a failure outside a pause window still records failed",
    runStore.workerExitInterruptedByForcePause({
      runId: raceId,
      exitCode: 1,
      attemptStatus: "finishing",
    }) === false,
  );

  // Two overlapping Stops on one run (double click, Stop + stopAndUndoPending):
  // the first to finish must not close the window under the second.
  const overlapId = writeRun(
    forcePausedRun("run-force-pause-overlap", {
      status: "running",
      autopilot: { status: "running", lastAction: "resumed_by_user", updatedAt: NOW },
      sparkCalls: [],
    }),
  );
  let overlapEntries = 0;
  const overlapWindowSeen = [];
  globalThis.__coraDisposeHook = async (disposingRunId) => {
    overlapEntries += 1;
    if (overlapEntries === 1) await sleep(60);
    overlapWindowSeen.push(
      runStore.workerExitInterruptedByForcePause({
        runId: disposingRunId,
        exitCode: 1,
        attemptStatus: "running",
      }),
    );
  };
  await Promise.all([runStore.forcePauseRun(overlapId), runStore.forcePauseRun(overlapId)]);
  globalThis.__coraDisposeHook = undefined;
  check(
    "overlapping force pauses each see an open window",
    overlapWindowSeen.length === 2 && overlapWindowSeen.every(Boolean),
    JSON.stringify(overlapWindowSeen),
  );
  check(
    "overlapping force pauses close the window exactly once",
    runStore.workerExitInterruptedByForcePause({
      runId: overlapId,
      exitCode: 1,
      attemptStatus: "running",
    }) === false,
  );

  // ── 4b. cancel tears down like Stop ─────────────────────────────────────
  // `cora chat cancel` used to send only ESC: the manager turn kept going and
  // each worker exit landed as a failure that overwrote the cancelled task and
  // revived the skipped step.
  const cancelId = writeRun(
    forcePausedRun("run-cancel-teardown", {
      status: "running",
      autopilot: { status: "running", lastAction: "resumed_by_user", updatedAt: NOW },
      steps: [
        {
          id: "step-3",
          runId: "run-cancel-teardown",
          title: "Wire the parser",
          status: "running",
          createdAt: PAUSED_AT,
          updatedAt: PAUSED_AT,
        },
      ],
      workerTasks: [
        {
          id: "task-parser",
          runId: "run-cancel-teardown",
          stepId: "step-3",
          title: "Implement the tokenizer",
          status: "running",
          taskClass: "feature",
          createdBy: "spark",
          createdAt: PAUSED_AT,
          updatedAt: PAUSED_AT,
        },
      ],
      workerAttempts: [
        {
          id: "attempt-cancel",
          runId: "run-cancel-teardown",
          workerTaskId: "task-parser",
          attemptNumber: 1,
          runtime: "claude",
          cwd: HOME,
          status: "running",
          startedAt: PAUSED_AT,
        },
      ],
      sparkCalls: [
        {
          id: "spark-live-at-cancel",
          runId: "run-cancel-teardown",
          mode: "chat",
          model: "stub-model",
          status: "started",
          conversationEpoch: 1,
          createdAt: PAUSED_AT,
        },
      ],
    }),
  );
  const cancelWindow = [];
  globalThis.__coraDisposeHook = (disposingRunId) => {
    cancelWindow.push(
      runStore.workerExitInterruptedByForcePause({
        runId: disposingRunId,
        exitCode: 1,
        attemptStatus: "running",
      }),
    );
  };
  await runStore.cancelRun({ runId: cancelId, reason: "cancelled from the CLI" });
  globalThis.__coraDisposeHook = undefined;
  const cancelled = readRun(cancelId);
  check(
    "cancel disposes the manager session inside the interrupt window",
    cancelWindow.length === 1 && cancelWindow[0] === true,
    JSON.stringify(cancelWindow),
  );
  check(
    "cancel records the live attempt cancelled, so its exit reads as interrupted",
    cancelled.workerAttempts[0]?.status === "cancelled" &&
      runStore.workerExitInterruptedByForcePause({
        runId: cancelId,
        exitCode: 1,
        attemptStatus: cancelled.workerAttempts[0]?.status,
      }),
    cancelled.workerAttempts[0]?.status,
  );
  check(
    "cancel fails the live manager call",
    cancelled.sparkCalls.find((call) => call.id === "spark-live-at-cancel")?.status === "failed",
  );
  check(
    "cancel leaves the task cancelled and the step skipped",
    cancelled.workerTasks[0]?.status === "cancelled" && cancelled.steps[0]?.status === "skipped",
    `${cancelled.workerTasks[0]?.status}/${cancelled.steps[0]?.status}`,
  );

  // ── 4b1. a Stop that lands while a worker is still starting ──────────────
  // The attempt is "launching" but has no live process yet (account, launch
  // plan and Pi startup are still in flight). The Stop used to find nothing to
  // kill, and the worker then ran its whole task in the paused run.
  const launchingRun = (id) => {
    const stepId = `step-${id}`;
    const taskId = `task-${id}`;
    const attemptId = `attempt-${id}`;
    const attemptDir = path.join(HOME, "runs", id, "steps", stepId, "workers", taskId, "attempts", attemptId);
    fs.mkdirSync(attemptDir, { recursive: true });
    fs.writeFileSync(path.join(attemptDir, "prompt.md"), "Build the parser.\n");
    writeRun(
      forcePausedRun(id, {
        status: "running",
        autopilot: { status: "running", lastAction: "started", updatedAt: NOW },
        sparkCalls: [],
        steps: [
          {
            id: stepId,
            runId: id,
            index: 1,
            title: "Build",
            goal: "Build",
            kind: "worker_batch",
            status: "running",
            plannedAgents: [],
            acceptanceCriteria: [],
            verificationCommands: [],
            workerTaskIds: [taskId],
            createdAt: NOW,
            updatedAt: NOW,
          },
        ],
        workerTasks: [
          {
            id: taskId,
            runId: id,
            stepId,
            title: "build the parser",
            description: "Build the parser.",
            status: "queued",
            runtimePreference: "claude",
            allowedPaths: [],
            forbiddenPaths: [],
            expectedOutputs: [],
            verificationCommands: [],
            canRunParallel: false,
            conflictsWith: [],
            taskClass: "verifier",
            createdBy: "spark",
            createdAt: NOW,
            updatedAt: NOW,
          },
        ],
        workerAttempts: [
          {
            id: attemptId,
            runId: id,
            workerTaskId: taskId,
            attemptNumber: 1,
            runtime: "claude",
            cwd: HOME,
            status: "prompt_ready",
            createdAt: NOW,
          },
        ],
      }),
    );
    return { id, taskId, attemptId };
  };
  const stopWhileLaunching = async (fixture, stop) => {
    let releasePlan = () => {};
    const planReached = new Promise((resolve) => {
      globalThis.__coraWorkerPlanHook = () => {
        resolve(true);
        return new Promise((release) => {
          releasePlan = release;
        });
      };
    });
    globalThis.__coraPiStarts = 0;
    globalThis.__coraPiPrompts = 0;
    globalThis.__coraPtyKills = [];
    const launch = runStore
      .launchWorkerAttempt({ runId: fixture.id, attemptId: fixture.attemptId })
      .catch((error) => error);
    const reached = await Promise.race([planReached, sleep(10_000).then(() => false)]);
    await stop(fixture.id);
    releasePlan();
    const launchResult = await launch;
    globalThis.__coraWorkerPlanHook = undefined;
    const after = readRun(fixture.id);
    return {
      reached,
      launchError: launchResult instanceof Error ? launchResult.message : null,
      run: after,
      attempt: after.workerAttempts.find((item) => item.id === fixture.attemptId),
      task: after.workerTasks.find((item) => item.id === fixture.taskId),
      piStarts: globalThis.__coraPiStarts,
      piPrompts: globalThis.__coraPiPrompts,
      ptyKills: [...globalThis.__coraPtyKills],
    };
  };

  const pausedLaunch = await stopWhileLaunching(launchingRun("run-pause-launching"), (id) =>
    runStore.forcePauseRun(id),
  );
  check("the launch reached its startup window before the Stop", pausedLaunch.reached === true);
  check("a launch stopped mid-startup does not throw", pausedLaunch.launchError === null, pausedLaunch.launchError);
  check("Stop during startup keeps the run paused", pausedLaunch.run.status === "paused", pausedLaunch.run.status);
  check(
    "Stop during startup cancels the launching attempt",
    pausedLaunch.attempt?.status === "cancelled",
    pausedLaunch.attempt?.status,
  );
  check(
    "Stop during startup cancels its task",
    pausedLaunch.task?.status === "cancelled",
    pausedLaunch.task?.status,
  );
  check(
    "a pause marks the attempt it stopped as interrupted, so its session may be continued",
    pausedLaunch.attempt?.interruptedBy === "pause",
    pausedLaunch.attempt?.interruptedBy,
  );
  check(
    "a worker stopped during startup never starts Pi or receives its prompt",
    pausedLaunch.piStarts === 0 && pausedLaunch.piPrompts === 0,
    JSON.stringify({ starts: pausedLaunch.piStarts, prompts: pausedLaunch.piPrompts }),
  );
  check(
    "Stop during startup closes the worker's display terminal",
    pausedLaunch.ptyKills.includes("attempt-run-pause-launching"),
    JSON.stringify(pausedLaunch.ptyKills),
  );

  // Cancel kills before it commits and has no pause window, so a worker exit
  // that lands first still sees a live attempt status. The aborted launch
  // entry is what must classify that exit as the stop's, not a failure that
  // gets reviewed.
  let cancelExitIsStop = null;
  const cancelledLaunch = await stopWhileLaunching(launchingRun("run-cancel-launching"), async (id) => {
    await runStore.cancelRun({ runId: id, reason: "test cancel" });
    cancelExitIsStop = runStore.workerExitInterruptedByForcePause({
      runId: id,
      attemptId: "attempt-run-cancel-launching",
      exitCode: 1,
      attemptStatus: "running",
    });
  });
  check(
    "a worker exit that beats Cancel's commit is still an interruption, not a failure",
    cancelExitIsStop === true,
    String(cancelExitIsStop),
  );
  check("Cancel during startup cancels the run", cancelledLaunch.run.status === "cancelled", cancelledLaunch.run.status);
  check(
    "Cancel during startup cancels the launching attempt and its task",
    cancelledLaunch.attempt?.status === "cancelled" && cancelledLaunch.task?.status === "cancelled",
    JSON.stringify({ attempt: cancelledLaunch.attempt?.status, task: cancelledLaunch.task?.status }),
  );
  check(
    "a cancelled run's attempt is not marked as continuable interrupted work",
    cancelledLaunch.attempt?.interruptedBy === undefined,
    cancelledLaunch.attempt?.interruptedBy,
  );
  check(
    "a worker cancelled during startup never receives its prompt",
    cancelledLaunch.piPrompts === 0,
    String(cancelledLaunch.piPrompts),
  );

  // ── 4b2. the Runs inspector's per-worker Stop, Retry, and log ───────────
  {
    const fixture = launchingRun("run-stop-one-worker");
    const stoppedLaunch = await stopWhileLaunching(fixture, (id) =>
      runStore.stopWorkerAttempt(id, fixture.attemptId),
    );
    check(
      "Stop worker cancels that worker while it is still starting",
      stoppedLaunch.attempt?.status === "cancelled" && stoppedLaunch.task?.status === "cancelled",
      JSON.stringify({ attempt: stoppedLaunch.attempt?.status, task: stoppedLaunch.task?.status }),
    );
    check(
      "Stop worker leaves the run itself running",
      stoppedLaunch.run.status === "running",
      stoppedLaunch.run.status,
    );
    check(
      "a worker stopped while starting never starts Pi",
      stoppedLaunch.piStarts === 0 && stoppedLaunch.piPrompts === 0,
      JSON.stringify({ starts: stoppedLaunch.piStarts, prompts: stoppedLaunch.piPrompts }),
    );
    check(
      "the stopped worker's step is not failed",
      stoppedLaunch.run.steps[0]?.status !== "failed",
      stoppedLaunch.run.steps[0]?.status,
    );

    // Retry runs the task again as a NEW attempt; the stopped one stays put.
    globalThis.__coraWorkerPlanHook = () => new Promise(() => {});
    const retried = await runStore.retryWorkerTask(fixture.id, fixture.taskId).catch((error) => error);
    check("Retry worker accepts a stopped worker", !(retried instanceof Error), retried?.message);
    const afterRetry = readRun(fixture.id);
    const retryAttempts = afterRetry.workerAttempts.filter((item) => item.workerTaskId === fixture.taskId);
    check(
      "Retry worker adds a second attempt and keeps the first",
      retryAttempts.length === 2 &&
        retryAttempts.some((item) => item.id === fixture.attemptId && item.status === "cancelled"),
      JSON.stringify(retryAttempts.map((item) => `${item.id}:${item.status}`)),
    );
    const newAttempt = retryAttempts.find((item) => item.id !== fixture.attemptId);
    if (newAttempt) await runStore.stopWorkerAttempt(fixture.id, newAttempt.id).catch(() => undefined);
    globalThis.__coraWorkerPlanHook = undefined;
    await sleep(50);

    const pausedFixture = launchingRun("run-retry-paused");
    const pausedRun = readRun(pausedFixture.id);
    pausedRun.status = "paused";
    pausedRun.workerTasks[0].status = "failed";
    pausedRun.workerAttempts[0].status = "failed";
    writeRun(pausedRun);
    await runStore.getRun(pausedFixture.id);
    const refused = await runStore
      .retryWorkerTask(pausedFixture.id, pausedFixture.taskId)
      .catch((error) => error);
    check(
      "Retry worker refuses a paused run and says why",
      refused instanceof Error && /Resume the run/.test(refused.message),
      refused?.message,
    );

    // A partial worker parks its step at completed_unverified; retrying that
    // blocked worker is the decision the step waits on, so it reopens.
    const blockedFixture = launchingRun("run-retry-blocked");
    const blockedRun = readRun(blockedFixture.id);
    blockedRun.status = "reviewing";
    blockedRun.steps[0].status = "completed_unverified";
    blockedRun.workerTasks[0].status = "blocked";
    blockedRun.workerAttempts[0].status = "succeeded";
    writeRun(blockedRun);
    await runStore.getRun(blockedFixture.id);
    globalThis.__coraWorkerPlanHook = () => new Promise(() => {});
    const blockedRetry = await runStore
      .retryWorkerTask(blockedFixture.id, blockedFixture.taskId)
      .catch((error) => error);
    const afterBlockedRetry = readRun(blockedFixture.id);
    check(
      "Retry worker reopens the unverified step of a partially finished worker",
      !(blockedRetry instanceof Error) &&
        afterBlockedRetry.steps[0].status === "running" &&
        afterBlockedRetry.workerAttempts.length === 2,
      blockedRetry instanceof Error
        ? blockedRetry.message
        : JSON.stringify({ step: afterBlockedRetry.steps[0].status, attempts: afterBlockedRetry.workerAttempts.length }),
    );
    const blockedNew = afterBlockedRetry.workerAttempts.find((item) => item.id !== blockedFixture.attemptId);
    if (blockedNew) await runStore.stopWorkerAttempt(blockedFixture.id, blockedNew.id).catch(() => undefined);
    globalThis.__coraWorkerPlanHook = undefined;
    await sleep(50);

    // The log is read from the attempt's own record, confined to its run.
    const logFixture = launchingRun("run-worker-log");
    const logRun = readRun(logFixture.id);
    const logDir = path.join(HOME, "runs", logFixture.id, "logs");
    fs.mkdirSync(logDir, { recursive: true });
    fs.writeFileSync(
      path.join(logDir, "stdout.log"),
      "\x1b[2J\x1b[H  CORA PI WORKER\r\nread the parser\nran npm test\n",
    );
    const outside = path.join(HOME, "outside.log");
    fs.writeFileSync(outside, "secret");
    logRun.workerAttempts[0].status = "failed";
    logRun.workerAttempts[0].stdoutLogPath = path.join(logDir, "stdout.log");
    logRun.workerAttempts.push({
      ...logRun.workerAttempts[0],
      id: "attempt-outside-log",
      attemptNumber: 2,
      stdoutLogPath: outside,
    });
    writeRun(logRun);
    const log = await runStore.readWorkerAttemptLog(logFixture.id, logFixture.attemptId).catch((error) => error);
    check(
      "a worker's log is readable after its terminal is gone",
      !(log instanceof Error) && log?.text.includes("ran npm test") && log.truncated === false,
      log instanceof Error ? log.message : JSON.stringify(log),
    );
    check(
      "the log reads as plain text, without the pane's terminal escapes",
      !(log instanceof Error) && !log?.text.includes("\x1b") && log?.text.includes("CORA PI WORKER"),
      log instanceof Error ? log.message : JSON.stringify(log?.text),
    );
    const escaped = await runStore
      .readWorkerAttemptLog(logFixture.id, "attempt-outside-log")
      .catch((error) => error);
    check(
      "a log path outside the run is refused",
      escaped instanceof Error && /outside its run artifacts/.test(escaped.message),
      escaped instanceof Error ? escaped.message : JSON.stringify(escaped),
    );
  }

  // ── 4b3. the live-activity poll carries only live attempts' readouts ────
  {
    const activityRun = forcePausedRun("run-live-activity", {
      status: "running",
      workerAttempts: [
        {
          id: "attempt-live-activity",
          runId: "run-live-activity",
          workerTaskId: "task-parser",
          attemptNumber: 2,
          runtime: "claude",
          cwd: HOME,
          status: "running",
          startedAt: NOW,
          runtimeActivity: "Run command · npm test",
          runtimeActivityAt: NOW,
        },
        {
          id: "attempt-done-activity",
          runId: "run-live-activity",
          workerTaskId: "task-parser",
          attemptNumber: 1,
          runtime: "claude",
          cwd: HOME,
          status: "failed",
          runtimeActivity: "stale",
        },
      ],
    });
    writeRun(activityRun);
    writeRun({ ...activityRun, id: "run-live-activity-other", workspaceId: "ws-other" });
    await runStore.getRun("run-live-activity");
    await runStore.getRun("run-live-activity-other");
    const live = runStore.liveWorkerActivity(WS).filter((item) => item.runId === "run-live-activity");
    check(
      "the activity poll returns the live attempt's readout and nothing else",
      live.length === 1 &&
        live[0].attemptId === "attempt-live-activity" &&
        live[0].runtimeActivity === "Run command · npm test",
      JSON.stringify(live),
    );
    check(
      "the activity poll is scoped to its workspace",
      runStore.liveWorkerActivity("ws-other").every((item) => item.runId === "run-live-activity-other"),
    );
  }

  // ── 4c. the quit guard counts only work a quit would kill ───────────────
  {
    const before = runStore.liveWorkForQuit();
    const withCall = (id, status, executionMode) =>
      forcePausedRun(id, {
        status,
        executionMode,
        workerTasks: [],
        workerAttempts: [],
        sparkCalls: [{ id: `call-${id}`, mode: "chat", status: "started", startedAt: NOW }],
      });
    for (const run of [
      withCall("run-quit-live-chat", "running", "managed"),
      withCall("run-quit-live-loom", "running", "direct"),
      withCall("run-quit-paused", "paused", "managed"),
      { ...withCall("run-quit-idle", "running", "managed"), sparkCalls: [] },
    ]) {
      writeRun(run);
      await runStore.getRun(run.id);
    }
    const after = runStore.liveWorkForQuit();
    check(
      "a chat with a manager turn in flight counts as live work",
      after.chats === before.chats + 1,
      JSON.stringify({ before, after }),
    );
    check(
      "an automation run with a turn in flight is counted as an automation",
      after.automations === before.automations + 1,
      JSON.stringify({ before, after }),
    );
    const indexSource = fs.readFileSync(path.join(ROOT, "src", "main", "index.ts"), "utf8");
    const beforeQuit = indexSource.slice(indexSource.indexOf('app.on("before-quit"'));
    check(
      "before-quit asks before it starts tearing down live work",
      beforeQuit.indexOf("confirmQuitWithLiveWork()") !== -1 &&
        beforeQuit.indexOf("confirmQuitWithLiveWork()") < beforeQuit.indexOf("cleanupRan = true"),
    );
    check(
      "declining a restart for an update drops the install request, so the next quit stays a plain quit",
      /if \(!answer \|\| answer\.response !== 0\) \{\s*if \(restartingForUpdate\) updaterModCached\?\.cancelInstallRequest\(\);\s*return;\s*\}\s*quitWithLiveWorkConfirmed = true;\s*isQuitting = true;\s*app\.quit\(\);/.test(
        indexSource,
      ),
    );
    check(
      "the e2e suite and OS shutdown never see the quit prompt",
      /const asks = !E2E_BACKGROUND \|\| process\.env\.CODARA_E2E_QUIT_PROMPT === "1";\s*if \(quitWithLiveWorkConfirmed \|\| !asks\) return true;/.test(indexSource) &&
        /powerMonitor\.on\("shutdown", \(\) => \{\s*quitWithLiveWorkConfirmed = true;/.test(indexSource),
    );
  }

  // ── 5. source seams ─────────────────────────────────────────────────────
  const storeSource = fs.readFileSync(RUN_STORE_TS, "utf8");
  const launchStart = storeSource.indexOf("export async function launchWorkerAttempt(");
  const launchBody = storeSource.slice(
    launchStart,
    storeSource.indexOf("\nexport async function deleteRun(", launchStart),
  );
  check("launchWorkerAttempt exists", launchStart !== -1 && launchBody.length > 0);
  check(
    "boot recovery marks a worker the app quit killed as interrupted",
    /"the app closed while this worker was running; its process is gone",\s*\{ interruptedBy: "app_restart" \}/.test(
      storeSource,
    ),
  );
  check(
    "the Pi session id is persisted when the worker starts, before any quit can lose it",
    /markAttemptRunning\(run\.id, task\.id, attemptId, runningTimestamp, piSessionId\)/.test(storeSource),
  );
  check(
    "the finish path asks whether the exit belonged to a force pause",
    /const pauseInterrupted = workerExitInterruptedByForcePause\(\{/.test(launchBody),
  );
  check(
    "an interrupted attempt records cancelled, not failed",
    /finishedAttempt\.status =\s*\n?\s*result\.exitCode === 0 \? "succeeded" : pauseInterrupted \? "cancelled" : "failed";/.test(
      launchBody,
    ),
  );
  check(
    "an interrupted attempt's task records cancelled, not failed",
    /finishedTask\.status =\s*\n?\s*result\.exitCode === 0 \? "needs_review" : pauseInterrupted \? "cancelled" : "failed";/.test(
      launchBody,
    ),
  );
  check(
    "an interrupted attempt never fails its step",
    /finishedStep &&\s*\n\s*!pauseInterrupted &&/.test(launchBody),
  );
  check(
    "an interrupted attempt is not carried into the report review",
    /if \(pauseInterrupted\) return run;/.test(launchBody),
  );
  const forcePauseStart = storeSource.indexOf("export async function forcePauseRun(");
  const forcePauseBody = storeSource.slice(
    forcePauseStart,
    storeSource.indexOf("\nasync function forcePauseRunInner(", forcePauseStart),
  );
  check(
    "forcePauseRun opens the window before any teardown and always closes it",
    /openForcePauseWindow\(run\.id\);\n\s*try \{/.test(forcePauseBody) &&
      /\} finally \{\n\s*closeForcePauseWindow\(run\.id\);/.test(forcePauseBody),
  );

  // A settled run satisfies the driver invariant for free, so the invariant is
  // only worth anything if some of its evaluations saw a LIVE run. Pin that the
  // harness exercised it that way (chat turn in flight, scheduled driver in
  // flight, thrown turn's driver in flight).
  check(
    "the driver invariant was exercised on running runs, not only settled ones",
    runningInvariantChecks >= 3,
    `running evaluations=${runningInvariantChecks}`,
  );

  completed = true;
  console.log(failures === 0 ? "\nAll force-pause resume checks passed." : `\n${failures} check(s) failed.`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

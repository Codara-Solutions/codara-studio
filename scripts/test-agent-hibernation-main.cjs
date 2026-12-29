// Agent hibernation, main side: the decision in src/main/agent-hibernation.ts
// (every check runs, the listing is re-judged, the stop is fenced on the
// process generation) and the notifier's part in src/main/terminal-agent-
// notify.ts (the evidence it hands over, and a hibernated exit that raises no
// alert and paints no chip).
//
//   node scripts/test-agent-hibernation-main.cjs
//
// esbuild-bundles the REAL modules with electron, pty-manager, preferences
// and the notify pipeline stubbed. No process is listed or stopped.

// The notifier's flight-recorder log stays off; this run is not a session.
process.env.SPARK_TERMINAL_NOTIFY_LOG ??= "0";

const path = require("node:path");
const os = require("node:os");
const fs = require("node:fs");
const esbuild = require("esbuild");
const { expect } = require("@playwright/test");

const ROOT = path.resolve(__dirname, "..");
const SHARED_DIR = path.join(ROOT, "src", "shared");
const MAIN_DIR = path.join(ROOT, "src", "main");

const init =
  "globalThis.__AH ??= { prefs: { agentHibernationMinutes: 30 }, e2e: false, taps: new Map(), exits: new Map(), alerts: [], chips: [] };\n";

const harnessPlugin = (stubNotifier) => ({
  name: "agent-hibernation-main-harness",
  setup(build) {
    if (stubNotifier) {
      build.onResolve({ filter: /^\.\/terminal-agent-notify$/ }, (args) => ({ path: args.path, namespace: "stub" }));
      build.onResolve({ filter: /^\.\/(agent-session-store|cross-workspace-ipc|session-relay)$/ }, (args) => ({ path: args.path, namespace: "stub" }));
    }
    build.onResolve({ filter: /^@shared\// }, (args) => ({
      path: path.join(SHARED_DIR, `${args.path.slice("@shared/".length)}.ts`),
    }));
    build.onResolve(
      {
        filter:
          /^(electron|\.\/e2e-background|\.\/pty-manager|\.\/preferences-store|\.\/system-metrics|\.\/workspace-status|\.\/notify|\.\/agent-session-registry|\.\/orchestration\/usage-activity-refresh|\.\/owned-process-tree-stub|\.\/remote-access\/studio-terminal-share)$/,
      },
      (args) => ({ path: args.path, namespace: "stub" }),
    );
    build.onLoad({ filter: /.*/, namespace: "stub" }, (args) => {
      switch (args.path) {
        case "./agent-session-store":
          return { contents: "export const agentSessions = () => ({ childrenFor: () => globalThis.__AH.children ?? [] });" };
        case "./cross-workspace-ipc":
          return { contents: "export const paneAwaitsWorkspaceApproval = id => globalThis.__AH.approval === id;" };
        case "./session-relay":
          return { contents: "export const paneAwaitsRelayApproval = id => globalThis.__AH.relay === id;" };
        case "electron":
          return { contents: init + "export const BrowserWindow = { getFocusedWindow: () => null };\nexport const app = {};\n", loader: "js" };
        case "./e2e-background":
          return {
            contents: init + "export const E2E_BACKGROUND = globalThis.__AH.e2e;\n",
            loader: "js",
          };
        case "./preferences-store":
          return {
            contents: init + "export async function loadPreferences(){ return globalThis.__AH.prefs; }\n",
            loader: "js",
          };
        case "./workspace-status":
          return {
            contents: init + "export function paneAgentNote(id){ return globalThis.__AH.notes?.[id] ?? null; }\n",
            loader: "js",
          };
        case "./system-metrics":
          return {
            contents:
              init +
              "export async function readAvailableMemory(){ globalThis.__AH.memoryReads = (globalThis.__AH.memoryReads ?? 0) + 1; return globalThis.__AH.memory ?? null; }\n",
            loader: "js",
          };
        case "./remote-access/studio-terminal-share":
          return {
            contents: "export function studioPaneWatchedFromPhone(){ return false; }\n",
            loader: "js",
          };
        case "./agent-session-registry":
          // The saved cron holds stand for agent-session-starts.json: they
          // outlive one bundle of the notifier, as the file outlives a restart.
          return {
            contents:
              init +
              "export function latestSessionStart(id){ return globalThis.__AH.starts?.[id] ?? null; }\n" +
              "export function saveSessionCronHolds(paneId, sessionId, crons, savedAt = Date.now()){ const m = (globalThis.__AH.cronHolds ??= new Map()); if (crons.length === 0) m.delete(paneId); else m.set(paneId, { sessionId, savedAt, crons: JSON.parse(JSON.stringify(crons)) }); }\n" +
              "export function savedSessionCronHolds(paneId, sessionId){ const h = globalThis.__AH.cronHolds?.get(paneId); return h && h.sessionId === sessionId ? JSON.parse(JSON.stringify(h)) : null; }\n",
            loader: "js",
          };
        case "./orchestration/usage-activity-refresh":
          return { contents: "export function nudgeUsageRefresh() {}\n", loader: "js" };
        case "./terminal-agent-notify":
          return {
            contents:
              init +
              "export function terminalAgentHibernationEvidence(){ return globalThis.__AH.evidence ?? null; }\n" +
              "export function terminalAgentTaskHints(){ return globalThis.__AH.hints ?? []; }\n" +
              "export function finishedAgentPanes(){ return globalThis.__AH.finished ?? []; }\n" +
              "export function terminalAgentSessionLive(){ return { runtime: globalThis.__AH.finishedRuntime ?? null }; }\n" +
              "export function prepareTerminalAgentComposer(){ return Promise.resolve(); }\n" +
              "export function terminalAgentActivitySnapshot(){ return globalThis.__AH.activity ?? []; }\n" +
              "export function terminalPanePlacement(id){ return globalThis.__AH.placed?.has(id) ? { workspaceId: 'ws', tabId: 't' } : null; }\n",
            loader: "js",
          };
        case "./notify":
          return {
            contents:
              init +
              "export const paneSourceKey = (paneId) => `pane:${paneId}`;\n" +
              "export function rearm() {}\n" +
              "export function emitTerminalAgentState(payload){ globalThis.__AH.chips.push(payload); }\n" +
              "export function publish(event){ globalThis.__AH.alerts.push(event); }\n",
            loader: "js",
          };
        default:
          // ./pty-manager
          return {
            contents:
              init +
              "export function hibernationSessionInfo(){ return globalThis.__AH.session ?? null; }\n" +
              "export async function hibernate(){ return false; }\n" +
              "export function sleepOutput(){ return null; }\n" +
              "export function hasSession(id){ return globalThis.__AH.live ? globalThis.__AH.live.has(id) : true; }\n" +
              "export function sessionAgentFlagsReachCli(){ return true; }\n" +
              "export function sessionStartupCommand(){ return undefined; }\n" +
              "export function tap(id, h){ globalThis.__AH.taps.set(id, h); return () => globalThis.__AH.taps.delete(id); }\n" +
              "export function onExit(id, h){ globalThis.__AH.exits.set(id, h); return () => globalThis.__AH.exits.delete(id); }\n" +
              "export function readTailChunks(id){ return globalThis.__AH.tails?.[id] ?? []; }\n" +
              "export function sessionPid(){ return null; }\n" +
              "export function sessionDimensions(id){ return globalThis.__AH.dims?.[id] ?? null; }\n" +
              "export function waitForSpawn(){ return Promise.resolve(true); }\n" +
              "export function write(){}\n",
            loader: "js",
          };
      }
    });
  },
});

async function bundle(dir, entry, name, stubNotifier = false) {
  const outfile = path.join(dir, `${name}.cjs`);
  await esbuild.build({
    entryPoints: [entry],
    bundle: true,
    platform: "node",
    format: "cjs",
    outfile,
    plugins: [harnessPlugin(stubNotifier)],
    logLevel: "silent",
  });
  return require(outfile);
}

const MIN = 60_000;
const NOW = 1_000 * MIN;

function makeDeps(overrides = {}) {
  const calls = { stop: [], list: 0, ttyPaths: [], terminalPanes: [] };
  const state = {
    session: {
      generationId: "gen-1",
      pid: 100,
      remote: false,
      createdAt: NOW - 200 * MIN,
      lastInputAt: NOW - 90 * MIN,
      lastOutputAt: NOW - 60 * MIN,
      ttyPath: "/dev/pts/7",
    },
    evidence: {
      excluded: false,
      disposing: false,
      attached: true,
      runtime: "claude",
      state: "idle",
      chipState: "idle",
      turnActive: false,
      pendingDone: false,
      pendingToolCalls: 0,
      backgroundRunning: 0,
      teammatesActive: 0,
      codexAwaitingIdle: false,
      lastUserInputAt: NOW - 90 * MIN,
      lastComposerEditAt: NOW - 90 * MIN,
      lastSubmitAt: NOW - 90 * MIN,
      lastOutputAt: NOW - 60 * MIN,
    },
    processes: [
      { pid: 100, parentPid: 1, startMs: NOW - 200 * MIN, command: "/usr/bin/zsh -f -ic claude; exec zsh -i" },
      { pid: 101, parentPid: 100, startMs: NOW - 200 * MIN, command: "node /usr/local/bin/claude" },
      { pid: 102, parentPid: 101, startMs: NOW - 200 * MIN + 2_000, command: "node /srv/mcp/index.js" },
    ],
    terminalPids: [100, 101, 102],
  };
  const deps = {
    now: () => NOW,
    policy: async () => ({ idleMs: 30 * MIN, workspaceIdleMs: {}, tickMs: MIN, memoryLevel: "ok" }),
    session: () => (state.session ? { ...state.session } : null),
    evidence: () => (state.evidence ? { ...state.evidence } : null),
    listProcesses: async () => {
      calls.list += 1;
      if (state.duringList) state.duringList(state);
      return state.processes;
    },
    terminalPids: async (pane) => {
      calls.ttyPaths.push(pane.ttyPath);
      calls.terminalPanes.push(pane);
      return state.terminalPids;
    },
    stop: async (paneId, generationId) => {
      calls.stop.push({ paneId, generationId });
      return state.stopResult ?? true;
    },
    log: () => {},
    ...overrides,
  };
  return { deps, state, calls };
}

const request = (extra = {}) => ({ paneId: "pane-1", runtime: "claude", placement: "background-workspace", ...extra });

async function main() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "codara-hibernation-main-"));
  process.on("exit", () => fs.rmSync(dir, { recursive: true, force: true }));
  const ah = await bundle(dir, path.join(MAIN_DIR, "agent-hibernation.ts"), "agent-hibernation", true);
  const notify = await bundle(dir, path.join(MAIN_DIR, "terminal-agent-notify.ts"), "terminal-agent-notify");
  const shared = await bundle(dir, path.join(MAIN_DIR, "..", "shared", "agent-hibernation.ts"), "shared-agent-hibernation");
  const scheduledWork = await bundle(dir, path.join(MAIN_DIR, "agent-scheduled-work.ts"), "agent-scheduled-work");
  const presence = await bundle(dir, path.join(MAIN_DIR, "antigravity-presence.ts"), "antigravity-presence");
  const { SessionInbox } = await bundle(dir, path.join(MAIN_DIR, "session-inbox.ts"), "session-inbox");
  const H = globalThis.__AH;

  let failures = 0;
  const check = (name, cond, detail) => {
    if (!cond) failures += 1;
    console.log(`${cond ? "PASS" : "FAIL"} ${name}${!cond && detail !== undefined ? `: ${JSON.stringify(detail)}` : ""}`);
  };
  const run = async (mutate, req = request()) => {
    ah.resetAgentHibernationForTests();
    const t = makeDeps();
    mutate?.(t);
    const result = await ah.hibernateAgentPane(req, t.deps);
    return { result, ...t };
  };

  // ── The decision ──
  let r = await run();
  check("an idle, finished, lone agent sleeps", r.result.ok === true && r.result.sleptAt === NOW, r.result);
  check("the stop is fenced on the judged generation", r.calls.stop.length === 1 && r.calls.stop[0].generationId === "gen-1", r.calls.stop);

  H.live = new Set();
  H.placed = new Set(["pane-1"]);
  check("a stopped pane is remembered as sleeping for the quit census", ah.sleepingAgentPanes().get("pane-1") === "claude");
  H.live = new Set(["pane-1"]);
  check("a pane that spawned again is awake", !ah.sleepingAgentPanes().has("pane-1"));
  H.live = undefined;
  H.placed = undefined;

  r = await run(undefined, { paneId: "", runtime: "claude", placement: "visible" });
  check("a malformed request is refused", r.result.reason === "bad-request" && r.calls.stop.length === 0);
  r = await run(undefined, { paneId: "p", runtime: "bash", placement: "visible" });
  check("an unknown runtime is refused", r.result.reason === "bad-request");
  r = await run((t) => { t.deps.policy = async () => ({ idleMs: 0, workspaceIdleMs: {}, tickMs: MIN, memoryLevel: "ok" }); });
  check("the setting turned off refuses everything", r.result.reason === "off" && r.calls.list === 0);
  r = await run((t) => { t.state.session = null; });
  check("no live pty: refused", r.result.reason === "no-session");
  r = await run((t) => { t.state.session.remote = true; });
  check("a remote (ssh) pane never sleeps", r.result.reason === "remote");
  r = await run((t) => { t.state.evidence.state = "working"; t.state.evidence.chipState = "working"; });
  check("a working agent stays awake without listing processes", r.result.reason === "agent-busy" && r.calls.list === 0);
  r = await run((t) => { t.state.evidence.chipState = "blocked"; });
  check("an agent waiting for an answer stays awake", r.result.reason === "waiting-on-user");
  H.starts = { "pane-1": { runtime: "claude", sessionId: "parent" } };
  H.placed = new Set(["pane-1"]);
  for (const manual of [true, false]) {
    for (const [label, change, reason] of [
      ["approval", () => { H.approval = "pane-1"; }, "waiting-on-user"],
      ["relay approval", () => { H.relay = "pane-1"; }, "waiting-on-user"],
      ["native agent", () => { H.hints = [{ kind: "agent" }]; }, "active-child"],
      ["delegated session", () => { H.children = [{ status: "working" }]; }, "active-child"],
      ["child approval", () => { H.children = [{ status: "needs_you" }]; }, "active-child"],
    ]) {
      r = await run(t => {
        t.deps.sessionWork = ah.sessionWork;
        t.state.duringList = change;
      }, request({ manual }));
      check(`${manual ? "Manual" : "Timed"} sleep sees a new ${label} during the census`,
        r.result.reason === reason && r.calls.stop.length === 0, r.result);
      H.approval = H.relay = H.children = H.hints = undefined;
    }
  }
  H.children = [{ status: "finished" }, { status: "available" }];
  H.hints = [{ kind: "shell" }];
  H.approval = "another-pane";
  r = await run(t => { t.deps.sessionWork = ah.sessionWork; });
  check("finished agents, historical shell records and another pane's approval permit sleep", r.result.ok, r.result);
  check("a chat may close once its children are done", ah.chatAwaits("pane-1", "claude", "parent") === null);
  H.children.push({ status: "working", title: "Fix the API" });
  check("a chat does not close while a child works", /still working: Fix the API\./.test(ah.chatAwaits("pane-1", "claude", "parent")));
  H.approval = H.children = H.hints = H.placed = H.starts = undefined;

  // ── Close finished agent tabs ──
  H.finished = ["pane-1"];
  H.finishedRuntime = "codex";
  H.starts = { "pane-1": { runtime: "codex", sessionId: "parent" } };
  H.placed = new Set(["pane-1"]);
  const codexTree = (t) => { t.state.processes[1].command = "/usr/local/bin/codex"; };
  const closable = async (mutate = codexTree) => {
    const t = makeDeps();
    mutate(t);
    return (await ah.closableFinishedPanes(t.deps)).join();
  };
  for (const [label, change] of [
    ["a live Codex child", () => { H.hints = [{ kind: "agent" }]; }],
    ["a Codex background shell", () => { H.hints = [{ kind: "shell", terminal: "7" }]; }],
    ["a working delegated session", () => { H.children = [{ status: "working" }]; }],
    ["a delegated session that needs the user", () => { H.children = [{ status: "needs_you" }]; }],
    ["a workspace approval", () => { H.approval = "pane-1"; }],
    ["a relay approval", () => { H.relay = "pane-1"; }],
    ["an unknown runtime", () => { H.finishedRuntime = null; }],
  ]) {
    change();
    check(`bulk close keeps a finished pane with ${label}`, (await closable()) === "");
    H.approval = H.relay = H.children = H.hints = undefined;
    H.finishedRuntime = "codex";
  }
  H.children = [{ status: "available" }];
  check("bulk close takes a finished pane whose children are done", (await closable()) === "pane-1");
  // What the agent left running outside its tracked tasks: only the census sees it.
  const leftRunning = { pid: 110, parentPid: 101, startMs: NOW - 70 * MIN, command: "node /w/node_modules/.bin/vite" };
  for (const [runtime, command] of [["claude", "claude"], ["codex", "codex"], ["grok", "grok"], ["pi", "pi"], ["omp", "omp"]]) {
    H.finishedRuntime = runtime;
    H.starts = undefined;
    const tree = (t) => { t.state.processes[1].command = `/usr/local/bin/${command}`; };
    check(`bulk close takes a lone finished ${runtime}`, (await closable(tree)) === "pane-1");
    check(`bulk close keeps a finished ${runtime} that left a dev server running`,
      (await closable((t) => { tree(t); t.state.processes.push(leftRunning); })) === "");
  }
  H.finishedRuntime = "antigravity";
  check("bulk close keeps Antigravity, whose subagents no census sees",
    (await closable((t) => { t.state.processes[1].command = "/usr/local/bin/agy"; })) === "");
  H.finishedRuntime = "codex";
  for (const [label, change] of [
    ["a detached process holds its terminal", (t) => { t.state.terminalPids = [100, 101, 102, 777]; }],
    ["the process list is unavailable", (t) => { t.state.processes = null; }],
    ["the process listing throws", (t) => { t.deps.listProcesses = async () => { throw new Error("ps failed"); }; }],
    ["the terminal holders are unreadable", (t) => { t.state.terminalPids = null; }],
    ["the pane is remote", (t) => { t.state.session.remote = true; }],
    ["a message waits unread in its inbox", (t) => { t.deps.inbox = { unread: () => true, refresh: async () => {} }; }],
    ["a message arrives during the census", (t) => {
      let unread = false;
      t.deps.inbox = { unread: () => unread, refresh: async () => {} };
      t.state.duringList = () => { unread = true; };
    }],
    ["a new turn starts during the census", (t) => { t.state.duringList = () => { H.finished = []; }; }],
    ["the pane respawns during the census", (t) => { t.state.duringList = (state) => { state.session.generationId = "gen-2"; }; }],
  ]) {
    check(`bulk close keeps a finished pane when ${label}`, (await closable((t) => { if (t.state.processes) codexTree(t); change(t); })) === "");
    H.finished = ["pane-1"];
  }
  H.finished = H.finishedRuntime = H.children = H.placed = H.starts = undefined;
  r = await run((t) => {
    t.state.evidence.lastUserInputAt = NOW - 80 * MIN;
    t.state.evidence.lastComposerEditAt = NOW - 80 * MIN;
  });
  check("text typed after the last submit keeps it awake", r.result.reason === "unsent-input");
  r = await run((t) => { t.state.evidence.lastUserInputAt = NOW - 80 * MIN; });
  check("a key after the last submit that leaves no text does not", r.result.ok === true, r.result);
  // The real inbox: a note another agent left, and who may still read it.
  for (const manual of [false, true]) {
    const label = manual ? "Sleep now" : "timed sleep";
    const pane = (paneId, over = {}) => ({
      paneId, workspaceId: "ws", runtime: "claude", sessionSince: 1, process: `${paneId}@1`, lastInput: 1,
      conversationId: `${paneId}-chat`, conversationSince: null, ...over,
    });
    const setup = (over = {}) => {
      let clock = NOW;
      const inbox = new SessionInbox(() => clock);
      const now = { pane: pane("pane-1") };
      const peer = pane("pane-2");
      let refreshes = 0;
      const call = (caller, params) => inbox.call({ paneId: caller, workspaceId: "ws" }, params, [now.pane ?? pane("pane-1"), peer]);
      const address = inbox.key(now.pane);
      return {
        now, address, inbox,
        send: () => call("pane-2", { target: address, text: "The API is ready." }),
        read: (params = {}) => call("pane-1", params).messages.length,
        expire: () => { clock += 25 * 60 * MIN; },
        refreshes: () => refreshes,
        watch: {
          unread: (paneId) => inbox.hasPending(paneId),
          refresh: async () => {
            refreshes += 1;
            if (now.pane) inbox.key(now.pane);
          },
          ...over,
        },
      };
    };
    const slept = (box, mutate) => run((t) => { t.deps.inbox = box.watch; mutate?.(t); }, request({ manual }));

    let box = setup();
    r = await slept(box);
    check(`${label}: an empty inbox is not looked into further`, r.result.ok && box.refreshes() === 0, r.result);
    box = setup();
    box.send();
    r = await slept(box);
    check(`${label}: an unread message keeps the agent awake before any census`,
      r.result.reason === "unread-inbox" && r.calls.list === 0 && r.calls.stop.length === 0, r.result);
    check(`${label}: and is still there to read`, box.read({ peek: true }) === 1);
    r = await slept(box);
    check(`${label}: a peek leaves it unread`, r.result.reason === "unread-inbox", r.result);
    box.read();
    r = await slept(box);
    check(`${label}: once read, the agent sleeps`, r.result.ok === true, r.result);

    box = setup();
    r = await slept(box, (t) => { t.state.duringList = () => box.send(); });
    check(`${label}: a message that arrives during the census stops the stop`,
      r.result.reason === "unread-inbox" && r.calls.list === 1 && r.calls.stop.length === 0, r.result);
    box = setup();
    r = await slept(box, (t) => { t.deps.treeMemory = async () => { box.send(); return 1; }; });
    check(`${label}: so does one that arrives at the last wait before it`,
      r.result.reason === "unread-inbox" && r.calls.stop.length === 0, r.result);

    box = setup();
    box.send();
    box.expire();
    r = await slept(box);
    check(`${label}: an expired message does not hold it`, r.result.ok === true, r.result);
    for (const [what, change] of [["conversation", { conversationId: "other-chat" }], ["process", { process: "9@9" }]]) {
      box = setup();
      box.send();
      box.now.pane = pane("pane-1", change);
      r = await slept(box);
      check(`${label}: a message to an earlier ${what} is dropped, never handed over`,
        r.result.ok === true && box.inbox.recipient(box.address) === undefined && box.read() === 0, r.result);
    }
    box = setup();
    box.send();
    box.now.pane = pane("pane-1", { conversationId: null });
    r = await slept(box);
    check(`${label}: a conversation that cannot be read keeps the message and the agent`, r.result.reason === "unread-inbox", r.result);
    box.now.pane = null;
    r = await slept(box);
    check(`${label}: so does a pane that cannot be verified`, r.result.reason === "unread-inbox", r.result);
    box = setup({ refresh: async () => { throw new Error("no listing"); } });
    box.send();
    r = await slept(box);
    check(`${label}: and a check that fails`, r.result.reason === "unread-inbox", r.result);

    box = setup();
    box.send();
    ah.resetAgentHibernationForTests();
    let clock = NOW;
    const t = makeDeps({ now: () => clock, inbox: box.watch });
    for (let tick = 0; tick < 5; tick += 1, clock += MIN) await ah.hibernateAgentPane(request({ manual }), t.deps);
    check(`${label}: ${manual ? "each press verifies" : "the timer verifies once per five ticks"}`, box.refreshes() === (manual ? 5 : 1), box.refreshes());
    await ah.hibernateAgentPane(request({ manual }), t.deps);
    check(`${label}: and again after that`, box.refreshes() === (manual ? 6 : 2), box.refreshes());
  }
  // The app's own wiring: agent-socket.ts registers its inbox, and a decision
  // made with the default dependencies asks it.
  {
    const socket = fs.readFileSync(path.join(MAIN_DIR, "agent-socket.ts"), "utf8");
    const block = socket.match(/^setAgentInboxWatch\(\{\n[\s\S]*?^\}\);$/m)?.[0];
    check("agent-socket registers its inbox at load", Boolean(block));
    const pane = (paneId, conversationId) => ({
      paneId, workspaceId: "ws", runtime: "claude", sessionSince: 1, process: `${paneId}@1`, lastInput: 1,
      conversationId, conversationSince: null,
    });
    const inbox = new SessionInbox();
    let listed = [pane("pane-1", "first")];
    const register = (box) => new Function("inbox", "inboxPanes", "setAgentInboxWatch", block)(
      box, async (ids) => listed.filter((row) => ids.includes(row.paneId)), ah.setAgentInboxWatch);
    const t = makeDeps();
    H.session = t.state.session;
    H.evidence = t.state.evidence;
    const decide = async () => {
      ah.resetAgentHibernationForTests();
      return (await ah.hibernateAgentPane(request({ manual: true }))).reason;
    };
    register(undefined);
    check("no inbox opened yet: nothing is unread", (await decide()) !== "unread-inbox");
    register(inbox);
    inbox.call({ paneId: "pane-2", workspaceId: "ws" }, { target: inbox.key(listed[0]), text: "Ready." },
      [...listed, pane("pane-2", "peer")]);
    check("the registered inbox holds the agent", (await decide()) === "unread-inbox");
    check("a chat with an unread note does not close either", /not read/.test(ah.chatAwaits("pane-1", "claude", "first")));
    listed = [];
    check("and still does when the pane cannot be verified", (await decide()) === "unread-inbox");
    listed = [pane("pane-1", "second")];
    check("but not for a conversation the pane has left", (await decide()) !== "unread-inbox" && !inbox.hasPending("pane-1"));
    register(undefined);
    delete H.session;
    delete H.evidence;
    ah.resetAgentHibernationForTests();
  }
  {
    const draft = (t) => {
      t.state.evidence.lastUserInputAt = NOW - 80 * MIN;
      t.state.evidence.lastComposerEditAt = NOW - 80 * MIN;
    };
    let prepared = 0;
    r = await run((t) => {
      draft(t);
      t.deps.prepareComposer = async () => {
        prepared += 1;
        t.state.evidence.composerOnScreen = "empty";
      };
    });
    check("the box is read before refusing, and an empty one lets it sleep", r.result.ok === true && prepared === 1, r.result);
    prepared = 0;
    r = await run((t) => {
      draft(t);
      t.state.evidence.lastUserInputAt = NOW - 5 * MIN;
      t.state.evidence.lastComposerEditAt = NOW - 5 * MIN;
      t.deps.prepareComposer = async () => {
        prepared += 1;
      };
    });
    check(
      "a pane not idle long enough is refused on the clock, without reading its box",
      r.result.reason === "not-idle-long-enough" && prepared === 0,
      { result: r.result, prepared },
    );
    r = await run((t) => {
      draft(t);
      t.state.evidence.composerOnScreen = "empty";
      t.state.duringList = (s) => {
        s.evidence = { ...s.evidence, composerOnScreen: "text" };
      };
    });
    check(
      "text showing in the box while the processes are listed keeps it awake",
      r.result.reason === "unsent-input" && r.calls.stop.length === 0,
      r.result,
    );
  }
  r = await run((t) => { t.state.session.lastOutputAt = NOW - 5 * MIN; });
  check("recent output keeps it awake", r.result.reason === "not-idle-long-enough");
  r = await run((t) => { t.state.session.lastInputAt = NOW - 5 * MIN; });
  check("recent input keeps it awake", r.result.reason === "not-idle-long-enough");
  r = await run(undefined, { paneId: "pane-1", runtime: "claude", placement: "somewhere" });
  check("an unknown placement is a bad request", r.result.reason === "bad-request", r.result);
  r = await run(undefined, { paneId: "pane-1", runtime: "claude", hiddenForMs: 45 * MIN });
  check("a request in the old shape is a bad request", r.result.reason === "bad-request", r.result);
  for (const placement of ["visible", "hidden-tab", "background-workspace"]) {
    r = await run(undefined, request({ placement }));
    check(`a quiet pane may sleep wherever it is (${placement})`, r.result.ok === true, r.result);
  }

  // ── Antigravity: agy's screen, plus the conversation its process holds
  // open and agy's own busy flag for it and its subagents ──
  const agyRun = (mutate, extra = {}) =>
    run(
      (t) => {
        t.state.processes = [
          { pid: 100, parentPid: 1, startMs: NOW - 200 * MIN, command: "/usr/bin/zsh -f -ic agy; exec zsh -i" },
          { pid: 101, parentPid: 100, startMs: NOW - 200 * MIN, command: "/home/u/.local/bin/agy --continue" },
          { pid: 102, parentPid: 101, startMs: NOW - 200 * MIN + 2_000, command: "node /srv/mcp/index.js" },
        ];
        t.state.evidence.runtime = "antigravity";
        t.state.open = ["conv-1"];
        t.state.activity = { known: true, busy: null };
        // The paned agy (101) holds t.state.open; every other process in the
        // pane holds what t.state.others says, nothing by default.
        t.state.others = {};
        t.deps.antigravity = (pid, command, conversationId, otherPids) =>
          presence.antigravitySleepVerdict(
            pid,
            command,
            conversationId,
            {
              open: async (openPid) => {
                if (openPid === pid) t.calls.openPid = openPid;
                return openPid === pid ? t.state.open : openPid in t.state.others ? t.state.others[openPid] : [];
              },
              activity: () => t.state.activity,
            },
            otherPids,
          );
        t.deps.antigravityActivity = (id) => presence.antigravityActivityVerdict(id, () => t.state.finalActivity ?? t.state.activity);
        mutate?.(t);
      },
      request({ runtime: "antigravity", conversationId: "conv-1", ...extra }),
    );
  r = await agyRun();
  check("an idle agy holding the pane's conversation sleeps", r.result.ok === true && r.calls.stop.length === 1, r.result);
  check("it reads the open conversation off the agy process the census found", r.calls.openPid === 101, r.calls);
  check("the answer names the conversation main proved", r.result.conversationId === "conv-1", r.result);
  r = await agyRun(undefined, { session: { runtime: "antigravity", sessionId: "continue", cwd: "/w" } });
  H.live = new Set();
  H.placed = new Set(["pane-1"]);
  const keptAgy = ah.takeSleepingPane("pane-1");
  H.live = undefined;
  H.placed = undefined;
  check(
    "the sleep keeps the conversation it proved, not the pane's lagging pointer",
    r.result.ok === true && keptAgy?.session?.sessionId === "conv-1" && keptAgy.session.cwd === "/w",
    keptAgy,
  );
  r = await agyRun(undefined, { manual: true });
  check("Sleep now puts an idle agy to sleep too", r.result.ok === true, r.result);
  const agyRefusals = [
    ["agy working on screen", (t) => Object.assign(t.state.evidence, { state: "working", chipState: "working" }), {}, "agent-busy"],
    ["agy marking the conversation working", (t) => (t.state.activity = { known: true, busy: "conversation" }), {}, "agent-busy", "agy marks it working"],
    ["a subagent agy marks working", (t) => (t.state.activity = { known: true, busy: "subagent" }), {}, "agent-busy", "a subagent is working"],
    ["the placeholder id of agy --continue", null, { conversationId: "continue" }, "conversation-unknown", "no conversation id"],
    ["no conversation id", null, { conversationId: undefined }, "conversation-unknown", "no conversation id"],
    ["agy holding another conversation than the pane names", (t) => (t.state.open = ["conv-2"]), {}, "conversation-unknown", "agy has another conversation open"],
    ["agy holding a second conversation (a subagent's, another one's)", (t) => (t.state.open = ["conv-1", "conv-sub"]), {}, "conversation-unknown", "agy holds 2 conversations open"],
    ["agy holding none", (t) => (t.state.open = []), {}, "conversation-unknown", "agy holds 0 conversations open"],
    ["agy's open files unreadable", (t) => (t.state.open = null), {}, "conversation-unknown", "open conversation unreadable"],
    ["agy's conversation list unreadable", (t) => (t.state.activity = undefined), {}, "conversation-unknown", "conversation list unreadable"],
    ["agy's conversation list without its busy flag", (t) => (t.state.activity = null), {}, "unknown-state", "agy's conversation list has another shape"],
    ["a conversation agy does not list", (t) => (t.state.activity = { known: false, busy: null }), {}, "conversation-unknown", "not in agy's conversation list"],
    ["text typed and not sent", (t) => (t.state.evidence.lastComposerEditAt = NOW - 80 * MIN), {}, "unsent-input"],
    ["a command agy started after boot", (t) => t.state.processes.push({ pid: 103, parentPid: 101, startMs: NOW - 20 * MIN, command: "npm run dev" }), {}, "other-processes"],
    ["a program beside agy in the pane", (t) => t.state.processes.push({ pid: 104, parentPid: 100, startMs: NOW - 20 * MIN, command: "vim notes" }), {}, "other-processes"],
    ["agy in print mode", (t) => (t.state.processes[1].command = "agy -p summarize"), {}, "other-processes", "agy is not an interactive session"],
    ["agy with a remote connection", (t) => (t.state.processes[1].command = "agy --remote-control"), {}, "other-processes", "agy is not an interactive session"],
    ["a second agy under the first", (t) => t.state.processes.push({ pid: 105, parentPid: 101, startMs: NOW - 200 * MIN + 1_000, command: "agy -r conv-9" }), {}, "other-processes"],
    [
      "the pane's processes changing while agy was checked",
      (t) => {
        const checked = t.deps.antigravity;
        t.deps.antigravity = async (...args) => {
          const verdict = await checked(...args);
          t.state.processes = [...t.state.processes, { pid: 106, parentPid: 101, startMs: NOW - 200 * MIN + 1_500, command: "/opt/Agent Tools/agy" }];
          return verdict;
        };
      },
      {},
      "other-processes",
      "the pane's processes changed while agy was checked",
    ],
    [
      "a pid of the pane reused by another program while agy was checked",
      (t) => {
        const checked = t.deps.antigravity;
        t.deps.antigravity = async (...args) => {
          const verdict = await checked(...args);
          t.state.processes = t.state.processes.map((p) => (p.pid === 102 ? { ...p, startMs: p.startMs + 1, command: "node /srv/other.js" } : p));
          return verdict;
        };
      },
      {},
      "other-processes",
      "the pane's processes changed while agy was checked",
    ],
    [
      "a subagent turning busy during the re-census",
      (t) => (t.state.finalActivity = { known: true, busy: "subagent" }),
      {},
      "agent-busy",
      "a subagent is working",
    ],
    [
      "agy moving to another conversation during the re-census",
      (t) => {
        let lists = 0;
        t.state.duringList = (state) => {
          if (++lists === 2) state.open = ["conv-2"];
        };
      },
      {},
      "conversation-unknown",
      "agy has another conversation open",
    ],
    [
      "a second holder started through a link named otherwise",
      (t) => {
        t.state.processes.push({ pid: 107, parentPid: 101, startMs: NOW - 200 * MIN + 1_000, command: "/opt/tools/antigravity" });
        t.state.others[107] = ["conv-9"];
      },
      {},
      "other-processes",
      "another process in the pane holds an agy conversation",
    ],
    [
      "a process in the pane whose files cannot be read",
      (t) => (t.state.others[102] = null),
      {},
      "conversation-unknown",
      "a process in the pane could not be read",
    ],
    ["no last look at agy's flags", (t) => delete t.deps.antigravityActivity, {}, "conversation-unknown", "agy could not be checked"],
    ["no way to check agy at all", (t) => delete t.deps.antigravity, {}, "conversation-unknown", "agy could not be checked"],
  ];
  for (const [name, mutate, extra, reason, detail] of agyRefusals) {
    for (const manual of [false, true]) {
      r = await agyRun(mutate ?? undefined, { ...extra, ...(manual ? { manual: true } : {}) });
      check(
        `${manual ? "Sleep now: " : ""}${name} keeps agy awake (${reason})`,
        r.result.ok === false &&
          r.result.reason === reason &&
          (detail === undefined || r.result.detail === detail) &&
          r.calls.stop.length === 0,
        r.result,
      );
    }
  }
  r = await agyRun(undefined, { conversationId: "continue" });
  check("a pane without a conversation id is refused before any process listing", r.calls.list === 0, r.calls);
  r = await agyRun((t) => {
    t.state.processes[1].command = "agy";
    t.state.evidence.runtime = "claude";
  });
  check("an agy pane the notifier knows as another agent is refused", r.result.reason === "runtime-mismatch", r.result);

  // ── A settled agent that repaints (Claude Code's status line) ──
  const repainting = (t, extra = {}) => {
    t.state.session.lastOutputAt = NOW - 1_000;
    t.state.session.lastInputAt = NOW - 1_000; // the terminal's replies to the repaint's queries
    Object.assign(t.state.evidence, { lastOutputAt: NOW - 1_000, structured: true, settledAt: NOW - 45 * MIN }, extra);
  };
  r = await run((t) => repainting(t));
  check("a settled agent with hooks sleeps although its status line repaints", r.result.ok === true, r.result);
  r = await run((t) => repainting(t, { structured: false }));
  check(
    "screen-only evidence keeps every byte on the clock",
    r.result.reason === "not-idle-long-enough" && /^pty input|^pty output/.test(r.result.detail),
    r.result,
  );
  r = await run((t) => repainting(t, { settledAt: 0 }));
  check("an unknown settle moment keeps output on the clock", r.result.reason === "not-idle-long-enough", r.result);
  r = await run((t) => repainting(t, { settledAt: NOW - 5 * MIN }));
  check(
    "a state that moved recently (a turn ended, a hook fired) restarts the clock",
    r.result.reason === "not-idle-long-enough" && r.result.detail === "agent state 300s ago, needs 1800s",
    r.result,
  );
  r = await run((t) => repainting(t, { lastUserInputAt: NOW - 2 * MIN, lastSubmitAt: NOW - 2 * MIN, lastComposerEditAt: NOW - 2 * MIN }));
  check(
    "the user's own keys still restart it",
    r.result.reason === "not-idle-long-enough" && r.result.detail === "agent input 120s ago, needs 1800s",
    r.result,
  );
  r = await run((t) => repainting(t, { state: "working", chipState: "working" }));
  check("a working agent that repaints stays awake", r.result.reason === "agent-busy", r.result);
  r = await run((t) => repainting(t, { chipState: "blocked" }));
  check("a waiting agent that repaints stays awake", r.result.reason === "waiting-on-user", r.result);
  r = await run((t) => repainting(t, { backgroundRunning: 1 }));
  check("background work that repaints stays awake", r.result.reason === "agent-busy", r.result);
  r = await run((t) => repainting(t, { lastComposerEditAt: NOW - 50 * MIN, lastSubmitAt: NOW - 55 * MIN, lastUserInputAt: NOW - 50 * MIN }));
  check("unsent text in a repainting agent keeps it awake", r.result.reason === "unsent-input", r.result);
  r = await run((t) => {
    repainting(t);
    t.state.processes = [...t.state.processes, { pid: 103, parentPid: 101, startMs: NOW - 10 * MIN, command: "bash -c 'source /x/shell-snapshots/snapshot-zsh-1.sh; npm run dev'" }];
  });
  check("a command the agent left running keeps a repainting agent awake", r.result.reason === "other-processes", r.result);
  {
    ah.resetAgentHibernationForTests();
    const t = makeDeps();
    repainting(t);
    ah.noteAgentPanesTouched(["pane-1"], NOW - 2 * MIN);
    const touched = await ah.hibernateAgentPane(request(), t.deps);
    check("a pane the user showed still restarts it", touched.reason === "not-idle-long-enough" && /^shown or touched/.test(touched.detail), touched);
  }
  {
    ah.resetAgentHibernationForTests();
    const t = makeDeps();
    ah.noteAgentPanesTouched(["pane-1"], NOW - 5 * MIN);
    const touched = await ah.hibernateAgentPane(request({ placement: "visible" }), t.deps);
    check(
      "a pane the user showed or touched five minutes ago stays awake, and says why",
      touched.reason === "not-idle-long-enough" && touched.detail === "shown or touched 300s ago, needs 1800s" && t.calls.list === 0,
      touched,
    );
    ah.noteAgentPanesTouched(["pane-1"], NOW - 31 * MIN);
    const quiet = await ah.hibernateAgentPane(request({ placement: "visible" }), t.deps);
    check("a touch older than the idle time no longer holds it", quiet.ok === true, quiet);
    ah.resetAgentHibernationForTests();
    const other = makeDeps();
    ah.noteAgentPanesTouched(["pane-2", "", 7], NOW);
    check("a touch on another pane does not hold this one", (await ah.hibernateAgentPane(request(), other.deps)).ok === true);
    ah.resetAgentHibernationForTests();
    const viaChannel = makeDeps();
    ah.onAgentHibernationMessage("touched", ["pane-1"]);
    check(
      "the renderer's touched message reaches the idle clock",
      (await ah.hibernateAgentPane(request(), viaChannel.deps)).reason !== undefined,
    );
    ah.onAgentHibernationMessage("touched", "pane-1");
    ah.onAgentHibernationMessage("touched", new Array(65).fill("pane-1"));
    check("a malformed touched message is ignored", true);
  }
  r = await run((t) => { t.state.processes = null; });
  check("no process listing: stays awake", r.result.reason === "process-list-unavailable" && r.calls.stop.length === 0);
  r = await run((t) => { t.state.terminalPids = null; });
  check("unreadable terminal holders: stays awake", r.result.reason === "process-list-unavailable");
  r = await run((t) => {
    t.state.session.ttyPath = null;
    // What listTerminalPids answers on POSIX for an unknown terminal.
    t.deps.terminalPids = async (pane) => (pane.ttyPath === null ? null : t.state.terminalPids);
  });
  check(
    "a pane whose terminal is unknown is asked about, and stays awake on POSIX",
    r.result.reason === "process-list-unavailable" && r.calls.stop.length === 0,
    r.result,
  );
  r = await run();
  check(
    "the pane's terminal and shell are what the holder check reads",
    JSON.stringify(r.calls.terminalPanes) === JSON.stringify([{ pid: 100, ttyPath: "/dev/pts/7" }]),
    r.calls.terminalPanes,
  );
  r = await run((t) => {
    t.state.processes = [...t.state.processes, { pid: 103, parentPid: 100, startMs: NOW - 300 * MIN, command: "node vite" }];
  });
  check("a dev server in the pane keeps it awake", r.result.reason === "other-processes" && r.calls.stop.length === 0, r.result);
  {
    // A Claude typed into a plain zsh pane whose prompt theme (powerlevel10k)
    // forked its git status workers: copies of the pane's shell, disowned to
    // init, in its session and on its terminal, one running gitstatusd.
    const shellAt = NOW - 200 * MIN;
    const promptPane = (t, extra = []) => {
      // gitstatus's subshell (109) forked the workers and exited: they keep its group.
      const inSession = (pid, parentPid, startMs, command, processGroupId) => ({ pid, parentPid, startMs, command, sessionId: 100, processGroupId });
      t.state.processes = [
        inSession(100, 1, shellAt, "/usr/bin/zsh -l", 100),
        inSession(101, 100, shellAt + 5 * MIN, "node /usr/local/bin/claude", 101),
        inSession(102, 101, shellAt + 5 * MIN + 2_000, "node /srv/mcp/index.js", 101),
        inSession(110, 1, shellAt, "/usr/bin/zsh -l", 109),
        inSession(111, 1, shellAt + 1_000, "/usr/bin/zsh -l", 109),
        inSession(112, 111, shellAt + 1_000, "/home/u/.cache/gitstatus/gitstatusd-linux-x86_64 -G v1.5.4 -s -1 -t 16", 109),
        ...extra,
      ];
      t.state.terminalPids = [100, 101, 102, 110, 111, 112, ...extra.map((entry) => entry.pid)];
    };
    for (const [how, req] of [
      ["the timer", request()],
      ["Sleep now", request({ placement: "visible", manual: true })],
    ]) {
      const said = [];
      r = await run((t) => {
        promptPane(t);
        t.deps.log = (line) => said.push(line);
      }, req);
      check(`${how}: the prompt theme's own workers on the terminal let the pane sleep`, r.result.ok === true && r.calls.stop.length === 1, r.result);
      check(
        `${how}: the log names what it let through, by program only`,
        said.some((line) => line.endsWith(", prompt helpers 110 zsh, 111 zsh, 112 gitstatusd-linux-x86_64)")) && !said.some((line) => line.includes("-G v1")),
        said,
      );
      said.length = 0;
      r = await run((t) => {
        promptPane(t, [{ pid: 120, parentPid: 1, startMs: shellAt + 30 * MIN, command: "sleep 3600", sessionId: 100, processGroupId: 120 }]);
        t.deps.log = (line) => said.push(line);
      }, req);
      check(
        `${how}: a disowned job beside them still keeps the pane awake`,
        r.result.reason === "other-processes" && /^terminal holder 120 sleep \+1800s: not the pane's shell$/.test(r.result.detail ?? "") && r.calls.stop.length === 0,
        r.result,
      );
      if (req.manual) {
        check("Sleep now logs why it refused, by program only", said.some((line) => line.includes("Sleep now refused: other-processes (terminal holder 120 sleep")) && !said.some((line) => line.includes("3600")), said);
      }
    }
    // powerlevel10k's async worker (113, reading the pane shell's worker
    // pipe) and its keepalive (114), left by a subshell (108) that exited.
    const worker = [
      { pid: 113, parentPid: 1, startMs: shellAt + 1_000, command: "/usr/bin/zsh -l", sessionId: 100, processGroupId: 108 },
      { pid: 114, parentPid: 1, startMs: shellAt + 1_000, command: "/usr/bin/zsh -l", sessionId: 100, processGroupId: 108 },
    ];
    const asked = [];
    const said = [];
    r = await run((t) => {
      promptPane(t, worker);
      t.deps.terminalInputs = async (pids) => {
        asked.push([...pids]);
        return new Map([[113, "/tmp/p10k.worker.1000.100.1792000000.fifo (deleted)"]]);
      };
      t.deps.log = (line) => said.push(line);
    }, request({ placement: "visible", manual: true }));
    check(
      "Sleep now: the theme's async worker, proved by the pipe it reads, lets the pane sleep",
      r.result.ok === true && r.calls.stop.length === 1 && said.some((line) => line.endsWith(", prompt helpers 110 zsh, 111 zsh, 112 gitstatusd-linux-x86_64, 113 zsh, 114 zsh)")),
      { result: r.result, said },
    );
    check("the pipes are read for the terminal's holders", JSON.stringify(asked) === JSON.stringify([[100, 101, 102, 110, 111, 112, 113, 114]]), asked);
    r = await run((t) => {
      promptPane(t, worker);
      t.deps.terminalInputs = async () => new Map();
    }, request({ placement: "visible", manual: true }));
    check(
      "Sleep now: without the worker's pipe the same copies keep the pane awake",
      r.result.reason === "other-processes" && /^terminal holder 113 zsh \+1s: not in the git status daemon's process group$/.test(r.result.detail ?? "") && r.calls.stop.length === 0,
      r.result,
    );
    r = await run((t) => {
      promptPane(t, worker);
      t.deps.terminalInputs = () => new Promise(() => {});
    }, request({ placement: "visible", manual: true }));
    check(
      "Sleep now: a pipe read that never answers gives up and keeps the pane awake",
      r.result.reason === "other-processes" && r.calls.stop.length === 0,
      r.result,
    );
  }
  {
    // An idle Codex after its first turn: its code mode host started with
    // that turn, long after boot, and stays.
    const bin = "/opt/fake-codex/bin";
    const codexPane = (t, extra = []) => {
      t.state.evidence = { ...t.state.evidence, runtime: "codex" };
      t.state.processes = [
        { pid: 100, parentPid: 1, startMs: NOW - 200 * MIN, command: "/bin/bash -ic codex resume abc --yolo" },
        { pid: 101, parentPid: 100, startMs: NOW - 200 * MIN, command: `${bin}/codex resume abc --yolo` },
        { pid: 102, parentPid: 101, startMs: NOW - 200 * MIN + 2_000, command: "node /srv/mcp/index.js" },
        { pid: 103, parentPid: 101, startMs: NOW - 120 * MIN, command: `${bin}/codex-code-mode-host --listen grpc+stdio://` },
        ...extra,
      ];
      t.state.terminalPids = [100, 101, 102, 103, ...extra.map((entry) => entry.pid)];
    };
    const files = new Map([[101, `${bin}/codex`], [103, `${bin}/codex-code-mode-host`]]);
    const asked = [];
    const said = [];
    const codexSleepNow = request({ runtime: "codex", placement: "visible", manual: true });
    r = await run((t) => {
      codexPane(t);
      t.deps.executables = async (pids) => {
        asked.push([...pids]);
        return files;
      };
      t.deps.log = (line) => said.push(line);
    }, codexSleepNow);
    check(
      "Sleep now: an idle Codex with its own code mode host sleeps, the host named in the log",
      r.result.ok === true && r.calls.stop.length === 1 && said.some((line) => line.includes("codex helpers 103 codex-code-mode-host")),
      { result: r.result, said },
    );
    check("the executables are read for the host and its Codex only", JSON.stringify(asked) === JSON.stringify([[101, 103]]), asked);
    r = await run((t) => {
      codexPane(t);
      t.deps.executables = async () => new Map();
    }, codexSleepNow);
    check(
      "Sleep now: without the executables the host keeps the pane awake",
      r.result.reason === "other-processes" && /^late child 103 codex-code-mode-host/.test(r.result.detail ?? "") && r.calls.stop.length === 0,
      r.result,
    );
    r = await run((t) => {
      codexPane(t);
      t.deps.executables = () => new Promise(() => {});
    }, codexSleepNow);
    check("Sleep now: an executable read that never answers keeps the pane awake", r.result.reason === "other-processes" && r.calls.stop.length === 0, r.result);
    r = await run((t) => {
      codexPane(t, [{ pid: 104, parentPid: 101, startMs: NOW - 100 * MIN, command: "sleep 913" }]);
      t.deps.executables = async () => files;
    }, codexSleepNow);
    check(
      "Sleep now: the host plus a command Codex left running stays awake, naming the command",
      r.result.reason === "other-processes" && /^late child 104 sleep/.test(r.result.detail ?? "") && r.calls.stop.length === 0,
      r.result,
    );
    asked.length = 0;
    r = await run((t) => {
      t.deps.executables = async (pids) => {
        asked.push([...pids]);
        return new Map();
      };
    });
    check("no executable is read for a pane without a Codex helper", r.result.ok === true && asked.length === 0, asked);
  }
  r = await run((t) => {
    t.state.duringList = (s) => { s.session = { ...s.session, generationId: "gen-2" }; };
  });
  check("a pane respawned while listing is not stopped", r.result.reason === "respawned" && r.calls.stop.length === 0);
  r = await run((t) => {
    t.state.duringList = (s) => { s.evidence = { ...s.evidence, lastUserInputAt: NOW, lastComposerEditAt: NOW, lastSubmitAt: NOW }; };
  });
  check("input that arrives while listing keeps it awake", r.result.reason === "not-idle-long-enough" && r.calls.stop.length === 0);
  r = await run((t) => { t.state.stopResult = false; });
  check("a stop that did not happen is reported", r.result.reason === "stop-failed");
  r = await run((t) => { t.deps.watchedOnPhone = (paneId) => paneId === "pane-1"; });
  check(
    "a pane a paired phone has open stays awake without listing processes",
    r.result.reason === "watched-on-phone" && r.calls.list === 0 && r.calls.stop.length === 0,
    r.result,
  );
  r = await run((t) => {
    let calls = 0;
    t.deps.watchedOnPhone = () => (calls += 1) > 1;
  });
  check("a phone that opens the pane while processes are listed keeps it awake", r.result.reason === "watched-on-phone" && r.calls.stop.length === 0);

  {
    ah.resetAgentHibernationForTests();
    const t = makeDeps();
    let release;
    t.deps.listProcesses = () => new Promise((resolve) => { release = () => resolve(t.state.processes); });
    const first = ah.hibernateAgentPane(request(), t.deps);
    await new Promise((resolve) => setTimeout(resolve, 10));
    const second = await ah.hibernateAgentPane(request(), t.deps);
    release();
    const firstResult = await first;
    check("one decision per pane at a time", second.reason === "in-flight" && firstResult.ok === true && t.calls.stop.length === 1);
  }

  r = await run((t) => { t.state.evidence.scheduledWork = "a wake-up by 20:31"; });
  check(
    "a scheduled wake-up keeps the agent, and the log says what it waits for",
    r.result.reason === "scheduled-work" && r.result.detail === "a wake-up by 20:31" && r.calls.stop.length === 0,
    r.result,
  );

  // ── When a ScheduleWakeup fires ──
  {
    const at = scheduledWork.scheduledWakeAt;
    check("a delay in seconds", at({ delaySeconds: 600 }, NOW) === NOW + 600_000);
    check("a delay in minutes", at({ minutes: 5 }, NOW) === NOW + 300_000);
    check("a delay in milliseconds", at({ delayMs: 90_000 }, NOW) === NOW + 90_000);
    check("a time", at({ at: new Date(NOW + 20 * MIN).toISOString() }, NOW) === NOW + 20 * MIN);
    check("clamped as the runtime does: a minute at least", at({ delaySeconds: 10 }, NOW) === NOW + 60_000);
    check("and an hour at most", at({ delaySeconds: 99_999 }, NOW) === NOW + 3_600_000);
    check("nothing readable", at({ prompt: "go" }, NOW) === null && at(null, NOW) === null);

    // Every hold ends on its own.
    const MARGIN = scheduledWork.SCHEDULED_WAKE_MARGIN_MS;
    const T0 = new Date(2026, 10, 23, 10, 0).getTime();
    let s = new scheduledWork.ScheduledWork();
    const note = s.toolStarted("ScheduleWakeup", { prompt: "later" }, T0);
    check(
      "an unreadable wake-up time holds an hour and the margin, and says so",
      /until \d\d:\d\d at most/.test(note ?? "") && s.describe(T0 + 3_600_000 + MARGIN - 1) !== null && s.describe(T0 + 3_600_000 + MARGIN) === null,
      note,
    );
    s.toolStarted("ScheduleWakeup", { delaySeconds: 900 }, T0);
    s.toolStarted("ScheduleWakeup", { stop: true }, T0 + 1);
    check("ScheduleWakeup stop ends the loop: nothing held", s.describe(T0 + 2) === null);
    const cron = (input, response, now = T0) => {
      s.toolStarted("CronCreate", input, now);
      return s.toolFinished("CronCreate", input, response, false, now);
    };
    s = new scheduledWork.ScheduledWork();
    cron({ cron: "30 10 * * *", prompt: "once", recurring: false }, { id: "c1" });
    check(
      "a one-shot cron holds until it fires, plus the margin",
      s.describe(T0) === "a cron job" && s.describe(T0 + 30 * MIN + MARGIN - 1) === "a cron job" && s.describe(T0 + 30 * MIN + MARGIN) === null,
    );
    s = new scheduledWork.ScheduledWork();
    const unreadable = cron({ cron: "whenever", recurring: false }, { id: "c2" });
    check(
      "a one-shot cron with no readable time holds 24 h at most, and says so",
      /24 h/.test(unreadable ?? "") && s.describe(T0 + 23 * 60 * MIN) !== null && s.describe(T0 + 24 * 60 * MIN) === null,
      unreadable,
    );
    s = new scheduledWork.ScheduledWork();
    cron({ cron: "*/5 * * * *", prompt: "poll" }, { id: "c3" });
    // Claude Code 2.1.330 keeps a recurring task 30 days (7 before).
    check(
      "a recurring cron 10 and 29 days old is still held, as long as the runtime keeps it",
      s.describe(T0 + 10 * 24 * 60 * MIN) === "a cron job" && s.describe(T0 + 29 * 24 * 60 * MIN) === "a cron job",
    );
    // The runtime fires the task one last time at its expiry, up to half an
    // hour late: the hold covers that run.
    const lastRunBy = T0 + 30 * 24 * 60 * MIN + scheduledWork.RECURRING_LAST_RUN_MARGIN_MS;
    check(
      "it is held through the last run at the runtime's expiry",
      scheduledWork.RECURRING_CRON_HOLD_MS === 30 * 24 * 60 * MIN &&
        scheduledWork.RECURRING_LAST_RUN_MARGIN_MS >= 32 * MIN &&
        s.describe(T0 + 30 * 24 * 60 * MIN + 32 * MIN) === "a cron job",
    );
    check("and not past it", s.describe(lastRunBy - 1) !== null && s.describe(lastRunBy) === null);
    s = new scheduledWork.ScheduledWork();
    s.toolStarted("CronCreate", { cron: "0 * * * *" }, T0);
    check("a cron waiting on its permission prompt counts", s.describe(T0) === "a cron job");
    s.turnEnded();
    check("and is dropped when the turn ends with no answer (denied or interrupted)", s.describe(T0) === null);
    s = new scheduledWork.ScheduledWork();
    cron({ cron: "0 * * * *" }, "Created cron job 7f3a12 (every hour)");
    s.toolFinished("CronDelete", { id: "7f3a12" }, null, false, T0);
    check("the id is read from the answer's text, not the word job", s.describe(T0) === null);
    cron({ cron: "0 * * * *" }, "Created.");
    s.toolFinished("CronDelete", { id: "zz99" }, null, false, T0);
    check("a delete of an id never learned clears the one cron held", s.describe(T0) === null);
    check("an answer's structured id wins", scheduledWork.cronId({ id: "abc", content: "job 123" }) === "abc");
    check("a keyword alone is no id", scheduledWork.cronId("Created cron job") === null);

    const fire = scheduledWork.nextCronFire;
    {
      const at = (h, m) => new Date(2026, 5, 10, h, m).getTime();
      const soon = scheduledWork.cronFiresSoon;
      const daily = { recurring: true, fireAt: null, expression: "0 9 * * *" };
      check("a daily job is close only within the hour before it", !soon(daily, at(7, 30)) && soon(daily, at(8, 30)) && !soon(daily, at(9, 5)));
      check("a job every few minutes is always close", soon({ ...daily, expression: "*/5 * * * *" }, at(3, 2)));
      const once = { recurring: false, fireAt: at(8, 0) };
      check("a one-shot is close until just after its time", !soon(once, at(6, 0)) && soon(once, at(7, 30)) && soon(once, at(8, 1)) && !soon(once, at(8, 5)));
      check("a job without a readable time holds nothing", !soon({ recurring: true, fireAt: null }, at(8, 0)) && !soon({ recurring: false, fireAt: null }, at(8, 0)));
      const held = new scheduledWork.ScheduledWork();
      held.toolStarted("CronCreate", { cron: "*/5 * * * *" }, at(3, 0));
      held.toolFinished("CronCreate", { cron: "*/5 * * * *" }, { id: "j1" }, false, at(3, 0));
      const again = new scheduledWork.ScheduledWork();
      again.restore(held.savedCrons(at(3, 1)), at(3, 1));
      check("a restart keeps when a recurring job runs", held.wakesSoon(at(3, 1)) && again.wakesSoon(at(3, 1)));
    }
    check("cron: later today", fire("30 14 * * *", T0) === new Date(2026, 10, 23, 14, 30).getTime());
    check("cron: tomorrow", fire("0 9 * * *", T0) === new Date(2026, 10, 24, 9, 0).getTime());
    check("cron: a step", fire("*/15 * * * *", T0) === new Date(2026, 10, 23, 10, 15).getTime());
    check("cron: next year", fire("0 9 1 1 *", T0) === new Date(2027, 0, 1, 9, 0).getTime());
    const monday = new Date(fire("0 9 * * 1", T0) ?? 0);
    check("cron: a weekday", monday.getDay() === 1 && monday.getHours() === 9 && monday.getTime() > T0);
    s = new scheduledWork.ScheduledWork();
    const farNote = cron({ cron: "0 9 1 1 *", prompt: "once", recurring: false }, { id: "c9" });
    const ONE_SHOT_CAP = scheduledWork.ONE_SHOT_MAX_HOLD_MS;
    check(
      "a one-shot cron far away (or already past, so next year) holds a week at most",
      ONE_SHOT_CAP === 7 * 24 * 60 * MIN && s.describe(T0 + ONE_SHOT_CAP + MARGIN - 1) !== null && s.describe(T0 + ONE_SHOT_CAP + MARGIN) === null,
    );
    check("and says so, in the cap's own words", farNote === "one-shot cron fires more than 7 days away: kept awake 7 days at most", farNote);
    check(
      "a hold's length in a log line follows its constant",
      scheduledWork.holdLength(scheduledWork.RECURRING_CRON_HOLD_MS) === "30 days" && scheduledWork.holdLength(scheduledWork.ONE_SHOT_UNKNOWN_HOLD_MS) === "24 h",
    );
    check(
      "a hold that is not whole hours is written in minutes",
      scheduledWork.holdLength(20 * MIN) === "20 min" && scheduledWork.holdLength(90 * MIN) === "90 min" && scheduledWork.holdLength(60 * MIN) === "1 h",
    );
    const settingsDoc = fs.readFileSync(path.join(__dirname, "..", "docs", "shortcuts-and-settings.md"), "utf8").replace(/\s+/g, " ");
    check(
      "the settings doc gives a repeating cron's hold from its constant",
      settingsDoc.includes(`a repeating cron job until it is deleted (${scheduledWork.holdLength(scheduledWork.RECURRING_CRON_HOLD_MS)} at most`),
    );
    check("cron: nonsense", fire("every day", T0) === null && fire("61 * * * *", T0) === null);
    check("cron: a weekday range ending in 7 (Sunday)", fire("0 9 * * 1-7", T0) === new Date(2026, 10, 24, 9, 0).getTime());
    const sunday = new Date(fire("0 9 * * 6-7", T0) ?? 0);
    check("cron: Saturday to Sunday", sunday.getDay() === 6 && sunday.getHours() === 9);
    check("cron: 7 alone is Sunday", new Date(fire("0 9 * * 7", T0) ?? 0).getDay() === 0);

    // ── Saved across a restart ──
    const DAY = 24 * 60 * MIN;
    s = new scheduledWork.ScheduledWork();
    cron({ cron: "*/5 * * * *", prompt: "poll" }, { id: "rec" });
    cron({ cron: "30 10 * * *", prompt: "once", recurring: false }, { id: "one" });
    cron({ cron: "whenever", recurring: false }, { id: "vague" });
    const saved = s.savedCrons(T0);
    check(
      "the held crons are saved with their id, creation time, kind and next time",
      JSON.stringify(saved) ===
        JSON.stringify([
          { id: "rec", createdAt: T0, recurring: true, fireAt: null, expression: "*/5 * * * *" },
          { id: "one", createdAt: T0, recurring: false, fireAt: T0 + 30 * MIN },
          { id: "vague", createdAt: T0, recurring: false, fireAt: null },
        ]),
      saved,
    );
    let r2 = new scheduledWork.ScheduledWork();
    let restoreNote = r2.restore(saved, T0 + 10 * MIN);
    check(
      "a restart holds them again, until the same times as before",
      r2.describe(T0 + 10 * MIN) === "3 cron jobs" && JSON.stringify(r2.savedCrons(T0 + 10 * MIN)) === JSON.stringify(saved) && /3 cron jobs/.test(restoreNote ?? ""),
      restoreNote,
    );
    r2 = new scheduledWork.ScheduledWork();
    restoreNote = r2.restore(saved, T0 + 31 * MIN);
    check(
      "a one-shot whose time passed while Studio was closed is not held, and the log says why",
      JSON.stringify(r2.savedCrons(T0 + 31 * MIN).map((c) => c.id)) === '["rec","vague"]' && /one dropped \(its time passed\)/.test(restoreNote ?? ""),
      restoreNote,
    );
    r2 = new scheduledWork.ScheduledWork();
    restoreNote = r2.restore(saved, T0 + 25 * 60 * MIN);
    check("a one-shot with no readable time is not held past its 24 h", r2.describe(T0 + 25 * 60 * MIN) === "a cron job" && /vague dropped/.test(restoreNote ?? ""), restoreNote);
    r2 = new scheduledWork.ScheduledWork();
    for (const age of [10, 29]) {
      r2 = new scheduledWork.ScheduledWork();
      restoreNote = r2.restore(saved.filter((c) => c.recurring), T0 + age * DAY);
      check(`a recurring cron ${age} days old is held again after a restart`, r2.describe(T0 + age * DAY) === "a cron job" && !/dropped/.test(restoreNote ?? ""), restoreNote);
    }
    r2 = new scheduledWork.ScheduledWork();
    const expired = T0 + 30 * DAY + scheduledWork.RECURRING_LAST_RUN_MARGIN_MS;
    restoreNote = r2.restore(saved.filter((c) => c.recurring), expired - 1);
    check("a recurring cron at its expiry is held again after a restart, for its last run", r2.describe(expired - 1) === "a cron job" && !/dropped/.test(restoreNote ?? ""), restoreNote);
    r2 = new scheduledWork.ScheduledWork();
    restoreNote = r2.restore(saved, expired);
    check("a recurring cron past the runtime's 30-day expiry is not held", r2.describe(expired) === null && /rec dropped \(expired after 30 days\)/.test(restoreNote ?? ""), restoreNote);
    check("a hold already there is not restored twice", (() => { const again = new scheduledWork.ScheduledWork(); again.restore(saved, T0); return again.restore(saved, T0) === null && again.describe(T0) === "3 cron jobs"; })());
    r2 = new scheduledWork.ScheduledWork();
    r2.restore([{ id: "unnamed-1", createdAt: T0, recurring: true, fireAt: null }], T0);
    r2.toolStarted("CronCreate", { cron: "0 * * * *" }, T0);
    r2.toolFinished("CronCreate", { cron: "0 * * * *" }, "Created.", false, T0);
    check("a new cron with no id does not take a restored stand-in's place", r2.describe(T0) === "2 cron jobs");

    // CronDelete calls the transcript shows after the save.
    let calls = 0;
    const line = (at, id, isError = false) => {
      const callId = `toolu_${++calls}`;
      const timestamp = new Date(at).toISOString();
      return [
        JSON.stringify({ type: "assistant", timestamp, message: { content: [{ type: "tool_use", id: callId, name: "CronDelete", input: id === null ? {} : { id } }] } }),
        JSON.stringify({ type: "user", timestamp, message: { content: [{ type: "tool_result", tool_use_id: callId, is_error: isError, content: isError ? "The user doesn't want to proceed" : "Deleted" }] } }),
      ].join("\n");
    };
    const unanswered = JSON.stringify({ type: "assistant", timestamp: new Date(T0 + 3 * MIN).toISOString(), message: { content: [{ type: "tool_use", id: "toolu_open", name: "CronDelete", input: { id: "vague" } }] } });
    const found = scheduledWork.cronDeletesInTranscript(
      [
        '{"partial line',
        line(T0 - MIN, "old"),
        line(T0 + MIN, "rec"),
        line(T0 + 2 * MIN, null),
        line(T0 + 2 * MIN, "one", true),
        unanswered,
        '{"type":"user","message":{"content":"CronDelete"}}',
      ].join("\n"),
      T0,
    );
    check(
      "the transcript's deletes after the save are read; not the ones before, a denied one, or one with no result",
      JSON.stringify(found) === '{"ids":["rec"],"unnamed":1}',
      found,
    );
    r2 = new scheduledWork.ScheduledWork();
    r2.restore(saved, T0);
    const goneNote = r2.deletedElsewhere({ ids: ["rec", "made-there"], unnamed: 0 });
    check(
      "a cron deleted while Studio was closed is no longer held; an id made there says nothing of ours",
      JSON.stringify(r2.savedCrons(T0).map((c) => c.id)) === '["one","vague"]' && /1 cron job deleted/.test(goneNote ?? ""),
      goneNote,
    );

    // A cap ends a hold with one log line, in the cap's own words.
    s = new scheduledWork.ScheduledWork();
    cron({ cron: "*/5 * * * *" }, { id: "monthly" });
    const capEnds = T0 + 30 * DAY + scheduledWork.RECURRING_LAST_RUN_MARGIN_MS;
    s.describe(capEnds - 1);
    check("no line before the cap", s.takeNotes().length === 0);
    s.describe(capEnds);
    const capNotes = s.takeNotes();
    check("one line when a hold ends at the 30-day cap", capNotes.length === 1 && /monthly held for 30 days/.test(capNotes[0]) && s.takeNotes().length === 0, capNotes);
    s = new scheduledWork.ScheduledWork();
    cron({ cron: "0 9 1 1 *", prompt: "once", recurring: false }, { id: "far" });
    s.describe(T0 + 7 * DAY + MARGIN);
    const oneShotNotes = s.takeNotes();
    check("one line when a one-shot hold ends at the 7-day cap", oneShotNotes.length === 1 && /far held for 7 days/.test(oneShotNotes[0]), oneShotNotes);
    s = new scheduledWork.ScheduledWork();
    // T0 is Monday 23 Nov 10:00: this one fires a minute before the 7-day mark.
    cron({ cron: "59 9 30 11 *", prompt: "once", recurring: false }, { id: "near" });
    s.describe(T0 + 7 * DAY - MIN + MARGIN);
    const nearNotes = s.takeNotes();
    check("a one-shot that fires just before the 7-day mark ends with no cap line", s.describe(T0 + 7 * DAY - MIN + MARGIN) === null && nearNotes.length === 0, nearNotes);
  }

  // ── Sleep now (manual) ──
  {
    const manual = (extra = {}) => request({ placement: "visible", manual: true, ...extra });
    const fresh = (t) => {
      t.state.session = { ...t.state.session, lastInputAt: NOW - 5_000, lastOutputAt: NOW - 1_000 };
      Object.assign(t.state.evidence, {
        lastUserInputAt: NOW - 5_000,
        lastComposerEditAt: NOW - 5_000,
        lastSubmitAt: NOW - 5_000,
        lastOutputAt: NOW - 1_000,
        structured: true,
        settledAt: NOW - 5_000,
      });
    };
    r = await run(fresh, manual());
    check("Sleep now skips the idle clock", r.result.ok === true && r.calls.stop.length === 1, r.result);
    r = await run(fresh);
    check("the timer still waits for the clock", r.result.ok === false && r.calls.stop.length === 0, r.result);
    r = await run((t) => { t.deps.policy = async () => ({ idleMs: 0, workspaceIdleMs: {}, tickMs: MIN, memoryLevel: "ok" }); }, manual());
    check("Sleep now works with hibernation off", r.result.ok === true, r.result);
    r = await run((t) => { t.deps.policy = async () => ({ idleMs: 30 * MIN, workspaceIdleMs: { w1: 0 }, tickMs: MIN, memoryLevel: "ok" }); t.deps.placement = () => ({ workspaceId: "w1" }); }, manual());
    check("Sleep now works in a workspace set to Never", r.result.ok === true, r.result);
    r = await run((t) => { t.state.evidence.state = "working"; t.state.evidence.chipState = "working"; t.state.evidence.turnActive = true; }, manual());
    check("Sleep now leaves a working agent running", r.result.reason === "agent-busy" && r.calls.stop.length === 0, r.result);
    r = await run((t) => { t.state.evidence.lastComposerEditAt = NOW - 1_000; }, manual());
    check("Sleep now leaves unsent text alone", r.result.reason === "unsent-input" && r.calls.stop.length === 0, r.result);
    r = await run((t) => { t.state.processes = [...t.state.processes, { pid: 103, parentPid: 100, startMs: NOW - 300 * MIN, command: "node vite" }]; }, manual());
    check("Sleep now refuses another program in the terminal", r.result.reason === "other-processes" && r.calls.stop.length === 0, r.result);
    r = await run((t) => { t.state.session = { ...t.state.session, remote: true }; }, manual());
    check("Sleep now refuses a remote pane", r.result.reason === "remote" && r.calls.stop.length === 0, r.result);
    // Known only from its screen: a working frame the patterns missed looks
    // like idle output, so output in the last seconds keeps it running.
    r = await run((t) => { fresh(t); Object.assign(t.state.evidence, { structured: false, settledAt: 0 }); }, manual());
    check(
      "Sleep now leaves a screen-only agent that printed a moment ago running",
      r.result.reason === "recent-output" && /^output 1s ago$/.test(r.result.detail ?? "") && r.calls.stop.length === 0,
      r.result,
    );
    r = await run((t) => {
      fresh(t);
      Object.assign(t.state.evidence, { structured: false, settledAt: 0, lastOutputAt: NOW - 10_000 });
      t.state.session = { ...t.state.session, lastOutputAt: NOW - 10_000 };
    }, manual());
    check("and puts it to sleep once it has been quiet a few seconds", r.result.ok === true, r.result);

    // A held census verdict is not reused: the dev server may have ended.
    ah.resetAgentHibernationForTests();
    const t = makeDeps();
    const lone = t.state.processes;
    t.state.processes = [...lone, { pid: 103, parentPid: 100, startMs: NOW - 300 * MIN, command: "node vite" }];
    await ah.hibernateAgentPane(request(), t.deps);
    t.state.processes = lone;
    const now = await ah.hibernateAgentPane(manual(), t.deps);
    check("Sleep now takes a fresh census", now.ok === true && t.calls.list === 2, { now, list: t.calls.list });

    // The timer's decision in flight: Sleep now waits for it.
    ah.resetAgentHibernationForTests();
    const w = makeDeps();
    let release;
    w.deps.listProcesses = () => new Promise((resolve) => { release = () => resolve(w.state.processes); });
    const timer = ah.hibernateAgentPane(request(), w.deps);
    await new Promise((resolve) => setTimeout(resolve, 10));
    const pressed = ah.hibernateAgentPane(manual(), w.deps);
    release();
    const [timerResult, pressedResult] = await Promise.all([timer, pressed]);
    check(
      "Sleep now during the timer's decision answers with its sleep, one stop",
      timerResult.ok === true && pressedResult.ok === true && w.calls.stop.length === 1,
      { timerResult, pressedResult, stops: w.calls.stop.length },
    );

    // A timer request that starts while Sleep now reads the settings: Sleep
    // now still sees it and waits for it, one decision, one stop.
    ah.resetAgentHibernationForTests();
    const raced = makeDeps();
    const policyOf = raced.deps.policy;
    let policyCalls = 0;
    raced.deps.policy = async () => {
      policyCalls += 1;
      if (policyCalls === 1) await new Promise((resolve) => setTimeout(resolve, 20));
      return policyOf();
    };
    // The timer's census is still running when Sleep now's read returns.
    const listOf = raced.deps.listProcesses;
    raced.deps.listProcesses = async () => {
      await new Promise((resolve) => setTimeout(resolve, 60));
      return listOf();
    };
    const byHand = ah.hibernateAgentPane(manual(), raced.deps);
    const byTimer = ah.hibernateAgentPane(request(), raced.deps);
    const [handResult, timerOutcome] = await Promise.all([byHand, byTimer]);
    check(
      "a timer request during Sleep now's settings read is waited for, not raced",
      handResult.ok === true && timerOutcome.ok === true && raced.calls.stop.length === 1,
      { handResult, timerOutcome, stops: raced.calls.stop.length },
    );

    const said = [];
    ah.resetAgentHibernationForTests();
    const logged = makeDeps({ log: (line) => said.push(line) });
    logged.state.evidence.lastComposerEditAt = NOW - 1_000;
    await ah.hibernateAgentPane(manual(), logged.deps);
    await ah.hibernateAgentPane(manual(), logged.deps);
    check("each refusal of Sleep now is logged", said.length === 2 && said[0] === "pane=pane-1 Sleep now refused: unsent-input (input box not read)", said);
    said.length = 0;
    logged.state.evidence.lastComposerEditAt = NOW - 90 * MIN;
    await ah.hibernateAgentPane(manual(), logged.deps);
    check("and a sleep by hand says so", /^pane=pane-1 claude is sleeping \(visible, Sleep now, census/.test(said[0] ?? ""), said);

    // An agent-busy refusal names the evidence that held it, so the log
    // tells a reported working state from an open turn or pending tools.
    said.length = 0;
    ah.resetAgentHibernationForTests();
    const busy = makeDeps({ log: (line) => said.push(line) });
    Object.assign(busy.state.evidence, { state: "working", chipState: "working", structured: true, turnActive: true, pendingToolCalls: 2 });
    const busyResult = await ah.hibernateAgentPane(manual(), busy.deps);
    check(
      "Sleep now's agent-busy refusal says which evidence held it",
      busyResult.ok === false &&
        busyResult.reason === "agent-busy" &&
        busyResult.detail === "state working (reported by the agent), turn open, 2 pending tool calls" &&
        said[0] === "pane=pane-1 Sleep now refused: agent-busy (state working (reported by the agent), turn open, 2 pending tool calls)",
      { busyResult, said },
    );
    Object.assign(busy.state.evidence, { state: "idle", chipState: "idle", structured: true, turnActive: false, pendingToolCalls: 0, codexAwaitingIdle: true, backgroundRunning: 1 });
    const heldResult = await ah.hibernateAgentPane(manual(), busy.deps);
    check(
      "and names background work and a Codex idle screen still awaited",
      heldResult.ok === false && heldResult.detail === "1 background task, awaiting Codex's idle screen",
      heldResult,
    );
  }

  // ── Census backoff ──
  const devServer = { pid: 103, parentPid: 100, startMs: NOW - 300 * MIN, command: "node vite" };
  {
    ah.resetAgentHibernationForTests();
    const t = makeDeps();
    const lone = t.state.processes;
    t.state.processes = [...lone, devServer];
    const first = await ah.hibernateAgentPane(request(), t.deps);
    const second = await ah.hibernateAgentPane(request(), t.deps);
    check(
      "a census refusal is reused on the next ticks without listing every process again",
      first.reason === "other-processes" && second.reason === "other-processes" && t.calls.list === 1,
      { first, second, list: t.calls.list },
    );
    t.state.evidence.state = "working";
    t.state.evidence.chipState = "working";
    const busy = await ah.hibernateAgentPane(request(), t.deps);
    check("the pane's own state still answers first while the census is held", busy.reason === "agent-busy", busy);
    t.state.evidence.state = "idle";
    t.state.evidence.chipState = "idle";
    t.state.processes = lone;
    t.state.session = { ...t.state.session, generationId: "gen-2" };
    const respawned = await ah.hibernateAgentPane(request(), t.deps);
    check(
      "a new process generation is listed afresh",
      respawned.ok === true && t.calls.list === 2 && t.calls.stop.length === 1,
      { respawned, list: t.calls.list },
    );
  }
  {
    ah.resetAgentHibernationForTests();
    const t = makeDeps();
    let clock = NOW;
    t.deps.now = () => clock;
    const lone = t.state.processes;
    t.state.processes = [...lone, devServer];
    await ah.hibernateAgentPane(request(), t.deps);
    t.state.processes = lone;
    clock += 4 * MIN;
    const held = await ah.hibernateAgentPane(request(), t.deps);
    clock += 2 * MIN;
    const fresh = await ah.hibernateAgentPane(request(), t.deps);
    check(
      "the held verdict expires after five ticks and the stopped dev server lets the pane sleep",
      held.reason === "other-processes" && fresh.ok === true && t.calls.list === 2,
      { held, fresh, list: t.calls.list },
    );
  }
  {
    ah.resetAgentHibernationForTests();
    const t = makeDeps();
    t.state.processes = null;
    await ah.hibernateAgentPane(request(), t.deps);
    await ah.hibernateAgentPane(request(), t.deps);
    check("an unreadable listing is not retried on every tick", t.calls.list === 1, t.calls.list);
  }

  // ── Quit during the stop ──
  {
    ah.resetAgentHibernationForTests();
    const t = makeDeps();
    let duringStop = null;
    t.deps.stop = async () => {
      // pty-manager drops the session from its table as the stop begins.
      H.live = new Set();
      H.placed = new Set(["pane-1"]);
      duringStop = ah.sleepingAgentPanes().get("pane-1") ?? null;
      return true;
    };
    const result = await ah.hibernateAgentPane(request(), t.deps);
    check(
      "a quit while the stop runs already counts the pane as a sleeping agent",
      result.ok === true && duringStop === "claude",
      { result, duringStop },
    );
    ah.resetAgentHibernationForTests();
    const failed = makeDeps();
    failed.state.stopResult = false;
    await ah.hibernateAgentPane(request(), failed.deps);
    check("a stop that did not happen leaves no sleeping mark", !ah.sleepingAgentPanes().has("pane-1"));
    H.live = undefined;
    H.placed = undefined;
  }

  // ── The sleeping pane as main remembers it ──
  {
    ah.resetAgentHibernationForTests();
    const t = makeDeps();
    t.deps.sleepOutput = (paneId) =>
      paneId === "pane-1"
        ? { tail: Buffer.from("the whole screen\r\nthe end of the turn\r\n"), unsent: Buffer.from("the end of the turn\r\n") }
        : null;
    const result = await ah.hibernateAgentPane(request(), t.deps);
    H.live = new Set();
    H.placed = new Set(["pane-1"]);
    check("a stopped pane is asleep for delivery", result.ok === true && ah.agentPaneAsleep("pane-1") === true);
    const first = ah.takeSleepingPane("pane-1", false);
    check(
      "a view that kept its copy learns its runtime, when it slept and only the output it missed",
      first && first.runtime === "claude" && first.sleptAt === NOW && Buffer.from(first.output).toString() === "the end of the turn\r\n",
      first,
    );
    const second = ah.takeSleepingPane("pane-1", false);
    check("that missed output is handed over once", second && second.output === null && second.runtime === "claude", second);
    const fresh = ah.takeSleepingPane("pane-1", true);
    check(
      "an empty view (a reloaded window) gets the pane's newest output, as often as it comes back",
      Buffer.from(fresh?.output ?? []).toString() === "the whole screen\r\nthe end of the turn\r\n" &&
        Buffer.from(ah.takeSleepingPane("pane-1", true)?.output ?? []).toString().startsWith("the whole screen"),
      fresh,
    );
    // The stop's own exit keeps the mark; the woken session's exit ends it.
    H.exits.get("pane-1")?.({ exitCode: 0, signal: 1, sanctioned: true, hibernated: true });
    check("the stop's own exit leaves the pane asleep", ah.agentPaneAsleep("pane-1") === true);
    H.exits.get("pane-1")?.({ exitCode: 0 });
    check(
      "a woken pane whose shell later ends is not taken for a sleeping one",
      ah.agentPaneAsleep("pane-1") === false && !ah.sleepingAgentPanes().has("pane-1") && ah.takeSleepingPane("pane-1") === null,
    );
    H.placed = new Set();
    ah.resetAgentHibernationForTests();
    await ah.hibernateAgentPane(request(), makeDeps().deps);
    check("a closed sleeping pane is not asleep", ah.agentPaneAsleep("pane-1") === false && !H.exits.has("pane-1"));
    H.placed = new Set(["pane-1"]);
    H.live = new Set(["pane-1"]);
    ah.resetAgentHibernationForTests();
    await ah.hibernateAgentPane(request(), makeDeps().deps);
    check("a pane that runs again is awake", ah.agentPaneAsleep("pane-1") === false);
    check("an unknown pane is not asleep", ah.agentPaneAsleep("nope") === false && ah.takeSleepingPane("nope") === null);

    // A pane restored asleep at launch: the renderer tells main.
    ah.resetAgentHibernationForTests();
    H.live = new Set();
    H.placed = new Set();
    check("a restored sleeping pane is recorded", ah.registerRestoredAsleep({ paneId: "r1", runtime: "codex", sleptAt: 1234 }) === true);
    check(
      "it is asleep for delivery and the quit census before the renderer has placed it",
      ah.agentPaneAsleep("r1") === true && ah.sleepingAgentPanes().get("r1") === "codex",
    );
    const restored = ah.takeSleepingPane("r1", true);
    check(
      "a reloaded window finds it asleep since the time it fell asleep, with no output to replay",
      restored && restored.runtime === "codex" && restored.sleptAt === 1234 && restored.output === null,
      restored,
    );
    H.exits.get("r1")?.({ exitCode: 0 });
    check("its record ends when the session that woke it exits", ah.agentPaneAsleep("r1") === false);
    ah.registerRestoredAsleep({ paneId: "r2", runtime: "claude", sleptAt: 1 }, Date.now() - 121_000);
    check("a restored pane the renderer never placed is dropped after the grace time", ah.agentPaneAsleep("r2") === false);
    ah.registerRestoredAsleep({ paneId: "r3", runtime: "claude", sleptAt: 1 }, Date.now() - 121_000);
    H.placed = new Set(["r3"]);
    check("a placed one stays asleep past it", ah.agentPaneAsleep("r3") === true);
    H.live = new Set(["r4"]);
    check("a pane that already runs is not recorded", ah.registerRestoredAsleep({ paneId: "r4", runtime: "claude", sleptAt: 1 }) === false);
    check(
      "malformed records are refused",
      [null, "r5", {}, { paneId: "", runtime: "claude" }, { paneId: "r5", runtime: "aider" }, { paneId: "x".repeat(257), runtime: "claude" }].every(
        (input) => ah.registerRestoredAsleep(input) === false,
      ),
    );
    H.live = undefined;
    H.placed = undefined;
    ah.resetAgentHibernationForTests();
  }

  // ── Policy ──
  H.prefs = { agentHibernationMinutes: 60 };
  let policy = await ah.currentHibernationPolicy();
  check("the policy follows the setting", policy.idleMs === 60 * MIN && policy.tickMs === MIN, policy);
  H.prefs = { agentHibernationMinutes: 0 };
  policy = await ah.currentHibernationPolicy();
  check("Off gives a zero idle time", policy.idleMs === 0);
  H.prefs = { agentHibernationMinutes: 30 };
  // Memory pressure: the policy's idle time is the level's floor when that
  // is sooner than the setting.
  const GB = 1024 ** 3;
  ah.resetMemoryLevelForTests();
  H.memory = { totalBytes: 32 * GB, availableBytes: 16 * GB };
  policy = await ah.currentHibernationPolicy();
  check("plenty of memory keeps the setting's idle time", policy.idleMs === 30 * MIN && policy.memoryLevel === "ok", policy);
  ah.resetMemoryLevelForTests();
  H.memory = { totalBytes: 32 * GB, availableBytes: 3 * GB };
  policy = await ah.currentHibernationPolicy();
  check("low memory gives the 10 minute idle time", policy.idleMs === 10 * MIN && policy.memoryLevel === "low", policy);
  const readsBefore = H.memoryReads;
  H.memory = { totalBytes: 32 * GB, availableBytes: 16 * GB };
  policy = await ah.currentHibernationPolicy();
  check(
    "the level keeps between reads",
    policy.memoryLevel === "low" && H.memoryReads === readsBefore,
    { policy, reads: H.memoryReads },
  );
  ah.resetMemoryLevelForTests();
  H.memory = { totalBytes: 32 * GB, availableBytes: 1 * GB };
  policy = await ah.currentHibernationPolicy();
  check("critical memory gives the 3 minute idle time", policy.idleMs === 3 * MIN && policy.memoryLevel === "critical", policy);
  H.prefs = { agentHibernationMinutes: 30, agentHibernationSoonerWhenLow: false };
  ah.resetMemoryLevelForTests();
  const readsOff = H.memoryReads;
  policy = await ah.currentHibernationPolicy();
  check(
    "with the preference off the setting's idle time holds and memory is not read",
    policy.idleMs === 30 * MIN && policy.memoryLevel === "ok" && H.memoryReads === readsOff,
    policy,
  );
  H.prefs = { agentHibernationMinutes: 0 };
  policy = await ah.currentHibernationPolicy();
  check("pressure never turns hibernation on", policy.idleMs === 0 && H.memoryReads === readsOff, policy);
  H.prefs = { agentHibernationMinutes: 30 };
  ah.resetMemoryLevelForTests();
  H.memory = null;
  policy = await ah.currentHibernationPolicy();
  check("an unreadable memory reading is no pressure", policy.idleMs === 30 * MIN && policy.memoryLevel === "ok", policy);
  // Per-workspace times.
  ah.resetMemoryLevelForTests();
  H.memory = { totalBytes: 32 * GB, availableBytes: 16 * GB };
  H.prefs = { agentHibernationMinutes: 30, agentHibernationWorkspaces: { a: 0, b: 45, c: "x" } };
  policy = await ah.currentHibernationPolicy();
  check(
    "the policy carries each workspace's own idle time",
    policy.idleMs === 30 * MIN && JSON.stringify(policy.workspaceIdleMs) === JSON.stringify({ a: 0, b: 45 * MIN }),
    policy,
  );
  H.prefs = { agentHibernationMinutes: 0, agentHibernationWorkspaces: { b: 45 } };
  policy = await ah.currentHibernationPolicy();
  check(
    "with the default Off a workspace's own time still stands",
    policy.idleMs === 0 && policy.workspaceIdleMs.b === 45 * MIN,
    policy,
  );
  H.prefs = { agentHibernationMinutes: 0, agentHibernationWorkspaces: { a: 0 } };
  const readsNever = H.memoryReads;
  policy = await ah.currentHibernationPolicy();
  check(
    "Off everywhere reads no memory",
    policy.idleMs === 0 && policy.workspaceIdleMs.a === 0 && H.memoryReads === readsNever,
    policy,
  );
  ah.resetMemoryLevelForTests();
  H.memory = { totalBytes: 32 * GB, availableBytes: 3 * GB };
  H.prefs = { agentHibernationMinutes: 30, agentHibernationWorkspaces: { a: 0, b: 45, quick: 5 } };
  policy = await ah.currentHibernationPolicy();
  check(
    "pressure shortens a workspace's time too, and leaves Never and shorter times alone",
    policy.workspaceIdleMs.a === 0 && policy.workspaceIdleMs.b === 10 * MIN && policy.workspaceIdleMs.quick === 5 * MIN,
    policy,
  );
  H.prefs = { agentHibernationMinutes: 30 };
  ah.resetMemoryLevelForTests();
  H.memory = null;
  process.env.CODARA_E2E_HIBERNATION_IDLE_MS = "2000";
  policy = await ah.currentHibernationPolicy();
  check("the e2e override is ignored outside the e2e runner", policy.idleMs === 30 * MIN);
  delete process.env.CODARA_E2E_HIBERNATION_IDLE_MS;

  // ── Notifier ──
  notify.syncTerminalNotifyPanes({
    workspaceId: "ws",
    workspaceName: "W",
    panes: [
      { paneId: "n1", tabId: "t", tabTitle: "T", excluded: false, runtimeHint: "claude" },
      { paneId: "n2", tabId: "t", tabTitle: "T", excluded: false, runtimeHint: "claude" },
      { paneId: "n3", tabId: "t", tabTitle: "T", excluded: false, runtimeHint: "claude" },
      { paneId: "n4", tabId: "t", tabTitle: "T", excluded: false, runtimeHint: "claude" },
      { paneId: "nx", tabId: "w", tabTitle: "workers", excluded: true },
    ],
  });
  let ev = notify.terminalAgentHibernationEvidence("n1");
  check(
    "the notifier hands over its view of the pane",
    ev && ev.runtime === "claude" && ev.state === "idle" && ev.attached === true && ev.pendingToolCalls === 0,
    ev,
  );
  check("an unknown pane has no evidence", notify.terminalAgentHibernationEvidence("nope") === null);
  notify.syncTerminalNotifyPanes({
    workspaceId: "ws-agy",
    workspaceName: "A",
    panes: [{ paneId: "na", tabId: "ta", tabTitle: "T", excluded: false, runtimeHint: "antigravity" }],
  });
  check(
    "an Antigravity pane's evidence names its agent, so main can judge it",
    notify.terminalAgentHibernationEvidence("na")?.runtime === "antigravity",
    notify.terminalAgentHibernationEvidence("na"),
  );
  check("an excluded pane says so", notify.terminalAgentHibernationEvidence("nx")?.excluded === true);
  notify.noteTerminalUserInput("n1", "hel");
  ev = notify.terminalAgentHibernationEvidence("n1");
  check("keys without Enter leave unsent text", ev.lastComposerEditAt > ev.lastSubmitAt, ev);
  notify.noteTerminalUserInput("n1", "lo\r");
  ev = notify.terminalAgentHibernationEvidence("n1");
  check("Enter sends it", ev.lastComposerEditAt === ev.lastSubmitAt && ev.lastSubmitAt > 0, ev);
  for (const [name, keys] of [
    ["a lone Esc", "\x1b"],
    ["Ctrl+C", "\x03"],
    ["Backspace", "\x7f"],
    ["Delete", "\x1b[3~"],
    ["Left and Right", "\x1b[D\x1b[C"],
    ["Home and End", "\x1b[H\x1bOF"],
    ["Page Up and Page Down", "\x1b[5~\x1b[6~"],
    ["Shift+Left", "\x1b[1;2D"],
  ]) {
    const before = notify.terminalAgentHibernationEvidence("n1");
    await new Promise((resolve) => setTimeout(resolve, 2));
    notify.noteTerminalUserInput("n1", keys);
    const after = notify.terminalAgentHibernationEvidence("n1");
    check(
      `${name} after the submit counts as input but leaves no unsent text`,
      after.lastUserInputAt > before.lastUserInputAt && after.lastComposerEditAt === before.lastComposerEditAt,
      { before: before.lastComposerEditAt, after: after.lastComposerEditAt },
    );
  }
  {
    const before = notify.terminalAgentHibernationEvidence("n1");
    await new Promise((resolve) => setTimeout(resolve, 2));
    notify.noteTerminalUserInput("n1", "\x1b[A");
    const after = notify.terminalAgentHibernationEvidence("n1");
    check("Up recalls an earlier prompt, so it can leave text", after.lastComposerEditAt > before.lastComposerEditAt, after);
    notify.noteTerminalUserInput("n1", "\r");
  }
  ev = notify.terminalAgentHibernationEvidence("n1");
  notify.noteTerminalUserInput("n1", "\x1b[I");
  check("a focus report is not typing", notify.terminalAgentHibernationEvidence("n1").lastUserInputAt === ev.lastUserInputAt);
  for (const [name, keys] of [
    ["Shift+Tab (permission mode)", "\x1b[Z"],
    ["Ctrl+O (transcript)", "\x0f"],
    ["Ctrl+T (task list)", "\x14"],
    ["Ctrl+L (redraw)", "\x0c"],
  ]) {
    const before = notify.terminalAgentHibernationEvidence("n1");
    await new Promise((resolve) => setTimeout(resolve, 2));
    notify.noteTerminalUserInput("n1", keys);
    const after = notify.terminalAgentHibernationEvidence("n1");
    check(`${name} puts no text in the box`, after.lastComposerEditAt === before.lastComposerEditAt, after);
  }
  // The unsent-text rule, as judgeAgentEvidence reads it (the policy test
  // covers the judge itself).
  const unsent = (e) => e.lastComposerEditAt > Math.max(e.lastSubmitAt, e.lastComposerClearAt ?? 0);
  // A Claude at its prompt with no turn open: the only state where Ctrl+C
  // empties the box.
  notify.noteTerminalHookEvent("n3", "SessionStart", { session_id: "s-3", source: "startup" });
  {
    notify.noteTerminalUserInput("n3", "half a thought");
    await new Promise((resolve) => setTimeout(resolve, 2));
    const typed = notify.terminalAgentHibernationEvidence("n3");
    check("typed text is unsent", unsent(typed), typed);
    notify.noteTerminalUserInput("n3", "\x03");
    const cleared = notify.terminalAgentHibernationEvidence("n3");
    check("Ctrl+C at Claude's idle prompt empties its box: nothing is unsent", !unsent(cleared), cleared);
    check(
      "but the submit stamp other features guard drafts with stays raw",
      cleared.lastSubmitAt === typed.lastSubmitAt && cleared.lastComposerClearAt > cleared.lastSubmitAt,
      cleared,
    );
    await new Promise((resolve) => setTimeout(resolve, 2));
    notify.noteTerminalUserInput("n3", "more");
    const again = notify.terminalAgentHibernationEvidence("n3");
    check("text typed after the Ctrl+C is unsent again", unsent(again), again);
    notify.noteTerminalUserInput("n3", "abc\x03");
    const mixed = notify.terminalAgentHibernationEvidence("n3");
    check("a Ctrl+C sent together with text is not taken as a clear", unsent(mixed), mixed);
    notify.noteTerminalUserInput("n3", "\x03");
  }
  {
    // A settled Claude with hooks: a hook moves the settle moment, its
    // status line repainting does not.
    ev = notify.terminalAgentHibernationEvidence("n2");
    check("no hook yet: screen-only evidence", ev.structured === false, ev);
    notify.noteTerminalHookEvent("n2", "SessionStart", { session_id: "s-1" });
    ev = notify.terminalAgentHibernationEvidence("n2");
    check("a hook makes the evidence structured", ev.structured === true && ev.settledAt > 0, ev);
    const settled = ev.settledAt;
    await new Promise((resolve) => setTimeout(resolve, 5));
    H.taps.get("n2")?.(Buffer.from("\x1b7\x1b[40;1H\x1b[2K  Opus 4.7 | ctx 41% | 18:02:11\x1b8"));
    ev = notify.terminalAgentHibernationEvidence("n2");
    check(
      "a status line repaint is output but leaves the settle moment",
      ev.settledAt === settled && ev.lastOutputAt > settled && ev.state === "idle",
      ev,
    );
    notify.noteTerminalHookEvent("n2", "UserPromptSubmit", { session_id: "s-1", prompt: "go" });
    ev = notify.terminalAgentHibernationEvidence("n2");
    check("a turn starting moves it", ev.settledAt > settled && ev.turnActive === true, ev);

    // Ctrl+C during a turn interrupts; a draft typed meanwhile can survive it.
    await new Promise((resolve) => setTimeout(resolve, 2));
    notify.noteTerminalUserInput("n2", "next idea");
    notify.noteTerminalUserInput("n2", "\x03");
    ev = notify.terminalAgentHibernationEvidence("n2");
    check("Ctrl+C during a turn clears nothing", ev.lastComposerClearAt < ev.lastComposerEditAt, ev);
    // In a permission dialog it dismisses the dialog, not the draft.
    notify.noteTerminalHookEvent("n2", "PreToolUse", { session_id: "s-1", tool_name: "Bash", tool_input: { command: "ls" } });
    notify.noteTerminalHookEvent("n2", "Notification", { session_id: "s-1", notification_type: "permission_prompt", message: "ok?" });
    await new Promise((resolve) => setTimeout(resolve, 2));
    const asked = notify.terminalAgentHibernationEvidence("n2");
    notify.noteTerminalUserInput("n2", "2");
    ev = notify.terminalAgentHibernationEvidence("n2");
    check(
      "a key that answers a dialog is input, not text in the box",
      asked.state === "blocked" && ev.lastUserInputAt > asked.lastUserInputAt && ev.lastComposerEditAt === asked.lastComposerEditAt,
      { asked, ev },
    );
    await new Promise((resolve) => setTimeout(resolve, 2));
    notify.noteTerminalUserInput("n2", "\x03");
    ev = notify.terminalAgentHibernationEvidence("n2");
    check("Ctrl+C in a permission dialog clears nothing", ev.lastComposerClearAt < ev.lastComposerEditAt, ev);
    notify.noteTerminalHookEvent("n2", "PostToolUse", { session_id: "s-1", tool_name: "Bash" });
    notify.noteTerminalHookEvent("n2", "Stop", { session_id: "s-1" });
    await new Promise((resolve) => setTimeout(resolve, 2));
    const answered = notify.terminalAgentHibernationEvidence("n2");
    notify.noteTerminalUserInput("n2", "then this");
    ev = notify.terminalAgentHibernationEvidence("n2");
    check(
      "once the dialog is gone, typing is text in the box again",
      answered.state !== "blocked" && ev.lastComposerEditAt > answered.lastComposerEditAt,
      { answered, ev },
    );
  }
  {
    // Work scheduled for later: a /loop's ScheduleWakeup and cron jobs leave
    // no process and no background task, yet the agent must stay up for them.
    const hook = (name, extra) => notify.noteTerminalHookEvent("n3", name, { session_id: "s-3", ...extra });
    const tool = (tool_name, tool_input, tool_response) => {
      hook("PreToolUse", { tool_name, tool_input });
      hook("PostToolUse", { tool_name, tool_input, tool_response });
    };
    const scheduled = () => notify.terminalAgentHibernationEvidence("n3").scheduledWork;
    const judged = () => shared.judgeAgentEvidence({ ...notify.terminalAgentHibernationEvidence("n3"), chipState: "idle" }, "claude");
    check("nothing scheduled at first", scheduled() === null && judged() !== "scheduled-work", scheduled());
    tool("ScheduleWakeup", { delaySeconds: 1800, prompt: "check CI", reason: "waiting on CI" });
    const first = scheduled();
    check("a wake-up in 30 minutes keeps the pane awake, named by its clock time", /^a wake-up by \d\d:\d\d$/.test(first ?? "") && judged() === "scheduled-work", first);
    await new Promise((resolve) => setTimeout(resolve, 5));
    check("the words stay the same from tick to tick (one log line, not one a minute)", scheduled() === first, scheduled());
    tool("ScheduleWakeup", { stop: true, reason: "done" });
    check("ScheduleWakeup stop ends the loop", scheduled() === null, scheduled());
    tool("ScheduleWakeup", { delaySeconds: 600 });
    hook("SessionEnd", {});
    check("the session's end ends it", scheduled() === null, scheduled());
    tool("ScheduleWakeup", { prompt: "later" });
    check("a wake-up whose time cannot be read keeps it awake, for a bounded time", /^a wake-up by \d\d:\d\d$/.test(scheduled() ?? ""), scheduled());
    hook("SessionStart", { source: "startup" });
    tool("CronCreate", { cron: "*/30 * * * *", prompt: "poll" }, { id: "cron-7a" });
    check("a cron job keeps it awake", scheduled() === "a cron job" && judged() === "scheduled-work", scheduled());
    hook("SessionStart", { source: "clear" });
    check("/clear keeps it (the same process may keep its crons)", scheduled() === "a cron job", scheduled());
    tool("CronDelete", { id: "cron-7a" });
    check("until it is deleted", scheduled() === null, scheduled());
    hook("PreToolUse", { tool_name: "CronCreate", tool_input: { cron: "0 * * * *" } });
    hook("PostToolUseFailure", { tool_name: "CronCreate", tool_input: { cron: "0 * * * *" } });
    check("a cron that failed to be created keeps nothing", scheduled() === null, scheduled());
    hook("PreToolUse", { tool_name: "CronCreate", tool_input: { cron: "0 * * * *" } });
    hook("Stop", {});
    check("a cron denied at its prompt (no Post hook) is dropped at the turn's end", scheduled() === null, scheduled());
    tool("CronCreate", { cron: "0 * * * *" }, { id: "cron-8b" });
    tool("ScheduleWakeup", { delaySeconds: 600 });
    hook("SessionStart", { source: "resume" });
    check("a resume of the same session keeps its cron (the runtime restores it) and drops the wake-up", scheduled() === "a cron job", scheduled());
    notify.noteTerminalHookEvent("n3", "SessionStart", { session_id: "s-other", source: "resume" });
    check("a resume of another session starts with nothing scheduled", scheduled() === null, scheduled());
    // Back to this block's session for the checks below.
    hook("SessionStart", { source: "startup" });
    // A recurring cron keeps the pane awake as long as the runtime keeps it.
    tool("CronCreate", { cron: "0 9 * * *", prompt: "daily" }, { id: "cron-daily" });
    const realNow = Date.now;
    try {
      for (const days of [10, 29]) {
        Date.now = () => realNow() + days * 24 * 60 * MIN;
        check(`a recurring cron ${days} days old keeps the pane from sleeping`, judged() === "scheduled-work", scheduled());
      }
      Date.now = () => realNow() + 30 * 24 * 60 * MIN + 32 * MIN;
      check("at the runtime's expiry it still does, for the task's last run", judged() === "scheduled-work", scheduled());
      Date.now = () => realNow() + 30 * 24 * 60 * MIN + scheduledWork.RECURRING_LAST_RUN_MARGIN_MS + MIN;
      check("past the runtime's expiry it does not", scheduled() === null && judged() !== "scheduled-work", scheduled());
    } finally {
      Date.now = realNow;
    }
  }
  {
    // A startup dialog no hook announces (an MCP server approval): kept
    // awake until the user answers it.
    notify.noteTerminalHookEvent("n4", "SessionStart", { session_id: "s-4", source: "startup" });
    await new Promise((resolve) => setTimeout(resolve, 2));
    notify.noteTerminalUserInput("n4", "draft");
    await new Promise((resolve) => setTimeout(resolve, 2));
    H.taps.get("n4")?.(Buffer.from("\r\n New MCP server found in .mcp.json: tools\r\n ❯ 1. Use this and all future MCP servers in this project\r\n"));
    let e = notify.terminalAgentHibernationEvidence("n4");
    check(
      "a dialog on screen with no tool call waiting keeps the pane awake",
      e.screenDialog === true && shared.judgeAgentEvidence({ ...e, chipState: "idle" }, "claude") === "waiting-on-user",
      e,
    );
    const realNow = Date.now;
    try {
      Date.now = () => realNow() + 10 * MIN;
      check("held 10 minutes at most: sleeping it loses nothing, the dialog comes back on --resume", notify.terminalAgentHibernationEvidence("n4").screenDialog === false);
    } finally {
      Date.now = realNow;
    }
    notify.noteTerminalUserInput("n4", "\x03");
    e = notify.terminalAgentHibernationEvidence("n4");
    check("Ctrl+C there dismisses the dialog, not the draft", e.lastComposerClearAt < e.lastComposerEditAt && e.screenDialog === false, e);

    // Answered: the prompt and its footer come up, and the window closes.
    H.taps.get("n4")?.(Buffer.from("\r\n> \r\n  ? for shortcuts\r\n"));
    notify.noteTerminalUserInput("n4", "1. plan the release");
    H.taps.get("n4")?.(Buffer.from("\r\n ❯ 1. plan the release\r\n"));
    await new Promise((resolve) => setTimeout(resolve, 2));
    notify.noteTerminalUserInput("n4", "\x03");
    e = notify.terminalAgentHibernationEvidence("n4");
    check("a draft that starts \"1. \" after the caret is no dialog, and Ctrl+C clears it", e.screenDialog === false && e.lastComposerClearAt >= e.lastComposerEditAt, e);

    // A resumed session prints its transcript: phrases that look like a
    // dialog are text, and the pane can sleep.
    notify.noteTerminalHookEvent("n4", "SessionStart", { session_id: "s-4", source: "resume" });
    H.taps.get("n4")?.(
      Buffer.from(
        "\r\n> Allow shallow clones in the script to run faster\r\n Press Enter to wake it\r\n Do you want to proceed with the migration?\r\n ❯ 1. Keep the old table\r\n",
      ),
    );
    e = notify.terminalAgentHibernationEvidence("n4");
    check(
      "a resumed transcript with dialog-like text keeps nothing awake",
      e.screenDialog === false && shared.judgeAgentEvidence({ ...e, chipState: "idle" }, "claude") !== "waiting-on-user",
      e,
    );
    // A startup whose window passed: the same text is transcript too.
    notify.noteTerminalHookEvent("n4", "SessionStart", { session_id: "s-5", source: "startup" });
    try {
      Date.now = () => realNow() + 3 * MIN;
      H.taps.get("n4")?.(Buffer.from("\r\n Do you want to proceed?\r\n ❯ 1. Yes\r\n"));
      e = notify.terminalAgentHibernationEvidence("n4");
    } finally {
      Date.now = realNow;
    }
    check("after the startup window a dialog-like screen holds nothing", e.screenDialog === false, e);
  }
  {
    // A background subagent runs inside the agent's own process: only the
    // hook's task list shows it, and it keeps the pane awake.
    notify.noteTerminalHookEvent("n3", "Stop", {
      session_id: "s-3",
      background_tasks: [{ id: "a1", type: "local_agent", status: "running", description: "review" }],
    });
    const e = notify.terminalAgentHibernationEvidence("n3");
    check(
      "a background subagent keeps the pane awake",
      e.backgroundRunning > 0 && shared.judgeAgentEvidence({ ...e, chipState: "idle" }, "claude") === "agent-busy",
      e,
    );
  }

  // ── The input box, read from the screen ──
  // Keys alone say a draft may sit in the box; the screen says whether it
  // does. Frames are invented, drawn the way Claude Code and Codex draw
  // theirs: Claude's box between two full-width rules over its footer, its
  // placeholder dim with the caret on the first letter; Codex's "›" row over
  // its footer.
  {
    const COLS = 60;
    const ROWS = 14;
    const RULE = "─".repeat(COLS);
    const CARET = "\x1b[7m \x1b[27m";
    // Claude Code's footer while its box holds text; "? for shortcuts" only
    // shows under an empty box.
    const TEXT = "  esc×2 to clear";
    const claudeFrame = (box, footer = "  ? for shortcuts") =>
      "\x1b[?1049h\x1b[H\x1b[2J" +
      ["⏺ Renamed the importer and updated its tests.", "", RULE, ...box, RULE, footer].join("\r\n");
    const codexFrame = (composer) =>
      "\x1b[?1049h\x1b[H\x1b[2J" +
      ["• Renamed the importer and updated its tests.", "", ...composer, "", "  gpt-5.6-sol default · Context 92% left"].join("\r\n");
    H.tails = {};
    H.dims = {};
    const out = (paneId, text) => {
      const chunk = Buffer.from(text);
      (H.tails[paneId] ??= []).push(chunk);
      H.taps.get(paneId)?.(chunk);
    };
    const keys = (paneId, ...presses) => {
      for (const press of presses) notify.noteTerminalUserInput(paneId, press);
    };
    // The key's echo and the frame have settled: read a few seconds later.
    const realNow = Date.now;
    const later = async (fn) => {
      Date.now = () => realNow() + 5_000;
      try {
        return await fn();
      } finally {
        Date.now = realNow;
      }
    };
    const seen = (paneId) =>
      later(async () => {
        await notify.prepareTerminalAgentComposer(paneId);
        const ev = notify.terminalAgentHibernationEvidence(paneId);
        return { ev, verdict: shared.judgeAgentEvidence({ ...ev, chipState: "idle" }, ev.runtime) };
      });
    const panes = [
      ["c1", "claude"],
      ["c2", "claude"],
      ["c3", "claude"],
      ["x1", "codex"],
      ["g1", "grok"],
      ["p1", "pi"],
    ];
    notify.syncTerminalNotifyPanes({
      workspaceId: "ws-box",
      workspaceName: "B",
      panes: panes.map(([paneId, runtimeHint]) => ({ paneId, tabId: "tb", tabTitle: "T", excluded: false, runtimeHint })),
    });
    for (const [paneId] of panes) H.dims[paneId] = { cols: COLS, rows: ROWS };

    keys("p1", "x", "\x7f");
    const piBox = async (input, meter = "1.1%/128k (auto)") => {
      out("p1", "\x1b[2J\x1b[10;1H" + [RULE, input, RULE, "~/project", meter].join("\r\n"));
      await notify.prepareTerminalAgentComposer("p1", "send");
      return later(() => notify.terminalAgentHibernationEvidence("p1", "send").composerOnScreen);
    };
    check("Sending to Pi protects typed text", await piBox("pending" + CARET) === "text");
    check("Sending to Pi protects a multiline prompt", await piBox("line one\r\n" + CARET) === null);
    check("Sending to Pi requires the live footer", await piBox(CARET, "history") === null);
    check("Sending to Pi requires the caret", await piBox("") === null);
    check("Sending to Pi recognizes the empty prompt", await piBox(CARET) === "empty");
    check("Sending to Pi recognizes a TPS footer", await piBox(CARET, "137.5 TPS | 7.2k / 300k auto 2%") === "empty");
    check("Sending to Pi cannot relax hibernation", (await seen("p1")).ev.composerOnScreen === null);

    // A decision through main with the notifier's own evidence, the pane
    // quiet for 40 minutes.
    const decideWith = async (paneId, req = request({ paneId })) =>
      later(async () => {
        ah.resetAgentHibernationForTests();
        const lines = [];
        const t = makeDeps({ log: (line) => lines.push(line) });
        const base = realNow();
        t.deps.now = () => Date.now() + 40 * MIN;
        t.state.session = { ...t.state.session, createdAt: base - 60 * MIN, lastInputAt: base - 60 * MIN, lastOutputAt: base - 60 * MIN };
        t.deps.evidence = (id) => ({
          ...notify.terminalAgentHibernationEvidence(id),
          chipState: "idle",
          structured: true,
          settledAt: base - 60 * MIN,
        });
        t.deps.prepareComposer = (id) => notify.prepareTerminalAgentComposer(id);
        const result = await ah.hibernateAgentPane(req, t.deps);
        return { result, lines, stops: t.calls.stop.length };
      });

    // Typed, then erased with Backspace: the keys still say a draft.
    out("c1", claudeFrame([`❯ ${CARET}`]));
    keys("c1", ..."fix the flaky test");
    out("c1", claudeFrame([`❯ fix the flaky test${CARET}`], TEXT));
    keys("c1", ...Array(18).fill("\x7f"));
    out("c1", claudeFrame([`❯ ${CARET}`]));
    let ev = notify.terminalAgentHibernationEvidence("c1");
    check(
      "typed then erased with Backspace: the keys alone still believe a draft",
      shared.unsentInputBelieved(ev) && ev.composerOnScreen === null,
      ev,
    );
    let s = await seen("c1");
    check("the screen shows the box empty, so it is not unsent text", s.ev.composerOnScreen === "empty" && s.verdict === null, s);
    check(
      "and the stamps other draft guards read are left as they were",
      s.ev.lastComposerEditAt > s.ev.lastSubmitAt && s.ev.lastUserInputAt > s.ev.lastSubmitAt,
      s.ev,
    );
    let d = await decideWith("c1");
    check(
      "it sleeps after the idle time, and the log says what was seen",
      d.result.ok === true && d.stops === 1 && d.lines.some((line) => /claude is sleeping \(.*idle 1800s, input box empty on screen, census/.test(line)),
      d,
    );
    d = await decideWith("c1", request({ paneId: "c1", placement: "visible", manual: true }));
    check(
      "Sleep now gives the same answer",
      d.result.ok === true && d.lines.some((line) => /Sleep now, input box empty on screen/.test(line)),
      d,
    );
    check("no text from the box reaches the log", !d.lines.some((line) => line.includes("flaky")), d.lines);

    // Within a moment of a key the screen may not show it yet: not read.
    keys("c1", "x");
    out("c1", claudeFrame([`❯ x${CARET}`], TEXT));
    await notify.prepareTerminalAgentComposer("c1");
    ev = notify.terminalAgentHibernationEvidence("c1");
    check("a key a moment ago: the box is not read yet", ev.composerOnScreen === null, ev);
    // The pane resized and nothing was drawn since: not read.
    H.dims.c1 = { cols: COLS + 20, rows: ROWS };
    s = await seen("c1");
    check("a pane resized since its last frame is not read", s.ev.composerOnScreen === null && s.verdict === "unsent-input", s.ev);
    H.dims.c1 = { cols: COLS, rows: ROWS };
    s = await seen("c1");
    check("one typed letter is text", s.ev.composerOnScreen === "text" && s.verdict === "unsent-input", s.ev);
    keys("c1", "\r");
    check("a submit ends the belief and lets the screen go", !shared.unsentInputBelieved(notify.terminalAgentHibernationEvidence("c1")));

    // Up recalls an earlier prompt into the box: real text, kept awake.
    out("c2", claudeFrame([`❯ ${CARET}`]));
    keys("c2", "\x1b[A");
    out("c2", claudeFrame([`❯ rerun the migration${CARET}`], TEXT));
    s = await seen("c2");
    check("Up with the recalled prompt still in the box stays awake", s.ev.composerOnScreen === "text" && s.verdict === "unsent-input", s.ev);
    d = await decideWith("c2");
    check(
      "the log says text was seen, never which",
      d.result.reason === "unsent-input" &&
        d.result.detail === "text in the input box on screen" &&
        d.lines.some((line) => line === "pane=c2 stays awake: unsent-input (text in the input box on screen)") &&
        !d.lines.some((line) => line.includes("migration")),
      d,
    );
    d = await decideWith("c2", request({ paneId: "c2", placement: "visible", manual: true }));
    check("Sleep now refuses it too", d.result.reason === "unsent-input" && d.stops === 0, d);
    // Down past the newest prompt empties it again.
    keys("c2", "\x1b[B");
    out("c2", claudeFrame([`❯ ${CARET}`]));
    s = await seen("c2");
    check("Down back to an empty box: it can sleep", s.ev.composerOnScreen === "empty" && s.verdict === null, s.ev);
    // Moved out of watch and back: what it printed meanwhile went unseen,
    // so the screen kept from before is dropped.
    const syncBox = (excludedId) =>
      notify.syncTerminalNotifyPanes({
        workspaceId: "ws-box",
        workspaceName: "B",
        panes: panes.map(([paneId, runtimeHint]) => ({ paneId, tabId: "tb", tabTitle: "T", excluded: paneId === excludedId, runtimeHint })),
      });
    syncBox("c2");
    syncBox(null);
    ev = await later(() => notify.terminalAgentHibernationEvidence("c2"));
    check("a pane excluded and included again has no screen from before", ev.composerOnScreen === null, ev);

    // Real drafts, one line and several, and what an empty box may show.
    keys("c3", ..."split the parser");
    const box = async (rows, footer) => {
      out("c3", claudeFrame(rows, footer));
      return seen("c3");
    };
    const cases = [
      ["one line of typed text stays awake", [`❯ split the parser${CARET}`], TEXT, "text", "unsent-input"],
      ["several lines stay awake", ["❯ split the parser", `  into three files${CARET}`], TEXT, "text", "unsent-input"],
      ["a first line left empty above typed lines stays awake", ["❯ ", `  into three files${CARET}`], TEXT, "text", "unsent-input"],
      ["a pasted-text marker stays awake", [`❯ [Pasted text #1 +40 lines]${CARET}`], TEXT, "text", "unsent-input"],
      [
        "an empty box showing the dim placeholder (caret on its first letter) counts as empty: typed text is never dim",
        [`❯ \x1b[7mT\x1b[27m\x1b[2mry "write a test for the importer"\x1b[22m`],
        undefined,
        "empty",
        null,
      ],
      ["a dim suggestion in an unfocused box counts as empty", ["❯ \x1b[2mrun the full test suite\x1b[22m"], undefined, "empty", null],
      [
        "a suggestion in a gray color, not dim, cannot be told from typed text: stays awake",
        ["❯ \x1b[38;5;245mrun the full test suite\x1b[39m"],
        undefined,
        "text",
        "unsent-input",
      ],
      ["typed text after a dim completion stays awake", ["❯ /comp\x1b[2mact\x1b[22m"], TEXT, "text", "unsent-input"],
      ["an empty box of several rows (a draft that may have scrolled) is not read: stays awake", ["❯ ", "  "], undefined, null, "unsent-input"],
      ["a box with no footer under it is not read: stays awake", [`❯ ${CARET}`], "  Opus 4.8 · ctx 41%", null, "unsent-input"],
      ["the mode line is a footer too", [`❯ ${CARET}`], "  ⏵⏵ accept edits on (shift+tab to cycle)", "empty", null],
    ];
    for (const [name, rows, footer, reading, verdict] of cases) {
      s = await box(rows, footer);
      check(name, s.ev.composerOnScreen === reading && s.verdict === verdict, { reading: s.ev.composerOnScreen, verdict: s.verdict });
    }
    {
      // The rounded box draws its rules with corners.
      const rounded = (row) =>
        "\x1b[?1049h\x1b[H\x1b[2J" + [`╭${"─".repeat(COLS - 2)}╮`, row, `╰${"─".repeat(COLS - 2)}╯`, "  ? for shortcuts"].join("\r\n");
      out("c3", rounded(`│ > ${CARET}`.padEnd(COLS - 1) + "│"));
      s = await seen("c3");
      check("the older rounded box, empty, reads empty", s.ev.composerOnScreen === "empty", s.ev);
      out("c3", rounded(`│ > split the parser${CARET}`.padEnd(COLS - 1) + "│"));
      s = await seen("c3");
      check("and with text in it, text", s.ev.composerOnScreen === "text", s.ev);
    }
    {
      // A draft that draws the box inside the box: its rows are indented
      // under the glyph, so they never pass for the real rules.
      const inner = "─".repeat(COLS - 4);
      out("c3", claudeFrame([`❯ ${inner}`, "  ❯ ", `  ${inner}`, "  ? for shortcuts"], "  esc×2 to clear"));
      s = await seen("c3");
      check("a draft that copies an empty box is not taken for one", s.ev.composerOnScreen !== "empty" && s.verdict === "unsent-input", s.ev);
    }
    {
      // An older empty frame left above the live box (a resize leftover):
      // the lowest box is the one read.
      const stale = ["", RULE, `❯ ${CARET}`, RULE, "  ? for shortcuts", ""];
      const twoBoxes = (live, footer) =>
        "\x1b[?1049h\x1b[H\x1b[2J" + [...stale, RULE, ...live, RULE, footer].join("\r\n");
      out("c3", twoBoxes([`❯ split the parser${CARET}`], TEXT));
      s = await seen("c3");
      check("an older empty frame above a draft: the draft is read", s.ev.composerOnScreen === "text" && s.verdict === "unsent-input", s.ev);
      out("c3", twoBoxes([`❯ split the parser${CARET}`], "  Opus 4.8 · ctx 41%"));
      s = await seen("c3");
      check("and with a footer it does not know under the draft, nothing is read", s.ev.composerOnScreen === null && s.verdict === "unsent-input", s.ev);
    }

    // Codex: its screen is kept anyway; the "›" row over its footer.
    out("x1", codexFrame(["› \x1b[2mAsk Codex to do anything\x1b[22m"]));
    keys("x1", ..."tighten the retry");
    out("x1", codexFrame(["› tighten the retry"]));
    s = await seen("x1");
    check("Codex: typed text stays awake", s.ev.composerOnScreen === "text" && s.verdict === "unsent-input", s.ev);
    out("x1", codexFrame(["› tighten the retry", "  and its backoff"]));
    s = await seen("x1");
    check("Codex: several lines stay awake", s.ev.composerOnScreen === "text", s.ev);
    out("x1", codexFrame(["› ", "  and its backoff"]));
    s = await seen("x1");
    check("Codex: an empty first line above typed lines stays awake", s.ev.composerOnScreen === "text", s.ev);
    keys("x1", ...Array(17).fill("\x7f"));
    out("x1", codexFrame(["› \x1b[2mAsk Codex to do anything\x1b[22m"]));
    s = await seen("x1");
    check("Codex: erased back to its dim placeholder, it can sleep", s.ev.composerOnScreen === "empty" && s.verdict === null, s.ev);
    out("x1", codexFrame(["› ", "", ""]));
    s = await seen("x1");
    check("Codex: blank rows under an empty first line (a draft that may have scrolled) are not read", s.ev.composerOnScreen === null, s.ev);
    out("x1", "\x1b[?1049h\x1b[H\x1b[2J• Renamed the importer.\r\n\r\n› ");
    s = await seen("x1");
    check("Codex: no footer under the row, not read", s.ev.composerOnScreen === null && s.verdict === "unsent-input", s.ev);
    {
      // An older empty frame left above the live composer (a resize
      // leftover), the live footer one the reader does not know: the
      // stale box is not read for the live one.
      const stale = ["› \x1b[2mAsk Codex to do anything\x1b[22m", "", "  ? for shortcuts", ""];
      out("x1", "\x1b[?1049h\x1b[H\x1b[2J" + [...stale, "› tighten the retry", "", "  sol-9 default · 92% context left"].join("\r\n"));
      s = await seen("x1");
      check("Codex: an older empty frame above a draft under an unknown footer is not read", s.ev.composerOnScreen === null && s.verdict === "unsent-input", s.ev);
    }
    {
      // Excluded while the user types, then included again: Codex redraws
      // only the cells that change, so the screen must come from the pty's
      // recorded output, not from what the notifier saw before the gap.
      const placeholder = codexFrame(["› \x1b[2mAsk Codex to do anything\x1b[22m"]);
      const footerRepaint = "\x1b[5;1H\x1b[2K  gpt-5.6-sol default · Context 91% left";
      out("x1", placeholder);
      s = await seen("x1");
      check("Codex: before the gap the box reads empty", s.ev.composerOnScreen === "empty", s.ev);
      syncBox("x1");
      out("x1", codexFrame(["› tighten the retry"]));
      syncBox(null);
      out("x1", footerRepaint);
      s = await seen("x1");
      check(
        "Codex: a draft typed while excluded is read from the recorded output once included again",
        s.ev.composerOnScreen === "text" && s.verdict === "unsent-input",
        s.ev,
      );
      // No recorded output to rebuild from: not read until the next submit.
      syncBox("x1");
      H.tails.x1 = [];
      syncBox(null);
      out("x1", footerRepaint);
      s = await seen("x1");
      check("Codex: included again with nothing recorded, the box is not read", s.ev.composerOnScreen === null && s.verdict === "unsent-input", s.ev);
      keys("x1", "\r");
      // The next key a moment after the submit, so it counts as a new draft.
      await new Promise((resolve) => setTimeout(resolve, 5));
      keys("x1", "a", "\x7f");
      out("x1", placeholder);
      s = await seen("x1");
      check("Codex: after the next submit the box is read again", s.ev.composerOnScreen === "empty", s.ev);
    }
    {
      const framed = (text, footer) => "\x1b[?1049h\x1b[H\x1b[2J\x1b[10;1H" +
        [RULE, "› " + text, RULE, "  GPT-6.2-Sol default · ~", footer].join("\r\n");
      const placeholder = "\x1b[2mAsk Codex to do anything\x1b[22m";
      out("x1", framed(placeholder, "  Browsing · ↑↓ ←→ · ↵ rewind · esc back"));
      await notify.codexRewindScreen("x1").settled();
      const before = notify.terminalAgentHibernationEvidence("x1").lastSubmitAt;
      keys("x1", "\r");
      out("x1", framed("restored prompt", ""));
      s = await seen("x1");
      check("Codex rewind Enter restores a draft without starting a turn",
        s.ev.lastSubmitAt === before && shared.unsentInputBelieved(s.ev) && s.ev.composerOnScreen === "text", s.ev);
      keys("x1", "\x15");
      out("x1", framed(placeholder, "  ? for shortcuts"));
      s = await seen("x1");
      check("Codex ruled box reads empty once the restored prompt is cleared", s.ev.composerOnScreen === "empty", s.ev);
    }

    // A runtime whose box is not read: today's rule.
    out("g1", claudeFrame([`❯ ${CARET}`]));
    keys("g1", ..."draft", ...Array(5).fill("\x7f"));
    s = await seen("g1");
    check("Grok: the box is not read, the keys decide as before", s.ev.composerOnScreen === null && s.verdict === "unsent-input", s.ev);
    d = await decideWith("g1", request({ paneId: "g1", runtime: "grok" }));
    check("and the log says it was not read", d.result.reason === "unsent-input" && d.result.detail === "input box not read", d);
    H.tails = undefined;
    H.dims = undefined;
  }

  // ── The log: one line per change of verdict ──
  {
    ah.resetAgentHibernationForTests();
    const lines = [];
    const t = makeDeps({ log: (line) => lines.push(line) });
    t.state.session = { ...t.state.session, lastOutputAt: NOW - 5 * MIN };
    await ah.hibernateAgentPane(request(), t.deps);
    t.state.session = { ...t.state.session, lastOutputAt: NOW - 6 * MIN };
    const again = await ah.hibernateAgentPane(request(), t.deps);
    check(
      "a refusal repeated on the next tick is logged once, with the stamp that held it",
      lines.length === 1 && lines[0] === "pane=pane-1 stays awake: not-idle-long-enough (pty output 300s ago, needs 1800s)",
      lines,
    );
    check("the caller still gets the fresh detail", again.detail === "pty output 360s ago, needs 1800s", again);

    t.state.session = { ...t.state.session, lastOutputAt: NOW - 60 * MIN };
    t.state.processes = [...t.state.processes, { pid: 103, parentPid: 101, startMs: NOW - 10 * MIN, command: "node /srv/app/dev.js --token=secret" }];
    await ah.hibernateAgentPane(request(), t.deps);
    await ah.hibernateAgentPane(request(), t.deps);
    check(
      "a change of verdict is logged, once, without the process's arguments",
      lines.length === 2 && /^pane=pane-1 stays awake: other-processes \(/.test(lines[1]) && !lines[1].includes("secret"),
      lines,
    );

    ah.resetAgentHibernationForTests();
    lines.length = 0;
    const failing = makeDeps({ log: (line) => lines.push(line) });
    failing.state.stopResult = false;
    await ah.hibernateAgentPane(request(), failing.deps);
    await ah.hibernateAgentPane(request(), failing.deps);
    check(
      "a failed stop is logged every time",
      lines.length === 2 && lines.every((line) => line === "pane=pane-1 stays awake: stop-failed"),
      lines,
    );

    ah.resetAgentHibernationForTests();
    lines.length = 0;
    const sleeps = makeDeps({ log: (line) => lines.push(line) });
    await ah.hibernateAgentPane(request(), sleeps.deps);
    check(
      "a sleep says how long the pane was idle and what the census cost",
      lines.length === 1 && lines[0] === "pane=pane-1 claude is sleeping (background-workspace, idle 1800s, census 3 processes in 0ms, freed unknown, card none)",
      lines,
    );

    ah.resetAgentHibernationForTests();
    lines.length = 0;
    const pressed = makeDeps({
      log: (line) => lines.push(line),
      policy: async () => ({ idleMs: 10 * MIN, workspaceIdleMs: {}, tickMs: MIN, memoryLevel: "low" }),
    });
    await ah.hibernateAgentPane(request(), pressed.deps);
    check(
      "a sleep under memory pressure names the level",
      lines.length === 1 &&
        lines[0] === "pane=pane-1 claude is sleeping (background-workspace, idle 600s, memory low, census 3 processes in 0ms, freed unknown, card none)",
      lines,
    );

    // A pane kept awake for the same reason is said again once an hour.
    ah.resetAgentHibernationForTests();
    lines.length = 0;
    let clock = NOW;
    const held = makeDeps({ log: (line) => lines.push(line), now: () => clock });
    held.state.evidence.state = "working";
    held.state.evidence.chipState = "working";
    for (let minute = 0; minute <= 125; minute += 1) {
      clock = NOW + minute * MIN;
      // The counts in an agent-busy detail change as tools run: still the same refusal.
      held.state.evidence.pendingToolCalls = minute % 3;
      await ah.hibernateAgentPane(request(), held.deps);
    }
    check(
      "the same refusal is logged again each hour, with how long it has held",
      lines.length === 3 &&
        lines[0] === "pane=pane-1 stays awake: agent-busy (state working (read from the screen))" &&
        lines[1] === "pane=pane-1 stays awake: agent-busy (state working (read from the screen), still, for 60 min)" &&
        lines[2] === "pane=pane-1 stays awake: agent-busy (state working (read from the screen), still, for 120 min)",
      lines,
    );

    // POSIX listings carry no memory: the sleep reads the tree's own.
    ah.resetAgentHibernationForTests();
    lines.length = 0;
    const asked = [];
    const measured = makeDeps({
      log: (line) => lines.push(line),
      treeMemory: async (pids) => {
        asked.push(pids);
        return 412 * 1024 * 1024;
      },
    });
    const freed = await ah.hibernateAgentPane(request(), measured.deps);
    check(
      "the memory of the pane's shell, agent and MCP servers is read before the stop",
      freed.ok === true && freed.freedBytes === 412 * 1024 * 1024 && JSON.stringify(asked) === "[[100,101,102]]",
      { freed, asked },
    );
    check("and logged", /freed 412 MB, card none\)$/.test(lines[0] ?? ""), lines);
    ah.resetAgentHibernationForTests();
    const noFigure = makeDeps({ treeMemory: async () => null });
    const unknown = await ah.hibernateAgentPane(request(), noFigure.deps);
    check("an unreadable tree still sleeps, its figure unknown", unknown.ok === true && unknown.freedBytes === null, unknown);

    // A prompt sent while the memory is read keeps the agent: the re-check
    // comes after the read.
    ah.resetAgentHibernationForTests();
    const sent = makeDeps({
      treeMemory: async () => {
        Object.assign(sent.state.evidence, { state: "working", chipState: "working", turnActive: true, lastSubmitAt: NOW });
        return 300 * 1024 * 1024;
      },
    });
    const kept = await ah.hibernateAgentPane(request(), sent.deps);
    check("a prompt sent during the memory read keeps the pane awake", kept.ok === false && sent.calls.stop.length === 0, kept);

    // Nothing is awaited between the last look at the pane and the stop: a
    // microtask queued at that look has not run when the stop is called.
    ah.resetAgentHibernationForTests();
    let yielded = false;
    let yieldedAtStop = null;
    const fenced = makeDeps({ treeMemory: async () => 300 * 1024 * 1024 });
    const look = fenced.deps.evidence;
    fenced.deps.evidence = (...args) => {
      yielded = false;
      queueMicrotask(() => { yielded = true; });
      return look(...args);
    };
    const stopAfter = fenced.deps.stop;
    fenced.deps.stop = async (...args) => {
      yieldedAtStop = yielded;
      return stopAfter(...args);
    };
    const fencedResult = await ah.hibernateAgentPane(request(), fenced.deps);
    check("the re-check and the stop run in one tick", fencedResult.ok === true && yieldedAtStop === false, { fencedResult, yieldedAtStop });

    // The card's line: asked for before the stop, handed back with the sleep
    // and kept for a pane that mounts later. Only its source is logged.
    ah.resetAgentHibernationForTests();
    lines.length = 0;
    const order = [];
    const summary = { title: "Fix the zebra parser", detail: "now add the tests", source: "ai-title" };
    const told = makeDeps({
      log: (line) => lines.push(line),
      describe: async (_paneId, _runtime, probed) => {
        order.push(`describe:${probed}`);
        return summary;
      },
      stop: async () => {
        order.push("stop");
        return true;
      },
    });
    H.live = new Set();
    H.placed = new Set(["pane-1"]);
    let slept = await ah.hibernateAgentPane(request({ transcriptPath: "/t/s.jsonl" }), told.deps);
    check(
      "a sleep comes back with the card's line, read before the stop",
      slept.ok === true && JSON.stringify(slept.summary) === JSON.stringify(summary) && order.join(",") === "describe:/t/s.jsonl,stop",
      { slept, order },
    );
    check(
      "the log names where the line came from, never the line",
      lines.length === 1 && lines[0].endsWith(", card ai-title)") && !lines[0].includes("zebra"),
      lines,
    );
    check("a listing without a memory column frees an unknown amount", slept.ok === true && slept.freedBytes === null, slept);
    const mounted = ah.takeSleepingPane("pane-1", true);
    check("a pane mounting asleep gets the same line", JSON.stringify(mounted?.summary) === JSON.stringify(summary), mounted);

    ah.resetAgentHibernationForTests();
    lines.length = 0;
    const weighed = makeDeps({ log: (line) => lines.push(line) });
    weighed.state.processes = weighed.state.processes.map((p) => ({ ...p, memoryBytes: 100 * 1024 * 1024 }));
    slept = await ah.hibernateAgentPane(request(), weighed.deps);
    check(
      "a sleep says how much memory the pane's processes held",
      slept.ok === true && slept.freedBytes === 300 * 1024 * 1024 && lines[0]?.includes(", freed 300 MB, "),
      { slept, lines },
    );
    check("and a pane mounting later is told the same", ah.takeSleepingPane("pane-1", true)?.freedBytes === 300 * 1024 * 1024);

    // The session pointer: kept as handed over, for a reloaded pane that has none.
    ah.resetAgentHibernationForTests();
    const pointer = { runtime: "claude", sessionId: "abc", cwd: "/w", capturedAt: "2026-01-01T00:00:00.000Z", active: true };
    const keeps = makeDeps();
    await ah.hibernateAgentPane(request({ session: pointer }), keeps.deps);
    check(
      "main hands a mounting pane the session pointer it fell asleep with",
      JSON.stringify(ah.takeSleepingPane("pane-1", true)?.session) === JSON.stringify(pointer),
    );
    for (const [name, bad] of [
      ["an array", [1]],
      ["a string", "x"],
      ["an oversized object", { blob: "x".repeat(40_000) }],
    ]) {
      ah.resetAgentHibernationForTests();
      const drops = makeDeps();
      const answer = await ah.hibernateAgentPane(request({ session: bad }), drops.deps);
      check(
        `${name} is not kept as a pointer, and the pane still sleeps`,
        answer.ok === true && ah.takeSleepingPane("pane-1", true)?.session === null,
        answer,
      );
    }

    ah.resetAgentHibernationForTests();
    const unreadable = makeDeps({
      describe: async () => {
        throw new Error("unreadable");
      },
    });
    slept = await ah.hibernateAgentPane(request(), unreadable.deps);
    check("a line that cannot be read never stops the sleep", slept.ok === true && slept.summary === null, slept);

    ah.resetAgentHibernationForTests();
    const refused = makeDeps({ describe: async () => summary, stopResult: undefined });
    refused.state.stopResult = false;
    slept = await ah.hibernateAgentPane(request(), refused.deps);
    check("a failed stop hands back no line", slept.ok === false && slept.reason === "stop-failed", slept);

    ah.resetAgentHibernationForTests();
    check(
      "a pane restored asleep keeps its line, cut to the card's limits",
      ah.registerRestoredAsleep({
        paneId: "pane-r",
        runtime: "claude",
        sleptAt: NOW - MIN,
        summary: { title: `  ${"t".repeat(300)}`, detail: "x", source: "prompt" },
      }) === true &&
        ah.takeSleepingPane("pane-r", true)?.summary?.title.length === 120,
    );
    ah.resetAgentHibernationForTests();
    check(
      "a malformed line on a restored pane is dropped, the pane still sleeps",
      ah.registerRestoredAsleep({ paneId: "pane-r", runtime: "claude", sleptAt: NOW - MIN, summary: { title: 5, source: "x" } }) === true &&
        ah.takeSleepingPane("pane-r", true)?.summary === null,
    );
    H.live = undefined;
    H.placed = undefined;

    // A workspace with its own time, or set to Never.
    ah.resetAgentHibernationForTests();
    lines.length = 0;
    const inWorkspace = (workspaceId, workspaceIdleMs, idleMs = 30 * MIN) =>
      makeDeps({
        log: (line) => lines.push(line),
        placement: () => ({ workspaceId }),
        policy: async () => ({ idleMs, workspaceIdleMs, tickMs: MIN, memoryLevel: "ok" }),
      });
    const never = inWorkspace("ws-never", { "ws-never": 0 });
    let verdict = await ah.hibernateAgentPane(request(), never.deps);
    check(
      "a workspace set to Never keeps its agents awake without a process listing",
      verdict.ok === false && verdict.reason === "exempt" && never.calls.list === 0 && never.calls.stop.length === 0,
      verdict,
    );
    await ah.hibernateAgentPane(request(), never.deps);
    check(
      "and says so once",
      lines.length === 1 && lines[0] === "pane=pane-1 stays awake: exempt (workspace ws-never never sleeps)",
      lines,
    );

    ah.resetAgentHibernationForTests();
    lines.length = 0;
    // The pane was idle for 60 minutes: under its workspace's 2 hours it
    // stays awake, though the default 30 minutes have long passed.
    const slower = inWorkspace("ws-slow", { "ws-slow": 120 * MIN });
    verdict = await ah.hibernateAgentPane(request(), slower.deps);
    check(
      "a workspace's longer time holds a pane the default would let sleep",
      verdict.ok === false && verdict.reason === "not-idle-long-enough" && /needs 7200s/.test(verdict.detail ?? ""),
      verdict,
    );

    ah.resetAgentHibernationForTests();
    lines.length = 0;
    const own = inWorkspace("ws-own", { "ws-own": 45 * MIN }, 0);
    verdict = await ah.hibernateAgentPane(request(), own.deps);
    check(
      "a workspace with its own time sleeps while the default is Off",
      verdict.ok === true && own.calls.stop.length === 1 && /idle 2700s/.test(lines[0] ?? ""),
      { verdict, lines },
    );
    ah.resetAgentHibernationForTests();
    lines.length = 0;
    const elsewhere = inWorkspace("ws-other", { "ws-own": 45 * MIN }, 0);
    verdict = await ah.hibernateAgentPane(request(), elsewhere.deps);
    check(
      "while the others stay off, silently",
      verdict.ok === false && verdict.reason === "off" && lines.length === 0,
      { verdict, lines },
    );

    ah.resetAgentHibernationForTests();
    lines.length = 0;
    const off = makeDeps({ log: (line) => lines.push(line), policy: async () => ({ idleMs: 0, workspaceIdleMs: {}, tickMs: MIN, memoryLevel: "ok" }) });
    await ah.hibernateAgentPane(request(), off.deps);
    check("nothing is logged while the setting is off", lines.length === 0, lines);
  }

  const alertsBefore = H.alerts.length;
  const chipsBefore = H.chips.length;
  H.exits.get("n1")?.({ exitCode: 1, signal: 1, sanctioned: true, hibernated: true });
  check("a hibernated exit raises no alert", H.alerts.length === alertsBefore, H.alerts.slice(alertsBefore));
  check("a hibernated exit paints no chip", H.chips.length === chipsBefore, H.chips.slice(chipsBefore));
  check("the watcher re-attaches for the resumed agent", H.taps.has("n1") && H.exits.has("n1"));
  H.exits.get("n2")?.({ exitCode: 1 });
  check(
    "an ordinary non-zero exit still alerts and paints the error chip",
    H.alerts.some((a) => a.kind === "terminal.agent.failed") && H.chips.some((c) => c.paneId === "n2" && c.state === "error"),
  );
  notify.disposeAllTerminalAgentWatchers();

  // ── Cron holds across a Studio restart ──
  // The notifier is bundled a second time for the restarted Studio: nothing
  // in memory survives, only the saved holds (the registry stub, standing for
  // agent-session-starts.json) and the transcripts.
  {
    const panes = (ids) => ({ workspaceId: "ws-r", workspaceName: "R", panes: ids.map((paneId) => ({ paneId, tabId: "r", tabTitle: "R", excluded: false, runtimeHint: "claude" })) });
    const ids = ["r1", "r2", "r3", "r4", "r5"];
    const realNow = Date.now;
    const T = realNow();
    const iso = (at) => new Date(at).toISOString();
    const transcript = (name, lines) => {
      const file = path.join(dir, `${name}.jsonl`);
      fs.writeFileSync(file, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
      return file;
    };
    const cronDeleteLines = (at, id) => [
      { type: "assistant", timestamp: iso(at), message: { content: [{ type: "tool_use", id: `toolu_${id}`, name: "CronDelete", input: { id } }] } },
      { type: "user", timestamp: iso(at), message: { content: [{ type: "tool_result", tool_use_id: `toolu_${id}`, content: "Deleted" }] } },
    ];
    const before = notify;
    before.syncTerminalNotifyPanes(panes(ids));
    const create = (pane, session, input, id) => {
      before.noteTerminalHookEvent(pane, "PreToolUse", { session_id: session, tool_name: "CronCreate", tool_input: input });
      before.noteTerminalHookEvent(pane, "PostToolUse", { session_id: session, tool_name: "CronCreate", tool_input: input, tool_response: { id } });
    };
    for (const pane of ids) before.noteTerminalHookEvent(pane, "SessionStart", { session_id: `s-${pane}`, source: "startup" }, iso(T - 60 * MIN));
    create("r1", "s-r1", { cron: "*/10 * * * *", prompt: "poll" }, "cron-r1");
    const inFive = new Date(T + 5 * MIN);
    create("r2", "s-r2", { cron: `${inFive.getMinutes()} ${inFive.getHours()} ${inFive.getDate()} ${inFive.getMonth() + 1} *`, prompt: "once", recurring: false }, "cron-r2");
    create("r3", "s-r3", { cron: "0 * * * *" }, "cron-r3");
    create("r4", "s-r4", { cron: "0 * * * *" }, "cron-r4");
    create("r5", "s-r5", { cron: "0 * * * *" }, "cron-r5");
    const saved = H.cronHolds ?? new Map();
    check(
      "a held cron is saved with the pane's session",
      saved.get("r1")?.sessionId === "s-r1" && saved.get("r1")?.crons.length === 1 && saved.get("r1").crons[0].id === "cron-r1" && saved.get("r1").crons[0].recurring === true,
      saved.get("r1"),
    );
    before.noteTerminalHookEvent("r5", "SessionEnd", { session_id: "s-r5", reason: "prompt_input_exit" });
    check("a session the user ended forgets its saved holds", !saved.has("r5"));
    // Quitting stops every agent: SessionEnd "other".
    for (const pane of ["r1", "r2", "r3", "r4"]) before.noteTerminalHookEvent(pane, "SessionEnd", { session_id: `s-${pane}`, reason: "other" }, iso(T));
    check("a quit keeps the saved holds for the next start", ["r1", "r2", "r3", "r4"].every((pane) => saved.has(pane)));
    before.disposeAllTerminalAgentWatchers();

    const after = await bundle(dir, path.join(MAIN_DIR, "terminal-agent-notify.ts"), "terminal-agent-notify-restarted");
    after.syncTerminalNotifyPanes(panes(ids));
    const held = (pane) => after.terminalAgentHibernationEvidence(pane).scheduledWork;
    const judged = (pane) => shared.judgeAgentEvidence({ ...after.terminalAgentHibernationEvidence(pane), chipState: "idle" }, "claude");
    check("a restored pane holds nothing before its session is back", ids.every((pane) => held(pane) === null));

    // A tool the quit interrupted, replayed from the hook backlog before r1's resume.
    after.noteTerminalHookEvent("r1", "PostToolUseFailure", { session_id: "s-r1", tool_name: "Bash", tool_input: { command: "sleep 100" } }, iso(T));
    check("a tool hook replayed before the resume keeps the saved holds", saved.has("r1"));

    // r1: resumed; its transcript has a CronDelete from before the save only.
    const r1Transcript = transcript("s-r1", cronDeleteLines(T - 2 * 60 * MIN, "cron-r1"));
    after.noteTerminalHookEvent("r1", "SessionStart", { session_id: "s-r1", source: "resume", transcript_path: r1Transcript }, iso(T + MIN));
    await new Promise((resolve) => setTimeout(resolve, 20));
    check("a resume of the same session after a restart holds its cron again", held("r1") === "a cron job" && judged("r1") === "scheduled-work", held("r1"));
    after.noteTerminalHookEvent("r1", "SessionEnd", { session_id: "s-r1", reason: "other" }, iso(T));
    check("the quit's SessionEnd, replayed from the hook backlog after the resume, ends nothing", held("r1") === "a cron job", held("r1"));

    // r2: a one-shot whose time passed while Studio was closed.
    try {
      Date.now = () => realNow() + 10 * MIN;
      after.noteTerminalHookEvent("r2", "SessionStart", { session_id: "s-r2", source: "resume" }, iso(T + 10 * MIN));
      check("a one-shot cron whose time passed while Studio was closed holds nothing", held("r2") === null && judged("r2") !== "scheduled-work", held("r2"));
    } finally {
      Date.now = realNow;
    }
    check("and its saved copy is gone", !saved.has("r2"));

    // r3: deleted while Studio was closed (`claude --resume` in another terminal).
    const r3Transcript = transcript("s-r3", cronDeleteLines(realNow() + 1_000, "cron-r3"));
    fs.utimesSync(r3Transcript, new Date(realNow() + 2_000), new Date(realNow() + 2_000));
    after.noteTerminalHookEvent("r3", "SessionStart", { session_id: "s-r3", source: "resume", transcript_path: r3Transcript }, iso(T + MIN));
    await expect.poll(() => saved.has("r3"), { message: "replay the offline cron deletion" }).toBe(false);
    check("a cron deleted while Studio was closed is not held", held("r3") === null && judged("r3") !== "scheduled-work", held("r3"));
    check("and its saved copy is gone", !saved.has("r3"));

    // r4: its session does not come back; the pane starts another.
    after.noteTerminalHookEvent("r4", "SessionStart", { session_id: "s-new", source: "startup" }, iso(T + MIN));
    check("a pane whose session does not come back holds nothing", held("r4") === null && judged("r4") !== "scheduled-work", held("r4"));
    check("and the old session's saved holds are gone", !saved.has("r4"));
    after.noteTerminalHookEvent("r4", "SessionStart", { session_id: "s-r4", source: "resume" }, iso(T + 2 * MIN));
    check("a later resume of the old session finds nothing saved", held("r4") === null, held("r4"));

    after.noteTerminalHookEvent("r1", "PreToolUse", { session_id: "s-r1", tool_name: "CronDelete", tool_input: { id: "cron-r1" } });
    after.noteTerminalHookEvent("r1", "PostToolUse", { session_id: "s-r1", tool_name: "CronDelete", tool_input: { id: "cron-r1" } });
    check("a CronDelete after the restart ends the hold and its saved copy", held("r1") === null && !saved.has("r1"), held("r1"));
    after.disposeAllTerminalAgentWatchers();
  }

  if (failures > 0) {
    console.error(`\n${failures} check(s) failed`);
    process.exit(1);
  }
  console.log("\nall agent hibernation main checks passed");
  process.exit(0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

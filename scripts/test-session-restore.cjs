// Harness for the cold terminal-layout hydration/persist helpers in
// src/renderer/src/tabs/useTabs.ts. A relaunch always keeps layout, cwd and
// agent-session pointers; terminal output survives persist only while the
// restoreTerminalOutput preference is on (stripTransientPaneState's second
// argument). The retired restoreAgentSessions preference, saved as false by
// most installs, changes nothing. Hydration re-validates pointers and mints a one-shot resume
// marker for sessions that were active at quit. Worker chips / autorun / phone
// origin / the boot-once marker never survive.
//
//   node scripts/test-session-restore.cjs

const path = require("node:path");
const os = require("node:os");
const fs = require("node:fs");
const esbuild = require("esbuild");

const ROOT = path.resolve(__dirname, "..");
const SHARED_DIR = path.join(ROOT, "src", "shared");
const ENTRY = path.join(ROOT, "src", "renderer", "src", "tabs", "useTabs.ts");

const harnessPlugin = {
  name: "session-restore-harness",
  setup(build) {
    build.onResolve({ filter: /^@shared\// }, (args) => ({
      path: path.join(SHARED_DIR, `${args.path.slice("@shared/".length)}.ts`),
    }));
    build.onResolve({ filter: /^react$/ }, (args) => ({ path: args.path, namespace: "stub" }));
    build.onLoad({ filter: /.*/, namespace: "stub" }, () => ({
      contents:
        "export const useCallback = (fn) => fn;\n" +
        "export const useEffect = () => {};\n" +
        "export const useLayoutEffect = () => {};\n" +
        "export const useMemo = (fn) => fn();\n" +
        "export const useRef = (v) => ({ current: v });\n" +
        "export const useState = (v) => [typeof v === 'function' ? v() : v, () => {}];\n",
      loader: "js",
    }));
  },
};

const leaf = (paneId, extra = {}) => ({ kind: "leaf", paneId, ...extra });
const split = (a, b, ratio = 0.5) => ({ kind: "split", direction: "horizontal", ratio, a, b });
const session = (extra = {}) => ({
  runtime: "claude",
  sessionId: "11111111-2222-3333-4444-555555555555",
  cwd: "/tmp/proj",
  capturedAt: "2026-07-06T00:00:00.000Z",
  ...extra,
});

async function main() {
  const outfile = path.join(os.tmpdir(), "spark-session-restore-test", "useTabs.cjs");
  fs.mkdirSync(path.dirname(outfile), { recursive: true });
  await esbuild.build({
    entryPoints: [ENTRY], bundle: true, platform: "node", format: "cjs", outfile,
    plugins: [harnessPlugin], logLevel: "silent",
  });
  delete require.cache[outfile];
  const {
    appendAgentTerminalToWorkspaceLayout,
    cleanupTransientTerminalState,
    markTerminalAgentSessionsActive,
    healColdTerminalAgentSessions,
    mergeDeferredWorkspaceTerminalLayout,
    stripTransientPaneState,
    terminalTabIdForPane,
    upsertInactiveWorkspaceLayout,
  } = require(outfile);

  let failures = 0;
  const check = (name, cond) => {
    if (!cond) failures += 1;
    console.log(`${cond ? "PASS" : "FAIL"} ${name}`);
  };

  const terminalSource = fs.readFileSync(
    path.join(ROOT, "src", "renderer", "src", "components", "Terminal", "useTerminalSession.ts"),
    "utf8",
  );
  check(
    "tab/workspace hides freeze the last visible viewport before recovery",
    terminalSource.includes("viewportRecoveryRef.current?.suspend()") &&
      terminalSource.includes("viewportRecoveryRef.current?.recover()"),
  );
  check(
    "the viewport is restored after all three delayed fit frames",
    terminalSource.includes("let remainingRestoreFrames = 3") &&
      terminalSource.includes("requestAnimationFrame(restoreAfterFit)"),
  );

  // ---- never-visited background workspace placement ----

  const deferredPhone = appendAgentTerminalToWorkspaceLayout(
    { workspaceId: "ws-phone", tabs: [], activeId: null },
    {
      cwd: "/tmp/phone-workspace",
      title: "Phone shell",
      origin: { kind: "phone", deviceName: "Test phone" },
    },
  );
  const phoneTab = deferredPhone.layout.tabs[0];
  const resumedSession = { runtime: "claude", sessionId: "s-1", cwd: "/w", capturedAt: "now", active: false, nativeClaudeProfileId: "acct" };
  const resumedRoot = appendAgentTerminalToWorkspaceLayout(
    { workspaceId: "ws-phone", tabs: [], activeId: null },
    { cwd: "/w", autorun: "claude --resume s-1", agentSession: resumedSession },
  ).layout.tabs[0].root;
  check(
    "a phone's resumed pane names its session and counts as running from the start",
    resumedRoot.agentSession === resumedSession &&
      resumedRoot.worker?.agentRunning === true &&
      resumedRoot.worker.nativeClaudeProfileId === "acct" &&
      phoneTab.root.worker == null,
  );
  check(
    "cold background placement contains only the requested phone terminal",
    deferredPhone.layout.tabs.length === 1 && phoneTab?.kind === "terminal",
  );
  check(
    "cold background placement preserves no active selection",
    deferredPhone.layout.activeId === null,
  );
  check(
    "cold background placement preserves authenticated phone origin",
    phoneTab?.kind === "terminal" &&
      phoneTab.root.kind === "leaf" &&
      phoneTab.root.origin?.kind === "phone" &&
      phoneTab.root.origin.deviceName === "Test phone",
  );
  check(
    "phone terminal does not receive the amber agent tint",
    phoneTab?.kind === "terminal" && !("color" in phoneTab),
  );

  const mountedColdLayout = upsertInactiveWorkspaceLayout(
    [],
    deferredPhone.layout,
  );
  check(
    "never-visited workspace is inserted into the hidden mounted layouts",
    mountedColdLayout.length === 1 &&
      mountedColdLayout[0].workspaceId === "ws-phone",
  );

  const normalColdLayout = {
    workspaceId: "ws-phone",
    tabs: [
      { id: "draft:cold", kind: "chat", title: "Cora" },
      {
        id: "term-cold",
        kind: "terminal",
        title: "terminals",
        root: leaf("pane-cold", { cwd: "/tmp/phone-workspace" }),
        activePaneId: "pane-cold",
      },
    ],
    activeId: "draft:cold",
  };
  const mergedColdLayout = mergeDeferredWorkspaceTerminalLayout(
    normalColdLayout,
    deferredPhone.layout,
  );
  check(
    "first desktop visit merges its normal cold layout with the live phone pane",
    mergedColdLayout.tabs.length === 3 &&
      mergedColdLayout.tabs.some((tab) => tab.id === deferredPhone.tabId),
  );
  check(
    "first desktop visit keeps the normal cold selection instead of focusing phone",
    mergedColdLayout.activeId === "draft:cold",
  );
  const savedBrowser = { id: "browser-cold", kind: "preview", title: "Saved", url: "https://example.com" };
  const liveBrowser = { ...savedBrowser, url: "https://example.com/current" };
  const mergedBrowserLayout = mergeDeferredWorkspaceTerminalLayout(
    { ...normalColdLayout, tabs: [...normalColdLayout.tabs, savedBrowser] },
    { workspaceId: "ws-phone", tabs: [liveBrowser], activeId: null },
  );
  check(
    "a persisted background browser merges once and keeps its live navigation",
    mergedBrowserLayout.tabs.filter((tab) => tab.id === savedBrowser.id).length === 1 &&
      mergedBrowserLayout.tabs.find((tab) => tab.id === savedBrowser.id).url === liveBrowser.url,
  );

  const movedPaneTabs = [
    {
      id: "term-original",
      kind: "terminal",
      title: "terminals",
      root: leaf("pane-other"),
      activePaneId: "pane-other",
    },
    {
      id: "term-moved",
      kind: "terminal",
      title: "terminals 2",
      root: leaf("pane-phone"),
      activePaneId: "pane-phone",
    },
  ];
  check(
    "bridge teardown follows a phone pane moved out of its original tab",
    terminalTabIdForPane(movedPaneTabs, "term-original", "pane-phone") ===
      "term-moved",
  );
  check(
    "bridge teardown still prefers the original tab while it owns the pane",
    terminalTabIdForPane(movedPaneTabs, "term-moved", "pane-phone") ===
      "term-moved",
  );

  // ---- cold hydration: keeps durable state, mints boot-once marker ----

  const active = leaf("p1", {
    cwd: "/tmp/kept",
    scrollback: "OLD_OUTPUT",
    worker: { runId: "manual" },
    autorun: "claude",
    origin: { kind: "phone", deviceName: "Test phone" },
    agentSession: session({ active: true }),
  });
  cleanupTransientTerminalState(active);
  check("cold hydration keeps scrollback", active.scrollback === "OLD_OUTPUT");
  check("cold hydration strips worker", !("worker" in active));
  check("cold hydration strips autorun", !("autorun" in active));
  check("cold hydration strips phone origin", !("origin" in active));
  check("cold hydration keeps agent session", active.agentSession?.sessionId === session().sessionId);
  check("cold hydration mints bootResume for running-at-quit pointer", active.bootResume === true);
  check("cold hydration preserves cwd and pane id", active.cwd === "/tmp/kept" && active.paneId === "p1");

  // Only a validated pointer whose agent was RUNNING at quit earns the
  // boot-once marker; scrollback replays regardless (persist already gated it).
  for (const [name, pointer, resumes] of [
    ["inactive Claude", session({ active: false }), false],
    ["legacy Claude", session(), false],
    ["active Codex", session({ runtime: "codex", active: true }), true],
  ]) {
    const item = leaf(name, { agentSession: pointer, bootResume: !resumes, scrollback: name });
    cleanupTransientTerminalState(item);
    check(`${name} keeps its validated pointer`, item.agentSession === pointer);
    check(`${name} resume eligibility follows active state`, (item.bootResume === true) === resumes);
    check(`${name} scrollback still replays`, item.scrollback === name);
  }
  const inTmux = stripTransientPaneState(leaf("tm", { tmux: { session: "work" } }));
  cleanupTransientTerminalState(inTmux);
  check("a pane's tmux session survives a restart", inTmux.tmux?.session === "work");
  const badTmux = leaf("tb", { tmux: { session: "a\nb" } });
  cleanupTransientTerminalState(badTmux);
  check("a malformed tmux session is dropped", !("tmux" in badTmux));
  const codexActive = leaf("cx", { agentSession: session({ runtime: "codex", active: true }) });
  cleanupTransientTerminalState(codexActive);
  check("active Codex pointer mints bootResume", codexActive.bootResume === true);

  for (const [name, pointer] of [
    ["pending session", session({ active: true, sessionId: "" })],
    ["control-character id", session({ active: true, sessionId: "bad\ncommand" })],
    ["unknown runtime", session({ runtime: "other", active: true })],
    ["missing cwd", session({ active: true, cwd: "" })],
    [
      "Claude pointer with native Codex profile",
      session({
        runtime: "claude",
        nativeCodexProfileId: "personal",
      }),
    ],
    [
      "control-character native Codex profile",
      session({
        runtime: "codex",
        nativeCodexProfileId: "bad\nprofile",
      }),
    ],
    [
      "Codex pointer with native Claude profile",
      session({
        runtime: "codex",
        nativeClaudeProfileId: "personal",
      }),
    ],
    [
      "control-character native Claude profile",
      session({
        runtime: "claude",
        nativeClaudeProfileId: "bad\nprofile",
      }),
    ],
    [
      "non-v4 native Claude profile",
      session({
        runtime: "claude",
        nativeClaudeProfileId: "10000000-0000-3000-8000-000000000042",
      }),
    ],
  ]) {
    const item = leaf(name, { agentSession: pointer, bootResume: true });
    cleanupTransientTerminalState(item);
    check(`${name} pointer is rejected`, !("agentSession" in item) && !("bootResume" in item));
  }

  const tree = split(
    leaf("s1", { cwd: "/one", scrollback: "one", agentSession: session({ active: true }) }),
    split(
      leaf("s2", { cwd: "/two", scrollback: "two", autorun: "codex" }),
      leaf("s3", { cwd: "/three", bootResume: true }),
      0.35,
    ),
    0.62,
  );
  cleanupTransientTerminalState(tree);
  check("nested hydration mints/clears bootResume per leaf", tree.a.bootResume === true && !("bootResume" in tree.b.b));
  check("nested hydration strips autorun everywhere", !("autorun" in tree.b.a));
  check("nested hydration keeps scrollback and the active pointer", tree.a.scrollback === "one" && tree.a.agentSession?.active === true);
  check("nested hydration preserves split geometry", tree.ratio === 0.62 && tree.b.ratio === 0.35);
  check("nested hydration preserves pane ids and cwd", tree.a.paneId === "s1" && tree.b.a.cwd === "/two" && tree.b.b.cwd === "/three");

  // ---- persist, terminal output OFF: the agent still comes back ----

  const dirty = leaf("q1", {
    cwd: "/persisted",
    scrollback: "OLD_OUTPUT",
    worker: { runId: "manual" },
    autorun: "claude",
    origin: { kind: "phone", deviceName: "Test phone" },
    bootResume: true,
    agentSession: session({ active: true }),
  });
  const stripped = stripTransientPaneState(dirty, false);
  check("persist(off) strips output and every process-local field", ["scrollback", "worker", "autorun", "origin", "bootResume"].every((key) => !(key in stripped)));
  check("persist(off) keeps the running agent's pointer", stripped.agentSession?.active === true);
  check("persist(off) preserves layout fields", stripped.paneId === "q1" && stripped.cwd === "/persisted");

  const malformed = leaf("bad", { agentSession: session({ sessionId: "" }), bootResume: true });
  const malformedStripped = stripTransientPaneState(malformed);
  check("persist rejects malformed pointers", !("agentSession" in malformedStripped));
  check("persist never writes boot resume", !("bootResume" in malformedStripped));

  const quitTree = split(
    leaf("running-pane", { agentSession: session({ active: false }) }),
    leaf("idle-pane", { agentSession: session({ runtime: "codex", active: false }) }),
  );
  const quitMarked = markTerminalAgentSessionsActive(quitTree, new Set(["running-pane"]));
  check("quit-time liveness promotes the reported pane", quitMarked.a.agentSession?.active === true);
  check("quit-time liveness leaves other pointers inactive", quitMarked.b.agentSession?.active === false);
  check("quit-time liveness preserves untouched leaf identity", quitMarked.b === quitTree.b);
  const stale = leaf("closed-pane", { agentSession: session({ active: true }) });
  check("quit-time liveness clears a stale active flag", markTerminalAgentSessionsActive(stale, new Set()).agentSession.active === false);
  const pending = { ...stale, bootResume: true };
  check("quit before first mount preserves pending restore", markTerminalAgentSessionsActive(pending, new Set()) === pending);
  const ended = leaf("ended", { agentSession: session({ active: false }), bootResume: true });
  check("a pending marker cannot reactivate a closed pane", markTerminalAgentSessionsActive(ended, new Set()) === ended);
  check("ordinary scrollback saves do not change eligibility", markTerminalAgentSessionsActive(stale, null) === stale);
  const cold = await healColdTerminalAgentSessions(split(leaf("missing"), stale), async paneId => ({
    paneId, runtime: paneId === "missing" ? "codex" : "claude", sessionId: "11111111-1111-4111-8111-111111111111",
    cwd: "/project", timestamp: "2026-09-06T10:00:00Z", active: paneId === "missing", restoreOnBoot: paneId === "missing",
  }));
  check("cold workspace recovers a missing Codex pointer", cold.a.agentSession?.runtime === "codex" && cold.a.bootResume === true);
  check("cold workspace does not mount a closed Claude session", cold.b.agentSession?.active === false && cold.b.bootResume === false);
  const coldAsleep = await healColdTerminalAgentSessions(
    leaf("asleep-pane", { agentSession: session({ active: true }), hibernation: { runtime: "claude", sleptAt: 5 } }),
    async paneId => ({
      paneId, runtime: "claude", sessionId: "11111111-1111-4111-8111-111111111111",
      cwd: "/project", timestamp: "2026-09-06T10:00:00Z", active: true, restoreOnBoot: true,
    }),
  );
  check(
    "a pane restored asleep keeps its healed pointer but earns no eager resume",
    coldAsleep.agentSession?.active === true && coldAsleep.bootResume === false && coldAsleep.hibernation?.runtime === "claude",
    coldAsleep,
  );

  const clean = leaf("q2", { cwd: "/clean" });
  check("persist(off) preserves clean leaf identity", stripTransientPaneState(clean, false) === clean);

  const dirtyTree = split(leaf("q3", { scrollback: "old" }), leaf("q4"), 0.4);
  const strippedTree = stripTransientPaneState(dirtyTree, false);
  check("persist(off) strips recursively", !("scrollback" in strippedTree.a));
  check("persist(off) keeps untouched sibling identity", strippedTree.b === dirtyTree.b);
  check("persist(off) keeps split ratio", strippedTree.ratio === 0.4);

  // ---- persist, terminal output ON (default): pointer + scrollback survive ----

  const kept = stripTransientPaneState(
    leaf("k1", {
      cwd: "/kept",
      scrollback: "KEEP_ME",
      worker: { runId: "manual" },
      autorun: "claude",
      origin: { kind: "phone", deviceName: "Test phone" },
      bootResume: true,
      agentSession: session({ active: true }),
    }),
  );
  check("persist(on) keeps scrollback", kept.scrollback === "KEEP_ME");
  check("persist(on) keeps agent session", kept.agentSession?.active === true);
  check("persist(on) still strips worker/autorun/origin/bootResume", !("worker" in kept) && !("autorun" in kept) && !("origin" in kept) && !("bootResume" in kept));

  const codexProfilePointer = session({
    runtime: "codex",
    nativeCodexProfileId: "00000000-0000-4000-8000-000000000042",
    active: true,
  });
  const keptCodexProfile = stripTransientPaneState(
    leaf("codex-profile", { agentSession: codexProfilePointer }),
  );
  check(
    "terminal restore preserves the frozen native Codex profile",
    keptCodexProfile.agentSession?.nativeCodexProfileId ===
      "00000000-0000-4000-8000-000000000042",
  );

  const claudeProfilePointer = session({
    nativeClaudeProfileId: "10000000-0000-4000-8000-000000000042",
    active: true,
  });
  const keptClaudeProfile = stripTransientPaneState(
    leaf("claude-profile", { agentSession: claudeProfilePointer }),
  );
  check(
    "terminal restore preserves the frozen native Claude profile",
    keptClaudeProfile.agentSession?.nativeClaudeProfileId ===
      "10000000-0000-4000-8000-000000000042",
  );
  cleanupTransientTerminalState(keptClaudeProfile);
  check(
    "cold hydration retains a valid native Claude profile and resumes it once",
    keptClaudeProfile.agentSession?.nativeClaudeProfileId ===
      "10000000-0000-4000-8000-000000000042" &&
      keptClaudeProfile.bootResume === true,
  );

  const cleanOn = leaf("k2", { cwd: "/clean", scrollback: "s", agentSession: session() });
  check("persist(on) preserves durable-only leaf identity", stripTransientPaneState(cleanOn) === cleanOn);

  const attachment = { hostId: "guest", name: "codara-remote", createdAt: 123 };
  const remote = leaf("remote", {
    cwd: "ssh://guest/project", machineAttachment: attachment,
    scrollback: "guest output", agentSession: session({ active: true }), bootResume: true,
  });
  const mixed = stripTransientPaneState(split(remote, cleanOn));
  check("a split saves local history only", !mixed.a.scrollback && !mixed.a.agentSession && mixed.b === cleanOn);
  check("saving leaves the live SSH pane unchanged", remote.scrollback === "guest output");
  cleanupTransientTerminalState(remote);
  check("old SSH output and resume pointers never restore from a local layout",
    !remote.scrollback && !remote.agentSession && !remote.bootResume);
  const ticket = leaf("ticket", { cwd: "ssh://guest/project", guestSession: "FAKE_ticket" });
  check("a guest ticket is consumed even when a workspace switch disposed the mount",
    /if \(guestTicket && \(spawnResult\.startupCommandHandled \|\| spawnResult\.attached\)\) autorunFiredSessions\.add\(sessionId\);\s*if \(disposed\)/.test(terminalSource));
  check("a past guest session's ticket is never saved", !("guestSession" in stripTransientPaneState(ticket)));
  cleanupTransientTerminalState(ticket);
  check("a past guest session's ticket never restores", !("guestSession" in ticket));
  check("a machine attachment survives saving and hydration",
    mixed.a.machineAttachment === attachment && remote.machineAttachment === attachment);
  let probes = 0;
  await healColdTerminalAgentSessions(remote, async () => { probes++; return null; });
  check("warming an SSH workspace never reads the local transcript registry", probes === 0);
  const old = leaf("legacy", { cwd: "/project", scrollback: "old", agentSession: session({ active: true }) });
  cleanupTransientTerminalState(old, "ssh://guest/project");
  check("an old unqualified guest path stays remote", old.cwd === "ssh://guest/project" && !old.scrollback && !old.agentSession);

  const keptTree = stripTransientPaneState(
    split(leaf("k3", { scrollback: "three", bootResume: true }), leaf("k4", { agentSession: session() }), 0.4),
  );
  check("persist(on) recurses keeping durable state", keptTree.a.scrollback === "three" && !("bootResume" in keptTree.a) && keptTree.b.agentSession?.runtime === "claude");

  // ---- a preferences file that still says restoreAgentSessions: false ----

  const home = fs.mkdtempSync(path.join(os.tmpdir(), "spark-retired-restore-pref-"));
  try {
    fs.writeFileSync(path.join(home, "spark-preferences.json"), JSON.stringify({ restoreAgentSessions: false, vimMode: true }));
    const storeFile = path.join(home, "preferences-store.cjs");
    await esbuild.build({
      entryPoints: [path.join(ROOT, "src", "main", "preferences-store.ts")], bundle: true, platform: "node", format: "cjs",
      outfile: storeFile, logLevel: "silent", external: ["electron"],
      alias: { "@shared": SHARED_DIR },
      plugins: [{
        name: "home",
        setup(build) {
          build.onLoad({ filter: /[\\/]main[\\/]codara-home\.ts$/ }, () => ({
            contents: `export const codaraHome = () => ${JSON.stringify(home)};`, loader: "ts",
          }));
        },
      }],
    });
    const loaded = await require(storeFile).loadPreferences();
    check("a saved false loads, and the rest of the file is kept", loaded.vimMode === true);
    check("the retired preference is gone once loaded", !("restoreAgentSessions" in loaded));
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
  const readers = fs.readdirSync(path.join(ROOT, "src"), { recursive: true })
    .filter((name) => /\.tsx?$/.test(name) && fs.readFileSync(path.join(ROOT, "src", name), "utf8").includes("restoreAgentSessions"));
  check(`nothing in src reads the retired preference${readers.length ? ` (${readers.join(", ")})` : ""}`, readers.length === 0);

  if (failures > 0) {
    console.error(`${failures} failure(s)`);
    process.exit(1);
  }
  console.log("all session-restore persistence checks passed");
}

main().catch((err) => { console.error(err); process.exit(1); });

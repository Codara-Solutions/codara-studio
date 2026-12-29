// End-to-end runtime test for the main-process terminal-agent notifier.
//
// Esbuild-bundles the REAL
// src/main/terminal-agent-notify.ts and drives it with synthetic pty chunks,
// stubbing electron / pty-manager / the notify pipeline so we can observe
// alert delivery without booting the app. The ./notify stub runs the REAL
// policy (src/main/notify/policy.ts) with a scripted attention context, so
// suppression/dedup behavior is asserted end to end. Simulates a Claude
// Code session the way
// it actually arrives on the wire: OSC 633;E command marker, banner, footer
// repaints with ANSI interleaving, permission dialogs, prompt-back markers,
// and explicit OSC 9 notifications.
//
//   node scripts/test-terminal-agent-notify.cjs
//
// The quiet windows, sweeps and confirmation delays run on a fake clock
// (scripts/fake-clock.cjs), so the scenarios ride out minutes of simulated
// time in about a second. Exits non-zero on any failed assertion.

const path = require("node:path");
const os = require("node:os");
const fs = require("node:fs");
const assert = require("node:assert");
const esbuild = require("esbuild");

const ROOT = path.resolve(__dirname, "..");
const SHARED_DIR = path.join(ROOT, "src", "shared");
const ENTRY = path.join(ROOT, "src", "main", "terminal-agent-notify.ts");

const { installFakeClock } = require("./fake-clock.cjs");

let clock = null;
const sleep = (ms) => clock.advance(ms);

const harnessPlugin = {
  name: "terminal-agent-notify-harness",
  setup(build) {
    build.onResolve({ filter: /^@shared\// }, (args) => ({
      path: path.join(SHARED_DIR, `${args.path.slice("@shared/".length)}.ts`),
    }));
    build.onResolve(
      { filter: /^(electron|\.\/pty-manager|\.\/notify|\.\/owned-process-tree|\.\/tmux|\.\/agent-session-registry|\.\/agent-turn-ledger|\.\/orchestration\/usage-activity-refresh)$/ },
      (args) => ({ path: args.path, namespace: "stub" }),
    );
    build.onLoad({ filter: /.*/, namespace: "stub" }, (args) => {
      const init =
        "globalThis.__TAN ??= { taps: new Map(), exits: new Map(), tails: new Map(), alerts: [], chips: [], writes: [], rearmed: [], focusedWindow: null, activeContext: { workspaceId: null, tabId: null, paneId: null } };\n";
      if (args.path === "./agent-session-registry") {
        return {
          contents:
            init +
            "export function latestSessionStart(id){ return globalThis.__TAN.sessions?.get(id) ?? null; }\n" +
            "export function saveSessionCronHolds(){}\nexport function savedSessionCronHolds(){ return null; }\n",
          loader: "js",
        };
      }
      if (args.path === "./agent-turn-ledger") {
        // The real ledger, with each note it is given recorded.
        return {
          contents:
            init +
            `import * as real from ${JSON.stringify(path.join(ROOT, "src/main/agent-turn-ledger.ts"))};\n` +
            "export const lastAgentTurnAt = real.lastAgentTurnAt;\n" +
            "export function noteAgentTurn(workspaceId, cwds, at, edge){ (globalThis.__TAN.turnNotes ??= []).push({ workspaceId, cwds: [...cwds], at, edge }); return real.noteAgentTurn(workspaceId, cwds, at, edge); }\n",
          loader: "js",
          resolveDir: ROOT,
        };
      }
      if (args.path === "./orchestration/usage-activity-refresh") {
        return { contents: "export function nudgeUsageRefresh() {}\n", loader: "js" };
      }
      if (args.path === "./owned-process-tree") {
        return {
          contents:
            init +
            `import * as real from ${JSON.stringify(path.join(ROOT, "src/main/owned-process-tree.ts"))};\n` +
            "export function descendantsStartedAfter(pid, since){ return globalThis.__TAN.background?.has(pid) ? globalThis.__TAN.background.get(pid) : real.descendantsStartedAfter(pid, since); }\n" +
            "export function aliveProcesses(rows){ return globalThis.__TAN.backgroundAlive ?? real.aliveProcesses(rows); }\n" +
            "export async function descendantProcessesWithCommands(pid){ const T = globalThis.__TAN; (T.processReads ??= []).push(pid); return T.processes?.get(pid) ?? null; }\n" +
            "export async function processTreesWithCommands(pids){ return pids.flatMap((pid) => globalThis.__TAN.processes?.get(pid) ?? []); }\n",
          loader: "js",
          resolveDir: ROOT,
        };
      }
      if (args.path === "./tmux") {
        return {
          contents: init +
            "export const tmuxServerArgs = (command) => /^tmux( |$)/.test(command) ? [] : null;\n" +
            "export async function tmuxClientView(pid){ return globalThis.__TAN.tmuxViews?.get(pid) ?? null; }\n",
          loader: "js",
        };
      }
      if (args.path === "electron") {
        return {
          contents:
            init +
            "export const BrowserWindow = { getFocusedWindow: () => globalThis.__TAN.focusedWindow };\n",
          loader: "js",
        };
      }
      if (args.path === "./pty-manager") {
        return {
          contents:
            init +
            "export function hasSession(){ return true; }\n" +
            "export function nativeClaudeProfileId(){ return 'test-account'; }\n" +
            "export function nativeCodexProfileId(){}\nexport function nativeGrokProfileId(){}\n" +
            "export function sessionAgentFlagsReachCli(id){ return !globalThis.__TAN.unwrappedPanes?.has(id); }\n" +
            "export function sessionStartupCommand(id){ return globalThis.__TAN.startupCommands?.get(id); }\n" +
            "export function tap(id, h){ globalThis.__TAN.taps.set(id, h); return () => globalThis.__TAN.taps.delete(id); }\n" +
            "export function onExit(id, h){ globalThis.__TAN.exits.set(id, h); return () => globalThis.__TAN.exits.delete(id); }\n" +
            "export function readTailChunks(id){ return globalThis.__TAN.tails.get(id) ?? []; }\n" +
            "export function sessionPid(id){ return globalThis.__TAN.pids?.get(id) ?? null; }\n" +
            "export function sessionCwd(id){ return globalThis.__TAN.cwds?.get(id) ?? null; }\n" +
            "export function sessionDimensions(id){ return globalThis.__TAN.dimensions?.get(id) ?? null; }\n" +
            "export function waitForSpawn(){ return Promise.resolve(true); }\n" +
            "export function write(id, data){ globalThis.__TAN.writes.push({ id, data }); }\n",
          loader: "js",
        };
      }
      // ./notify — the REAL policy driven by the scripted attention context;
      // delivered events land in __TAN.alerts with the legacy shape the
      // scenario checks assert against.
      return {
        contents:
          init +
          'import { createPolicyState, decide, rearm as policyRearm, terminalAlertWatched } from "./policy";\n' +
          "const state = createPolicyState();\n" +
          "export const paneSourceKey = (paneId) => `pane:${paneId}`;\n" +
          "export function rearm(sourceKey){ globalThis.__TAN.rearmed.push(sourceKey); policyRearm(state, sourceKey); }\n" +
          "export function emitTerminalAgentState(payload){ globalThis.__TAN.chips.push(payload); }\n" +
          "export function publish(event){\n" +
          "  const T = globalThis.__TAN;\n" +
          "  const t = event.target;\n" +
          "  const visible = T.focusedWindow !== null && t.type === 'terminal' &&\n" +
          "    T.activeContext.workspaceId === t.workspaceId && T.activeContext.tabId === t.tabId;\n" +
          "  const watching = terminalAlertWatched(event.kind, { selected: visible && T.activeContext.paneId === t.paneId, visible });\n" +
          "  const d = decide(event, { watching, dnd: false }, state);\n" +
          "  T.lastEvent = event;\n" +
          "  if (!d.deliver) return;\n" +
          "  T.alerts.push({ kind: event.kind === 'terminal.agent.done' ? 'complete' : event.kind === 'terminal.agent.failed' ? 'failed' : 'blocked', title: event.title, body: event.body, workspaceName: event.workspaceName, target: t, soundKind: event.soundKind });\n" +
          "}\n",
        loader: "js",
        resolveDir: path.join(ROOT, "src", "main", "notify"),
      };
    });
  },
};

async function main() {
  const outfile = path.join(os.tmpdir(), "spark-tan-test", "terminal-agent-notify.cjs");
  fs.mkdirSync(path.dirname(outfile), { recursive: true });
  await esbuild.build({
    entryPoints: [ENTRY],
    bundle: true,
    platform: "node",
    format: "cjs",
    outfile,
    plugins: [harnessPlugin],
    logLevel: "silent",
  });
  clock = installFakeClock();
  const mod = require(outfile);
  // Exit detection through the process tree is exercised at the pre-backoff pace.
  mod.setKnownAgentProcessRecheckMs(2_000);
  const T = globalThis.__TAN;
  const feed = (paneId, s) => {
    const handler = T.taps.get(paneId);
    assert.ok(handler, `tap registered for ${paneId}`);
    handler(Buffer.from(s, "utf8"));
  };
  const alertCount = () => T.alerts.length;

  let pass = 0;
  const check = (name, cond) => {
    if (!cond) {
      console.error(`FAIL ${name}`);
      process.exit(1);
    }
    pass += 1;
    console.log(`PASS ${name}`);
  };

  // ── Register three user panes + one excluded spark-worker pane ──
  // p8 models a cold-restored Claude whose first busy frame was already
  // emitted before the notifier registry hydrated. The durable session gives
  // us runtimeHint; tail replay must recover working without a future byte and
  // must not replay historic notifications as fresh toasts.
  T.tails.set("p8", [
    Buffer.from("\x1b]9;Claude: an old turn completed\x07", "utf8"),
    Buffer.from("✻ Restoring… (4s · ↓ 12 tokens)", "utf8"),
  ]);
  const initialSnapshot = mod.syncTerminalNotifyPanes({
    workspaceId: "ws1",
    workspaceName: "Fleet",
    panes: [
      { paneId: "p1", tabId: "t1", tabTitle: "Terminal 1", excluded: false },
      { paneId: "p2", tabId: "t2", tabTitle: "Terminal 2", excluded: false },
      { paneId: "p3", tabId: "t3", tabTitle: "workers", excluded: true },
      { paneId: "p4", tabId: "t2", tabTitle: "Terminal 2 split", excluded: false },
      { paneId: "p5", tabId: "t5", tabTitle: "Terminal 5", excluded: false },
      { paneId: "p6", tabId: "t6", tabTitle: "Terminal 6", excluded: false },
      { paneId: "p7", tabId: "t7", tabTitle: "Terminal 7", excluded: false },
      { paneId: "p8", tabId: "t8", tabTitle: "Restored Claude", excluded: false, runtimeHint: "claude" },
      { paneId: "p9", tabId: "t9", tabTitle: "Late Codex", excluded: false },
    ],
  });
  await sleep(50);
  check("taps attached for all registered panes", T.taps.size === 9);
  check("a Cora worker pane stays unplaced", mod.terminalPanePlacement("p3") === null);
  check(
    "cold restore replays pre-registration output into working state",
    initialSnapshot.some((state) => state.paneId === "p8" && state.runtime === "claude" && state.state === "working"),
  );
  check("cold restore replay does not emit historic notifications", T.alerts.length === 0);

  // ── Scenario 1: turn finishes while the user is on ANOTHER tab ──
  // User is in the same workspace but looking at a chat tab; window focused.
  T.activeContext = { workspaceId: "ws1", tabId: "chat-tab", paneId: null };
  T.focusedWindow = {};
  feed("p1", "\x1b]633;E;claude\x07");
  // v2.1.170 banner: word gaps are cursor-forward moves, not spaces.
  feed("p1", "\x1b[1m\x1b[3CClaude\x1b[1CCode\x1b[38;2;153;153;153m\x1b[22m\x1b[1Cv2.1.170\r\n");
  mod.noteTerminalUserInput("p1");
  // v2.1.17x stats footer (live-captured frames): no "esc to interrupt".
  feed("p1", "\x1b[38;2;215;119;87m\x1b[11;1H✻ Pouncing… \x1b[38;2;153;153;153m(3s · ↓ 1 tokens)\x1b[K");
  await sleep(1200);
  feed("p1", "\x1b[?25l\x1b[38;2;215;119;87m\x1b[11;1H✽\x1b[38;2;153;153;153m\x1b[11C(4s · ↓\x1b[1C1 tokens)\x1b[14;3H\x1b[?25h");
  check("no alert while the agent is still working", alertCount() === 0);
  const states = mod.terminalAgentStateSnapshot();
  assert.ok(states.length > 1, "the pane snapshot test needs other live panes");
  assert.deepStrictEqual(mod.terminalAgentStateSnapshot(undefined, "p1"), states.filter((s) => s.paneId === "p1"));
  assert.deepStrictEqual(mod.terminalAgentStateSnapshot("other", "p1"), []);
  for (const id of ["p2", "p3", "missing", ""]) {
    assert.deepStrictEqual(mod.terminalAgentStateSnapshot(undefined, id), [], "unreported or missing pane: " + id);
  }
  // Keep the turn running past MIN_WORK_MS (1.5s) so it counts as real work.
  await sleep(900);
  feed("p1", "\x1b[?25l\x1b[38;2;215;119;87m\x1b[11;1H✶\x1b[38;2;153;153;153m\x1b[11C(5s · ↓\x1b[1C1 tokens)\x1b[14;3H\x1b[?25h");
  // Final frame: footer gone, response painted, then silence.
  feed("p1", "\x1b[2K\x1b[GDone! I refactored the parser.\r\n> \r\n? for shortcuts");
  await sleep(4500); // TURN_QUIET_MS (3s) + sweep cadence margin
  check("done alert fired after the quiet window", alertCount() === 1);
  check("alert is kind complete", T.alerts[0].kind === "complete");
  check("alert title names Claude Code", /Claude Code/.test(T.alerts[0].title));
  check(
    "alert routes to ws1/t1/p1",
    T.alerts[0].target.workspaceId === "ws1" &&
      T.alerts[0].target.tabId === "t1" &&
      T.alerts[0].target.paneId === "p1",
  );
  check(
    "alert carries the workspace name as its own field, not in the prose",
    /Fleet/.test(T.alerts[0].workspaceName ?? "") && !/Fleet/.test(T.alerts[0].body),
  );

  // ── Scenario 2: same flow, but the user IS watching that tab → suppressed ──
  T.activeContext = { workspaceId: "ws1", tabId: "t1", paneId: "p1" };
  // The user types the next prompt (they're at the pane) — user input is what
  // re-arms the pane's alert dedup now, NOT the stream re-matching "working".
  mod.noteTerminalUserInput("p1");
  feed("p1", "\x1b[2K\x1b[G✻ Reticulating… (2s · ↓ 312 tokens)");
  await sleep(1700);
  feed("p1", "\x1b[2K\x1b[G✻ Reticulating… (4s · ↓ 312 tokens)");
  feed("p1", "\x1b[2K\x1b[G> \r\n? for shortcuts");
  await sleep(4500);
  check("alert suppressed while watching the pane's tab", alertCount() === 1);

  // ── Scenario 3: question dialog while away → blocked alert, immediate ──
  // The AskUserQuestion selector (live-observed v2.1.170) arrives right after
  // a SHORT working burst — blocked alerts are deliberately NOT gated on
  // MIN_WORK_MS, so this must fire even though the turn just started.
  T.activeContext = { workspaceId: "ws2", tabId: "elsewhere", paneId: null };
  feed("p1", "\x1b[2K\x1b[G✻ Pondering… (1s · ↑ 312 tokens)");
  feed(
    "p1",
    "What would you like to work on?\r\n❯ 1. 1\r\n   Option number one\r\n  2. 2\r\n\r\nEnter to select · ↑/↓ to navigate · Esc to cancel",
  );
  check("blocked alert fired immediately on question dialog", alertCount() === 2);
  check("blocked alert is kind blocked", T.alerts[1].kind === "blocked");
  check("blocked alert says needs you", /needs you/.test(T.alerts[1].title));

  // ── Scenario 4: explicit OSC 9 notification (Codex tui.notifications) ──
  // A turn-complete message (kind=done) — a second blocked alert here would
  // be correctly deduped by the same-kind cooldown, which is also why this
  // scenario uses done rather than approval text.
  mod.noteTerminalUserInput("p1");
  feed("p1", "\x1b]9;Codex: turn completed — refactor finished\x07");
  check("OSC 9 turn-complete fired immediately", alertCount() === 3);
  check(
    "OSC 9 alert is kind complete and carries the program's message",
    T.alerts[2].kind === "complete" && /turn completed/.test(T.alerts[2].body),
  );

  // ── Scenario 4b: ConEmu OSC 9 subcommands are not toasts ──
  // `9;9;<cwd>` (Windows Terminal / oh-my-posh cwd reporting) and `9;4;…`
  // (progress) share the OSC 9 prefix with iTerm2-style notifications but
  // must never fire one. Free text that merely STARTS with digits is still
  // a real notification.
  const beforeConEmu = alertCount();
  feed("p1", "\x1b]9;9;C:\\Users\\jorge\x07");
  feed("p1", "\x1b]9;4;1;50\x07");
  check("ConEmu OSC 9 subcommands (cwd, progress) produced no toast", alertCount() === beforeConEmu);
  mod.noteTerminalUserInput("p1");
  feed("p1", "\x1b]9;3 tests failed in suite\x07");
  check(
    "digit-leading free text still toasts",
    alertCount() === beforeConEmu + 1 && /3 tests failed/.test(T.alerts[alertCount() - 1].body),
  );

  // ── Scenario 4c: mid-turn output stall must NOT fire "finished" ──
  // The 2026-07-06 ghost-notification loop: on ConPTY the byte stream goes
  // silent for >3s mid-turn (hidden thinking, silent tool runs) with the
  // working footer as the last thing painted. That silence must ride the
  // longer stall window instead of alerting at 3s.
  T.activeContext = { workspaceId: "ws2", tabId: "elsewhere", paneId: null };
  feed("p4", "\x1b]633;E;claude\x07");
  feed("p4", "Claude Code v2.1.170\r\n");
  mod.noteTerminalUserInput("p4");
  feed("p4", "✻ Percolating… (2s · ↓ 10 tokens)");
  await sleep(1700);
  feed("p4", "✻ Percolating… (4s · ↓ 80 tokens)"); // footer is the LAST paint before silence
  const beforeStall = alertCount();
  await sleep(4600); // > TURN_QUIET_MS + sweep margin — the old code ghosted here
  check("footer-then-silence (mid-turn stall) did not alert at the 3s window", alertCount() === beforeStall);
  // The turn resumes, then genuinely finishes with an idle repaint.
  feed("p4", "✻ Percolating… (9s · ↓ 240 tokens)");
  feed("p4", "\x1b[2K\x1b[GHere is the summary.\r\n> \r\n? for shortcuts");
  await sleep(4500);
  check("real finish after the stall alerted once", alertCount() === beforeStall + 1);

  // ── Scenario 4d: no second "finished" without user input (stall-loop) ──
  // The stream re-matching "working" is NOT a new turn. After a done alert,
  // another working→quiet cycle with zero user input must be deduped; a
  // keystroke into the pane re-arms it.
  const beforeLoop = alertCount();
  feed("p4", "✻ Cogitating… (2s · ↓ 12 tokens)");
  await sleep(1700);
  feed("p4", "✻ Cogitating… (4s · ↓ 50 tokens)");
  feed("p4", "\x1b[2K\x1b[GMore of the same turn.\r\n> \r\n? for shortcuts");
  await sleep(4500);
  check("no second finished without user input (stall-loop regression)", alertCount() === beforeLoop);
  mod.noteTerminalUserInput("p4"); // user types the next prompt
  feed("p4", "✻ Brewing… (2s · ↓ 9 tokens)");
  await sleep(1700);
  feed("p4", "✻ Brewing… (4s · ↓ 22 tokens)");
  feed("p4", "\x1b[2K\x1b[GDone again.\r\n> \r\n? for shortcuts");
  await sleep(4500);
  check("user input re-armed the done alert", alertCount() === beforeLoop + 1);

  // ── Claude hooks drive the turn (audit 2026-10-11) ──
  // With hooks, "finished" comes from the lead Stop only: subagent stops,
  // tool results, mid-turn idle frames and background launches never end the
  // turn, and the alert carries Claude's last message.
  mod.syncTerminalNotifyPanes({
    workspaceId: "ws-hooks",
    workspaceName: "Hooks",
    panes: [
      { paneId: "h1", tabId: "th1", tabTitle: "Claude hooks", excluded: false },
      { paneId: "h2", tabId: "th2", tabTitle: "Claude hooks 2", excluded: false },
    ],
  });
  T.activeContext = { workspaceId: "elsewhere", tabId: "elsewhere", paneId: null };
  const session = { session_id: "11111111-aaaa" };
  feed("h1", "\x1b]633;E;claude\x07Claude Code v2.1.296\r\n");
  mod.noteTerminalHookEvent("h1", "SessionStart", { ...session, source: "startup" });
  const beforeHookTurn = alertCount();
  // The Catch-up panel's feed: every lead Stop's whole message and every
  // prompt the user submitted, nothing from subagents or a nested session.
  const reports = [];
  const stopReports = mod.onTerminalAgentReport((event) => reports.push(event));
  mod.noteTerminalUserInput("h1", "refactor the parser\r");
  mod.noteTerminalHookEvent("h1", "UserPromptSubmit", { ...session, prompt: "refactor the parser" });
  feed("h1", "✻ Pondering… (2s · ↓ 10 tokens)");
  mod.noteTerminalHookEvent("h1", "PreCompact", { ...session, agent_id: "child" });
  assert.equal(mod.terminalAgentSessionLive("h1").tool, null);
  mod.noteTerminalHookEvent("h1", "PreCompact", session);
  assert.equal(mod.terminalAgentSessionLive("h1").tool, "Compacting context");
  mod.noteTerminalHookEvent("h1", "SessionStart", { ...session, source: "compact" });
  assert.equal(mod.terminalAgentSessionLive("h1").tool, null);
  mod.noteTerminalHookEvent("h1", "PreToolUse", { ...session, tool_name: "Bash", tool_input: { command: "npm test" } });
  // The audit's dominant false "finished": a redrawn older turn's completion
  // footer lands right after a tool result, a moment before the spinner.
  feed("h1", "\r\n✻ Baked for 14s · done 1:23 PM\r\n> ");
  mod.noteTerminalHookEvent("h1", "PostToolUse", { ...session, tool_name: "Bash" });
  mod.noteTerminalHookEvent("h1", "SubagentStart", { ...session, agent_id: "a1" });
  mod.noteTerminalHookEvent("h1", "SubagentStop", { ...session, agent_id: "a1", last_assistant_message: "subagent result" });
  mod.noteTerminalHookEvent("h1", "Stop", { ...session, agent_id: "a2", last_assistant_message: "child stop" });
  mod.noteTerminalHookEvent("h1", "Notification", { ...session, notification_type: "agent_completed", message: "agent done" });
  await sleep(1200);
  check("hooks: mid-turn idle frame, subagent stops and agent_completed do not finish the turn", alertCount() === beforeHookTurn);
  check("group cleanup ignores a mid-turn idle frame", !mod.finishedAgentPanes().includes("h1"));
  check("hooks: a hook-signaled pane announces its own turns", mod.terminalAgentTurnsSignaled("h1") === true);
  check("a screen-only pane leaves turn announcements to the agent", mod.terminalAgentTurnsSignaled("p1") === false);
  check("an unknown pane is not signaled", mod.terminalAgentTurnsSignaled("nope") === false);
  check(
    "hooks: the chip stays working through a mid-turn idle frame",
    mod.terminalAgentStateSnapshot().find((c) => c.paneId === "h1")?.state === "working",
  );
  feed("h1", "✻ Pondering… (9s · ↓ 90 tokens)");
  // A nested `claude -p` run inside the pane shares the pane id; its Stop
  // belongs to another session.
  for (const event of ["SessionStart", "UserPromptSubmit", "Stop"]) {
    const origin = mod.noteTerminalHookEvent("h1", event, { session_id: "22222222-bbbb", last_assistant_message: "one-shot output" });
    check("hooks: nested " + event + " must not replace the lead transcript", origin === "nested");
  }
  await sleep(1000);
  check("hooks: a nested claude -p session's Stop is not the user's turn", alertCount() === beforeHookTurn);
  mod.noteTerminalHookEvent("h1", "Stop", {
    ...session,
    stop_hook_active: false,
    last_assistant_message: "**Done.** I refactored the parser and all 42 tests pass.\n\n```ts\nconst x = 1;\n```",
    background_tasks: [],
  });
  check("hooks: Stop waits out the confirmation window", alertCount() === beforeHookTurn);
  await sleep(1100);
  check("hooks: the lead Stop finishes the turn exactly once", alertCount() === beforeHookTurn + 1);
  check("group cleanup recognizes a confirmed Stop", mod.finishedAgentPanes().includes("h1"));
  const hookDone = T.alerts.at(-1);
  check("hooks: finished alert is kind complete", hookDone.kind === "complete");
  check("hooks: title names the agent and the tab", hookDone.title === "Claude Code finished · Claude hooks");
  check(
    "hooks: body is Claude's last message, plain text",
    hookDone.body.startsWith("Done. I refactored the parser and all 42 tests pass.") && !/\*\*|```/.test(hookDone.body),
  );
  // An idle reminder a minute later, a repeated Stop and stray keys must not
  // announce the same turn again.
  mod.noteTerminalHookEvent("h1", "Notification", { ...session, notification_type: "idle_prompt", message: "Claude is waiting for your input" });
  mod.noteTerminalHookEvent("h1", "Stop", { ...session, last_assistant_message: "again" });
  mod.noteTerminalUserInput("h1", "abc");
  check("group cleanup protects input after completion", !mod.finishedAgentPanes().includes("h1"));
  mod.noteTerminalUserInput("h1", "\x1b[<64;10;5M");
  mod.noteTerminalUserInput("h1", "\x1b[A");
  await sleep(1100);
  check("hooks: idle reminder, repeated Stop and non-submit keys add no alert", alertCount() === beforeHookTurn + 1);
  stopReports();
  check(
    "catch-up feed: the prompt, then each lead Stop with its whole message",
    JSON.stringify(reports.map((event) => [event.kind, event.message, event.sessionId, event.workspaceId, event.tabTitle])) ===
      JSON.stringify([
        ["prompt", null, "11111111-aaaa", "ws-hooks", "Claude hooks"],
        ["report", "**Done.** I refactored the parser and all 42 tests pass.\n\n```ts\nconst x = 1;\n```", "11111111-aaaa", "ws-hooks", "Claude hooks"],
        ["report", "again", "11111111-aaaa", "ws-hooks", "Claude hooks"],
      ]),
  );
  check("catch-up feed: a prompt sent with Enter from the keyboard says so", reports[0].typed === true);

  // ── Hooks: the step the Catch-up panel's running row shows ──
  // The newest lead tool call in words, kept between calls, never a command,
  // cleared when the turn ends or a new prompt starts.
  const stepOf = () => mod.terminalAgentActivitySnapshot().find((entry) => entry.paneId === "h1")?.step ?? null;
  mod.noteTerminalUserInput("h1", "run the importer tests\r");
  mod.noteTerminalHookEvent("h1", "UserPromptSubmit", { ...session, prompt: "run the importer tests" });
  feed("h1", "✻ Pondering… (1s · ↓ 3 tokens)");
  check("step: none before the first tool call", stepOf() === null);
  mod.noteTerminalHookEvent("h1", "PreToolUse", {
    ...session,
    tool_name: "Bash",
    tool_input: { command: "FAKE_SECRET=abc npm test -- importer", description: "Run the importer tests" },
  });
  check("step: a Bash call is its own description", stepOf() === "Run the importer tests");
  mod.noteTerminalHookEvent("h1", "PostToolUse", { ...session, tool_name: "Bash" });
  check("step: kept between tool calls", stepOf() === "Run the importer tests");
  mod.noteTerminalHookEvent("h1", "PreToolUse", { ...session, agent_id: "sub-1", tool_name: "Read", tool_input: { file_path: "/srv/app/src/other.ts" } });
  check("step: a subagent's call does not replace the lead's step", stepOf() === "Run the importer tests");
  mod.noteTerminalHookEvent("h1", "PostToolUse", { ...session, agent_id: "sub-1", tool_name: "Read" });
  mod.noteTerminalHookEvent("h1", "PreToolUse", { ...session, tool_name: "Read", tool_input: { file_path: "/srv/app/src/importer.ts" } });
  check("step: the newest call wins, by its file's name", stepOf() === "Reading importer.ts");
  mod.noteTerminalHookEvent("h1", "PostToolUse", { ...session, tool_name: "Read" });
  mod.noteTerminalHookEvent("h1", "PreToolUse", { ...session, tool_name: "Bash", tool_input: { command: "FAKE_SECRET=abc make" } });
  check("step: a Bash call without a description reads Running a command", stepOf() === "Running a command");
  mod.noteTerminalHookEvent("h1", "PostToolUse", { ...session, tool_name: "Bash" });
  mod.noteTerminalHookEvent("h1", "Stop", { ...session, last_assistant_message: "The importer tests pass." });
  check("step: cleared when the turn ends", stepOf() === null);
  await sleep(1100);
  // Busy again without a new prompt (a key, a repaint): the last turn's step is gone, not hidden.
  mod.noteTerminalUserInput("h1", "\r");
  feed("h1", "✻ Pondering… (2s · ↓ 5 tokens)");
  await sleep(50);
  check("step: a busy screen after the turn shows no old step", stepOf() === null);
  check("step: that pane is working again", mod.terminalAgentActivitySnapshot().find((entry) => entry.paneId === "h1")?.state === "working");
  mod.noteTerminalUserInput("h1", "and the exporter\r");
  mod.noteTerminalHookEvent("h1", "UserPromptSubmit", { ...session, prompt: "and the exporter" });
  feed("h1", "✻ Pondering… (1s · ↓ 3 tokens)");
  mod.noteTerminalHookEvent("h1", "PreToolUse", { ...session, tool_name: "Grep", tool_input: { pattern: "export", path: "/srv/app" } });
  check("step: a new turn's first call", stepOf() === "Searching for export");
  mod.noteTerminalHookEvent("h1", "UserPromptSubmit", { ...session, prompt: "<task-notification>done</task-notification>" });
  check("step: a new prompt clears the last turn's step", stepOf() === null);
  mod.noteTerminalHookEvent("h1", "PreToolUse", { ...session, tool_name: "Read", tool_input: { file_path: "/srv/app/src/exporter.ts" } });
  check("step: the follow-up's own call", stepOf() === "Reading exporter.ts");
  mod.noteTerminalHookEvent("h1", "Stop", { ...session, last_assistant_message: "Exporter checked." });
  await sleep(1100);
  // Studio's message from the pane's mailbox wakes Claude: a turn, as a typed line was.
  const beforeMailbox = alertCount();
  const label = "Message from Codara Studio, the app this terminal runs in (the user did not type it): CI failed on PR #54.";
  const wake = (body) => mod.noteTerminalHookEvent("h1", "UserPromptSubmit", { ...session, prompt: `<task-notification>\n<summary>Stop hook feedback</summary>\n</task-notification>\n<system-reminder>\n${body}\n</system-reminder>` });
  wake(`Background command "grep" completed: ${label}`); // a task's output that quotes the label
  mod.noteTerminalHookEvent("h1", "Stop", { ...session, last_assistant_message: "Noted the grep output." });
  await sleep(1100);
  check("mailbox: a background task quoting Studio's label is still a follow-up", alertCount() === beforeMailbox);
  wake(`Stop hook blocking error from command "FileChanged": ${label}`);
  mod.noteTerminalHookEvent("h1", "Stop", { ...session, last_assistant_message: "Fixed the build and pushed." });
  await sleep(1100);
  check("mailbox: Studio's message starts a turn, announced when it ends", alertCount() === beforeMailbox + 1 && /Fixed the build/.test(T.alerts.at(-1).body));

  // ── Hooks: permission prompts need a pending tool call ──
  const beforePrompt = alertCount();
  mod.noteTerminalUserInput("h1", "deploy it\r");
  mod.noteTerminalHookEvent("h1", "UserPromptSubmit", { ...session, prompt: "deploy it" });
  feed("h1", "✻ Pondering… (1s · ↓ 3 tokens)");
  // Transcript text that looks like a menu, with no tool call waiting.
  feed("h1", "\r\nThe options were:\r\n❯ 1. keep it\r\n  2. drop it\r\n");
  check("hooks: menu-looking transcript text without a pending tool is not a prompt", alertCount() === beforePrompt);
  mod.noteTerminalHookEvent("h1", "PreToolUse", { ...session, tool_name: "Bash", tool_input: { command: "./deploy.sh --prod" } });
  feed("h1", "\r\nDo you want to proceed?\r\n❯ 1. Yes\r\n  2. No\r\n");
  check("hooks: a permission dialog during a pending tool call alerts at once", alertCount() === beforePrompt + 1);
  check("hooks: needs-you alert is kind blocked", T.alerts.at(-1).kind === "blocked");
  check("hooks: needs-you names the command waiting for permission", /Bash: \.\/deploy\.sh --prod/.test(T.alerts.at(-1).body));
  mod.noteTerminalHookEvent("h1", "Notification", { ...session, notification_type: "permission_prompt", message: "Claude needs your permission" });
  check("hooks: the delayed permission Notification does not alert twice", alertCount() === beforePrompt + 1);
  mod.noteTerminalUserInput("h1", "1");
  mod.noteTerminalHookEvent("h1", "PostToolUse", { ...session, tool_name: "Bash" });
  mod.noteTerminalHookEvent("h1", "PreToolUse", { ...session, tool_name: "AskUserQuestion", tool_input: { questions: [{ question: "Which region should I deploy to?", header: "Region" }] } });
  check("hooks: a second prompt in the same turn alerts once the first was answered", alertCount() === beforePrompt + 2);
  check("hooks: a question alert carries the question", /Which region should I deploy to\?/.test(T.alerts.at(-1).body));
  mod.noteTerminalHookEvent("h1", "PostToolUse", { ...session, tool_name: "AskUserQuestion" });
  mod.noteTerminalHookEvent("h1", "Stop", { ...session, last_assistant_message: "Deployed to eu-west." });
  await sleep(1100);
  check("hooks: the turn still finishes after its prompts", alertCount() === beforePrompt + 3 && T.alerts.at(-1).kind === "complete");
  check("hooks: the Stop hook is what ended the turn, for a relayed answer", mod.terminalAgentAnswerEvidence("h1")?.lastTurnEnd?.origin === "hook");

  // ── Hooks: background work keeps the agent busy until it drains ──
  // The owner's report: Claude's turn ended with background subagents and
  // shells still running, and the pane read "ready". Claude wakes itself when
  // they report back, so the pane works in the background and the turn's
  // "finished" waits for the last follow-up.
  const chipOf = (paneId) => mod.terminalAgentStateSnapshot().find((c) => c.paneId === paneId)?.state;
  const beforeBackground = alertCount();
  mod.noteTerminalUserInput("h1", "run the suite in the background\r");
  mod.noteTerminalHookEvent("h1", "UserPromptSubmit", { ...session, prompt: "run the suite in the background" });
  mod.noteTerminalHookEvent("h1", "PreToolUse", { ...session, tool_name: "Bash", tool_input: { command: "npm test", run_in_background: true } });
  mod.noteTerminalHookEvent("h1", "PostToolUse", { ...session, tool_name: "Bash" });
  mod.noteTerminalHookEvent("h1", "Stop", {
    ...session,
    last_assistant_message: "The suite is running in the background.",
    background_tasks: [
      { id: "b1", type: "shell", status: "running", command: "npm test", description: "Run the suite" },
      { id: "a7", type: "local_agent", status: "running", description: "Review the parser", agent_type: "general-purpose" },
    ],
  });
  await sleep(1100);
  check("background: a turn whose work still runs is not announced at its Stop", alertCount() === beforeBackground);
  check("background: the chip reads working in background, not ready", chipOf("h1") === "background");
  const boardEntry = mod.terminalAgentActivitySnapshot().find((entry) => entry.paneId === "h1");
  check(
    "background: the Agents view counts what still runs",
    boardEntry?.state === "background" && boardEntry.background?.agents === 1 && boardEntry.background?.shells === 1,
  );
  check(
    "background: the quit guard counts the pane",
    mod.terminalAgentsMidTurn().some((entry) => entry.paneId === "h1" && entry.state === "background"),
  );
  check("background: hibernation sees the work", mod.terminalAgentHibernationEvidence("h1")?.backgroundRunning === 2);
  // A background agent stops and resumes while it waits on its own work, and
  // its tool calls are not the lead working.
  mod.noteTerminalHookEvent("h1", "SubagentStop", {
    ...session,
    agent_id: "a7",
    background_tasks: [
      { id: "b1", type: "shell", status: "running", command: "npm test" },
      { id: "a7", type: "local_agent", status: "running" },
    ],
  });
  mod.noteTerminalHookEvent("h1", "PreToolUse", { ...session, agent_id: "a7", tool_name: "Read", tool_input: { file_path: "/repo/src/parser.ts" } });
  mod.noteTerminalHookEvent("h1", "PostToolUse", { ...session, agent_id: "a7", tool_name: "Read" });
  await sleep(1100);
  check("background: a subagent stopping and its tool calls change nothing", alertCount() === beforeBackground && chipOf("h1") === "background");
  // The background agent asks for permission: that needs the user now.
  mod.noteTerminalHookEvent("h1", "PreToolUse", { ...session, agent_id: "a7", tool_name: "Bash", tool_input: { command: "git push" } });
  mod.noteTerminalHookEvent("h1", "Notification", { ...session, notification_type: "permission_prompt", message: "Claude needs your permission" });
  check("background: a background agent's prompt alerts at once", alertCount() === beforeBackground + 1 && T.alerts.at(-1).kind === "blocked");
  mod.noteTerminalHookEvent("h1", "PostToolUse", { ...session, agent_id: "a7", tool_name: "Bash" });
  check("background: once answered, the pane is back in the background", chipOf("h1") === "background");
  // The shell reports back: Claude runs a follow-up nobody submitted, and
  // the agent still runs after it.
  const wakeUps = [];
  const stopWakeUps = mod.onTerminalAgentReport((event) => wakeUps.push(event.kind));
  mod.noteTerminalHookEvent("h1", "UserPromptSubmit", { ...session, prompt: "<task-notification>\n<task-id>b1</task-id>" });
  check("background: a follow-up works", chipOf("h1") === "working");
  mod.noteTerminalHookEvent("h1", "Stop", {
    ...session,
    last_assistant_message: "Tests pass; waiting on the review.",
    background_tasks: [{ id: "a7", type: "local_agent", status: "running" }],
  });
  stopWakeUps();
  check("catch-up feed: a wake-up's Stop is a report, its task notification no prompt", wakeUps.join() === "report");
  await sleep(1100);
  check("background: a follow-up with work left stays quiet", alertCount() === beforeBackground + 1 && chipOf("h1") === "background");
  // The agent reports back too; its follow-up's end is the real finish.
  mod.noteTerminalHookEvent("h1", "UserPromptSubmit", { ...session, prompt: "<task-notification>\n<task-id>a7</task-id>" });
  mod.noteTerminalHookEvent("h1", "Stop", { ...session, last_assistant_message: "All 42 tests passed and the review is in.", background_tasks: [] });
  await sleep(1100);
  check("background: the turn is announced once its work drained", alertCount() === beforeBackground + 2);
  check(
    "background: the alert is the turn's finish with the last message",
    T.alerts.at(-1).title === "Claude Code finished · Claude hooks" &&
      /All 42 tests passed and the review is in\./.test(T.alerts.at(-1).body) &&
      !/still running/.test(T.alerts.at(-1).body),
  );
  check("background: the chip is ready again", chipOf("h1") === "idle");
  check("background: nothing is left for the quit guard", !mod.terminalAgentsMidTurn().some((entry) => entry.paneId === "h1"));
  mod.noteTerminalHookEvent("h1", "UserPromptSubmit", { ...session, prompt: "<task-notification>\n<task-id>b2</task-id>" });
  mod.noteTerminalHookEvent("h1", "Stop", { ...session, last_assistant_message: "Noted.", background_tasks: [] });
  await sleep(1100);
  check("background: a later follow-up with nothing draining stays quiet", alertCount() === beforeBackground + 2);

  // A dev server never ends by itself: the turn is announced at its Stop.
  mod.noteTerminalUserInput("h1", "start the dev server\r");
  mod.noteTerminalHookEvent("h1", "UserPromptSubmit", { ...session, prompt: "start the dev server" });
  mod.noteTerminalHookEvent("h1", "PostToolUse", {
    ...session, tool_name: "Bash", tool_input: { description: "Start the dev server" },
    tool_response: { backgroundTaskId: "srv" },
  });
  const launched = mod.terminalAgentTaskHints("h1", "claude", session.session_id);
  check("Chat sees a background launch during the turn", launched.length === 1 && launched[0].id === "srv");
  check("a different session sees no launch", !mod.terminalAgentTaskHints("h1", "claude", "other").length);
  await sleep(50);
  mod.noteTerminalHookEvent("h1", "Stop", {
    ...session,
    last_assistant_message: "The dev server is up on port 5173.",
    background_tasks: [{ id: "srv", type: "shell", status: "running", command: "cd web && npm run dev", description: "Start the dev server" }],
  });
  await sleep(1100);
  check("background: a turn leaving only a dev server is announced at its Stop", alertCount() === beforeBackground + 3);
  check("background: that alert says what still runs", /1 background task still running/.test(T.alerts.at(-1).body));
  check("background: a dev server alone leaves the agent ready", chipOf("h1") === "idle");
  const running = mod.terminalAgentTaskHints("h1", "claude", session.session_id);
  check("the service stays visible with its launch time", running.length === 1 && running[0].since === launched[0].since);

  // Work that shows no sign of life stops counting, and the held turn is
  // announced then.
  mod.noteTerminalUserInput("h1", "watch the deploy\r");
  mod.noteTerminalHookEvent("h1", "UserPromptSubmit", { ...session, prompt: "watch the deploy" });
  mod.noteTerminalHookEvent("h1", "Stop", {
    ...session,
    last_assistant_message: "Polling the deploy.",
    background_tasks: [{ id: "poll", type: "shell", status: "running", command: "./wait-for-deploy.sh" }],
  });
  await sleep(1100);
  check("background: a silent shell holds the turn at first", alertCount() === beforeBackground + 3 && chipOf("h1") === "background");
  await sleep(31 * 60_000);
  check("background: after the quiet window the held turn is announced", alertCount() === beforeBackground + 4);
  check("background: and the chip reads ready", chipOf("h1") === "idle");
  // The session ending takes its background work with it.
  mod.noteTerminalUserInput("h1", "spin up a reviewer\r");
  mod.noteTerminalHookEvent("h1", "UserPromptSubmit", { ...session, prompt: "spin up a reviewer" });
  mod.noteTerminalHookEvent("h1", "Stop", {
    ...session,
    last_assistant_message: "A reviewer is on it.",
    background_tasks: [{ id: "a8", type: "local_agent", status: "running" }],
  });
  await sleep(1100);
  check("background: held again for a new background agent", chipOf("h1") === "background");
  // The Catch-up feed hears a session the user ended, never one Codara
  // stopped (agent hibernation, quitting the app ends it as "other").
  const ended = [];
  const stopEnded = mod.onTerminalAgentReport((event) => ended.push(`${event.kind}:${event.sessionId}`));
  mod.noteTerminalHookEvent("h1", "SessionEnd", { session_id: "99999999-other", reason: "other" });
  check("background: another session ending changes nothing", chipOf("h1") === "background");
  mod.noteTerminalHookEvent("h1", "SessionEnd", { ...session, reason: "prompt_input_exit" });
  const endedByUser = ended.length;
  mod.noteTerminalHookEvent("h1", "SessionEnd", { ...session, reason: "other" });
  check("catch-up feed: the session ending for Codara (reason other) is not reported", ended.length === endedByUser);
  stopEnded();
  check("catch-up feed: only a session the user ended is reported as ended", ended.join() === `ended:${session.session_id}`);
  await sleep(6000);
  check("background: the session ending clears its background work", chipOf("h1") === "idle");
  check("background: and nothing is announced for it", alertCount() === beforeBackground + 4);
  mod.noteTerminalHookEvent("h1", "SessionStart", { ...session, source: "startup" });

  // ── Hooks: Esc stops the turn without a Stop hook ──
  const beforeEsc = alertCount();
  mod.noteTerminalUserInput("h1", "write the docs\r");
  mod.noteTerminalHookEvent("h1", "UserPromptSubmit", { ...session, prompt: "write the docs" });
  feed("h1", "✻ Writing… (3s · ↓ 30 tokens)");
  mod.noteTerminalHookEvent("h1", "PreToolUse", { ...session, tool_name: "Write", tool_input: { file_path: "/srv/app/docs/guide.md" } });
  check("step: the turn Esc will stop has a step", stepOf() === "Writing guide.md");
  mod.noteTerminalUserInput("h1", "\x1b");
  feed("h1", "\r\n⎿  Interrupted · What should Claude do instead?\r\n✻ Worked for 3s · done 1:40 PM\r\n> ");
  await sleep(1100);
  check("hooks: an interrupted turn is not announced", alertCount() === beforeEsc);
  check(
    "hooks: the chip leaves working after an interrupt",
    mod.terminalAgentStateSnapshot().find((c) => c.paneId === "h1")?.state === "idle",
  );
  mod.noteTerminalUserInput("h1", "\r");
  feed("h1", "✻ Writing… (1s · ↓ 2 tokens)");
  await sleep(50);
  check("step: busy again after Esc, the stopped turn's step is gone", stepOf() === null);
  // The Catch-up panel closes a question whose turn Esc stopped: the next
  // prompt says when the key was pressed.
  const escFeed = [];
  const stopEscFeed = mod.onTerminalAgentReport((event) => escFeed.push(event));
  mod.noteTerminalHookEvent("h1", "UserPromptSubmit", { ...session, prompt: "write the docs again" });
  stopEscFeed();
  check("catch-up feed: a prompt after Esc carries when the key was pressed", escFeed.length === 1 && escFeed[0].interruptAt > 0);

  // ── Hooks: duration comes from the prompt, not from a stuck phase ──
  feed("h2", "\x1b]633;E;claude\x07Claude Code v2.1.296\r\n");
  mod.noteTerminalHookEvent("h2", "UserPromptSubmit", { session_id: "33333333", prompt: "quick one" });
  mod.noteTerminalHookEvent("h2", "Stop", { session_id: "33333333", last_assistant_message: "Quick answer." });
  await sleep(1100);
  check("hooks: a short turn's alert has no inflated duration", !/took/.test(T.alerts.at(-1).body) && T.alerts.at(-1).target.paneId === "h2");
  // Only a prompt sent with Enter from the keyboard is the user's own: not a
  // command-line prompt, not an injected one (a session message). A Stop
  // with no words is still a report, with none.
  const h2Feed = [];
  const stopH2Feed = mod.onTerminalAgentReport((event) => h2Feed.push(event));
  mod.noteTerminalHookEvent("h2", "UserPromptSubmit", { session_id: "33333333", prompt: "given on the command line?" });
  mod.noteTerminalHookEvent("h2", "Stop", { session_id: "33333333", last_assistant_message: "Answered." });
  mod.noteTerminalUserInput("h2");
  mod.noteTerminalHookEvent("h2", "UserPromptSubmit", { session_id: "33333333", prompt: "a message from another agent?" });
  mod.noteTerminalHookEvent("h2", "Stop", { session_id: "33333333" });
  mod.noteTerminalUserInput("h2", "is it typed?\r");
  mod.noteTerminalHookEvent("h2", "UserPromptSubmit", { session_id: "33333333", prompt: "is it typed?" });
  mod.noteTerminalHookEvent("h2", "Stop", { session_id: "33333333", last_assistant_message: "Yes." });
  stopH2Feed();
  check(
    "catch-up feed: typed only from the keyboard; a Stop with no words reports none",
    JSON.stringify(h2Feed.map((event) => [event.kind, event.typed ?? null, event.message])) ===
      JSON.stringify([["prompt", false, null], ["report", null, "Answered."], ["prompt", false, null], ["report", null, null], ["prompt", true, null], ["report", null, "Yes."]]),
  );
  await sleep(1100);
  // The Enter that started a session (a command typed in the shell) does not
  // make the brief it was given typed; a Stop says when Esc was last pressed.
  const h2Start = [];
  const stopH2Start = mod.onTerminalAgentReport((event) => h2Start.push(event));
  mod.noteTerminalHookEvent("h2", "SessionEnd", { session_id: "33333333", reason: "prompt_input_exit" });
  mod.noteTerminalUserInput("h2", "claude is it warm\r");
  mod.noteTerminalHookEvent("h2", "SessionStart", { session_id: "44444444", source: "startup" });
  mod.noteTerminalHookEvent("h2", "UserPromptSubmit", { session_id: "44444444", prompt: "is it warm?" });
  // An Esc that stopped nothing (a picker closed mid-turn) costs no answer:
  // the prompted turn's Stop does not carry it; a background task's turn does.
  mod.noteTerminalUserInput("h2", "\x1b");
  mod.noteTerminalHookEvent("h2", "Stop", { session_id: "44444444", last_assistant_message: "Warm." });
  mod.noteTerminalHookEvent("h2", "UserPromptSubmit", { session_id: "44444444", prompt: "<task-notification>\n<status>completed</status>\n</task-notification>" });
  mod.noteTerminalHookEvent("h2", "Stop", { session_id: "44444444", last_assistant_message: "The sensor upload finished." });
  stopH2Start();
  const h2Reports = h2Start.filter((event) => event.kind === "report");
  check(
    "catch-up feed: a brief after the shell's Enter is not typed; only an unprompted turn's Stop carries the Esc",
    h2Start.find((event) => event.kind === "prompt")?.typed === false &&
      h2Reports.length === 2 &&
      h2Reports[0].interruptAt === undefined &&
      h2Reports[1].interruptAt > 0,
  );
  await sleep(1100);

  // A background `claude -p` run while the pane's own session is idle: the
  // Catch-up feed hears nothing of it, and the lead's next turn counts.
  const leadFeed = [];
  const stopLeadFeed = mod.onTerminalAgentReport((event) => leadFeed.push(event));
  const oneShot = { session_id: "55555555" };
  mod.noteTerminalHookEvent("h2", "SessionStart", { ...oneShot, source: "startup" });
  mod.noteTerminalHookEvent("h2", "UserPromptSubmit", { ...oneShot, prompt: "summarise the log" });
  mod.noteTerminalUserInput("h2", "go on\r");
  mod.noteTerminalHookEvent("h2", "UserPromptSubmit", { session_id: "44444444", prompt: "go on" });
  mod.noteTerminalHookEvent("h2", "Stop", { session_id: "44444444", last_assistant_message: "Went on." });
  mod.noteTerminalHookEvent("h2", "Stop", { ...oneShot, last_assistant_message: "one-shot output" });
  mod.noteTerminalHookEvent("h2", "SessionEnd", { ...oneShot, reason: "other" });
  check(
    "catch-up feed: a one-shot run beside an idle lead reports nothing, the lead's turn does",
    leadFeed.map((event) => `${event.kind}:${event.sessionId}`).join() === "prompt:44444444,report:44444444",
  );
  // The same run started by a shell command the user typed in Claude Code:
  // that Enter sends no prompt and gives the run nothing. It is killed, so no
  // SessionEnd comes, and the lead still reports.
  await sleep(1100);
  leadFeed.length = 0;
  const shellRun = { session_id: "77777777" };
  mod.noteTerminalUserInput("h2", "! ./review.sh\r");
  mod.noteTerminalHookEvent("h2", "SessionStart", { ...shellRun, source: "startup" });
  mod.noteTerminalHookEvent("h2", "UserPromptSubmit", { ...shellRun, prompt: "review the diff" });
  mod.noteTerminalHookEvent("h2", "Stop", { ...shellRun, last_assistant_message: "review output" });
  mod.noteTerminalHookEvent("h2", "Stop", { session_id: "44444444", last_assistant_message: "Read the review." });
  check(
    "catch-up feed: a one-shot run started by a typed shell command does not take the lead",
    leadFeed.map((event) => `${event.kind}:${event.sessionId}`).join() === "report:44444444",
  );
  // The lead ended: the next session in the pane is its own, typed or not.
  leadFeed.length = 0;
  mod.noteTerminalHookEvent("h2", "SessionEnd", { session_id: "44444444", reason: "other" });
  mod.noteTerminalHookEvent("h2", "SessionStart", { session_id: "66666666", source: "startup" });
  mod.noteTerminalHookEvent("h2", "UserPromptSubmit", { session_id: "66666666", prompt: "a brief" });
  mod.noteTerminalHookEvent("h2", "Stop", { session_id: "66666666", last_assistant_message: "Briefed." });
  check("catch-up feed: after the lead ended, the next session reports", leadFeed.map((event) => event.kind).join() === "prompt,report");
  // Who wrote a prompt is told by its words, whatever was submitted last.
  leadFeed.length = 0;
  const promptOf = (prompt) => mod.noteTerminalHookEvent("h2", "UserPromptSubmit", { session_id: "66666666", prompt });
  mod.noteTerminalUserInput("h2", "merge it\r");
  mod.noteTerminalUserInput("h2", undefined, "The builder\nis done.");
  promptOf("merge it");
  promptOf("The builder\nis done.");
  mod.noteTerminalUserInput("h2");
  promptOf("sent from Studio's UI");
  mod.noteTerminalAgentPrompt("h2", "CI failed.");
  promptOf("CI failed.\nand merge it");
  check(
    "catch-up feed: only a prompt that is all another session's or Studio's text is marked so",
    leadFeed.map((event) => event.fromAgent === true).join() === "false,true,false,false",
  );
  // The terminal died with no SessionEnd: the session respawned in the pane
  // leads it, and text noted for the dead one is forgotten.
  leadFeed.length = 0;
  mod.noteTerminalAgentPrompt("h2", "go on");
  T.exits.get("h2")({ exitCode: null });
  mod.noteTerminalHookEvent("h2", "SessionStart", { session_id: "88888888", source: "startup" });
  mod.noteTerminalHookEvent("h2", "UserPromptSubmit", { session_id: "88888888", prompt: "go on" });
  stopLeadFeed();
  check(
    "catch-up feed: after the terminal died, the respawned session leads with nothing noted",
    leadFeed.map((event) => `${event.kind}:${event.sessionId}:${event.fromAgent === true}`).join() === "prompt:88888888:false",
  );
  await sleep(1100);

  // ── OSC 7501 program status ──
  // The pane answers the support query; Claude then reports its own state.
  mod.syncTerminalNotifyPanes({
    workspaceId: "ws-7501",
    panes: [{ paneId: "s1", tabId: "ts1", tabTitle: "Status", excluded: false }],
  });
  const b64 = (text) => Buffer.from(text, "utf8").toString("base64");
  T.writes.length = 0;
  feed("s1", "\x1b[>0q\x1b]7501;?\x1b\\\x1b[c");
  check(
    "7501: the support query is answered once, in the pane",
    T.writes.length === 1 && T.writes[0].id === "s1" && /^\x1b\]7501;\?:states=idle,working,done,blocked,error/.test(T.writes[0].data),
  );
  feed("s1", "\x1b]7501;state=idle:app=claude-code\x1b\\Claude Code v2.1.296\r\n");
  check("7501: a report identifies Claude", mod.terminalAgentStateSnapshot().find((c) => c.paneId === "s1")?.runtime === "claude");
  check("7501: a name confirmed only by the agent's own report is still sent as a guess",
    mod.terminalAgentStateSnapshot().find((c) => c.paneId === "s1")?.runtimeFromScreen === true);
  const before7501 = alertCount();
  mod.noteTerminalUserInput("s1", "add a test\r");
  feed("s1", "\x1b]7501;state=working:app=claude-code:progress=10\x1b\\");
  // Screen text that the heuristic would read as a finished turn.
  feed("s1", "\r\n✻ Baked for 14s · done 1:23 PM\r\n> ");
  await sleep(1700);
  check("7501: screen idle frames cannot finish a program-status turn", alertCount() === before7501);
  feed("s1", `\x1b]7501;state=blocked:app=claude-code:kind=permission:msg=${b64("Run npm test?")}\x1b\\`);
  check("7501: blocked alerts with the program's own text", alertCount() === before7501 + 1 && /Run npm test\?/.test(T.alerts.at(-1).body));
  feed("s1", "\x1b]7501;state=working:app=claude-code\x1b\\");
  feed("s1", `\x1b]7501;state=done:app=claude-code:msg=${b64("Added the parser test.")}\x1b\\`);
  await sleep(900);
  check("7501: done finishes the turn with its summary", alertCount() === before7501 + 2 && /Added the parser test\./.test(T.alerts.at(-1).body));
  check(
    "7501: a turn ended by a status report alone is marked so (relayed answers do not trust it)",
    mod.terminalAgentAnswerEvidence("s1")?.lastTurnEnd?.origin === "program",
  );
  // A turn the user stops reads idle, never done.
  mod.noteTerminalUserInput("s1", "now the docs\r");
  feed("s1", "\x1b]7501;state=working:app=claude-code\x1b\\");
  feed("s1", "\x1b]7501;state=idle:app=claude-code\x1b\\");
  await sleep(900);
  check("7501: a stopped turn (working -> idle) is not announced", alertCount() === before7501 + 2);
  // Child records are background agents: the parent's done waits for them.
  mod.noteTerminalUserInput("s1", "start the reviewers\r");
  feed("s1", "\x1b]7501;state=working:app=claude-code\x1b\\");
  feed("s1", `\x1b]7501;state=working:app=claude-code:id=task1:title=${b64("Review the parser")}\x1b\\`);
  feed("s1", "\x1b]7501;state=done:app=claude-code\x1b\\");
  await sleep(900);
  check("7501: a parent done waits while a child record still works", alertCount() === before7501 + 2);
  check(
    "7501: the chip reads working in background",
    mod.terminalAgentStateSnapshot().find((c) => c.paneId === "s1")?.state === "background",
  );
  // The child ends and Claude wakes to report on it.
  feed("s1", "\x1b]7501;state=clear:id=task1\x1b\\");
  feed("s1", "\x1b]7501;state=working:app=claude-code\x1b\\");
  feed("s1", `\x1b]7501;state=done:app=claude-code:msg=${b64("The review found nothing.")}\x1b\\`);
  await sleep(900);
  check(
    "7501: the turn is announced once the child is done",
    alertCount() === before7501 + 3 && /The review found nothing\./.test(T.alerts.at(-1).body),
  );
  check("7501: and the chip is ready", mod.terminalAgentStateSnapshot().find((c) => c.paneId === "s1")?.state === "idle");
  // A child that ends with no follow-up still lets the held turn finish.
  mod.noteTerminalUserInput("s1", "one more reviewer\r");
  feed("s1", "\x1b]7501;state=working:app=claude-code\x1b\\");
  feed("s1", "\x1b]7501;state=working:app=claude-code:id=task2\x1b\\");
  feed("s1", "\x1b]7501;state=done:app=claude-code\x1b\\");
  await sleep(900);
  check("7501: held for the second child", alertCount() === before7501 + 3);
  feed("s1", "\x1b]7501;state=clear:id=task2\x1b\\");
  await sleep(7000);
  check("7501: a child ending without a follow-up announces the held turn", alertCount() === before7501 + 4);
  mod.noteTerminalUserInput("s1", "check plugins\r");
  feed("s1", "\x1b]7501;state=working:app=claude-code\x1b\\");
  for (const tool of ["Mail", "Mail", "Calendar"]) {
    feed("s1", "\x1b]7501;state=blocked:app=claude-code:kind=auth:msg=" + b64(tool) + "\x1b\\");
  }
  check("7501: login reports retain distinct plugins on their account",
    alertCount() === before7501 + 6 && T.lastEvent.signInAccount === "claude:test-account");
  feed("s1", "\x1b]7501;state=blocked:app=claude-code:kind=permission:msg=" + b64("Allow login?") + "\x1b\\");
  check("7501: approval after login remains its own alert",
    alertCount() === before7501 + 7 && !T.lastEvent.signInAccount && T.lastEvent.approval);
  feed("s1", "\x1b]7501;state=idle:app=claude-code\x1b\\");
  // Claude as the owner runs it: status reports and hooks together. Only the
  // Stop hook lists background shells, and its done replaces the status one.
  mod.syncTerminalNotifyPanes({
    workspaceId: "ws-7501",
    panes: [
      { paneId: "s1", tabId: "ts1", tabTitle: "Status", excluded: false },
      { paneId: "s3", tabId: "ts3", tabTitle: "Both", excluded: false },
    ],
  });
  const both = { session_id: "44444444-cccc" };
  feed("s3", "\x1b]7501;state=idle:app=claude-code\x1b\\Claude Code v2.1.301\r\n");
  mod.noteTerminalHookEvent("s3", "SessionStart", { ...both, source: "startup" });
  const beforeBoth = alertCount();
  mod.noteTerminalUserInput("s3", "build it and test it in the background\r");
  mod.noteTerminalHookEvent("s3", "UserPromptSubmit", { ...both, prompt: "build it and test it in the background" });
  feed("s3", "\x1b]7501;state=working:app=claude-code\x1b\\");
  feed("s3", "\x1b]7501;state=done:app=claude-code\x1b\\");
  mod.noteTerminalHookEvent("s3", "Stop", {
    ...both,
    last_assistant_message: "Four shells are running.",
    background_tasks: [
      { id: "sh1", type: "shell", status: "running", command: "npm run build" },
      { id: "sh2", type: "shell", status: "running", command: "npm test" },
    ],
  });
  await sleep(2000);
  check("7501 + hooks: background shells hold the turn", alertCount() === beforeBoth);
  check("group cleanup keeps background shells", !mod.finishedAgentPanes().includes("s3"));
  check("7501 + hooks: the chip reads working in background", mod.terminalAgentStateSnapshot().find((c) => c.paneId === "s3")?.state === "background");
  feed("s3", "\x1b]7501;state=working:app=claude-code\x1b\\");
  mod.noteTerminalHookEvent("s3", "UserPromptSubmit", { ...both, prompt: "<task-notification>\n<task-id>sh2</task-id>" });
  feed("s3", "\x1b]7501;state=done:app=claude-code\x1b\\");
  mod.noteTerminalHookEvent("s3", "Stop", { ...both, last_assistant_message: "Built and tested.", background_tasks: [] });
  await sleep(2000);
  check(
    "7501 + hooks: announced once, with the hook's message",
    alertCount() === beforeBoth + 1 && /Built and tested\./.test(T.alerts.at(-1).body),
  );
  check("7501 + hooks: ready again", mod.terminalAgentStateSnapshot().find((c) => c.paneId === "s3")?.state === "idle");

  {
    const seen = [];
    const unsubscribe = mod.onTerminalAgentReport(event => {
      if (event.paneId === "s3" && event.kind === "report") seen.push(event.message);
    });
    const base = alertCount();
    const stop = text => mod.noteTerminalHookEvent("s3", "Stop", { ...both,
      transcript_path: "/tmp/fake-home/demo.jsonl", last_assistant_message: text });
    let verdict = { finalStatus: "pending", messages: [] };
    mod.provideClaudeStopTranscript(async () => verdict);
    mod.noteTerminalUserInput("s3", "review\r");
    mod.noteTerminalHookEvent("s3", "UserPromptSubmit", { ...both, prompt: "review" });
    feed("s3", "\x1b]7501;state=working:app=claude-code\x1b\\");
    stop("Draft");
    feed("s3", "\x1b]7501;state=done:app=claude-code\x1b\\");
    await sleep(2500);
    check("Stop: no draft in Catch-up or alerts while another hook runs", !seen.length && alertCount() === base);
    verdict = { finalStatus: "retry", messages: [] };
    await sleep(500);
    check("Stop: blocked reply never becomes a report", !seen.length && alertCount() === base);
    feed("s3", "\x1b]7501;state=working:app=claude-code\x1b\\");
    verdict = { finalStatus: "complete", messages: [{ role: "assistant", text: "Replacement" }] };
    stop("Replacement");
    feed("s3", "\x1b]7501;state=done:app=claude-code\x1b\\");
    await sleep(1000);
    check("Stop: only the replacement reaches Catch-up and alerts", seen.join() === "Replacement" &&
      alertCount() === base + 1 && T.alerts.at(-1).body === "Replacement");
    // The transcript blanks control characters; the hook keeps CRLF as sent.
    feed("s3", "\x1b]7501;state=working:app=claude-code\x1b\\");
    verdict = { finalStatus: "complete", messages: [{ role: "assistant", text: "Line one \nline two" }] };
    stop("Line one\r\nline two");
    feed("s3", "\x1b]7501;state=done:app=claude-code\x1b\\");
    await sleep(1000);
    check("Stop: a CRLF reply still reaches Catch-up", seen.at(-1) === "Line one\r\nline two" &&
      mod.terminalAgentStateSnapshot().find((c) => c.paneId === "s3")?.state === "idle");
    verdict = { finalStatus: "pending", messages: [] };
    stop("Interrupted");
    feed("s3", "\x1b]7501;state=working:app=claude-code\x1b\\");
    feed("s3", "\x1b]7501;state=idle:app=claude-code\x1b\\");
    await sleep(31_000);
    check("Stop: interrupt cancels a pending check", seen.length === 2 && alertCount() === base + 1);
    unsubscribe();
  }

  // A failed turn, then the same live agent goes back to work. Claude's
  // program status can stay "working" through a usage limit (its background
  // agents keep it busy), so no new status transition ever comes; the chip
  // read "error" (shown as crashed, the rail as needs you) for the rest of
  // the session while the agent worked.
  mod.syncTerminalNotifyPanes({
    workspaceId: "ws-failed",
    panes: [{ paneId: "f1", tabId: "tf1", tabTitle: "Failed turn", excluded: false }],
  });
  const lim = { session_id: "55555555-dddd" };
  feed("f1", "\x1b]7501;state=idle:app=claude-code\x1b\\Claude Code v2.1.301\r\n");
  mod.noteTerminalHookEvent("f1", "SessionStart", { ...lim, source: "startup" });
  mod.noteTerminalUserInput("f1", "run the reviewers\r");
  mod.noteTerminalHookEvent("f1", "UserPromptSubmit", { ...lim, prompt: "run the reviewers" });
  feed("f1", "\x1b]7501;state=working:app=claude-code\x1b\\");
  feed("f1", `\x1b]7501;state=working:app=claude-code:id=rev1:title=${b64("Review")}\x1b\\`);
  check("failed turn: working before the limit", chipOf("f1") === "working");
  feed("f1", "\r\nYou've hit your usage limit · resets at 5pm\r\n");
  check("failed turn: a usage limit reads error", chipOf("f1") === "error");
  feed("f1", "\x1b]7501;state=working:app=claude-code\x1b\\");
  mod.noteTerminalUserInput("f1", "carry on\r");
  mod.noteTerminalHookEvent("f1", "UserPromptSubmit", { ...lim, prompt: "carry on" });
  check("failed turn: a prompt the agent takes up clears the error", chipOf("f1") === "working");
  feed("f1", "\x1b]7501;state=working:app=claude-code\x1b\\");
  check("failed turn: and repeated working reports keep it working", chipOf("f1") === "working");
  feed("f1", "\r\nRate limit exceeded · try again later\r\n");
  check("failed turn: a second failure reads error again", chipOf("f1") === "error");
  mod.noteTerminalHookEvent("f1", "PreToolUse", { ...lim, agent_id: "rev1", tool_name: "Read", tool_input: { file_path: "/repo/a.ts" } });
  check("failed turn: a background agent's tool call is not the lead recovering", chipOf("f1") === "error");
  mod.noteTerminalHookEvent("f1", "PreToolUse", { ...lim, tool_name: "Bash", tool_input: { command: "npm test" } });
  check("failed turn: the lead's own tool call clears the error", chipOf("f1") === "working");
  feed("f1", "\r\nUsage limit reached · resets 6pm\r\n");
  check("failed turn: a third failure reads error", chipOf("f1") === "error");
  mod.noteTerminalHookEvent("f1", "UserPromptSubmit", { ...lim, prompt: "<task-notification>\n<task-id>rev1</task-id>" });
  check("failed turn: a background task reporting back puts the lead to work", chipOf("f1") === "working");
  // A background task ending while the lead lives is not the agent failing.
  feed("f1", "\x1b]7501;state=clear:id=rev1\x1b\\");
  mod.noteTerminalHookEvent("f1", "SubagentStop", { ...lim, agent_id: "rev1", last_assistant_message: "review done" });
  check("failed turn: a background task's exit leaves the live lead working", chipOf("f1") === "working");
  T.writes.length = 0;
  T.tails.set("s2", [Buffer.from("\x1b]7501;?\x1b\\", "utf8")]);
  mod.syncTerminalNotifyPanes({
    workspaceId: "ws-7501",
    panes: [
      { paneId: "s1", tabId: "ts1", tabTitle: "Status", excluded: false },
      { paneId: "s2", tabId: "ts2", tabTitle: "Replayed", excluded: false },
    ],
  });
  check("7501: a query in replayed history is never answered", T.writes.length === 0);
  check("7501: report fields decode", mod.parseProgramStatus(`state=blocked:app=codex:kind=question:msg=${b64("Pick one")}`)?.msg === "Pick one");
  check("7501: control characters in msg are rejected", mod.parseProgramStatus(`state=done:msg=${b64("a\x1b]0;x")}`)?.msg === null);

  // ── Message summaries ──
  check("summary: markdown and code are dropped", mod.summarizeAgentMessage("## Result\n- **Fixed** the `parser`\n```js\nx()\n```") === "Result Fixed the parser");
  check("summary: long text is cut at a sentence", mod.summarizeAgentMessage(`${"A".repeat(120)}. ${"B".repeat(200)}`) === `${"A".repeat(120)}.`);
  check("tool detail: a Bash command", mod.describeToolCall("Bash", { command: "rm -rf build" }) === "Bash: rm -rf build");
  check("tool detail: a file edit shows the file name", mod.describeToolCall("Edit", { file_path: "/repo/src/parser.ts" }) === "Edit: parser.ts");

  // ── Scenario 5: agent exits mid-work (prompt marker) → immediate done ──
  feed("p2", "\x1b]633;E;claude --continue\x07");
  feed("p2", "Claude Code v2.1.170\r\n");
  mod.noteTerminalUserInput("p2");
  // Legacy (≤2.1.1x) footer — keeps the old "esc to interrupt" path covered.
  feed("p2", "✻ Frobnicating… (esc to interrupt · 12s)");
  await sleep(1700);
  feed("p2", "✻ Frobnicating… (esc to interrupt · 14s)");
  const before = alertCount();
  feed("p2", "\x1b]633;A\x07"); // pwsh prompt is back — agent quit
  check("prompt-back while working fired done immediately", alertCount() === before + 1);
  check("exit alert routes to p2", T.alerts[alertCount() - 1].target.paneId === "p2");

  // ── Scenario 6: excluded spark-worker pane never alerts ──
  const beforeExcluded = alertCount();
  feed("p3", "\x1b]633;E;claude\x07Claude Code v2.1.170\r\n✻ Working… (esc to interrupt)");
  await sleep(4500);
  feed("p3", "\x1b]633;A\x07");
  check("excluded worker pane produced no alerts", alertCount() === beforeExcluded);

  // ── Scenario 7: codex boot blip → NO spurious "finished" ──
  // Codex v0.138.0 paints its full working footer for ~0.5s while booting
  // (live-captured); the MIN_WORK_MS gate must swallow the resulting
  // working→quiet flip instead of alerting.
  const beforeBlip = alertCount();
  feed("p2", "\x1b]633;E;codex\x07");
  feed("p2", "│ >_ OpenAI Codex (v0.138.0)                          │\r\n");
  feed("p2", "• Working \x1b[2m(0s • esc to interrupt)\x1b[22m");
  await sleep(400);
  feed("p2", "› Write tests for @filename\r\n  gpt-5.5 default · ~\\Documents\\Project\r\n");
  for (let i = 0; i < 5; i += 1) {
    feed("p2", `\x1b[20;3H› Review the streaming changes and generating tests ${i}`);
    await sleep(920);
  }
  check("codex boot blip produced no spurious alert", alertCount() === beforeBlip);
  check(
    "typing a Codex prompt does not sustain the startup working state",
    mod.terminalAgentStateSnapshot().find((chip) => chip.paneId === "p2")?.state === "idle",
  );
  feed("p2", "\x1b[20;3H› Still generating a draft (thinking)");
  check(
    "draft repaint does not start a Codex turn",
    mod.terminalAgentStateSnapshot().find((chip) => chip.paneId === "p2")?.state === "idle",
  );

  // ── Scenario 7b: Codex live chrome without banner/633;E still arms ──
  T.activeContext = { workspaceId: "ws2", tabId: "elsewhere", paneId: null };
  const beforeLateCodex = T.chips.length;
  feed("p9", "• Working (4s • esc to interrupt)\r\n");
  check(
    "late Codex working footer arms without banner or 633;E",
    T.chips.some((chip) => chip.paneId === "p9" && chip.runtime === "codex" && chip.state === "working"),
  );
  for (let i = 0; i < 5; i += 1) {
    feed("p9", "\x1b[20;3HW\x1b[38;2;47;47;47morking\x1b[m");
    await sleep(920);
  }
  check(
    "Codex shimmer repaints sustain a real working turn",
    mod.terminalAgentStateSnapshot().find((chip) => chip.paneId === "p9")?.state === "working",
  );
  const beforeCodexPrompt = alertCount();
  feed("p9", "Approve shell command?\r\n  echo hello\r\n");
  check("Codex approval prompt does not emit needs-you", alertCount() === beforeCodexPrompt);
  check(
    "Codex approval prompt does not flip the chip to blocked",
    !T.chips.some((chip) => chip.paneId === "p9" && chip.state === "blocked"),
  );

  // ── Scenario 8: a visible sibling split ──
  // A finished turn in a split that is on screen is already visible. A
  // prompt there still alerts: the sibling cannot take the answer until the
  // user selects it.
  const beforeSibling = alertCount();
  T.activeContext = { workspaceId: "ws1", tabId: "t2", paneId: "p4" };
  mod.noteTerminalUserInput("p2");
  feed("p2", "\x1b]9;Codex: turn completed in sibling pane\x07");
  check("a finished turn in a visible sibling split is not announced", alertCount() === beforeSibling);
  mod.noteTerminalUserInput("p2", "deploy\r");
  feed("p2", "\x1b]0;[ ! ] Action Required\x07");
  check(
    "a Codex approval in a visible sibling split still alerts",
    alertCount() === beforeSibling + 1 && T.alerts.at(-1).kind === "blocked" && T.alerts.at(-1).target.paneId === "p2",
  );
  feed("p2", "\x1b]0;[ . ] Action Required\x07");
  check("the blinking Action Required title alerts once", alertCount() === beforeSibling + 1);
  feed("p2", "\x1b]0;codex\x07");

  // ── Scenario 9: startup prompts and hard failures are classified ──
  T.activeContext = { workspaceId: "ws2", tabId: "elsewhere", paneId: null };
  const beforeStartupPrompt = alertCount();
  feed("p5", "\x1b]633;E;claude\x07Claude Code v2.1.209\r\n");
  feed("p5", "Do you trust the files in this folder?\r\n❯ 1. Yes\r\n  2. No");
  check(
    "launch-time trust prompt stays quiet until a real task is submitted",
    alertCount() === beforeStartupPrompt,
  );

  mod.noteTerminalUserInput("p5");
  const beforeLimit = alertCount();
  // The banner starts its own row, as a real CLI prints it — the classifier
  // requires that (a phrase buried mid-line is prose or code about the topic,
  // not the CLI announcing it).
  feed("p5", "\r\nYou've hit your usage limit · resets at 5pm\r\n");
  check(
    "usage-limit terminal outcome is a failure, not a successful completion",
    alertCount() === beforeLimit + 1 && T.alerts.at(-1).kind === "failed",
  );
  check("a usage-limit failure plays the failed chime", T.alerts.at(-1).soundKind === "failed");

  // ── Scenario 10: non-zero PTY exit while an agent is live alerts ──
  const beforeCrash = alertCount();
  feed("p6", "\x1b]633;E;codex\x07OpenAI Codex (v0.144.4)\r\n");
  T.exits.get("p6")?.({ exitCode: 9 });
  check(
    "live agent terminal crash alerts with failure details",
    alertCount() === beforeCrash + 1 &&
      T.alerts.at(-1).kind === "failed" &&
      /code 9/.test(T.alerts.at(-1).body),
  );
  check("a crashed agent plays the failed chime", T.alerts.at(-1).soundKind === "failed");

  const beforeIntentionalClose = alertCount();
  feed("p7", "\x1b]633;E;claude\x07Claude Code v2.1.209\r\n");
  mod.noteTerminalWillDispose("p7");
  T.rearmed.length = 0;
  T.exits.get("p7")?.({ exitCode: 9 });
  check(
    "intentional pane disposal never masquerades as an agent crash",
    alertCount() === beforeIntentionalClose,
  );
  // rearm settles the pane's open question in the notification center, so
  // a closed pane's prompt stops counting toward the bell badge.
  check("a disposed pane's source is re-armed, settling its question", T.rearmed.includes("pane:p7"));

  // ── Scenario 11: unexpected exit preserves same-id respawn monitoring ──
  T.exits.get("p1")?.({ exitCode: 0 });
  check("unexpected pty exit re-arms the tap for a same-id respawn", T.taps.has("p1"));

  // ── Scenario 12: banner classifier false-alarm corpus ─────────────────
  // The credential/limit detectors used to be substring scans over the whole
  // decoded stream, so the agent WRITING code about auth alerted the user
  // about auth (measured 2026-08-29: 45 of 195 delivered alerts in 32h were
  // this single false positive). Every line below is real text an agent
  // prints while editing or reading code; none may classify.
  const MUST_NOT_CLASSIFY = [
    `  if (res.status === 401) throw new Error("Unauthorized");`,
    `// returns 403 unauthorized when the token is missing`,
    `const AUTH_FAILURE = /Authentication failed|could not read Username/i;`,
    `test: authentication required -> pauses the repo`,
    `README: if authentication fails, run gh auth login`,
    `expect(err.message).toBe("invalid api key")`,
    `docs: rate limit exceeded handling`,
    `console.log("fatal error in parser")`,
    `fatal error: x.h file not found`,
    `  * unauthorized`,
    `Unauthorized`,
    `-  authentication failed = true;`,
    `| 401 | Unauthorized | token missing |`,
    `  "message": "Bad credentials", "status": "401"`,
  ];
  for (const line of MUST_NOT_CLASSIFY) {
    check(
      `code text is not a problem banner: ${line.trim().slice(0, 44)}`,
      mod.classifyBannerLine(line) === null,
    );
  }

  // ...while the CLI's own banners, which own their line, still classify.
  const MUST_CLASSIFY = [
    [`Invalid API key · Please run /login`, "blocked"],
    [`⏺ OAuth token expired`, "blocked"],
    [`  Not logged in`, "blocked"],
    [`Authentication required`, "blocked"],
    [`You've hit your usage limit`, "failed"],
    [`Usage limit reached`, "failed"],
    [`│ Credit balance is too low`, "failed"],
    [`Request failed after 5 retries`, "failed"],
  ];
  for (const [line, want] of MUST_CLASSIFY) {
    check(
      `real CLI banner still classifies (${want}): ${line.trim().slice(0, 40)}`,
      mod.classifyBannerLine(line) === want,
    );
  }

  // A running CLI can be completely silent when registration misses its banner.
  T.pids = new Map([["p10", 1010], ["p11", 1011]]);
  T.processes = new Map([
    [1010, [
      { pid: 2011, depth: 2, command: "claude --print child task" },
      { pid: 2010, depth: 1, command: "/opt/codex/codex-aarch64-apple-darwin" },
    ]],
    [1011, [{ pid: 2012, depth: 1, command: "tail -f /tmp/codex.log" }]],
  ]);
  const beforeRecovery = alertCount();
  mod.syncTerminalNotifyPanes({
    workspaceId: "recovery",
    workspaceName: "Recovery",
    panes: [
      { paneId: "p10", tabId: "t10", tabTitle: "Silent Codex", excluded: false },
      { paneId: "p11", tabId: "t11", tabTitle: "Plain shell", excluded: false },
      { paneId: "p12", tabId: "t12", tabTitle: "Footer only", excluded: false },
      { paneId: "p13", tabId: "t13", tabTitle: "Rendered Codex", excluded: false },
    ],
  });
  const waitForState = async (paneId, state) => {
    const deadline = Date.now() + 6000;
    while (Date.now() < deadline) {
      const found = state === "done"
        ? T.chips.findLast((chip) => chip.paneId === paneId)
        : mod.terminalAgentStateSnapshot().find((chip) => chip.paneId === paneId);
      if (found?.state === state) return found;
      await sleep(50);
    }
    throw new Error(`Timed out waiting for ${paneId} to become ${state}`);
  };
  const recovered = await waitForState("p10", "idle");
  check("process scan recovers silent Codex and prefers it over its child agent", recovered.runtime === "codex");
  check("process presence never reports a working turn", !T.chips.some((chip) => chip.paneId === "p10" && chip.state === "working"));
  check("recovery does not send a completion alert", alertCount() === beforeRecovery);
  check("process arguments mentioning Codex do not create a chip", !T.chips.some((chip) => chip.paneId === "p11"));
  feed("p12", "› Review this branch\r\ngpt-6-astra high fast · ~/src\r\n");
  check("GPT-6 footer recovers Codex without a startup banner", mod.terminalAgentStateSnapshot().some((chip) => chip.paneId === "p12" && chip.runtime === "codex"));
  // agy behind a wrapper the table cannot name, which reports its own name.
  const wrappedAgy = (shellPid) => [
    { pid: shellPid + 2000, parentPid: shellPid + 1000, depth: 2, command: "/home/u/.local/bin/agy" },
    { pid: shellPid + 1000, parentPid: shellPid, depth: 1, command: "python3 /home/u/.local/bin/wrapper" },
  ];
  for (const [paneId, pid] of [["agy-first", 1041], ["agy-late", 1042]]) {
    T.pids.set(paneId, pid);
    T.processes.set(pid, wrappedAgy(pid));
  }
  mod.syncTerminalNotifyPanes({ workspaceId: "agy", workspaceName: "Agy", panes: [
    { paneId: "agy-first", tabId: "ta1", tabTitle: "Report first", excluded: false },
    { paneId: "agy-late", tabId: "ta2", tabTitle: "Screen first", excluded: false },
  ] });
  const agyHint = "shift+tab to cycle modes\r\n";
  const agyIdle = "\x1b]7501;state=idle:app=antigravity\x1b\\";
  const agyRuntime = (paneId) => mod.terminalAgentStateSnapshot().find((chip) => chip.paneId === paneId)?.runtime;
  feed("agy-first", agyIdle);
  feed("agy-first", agyHint);
  check("Antigravity's own report names its pane", agyRuntime("agy-first") === "antigravity");
  feed("agy-late", agyHint);
  check("the mode hint alone reads as Claude", agyRuntime("agy-late") === "claude");
  feed("agy-late", agyIdle);
  check("Antigravity's report corrects a name read off the screen", agyRuntime("agy-late") === "antigravity");
  const agyConfirmBy = Date.now() + 6000;
  const agyConfirmed = () => ["agy-first", "agy-late"].every((paneId) => {
    const last = T.chips.findLast((chip) => chip.paneId === paneId);
    return last?.runtime === "antigravity" && last.runtimeFromScreen === false;
  });
  while (Date.now() < agyConfirmBy && !agyConfirmed()) await sleep(50);
  check("the renderer is told once agy's process confirms the name", agyConfirmed());
  feed("agy-first", "\x1b[?1049h");
  feed("agy-first", "\x1b[?1049l" + agyHint);
  check("closing a full-screen view does not end an Antigravity session",
    agyRuntime("agy-first") === "antigravity" &&
      !T.chips.some((chip) => chip.paneId === "agy-first" && chip.state === "done"));
  feed("agy-first", "\x1b]633;A\x07");
  check("the shell prompt ends an Antigravity session", agyRuntime("agy-first") === undefined);

  // Screen text is a guess: Antigravity printing Claude Code's banner must
  // not turn its pane into a Claude one, and the process corrects the label.
  const agyUnder = (shellPid, pid) => [{ pid, parentPid: shellPid, depth: 1, command: "agy" }];
  T.pids.set("p14", 1014);
  T.pids.set("p15", 1015);
  T.pids.set("p16", 1016);
  T.pids.set("p17", 1017);
  T.pids.set("p18", 1018);
  T.pids.set("p19", 1019);
  T.pids.set("p20", 1020);
  T.processes.set(1014, agyUnder(1014, 2014));
  T.processes.set(1015, [
    { pid: 2016, parentPid: 2015, depth: 2, command: "codex" },
    { pid: 2015, parentPid: 1015, depth: 1, command: "node /opt/unknown-agent/cli.js" },
  ]);
  // agy runs `claude -p` in its terminal tool.
  T.processes.set(1016, [
    { pid: 2022, parentPid: 2021, depth: 2, command: "claude -p summarize the diff" },
    { pid: 2021, parentPid: 1016, depth: 1, command: "agy" },
  ]);
  // agy started through a recorder, a wrapper script and a secrets launcher.
  T.processes.set(1017, [
    { pid: 2026, parentPid: 2025, depth: 4, command: "/home/u/.local/bin/agy --mode=plan" },
    { pid: 2025, parentPid: 2024, depth: 3, command: "op run -- agy --mode=plan" },
    { pid: 2024, parentPid: 2023, depth: 2, command: "bash /home/u/bin/ai" },
    { pid: 2023, parentPid: 1017, depth: 1, command: "script -q /dev/null" },
  ]);
  T.processes.set(1018, agyUnder(1018, 2027));
  T.processes.set(1019, agyUnder(1019, 2028));
  // agy's `claude -p` tool call fires Claude hooks with the pane's id.
  T.processes.set(1020, [
    { pid: 2030, parentPid: 2029, depth: 2, command: "claude -p review the plan" },
    { pid: 2029, parentPid: 1020, depth: 1, command: "agy" },
  ]);
  mod.syncTerminalNotifyPanes({
    workspaceId: "recovery",
    workspaceName: "Recovery",
    panes: [
      { paneId: "p10", tabId: "t10", tabTitle: "Silent Codex", excluded: false },
      { paneId: "p11", tabId: "t11", tabTitle: "Plain shell", excluded: false },
      { paneId: "p12", tabId: "t12", tabTitle: "Footer only", excluded: false },
      { paneId: "p13", tabId: "t13", tabTitle: "Rendered Codex", excluded: false },
      { paneId: "p14", tabId: "t14", tabTitle: "Antigravity quoting Claude", excluded: false },
      { paneId: "p15", tabId: "t15", tabTitle: "Unnamed agent with a child", excluded: false },
      { paneId: "p16", tabId: "t16", tabTitle: "Antigravity running Claude", excluded: false },
      { paneId: "p17", tabId: "t17", tabTitle: "Antigravity behind launchers", excluded: false },
      { paneId: "p18", tabId: "t18", tabTitle: "Claude hooks", excluded: false },
      { paneId: "p19", tabId: "t19", tabTitle: "Claude program status", excluded: false },
      { paneId: "p20", tabId: "t20", tabTitle: "Antigravity with a hooked claude", excluded: false },
    ],
  });
  const claudeBanner = "Claude Code v2.1.261\r\n";
  for (const paneId of ["p14", "p15", "p16", "p17", "p18", "p19", "p20"]) feed(paneId, claudeBanner);
  check("a runtime read off the screen is sent as a guess",
    T.chips.findLast((chip) => chip.paneId === "p14")?.runtimeFromScreen === true);
  // Trusted signals confirm the screen's name while no claude process is found.
  mod.noteTerminalHookEvent("p18", "SessionStart", { session_id: "18181818-aaaa", source: "startup" });
  mod.noteTerminalHookEvent("p20", "SessionStart", { session_id: "20202020-aaaa", source: "startup" });
  feed("p19", "\x1b]7501;state=idle:app=claude-code\x1b\\");
  const readsBefore = T.processReads.length;
  const completedChecks = (pid) => T.processReads.slice(readsBefore).filter((read) => read === pid).length;
  const runtimeOf = (paneId) => mod.terminalAgentStateSnapshot().find((chip) => chip.paneId === paneId)?.runtime;
  const waitForRuntime = async (paneId, runtime) => {
    const deadline = Date.now() + 6000;
    while (Date.now() < deadline) {
      if (runtimeOf(paneId) === runtime) return true;
      await sleep(50);
    }
    return false;
  };
  check("a pane running agy is relabelled Antigravity after its screen showed Claude Code's banner",
    await waitForRuntime("p14", "antigravity"));
  check("a runtime from the process tree is not sent as a guess",
    T.chips.findLast((chip) => chip.paneId === "p14")?.runtimeFromScreen === false &&
      mod.terminalAgentStateSnapshot().find((chip) => chip.paneId === "p14")?.runtimeFromScreen === false);
  const relabelledAt = T.chips.length;
  // Claude's classifier calls these frames working; Antigravity's does not.
  feed("p14", "\x1b[2K\x1b[G✻ Pouncing… (3s · ↓ 1 tokens)");
  await sleep(1200);
  feed("p14", "\x1b[2K\x1b[G✽ Pouncing… (4s · ↓ 12 tokens)\r\n⏸ plan mode on (shift+tab to cycle)");
  await sleep(1200);
  check("Claude's spinner does not drive the relabelled pane",
    runtimeOf("p14") === "antigravity" &&
      !T.chips.slice(relabelledAt).some((chip) => chip.paneId === "p14" && chip.state === "working"));
  check("an agent that runs claude in its terminal tool takes its own name",
    await waitForRuntime("p16", "antigravity"));
  check("launchers between the shell and the agent do not hide it",
    await waitForRuntime("p17", "antigravity"));
  check("hooks from a claude below the agent the shell started do not keep the screen's name",
    await waitForRuntime("p20", "antigravity"));
  const checksDeadline = Date.now() + 8000;
  while (Date.now() < checksDeadline && [1015, 1018, 1019].some((pid) => completedChecks(pid) < 2)) await sleep(100);
  check("the process tree was read twice for the panes that keep their label",
    [1015, 1018, 1019].every((pid) => completedChecks(pid) >= 2));
  check("a screen-named agent keeps its label over a CLI started below an unnamed top-level process",
    runtimeOf("p15") === "claude");
  check("Claude hooks confirm the screen's name", runtimeOf("p18") === "claude");
  check("program status confirms the screen's name", runtimeOf("p19") === "claude");
  // The tool call ends: the pane's agent did not exit.
  const p16Chips = T.chips.length;
  const p16Alerts = alertCount();
  T.processes.set(1016, agyUnder(1016, 2021));
  await sleep(4500);
  check("the end of a nested claude is not an agent exit",
    runtimeOf("p16") === "antigravity" &&
      !T.chips.slice(p16Chips).some((chip) => chip.paneId === "p16" && chip.state === "done") &&
      alertCount() === p16Alerts);
  // tmux: the agent runs under the tmux server, not under the pane's shell.
  const tmuxChanges = [];
  mod.setTmuxPaneSink((change) => { if (change.paneId === "in-tmux") tmuxChanges.push(change.tmux); });
  T.pids.set("in-tmux", 1050);
  const tmuxClient = [{ pid: 2050, depth: 1, command: "tmux attach -t work" }];
  T.processes.set(1050, []);
  T.processes.set(3050, [{ pid: 3051, depth: 1, command: "claude" }]);
  T.processes.set(3060, [{ pid: 3060, depth: 0, command: "codex" }]);
  mod.syncTerminalNotifyPanes({ workspaceId: "tmux", panes: [{ paneId: "in-tmux", tabId: "tmux", excluded: false }] });
  await sleep(2600);
  check("a pane without tmux is told so once", tmuxChanges.length === 1 && tmuxChanges[0] === null);
  T.tmuxViews = new Map([[2050, { target: { session: "work" }, visiblePids: [3050], hiddenPids: [3060] }]]);
  T.processes.set(1050, tmuxClient);
  check("an agent inside tmux is found, the one on screen before one in another window",
    await waitForRuntime("in-tmux", "claude"));
  check("the pane's tmux session is told to the renderer", tmuxChanges.at(-1)?.session === "work");
  T.processes.set(3050, []);
  T.processes.set(3060, []);
  feed("in-tmux", "$ ");
  await waitForState("in-tmux", "done");
  check("an agent that quit inside tmux leaves the pane without waiting for the slow check",
    !mod.terminalAgentStateSnapshot("tmux").some((entry) => entry.paneId === "in-tmux"));
  feed("in-tmux", claudeBanner);
  await sleep(100);
  check("an old banner tmux paints again is not an agent", runtimeOf("in-tmux") === undefined);
  T.processes.set(3050, [{ pid: 3052, depth: 1, command: "ssh host" }]);
  feed("in-tmux", "$ ssh host");
  await sleep(2600);
  feed("in-tmux", claudeBanner);
  await sleep(4600);
  check("an agent on a machine reached from tmux is read off the screen", runtimeOf("in-tmux") === "claude");
  T.processes.set(1050, []);
  await sleep(2600);
  check("detaching clears the pane's tmux session", tmuxChanges.length === 3 && tmuxChanges.at(-1) === null);
  mod.syncTerminalNotifyPanes({ workspaceId: "tmux", panes: [] });
  mod.setTmuxPaneSink(null);

  T.processes.set(1010, []);
  await waitForState("p10", "done");
  check("recovered Codex clears when its process exits", !mod.terminalAgentStateSnapshot().some((chip) => chip.paneId === "p10"));
  T.processes.set(1010, [{ pid: 2020, depth: 1, command: "codex" }]);
  check("a later silent Codex launch is detected again", (await waitForState("p10", "idle")).runtime === "codex");

  const restoredPanes = ["claude", "codex", "grok"].map((runtime, index) => {
    const paneId = `restored-${runtime}`;
    const pid = 1100 + index;
    T.pids.set(paneId, pid);
    T.processes.set(pid, [{ pid: pid + 100, depth: 1, command: runtime }]);
    return { paneId, tabId: `tab-${runtime}`, excluded: false, runtimeHint: runtime };
  });
  mod.syncTerminalNotifyPanes({ workspaceId: "cold-start", panes: [
    ...restoredPanes,
    { paneId: "not-started", tabId: "missing", excluded: false, runtimeHint: "claude" },
    { paneId: "restored-banner", tabId: "banner", excluded: false, runtimeHint: "claude" },
  ] });
  check("a saved runtime hint does not count an agent before it starts",
    !mod.terminalAgentStateSnapshot("cold-start").some((entry) => entry.paneId === "not-started"));
  check("a pane is placed in its workspace before its agent reports a state",
    mod.terminalPanePlacement("not-started")?.workspaceId === "cold-start" &&
      mod.terminalPanePlacement("not-started")?.tabId === "missing");
  check("an unknown pane stays unplaced", mod.terminalPanePlacement("never-synced") === null);
  feed("restored-banner", "Claude Code v2.1.261\r\n");
  check("a restored idle banner publishes presence without a working turn",
    mod.terminalAgentStateSnapshot("cold-start").some((entry) => entry.paneId === "restored-banner" && entry.runtime === "claude"));
  for (const pane of restoredPanes) {
    const state = await waitForState(pane.paneId, "idle");
    check(`a silent restored ${pane.runtimeHint} is included in snapshots`, state.runtime === pane.runtimeHint);
  }
  T.processes.set(1101, []);
  await waitForState("restored-codex", "done");
  check("a restored agent leaves the census after it exits",
    !mod.terminalAgentStateSnapshot("cold-start").some((entry) => entry.paneId === "restored-codex"));

  for (const runtime of ["claude", "codex", "grok", "pi", "antigravity"]) {
    const paneId = "return-" + runtime;
    const registry = { workspaceId: "shell-return", panes: [{ paneId, tabId: paneId, runtimeHint: runtime }] };
    mod.syncTerminalNotifyPanes(registry);
    const cli = runtime === "antigravity" ? "agy" : runtime;
    feed(paneId, "\x1b]633;E;" + cli + "\x07");
    feed(paneId, "\x1b]633;");
    assert.ok(mod.activeTerminalAgentPaneIds().includes(paneId));
    feed(paneId, "A\x07% ");
    const done = T.chips.at(-1);
    check(runtime + " returns control to its shell", done.paneId === paneId && done.state === "done" && done.shellReturned);
    mod.syncTerminalNotifyPanes(registry);
    check(runtime + " stays out of the quit census after a late restore hint", !mod.activeTerminalAgentPaneIds().includes(paneId));
    feed(paneId, "\x1b]633;E;" + cli + "\x07");
    check(runtime + " can start again in that shell", mod.activeTerminalAgentPaneIds().includes(paneId));
  }
  mod.syncTerminalNotifyPanes({ workspaceId: "shell-return", panes: [] });

  T.dimensions = new Map([["p13", { cols: 100, rows: 20 }]]);
  feed("p13", "\x1b[2J\x1b[HOpenAI Codex (v0.154.0)\x1b[5;1H• Working (9m 21s • esc to interrupt)\x1b[6;10H⠁ ⠂ ⠄ ⠈ ⠐ ⠠ ⡀ ⢀\x1b[7;1H› Ask Codex to do anything\x1b[8;1Hgpt-6-astra high fast · ~/src");
  await waitForState("p13", "working");
  check("Codex 0.154 composer sparkles do not hide a working turn", mod.terminalAgentStateSnapshot().find((chip) => chip.paneId === "p13")?.state === "working");
  feed("p13", "\x1b[5;6Hking\x1b[5;16H2");
  await sleep(16_000);
  check("a rendered Codex busy footer survives partial repaints and long silence", mod.terminalAgentStateSnapshot().find((chip) => chip.paneId === "p13")?.state === "working");
  feed("p13", "\x1b[?1049h\x1b[2JTranscript view");
  feed("p13", "\x1b[?1049l");
  await sleep(1200);
  check("closing Codex transcript view does not clear the agent or its working state", mod.terminalAgentStateSnapshot().find((chip) => chip.paneId === "p13")?.state === "working");
  const beforeBackgroundWait = alertCount();
  feed("p13", "\x1b[5;1H\x1b[J• Waiting for background terminal (15m 35s • esc to interrupt)\r\n  └ npx playwright test tests/e2e/codex-session-restore.spec.ts\r\n› Ask Codex to do anything\r\ngpt-6-astra high fast · ~/src");
  await sleep(2500);
  check("Codex stays working while waiting for a background terminal", mod.terminalAgentStateSnapshot().find((chip) => chip.paneId === "p13")?.state === "working");
  check("a background terminal wait does not send completion", alertCount() === beforeBackgroundWait);
  for (const status of [
    "• Compacting context (24s • esc to interrupt)\r\n  └ Making room to continue.",
    "• Working (2m 31s • esc to interrupt)\r\n• Messages to be submitted after next tool call (press esc to interrupt and send immediately)\r\n  ↳ [Image #1] this should stay working",
  ]) {
    feed("p13", `\x1b[5;1H\x1b[J${status}\r\n\r\n› Ask Codex to do anything\r\ngpt-6-astra high fast · ~/src`);
    await sleep(2500);
    check("Codex stays working through compaction and queued message previews", mod.terminalAgentStateSnapshot().find((chip) => chip.paneId === "p13")?.state === "working");
    assert.equal(mod.terminalAgentSessionLive("p13").tool, status.includes("Compacting") ? "Compacting context" : null);
    check("compaction and queued messages do not send completion", alertCount() === beforeBackgroundWait);
  }
  feed("p13", "\x1b[6;1H\x1b[2K");
  feed("p13", "\x1b[5;1H\x1b[2K\x1b[7;1H\x1b[J› Explain this status\r\nWorking (9m 21s • esc to interrupt)\r\ngpt-6-astra high fast · ~/src");
  await waitForState("p13", "idle");
  check("a cleared busy footer and a quoted footer in the draft resolve to ready", mod.terminalAgentStateSnapshot().find((chip) => chip.paneId === "p13")?.state === "idle");
  feed("p13", "\x1b[5;1H• Working");
  await waitForState("p13", "working");
  check("a timer-free Codex shimmer updates the authoritative pane state", mod.terminalAgentStateSnapshot().find((chip) => chip.paneId === "p13")?.state === "working");
  feed("p13", "\x1b]9;Codex: turn completed\x07");
  await waitForState("p13", "idle");
  feed("p13", "\x1b[5;6Hking");
  await sleep(2200);
  check("explicit completion is not undone by a queued busy repaint", mod.terminalAgentStateSnapshot().find((chip) => chip.paneId === "p13")?.state === "idle");
  feed("p13", "\x1b[5;1H\x1b[J• Working (53s • esc to interrupt) · 2 background terminals running · /ps to view · /stop to close\r\n\r\n› Ask Codex to do anything\r\ngpt-6-astra high · ~/src");
  await waitForState("p13", "working");
  check("a fresh busy frame escapes the completion guard without an intermediate idle frame", mod.terminalAgentStateSnapshot().find((chip) => chip.paneId === "p13")?.state === "working");

  feed("p13", "\x1b[5;1H\x1b[2K");
  await sleep(1200);
  feed("p13", "\x1b[5;1H• Working (1s • esc to interrupt)");
  await waitForState("p13", "working");
  feed("p13", "\r\nYou've hit your usage limit\r\n");
  await waitForState("p13", "error");
  await sleep(2200);
  check("a failure is not overwritten by the retained busy frame", mod.terminalAgentStateSnapshot().find((chip) => chip.paneId === "p13")?.state === "error");

  // ── Heuristic panes: a redrawn "done" footer is not a finish ──
  // No hooks and no program status: the screen decides, and an idle frame
  // must hold before it counts (audit 2026-10-11: false "finished" alerts
  // came 1 to 3 ms before the spinner returned).
  T.activeContext = { workspaceId: "elsewhere", tabId: "elsewhere", paneId: null };
  mod.syncTerminalNotifyPanes({ workspaceId: "ws-heur", panes: [
    { paneId: "q1", tabId: "tq1", tabTitle: "No hooks", excluded: false },
  ] });
  feed("q1", "\x1b]633;E;claude\x07Claude Code v2.1.170\r\n");
  const beforeRedraw = alertCount();
  mod.noteTerminalUserInput("q1", "go\r");
  feed("q1", "✻ Pondering… (1s · ↓ 4 tokens)");
  await sleep(1700);
  for (let i = 0; i < 3; i++) {
    feed("q1", "\r\n✻ Baked for 11m 32s · done 12:00 PM\r\n> ");
    await sleep(40);
    feed("q1", `✻ Pondering… (${3 + i}s · ↓ 9 tokens)`);
    await sleep(600);
  }
  await sleep(1000);
  check("heuristic: a redrawn completion footer followed by the spinner is not a finish", alertCount() === beforeRedraw);
  feed("q1", "\r\n✻ Baked for 9s · done 12:01 PM\r\n> ");
  await sleep(1800);
  check("heuristic: an idle frame that holds finishes the turn once", alertCount() === beforeRedraw + 1);
  mod.noteTerminalUserInput("q1", "next question");
  mod.noteTerminalUserInput("q1", "\x1b[<65;3;4M");
  feed("q1", "✻ Pondering… (1s · ↓ 4 tokens)");
  await sleep(1700);
  feed("q1", "✻ Pondering… (3s · ↓ 4 tokens)");
  feed("q1", "\r\n✻ Baked for 3s · done 12:02 PM\r\n> ");
  await sleep(1800);
  check("heuristic: typing and scrolling without Enter arm no second alert", alertCount() === beforeRedraw + 1);
  mod.noteTerminalUserInput("q1", "go on\r");
  feed("q1", "✻ Pondering… (1s · ↓ 4 tokens)");
  await sleep(1700);
  feed("q1", "✻ Pondering… (3s · ↓ 4 tokens)");
  mod.noteTerminalUserInput("q1", "\x1b");
  feed("q1", "\r\n⎿  Interrupted · What should Claude do instead?\r\n✻ Worked for 3s · done 12:03 PM\r\n> ");
  await sleep(1800);
  check("heuristic: a turn the user interrupted is not announced", alertCount() === beforeRedraw + 1);

  // ── Codex: launching is not a turn; notify carries the answer ──
  mod.syncTerminalNotifyPanes({ workspaceId: "ws-codex", panes: [
    { paneId: "c1", tabId: "tc1", tabTitle: "Codex", excluded: false },
  ] });
  const beforeCodex = alertCount();
  mod.noteTerminalUserInput("c1", "codex\r");
  feed("c1", "│ >_ OpenAI Codex (v0.162.1)                          │\r\n");
  // A startup task runs with no user message (audit: "finished" 2s after launch).
  mod.noteTerminalHookEvent("c1", "CodexNotify", { type: "agent-turn-complete", "turn-id": "t0", "input-messages": [], "last-assistant-message": "Ready." });
  feed("c1", "\x1b]9;Codex: turn completed\x07");
  check("codex: the Enter that launched Codex arms nothing", alertCount() === beforeCodex);
  mod.noteTerminalUserInput("c1", "fix the flaky test\r");
  mod.noteTerminalHookEvent("c1", "CodexNotify", {
    type: "agent-turn-complete",
    "turn-id": "t1",
    "input-messages": ["fix the flaky test"],
    "last-assistant-message": "Fixed the race in **retry.ts**. All tests pass.",
  });
  check(
    "codex: notify finishes the turn with Codex's own message",
    alertCount() === beforeCodex + 1 &&
      T.alerts.at(-1).title === "Codex finished · Codex" &&
      T.alerts.at(-1).body.startsWith("Fixed the race in retry.ts. All tests pass."),
  );
  mod.noteTerminalHookEvent("c1", "CodexNotify", { type: "agent-turn-complete", "turn-id": "t1", "input-messages": ["fix the flaky test"], "last-assistant-message": "dup" });
  check("codex: the same turn id never alerts twice", alertCount() === beforeCodex + 1);
  // Once notify is known, an interrupted turn (working, then the composer
  // back with no completion) stays silent and the chip still settles.
  mod.noteTerminalUserInput("c1", "now refactor\r");
  feed("c1", "\x1b[2J\x1b[H• Working (1s • esc to interrupt)\x1b[3;1H› Ask Codex to do anything\x1b[4;1Hgpt-6-astra high · ~/src");
  await sleep(1700);
  feed("c1", "\x1b[1;1H• Working (3s • esc to interrupt)");
  mod.noteTerminalUserInput("c1", "\x1b");
  feed("c1", "\x1b[1;1H\x1b[J■ Conversation interrupted\r\n\r\n› Ask Codex to do anything\r\ngpt-6-astra high · ~/src");
  await waitForState("c1", "idle");
  await sleep(500);
  check("codex: an interrupted turn with notify active is not announced", alertCount() === beforeCodex + 1);
  // A notify for a turn Studio did not see start (typed from the phone)
  // still names the user's input, so it is announced.
  mod.noteTerminalHookEvent("c1", "CodexNotify", { type: "agent-turn-complete", "turn-id": "t3", "input-messages": ["from the phone"], "last-assistant-message": "Done from afar." });
  check("codex: a completion that names user input is announced without a local Enter", alertCount() === beforeCodex + 2);

  mod.syncTerminalNotifyPanes({ workspaceId: "ws-reopen", panes: [
    { paneId: "reopen", tabId: "reopen-tab", excluded: false, runtimeHint: "codex" },
  ] });
  feed("reopen", "OpenAI Codex (v0.153.4)\r\n");
  const beforeReopen = alertCount();
  for (const reply of ["\x1b[1;1R", "\x1b[?1;1R", "\x1b[?1;2c", "\x1b[>0;276;0c",
    "\x1b[0n", "\x1b[8;40;120t", "\x1b[?2004;1$y", "\x1b]10;rgb:ffff/ffff/ffff\x1b\\",
    "\x1bP1$r0m\x1b\\", "\x1b[I", "\x1b[O", "\x1b[1;1R\x1b[?1;2c"]) {
    mod.noteTerminalUserInput("reopen", reply);
    feed("reopen", "\x1b]9;Codex: restored previous response\x07");
  }
  check("terminal replies during restore cannot arm a completion notification", alertCount() === beforeReopen);
  mod.noteTerminalUserInput("reopen", "\x1b[1;1Rwrite tests\r");
  feed("reopen", "\x1b]9;Codex: new prompt completed\x07");
  check("real input mixed with a terminal reply still arms completion", alertCount() === beforeReopen + 1);

  // ── Review fixes: turn boundaries the first pass got wrong ──
  mod.syncTerminalNotifyPanes({ workspaceId: "ws-review", panes: [
    { paneId: "r-stale", tabId: "tr1", tabTitle: "Stale", excluded: false },
    { paneId: "r-sub", tabId: "tr2", tabTitle: "Subagents", excluded: false },
    { paneId: "r-esc", tabId: "tr3", tabTitle: "Codex esc", excluded: false },
    { paneId: "r-menu", tabId: "tr4", tabTitle: "Menu esc", excluded: false },
    { paneId: "r-appr", tabId: "tr5", tabTitle: "Approvals", excluded: false },
    { paneId: "r-feed", tabId: "tr6", tabTitle: "Codex feed", excluded: false },
    { paneId: "r-feed-auto", tabId: "tr7", tabTitle: "Codex feed auto", excluded: false },
    { paneId: "r-origin", tabId: "tr-origin", tabTitle: "Codex origin", excluded: false },
    { paneId: "r-written", tabId: "tr-written", tabTitle: "Codex written", excluded: false },
    { paneId: "r-feed-empty", tabId: "tr8", tabTitle: "Codex feed empty", excluded: false },
    { paneId: "r-feed-slash", tabId: "tr9", tabTitle: "Codex feed slash", excluded: false },
  ] });
  const beforeReview = alertCount();
  // A submit that starts no work (an empty prompt, a local slash command)
  // must not become the start the next real turn is timed from.
  feed("r-stale", "\x1b]633;E;codex\x07│ >_ OpenAI Codex (v0.162.1)                          │\r\n");
  mod.noteTerminalUserInput("r-stale", "/status\r");
  const staleTurnAt = Date.now();

  // Subagents and a nested `codex exec` run the notify program with the
  // pane's environment; only the thread the pane's Codex holds is the user's.
  T.sessions = new Map([["r-sub", { paneId: "r-sub", runtime: "codex", active: true, sessionId: "01a12861-503e-7960-a93d-f2a3b3176eec" }]]);
  const leadReports = [];
  const stopLeadReports = mod.onTerminalAgentReport((event) => {
    if (event.paneId === "r-sub" && event.kind === "report") leadReports.push(event);
  });
  feed("r-sub", "\x1b]633;E;codex\x07│ >_ OpenAI Codex (v0.162.1)                          │\r\n");
  mod.noteTerminalUserInput("r-sub", "split the work across agents\r");
  mod.noteTerminalHookEvent("r-sub", "CodexNotify", {
    type: "agent-turn-complete",
    "thread-id": "01a1286b-bac3-7ba0-9d5b-ea5768dcc4db",
    "turn-id": "sub-1",
    "input-messages": ["Review the parser module"],
    "last-assistant-message": "Subagent: parser reviewed.",
  });
  check("codex: a subagent thread's completion does not finish the user's turn", alertCount() === beforeReview);
  mod.noteTerminalHookEvent("r-sub", "CodexNotify", {
    type: "agent-turn-complete",
    "thread-id": "01A12861-503E-7960-A93D-F2A3B3176EEC",
    "turn-id": "lead-1",
    "input-messages": ["split the work across agents"],
    "last-assistant-message": "Both agents finished; the parser is fixed.",
  });
  stopLeadReports();
  check("catch-up feed, Codex: only the typed lead turn enters its registered session",
    leadReports.length === 1 && leadReports[0].sessionId === T.sessions.get("r-sub").sessionId &&
    leadReports[0].runtime === "codex" && leadReports[0].typed && leadReports[0].prompt === "split the work across agents");
  check(
    "codex: the lead thread's completion finishes the turn once",
    alertCount() === beforeReview + 1 && /Both agents finished/.test(T.alerts.at(-1).body),
  );

  // Codex read from the screen, with no structured source: Esc during the
  // turn stops it, and stays silent like the heuristic Claude path.
  T.dimensions.set("r-esc", { cols: 100, rows: 20 });
  feed("r-esc", "\x1b]633;E;codex\x07│ >_ OpenAI Codex (v0.162.1)                          │\r\n");
  mod.noteTerminalUserInput("r-esc", "rename the module\r");
  feed("r-esc", "\x1b[2J\x1b[H• Working (1s • esc to interrupt)\x1b[3;1H› Ask Codex to do anything\x1b[4;1Hgpt-6-astra high · ~/src");
  // The screen is sampled once a second; keep the footer up long enough for
  // the samples to span a real turn.
  await sleep(3700);
  feed("r-esc", "\x1b[1;1H• Working (3s • esc to interrupt)");
  mod.noteTerminalUserInput("r-esc", "\x1b");
  feed("r-esc", "\x1b[1;1H\x1b[J■ Conversation interrupted\r\n\r\n› Ask Codex to do anything\r\ngpt-6-astra high · ~/src");
  await waitForState("r-esc", "idle");
  await sleep(500);
  check("codex screen: a turn stopped with Esc is not announced", alertCount() === beforeReview + 1);
  // The next turn starts after that Esc, so it is not an interrupted one.
  mod.noteTerminalUserInput("r-esc", "try again\r");
  feed("r-esc", "\x1b[2J\x1b[H• Working (1s • esc to interrupt)\x1b[3;1H› Ask Codex to do anything\x1b[4;1Hgpt-6-astra high · ~/src");
  await sleep(2700);
  feed("r-esc", "\x1b[1;1H• Working (3s • esc to interrupt)");
  feed("r-esc", "\x1b[1;1H\x1b[J• Renamed the module.\r\n\r\n› Ask Codex to do anything\r\ngpt-6-astra high · ~/src");
  await waitForState("r-esc", "idle");
  await sleep(500);
  check("codex screen: an Esc from the previous turn does not silence the next one", alertCount() === beforeReview + 2);

  // Hooks: an Esc that only closed a menu is followed by a real Stop, which
  // can land after the idle frame.
  const menuSession = { session_id: "44444444-menu" };
  feed("r-menu", "\x1b]633;E;claude\x07Claude Code v2.1.296\r\n");
  mod.noteTerminalUserInput("r-menu", "summarize the diff\r");
  mod.noteTerminalHookEvent("r-menu", "UserPromptSubmit", { ...menuSession, prompt: "summarize the diff" });
  feed("r-menu", "✻ Pondering… (2s · ↓ 10 tokens)");
  mod.noteTerminalUserInput("r-menu", "\x1b");
  feed("r-menu", "\r\n✻ Worked for 4s · done 2:10 PM\r\n> ");
  mod.noteTerminalHookEvent("r-menu", "Stop", { ...menuSession, last_assistant_message: "The diff renames two files." });
  await sleep(1100);
  check(
    "hooks: a Stop after an Esc and an idle frame still finishes the turn",
    alertCount() === beforeReview + 3 && /renames two files/.test(T.alerts.at(-1).body),
  );

  // The Catch-up panel's feed for Codex. The session file reports a turn
  // without naming the user's input, and it can come before notify does (or
  // be the only source). A turn the user opened by submitting in the pane is
  // still their answer, reported before that turn's own report.
  const codexFeed = [];
  const stopCodexFeed = mod.onTerminalAgentReport((event) => {
    if (/^r-feed/.test(event.paneId)) codexFeed.push(`${event.paneId}:${event.kind}`);
  });
  // An Enter with nothing typed is no message.
  feed("r-feed-empty", "\x1b]633;E;codex\x07│ >_ OpenAI Codex (v0.162.1)                          │\r\n");
  mod.noteTerminalUserInput("r-feed-empty", "\r");
  check("catch-up feed, Codex: an Enter with nothing typed answers nothing", codexFeed.join() === "");
  // A slash command goes to Codex, not to the agent; typed text after it does.
  feed("r-feed-slash", "\x1b]633;E;codex\x07│ >_ OpenAI Codex (v0.162.1)                          │\r\n");
  for (const key of ["/", "s", "t", "a", "t", "u", "s"]) mod.noteTerminalUserInput("r-feed-slash", key);
  mod.noteTerminalUserInput("r-feed-slash", "\r");
  check("catch-up feed, Codex: a slash command is no message to the agent", codexFeed.join() === "");
  feed("r-feed", "\x1b]633;E;codex\x07│ >_ OpenAI Codex (v0.162.1)                          │\r\n");
  const codexOrigin = [];
  const stopCodexOrigin = mod.onTerminalAgentReport((event) => codexOrigin.push(event.fromAgent === true));
  feed("r-origin", "\x1b]633;E;codex\x07│ >_ OpenAI Codex (v0.162.1)                          │\r\n");
  mod.noteTerminalUserInput("r-origin", undefined, "The builder is done.");
  stopCodexOrigin();
  check("catch-up feed, Codex: another session's message is marked so", codexOrigin.join() === "true");
  // Text an agent writes into a pane started with a brief (terminal.write)
  // opens no turn here: notify names it, as the last of the whole
  // conversation's messages, each cut to 200 characters.
  feed("r-written", "\x1b]633;E;codex\x07│ >_ OpenAI Codex (v0.162.1)                          │\r\n");
  const history = [];
  const writtenTurn = async (message) => {
    const heard = [];
    const stop = mod.onTerminalAgentReport((event) => heard.push(`${event.kind}:${event.fromAgent === true}`));
    history.push(message.slice(0, 200));
    mod.noteTerminalHookEvent("r-written", "CodexNotify", {
      type: "agent-turn-complete",
      "turn-id": `written-${history.length}`,
      "input-messages": [...history],
      "last-assistant-message": `Answer ${history.length}.`,
    });
    stop();
    // Past the window in which a second completion is the same turn's.
    await sleep(5100);
    return heard.join();
  };
  await writtenTurn("the brief");
  const written = `The builder is done.\n${"Its notes follow. ".repeat(20)}`;
  mod.noteTerminalAgentPrompt("r-written", "Short note.");
  check("catch-up feed, Codex: text an agent wrote into the pane is marked so", (await writtenTurn("Short note.")) === "prompt:true,report:false");
  mod.noteTerminalAgentPrompt("r-written", written);
  check("catch-up feed, Codex: so is a long one, which notify cuts", (await writtenTurn(written)) === "prompt:true,report:false");
  check("catch-up feed, Codex: the same words again, not written by an agent, are the user's", (await writtenTurn(written)) === "prompt:false,report:false");
  // An agent's answer to a dialog becomes no prompt.
  feed("r-written", "\x1b]0;[ ! ] Action Required\x07\x1b]9;Approval requested: npm test\x07");
  mod.noteTerminalAgentPrompt("r-written", "1");
  feed("r-written", "\x1b]0;codex\x07");
  check("catch-up feed, Codex: an agent's answer to a dialog does not claim the user's same word later", (await writtenTurn("1")) === "prompt:false,report:false");
  mod.noteTerminalUserInput("r-feed", "yes, open it\r");
  check("catch-up feed, Codex: a message sent at the prompt answers at once, before the turn ends", codexFeed.join() === "r-feed:prompt");
  mod.noteTerminalHookEvent("r-feed", "CodexNotify", {
    type: "agent-turn-complete",
    "turn-id": "feed-1",
    "last-assistant-message": "Opened the pull request.",
  });
  // The same turn from the other source, now naming the input: already taken.
  mod.noteTerminalHookEvent("r-feed", "CodexNotify", {
    type: "agent-turn-complete",
    "turn-id": "feed-1",
    "input-messages": ["yes, open it"],
    "last-assistant-message": "Opened the pull request.",
  });
  check(
    "catch-up feed, Codex: a completion that names no input still reports the pane's submit, once, first",
    codexFeed.join() === "r-feed:prompt,r-feed:report",
  );
  // A turn nobody submitted in the pane answers nothing: its report only.
  feed("r-feed-auto", "\x1b]633;E;codex\x07│ >_ OpenAI Codex (v0.162.1)                          │\r\n");
  mod.noteTerminalHookEvent("r-feed-auto", "CodexNotify", {
    type: "agent-turn-complete",
    "turn-id": "feed-auto-1",
    "last-assistant-message": "Background check finished.",
  });
  stopCodexFeed();
  check(
    "catch-up feed, Codex: a turn with no submit in the pane is a report, no prompt",
    codexFeed.join() === "r-feed:prompt,r-feed:report,r-feed-auto:report",
  );

  // Codex's own desktop notifications name approvals, plans and questions.
  // Before any structured signal exists they are a prompt, never a finish.
  const beforeApproval = alertCount();
  feed("r-appr", "\x1b]633;E;codex\x07│ >_ OpenAI Codex (v0.162.1)                          │\r\n");
  mod.noteTerminalUserInput("r-appr", "run the tests\r");
  feed("r-appr", "\x1b]0;[ ! ] Action Required\x07\x1b]9;Approval requested: npm test\x07");
  check(
    "codex: an approval notification is a prompt, alerted once",
    alertCount() === beforeApproval + 1 && T.alerts.at(-1).kind === "blocked" && /npm test/.test(T.alerts.at(-1).body),
  );
  mod.noteTerminalUserInput("r-appr", "y");
  feed("r-appr", "\x1b]0;codex\x07");
  feed("r-appr", "\x1b]9;Codex wants to edit src/app.ts\x07");
  check("codex: a later edit approval in the same turn alerts again", alertCount() === beforeApproval + 2 && T.alerts.at(-1).kind === "blocked");
  mod.noteTerminalUserInput("r-appr", "y");
  feed("r-appr", "\x1b]9;Codex: tests pass\x07");
  check("codex: the turn then finishes", alertCount() === beforeApproval + 3 && T.alerts.at(-1).kind === "complete");

  const waitLeft = staleTurnAt + 10_500 - Date.now();
  if (waitLeft > 0) await sleep(waitLeft);
  mod.noteTerminalUserInput("r-stale", "fix the build\r");
  mod.noteTerminalHookEvent("r-stale", "CodexNotify", {
    type: "agent-turn-complete",
    "turn-id": "stale-1",
    "input-messages": ["fix the build"],
    "last-assistant-message": "The build is green.",
  });
  check(
    "a turn is timed from the submit that started work, not an earlier no-op submit",
    alertCount() === beforeApproval + 4 && /build is green/.test(T.alerts.at(-1).body) && !/took/.test(T.alerts.at(-1).body),
  );

  // A prompt on the command line starts no turn Codara sees, so Codex's own
  // report opens and ends it. A session waiting hears the whole answer.
  mod.syncTerminalNotifyPanes({ workspaceId: "ws-cli-prompt", panes: [
    { paneId: "c-cli", tabId: "tc-cli", tabTitle: "Codex", excluded: false },
  ] });
  const turnEnds = [];
  const stopHearing = mod.onTerminalAgentTurnEnded((event) => turnEnds.push(event));
  feed("c-cli", "\x1b]633;E;codex\x07│ >_ OpenAI Codex (v0.162.1)                          │\r\n");
  const fullAnswer = "The whole answer, line by line. ".repeat(40);
  mod.noteTerminalHookEvent("c-cli", "CodexNotify", {
    type: "agent-turn-complete",
    "turn-id": "cli-1",
    "input-messages": ["the brief"],
    "last-assistant-message": fullAnswer,
  });
  check("codex: a command-line prompt's turn reports its whole final message", turnEnds.at(-1)?.message === fullAnswer);
  stopHearing();

  // A Codex session another agent started (codara_session_start), wired as
  // agent-socket.ts wires it: its status comes from this notifier, and Codex's
  // notify program is what ends each turn. Without notify it would read
  // "starting" forever, since a prompt on the command line submits nothing.
  const sessionsOut = path.join(os.tmpdir(), "spark-tan-test", "agent-sessions.cjs");
  await esbuild.build({
    stdin: {
      resolveDir: ROOT,
      contents: 'export * from "./src/main/agent-sessions"; export * from "./src/main/agent-session-launch";',
    },
    bundle: true,
    platform: "node",
    format: "cjs",
    outfile: sessionsOut,
    external: ["electron"],
    alias: { "@shared": SHARED_DIR },
    logLevel: "silent",
  });
  const { AgentSessions, agentSessionCommand, agentSessionMessageRefusal, sessionControlRefusal } = require(sessionsOut);
  const sessionsDir = fs.mkdtempSync(path.join(os.tmpdir(), "spark-tan-sessions-"));
  const store = new AgentSessions({ dir: sessionsDir, live: (paneId) => mod.terminalAgentSessionLive(paneId), bootAt: Date.now() - 1 });
  await store.load();
  const stopStore = mod.onTerminalAgentTurnEnded((event) => store.noteTurnEnd(event));
  const stopStarts = mod.onTerminalAgentTurnStarted((...turn) => store.noteTurnStart(...turn));
  mod.syncTerminalNotifyPanes({ workspaceId: "ws-session", panes: [
    { paneId: "c-session", tabId: "tc-session", tabTitle: "Codex", excluded: false },
  ] });
  const startedAt = Date.now();
  const sessionRecord = {
    id: "as-codex-1", runtime: "codex", model: null, effort: null, title: "Brief", paneId: "c-session", tabId: "tc-session",
    workspaceId: "ws-session", workspaceName: "Session", cwd: "/w", branch: null, callerWorkspaceId: "ws-caller",
    ownerProcess: null, startedAt, promptAt: startedAt, turnEndedAt: null, failure: null, finalMessage: null, closedAt: null,
  };
  await store.add(sessionRecord);
  const sessionView = () => store.view(store.get("as-codex-1"));
  check("codex session: reads starting before Codex shows up", sessionView().status === "starting");
  feed("c-session", "\x1b]633;E;codex\x07│ >_ OpenAI Codex (v0.163.0)                          │\r\n");
  await sleep(200);
  check("codex session: still starting at its banner, not finished", sessionView().status === "starting");
  mod.noteTerminalHookEvent("c-session", "CodexNotify", {
    type: "agent-turn-complete",
    "turn-id": "s-1",
    "input-messages": ["the brief"],
    "last-assistant-message": "Shipped it. PR is open.",
  });
  await sleep(50);
  check(
    "codex session: notify finishes it with Codex's own final message",
    sessionView().status === "finished" && sessionView().finalMessage === "Shipped it. PR is open.",
  );
  // A follow-up (codara_session_message) types into the pane and submits it.
  await sleep(1_000);
  store.notePrompt("as-codex-1");
  mod.noteTerminalUserInput("c-session", undefined, "now add a test", sessionRecord.promptAt);
  await sleep(50);
  check("codex session: a follow-up reads working, and its earlier answer is gone", sessionView().status === "working" && sessionView().finalMessage === null);
  mod.noteTerminalHookEvent("c-session", "CodexNotify", {
    type: "agent-turn-complete",
    "turn-id": "s-2",
    "input-messages": ["now add a test"],
    "last-assistant-message": "Added the test.",
  });
  await sleep(50);
  check(
    "codex session: the follow-up's notify finishes it with the new message",
    sessionView().status === "finished" && sessionView().finalMessage === "Added the test.",
  );
  mod.noteTerminalUserInput("c-session", "\r");
  assert.equal(sessionRecord.finalMessage, "Added the test.", "an empty Enter keeps the recorded answer");
  await sleep(11_000);
  const outsideInputAt = mod.terminalAgentOutsideInputAt("c-session");
  mod.noteTerminalUserInput("c-session", undefined, "Studio inbox: read it", undefined, true);
  check("codex session: a Studio notice runs as a turn", sessionView().status === "working");
  mod.noteTerminalHookEvent("c-session", "CodexNotify", {
    type: "agent-turn-complete", "turn-id": "s-notice", "input-messages": ["Studio inbox: read it"], "last-assistant-message": "Read it.",
  });
  await sleep(50);
  check("codex session: the answer survives a Studio notice", sessionView().status === "finished" && sessionView().finalMessage === "Added the test." && !sessionRecord.externalTurn);
  check("codex session: a Studio notice is no outside input", mod.terminalAgentOutsideInputAt("c-session") === outsideInputAt);
  // Codex shows no work, the notice's turn is closed, and its completion comes late.
  await sleep(1_000);
  mod.noteTerminalUserInput("c-session", undefined, "Studio inbox: read it", undefined, true);
  await sleep(13_000);
  check("codex session: a notice that started no work is closed", !mod.terminalAgentSessionLive("c-session").turnActive);
  mod.noteTerminalHookEvent("c-session", "CodexNotify", {
    type: "agent-turn-complete", "turn-id": "s-late", "input-messages": ["Studio inbox: read it"], "last-assistant-message": "Read it late.",
  });
  await sleep(50);
  check("codex session: a late completion of a notice keeps the answer", sessionView().finalMessage === "Added the test." && !sessionRecord.externalTurn);
  await sleep(11_000);
  mod.noteTerminalUserInput("c-session", "private turn\r");
  assert.equal(sessionRecord.finalMessage, null, "an independent prompt supersedes the prior answer");
  mod.noteTerminalHookEvent("c-session", "CodexNotify", {
    type: "agent-turn-complete", "turn-id": "s-3", "input-messages": ["private turn"], "last-assistant-message": "private",
  });
  await sleep(50);
  assert.equal(sessionView().finalMessage, null, "a private turn cannot supply the delegated result");

  // The user approves a permission prompt in a session's tab with Enter: the
  // turn stays the parent's to interrupt, until the user sends a message.
  mod.syncTerminalNotifyPanes({ workspaceId: "ws-session", panes: [
    { paneId: "c-session", tabId: "tc-session", tabTitle: "Codex", excluded: false },
    { paneId: "cl-session", tabId: "tcl-session", tabTitle: "Claude", excluded: false },
  ] });
  const approval = { session_id: "approved", cwd: "/w" };
  const approvedRecord = { ...sessionRecord, id: "as-approved", runtime: "claude", nativeSessionId: "approved", paneId: "cl-session", promptAt: Date.now(), turnEndedAt: null, externalTurn: false };
  await store.add(approvedRecord);
  const interruptRefusal = () => {
    const evidence = mod.terminalAgentHibernationEvidence("cl-session");
    return sessionControlRefusal("interrupt", approvedRecord, evidence.state === "blocked" ? "needs_you" : evidence.state, { ...evidence, attached: true });
  };
  feed("cl-session", "\x1b]633;E;claude\x07Claude Code v2.1.296\r\n");
  mod.noteTerminalHookEvent("cl-session", "SessionStart", approval);
  mod.noteTerminalUserInput("cl-session", undefined, "the brief", approvedRecord.promptAt);
  mod.noteTerminalHookEvent("cl-session", "UserPromptSubmit", { ...approval, prompt: "the brief" });
  mod.noteTerminalHookEvent("cl-session", "PreToolUse", { ...approval, tool_name: "Bash", tool_input: { command: "git push" } });
  check("session interrupt: allowed while the turn runs", interruptRefusal() === null);
  mod.noteTerminalHookEvent("cl-session", "Notification", { ...approval, notification_type: "permission_prompt", message: "Claude needs your permission" });
  check("session interrupt: refused at a permission prompt", /waiting for the user/.test(interruptRefusal()));
  await sleep(20);
  mod.noteTerminalUserInput("cl-session", "\r");
  mod.noteTerminalHookEvent("cl-session", "PostToolUse", { ...approval, tool_name: "Bash" });
  check("session interrupt: allowed again once the user approved with Enter", interruptRefusal() === null);
  mod.noteTerminalUserInput("cl-session", "also do this\r");
  check("session interrupt: refused after the user's own message", /took over this tab/.test(interruptRefusal()));

  // Claude reports each prompt by a hook too. Studio's notice, typed or left
  // in the mailbox, keeps the answer; another agent's prompt supersedes it.
  mod.noteTerminalHookEvent("cl-session", "Stop", { ...approval, last_assistant_message: "Pushed." });
  await sleep(1_100);
  const steered = store.view(approvedRecord);
  check("session close: steering during a delegated turn keeps the tab and reply private",
    steered.status === "finished" && steered.finalMessage === null &&
    /took over this tab/.test(sessionControlRefusal("close", approvedRecord, steered.status,
      { ...mod.terminalAgentHibernationEvidence("cl-session"), attached: true })));
  const noticedRecord = { ...approvedRecord, id: "as-noticed", startedAt: Date.now(), promptAt: Date.now(), turnEndedAt: null, finalMessage: null, externalTurn: false };
  await store.add(noticedRecord);
  mod.noteTerminalUserInput("cl-session", undefined, "push the update", noticedRecord.promptAt);
  mod.noteTerminalHookEvent("cl-session", "UserPromptSubmit", { ...approval, prompt: "push the update" });
  mod.noteTerminalHookEvent("cl-session", "Stop", { ...approval, last_assistant_message: "Pushed." });
  check("claude session: completion is still pending when the notice arrives", mod.terminalAgentHibernationEvidence("cl-session").pendingDone);
  const notice = "[From Codara Studio, not typed by you] CI failed";
  const claudeTurn = async (prompt) => {
    mod.noteTerminalHookEvent("cl-session", "UserPromptSubmit", { ...approval, prompt });
    mod.noteTerminalHookEvent("cl-session", "Stop", { ...approval, last_assistant_message: "Noted." });
    await sleep(1_100);
  };
  const kept = () => store.view(noticedRecord).finalMessage === "Pushed." && !noticedRecord.externalTurn;
  await sleep(20);
  mod.noteTerminalUserInput("cl-session", undefined, notice, undefined, true);
  await claudeTurn(notice);
  check("claude session: the answer survives a typed Studio notice", kept());
  // The hook can come after the turn its submit opened has closed.
  mod.noteTerminalAgentPrompt("cl-session", notice, true);
  await claudeTurn(notice);
  check("claude session: a late prompt hook of a Studio notice keeps the answer", kept());
  await claudeTurn('<task-notification></task-notification>Stop hook blocking error from command "FileChanged": Message from Codara Studio, the app this terminal runs in (the user did not type it): CI failed');
  check("claude session: the answer survives a Studio mailbox message", kept());
  mod.noteTerminalAgentPrompt("cl-session", "relayed task");
  await claudeTurn("relayed task");
  check("claude session: another agent's prompt still supersedes it", noticedRecord.externalTurn === true && noticedRecord.finalMessage === null);
  // The user steers a turn Studio opened: no prompt hook follows, and the tab
  // is no longer the starter's to close.
  const steeredRecord = { ...noticedRecord, id: "as-steered", promptAt: Date.now(), turnEndedAt: Date.now(), finalMessage: "Pushed.", externalTurn: false };
  await store.add(steeredRecord);
  const closeRefusal = () => sessionControlRefusal("close", steeredRecord, store.view(steeredRecord).status, { ...mod.terminalAgentHibernationEvidence("cl-session"), attached: true });
  await sleep(20);
  mod.noteTerminalUserInput("cl-session", undefined, notice, undefined, true);
  mod.noteTerminalHookEvent("cl-session", "UserPromptSubmit", { ...approval, prompt: notice });
  mod.noteTerminalUserInput("cl-session", "\r");
  check("claude session: an empty Enter in a Studio turn takes nothing over", !steeredRecord.externalTurn);
  mod.noteTerminalUserInput("cl-session", "also do this\r");
  mod.noteTerminalHookEvent("cl-session", "Stop", { ...approval, last_assistant_message: "Did both." });
  await sleep(1_100);
  check("claude session: close is refused after the user's message in a Studio turn", store.view(steeredRecord).status === "finished" && /took over this tab/.test(closeRefusal()));
  stopStarts();

  // A Codex pane at its prompt after Enters that started no Codex turn (the
  // replayed notifier log of a relay refused as "working": Codex with program
  // status, three Enters, no work, minutes at the prompt). The relay reads the
  // pane as session-relay/index.ts busy() does, session.message through the
  // session store, the session list through the activity snapshot.
  const relayRefusal = (paneId) => {
    const live = mod.terminalAgentSessionLive(paneId);
    const evidence = mod.terminalAgentHibernationEvidence(paneId);
    const working = live.turnActive || ["launching", "working", "background", "stalled"].includes(live.state);
    return agentSessionMessageRefusal({
      status: live.state === "blocked" ? "needs_you" : working ? "working" : "finished",
      runtime: evidence?.runtime ?? live.runtime,
      running: true,
      lastUserInputAt: evidence?.lastUserInputAt ?? 0,
      lastSubmitAt: evidence?.lastSubmitAt ?? 0,
      now: Date.now(),
    });
  };
  const listedState = (paneId) => mod.terminalAgentActivitySnapshot().find((entry) => entry.paneId === paneId)?.state;
  mod.syncTerminalNotifyPanes({ workspaceId: "ws-session", panes: [
    { paneId: "c-session", tabId: "tc-session", tabTitle: "Codex", excluded: false },
    { paneId: "c-prompt", tabId: "tc-prompt", tabTitle: "Codex", excluded: false },
  ] });
  feed("c-prompt", "\x1b]633;E;codex\x07│ >_ OpenAI Codex (v0.163.0)                          │\r\n");
  feed("c-prompt", "\x1b]7501;state=idle:app=codex\x1b\\");
  feed("c-prompt", "\x1b]7501;state=working:app=codex\x1b\\");
  await sleep(2_000);
  feed("c-prompt", "\x1b]7501;state=idle:app=codex\x1b\\");
  await sleep(5_000);
  const promptRecord = {
    ...sessionRecord, id: "as-codex-2", paneId: "c-prompt", tabId: "tc-prompt",
    startedAt: Date.now() - 60_000, promptAt: Date.now() - 60_000, turnEndedAt: Date.now() - 30_000,
  };
  await store.add(promptRecord);
  const beforeEnters = alertCount();
  for (const _ of [1, 2, 3]) {
    mod.noteTerminalUserInput("c-prompt", "\r");
    feed("c-prompt", "\x1b]7501;state=idle:app=codex\x1b\\");
    await sleep(1_300);
  }
  check("codex prompt: the session list reads it idle after the Enters", listedState("c-prompt") === "idle");
  check("codex prompt: a relay right after an Enter still waits for Codex to start", /it is working/.test(relayRefusal("c-prompt") ?? ""));
  await sleep(10_000);
  check("codex prompt: Enters that started no Codex turn leave no turn open", mod.terminalAgentSessionLive("c-prompt").turnActive === false);
  check("codex prompt: a relayed message is no longer refused as working", relayRefusal("c-prompt") === null);
  check("codex prompt: session.message reads it at rest", store.state(store.get("as-codex-2")).status === "finished");
  check("codex prompt: the session list still reads it idle", listedState("c-prompt") === "idle");
  check("codex prompt: closing the unstarted turn alerts nobody", alertCount() === beforeEnters);
  // A submit Codex does take is a turn until Codex ends it, however long.
  mod.noteTerminalUserInput("c-prompt", "refactor the parser\r");
  feed("c-prompt", "\x1b]7501;state=working:app=codex\x1b\\");
  await sleep(11_000);
  check("codex prompt: a relay is refused while Codex works on a turn", /it is working/.test(relayRefusal("c-prompt") ?? ""));
  check("codex prompt: session.message is refused too", store.state(store.get("as-codex-2")).status === "working");
  mod.noteTerminalHookEvent("c-prompt", "CodexNotify", {
    type: "agent-turn-complete",
    "turn-id": "p-1",
    "input-messages": ["refactor the parser"],
    "last-assistant-message": "Refactored the parser.",
  });
  feed("c-prompt", "\x1b]7501;state=idle:app=codex\x1b\\");
  await sleep(50);
  check("codex prompt: that turn's end is announced", alertCount() === beforeEnters + 1 && /Refactored the parser/.test(T.alerts.at(-1).body));
  check("codex prompt: and the pane takes relayed messages again", relayRefusal("c-prompt") === null);
  // Codex worked and is back at its prompt, but its own end has not come:
  // the turn is still Codex's, however long notify takes.
  mod.noteTerminalUserInput("c-prompt", "and add a test\r");
  feed("c-prompt", "\x1b]7501;state=working:app=codex\x1b\\");
  await sleep(2_000);
  feed("c-prompt", "\x1b]7501;state=idle:app=codex\x1b\\");
  await sleep(12_000);
  check("codex prompt: a turn that worked stays open at the prompt until Codex ends it", /it is working/.test(relayRefusal("c-prompt") ?? ""));
  mod.noteTerminalHookEvent("c-prompt", "CodexNotify", {
    type: "agent-turn-complete", "turn-id": "p-2", "input-messages": ["and add a test"], "last-assistant-message": "Added a test.",
  });
  check("codex prompt: and its end is announced once", alertCount() === beforeEnters + 2 && /Added a test/.test(T.alerts.at(-1).body));
  // A submit whose work nothing here saw start: once closed, Codex's own
  // completion naming the input still announces it.
  mod.noteTerminalUserInput("c-prompt", "check the docs\r");
  await sleep(11_000);
  check("codex prompt: an unseen start is closed after the wait", mod.terminalAgentSessionLive("c-prompt").turnActive === false);
  mod.noteTerminalHookEvent("c-prompt", "CodexNotify", {
    type: "agent-turn-complete", "turn-id": "p-3", "input-messages": ["check the docs"], "last-assistant-message": "The docs are current.",
  });
  check("codex prompt: a completion right after the close is still announced", alertCount() === beforeEnters + 3 && /The docs are current/.test(T.alerts.at(-1).body));
  for (const [runtime, banner, working] of [
    ["grok", "Grok Build", "Responding…"],
    ["pi", "Pi can explain its own features", "── ⠋ Working ───"],
    ["antigravity", "Antigravity CLI", "esc to interrupt"],
  ]) {
    const paneId = "delegate-" + runtime;
    const id = "as-" + runtime;
    const command = agentSessionCommand({
      runtime, model: null, effort: null, codexTrust: null,
      briefPath: "/tmp/example/agent-session-briefs/as-00000000-0000-4000-8000-000000000001.md",
    });
    (T.startupCommands ??= new Map()).set(paneId, command);
    if (runtime === "antigravity") {
      // Screen text cannot prove an Antigravity launch. Supply the process
      // evidence the notifier requires, without starting a real program.
      T.pids.set(paneId, 1750);
      T.processes.set(1750, [{ pid: 1751, depth: 1, command: "agy" }]);
    }
    mod.syncTerminalNotifyPanes({ workspaceId: paneId, panes: [{ paneId, tabId: id, tabTitle: runtime, excluded: false }] });
    const rec = { ...sessionRecord, id, paneId, runtime, startedAt: Date.now(), promptAt: Date.now(), turnEndedAt: null, finalMessage: null };
    await store.add(rec);
    feed(paneId, banner + "\r\n");
    if (runtime === "antigravity") await waitForState(paneId, "idle");
    check(runtime + " delegation: a banner alone is not a turn", store.view(rec).status === "starting");
    feed(paneId, working + "\r\n");
    check(runtime + " delegation: a prompt passed in argv arms the first turn", mod.terminalAgentSessionLive(paneId).turnActive);
    if (runtime === "pi") {
      feed(paneId, "⠋ Compacting context... (escape to cancel)\r\n");
      assert.equal(mod.terminalAgentSessionLive(paneId).tool, "Compacting context");
      feed(paneId, working + "\r\n");
      assert.equal(mod.terminalAgentSessionLive(paneId).tool, null);
    }
    feed(paneId, "All done.\r\n");
    await sleep(20_000);
    check(runtime + " delegation: a short first turn settles", store.view(rec).status === "finished" && rec.turnEndedAt !== null);
    if (runtime === "grok") {
      feed(paneId, "Allow once\r\n");
      check("grok delegation: a permission prompt needs a person", store.view(rec).status === "needs_you");
    }
  }
  // A follow-up the user stopped, then the sleep and the resume: the pane
  // reads "launching" through both, which is also how a new agent starts.
  {
    const paneId = "c-slept";
    mod.syncTerminalNotifyPanes({ workspaceId: "ws-slept", panes: [
      { paneId, tabId: "t-slept", tabTitle: "Claude", excluded: false, runtimeHint: "claude" },
    ] });
    const at = Date.now();
    const rec = { ...sessionRecord, id: "as-slept", paneId, runtime: "claude", startedAt: at, promptAt: at, turnEndedAt: null, finalMessage: null };
    await store.add(rec);
    const read = () => [mod.terminalAgentSessionLive(paneId).state, store.state(rec).status];
    const hook = (event) => mod.noteTerminalHookEvent(paneId, event, { session_id: "slept" });
    const banner = () => feed(paneId, "\x1b]633;E;claude\x07Claude Code v2.1.170\r\n");
    banner();
    assert.deepEqual(read(), ["launching", "starting"], "a first launch is still starting");
    hook("UserPromptSubmit");
    assert.equal(read()[1], "working");
    feed(paneId, "\x1b]7501;state=working:app=claude-code\x1b\\");
    feed(paneId, "\x1b]7501;state=idle:app=claude-code\x1b\\");
    await sleep(2_100);
    const send = () => {
      mod.noteTerminalUserInput(paneId, undefined, "one more thing");
      store.notePrompt(rec.id, "one more thing");
      hook("UserPromptSubmit");
    };
    const stop = () => {
      feed(paneId, "\x1b]7501;state=working:app=claude-code\x1b\\");
      mod.noteTerminalUserInput(paneId, "\x1b");
      feed(paneId, "\x1b]7501;state=idle:app=claude-code\x1b\\");
    };
    send();
    assert.equal(read()[1], "working", "a follow-up is working");
    stop();
    assert.deepEqual(read(), ["idle", "finished"], "stopping it ends it");
    T.exits.get(paneId)({ exitCode: null, hibernated: true });
    assert.deepEqual(read(), ["launching", "finished"], "it stays ended while asleep");
    banner();
    assert.deepEqual(read(), ["launching", "finished"], "and once resumed");
    await sleep(20);
    send();
    assert.equal(read()[1], "working", "a message after the resume is a new turn");
    stop();
    assert.equal(read()[1], "finished");
    check("sleeping child: a stopped follow-up stays ended through the sleep and the resume", true);
  }
  stopStore();
  await store.flush();
  fs.rmSync(sessionsDir, { recursive: true, force: true });

  // Codex reports "working" from launch until its MCP servers have started,
  // with or without a turn (0.173: idle, then working a moment later, then
  // idle once the servers are up or gave up, tens of seconds on). A resumed
  // Codex nobody typed into has no turn: it reads idle and may sleep. A turn,
  // typed or launched with a prompt, stays busy.
  const hibernationOut = path.join(os.tmpdir(), "spark-tan-test", "agent-hibernation-shared.cjs");
  await esbuild.build({
    entryPoints: [path.join(SHARED_DIR, "agent-hibernation.ts")],
    bundle: true,
    platform: "node",
    format: "cjs",
    outfile: hibernationOut,
    alias: { "@shared": SHARED_DIR },
    logLevel: "silent",
  });
  const { judgeAgentEvidence } = require(hibernationOut);
  const startIds = ["cs-resume", "cs-turn", "cs-brief", "cs-studio", "cs-studio-brief", "cs-unknown"];
  mod.syncTerminalNotifyPanes({
    workspaceId: "ws-codex-start",
    panes: startIds.map((paneId) => ({ paneId, tabId: `t-${paneId}`, tabTitle: "Codex", excluded: false })),
  });
  for (const id of startIds) T.dimensions.set(id, { cols: 100, rows: 20 });
  const codexFrame = (status) =>
    `\x1b[2J\x1b[H>_ OpenAI Codex (v0.173.0)\x1b[5;1H${status}\x1b[7;1H› Ask Codex to do anything\x1b[9;1H  gpt-6-astra high fast · ~/src\x1b[10;1H  ? for shortcuts`;
  // A Codex resumed with a server that is slow to start: Codex 0.173 paints
  // this busy line until the servers are up, turn or no turn.
  const startingServers = "• Starting MCP servers (2/3): fixture (3s • esc to interrupt)";
  const startCodex = (id, command) => {
    if (command !== null) feed(id, `\x1b]633;E;${command}\x07`);
    feed(id, codexFrame(""));
    feed(id, "\x1b]7501;state=idle:app=codex\x1b\\");
    feed(id, "\x1b]7501;state=working:app=codex\x1b\\");
  };
  const startVerdict = (id) => judgeAgentEvidence(mod.terminalAgentHibernationEvidence(id), "codex");
  const beforeStart = alertCount();
  startCodex("cs-resume", "codex resume 00000000-0000-4000-8000-00000000c0de --yolo");
  feed("cs-resume", codexFrame(startingServers));
  await sleep(12_000);
  const resumed = mod.terminalAgentHibernationEvidence("cs-resume");
  check(
    "codex start-up: working reported before any turn leaves a resumed Codex idle, its chip never working",
    resumed?.state === "idle" &&
      ["launching", "idle"].includes(resumed.chipState) &&
      resumed.turnActive === false &&
      !T.chips.some((chip) => chip.paneId === "cs-resume" && chip.state === "working"),
  );
  check("codex start-up: its servers' busy line is no turn, so it may be put to sleep", startVerdict("cs-resume") === null, startVerdict("cs-resume"));
  check("codex start-up: and the quit guard does not count it as mid-turn", !mod.terminalAgentsMidTurn().some((entry) => entry.paneId === "cs-resume"));
  feed("cs-resume", "\x1b]7501;state=idle:app=codex\x1b\\");
  await sleep(2_000);
  check(
    "codex start-up: the idle once the servers are up is no turn end",
    alertCount() === beforeStart && mod.terminalAgentHibernationEvidence("cs-resume")?.chipState === "idle" && startVerdict("cs-resume") === null,
  );

  // A message sent while the servers still start is a turn at once.
  startCodex("cs-turn", "codex --yolo");
  await sleep(2_000);
  mod.noteTerminalUserInput("cs-turn", "fix the parser\r");
  await sleep(1_200);
  check("codex start-up: a turn sent during start-up reads working", mod.terminalAgentHibernationEvidence("cs-turn")?.state === "working");
  check("codex start-up: and is refused as busy", startVerdict("cs-turn") === "agent-busy");
  feed("cs-turn", "\x1b]7501;state=done:app=codex\x1b\\");
  feed("cs-turn", "\x1b]7501;state=working:app=codex\x1b\\");
  check("codex start-up: after a turn, a working report is the next turn", mod.terminalAgentHibernationEvidence("cs-turn")?.state === "working");

  // A prompt on the command line (a session's brief) submits nothing in the
  // pane, and Codex may start it only once its servers are up: its first
  // working report is the turn, whatever the screen shows.
  startCodex("cs-brief", 'codex --yolo -- "fix the parser"');
  feed("cs-brief", codexFrame(startingServers));
  await sleep(1_200);
  check("codex start-up: a launch with a prompt reads working at once", mod.terminalAgentHibernationEvidence("cs-brief")?.state === "working");
  check("codex start-up: and is refused as busy", startVerdict("cs-brief") === "agent-busy");
  check("codex start-up: and the quit guard counts it", mod.terminalAgentsMidTurn().some((entry) => entry.paneId === "cs-brief"));
  feed("cs-brief", codexFrame("• Ran the tests"));
  await sleep(2_000);
  check("codex start-up: the turn's working holds while the servers still start", startVerdict("cs-brief") === "agent-busy");

  // Codara's own launches run the agent as the shell's command, with no
  // command marker: the pane's startup command says whether a prompt came.
  (T.startupCommands ??= new Map()).set("cs-studio", "codex resume 00000000-0000-4000-8000-00000000c0de --yolo");
  T.startupCommands.set("cs-studio-brief", 'codex --yolo -- "fix the parser"');
  startCodex("cs-studio", null);
  startCodex("cs-studio-brief", null);
  // With no command line at all, a prompt may have come.
  startCodex("cs-unknown", null);
  await sleep(1_200);
  check("codex start-up: a resume Codara started reads idle", startVerdict("cs-studio") === null, startVerdict("cs-studio"));
  check("codex start-up: a brief Codara started reads working", startVerdict("cs-studio-brief") === "agent-busy");
  check("codex start-up: a launch whose command is unknown reads working", startVerdict("cs-unknown") === "agent-busy");
  // A later launch in the same pane is the user's, typed into the shell.
  feed("cs-studio", "\x1b]133;A\x1b\\");
  feed("cs-studio", "\x1b]7501;state=working:app=codex\x1b\\");
  await sleep(1_200);
  check("codex start-up: the startup command speaks for the first launch only", startVerdict("cs-studio") === "agent-busy");
  // A pane that ran a typed `codex` and then slept wakes as a new process
  // with Codara's resume command: that command speaks for the woken launch.
  mod.syncTerminalNotifyPanes({
    workspaceId: "ws-codex-start",
    panes: [...startIds, "cs-wake"].map((paneId) => ({ paneId, tabId: `t-${paneId}`, tabTitle: "Codex", excluded: false })),
  });
  T.dimensions.set("cs-wake", { cols: 100, rows: 20 });
  startCodex("cs-wake", "codex --yolo");
  await sleep(1_200);
  T.exits.get("cs-wake")?.({ exitCode: null, hibernated: true });
  T.startupCommands.set("cs-wake", "codex resume 00000000-0000-4000-8000-00000000c0de --yolo");
  startCodex("cs-wake", null);
  await sleep(1_200);
  check("codex start-up: a pane woken from sleep reads its new startup command", startVerdict("cs-wake") === null, startVerdict("cs-wake"));

  // With Codara's notify on Codex launches, a screen-read finish waits a
  // moment for Codex's own message, but only in a pane whose shell passes
  // the program on: a typed `codex` in fish or cmd never sends one.
  mod.noteCodexNotifyInstalled(true);
  T.unwrappedPanes = new Set(["g-fish"]);
  mod.syncTerminalNotifyPanes({ workspaceId: "ws-grace", panes: [
    { paneId: "g-fish", tabId: "tg1", tabTitle: "fish", excluded: false },
    { paneId: "g-bash", tabId: "tg2", tabTitle: "bash", excluded: false },
  ] });
  const graceIds = ["g-fish", "g-bash"];
  for (const id of graceIds) {
    T.dimensions.set(id, { cols: 100, rows: 20 });
    feed(id, "\x1b]633;E;codex\x07│ >_ OpenAI Codex (v0.162.1)                          │\r\n");
    mod.noteTerminalUserInput(id, "rename the module\r");
    feed(id, "\x1b[2J\x1b[H• Working (1s • esc to interrupt)\x1b[3;1H› Ask Codex to do anything\x1b[4;1Hgpt-6-astra high · ~/src");
  }
  await sleep(3700);
  for (const id of graceIds) {
    feed(id, "\x1b[1;1H• Working (3s • esc to interrupt)");
    feed(id, "\x1b[1;1H\x1b[J• Renamed the module.\r\n\r\n› Ask Codex to do anything\r\ngpt-6-astra high · ~/src");
  }
  await waitForState("g-fish", "idle");
  await waitForState("g-bash", "idle");
  await sleep(500);
  const finished = (id) => T.alerts.some((alert) => alert.kind === "complete" && alert.target.paneId === id);
  check("codex: a pane whose shell cannot pass notify announces its screen finish at once", finished("g-fish"));
  check("codex: a wrapped pane holds its screen finish for Codex's own message", !finished("g-bash"));
  await sleep(3200);
  check("codex: the held screen finish still arrives", finished("g-bash"));
  mod.noteCodexNotifyInstalled(false);

  // Claude clears its progress bar between two tool calls of one turn and
  // sets it again moments later; only a clear that holds ends the turn.
  T.cwds = new Map([["progress", "/work/tree"]]);
  mod.syncTerminalNotifyPanes({ workspaceId: "ws-progress", panes: [
    { paneId: "progress", tabId: "tp", tabTitle: "claude", excluded: false, runtimeHint: "claude" },
  ] });
  const beforeProgress = alertCount();
  mod.noteTerminalUserInput("progress", "read the parser\r");
  feed("progress", "\x1b]9;4;1;50\x07");
  feed("progress", "\x1b]9;4;0\x07");
  await sleep(200);
  check("claude: a progress clear between tools is not a finish", alertCount() === beforeProgress);
  feed("progress", "\x1b]9;4;1;60\x07");
  await sleep(1100);
  check("claude: progress set again cancels the pending finish", alertCount() === beforeProgress);
  feed("progress", "\x1b]9;4;0\x07");
  await sleep(1200);
  check("claude: a progress clear that holds announces the finish once", alertCount() === beforeProgress + 1);

  // The worktree idle clock: a finished turn is not "now", and it outlives
  // its pane, found by workspace or by the folder it ran in.
  const inProgress = (workspaceId) => workspaceId === "ws-progress";
  const inTree = (_workspaceId, cwd) => cwd === "/work/tree";
  const endedAt = mod.terminalAgentLastTurnAt(inProgress);
  check("idle clock: a finished turn is when it was", typeof endedAt === "number" && endedAt <= Date.now());
  await sleep(60_000);
  check("idle clock: an idle pane does not read as a turn now", mod.terminalAgentLastTurnAt(inProgress) === endedAt);
  check("idle clock: found by the folder it ran in", mod.terminalAgentLastTurnAt(inTree) === endedAt);
  mod.syncTerminalNotifyPanes({ workspaceId: "ws-progress", panes: [] });
  check("idle clock: the turn outlives its closed pane", mod.terminalAgentLastTurnAt(inProgress) === endedAt);
  check("idle clock: other workspaces see none of it", mod.terminalAgentLastTurnAt((id) => id === "ws-none") === null);
  // Working reads as now; a pane closed mid-turn ends its turn at the close.
  T.cwds.set("closing", "/work/other");
  mod.syncTerminalNotifyPanes({ workspaceId: "ws-closing", panes: [
    { paneId: "closing", tabId: "tc", tabTitle: "claude", excluded: false, runtimeHint: "claude" },
  ] });
  const inClosing = (workspaceId) => workspaceId === "ws-closing";
  mod.noteTerminalUserInput("closing", "refactor the parser\r");
  feed("closing", "\x1b]9;4;1;10\x07");
  await sleep(1500);
  check("idle clock: a turn that runs reads as now", mod.terminalAgentLastTurnAt(inClosing) === Date.now());
  await sleep(3_000);
  check("idle clock: still in its turn", mod.terminalAgentLastTurnAt(inClosing) === Date.now());
  const closedAt = Date.now();
  mod.syncTerminalNotifyPanes({ workspaceId: "ws-closing", panes: [] });
  await sleep(60_000);
  check("idle clock: a pane closed mid-turn ends the turn at the close", mod.terminalAgentLastTurnAt(inClosing) === closedAt);
  // A long tool call changes no state: the turn is still stamped as it
  // goes, so a crash in the middle loses seconds, not the whole turn.
  T.cwds.set("long", "/work/long");
  mod.syncTerminalNotifyPanes({ workspaceId: "ws-long", panes: [
    { paneId: "long", tabId: "tl", tabTitle: "claude", excluded: false, runtimeHint: "claude" },
  ] });
  mod.noteTerminalUserInput("long", "run the whole suite\r");
  feed("long", "\x1b]9;4;1;10\x07");
  await sleep(1500);
  const longStart = Date.now();
  // Claude keeps its progress bar up through the call: the same state.
  for (let i = 0; i < 9; i += 1) {
    await sleep(5_000);
    feed("long", "\x1b]9;4;1;10\x07");
  }
  const longNotes = (T.turnNotes ?? []).filter((note) => note.workspaceId === "ws-long" && note.at > longStart);
  check(
    "idle clock: a long quiet turn is stamped about every 10 s",
    longNotes.length >= 4 && Math.max(...longNotes.map((note) => note.at)) >= Date.now() - 11_000,
  );
  mod.syncTerminalNotifyPanes({ workspaceId: "ws-long", panes: [] });

  // Each folder keeps its own time.
  T.cwds.set("mover", "/work/a");
  mod.syncTerminalNotifyPanes({ workspaceId: "ws-mover", panes: [
    { paneId: "mover", tabId: "tm", tabTitle: "claude", excluded: false, runtimeHint: "claude" },
  ] });
  const shortTurn = async (line, during = () => undefined) => {
    mod.noteTerminalUserInput("mover", `${line}\r`);
    feed("mover", "\x1b]9;4;1;10\x07");
    await sleep(1500);
    during();
    await sleep(15_000);
    feed("mover", "\x1b]9;4;0\x07");
    await sleep(1500);
  };
  const folder = (dir) => mod.terminalAgentLastTurnAt((_workspaceId, cwd) => cwd === dir);
  await shortTurn("first");
  const firstEnd = folder("/work/a");
  check("idle clock: a turn is credited to its folder", typeof firstEnd === "number" && firstEnd < Date.now());
  await sleep(60_000);
  T.cwds.set("mover", "/work/b");
  await shortTurn("second");
  check("idle clock: a turn in another folder leaves the first folder's time", folder("/work/a") === firstEnd && folder("/work/b") > firstEnd);
  // The agent moved mid-turn (its Bash tool cd'ed): the folder its hooks
  // report gets the turn's end, and so does the one it started in.
  await sleep(60_000);
  let movedEnd = 0;
  await shortTurn("third", () => mod.noteTerminalHookEvent("mover", "PreToolUse", { tool_name: "Bash", cwd: "/work/moved" }));
  movedEnd = folder("/work/b");
  check("idle clock: a folder the agent moved to mid-turn is credited with the turn's end", folder("/work/moved") === movedEnd && movedEnd > firstEnd);
  // Through two folders within seconds: the one it passed through counts too.
  await sleep(60_000);
  await shortTurn("hop", () => {
    mod.noteTerminalHookEvent("mover", "PreToolUse", { tool_name: "Bash", cwd: "/work/hop-1" });
    mod.noteTerminalHookEvent("mover", "PreToolUse", { tool_name: "Bash", cwd: "/work/hop-2" });
    mod.noteTerminalHookEvent("mover", "PreToolUse", { tool_name: "Bash", cwd: "/work/hop-3" });
  });
  check("idle clock: a folder passed through between two stamps is credited", folder("/work/hop-2") === folder("/work/b") && folder("/work/hop-2") > movedEnd);
  movedEnd = folder("/work/b");
  // An old session's record names another folder: not this session's.
  T.sessions = new Map([["mover", { paneId: "mover", runtime: "claude", sessionId: "old-session", cwd: "/work/old" }]]);
  await sleep(60_000);
  await shortTurn("fourth");
  check("idle clock: an old session's folder is not credited", folder("/work/old") === null);
  T.sessions = new Map([["mover", { paneId: "mover", runtime: "claude", sessionId: "22222222-mover", cwd: "/work/c" }]]);
  mod.noteTerminalHookEvent("mover", "SessionStart", { session_id: "22222222-mover", source: "startup" });
  await sleep(60_000);
  await shortTurn("fifth");
  check("idle clock: the folder the live session started in is credited", folder("/work/c") > movedEnd);
  T.sessions = new Map();
  // A pane started under a symlinked folder: the clean-up asks by the
  // resolved path, so that one is credited too.
  const linkRoot = fs.mkdtempSync(path.join(os.tmpdir(), "codara-tan-link-"));
  const realTree = path.join(linkRoot, "real-tree");
  const linkedTree = path.join(linkRoot, "linked-tree");
  fs.mkdirSync(realTree);
  fs.symlinkSync(realTree, linkedTree);
  T.cwds.set("mover", linkedTree);
  await sleep(60_000);
  await shortTurn("linked");
  check(
    "idle clock: a folder reached through a link is credited by its resolved path",
    folder(fs.realpathSync(realTree)) === folder(linkedTree) && folder(linkedTree) > movedEnd,
  );
  fs.rmSync(linkRoot, { recursive: true, force: true });
  // A prompt at startup, before any turn, is no work yet.
  mod.syncTerminalNotifyPanes({ workspaceId: "ws-prompt", panes: [
    { paneId: "prompt", tabId: "tq", tabTitle: "claude", excluded: false, runtimeHint: "claude" },
  ] });
  feed("prompt", "Do you trust the files in this folder?\r\n❯ 1. Yes, proceed\r\n  2. No, exit\r\n\r\nEnter to confirm · Esc to exit");
  await sleep(500);
  const promptChip = [...T.chips].reverse().find((chip) => chip.paneId === "prompt");
  check("idle clock: the startup prompt shows as blocked", promptChip?.state === "blocked");
  check("idle clock: a startup prompt is not a turn", mod.terminalAgentLastTurnAt((id) => id === "ws-prompt") === null);

  // Codex 0.174 reports `done` at a turn's end before its notify program
  // runs, then paints nothing until the next prompt: no idle frame follows
  // the notify. The pane must still read as at rest, or it never sleeps.
  mod.syncTerminalNotifyPanes({ workspaceId: "ws-done", panes: [
    { paneId: "c-done", tabId: "tc-done", tabTitle: "Codex", excluded: false },
    { paneId: "c-done-late", tabId: "tc-done-late", tabTitle: "Codex", excluded: false },
    { paneId: "c-done-busy", tabId: "tc-done-busy", tabTitle: "Codex", excluded: false },
  ] });
  const restEvidence = (id) => mod.terminalAgentHibernationEvidence(id);
  for (const id of ["c-done", "c-done-late", "c-done-busy"]) {
    T.dimensions.set(id, { cols: 100, rows: 20 });
    feed(id, "\x1b]633;E;codex\x07│ >_ OpenAI Codex (v0.174.0)                          │\r\n");
    feed(id, "\x1b]7501;state=idle:app=codex\x1b\\");
    await sleep(1_000);
    mod.noteTerminalUserInput(id, "rename the module\r");
    feed(id, "\x1b]7501;state=working:app=codex\x1b\\");
    feed(id, "\x1b[2J\x1b[H• Working (1s • esc to interrupt)\x1b[3;1H› Ask Codex to do anything\x1b[4;1Hgpt-6-astra high · ~/src");
  }
  await sleep(3_000);
  const codexTurnComplete = (id, turnId) => mod.noteTerminalHookEvent(id, "CodexNotify", {
    type: "agent-turn-complete", "turn-id": turnId, "input-messages": ["rename the module"], "last-assistant-message": "Renamed the module.",
  });
  for (const id of ["c-done", "c-done-late"]) {
    feed(id, "\x1b[2J\x1b[H• Renamed the module.\r\n\r\n› Ask Codex to do anything\r\ngpt-6-astra high · ~/src");
  }
  await sleep(500);
  feed("c-done", "\x1b]7501;state=done:app=codex\x1b\\");
  await sleep(50);
  codexTurnComplete("c-done", "d-1");
  await sleep(5_000);
  let ev = restEvidence("c-done");
  check(
    "codex done then notify: the pane reads at rest, no idle frame awaited",
    ev.state === "idle" && ev.turnActive === false && ev.codexAwaitingIdle === false,
  );
  codexTurnComplete("c-done-late", "d-2");
  await sleep(50);
  feed("c-done-late", "\x1b]7501;state=done:app=codex\x1b\\");
  await sleep(5_000);
  ev = restEvidence("c-done-late");
  check(
    "codex notify then done: the pane reads at rest too",
    ev.state === "idle" && ev.turnActive === false && ev.codexAwaitingIdle === false,
  );
  // Notify while Codex still reports working, its busy footer on screen:
  // the wait for Codex's own end stays.
  codexTurnComplete("c-done-busy", "d-3");
  await sleep(500);
  check("codex notify before Codex's own end still waits for it", restEvidence("c-done-busy").codexAwaitingIdle === true);
  const completed = mod.finishedAgentPanes();
  check("group cleanup recognizes Codex completion in either event order",
    completed.includes("c-done") && completed.includes("c-done-late"));
  check("group cleanup waits while Codex is still busy", !completed.includes("c-done-busy"));

  mod.disposeAllTerminalAgentWatchers();
  check("explicit watcher disposal detaches every tap", T.taps.size === 0);
  console.log(`\nAll ${pass} terminal-agent-notify checks passed.`);
}

main().then(
  () => process.exit(0),
  (err) => {
    console.error(err);
    process.exit(1);
  },
);

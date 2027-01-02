import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  classifyTail,
  codexLaunchPrompted,
  coercePublicRuntime,
  countTeammateEvents,
  isPassThroughProcessCommand,
  isShellProcessCommand,
  PI_EXIT_LINE_RE,
  runtimeFromCommandLine,
  runtimeFromProcessCommand,
  screenPublicRuntime,
  sniffLiveRuntime,
  sniffRuntime,
  stripAnsi,
  unescapeOsc633,
  type PublicAgentRuntime,
} from "@shared/agent-patterns";
import * as pty from "./pty-manager";
import { parseDelegatedStartup } from "./manual-agent-startup";
import { CodexTerminalScreen } from "./codex-terminal-screen";
import { AgentComposerScreen, CLAUDE_PROMPT_FOOTER_RE, type ComposerReading } from "./agent-composer-screen";
import type { CodexRolloutTail, CodexRolloutEvent } from "./codex-rollout-tail";
import { latestSessionStart, saveSessionCronHolds, savedSessionCronHolds } from "./agent-session-registry";
import { lastAgentTurnAt, noteAgentTurn } from "./agent-turn-ledger";
import { descendantProcessesWithCommands, processTreesWithCommands, type OwnedProcessIdentity } from "./owned-process-tree";
import { tmuxClientView, tmuxServerArgs, type TmuxClientView } from "./tmux";
import { parseProcStatForegroundGroup } from "./terminal-foreground";
import { emitTerminalAgentState, paneSourceKey, publish, rearm } from "./notify";
import { nudgeUsageRefresh } from "./orchestration/usage-activity-refresh";
import { signalAgentBoardChanged } from "./agent-board-signal";
import { BackgroundWork, claudeBackgroundPaths, probeBackgroundFiles, type BackgroundTaskHint } from "./agent-background-work";
import { ScheduledWork, cronDeletesInTranscript } from "./agent-scheduled-work";
import { nextWorkingSince, type TerminalAgentActivity } from "@shared/agent-board";
import { agentStepText } from "@shared/agent-step";
import { STUDIO_MAILBOX_LABEL } from "@shared/studio-message";
import { sameTmuxTarget, type TmuxTarget } from "@shared/tmux";
import type { RuntimeState, TerminalAgentStatePayload } from "@shared/types";
import { runtimeStateIsBusy } from "@shared/types";
import { judgeAgentEvidence, type AgentHibernationEvidence } from "@shared/agent-hibernation";
import type { AgentSessionLive } from "@shared/agent-sessions";
import type { RelayAnswerEvidence } from "@shared/session-relay";
import type { PaneTranscript } from "./pane-transcript";
import { cleanIndexText } from "./session-search/transcript-parsers";

// Terminal-agent notifier: tells the user when a Claude Code, Codex, Grok
// or Pi CLI they ran in a NORMAL terminal pane finished a turn, or stopped to
// ask them something, while they are looking elsewhere. Orchestration runs
// alert through run-store events; this module covers the "I typed `claude`
// in a shell" workflow.
//
// Why main-process: the renderer's visible-buffer poller freezes when a pane
// is hidden and gets no bytes at all while its workspace is switched away.
// The cases where a notification is useful are exactly those, so detection
// lives on pty-manager's tap() fan-out, which sees every chunk.
//
// A notification is about a TURN: the user submitted something, the agent
// worked, and the agent stopped. A turn starts on a submit (Enter in the pane,
// or Claude's UserPromptSubmit hook) and is announced at most once. Startup
// screens, background follow-ups and repaints never start one.
//
// Signals, most trusted first. A pane that has produced a trusted signal for
// its current agent session never announces "finished" from screen output:
//   1. OSC 7501 program status. The pane answers the support query, and
//      Claude Code (2.1.295+) then reports working / blocked (with a kind) /
//      done / idle (the user stopped the turn) / error itself. Codex 0.163+
//      reports working / blocked / idle unasked.
//   2. Agent hooks. Claude's Stop ends the lead turn (carrying its last
//      message and the background tasks still running), UserPromptSubmit
//      starts one, PreToolUse for AskUserQuestion / ExitPlanMode and the
//      Notification hook's permission types mean "needs you". Subagent
//      events never end a turn. For Codex, the notify program (passed to each
//      launch by agent-launch-integration.ts) reports agent-turn-complete
//      with the last agent message, and the session file
//      (codex-rollout-tail.ts) records task_complete / turn_aborted.
//   3. Screen and stream heuristics (src/shared/agent-patterns.ts): the
//      working footer repainting, an idle frame, a permission dialog. Used
//      for Grok and Pi, and for Claude or Codex when nothing above exists. An
//      idle frame must hold before it counts, and silence after a working
//      footer is a stall, not a finish.
//
// Who is watching is the notify policy's call (src/main/notify): a finished
// turn in a pane on screen is not announced; a prompt is announced unless its
// pane is the selected one.
//
// Background work (agent-background-work.ts). A Claude turn can end while
// work it started keeps running: background subagents, shells, workflows,
// monitors. Claude wakes itself when they report back, so the pane is not
// ready: its chip reads "background", and the turn's "finished" alert waits
// until that work has drained and Claude's last follow-up turn has ended.
// The work counts only while something shows it alive, and dies with the
// agent's process or session.
//
// Chat (src/main/chat-engine). A pane whose agent runs in Chat has no
// terminal, and the agent says over its protocol what the signals above only
// suggest. While engineAgents holds the pane, that is the one source for its
// turns, prompts and state. The CLI still runs its hooks with this pane's id:
// they only confirm which session and folder it is in.

const COMPACTING_CONTEXT = "Compacting context";
const RING_MAX = 8_192;
// Banner-sniff window: while a pane has no detected runtime (every plain
// shell, forever), each chunk is sniffed as fresh-decoded-text + this much
// prior ring, not the whole 8 KB ring. attach() replays history through
// onChunk chunk by chunk, so pre-attach banners are covered too; the overlap
// only bridges a banner split across a chunk boundary (Ink can spend ~5 raw
// bytes per visible character on cursor moves).
const SNIFF_OVERLAP = 512;
// Raw-text carry bridging escape sequences / footer phrases split across
// chunk boundaries.
const CARRY_MAX = 1_024;
// Heuristic turn end: how long the working-pattern repaints must stay silent.
// Claude/Codex repaint their status footer at least once per second while a
// turn runs.
const TURN_QUIET_MS = 3_000;
// Silence that began with the working footer still painted is a mid-turn
// stall (hidden thinking, a silent tool, API backoff; ConPTY goes fully quiet
// then) until it lasts this long.
const TURN_QUIET_STALL_MS = 15_000;
// Heuristic idle frames must hold this long with no working frame before the
// turn counts as finished. Claude repaints an older turn's "done" footer
// while it redraws after a tool result, a moment before the spinner returns
// (audit 2026-10-11: 51 of 68 false "finished" alerts came from that frame,
// each followed by a working frame 1 to 3 ms later).
const HEURISTIC_IDLE_CONFIRM_MS = 1_500;
// Claude's structured busy signals (the ConEmu progress bar, the tab status)
// also drop to idle between two tool calls of one turn and come back within
// moments; an idle report is announced only once it has held this long.
const STRUCTURED_IDLE_SETTLE_MS = 1_000;
// A Stop hook is followed by nothing when the turn is really over. A Stop
// hook that blocks makes Claude continue, which shows up as a new tool call
// or prompt within this window and cancels the pending announcement.
const HOOK_DONE_CONFIRM_MS = 800;
const PROGRAM_DONE_CONFIRM_MS = 600;
// With hooks active, a program-status done waits for the Stop hook too: only
// the hook's input lists the background shells still running.
const PROGRAM_DONE_HOOK_GRACE_MS = 1_500;
// A turn held for its background work: once that work drains, Claude wakes
// within moments to report on it, and that follow-up's end is the real
// finish. Without a follow-up in this window the held turn is announced.
const BACKGROUND_DRAIN_SETTLE_MS = 5_000;
// How often a pane with background work reads the session's files.
const BACKGROUND_PROBE_MS = 10_000;
// When Codex has a structured completion source (the notify program or a
// tracked session file), an idle screen waits this long for it so the alert
// carries Codex's own message and an interrupted turn stays silent.
const CODEX_STRUCTURED_GRACE_MS = 3_000;
// Codex paints its working footer (and reports working) the moment it takes
// a submit; one that sat at its prompt this long after an Enter started no
// turn, so nothing will ever end the turn that Enter opened here.
const CODEX_UNSTARTED_TURN_MS = 10_000;
// Esc / Ctrl+C followed by an idle screen within this window is the user
// stopping the turn. Claude sends no hook for it.
const INTERRUPT_WINDOW_MS = 10_000;
// With hooks, a turn whose screen has shown only idle frames and whose hooks
// have been silent this long ended without a Stop (a denied permission). The
// chip goes idle; a late Stop still announces.
const HOOK_IDLE_SETTLE_MS = 20_000;
const SWEEP_MS = 1_000;
// Minimum working-phase duration before heuristic alerts fire. Codex paints
// its working footer for ~half a second while booting; a real turn clears it.
const MIN_WORK_MS = 1_500;
// After an explicit OSC 9/777 notification, mute the stream heuristic so the
// same turn end can't alert twice.
const OSC_NOTIFY_MUTE_MS = 10_000;
// Self-heal window for the stream-counted teammate counter (heuristic panes).
const TEAMMATE_SILENCE_MS = 15_000;
const AGENT_PROC_RECHECK_MS = 2_000;
// Once the pane's agent process has been seen, the process tree only backs
// up the stream's own exit cues (the prompt marker, leaving the alt screen),
// so it is read far less often.
let agentProcKnownRecheckMs = 30_000;

/** Test seam: how often a pane whose agent process was seen reads it again. */
export function setKnownAgentProcessRecheckMs(ms: number): void {
  agentProcKnownRecheckMs = ms;
}
const PROCESS_LIST_MAX_AGE_MS = 900;
// Late registration is most visible during cold restore. Replaying a bounded
// recent tail closes that gap without scanning the full 4 MB PTY history.
const BOOTSTRAP_TAIL_BYTES = 256 * 1024;
const SUMMARY_MAX_CHARS = 180;
const DETAIL_MAX_CHARS = 120;

interface AgentTurn {
  startedAt: number;
  // "prompt": Claude's UserPromptSubmit or a Codex completion that names the
  // user's input. "input": an Enter keypress in the pane.
  source: "prompt" | "input";
  sessionId: string | null;
  announced: boolean;
  announcedAt: number;
  /** The Catch-up feed already heard this turn's prompt (Codex, at Enter). */
  promptReported?: boolean;
  typedPrompt?: string;
  /** Studio's own notice opened it, so it took no delegated session over. */
  studio: boolean;
}

// "held": a turn held for its background work, announced once that work is
// gone without Claude waking to report on it.
type DoneOrigin = "heuristic" | "explicit" | "program" | "hook" | "codex" | "held";

const DONE_RANK: Record<DoneOrigin, number> = {
  heuristic: 0,
  explicit: 1,
  program: 2,
  hook: 3,
  codex: 3,
  held: 3,
};

interface PendingDone {
  timer: NodeJS.Timeout | null;
  origin: DoneOrigin;
  body: string | null;
  bodyRank: number;
  // Claude's background work drained after the turn was already announced.
  followUp: boolean;
}

interface PaneSignals {
  hooks: boolean;
  programStatus: boolean;
  codexNotify: boolean;
  codexRollout: boolean;
}

interface PaneWatcher {
  paneId: string;
  workspaceId: string;
  // Display name of the owning workspace. Shipped by the renderer with each
  // registry sync; may be empty.
  workspaceName: string;
  tabId: string;
  tabTitle: string;
  // Cora-orchestrated worker panes register excluded: their lifecycle alerts
  // through run-store status events.
  excluded: boolean;
  attached: boolean;
  // True only while rebuilding state from output that predates this watcher.
  // Historic bytes may contain old completion/permission frames; they rebuild
  // the chip but must never create toasts or answer queries.
  replayingTail: boolean;
  untap: (() => void) | null;
  offExit: (() => void) | null;
  decoder: TextDecoder;
  ring: string;
  carry: string;
  runtime: PublicAgentRuntime | null;
  runtimeHint: PublicAgentRuntime | null;
  state: "idle" | "working" | "blocked" | "failed";
  turn: AgentTurn | null;
  pendingDone: PendingDone | null;
  pendingStop?: object;
  signals: PaneSignals;
  // Renderer-owned close/dispose in progress. A killed PTY can report a
  // non-zero exit even though the user intentionally closed the pane.
  disposing: boolean;
  // Heuristic working phase (screen evidence), distinct from the turn.
  workingSince: number;
  lastWorkingAt: number;
  lastOscNotifyAt: number;
  // Whether the most recent chunk positively asserted "working". Silence
  // that began with the working footer painted is a stall (see
  // TURN_QUIET_STALL_MS).
  lastChunkAssertedWorking: boolean;
  completedTurnPending: boolean;
  // When the screen last started showing an idle frame with no working frame
  // since; null otherwise.
  screenIdleSince: number | null;
  lastUserInputAt: number;
  // The last of those inputs that could have put text in the agent's input
  // box (see NO_TEXT_KEYS_RE).
  lastComposerEditAt: number;
  // The last of those inputs that was a submit (Enter). An edit after it
  // means text may sit unsent in the agent's input box (agent hibernation).
  lastSubmitAt: number;
  // The last Ctrl+C that emptied the box (ctrlCEmptiesComposer): text typed
  // before it is gone, not unsent. Read by agent hibernation only; every
  // other draft guard reads lastSubmitAt as it is.
  lastComposerClearAt: number;
  // Claude Code or Pi screen, kept only while keys indicate a possible draft
  // and a reader asked to see it (prepareTerminalAgentComposer).
  // Codex reads its box from codexScreen.
  composerScreen: AgentComposerScreen | null;
  // The pane was excluded and included again, and Codex's screen could not
  // be rebuilt from the pty's recorded output: the box drawn meanwhile went
  // unseen, so Codex's box is not read until the next submit or clear.
  composerGap: boolean;
  /** The unsent draft began with "/": a slash command for the agent's program. */
  draftSlash: boolean;
  // A ScheduleWakeup or cron job the Claude session set up (hooks): the agent
  // waits for its next tick and must not be stopped between ticks.
  scheduled: ScheduledWork;
  // The session those holds belong to, as its SessionStart named it.
  scheduledSession: string | null;
  // When that SessionStart was written (the hook's own stamp), or 0.
  scheduledSessionAt: number;
  // The cron holds last saved with the pane's session record, so a restart
  // holds them again; saved only when this changes.
  savedCronsKey: string | null;
  // A dialog on screen in a hook-owned Claude with no tool call waiting (an
  // MCP server approval at startup): no hook announces it. Noticed only in
  // the startup window (dialogWindowUntil), when it was first seen; open
  // until a key, a turn, the prompt's footer or SCREEN_DIALOG_HOLD_MS.
  screenDialogAt: number;
  // From a SessionStart(startup) until the prompt's footer is drawn, at most
  // STARTUP_DIALOG_WINDOW_MS: the only time a dialog-looking screen in a
  // hook-owned pane is taken for a dialog. Any other time it is transcript
  // text (claude --resume prints the whole transcript at every relaunch).
  dialogWindowUntil: number;
  lastInterruptKeyAt: number;
  // How the newest submit with text reached the pane, until a prompt event
  // takes it: from the keyboard, or injected (a session message, a line
  // Studio typed). A prompt with none was given on the command line.
  lastSubmitSource: "typed" | "injected" | null;
  // Text another session or Studio itself sent here, until its prompt event
  // comes: the Catch-up feed says the user did not write that prompt.
  agentPrompts: { text: string; studio: boolean }[];
  // The newest input that was not a notice of Studio's own.
  lastOutsideInputAt: number;
  // The Claude session that owns the pane, until it ends: a `claude -p` run
  // it started in the background shares the pane id, also while it is idle.
  leadSessionId: string | null;
  // The running turn came from a task notification or a mailbox wake, not a prompt (the Catch-up feed).
  unpromptedTurn: boolean;
  lastHookEventAt: number;
  // Claude tool calls announced by PreToolUse and not yet answered by
  // PostToolUse. A permission dialog can only be on screen while one is
  // pending, which is what filters screen text that merely looks like one.
  pendingToolCalls: number;
  lastToolDetail: string | null;
  // Several plugins can report the same blocked login before work resumes.
  authPrompts?: Set<string>;
  // What the rail's Agents view shows for this pane.
  activity: PaneActivity;
  // The latest turn's start, kept after it ends, and its final message whole.
  // codara_session_status answers from these; the board keeps one line.
  lastTurnStartedAt: number;
  // The last time Codara stopped this pane's idle agent to save memory. Kept
  // through the resume, whose "launching" chip looks like a first launch's.
  hibernatedAt: number;
  // The latest turn end announced for the current agent session, and which
  // signal ended it (null for a failure or the screen).
  lastTurnEnd: { at: number; failed: boolean; origin: DoneOrigin | null } | null;
  finalMessage: string | null;
  // The UserPromptSubmit that started the current Claude activity was a
  // background task reporting back, not the user.
  hookFollowUp: boolean;
  // Work the agent started that runs on after its turn (see the header).
  background: BackgroundWork;
  // The Claude session whose hooks feed `background`. A nested `claude -p`
  // in the pane fires hooks with its own session id.
  backgroundSessionId: string | null;
  // A turn whose end was held for background work, with the message to
  // announce once that work drains.
  heldDone: { body: string | null } | null;
  backgroundWasActive: boolean;
  backgroundDrainedAt: number;
  backgroundSummaryKey: string;
  backgroundProbeAt: number;
  backgroundProbeInflight: boolean;
  lastProgramState: string | null;
  codexScreen: CodexTerminalScreen | null;
  codexIdleSince: number | null;
  // Explicit outcomes outrank an old busy frame until Codex paints its composer idle.
  codexAwaitingIdle: boolean;
  // Codex reports "working" from launch until its MCP servers have started,
  // turn or no turn (0.173: 30 s with servers that never answer). Before
  // anything shows a turn in this session, that report is start-up, not work.
  codexTurnSeen: boolean;
  codexStarting: boolean;
  // Whether this Codex was launched with a prompt to run (null: unknown,
  // which counts as with one). The pane's startup command speaks for the
  // first launch only, until a shell command or an agent exit is seen.
  codexLaunchPrompted: boolean | null;
  startupCommandSpent: boolean;
  codexTitleBlocked: boolean;
  codexAnnouncedTurnIds: string[];
  codexRollout: CodexRolloutTail | null;
  codexRolloutSince: number;
  // Net count of live background teammates counted from the transcript
  // stream. Heuristic panes only: with hooks the Stop payload is exact.
  teammatesActive: number;
  agentProcSeen: boolean;
  // The runtime was read off the screen and no process has confirmed it yet.
  // Screen text is a guess: one agent can print another's banner or footer.
  runtimeFromScreen: boolean;
  lastAgentProcCheckAt: number;
  agentProcGone: boolean;
  agentProcCheckInflight: boolean;
  // The tmux session the pane shows, as last told to the renderer; undefined
  // before the first look. `tmuxView` is reused while the pane prints nothing.
  tmux?: TmuxTarget | null;
  tmuxView?: { clientPid: number; outputAt: number; view: TmuxClientView } | null;
  // No agent runs in the pane's tmux session, and nothing there reaches another
  // machine, so a banner tmux paints again is old text.
  tmuxNoAgent?: boolean;
  lastOutputAt: number;
  // Last RuntimeState pushed to the renderer chip; dedups the chip channel.
  lastEmittedState: RuntimeState | null;
  // For the worktree idle clock: whether the agent is at work (in a turn,
  // in the background, or blocked inside one), every folder it was seen in
  // since, and the folder its last Claude hook reported.
  clockBusy: boolean;
  clockCwds: Set<string>;
  hookCwd: string | null;
  clockStampedAt: number;
}

const watchers = new Map<string, PaneWatcher>();
let sweepTimer: NodeJS.Timeout | null = null;
let codexNotifyInstalled = false;

// Diagnostic trail (state transitions only, never raw bytes). The notifier
// works while nobody is looking at the pane, so this file is the flight
// recorder. Best-effort: truncated when oversized, errors swallowed.
const LOG_PATH = path.join(os.tmpdir(), "spark-terminal-notify.log");
let logChecked = false;
function tanLog(msg: string): void {
  // SPARK_TERMINAL_NOTIFY_LOG=0 switches it off.
  if (process.env.SPARK_TERMINAL_NOTIFY_LOG === "0") return;
  try {
    if (!logChecked) {
      logChecked = true;
      try {
        if (fs.existsSync(LOG_PATH) && fs.statSync(LOG_PATH).size > 2_000_000) {
          fs.truncateSync(LOG_PATH, 0);
        }
      } catch {
        /* ignore */
      }
    }
    fs.appendFile(LOG_PATH, `${new Date().toISOString()} ${msg}\n`, () => {});
  } catch {
    /* ignore */
  }
}

export interface TerminalNotifyPaneEntry {
  paneId: string;
  remote?: boolean;
  tabId: string;
  tabTitle: string;
  excluded: boolean;
  catchUpSession?: import("@shared/catch-up").CatchUpSession | null;
  // Restore already knows which CLI owns this pane from its durable session
  // pointer, which avoids depending on a banner printed before attach.
  runtimeHint?: PublicAgentRuntime | null;
  /** The pane shows this conversation in Chat, open or not: no terminal runs in it. */
  engineChat?: { runtime: PublicAgentRuntime; sessionId: string | null } | null;
}

/** The runtime a layout names. A conversation in Chat has one only while its agent runs. */
function layoutRuntime(entry: TerminalNotifyPaneEntry): PublicAgentRuntime | null {
  return entry.engineChat ? null : knownRuntimeHint(entry.runtimeHint);
}

function knownRuntimeHint(value: unknown): PublicAgentRuntime | null {
  return value === "claude" || value === "codex" || value === "grok" || value === "pi" || value === "omp" || value === "antigravity"
    ? value
    : null;
}

function emptySignals(): PaneSignals {
  return { hooks: false, programStatus: false, codexNotify: false, codexRollout: false };
}

// Called once boot knows whether Codex launches carry the notify program. A
// pane may still run a Codex started before this boot, or one launched
// around the pane's `codex` function; the grace window below only delays the
// heuristic, it never suppresses it, and only applies to panes whose launch
// can carry the program.
export function noteCodexNotifyInstalled(installed: boolean): void {
  codexNotifyInstalled = installed;
}

// Renderer-driven registry sync, one call per workspace layout change. The
// renderer is the only side that knows which pty sessions are user-facing
// terminal panes and which tab each lives in, so it ships the full desired set
// for the workspace and we reconcile.
export function syncTerminalNotifyPanes(input: {
  workspaceId: string;
  workspaceName?: string;
  panes: TerminalNotifyPaneEntry[];
}): TerminalAgentStatePayload[] {
  if (!input || typeof input.workspaceId !== "string" || !Array.isArray(input.panes)) return [];
  const workspaceName = typeof input.workspaceName === "string" ? input.workspaceName : "";
  const seen = new Set<string>();
  let added = 0;
  for (const entry of input.panes) {
    if (!entry || typeof entry.paneId !== "string" || entry.paneId.length === 0) continue;
    seen.add(entry.paneId);
    const existing = watchers.get(entry.paneId);
    if (existing) {
      existing.workspaceId = input.workspaceId;
      existing.workspaceName = workspaceName;
      existing.tabId = String(entry.tabId ?? "");
      existing.tabTitle = String(entry.tabTitle ?? "Terminal");
      // An excluded pane's output and keys go unseen: a screen kept across
      // that gap would show a box that may have changed since. Codex's
      // screen comes back from the pty's recorded output, never from the
      // ring, which missed the gap; its flags stay.
      if (existing.excluded !== Boolean(entry.excluded)) {
        clearComposerScreen(existing);
        existing.codexScreen?.dispose();
        existing.codexScreen = null;
        existing.composerGap =
          !entry.excluded && !(existing.runtime === "codex" && seedCodexScreenFromTail(existing));
      }
      const included = existing.excluded && !entry.excluded;
      existing.excluded = Boolean(entry.excluded);
      existing.runtimeHint = layoutRuntime(entry);
      if (included) adoptEngineAgent(existing);
      // Layout updates can carry the old restore pointer after a confirmed
      // exit. A later launch in this shell supplies its own evidence.
      if (!existing.runtime && existing.runtimeHint && !existing.startupCommandSpent && !engineAgents.has(existing.paneId)) {
        existing.runtime = existing.runtimeHint;
        existing.runtimeFromScreen = false;
      }
      if (!existing.attached) attach(existing);
      continue;
    }
    added += 1;
    const watcher: PaneWatcher = {
      paneId: entry.paneId,
      workspaceId: input.workspaceId,
      workspaceName,
      tabId: String(entry.tabId ?? ""),
      tabTitle: String(entry.tabTitle ?? "Terminal"),
      excluded: Boolean(entry.excluded),
      attached: false,
      replayingTail: false,
      untap: null,
      offExit: null,
      decoder: new TextDecoder("utf-8", { fatal: false }),
      ring: "",
      carry: "",
      runtime: layoutRuntime(entry),
      runtimeHint: layoutRuntime(entry),
      state: "idle",
      turn: null,
      pendingDone: null,
      signals: emptySignals(),
      disposing: false,
      workingSince: 0,
      lastWorkingAt: 0,
      lastOscNotifyAt: 0,
      lastChunkAssertedWorking: false,
      completedTurnPending: false,
      screenIdleSince: null,
      lastUserInputAt: 0,
      lastComposerEditAt: 0,
      lastSubmitAt: 0,
      lastComposerClearAt: 0,
      composerScreen: null,
      composerGap: false,
      draftSlash: false,
      scheduled: new ScheduledWork(),
      scheduledSession: null,
      scheduledSessionAt: 0,
      savedCronsKey: null,
      screenDialogAt: 0,
      dialogWindowUntil: 0,
      lastInterruptKeyAt: 0,
      lastSubmitSource: null,
      agentPrompts: [],
      lastOutsideInputAt: 0,
      leadSessionId: null,
      unpromptedTurn: false,
      lastHookEventAt: 0,
      pendingToolCalls: 0,
      lastToolDetail: null,
      activity: emptyActivity(),
      lastTurnStartedAt: 0,
      hibernatedAt: 0,
      lastTurnEnd: null,
      finalMessage: null,
      hookFollowUp: false,
      background: new BackgroundWork(),
      backgroundSessionId: null,
      heldDone: null,
      backgroundWasActive: false,
      backgroundDrainedAt: 0,
      backgroundSummaryKey: "",
      backgroundProbeAt: 0,
      backgroundProbeInflight: false,
      lastProgramState: null,
      codexScreen: null,
      codexIdleSince: null,
      codexAwaitingIdle: false,
      codexTurnSeen: false,
      codexStarting: false,
      codexLaunchPrompted: null,
      startupCommandSpent: false,
      codexTitleBlocked: false,
      codexAnnouncedTurnIds: [],
      codexRollout: null,
      codexRolloutSince: 0,
      teammatesActive: 0,
      agentProcSeen: false,
      runtimeFromScreen: false,
      lastAgentProcCheckAt: 0,
      agentProcGone: false,
      agentProcCheckInflight: false,
      lastOutputAt: 0,
      lastEmittedState: null,
      clockBusy: false,
      clockCwds: new Set(),
      hookCwd: null,
      clockStampedAt: 0,
    };
    watchers.set(entry.paneId, watcher);
    attach(watcher);
    adoptEngineAgent(watcher);
  }
  // Panes that disappeared from this workspace's layout were closed (a pane
  // that merely moved tabs is still in the list with its new tabId).
  let removed = 0;
  for (const [paneId, watcher] of watchers) {
    if (watcher.workspaceId === input.workspaceId && !seen.has(paneId)) {
      removeWatcher(paneId);
      removed += 1;
    }
  }
  // The renderer re-syncs on every layout change; only membership changes
  // are worth a log line.
  if (added > 0 || removed > 0) {
    tanLog(
      `sync ws=${input.workspaceId} panes=${input.panes
        .map((p) => `${p?.paneId}(tab=${p?.tabId}${p?.excluded ? ",excluded" : ""})`)
        .join(" ")} watchers=${watchers.size}`,
    );
  }
  ensureSweep();
  return terminalAgentStateSnapshot(input.workspaceId);
}

function attach(w: PaneWatcher): void {
  if (w.attached) return;
  // pty.tap/onExit accept ids before the underlying session exists. Register
  // immediately so a cold-restored agent cannot print its one-shot banner
  // between pty:spawn and a waitForSpawn continuation.
  tanLog(`pane=${w.paneId} tap attached (excluded=${w.excluded})`);
  w.untap = pty.tap(w.paneId, (chunk) => {
    if (engineAgents.has(w.paneId)) return;
    try {
      onChunk(w, chunk);
    } catch (err) {
      console.warn("[terminal-agent-notify] chunk handler failed:", err);
    }
  });
  w.offExit = pty.onExit(w.paneId, (info) => {
    // Codara stopped this idle agent to save memory (agent hibernation). It
    // did not stop on its own and nothing finished: no alert, no chip state.
    // The watcher re-attaches below so the resumed agent is tracked again.
    const hibernated = info.hibernated === true;
    // The terminal this conversation left. Chat already speaks for the pane.
    const left = engineAgents.has(w.paneId) && !w.disposing;
    // Only a real non-zero exit STATUS is a crash worth alerting on. A missing
    // code (pty killed on teardown, host suspend, signal death) tells the user
    // nothing; the renderer's own pty:exit handler paints the red chip.
    const exitCode = typeof info.exitCode === "number" ? info.exitCode : null;
    if (!hibernated && !left && !w.excluded && !w.disposing && w.runtime && exitCode !== null && exitCode !== 0) {
      deliver(w, "failed", { body: `The terminal exited with code ${exitCode}.` });
    }
    if (w.disposing) {
      removeWatcher(w.paneId);
      return;
    }
    if (hibernated) {
      w.hibernatedAt = Date.now();
      tanLog(`pane=${w.paneId} hibernated`);
    } else if (!left) {
      emitPaneState(w, info.exitCode === 0 ? "done" : "error");
    }

    // Keep the watcher registration alive across a same-id respawn
    // (useTerminalSession can auto-resume a live agent after a PTY death).
    try {
      w.untap?.();
    } catch {
      /* ignore */
    }
    w.untap = null;
    w.offExit = null;
    w.attached = false;
    w.decoder = new TextDecoder("utf-8", { fatal: false });
    w.ring = "";
    w.carry = "";
    if (left) {
      attach(w);
      return;
    }
    w.runtime = w.runtimeHint;
    w.runtimeFromScreen = false;
    resetAgentSession(w);
    w.leadSessionId = null;
    w.agentPrompts = [];
    // The next process (a woken agent, a respawn) brings its own startup command.
    w.startupCommandSpent = false;
    w.lastOutputAt = 0;
    w.lastEmittedState = null;
    attach(w);
  });
  w.attached = true;

  // The tap is installed first. Node cannot interleave another pty onData
  // callback while the synchronous snapshot below is replayed, so bytes are
  // observed exactly once with no read/subscribe race.
  const recent = engineAgents.has(w.paneId) ? [] : pty.readTailChunks(w.paneId, BOOTSTRAP_TAIL_BYTES) ?? [];
  if (recent.length > 0) {
    w.replayingTail = true;
    try {
      for (const chunk of recent) onChunk(w, chunk);
    } catch (err) {
      console.warn("[terminal-agent-notify] tail replay failed:", err);
    } finally {
      w.replayingTail = false;
      // Replayed submits and command markers belong to history.
      w.turn = null;
      cancelPendingDone(w, "tail replay");
      w.lastOscNotifyAt = 0;
    }
  }
}

const paneRemovedListeners = new Set<(paneId: string) => void>();

/**
 * Called once a pane's watcher goes: its pane was closed (it left its
 * workspace's layout, or Codara disposed its terminal). A sleeping agent's
 * pane keeps its watcher.
 */
export function onTerminalPaneRemoved(listener: (paneId: string) => void): () => void {
  paneRemovedListeners.add(listener);
  return () => paneRemovedListeners.delete(listener);
}

function removeWatcher(paneId: string): void {
  const w = watchers.get(paneId);
  if (!w) return;
  tanLog(`pane=${paneId} watcher removed`);
  // Closed mid-turn: the work ends now.
  if (w.clockBusy) stampWork(w, Date.now(), true);
  watchers.delete(paneId);
  for (const listener of paneRemovedListeners) {
    try {
      listener(paneId);
    } catch {
      /* a listener's failure is its own */
    }
  }
  // A closed agent pane leaves the Agents view (and its Needs you count) now.
  if (w.runtime && !w.excluded) signalAgentBoardChanged();
  clearCodexScreen(w);
  clearComposerScreen(w);
  cancelPendingDone(w, "watcher removed");
  rearm(paneSourceKey(paneId));
  try {
    w.untap?.();
  } catch {
    /* ignore */
  }
  try {
    w.offExit?.();
  } catch {
    /* ignore */
  }
  if (watchers.size === 0 && sweepTimer) {
    clearInterval(sweepTimer);
    sweepTimer = null;
  }
}

// Everything that belongs to one agent session in the pane. A new agent
// (or the same CLI relaunched) starts with no turn and no trusted signals.
function resetAgentSession(w: PaneWatcher): void {
  w.pendingStop = undefined;
  if (w.clockBusy) stampWork(w, Date.now(), true);
  w.clockBusy = false;
  w.clockCwds.clear();
  w.hookCwd = null;
  cancelPendingDone(w, "agent session reset");
  clearCodexScreen(w);
  clearComposerScreen(w);
  w.state = "idle";
  w.turn = null;
  w.signals = emptySignals();
  w.workingSince = 0;
  w.lastWorkingAt = 0;
  w.lastOscNotifyAt = 0;
  w.lastChunkAssertedWorking = false;
  w.completedTurnPending = false;
  w.screenIdleSince = null;
  w.pendingToolCalls = 0;
  w.lastToolDetail = null;
  noteActivity(w, emptyActivity());
  w.hookFollowUp = false;
  clearBackground(w);
  w.backgroundSessionId = null;
  // Another agent in this pane inherits nothing the last one scheduled.
  // The saved copy stays: only a resume of that session holds it again.
  w.scheduled.clear();
  w.scheduledSession = null;
  w.scheduledSessionAt = 0;
  w.dialogWindowUntil = 0;
  w.lastProgramState = null;
  w.codexTurnSeen = false;
  w.codexStarting = false;
  w.codexLaunchPrompted = null;
  w.lastTurnEnd = null;
  w.codexAnnouncedTurnIds = [];
  w.codexRollout = null;
  w.codexRolloutSince = 0;
  w.teammatesActive = 0;
}

function ensureSweep(): void {
  if (sweepTimer || watchers.size === 0) return;
  sweepTimer = setInterval(() => {
    const now = Date.now();
    for (const w of watchers.values()) {
      // Self-heal a watcher whose transport was reset by an unexpected PTY
      // exit or a transient attach failure.
      if (!w.attached) attach(w);
      if (w.excluded || w.disposing) continue;
      if (engineAgents.has(w.paneId)) {
        if (w.clockBusy) stampWork(w, now, false);
        sweepBackground(w, now);
        continue;
      }
      if (checkAgentProcess(w, now)) {
        markAgentExited(w, now, "process tree");
        continue;
      }
      if (!w.runtime) continue;
      // A long tool call changes no state: still work, stamped as it goes.
      if (w.clockBusy) stampWork(w, now, false);
      sweepBackground(w, now);
      if (w.runtime === "codex") pollCodexRollout(w);
      if (w.runtime === "codex" && w.codexScreen) {
        sweepCodexScreen(w, now);
        // After the screen read, so work it first sees on this tick counts.
        closeUnstartedCodexTurn(w, now);
        continue;
      }
      if (w.runtime === "codex") closeUnstartedCodexTurn(w, now);
      // A screenless Codex with a structured source still needs the quiet
      // window to settle its chip; codexTurnEndedOnScreen sends no done there.
      if (w.signals.programStatus || (w.signals.hooks && w.runtime !== "codex")) {
        if (w.runtime === "claude") sweepTrustedClaude(w, now);
        continue;
      }
      if (w.teammatesActive > 0) {
        if (now - w.lastOutputAt >= TEAMMATE_SILENCE_MS) {
          // A running teammate repaints its strip row at least once a second;
          // byte silence this long means the counter is stale.
          tanLog(`pane=${w.paneId} teammate counter stale (silence), cleared`);
          w.teammatesActive = 0;
          // An agent already between turns was only waiting on them.
          if (w.state !== "working" && w.lastEmittedState === "background") emitPaneState(w, "idle");
        } else {
          continue;
        }
      }
      if (w.state !== "working") continue;
      const quietMs = w.completedTurnPending ? 0 : w.lastChunkAssertedWorking ? TURN_QUIET_STALL_MS : TURN_QUIET_MS;
      if (now - w.lastWorkingAt < quietMs) continue;
      w.state = "idle";
      tanLog(
        `pane=${w.paneId} turn quiet (${quietMs}ms, stall-like=${w.lastChunkAssertedWorking}, worked ${w.lastWorkingAt - w.workingSince}ms)`,
      );
      // The chip flips off "working" even when the toast gates below say no.
      emitPaneState(w, "idle");
      if (w.runtime === "codex") {
        codexTurnEndedOnScreen(w, now);
        continue;
      }
      if (!workedLongEnough(w) || now - w.lastOscNotifyAt < OSC_NOTIFY_MUTE_MS) continue;
      // The quiet window already waited; no further confirmation needed.
      requestDone(w, { origin: "heuristic", delayMs: 0 });
    }
  }, SWEEP_MS);
  sweepTimer.unref();
}

// ── Background work ───────────────────────────────────────────────────────

function clearBackground(w: PaneWatcher): void {
  w.background.clear();
  w.heldDone = null;
  w.backgroundWasActive = false;
  w.backgroundDrainedAt = 0;
  w.backgroundProbeAt = 0;
  if (w.backgroundSummaryKey) {
    w.backgroundSummaryKey = "";
    if (!w.excluded) signalAgentBoardChanged();
  }
}

function backgroundActive(w: PaneWatcher, now: number): boolean {
  return w.background.isActive(now);
}

// Background lists come only from the Claude session the pane follows: a
// nested `claude -p` (a script, a tool call) fires hooks with its own id.
function ownsBackgroundSession(w: PaneWatcher, sessionId: string | null): boolean {
  if (!sessionId) return true;
  if (!w.backgroundSessionId) w.backgroundSessionId = sessionId;
  return w.backgroundSessionId === sessionId;
}

// The pane's conversation is now `sessionId` (the user prompted it, or it
// was cleared or resumed). Work tracked for another one is not its work.
function followBackgroundSession(w: PaneWatcher, sessionId: string | null, now: number): void {
  if (!sessionId || w.backgroundSessionId === sessionId) return;
  if (w.backgroundSessionId && (w.background.size > 0 || w.background.chatTasks(now).length > 0)) {
    tanLog(`pane=${w.paneId} session ${sessionId.slice(0, 8)} replaces ${w.backgroundSessionId.slice(0, 8)}; background work cleared`);
    clearBackground(w);
  }
  w.backgroundSessionId = sessionId;
  syncBackground(w, now);
}

// Bring the chip and the Agents view in line with the pane's background work.
function syncBackground(w: PaneWatcher, now: number): void {
  const active = backgroundActive(w, now);
  if (active !== w.backgroundWasActive) {
    w.backgroundWasActive = active;
    if (!active) w.backgroundDrainedAt = now;
    tanLog(`pane=${w.paneId} background work ${active ? "running" : "over"} (${w.background.size} known)`);
    // Only the chip of an agent between turns shows it.
    if (w.state === "idle" && (w.lastEmittedState === "idle" || w.lastEmittedState === "background")) {
      emitPaneState(w, "idle");
    }
  }
  const summary = active ? w.background.summary(now) : null;
  const key = summary ? `${summary.agents}/${summary.shells}/${summary.other}` : "";
  if (key !== w.backgroundSummaryKey) {
    w.backgroundSummaryKey = key;
    if (!w.excluded && w.runtime) signalAgentBoardChanged();
  }
}

function sweepBackground(w: PaneWatcher, now: number): void {
  if (w.background.size === 0 && !w.heldDone && !w.backgroundWasActive) return;
  if (
    w.background.size > 0 &&
    !w.backgroundProbeInflight &&
    now - w.backgroundProbeAt >= BACKGROUND_PROBE_MS &&
    (w.background.paths.subagentsDir || w.background.paths.tasksDir)
  ) {
    probeBackground(w, now);
  }
  syncBackground(w, now);
  settleHeldDone(w, now);
}

// The session's files show which tasks still write: a shell's output, a
// subagent's transcript.
function probeBackground(w: PaneWatcher, now: number): void {
  w.backgroundProbeAt = now;
  w.backgroundProbeInflight = true;
  const work = w.background;
  void probeBackgroundFiles(work.paths, work.all())
    .then((signs) => {
      if (watchers.get(w.paneId) !== w) return;
      const at = Date.now();
      for (const sign of signs) {
        if (sign.modifiedAt !== null) work.noteTaskSign(sign.id, Math.min(sign.modifiedAt, at));
      }
      syncBackground(w, at);
    })
    .catch(() => undefined)
    .finally(() => {
      w.backgroundProbeInflight = false;
    });
}

// A turn ended while work it started still runs. Its "finished" waits; the
// chip says the agent works in the background.
function holdDone(w: PaneWatcher, body: string | null, now: number): void {
  w.heldDone = { body: body ?? w.heldDone?.body ?? null };
  const summary = w.background.summary(now);
  tanLog(
    `pane=${w.paneId} turn end held for background work (agents=${summary.agents} shells=${summary.shells} other=${summary.other})`,
  );
  syncBackground(w, now);
}

// The work a held turn waited on is gone. Claude normally wakes to report on
// it, and that follow-up's end finishes the turn; this covers work that ended
// or went quiet with no follow-up.
function settleHeldDone(w: PaneWatcher, now: number): void {
  const held = w.heldDone;
  if (!held) return;
  if (!turnActive(w)) {
    w.heldDone = null;
    return;
  }
  if (backgroundActive(w, now) || w.state !== "idle" || w.hookFollowUp || w.pendingDone) return;
  if (now - w.backgroundDrainedAt < BACKGROUND_DRAIN_SETTLE_MS) return;
  w.heldDone = null;
  tanLog(`pane=${w.paneId} background work over without a follow-up; announcing the held turn`);
  requestDone(w, { origin: "held", body: held.body, delayMs: 0 });
}

function sweepTrustedClaude(w: PaneWatcher, now: number): void {
  // Program status owns the chip outright.
  if (w.signals.programStatus) return;
  if (
    w.state === "working" &&
    turnActive(w) &&
    w.screenIdleSince !== null &&
    now - w.screenIdleSince >= HOOK_IDLE_SETTLE_MS &&
    now - w.lastHookEventAt >= HOOK_IDLE_SETTLE_MS
  ) {
    tanLog(`pane=${w.paneId} hook turn idle on screen without a Stop; chip -> idle`);
    w.state = "idle";
    emitPaneState(w, "idle");
  }
}

function sweepCodexScreen(w: PaneWatcher, now: number): void {
  // A turn Codex was launched with (a session's brief) paints its busy footer
  // while the servers still start, and nothing else announces it.
  if (w.codexScreen && w.codexStarting && w.codexScreen.turnState() === "working") {
    codexTurnSeen(w, now, "busy footer on screen");
  }
  if (!w.codexScreen || w.signals.programStatus || w.codexTitleBlocked) return;
  const dimensions = pty.sessionDimensions(w.paneId);
  if (dimensions) w.codexScreen.resize(dimensions.cols, dimensions.rows);
  const state = w.codexScreen.state();
  if (state === "working") {
    w.codexIdleSince = null;
    if (w.codexAwaitingIdle && w.codexScreen.hasProgressSinceCompletion()) {
      w.codexAwaitingIdle = false;
    }
    if (!w.codexAwaitingIdle) enterWorking(w, now);
  } else if (state === "idle") {
    w.codexAwaitingIdle = false;
    if (w.state === "failed") return;
    w.codexIdleSince ??= now;
    if (now - w.codexIdleSince >= 1_200) {
      const finished = w.state === "working";
      w.state = "idle";
      emitPaneState(w, "idle");
      if (finished) codexTurnEndedOnScreen(w, now);
    }
  } else {
    w.codexIdleSince = null;
  }
  // Silence and incomplete repaints cannot end a turn while the rendered
  // busy footer is still present. Only an idle frame or explicit event can.
}

// The Codex composer came back. With a structured source this is chip-only;
// otherwise it is the turn end, delayed while a structured source may still
// report it with Codex's own words.
function codexTurnEndedOnScreen(w: PaneWatcher, now: number): void {
  if (codexHasStructuredDone(w)) return;
  if (interruptedThisTurn(w, now)) {
    closeTurnSilently(w, now, "interrupted by the user");
    return;
  }
  if (!workedLongEnough(w) || now - w.lastOscNotifyAt < OSC_NOTIFY_MUTE_MS) return;
  requestDone(w, {
    origin: "heuristic",
    delayMs: codexStructuredExpected(w) ? CODEX_STRUCTURED_GRACE_MS : 0,
  });
}

// An Enter that Codex took as no turn (an empty composer, a local slash
// command, a choice in a popup) opened one here that Codex never reports the
// end of: its notify, session file and program status speak only of turns it
// ran. Left open, the pane reads as working to a relayed message and to
// session.message until its next real turn ends, while the chip and the
// session list show it idle. A late completion that names the user's input
// still starts and announces its own turn (codexCompleted).
function closeUnstartedCodexTurn(w: PaneWatcher, now: number): void {
  const turn = w.turn;
  if (!turn || turn.announced || turn.source !== "input") return;
  if (w.state !== "idle" || w.pendingDone !== null || w.lastWorkingAt >= turn.startedAt) return;
  if (now - turn.startedAt < CODEX_UNSTARTED_TURN_MS) return;
  closeTurnSilently(w, now, "the submit started no Codex turn");
  // Not an announcement: codexCompleted must not take a completion right
  // after this for a repeat of one already announced.
  turn.announcedAt = 0;
}

// Something showed a Codex turn in this session. A "working" report held back
// as start-up is now the turn's.
function codexTurnSeen(w: PaneWatcher, now: number, why: string): void {
  if (w.runtime !== "codex" || w.codexTurnSeen) return;
  w.codexTurnSeen = true;
  if (!w.codexStarting) return;
  w.codexStarting = false;
  tanLog(`pane=${w.paneId} Codex turn seen (${why}) while it reported working`);
  if (w.lastProgramState === "working" && w.state !== "blocked") enterWorking(w, now);
}

// A Codex with a prompt on its command line starts a turn of its own, maybe
// only once its servers are up; only one known to have none can report
// "working" with no turn.
function codexLaunchedWithoutPrompt(w: PaneWatcher): boolean {
  if (w.codexLaunchPrompted === null && !w.startupCommandSpent) {
    const startup = pty.sessionStartupCommand(w.paneId);
    if (startup) w.codexLaunchPrompted = codexLaunchPrompted(startup);
  }
  return w.codexLaunchPrompted === false;
}

function codexHasStructuredDone(w: PaneWatcher): boolean {
  return w.signals.codexNotify || w.signals.codexRollout;
}

function codexStructuredExpected(w: PaneWatcher): boolean {
  // The notify program rides on the launch, so a pane whose shell does not
  // wrap `codex` (fish, cmd, a remote host) never hears from it.
  if (codexNotifyInstalled && pty.sessionAgentFlagsReachCli(w.paneId)) return true;
  const record = latestSessionStart(w.paneId);
  return record?.runtime === "codex" && record.active === true && !!record.transcriptPath;
}

function hasTrustedSignals(w: PaneWatcher): boolean {
  if (w.signals.programStatus || w.signals.hooks) return true;
  return w.runtime === "codex" && codexHasStructuredDone(w);
}

// ── Turns ─────────────────────────────────────────────────────────────────

function turnActive(w: PaneWatcher): boolean {
  return w.turn !== null && !w.turn.announced;
}

// The agent itself works on the turn, rather than waiting on background work
// it started (a held turn).
function leadTurnRunning(w: PaneWatcher): boolean {
  return turnActive(w) && w.heldDone === null;
}

function startTurn(w: PaneWatcher, now: number, source: AgentTurn["source"], sessionId: string | null, submitted = true, studio = false): void {
  if (w.replayingTail) return;
  w.pendingStop = undefined;
  cancelPendingDone(w, "new turn");
  if (w.state !== "working") {
    w.workingSince = 0;
    w.lastWorkingAt = 0;
  }
  w.turn = { startedAt: now, source, sessionId, announced: false, announcedAt: 0, studio };
  stampWork(w, now, true);
  w.lastTurnStartedAt = now;
  w.finalMessage = null;
  // An empty Enter or a local slash command opens a provisional input
  // turn too. Only a submitted prompt supersedes a delegated answer.
  if (submitted) for (const listener of turnStartListeners) listener(w.paneId, now, source, studio);
  // A turn held for background work is superseded; this one is announced.
  w.heldDone = null;
  w.screenIdleSince = null;
  w.lastOscNotifyAt = 0;
  tanLog(`pane=${w.paneId} turn start (${source}${sessionId ? ` session=${sessionId.slice(0, 8)}` : ""})`);
  // A new turn is real new activity: the next alert of any kind may deliver.
  rearm(paneSourceKey(w.paneId));
}

// Esc or Ctrl+C reached the pane during the current turn, recently enough
// that an idle screen now is the user stopping it. A key from before this
// turn's submit stopped an earlier one.
function interruptedThisTurn(w: PaneWatcher, now: number): boolean {
  return (
    w.turn !== null &&
    w.lastInterruptKeyAt >= w.turn.startedAt &&
    now - w.lastInterruptKeyAt < INTERRUPT_WINDOW_MS
  );
}

// The turn is over without anything worth announcing (the user stopped it).
function closeTurnSilently(w: PaneWatcher, now: number, reason: string): void {
  w.pendingStop = undefined;
  cancelPendingDone(w, reason);
  w.heldDone = null;
  if (!w.turn || w.turn.announced) return;
  w.turn.announced = true;
  w.turn.announcedAt = now;
  tanLog(`pane=${w.paneId} turn closed without an alert (${reason})`);
}

function requestDone(
  w: PaneWatcher,
  req: {
    origin: DoneOrigin;
    delayMs: number;
    body?: string | null;
    followUp?: boolean;
  },
): void {
  if (w.replayingTail || w.excluded) return;
  if (req.body && req.body.trim()) noteActivity(w, { message: req.body.slice(0, ACTIVITY_TEXT_MAX) });
  if (!req.followUp && !turnActive(w)) {
    // A prompt given on the command line submits nothing Codara sees, so an
    // agent that reports the end of that first turn has no turn open here.
    // Nothing to alert, but a session waiting on it must hear.
    if (w.turn === null && req.origin !== "heuristic") emitTurnEnded(w, false, req.body ?? null, req.origin);
    tanLog(`pane=${w.paneId} done (${req.origin}) ignored: no unannounced turn`);
    return;
  }
  const existing = w.pendingDone;
  // A heuristic never shortens or overrides a structured pending announcement.
  if (existing && DONE_RANK[req.origin] < DONE_RANK[existing.origin]) return;
  if (existing?.timer) clearTimeout(existing.timer);
  const rank = DONE_RANK[req.origin];
  const newBody = req.body && req.body.trim() ? req.body : null;
  const keepOld = existing?.body && (!newBody || existing.bodyRank > rank);
  const pending: PendingDone = {
    timer: null,
    origin: req.origin,
    body: keepOld ? existing.body : newBody,
    bodyRank: keepOld ? existing.bodyRank : newBody ? rank : -1,
    followUp: req.followUp === true || existing?.followUp === true,
  };
  w.pendingDone = pending;
  tanLog(`pane=${w.paneId} done pending (${req.origin}, ${req.delayMs}ms)`);
  if (req.delayMs <= 0) {
    fireDone(w, pending);
    return;
  }
  pending.timer = setTimeout(() => fireDone(w, pending), req.delayMs);
  pending.timer.unref?.();
}

function fireDone(w: PaneWatcher, pending: PendingDone): void {
  if (w.pendingDone !== pending || watchers.get(w.paneId) !== w) return;
  w.pendingDone = null;
  if (pending.timer) clearTimeout(pending.timer);
  if (!pending.followUp && !turnActive(w)) return;
  const now = Date.now();
  // The turn ended but work it started still runs and will wake the agent:
  // the agent is not done, so neither is the turn.
  if (!pending.followUp && backgroundActive(w, now)) {
    holdDone(w, pending.body, now);
    return;
  }
  const startedAt = w.turn && !w.turn.announced ? w.turn.startedAt : null;
  if (w.turn) {
    w.turn.announced = true;
    w.turn.announcedAt = now;
  }
  // The earlier turn alert for this source already went out; the drained
  // background work is new information.
  if (pending.followUp) rearm(paneSourceKey(w.paneId));
  deliver(w, "done", {
    body: pending.body,
    durationMs: startedAt !== null ? now - startedAt : null,
    // What still runs once the turn is announced: services such as a dev
    // server, or work that went quiet.
    backgroundRunning: pending.followUp ? 0 : w.background.size,
    followUp: pending.followUp,
    origin: pending.origin,
  });
}

function cancelPendingDone(w: PaneWatcher, reason: string, onlyBelow?: DoneOrigin): void {
  const pending = w.pendingDone;
  if (!pending) return;
  if (onlyBelow && DONE_RANK[pending.origin] >= DONE_RANK[onlyBelow]) return;
  if (pending.timer) clearTimeout(pending.timer);
  w.pendingDone = null;
  tanLog(`pane=${w.paneId} pending done (${pending.origin}) cancelled: ${reason}`);
}

// The agent stopped for the user. Only inside a turn: launch-time trust and
// login screens are answered by someone who is looking at the pane.
function needsYou(w: PaneWatcher, now: number, body: string | null, why: string, auth = false): void {
  noteQuestion(w, body);
  // In Chat nothing asks at launch, so a question outside a turn comes from
  // work the agent left running.
  if (!turnActive(w) && w.state !== "working" && !engineAgents.has(w.paneId)) {
    if (w.state !== "blocked") tanLog(`pane=${w.paneId} prompt outside a turn (${why}), no alert`);
    w.state = "blocked";
    emitPaneState(w, "blocked");
    return;
  }
  const wasBlocked = w.state === "blocked";
  w.state = "blocked";
  w.screenIdleSince = null;
  emitPaneState(w, "blocked");
  cancelPendingDone(w, "agent is waiting for an answer");
  if (wasBlocked && !w.authPrompts) return;
  if (auth) {
    const prompts = w.authPrompts ??= new Set();
    if (prompts.has(body ?? "") || prompts.size >= 32) return;
    prompts.add(body ?? "");
  } else if (wasBlocked) {
    // A real permission request following a login must still alert.
    w.authPrompts = undefined;
    noteActivity(w, { question: body });
    rearm(paneSourceKey(w.paneId));
  }
  if (now - w.lastOscNotifyAt < OSC_NOTIFY_MUTE_MS) return;
  tanLog(`pane=${w.paneId} needs you (${why})`);
  // Working again after an announced turn (a background follow-up) is new
  // activity; the finished alert must not swallow this prompt.
  if (!turnActive(w)) rearm(paneSourceKey(w.paneId));
  deliver(w, "blocked", { body, auth });
}

// A prompt the agent was waiting on got its answer. A later prompt in the
// same turn is new and must be allowed to alert.
function promptResolved(w: PaneWatcher, now: number): void {
  if (w.state !== "blocked") return;
  rearm(paneSourceKey(w.paneId));
  // A background agent's prompt, answered while the lead waits on it.
  if (w.heldDone && !w.hookFollowUp) {
    w.state = "idle";
    emitPaneState(w, "idle");
    return;
  }
  enterWorking(w, now);
}

// A failed turn (a usage limit, an API error) leaves the chip on "error"
// until something shows the agent works again. With program status the chip
// follows Claude's reports, but Claude can report "working" straight through
// the failure, so no new transition arrives and a pane that went back to work
// read failed for the rest of its session. A prompt the agent takes up, or a
// tool call of its own, is that sign. Hooks of a `claude -p` that a shell in
// the pane runs count too: they come from the same account, so a run that
// gets that far shows the limit is gone.
function recoverFromFailure(w: PaneWatcher, now: number, why: string): void {
  if (w.state !== "failed") return;
  tanLog(`pane=${w.paneId} working again after a failed turn (${why})`);
  enterWorking(w, now);
}

// Enter (or stay in) the heuristic working state.
//
// Deliberately does NOT start a turn or rearm the policy: a stream re-match of
// the working footer is not proof of a NEW turn (a mid-turn stall resumes
// through here too). Turns start on a submit.
function enterWorking(w: PaneWatcher, now: number): void {
  // These CLIs have no prompt hook for their first command-line turn.
  // Arm it once on work, never on a startup banner or an idle redraw.
  if (!w.turn && !w.startupCommandSpent && !w.replayingTail && delegatedPane(w)) {
    w.startupCommandSpent = true;
    startTurn(w, now, "prompt", null);
  }
  w.completedTurnPending = false;
  w.screenIdleSince = null;
  cancelPendingDone(w, "working again", "program");
  if (w.state !== "working") {
    w.workingSince = now;
    tanLog(`pane=${w.paneId} state -> working (was ${w.state})`);
    emitPaneState(w, "working");
  } else if (w.lastEmittedState === "background") {
    // The lead resumed while teammates still run (heuristic panes).
    emitPaneState(w, "working");
  }
  w.state = "working";
  w.lastWorkingAt = now;
}

// Bracketed pastes can contain newlines without submitting anything, and
// Alt+Enter / Shift+Enter insert a newline in agent composers.
const PASTE_RE = /\x1b\[200~[\s\S]*?(?:\x1b\[201~|$)/g;
const TERMINAL_REPLY_RE =
  /^(?:\x1b\[[?>=]?[\d;:]*(?:[cnRt]|\$y)|\x1b\[[IO]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1bP[^\x1b]*\x1b\\|\x1b\[<[\d;]*[mM])+$/;

function isSubmit(data: string): boolean {
  return /\r/.test(data.replace(PASTE_RE, "").replace(/\x1b\r/g, ""));
}

// Keys that cannot put text into an agent's input box: a lone Esc, Ctrl+C,
// Backspace and Delete, Left/Right, Home/End and PageUp/PageDown (with or
// without modifiers), and the agents' view toggles: Shift+Tab (Claude Code's
// permission mode), Ctrl+O (transcript), Ctrl+T (task list) and Ctrl+L
// (redraw). Up and Down are not here: they recall earlier prompts into the
// box. Text typed before any of these still counts as unsent.
const NO_TEXT_KEYS_RE =
  /^(?:\x1b|\x03|\x7f|\x08|\x0c|\x0f|\x14|\x1b\[Z|\x1b\[3~|\x1b(?:\[(?:1;\d+)?|O)[CDHF]|\x1b\[(?:[1478]|5|6)(?:;\d+)?~)+$/;

function canLeaveText(data: string | undefined): boolean {
  return data === undefined || !NO_TEXT_KEYS_RE.test(data);
}

// Ctrl+C with text in the box empties it in Claude Code, Codex and Pi (a
// second press on an empty box quits), but only while the agent sits at its
// prompt. During a turn it interrupts and in a dialog it dismisses, and a
// draft can survive either, so then it clears nothing. Grok's composer is not
// known to clear, so its unsent text stays unsent.
function ctrlCEmptiesComposer(w: PaneWatcher, data: string | undefined): boolean {
  if (data !== "\x03") return false;
  if (w.runtime !== "claude" && w.runtime !== "codex" && w.runtime !== "pi") return false;
  return (
    w.state === "idle" &&
    w.lastEmittedState !== "blocked" &&
    !turnActive(w) &&
    w.pendingToolCalls === 0 &&
    w.pendingDone === null &&
    !screenDialogOpen(w)
  );
}

// A startup dialog holds a pane this long at most: sleeping one loses
// nothing (the dialog comes back on --resume), so it never holds for good.
const SCREEN_DIALOG_HOLD_MS = 10 * 60_000;
const STARTUP_DIALOG_WINDOW_MS = 2 * 60_000;
function screenDialogOpen(w: PaneWatcher, now = Date.now()): boolean {
  return (
    w.screenDialogAt > 0 &&
    w.screenDialogAt > Math.max(w.lastUserInputAt, w.lastTurnStartedAt) &&
    now - w.screenDialogAt < SCREEN_DIALOG_HOLD_MS
  );
}

// Keys that could leave text in the box came after the last submit and the
// last clear. A belief from keys only: Backspace, Esc or a removed paste can
// empty the box without it knowing.
function draftBelieved(w: PaneWatcher): boolean {
  return w.lastComposerEditAt > Math.max(w.lastSubmitAt, w.lastComposerClearAt);
}

// A key's echo reaches the screen this long after the key at most, and a
// frame split over several chunks arrives within this quiet time: a read
// sooner may see the box before the key or half drawn.
const COMPOSER_ECHO_MS = 1_000;
const COMPOSER_QUIET_MS = 500;
// Seed the screen with what a reloaded view replays: the pty's tail.
const COMPOSER_SEED_BYTES = 4 * 1024 * 1024;

// The agent's input box as its screen shows it now, for the unsent-text
// rule only; null when it cannot be read (another runtime, a
// screen not kept or still parsing, a key or output a moment ago, a layout
// not recognized).
function composerOnScreen(w: PaneWatcher, now: number, sending: boolean): ComposerReading | null {
  if (w.runtime !== "claude" && w.runtime !== "codex" && !(sending && w.runtime === "pi")) return null;
  if (now - w.lastUserInputAt < COMPOSER_ECHO_MS || now - w.lastOutputAt < COMPOSER_QUIET_MS) return null;
  const dimensions = pty.sessionDimensions(w.paneId);
  if (!dimensions) return null;
  if (w.runtime === "codex") {
    return w.composerGap ? null : (w.codexScreen?.composer(dimensions.cols, dimensions.rows) ?? null);
  }
  return w.composerScreen?.read(w.runtime, dimensions.cols, dimensions.rows) ?? null;
}

/**
 * Before judging a pane whose keys suggest unsent text, have the screen
 * ready to read its box. Claude's and Pi's are built here from the pty's
 * tail and kept, fed every chunk, until the text is sent or cleared; Codex
 * keeps one anyway. Resolves once the screen has parsed every byte so far.
 */
export function prepareTerminalAgentComposer(paneId: string, purpose?: "send"): Promise<void> {
  const w = watchers.get(paneId);
  if (!w || w.excluded || !draftBelieved(w)) return Promise.resolve();
  if (w.runtime === "codex") return w.codexScreen?.settled() ?? Promise.resolve();
  if (w.runtime !== "claude" && !(purpose === "send" && w.runtime === "pi")) return Promise.resolve();
  if (!w.composerScreen) {
    const dimensions = pty.sessionDimensions(paneId);
    if (!dimensions) return Promise.resolve();
    const screen = new AgentComposerScreen(dimensions.cols, dimensions.rows);
    for (const chunk of pty.readTailChunks(paneId, COMPOSER_SEED_BYTES) ?? []) screen.write(chunk);
    w.composerScreen = screen;
    tanLog(`pane=${paneId} input box read from the screen from now on`);
  }
  return w.composerScreen.settled();
}

export function codexRewindScreen(paneId: string): CodexTerminalScreen | null {
  const w = watchers.get(paneId);
  if (!w || w.runtime !== "codex" || w.excluded || w.composerGap || !w.codexScreen) return null;
  const dimensions = pty.sessionDimensions(paneId);
  return dimensions && w.codexScreen.matchesSize(dimensions.cols, dimensions.rows) ? w.codexScreen : null;
}

const AGENT_PROMPTS_KEPT = 8;
const flatText = (text: string): string => text.replace(/\s+/g, " ").trim();

/** Text the user did not write is being submitted in this pane: another session's, or Studio's own line. */
export function noteTerminalAgentPrompt(paneId: string, text: string, studio = false): void {
  const w = watchers.get(paneId);
  const flat = flatText(text);
  // An answer to a dialog becomes no prompt: kept, it would later pass the
  // user's own "1" off as the agent's.
  if (w && (w.state === "blocked" || screenDialogOpen(w))) return;
  if (w && flat) w.agentPrompts = [...w.agentPrompts, { text: flat, studio }].slice(-AGENT_PROMPTS_KEPT);
}

// Whether a prompt is only text noted above. Matched by its words, not by the
// newest submit: the user's own message may wait in the same queue, and
// several queued ones may come as one prompt. "studio" when all of it is
// Studio's own notices.
function takeAgentPrompt(w: PaneWatcher, prompt: string): "agent" | "studio" | null {
  const left = [...w.agentPrompts];
  let rest = flatText(prompt);
  if (!rest) return null;
  let studio = true;
  while (rest) {
    const index = left.findIndex(({ text }) => rest === text || rest.startsWith(`${text} `));
    if (index < 0) return null;
    studio &&= left[index].studio;
    rest = rest.slice(left[index].text.length).trim();
    left.splice(index, 1);
  }
  w.agentPrompts = left;
  return studio ? "studio" : "agent";
}

// codara-codex-notify.py cuts each input message to this many characters.
const CODEX_INPUT_CHARS = 200;

// The same for Codex's notify, whose input messages are the whole
// conversation's, oldest first: the newest one is the turn's.
function takeAgentInput(w: PaneWatcher, inputs: unknown[]): "agent" | "studio" | null {
  const newest = inputs.filter((m): m is string => typeof m === "string").at(-1) ?? "";
  const origin = takeAgentPrompt(w, newest);
  if (origin || [...newest].length < CODEX_INPUT_CHARS) return origin;
  const start = flatText(newest);
  const index = start ? w.agentPrompts.findIndex(({ text }) => text.startsWith(start)) : -1;
  if (index < 0) return null;
  const [taken] = w.agentPrompts.splice(index, 1);
  return taken.studio ? "studio" : "agent";
}

// User keystrokes / injected input reached this pane's pty. A submit starts a
// turn; other keys only matter as answers to a prompt or as an interrupt.
// `data` undefined means an injected prompt that was submitted; `agentText`
// is its text when the user did not write it (noteTerminalAgentPrompt), and
// `studio` marks a notice of Studio's own, which takes no delegated session over.
export function noteTerminalUserInput(paneId: string, data?: string, agentText?: string, now = Date.now(), studio = false): CodexTerminalScreen | undefined {
  // xterm's onData also carries device replies, focus reports and mouse
  // reports. None of them is the user acting on the agent.
  if (data !== undefined && TERMINAL_REPLY_RE.test(data)) return;
  const w = watchers.get(paneId);
  if (!w || w.excluded || engineAgents.has(paneId)) return;
  // Judged before this key counts as input: it may be the one that answers
  // a dialog, and a Ctrl+C there dismisses the dialog, not the draft.
  const clears = ctrlCEmptiesComposer(w, data);
  // A key pressed while a dialog is up answers the dialog and puts nothing
  // in the input box. Text typed into a dialog's own field goes with the
  // dialog, which holds the pane as waiting-on-user while it is up.
  const answersDialog = w.state === "blocked" || screenDialogOpen(w, now);
  // Text typed before this key and not yet sent or cleared, for the Catch-up feed.
  const draftBefore = draftBelieved(w);
  const typed = data === undefined ? "" : data.replace(/\x1b\[[0-9;]*[~A-Za-z]/g, "").replace(/[\r\n]/g, "");
  if (typed && !draftBefore && !answersDialog && canLeaveText(data)) w.draftSlash = typed.startsWith("/");
  w.lastUserInputAt = now;
  if (!studio) w.lastOutsideInputAt = now;
  // Enter in Codex's rewind picker restores a draft even on a failed
  // revert. Treat it as an edit so Chat cannot append a send to that text.
  if (data === "\r" && w.codexScreen?.inRewindPicker()) {
    w.lastComposerEditAt = now;
    return w.codexScreen;
  }
  if (canLeaveText(data) && !answersDialog) w.lastComposerEditAt = now;
  if (clears) {
    w.lastComposerClearAt = now;
    clearComposerScreen(w);
    w.composerGap = false;
  }
  if (data !== undefined && (data === "\x1b" || data.includes("\x03"))) {
    w.lastInterruptKeyAt = now;
  }
  // Any key while a prompt is up is the user answering it.
  if (w.state === "blocked") rearm(paneSourceKey(paneId));
  if (data !== undefined && !isSubmit(data)) return;
  // A prompt sent in, or text typed before or with this Enter that is not a
  // slash command (/status goes to Codex, not to the agent): a message.
  const sentText = !answersDialog && (data === undefined || ((typed !== "" || draftBefore) && !w.draftSlash));
  w.lastSubmitAt = now;
  clearComposerScreen(w);
  w.composerGap = false;
  if (sentText) w.lastSubmitSource = data === undefined ? "injected" : "typed";
  if (agentText !== undefined && !answersDialog) noteTerminalAgentPrompt(paneId, agentText, studio);
  if (!answersDialog) codexTurnSeen(w, now, "submit");
  // Enter while a turn runs queues a message or answers a dialog; the turn
  // already exists. A submit that started no work (an empty prompt, a local
  // slash command, a turn the user stopped) leaves an idle turn behind, and
  // the turn being timed is the one this submit starts.
  if (turnActive(w) && (w.state !== "idle" || w.pendingDone !== null)) {
    // The agent can take a message up within the running turn, with no turn
    // start of its own. The session store compares the submission time with
    // the parent's prompt so a user steering either kind of turn owns the tab.
    if (sentText && !studio) for (const listener of turnStartListeners) listener(paneId, now, "input", false);
    return;
  }
  startTurn(w, now, "input", null, sentText, studio);
  // Codex has no prompt hook: a message sent at its prompt answers what it
  // asked now, not when the turn it starts ends (Claude's comes from
  // UserPromptSubmit).
  if (w.runtime === "codex" && sentText && w.turn && !w.replayingTail) {
    w.turn.promptReported = true;
    emitAgentReport(w, { kind: "prompt", sessionId: null, message: null, ...(agentText !== undefined ? { fromAgent: true } : {}) });
  }
}

// The host slept: the wall-clock gap is not byte silence. Restart the quiet
// window so the first sweep after wake doesn't read the gap as a finish.
export function noteHostResume(): void {
  const now = Date.now();
  for (const w of watchers.values()) {
    if (w.state !== "working") continue;
    w.lastWorkingAt = now;
    w.lastOutputAt = now;
    if (w.screenIdleSince !== null) w.screenIdleSince = now;
    tanLog(`pane=${w.paneId} host resume, quiet window restarted`);
  }
}

// ── Hooks ─────────────────────────────────────────────────────────────────

function stringField(payload: Record<string, unknown> | null, key: string): string | null {
  const value = payload?.[key];
  return typeof value === "string" && value.length > 0 ? value : null;
}

function hookToolName(payload: Record<string, unknown> | null): string {
  const value = payload?.tool_name ?? payload?.toolName ?? payload?.tool;
  return typeof value === "string" ? value : "";
}

function oneLine(text: string, max: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1).trimEnd()}…` : flat;
}

// A short, plain-text line from an agent's final message: markdown markers
// dropped, code blocks skipped, cut at a sentence boundary when one is near.
export function summarizeAgentMessage(text: unknown, max = SUMMARY_MAX_CHARS): string | null {
  if (typeof text !== "string") return null;
  const plain = text
    .replace(/```[\s\S]*?(?:```|$)/g, " ")
    .replace(/^\s{0,3}#{1,6}\s+/gm, "")
    .replace(/^\s*(?:[-*+]|\d+[.)])\s+/gm, "")
    .replace(/^\s*>\s?/gm, "")
    .replace(/^\s*\|.*\|\s*$/gm, " ")
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/(\*\*|__|~~)(.+?)\1/g, "$2")
    .replace(/`([^`]*)`/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
  if (!plain) return null;
  if (plain.length <= max) return plain;
  const window = plain.slice(0, max);
  const sentenceEnd = Math.max(window.lastIndexOf(". "), window.lastIndexOf("! "), window.lastIndexOf("? "));
  if (sentenceEnd >= max * 0.5) return window.slice(0, sentenceEnd + 1);
  return `${window.slice(0, max - 1).trimEnd()}…`;
}

// What a pending tool call wants to do, in words a permission alert can show.
export function describeToolCall(toolName: string, input: unknown): string | null {
  if (!toolName) return null;
  const args = input && typeof input === "object" ? (input as Record<string, unknown>) : {};
  const text = (key: string): string | null => (typeof args[key] === "string" && args[key] ? (args[key] as string) : null);
  const file = text("file_path") ?? text("notebook_path") ?? text("path");
  let detail: string | null = null;
  if (toolName === "Bash") detail = text("command");
  else if (file) detail = path.basename(file);
  else detail = text("url") ?? text("pattern") ?? text("description") ?? text("query");
  const name = toolName.startsWith("mcp__") ? toolName.split("__").slice(2).join("__") || toolName : toolName;
  return oneLine(detail ? `${name}: ${detail}` : name, DETAIL_MAX_CHARS);
}

function questionText(input: unknown): string | null {
  if (!input || typeof input !== "object") return null;
  const questions = (input as { questions?: unknown }).questions;
  if (Array.isArray(questions)) {
    for (const entry of questions) {
      const question = entry && typeof entry === "object" ? (entry as { question?: unknown }).question : null;
      if (typeof question === "string" && question.trim()) return oneLine(question, SUMMARY_MAX_CHARS);
    }
  }
  const question = (input as { question?: unknown }).question;
  return typeof question === "string" && question.trim() ? oneLine(question, SUMMARY_MAX_CHARS) : null;
}

// Claude Code hook events (and the Codex notify program's events) for a pane
// the user opened themselves, routed here by hook-watcher.ts.
export function noteTerminalHookEvent(
  paneId: string,
  hookName: string,
  payload: Record<string, unknown> | null = null,
  // The hook's own ISO stamp, from when the CLI wrote it.
  writtenAt: string | null = null,
): "nested" | void {
  const w = watchers.get(paneId);
  if (!w || w.excluded) return;
  const now = Date.now();
  const hookAt = writtenAt ? Date.parse(writtenAt) : NaN;
  const engine = engineAgents.get(paneId);
  if (engine) {
    if (engine.runtime !== "claude" || !engine.sessionId || stringField(payload, "session_id") !== engine.sessionId) return "nested";
    const cwd = stringField(payload, "cwd");
    if (cwd && path.isAbsolute(cwd)) w.hookCwd = cwd;
    return;
  }
  if (hookName === "CodexNotify") {
    handleCodexNotify(w, now, payload);
    return;
  }
  // Claude hooks only. A pane running another agent can still host a nested
  // `claude -p` (a tool call, a script); its hooks say nothing about that agent.
  if (w.runtime !== null && w.runtime !== "claude") return "nested";
  w.lastHookEventAt = now;
  if (!w.signals.hooks) {
    w.signals.hooks = true;
    tanLog(`pane=${w.paneId} Claude hooks active`);
  }
  const agentId = stringField(payload, "agent_id");
  const sessionId = stringField(payload, "session_id");
  // A one-shot `claude -p` run inside the pane fires hooks with the same pane
  // id. While the user's turn is open, only its own session counts.
  // The lead's own hooks count also when a one-shot's prompt opened the turn.
  const nested =
    sessionId !== null && sessionId !== w.leadSessionId && turnActive(w) && w.turn?.sessionId != null && sessionId !== w.turn.sessionId;
  if (nested) return "nested";
  // The first session seen leads the pane until it ends.
  if (!agentId && hookName !== "SessionEnd") w.leadSessionId ??= sessionId;
  // Every hook a background agent fires shows it still works.
  if (agentId) w.background.noteTaskSign(agentId, now);
  // Where the agent is now: its Bash tool may have moved since the start.
  const hookCwd = stringField(payload, "cwd");
  if (hookCwd && path.isAbsolute(hookCwd)) {
    w.hookCwd = hookCwd;
    // Every folder it passes through, also between two stamps.
    if (w.clockBusy) addClockCwd(w.clockCwds, hookCwd);
  }
  if (w.clockBusy) stampWork(w, now, false);
  switch (hookName) {
    case "UserPromptSubmit": {
      if (agentId) return;
      w.pendingStop = undefined;
      const prompt = stringField(payload, "prompt") ?? "";
      followBackgroundSession(w, sessionId, now);
      w.pendingToolCalls = 0;
      // No call is pending, so no tool is running (a follow-up too), and the
      // last turn's step is not this one's.
      noteActivity(w, { tool: null, step: null });
      recoverFromFailure(w, now, "prompt submitted");
      if (/^\s*<task-notification>/.test(prompt)) {
        w.unpromptedTurn = true;
        // A background task reporting back. Claude works on it, but nobody
        // submitted anything. Studio's own message from the pane's mailbox
        // (pane-mailbox.ts) starts a turn, as the line it typed before did.
        if (prompt.includes(`FileChanged": ${STUDIO_MAILBOX_LABEL}`) && !turnActive(w)) startTurn(w, now, "prompt", sessionId, true, true);
        else w.hookFollowUp = true;
        if (!w.signals.programStatus) enterWorking(w, now);
        return;
      }
      w.hookFollowUp = false;
      w.unpromptedTurn = false;
      const typed = w.lastSubmitSource === "typed";
      w.lastSubmitSource = null;
      // Only the session on screen takes keys, so a typed prompt is the lead's.
      if (typed && sessionId) w.leadSessionId = sessionId;
      const fromAgent = takeAgentPrompt(w, prompt);
      // A typed notice can arrive during the Stop debounce. Starting its turn
      // would cancel the delegated answer before the session store receives it.
      if (fromAgent === "studio" && w.pendingDone) fireDone(w, w.pendingDone);
      emitAgentReport(w, { kind: "prompt", sessionId, message: null, prompt, typed, ...(fromAgent ? { fromAgent: true } : {}), ...(w.lastInterruptKeyAt ? { interruptAt: w.lastInterruptKeyAt } : {}) });
      noteActivity(w, { prompt: oneLine(prompt, SUMMARY_MAX_CHARS) || null, question: null, tool: null });
      if (turnActive(w) && w.turn?.source === "input" && now - w.turn.startedAt < 10_000) {
        w.turn.source = "prompt";
        w.turn.sessionId = sessionId;
      } else {
        startTurn(w, now, "prompt", sessionId, true, fromAgent === "studio");
      }
      if (!w.signals.programStatus) enterWorking(w, now);
      return;
    }
    case "PreToolUse": {
      const tool = hookToolName(payload);
      const input = payload?.tool_input ?? payload?.toolInput;
      w.pendingToolCalls += 1;
      const scheduledNote = w.scheduled.toolStarted(tool, input, now);
      if (scheduledNote) tanLog(`pane=${w.paneId} ${scheduledNote}`);
      w.lastToolDetail = describeToolCall(tool, input);
      // The lead's step stays the headline while a subagent it started works.
      const step = agentId ? null : agentStepText(tool, input);
      noteActivity(w, step ? { tool: w.lastToolDetail, step } : { tool: w.lastToolDetail });
      if (!agentId) {
        w.pendingStop = undefined;
        cancelPendingDone(w, `lead tool call ${tool}`);
        recoverFromFailure(w, now, `lead tool call ${tool}`);
      }
      if (tool === "AskUserQuestion") {
        if (!w.signals.programStatus) needsYou(w, now, questionText(input) ?? "Has a question for you.", "AskUserQuestion");
        return;
      }
      if (tool === "ExitPlanMode") {
        if (!w.signals.programStatus) needsYou(w, now, "A plan is ready for your review.", "ExitPlanMode");
        return;
      }
      if (w.signals.programStatus) return;
      if (w.state === "blocked") promptResolved(w, now);
      // A background agent's tool calls are not the lead working.
      else if (leadTurnRunning(w) || w.hookFollowUp) enterWorking(w, now);
      return;
    }
    case "PostToolUse":
    case "PostToolUseFailure":
      w.pendingToolCalls = Math.max(0, w.pendingToolCalls - 1);
      if (hookName === "PostToolUse" && hookToolName(payload) === "Bash" && sessionId && sessionId === w.backgroundSessionId) {
        w.background.noteShellLaunch(payload?.tool_input ?? payload?.toolInput, payload?.tool_response ?? payload?.toolResponse, now);
      }
      {
        const scheduledNote = w.scheduled.toolFinished(
          hookToolName(payload),
          payload?.tool_input ?? payload?.toolInput,
          payload?.tool_response ?? payload?.toolResponse,
          hookName === "PostToolUseFailure",
          now,
        );
        if (scheduledNote) tanLog(`pane=${w.paneId} ${scheduledNote}`);
        // A tool hook left from before a restart, replayed before the pane's
        // resume, must not forget the holds that resume will need.
        if (w.scheduledSession !== null && !(Number.isFinite(hookAt) && hookAt < w.scheduledSessionAt)) {
          saveCronHolds(w, now, sessionId);
        }
      }
      // The board shows the tool running now, not the last one that ran.
      if (w.pendingToolCalls === 0 && w.activity.tool !== null) noteActivity(w, { tool: null });
      if (w.signals.programStatus) return;
      if (w.state === "blocked") promptResolved(w, now);
      return;
    case "Notification": {
      const type = stringField(payload, "notification_type") ?? "";
      // idle_prompt repeats a finished turn a minute later; agent_completed
      // is a background agent, not the lead turn.
      if (!/^(?:permission_prompt|elicitation_dialog|agent_needs_input)$/.test(type)) return;
      if (w.signals.programStatus) return;
      const message = stringField(payload, "message");
      const body =
        type === "permission_prompt" && w.lastToolDetail
          ? `Permission for ${w.lastToolDetail}`
          : message
            ? oneLine(message, SUMMARY_MAX_CHARS)
            : null;
      needsYou(w, now, body, `Notification ${type}`);
      return;
    }
    case "Stop":
    case "StopFailure":
      if (agentId) return;
      w.pendingStop = undefined;
      if (hookName === "Stop" && sessionId && payload && stringField(payload, "transcript_path") &&
          typeof payload.last_assistant_message === "string" && readClaudeTranscript) {
        checkClaudeStop(w, sessionId, payload, readClaudeTranscript);
        return;
      }
      w.scheduled.turnEnded();
      handleClaudeStop(w, now, hookName, payload);
      return;
    case "SubagentStop":
      // Never a lead-turn boundary, and not the end of a background agent
      // either: one stops and resumes many times while it waits on its own
      // work. Its list of the session's background tasks is still current.
      if (ownsBackgroundSession(w, sessionId)) {
        w.background.applyHookList(payload?.background_tasks, now, claudeBackgroundPaths(payload));
        syncBackground(w, now);
      }
      return;
    case "PreCompact":
      if (!agentId) noteActivity(w, { tool: COMPACTING_CONTEXT });
      return;
    case "SessionStart": {
      const source = stringField(payload, "source") ?? "";
      // compact fires inside a turn.
      if (source === "compact") {
        if (!agentId && w.activity.tool === COMPACTING_CONTEXT) noteActivity(w, { tool: null });
        return;
      }
      // Only /clear replaces a lead that has not ended. The user's last Enter
      // says nothing here: `! ./script` may start a `claude -p` run.
      if (sessionId && source === "clear") w.leadSessionId = sessionId;
      // The Enter that started this session (a command typed in the shell,
      // or /clear) does not make its first prompt typed: a brief given on
      // the command line is not the user's question.
      w.lastSubmitSource = null;
      closeTurnSilently(w, now, `session ${source || "start"}`);
      w.turn = null;
      w.pendingToolCalls = 0;
      // A resume of the same session restores its cron jobs (Claude Code's
      // scheduled-tasks docs) but not a pending wake-up: keep the crons held.
      // After /clear the same process may keep its wake-ups and crons (not
      // checked on the real CLI), so they stay. Any other start has nothing
      // scheduled. Every hold kept here still ends on its own. A resume after
      // a Studio restart holds again what was saved for that session.
      if (source === "resume" && sessionId && (w.scheduledSession === null || w.scheduledSession === sessionId)) {
        w.scheduled.resumed();
        restoreCronHolds(w, sessionId, stringField(payload, "transcript_path"), now);
      } else if (source !== "clear") {
        w.scheduled.clear();
      }
      w.scheduledSession = sessionId ?? null;
      w.scheduledSessionAt = Number.isFinite(hookAt) ? hookAt : 0;
      saveCronHolds(w, now, sessionId);
      w.screenDialogAt = 0;
      w.dialogWindowUntil = source === "startup" || source === "" ? now + STARTUP_DIALOG_WINDOW_MS : 0;
      noteActivity(w, { tool: null });
      followBackgroundSession(w, sessionId, now);
      w.hookFollowUp = false;
      return;
    }
    case "SessionEnd": {
      // Only a session the user ended (/exit, /clear, a logout). A stop for
      // memory (agent hibernation) or Codara quitting ends it as "other",
      // and its open asks must still be there when it is resumed.
      const userEnded = /^(?:prompt_input_exit|clear|logout)$/.test(stringField(payload, "reason") ?? "");
      if (userEnded) {
        emitAgentReport(w, { kind: "ended", sessionId, message: null });
      }
      if (sessionId === w.leadSessionId) w.leadSessionId = null;
      closeTurnSilently(w, now, "session end");
      w.pendingToolCalls = 0;
      // The end of the process before a resume (Codara quitting, replayed
      // from the hook backlog after the restart) is not this one's end.
      if (!(Number.isFinite(hookAt) && hookAt < w.scheduledSessionAt)) {
        w.scheduled.clear();
        // A session ended for another reason may be resumed (a restored
        // pane): its saved holds stay for that resume.
        if (userEnded) saveCronHolds(w, now, sessionId);
      }
      // The session's background work ends with it.
      if (sessionId && sessionId === w.backgroundSessionId) {
        clearBackground(w);
        if (w.state === "idle" && w.lastEmittedState === "background") emitPaneState(w, "idle");
      }
      return;
    }
    default:
      // SubagentStart is never a lead-turn boundary.
      return;
  }
}

// Saves the pane's cron holds with its session record when they changed. An
// empty list forgets the pane's saved holds.
function saveCronHolds(w: PaneWatcher, now: number, hookSessionId: string | null): void {
  const sessionId = w.scheduledSession ?? hookSessionId;
  if (!sessionId) return;
  const crons = w.scheduled.savedCrons(now);
  const key = crons.length === 0 ? "" : `${sessionId} ${JSON.stringify(crons)}`;
  if (key === w.savedCronsKey) return;
  w.savedCronsKey = key;
  saveSessionCronHolds(w.paneId, sessionId, crons);
}

// Only the end of a long transcript is read: what the session did while
// Studio was closed is at its end.
const TRANSCRIPT_TAIL_BYTES = 8 * 1024 * 1024;

async function transcriptTailSince(file: string, since: number): Promise<string | null> {
  const handle = await fs.promises.open(file, "r");
  try {
    const { size, mtimeMs } = await handle.stat();
    if (mtimeMs <= since) return null;
    const length = Math.min(size, TRANSCRIPT_TAIL_BYTES);
    const buffer = Buffer.alloc(length);
    await handle.read(buffer, 0, length, size - length);
    return buffer.toString("utf8");
  } finally {
    await handle.close();
  }
}

// A resume of the same session: hold again the crons saved for it, and drop
// those its transcript shows deleted where Studio did not see it.
function restoreCronHolds(w: PaneWatcher, sessionId: string, transcriptPath: string | null, now: number): void {
  const saved = savedSessionCronHolds(w.paneId, sessionId);
  if (!saved) return;
  const note = w.scheduled.restore(saved.crons, now);
  if (note) tanLog(`pane=${w.paneId} ${note}`);
  if (!transcriptPath || !path.isAbsolute(transcriptPath) || w.scheduled.savedCrons(now).length === 0) return;
  transcriptTailSince(transcriptPath, saved.savedAt).then(
    (text) => {
      if (text === null || watchers.get(w.paneId) !== w || w.scheduledSession !== sessionId) return;
      const gone = w.scheduled.deletedElsewhere(cronDeletesInTranscript(text, saved.savedAt));
      if (!gone) return;
      tanLog(`pane=${w.paneId} ${gone}`);
      saveCronHolds(w, Date.now(), sessionId);
    },
    () => {
      // No transcript here (a remote session, a moved file): every hold still ends on its own.
    },
  );
}

type StopTranscript = (paneId: string, sessionId: string) => Promise<PaneTranscript | null>;
let readClaudeTranscript: StopTranscript | undefined;

export function provideClaudeStopTranscript(read: StopTranscript): void {
  readClaudeTranscript = read;
}

// Claude runs Studio's Stop hook alongside other hooks. Before reporting to
// Catch-up or notifying another pane, wait for the verdict in the same
// verified transcript as Chat. Never open a path from the hook payload.
function checkClaudeStop(w: PaneWatcher, sessionId: string, payload: Record<string, unknown>, read: StopTranscript): void {
  const token = {};
  w.pendingStop = token;
  const current = () => w.pendingStop === token && watchers.get(w.paneId) === w && !w.disposing && !w.excluded;
  const started = Date.now();
  let observed = false;
  cancelPendingDone(w, "checking Stop hooks");
  const check = async () => {
    if (!current()) return;
    const snapshot = await read(w.paneId, sessionId).catch(() => null);
    if (!current()) return;
    // Missing or unreadable older transcripts should not impose a hook
    // timeout on every ordinary turn. Once pending, tolerate transient gaps.
    observed ||= snapshot?.finalStatus === "pending";
    if ((!snapshot || snapshot.finalStatus === "pending") && Date.now() - started < (observed ? 30_000 : 800)) {
      setTimeout(check, 250).unref();
      return;
    }
    w.pendingStop = undefined;
    if (snapshot?.finalStatus === "retry") return;
    // A delayed envelope can arrive after the replacement is already on disk.
    // The transcript text has its control characters (CR, ESC) blanked, so
    // the hook's copy is cleaned the same way or a matching reply is dropped.
    const text = snapshot?.messages.at(-1)?.text;
    if (snapshot?.finalStatus === "complete" && text &&
        typeof payload.last_assistant_message === "string" &&
        !cleanIndexText(payload.last_assistant_message, true).includes(text.slice(0, 16_000))) return;
    w.scheduled.turnEnded();
    handleClaudeStop(w, Date.now(), "Stop", payload);
  };
  // Give the watcher time to bind this session and the CLI to append the
  // usual immediate summary. Most stops need just this one read.
  setTimeout(check, 100).unref();
}

function handleClaudeStop(
  w: PaneWatcher,
  now: number,
  hookName: string,
  payload: Record<string, unknown> | null,
): void {
  const message = summarizeAgentMessage(payload?.last_assistant_message);
  const said = typeof payload?.last_assistant_message === "string";
  if (said) w.finalMessage = payload.last_assistant_message as string;
  // A turn that ended with no words of its own (an error, a Claude Code that
  // sends none) is reported with none: a question asked in it gets no answer.
  const followUp = w.hookFollowUp;
  const unprompted = w.unpromptedTurn;
  w.unpromptedTurn = false;
  // Claude Code sends no Stop for a turn the user stopped, so a Stop is never
  // the stopped turn's own. Only a turn no prompt started (a background task
  // reporting back, a mailbox wake) says when Esc was last pressed: a
  // question that Esc stopped before it is not answered by that turn.
  // Mid-turn keys that stop nothing (Esc closing a picker, Ctrl+C clearing a
  // draft) then never cost a real answer.
  emitAgentReport(w, {
    kind: "report",
    sessionId: stringField(payload, "session_id"),
    message: said && hookName === "Stop" ? w.finalMessage : null,
    ...(unprompted && w.lastInterruptKeyAt ? { interruptAt: w.lastInterruptKeyAt } : {}),
  });
  w.hookFollowUp = false;
  w.pendingToolCalls = 0;
  w.screenIdleSince = null;
  const activeBefore = backgroundActive(w, now);
  if (ownsBackgroundSession(w, stringField(payload, "session_id"))) {
    w.background.applyHookList(payload?.background_tasks, now, claudeBackgroundPaths(payload));
  }
  const activeAfter = backgroundActive(w, now);
  const drained = activeBefore && !activeAfter;
  if (!w.signals.programStatus || w.lastProgramState === "done") {
    w.state = "idle";
    emitPaneState(w, "idle");
  }
  syncBackground(w, now);
  tanLog(
    `pane=${w.paneId} hook ${hookName} (background known=${w.background.size} active=${activeAfter}, follow-up=${followUp})`,
  );
  if (hookName === "StopFailure") {
    const error = stringField(payload, "error") ?? stringField(payload, "error_type");
    const body = error ? `The turn ended with an error: ${oneLine(error, 100)}` : "The turn ended with an API error.";
    // The Agents view's last line is the failure, not the turn before it.
    noteActivity(w, { message: body });
    if (!turnActive(w)) return;
    closeTurnSilently(w, now, "stop failure");
    deliver(w, "failed", { body });
    return;
  }
  // The turn, or a follow-up on the work a held turn waits for. fireDone
  // holds it again while background work still runs.
  if (turnActive(w)) {
    requestDone(w, { origin: "hook", body: message, delayMs: HOOK_DONE_CONFIRM_MS });
    return;
  }
  // Background work started after the turn was announced (by a follow-up).
  if (followUp && drained) {
    requestDone(w, { origin: "hook", body: message, followUp: true, delayMs: HOOK_DONE_CONFIRM_MS });
  }
}

// ── Chat ──────────────────────────────────────────────────────────────────

interface EngineAgent {
  runtime: PublicAgentRuntime;
  sessionId: string | null;
  cwd: string;
  /** What a watcher that arrives late starts from. */
  state: "starting" | "idle" | "working" | "waiting" | "failed";
  question: string | null;
}

// Kept apart from the watchers: a chat can open before its pane's first
// layout sync reaches main.
const engineAgents = new Map<string, EngineAgent>();

/** What the agent of a Chat pane reports (src/main/chat-engine/studio-events.ts). */
export type EngineAgentEvent =
  | { type: "session"; sessionId: string }
  /** A message the agent was given. `author` is the user unless another agent or Studio wrote it. */
  | { type: "prompt"; text: string; author?: "agent" | "studio"; steered?: boolean }
  /** A turn began. Without a prompt before it, the agent woke by itself. */
  | { type: "turn" }
  | { type: "turn-end"; status: "done" | "error" | "stopped"; message: string | null; error?: string | null }
  | { type: "state"; state: "idle" | "working" }
  | { type: "waiting"; question: string }
  | { type: "failed"; message: string }
  | { type: "step"; tool: string | null; step?: string | null }
  /** Work that outlives the turn and wakes the agent, in the shape of a hook's list. */
  | { type: "background"; tasks: { id: string; type: string; description: string; command?: string; /** Whether the agent said it waits for this one. */ awaited?: boolean | null }[] };

/** The process that would take a message sent to this pane. */
function agentRuns(w: PaneWatcher): boolean {
  return engineAgents.has(w.paneId) || pty.hasSession(w.paneId);
}

export function engineAgentOpened(paneId: string, agent: Pick<EngineAgent, "runtime" | "sessionId" | "cwd">): void {
  engineAgents.set(paneId, { ...agent, state: "starting", question: null });
  const w = watchers.get(paneId);
  if (w) adoptEngineAgent(w);
}

/** The agent's process ended without the pane closing: like a terminal agent put to sleep. */
export function engineAgentClosed(paneId: string): void {
  if (!engineAgents.has(paneId)) return;
  const w = watchers.get(paneId);
  if (w) {
    closeTurnSilently(w, Date.now(), "chat closed");
    resetAgentSession(w);
    w.leadSessionId = null;
    w.runtime = w.runtimeHint;
    w.lastEmittedState = null;
    w.hibernatedAt = Date.now();
  }
  engineAgents.delete(paneId);
  if (w && !w.excluded) signalAgentBoardChanged();
}

function adoptEngineAgent(w: PaneWatcher): void {
  const engine = engineAgents.get(w.paneId);
  if (!engine) return;
  resetAgentSession(w);
  w.runtime = engine.runtime;
  w.runtimeFromScreen = false;
  w.leadSessionId = engine.sessionId;
  w.agentPrompts = [];
  w.startupCommandSpent = true;
  w.lastEmittedState = null;
  const now = Date.now();
  if (engine.state === "starting") return emitPaneState(w, "launching");
  if (engine.state === "failed") {
    w.state = "failed";
    return emitPaneState(w, "error");
  }
  if (engine.state === "idle") return emitPaneState(w, "idle");
  startTurn(w, now, "prompt", engine.sessionId, false);
  enterWorking(w, now);
  if (engine.state === "waiting") needsYou(w, now, engine.question, "chat");
}

export function noteEngineAgent(paneId: string, event: EngineAgentEvent): void {
  const engine = engineAgents.get(paneId);
  if (!engine) return;
  if (event.type === "session") engine.sessionId = event.sessionId;
  else if (event.type === "state") engine.state = event.state;
  else if (event.type === "waiting") {
    engine.state = "waiting";
    engine.question = event.question;
  } else if (event.type === "failed") engine.state = "failed";
  const w = watchers.get(paneId);
  if (!w || w.excluded || w.disposing) return;
  const now = Date.now();
  switch (event.type) {
    case "session":
      if (w.leadSessionId && w.leadSessionId !== event.sessionId) clearBackground(w);
      w.leadSessionId = event.sessionId;
      if (turnActive(w) && w.turn) w.turn.sessionId = event.sessionId;
      return;
    case "prompt": {
      const { author } = event;
      w.hookFollowUp = false;
      w.unpromptedTurn = false;
      w.lastUserInputAt = now;
      w.lastSubmitAt = now;
      if (author !== "studio") w.lastOutsideInputAt = now;
      emitAgentReport(w, {
        kind: "prompt", sessionId: engine.sessionId, message: null, prompt: event.text, typed: !author,
        ...(author ? { fromAgent: true } : {}),
        ...(w.lastInterruptKeyAt ? { interruptAt: w.lastInterruptKeyAt } : {}),
      });
      noteActivity(w, { prompt: oneLine(event.text, SUMMARY_MAX_CHARS) || null, question: null, tool: null, step: null });
      if (event.steered && leadTurnRunning(w)) {
        for (const listener of turnStartListeners) listener(paneId, now, author ? "prompt" : "input", author === "studio");
        return;
      }
      // Studio's notice must not cancel an answer still waiting to be announced.
      if (author === "studio" && w.pendingDone) fireDone(w, w.pendingDone);
      startTurn(w, now, author ? "prompt" : "input", engine.sessionId, true, author === "studio");
      enterWorking(w, now);
      return;
    }
    case "turn":
      if (!leadTurnRunning(w)) {
        w.hookFollowUp = true;
        w.unpromptedTurn = true;
      }
      if (w.state !== "blocked") enterWorking(w, now);
      return;
    case "turn-end":
      return engineTurnEnded(w, now, engine, event);
    case "state":
      if (event.state === "working") {
        if (w.state === "blocked") promptResolved(w, now);
        else enterWorking(w, now);
        return;
      }
      // A failed turn stays marked until the agent works again.
      if (w.state === "failed") return;
      // Nothing came of the message: the agent refused it, or answered it without a turn.
      if (turnActive(w) && !w.pendingDone && !w.heldDone) closeTurnSilently(w, now, "chat idle");
      w.hookFollowUp = false;
      w.state = "idle";
      noteActivity(w, { tool: null });
      emitPaneState(w, "idle");
      return;
    case "waiting":
      if (w.state === "blocked") noteActivity(w, { question: event.question });
      else needsYou(w, now, event.question, "chat");
      return;
    case "failed": {
      const cut = turnActive(w) || w.state === "working" || w.state === "blocked";
      closeTurnSilently(w, now, "chat failed");
      clearBackground(w);
      w.state = "failed";
      noteActivity(w, { message: event.message });
      emitPaneState(w, "error");
      // One that stopped while idle, or never started, lost no work.
      if (cut) deliver(w, "failed", { body: event.message });
      return;
    }
    case "step":
      w.lastToolDetail = event.tool;
      noteActivity(w, event.step ? { tool: event.tool, step: event.step } : { tool: event.tool });
      return;
    case "background":
      w.background.applyHookList(event.tasks, now, undefined, true);
      syncBackground(w, now);
  }
}

function engineTurnEnded(
  w: PaneWatcher, now: number, engine: EngineAgent, event: Extract<EngineAgentEvent, { type: "turn-end" }>,
): void {
  const followUp = w.hookFollowUp;
  const unprompted = w.unpromptedTurn;
  w.hookFollowUp = false;
  w.unpromptedTurn = false;
  noteActivity(w, { tool: null });
  if (event.status === "stopped") {
    w.lastInterruptKeyAt = now;
    closeTurnSilently(w, now, "stopped in chat");
    return;
  }
  w.finalMessage = event.message;
  emitAgentReport(w, {
    kind: "report", sessionId: engine.sessionId, message: event.status === "done" ? event.message : null,
    ...(unprompted && w.lastInterruptKeyAt ? { interruptAt: w.lastInterruptKeyAt } : {}),
  });
  if (event.status === "error") {
    const body = event.error ? `The turn ended with an error: ${oneLine(event.error, 100)}` : "The turn ended with an error.";
    const announce = turnActive(w);
    closeTurnSilently(w, now, "chat turn failed");
    w.state = "failed";
    noteActivity(w, { message: body });
    emitPaneState(w, "error");
    if (announce) deliver(w, "failed", { body });
    return;
  }
  const body = summarizeAgentMessage(event.message);
  // The chip follows the engine's own state, which stays "working" when a
  // queued message goes next. Its prompt then cancels this announcement.
  if (turnActive(w)) requestDone(w, { origin: "hook", body, delayMs: HOOK_DONE_CONFIRM_MS });
  // A turn with no words, such as compacting the conversation, reports nothing.
  else if (followUp && body) requestDone(w, { origin: "hook", body, followUp: true, delayMs: HOOK_DONE_CONFIRM_MS });
}

// ── Codex structured completion ───────────────────────────────────────────

function rememberCodexTurn(w: PaneWatcher, turnId: string | null): boolean {
  if (!turnId) return true;
  if (w.codexAnnouncedTurnIds.includes(turnId)) return false;
  w.codexAnnouncedTurnIds.push(turnId);
  if (w.codexAnnouncedTurnIds.length > 16) w.codexAnnouncedTurnIds.shift();
  return true;
}

function codexCompleted(
  w: PaneWatcher,
  now: number,
  turnId: string | null,
  message: unknown,
  userInput: boolean | null,
  why: string,
  fromAgent: "agent" | "studio" | null = null,
  input?: string,
  sessionId: string | null = null,
): void {
  if (!rememberCodexTurn(w, turnId)) return;
  w.codexTurnSeen = true;
  w.codexStarting = false;
  if (typeof message === "string") w.finalMessage = message;
  // The same completion from the notify program and the session file.
  const repeat = !turnActive(w) && w.turn?.announced === true && now - w.turn.announcedAt < 5_000;
  // The user's submit answers what the pane asked. Notify names the user's
  // input; the session file names none, and it can report the turn first or
  // be the only source. A turn opened by an Enter in this pane counts too.
  const submitted = userInput === true || (userInput === null && turnActive(w) && w.turn?.source === "input");
  if (!repeat && submitted && !w.turn?.promptReported) {
    emitAgentReport(w, { kind: "prompt", sessionId: null, message: null, ...(fromAgent ? { fromAgent: true } : {}) });
  }
  if (!repeat && typeof message === "string") {
    const prompt = w.turn?.promptReported && w.lastSubmitSource === "typed" && !fromAgent ? w.turn.typedPrompt ?? input : undefined;
    emitAgentReport(w, { kind: "report", sessionId, message, ...(prompt ? { typed: true, prompt, promptStartedAt: w.turn?.startedAt } : {}) });
  }
  w.state = "idle";
  w.codexIdleSince = null;
  // Codex 0.174 reports `done` before notify and then paints nothing more
  // until the next prompt, so no idle frame would ever clear the wait, and
  // the pane would read busy (agent hibernation) until the user typed again.
  // Its own `done` is the end the wait stands for.
  w.codexAwaitingIdle = !(w.signals.programStatus && w.lastProgramState === "done");
  w.codexScreen?.markCompleted();
  if (!w.signals.programStatus) emitPaneState(w, "idle");
  if (userInput === false) {
    tanLog(`pane=${w.paneId} Codex turn without user input (${why}), no alert`);
    closeTurnSilently(w, now, "turn without user input");
    return;
  }
  if (!turnActive(w)) {
    // A just-announced turn is the same completion reported by the other source.
    if (w.turn?.announced && now - w.turn.announcedAt < 5_000) return;
    if (userInput !== true) return;
    startTurn(w, now, "prompt", null, true, fromAgent === "studio");
    // A new turn starts with no answer; this message is that turn's.
    if (typeof message === "string") w.finalMessage = message;
  }
  requestDone(w, { origin: "codex", body: summarizeAgentMessage(message), delayMs: 0 });
}

function handleCodexNotify(w: PaneWatcher, now: number, payload: Record<string, unknown> | null): void {
  if (w.runtime !== null && w.runtime !== "codex") return;
  if (!payload || payload.type !== "agent-turn-complete") return;
  // Subagents and a nested `codex exec` inherit the pane's environment, so
  // their turns run the notify program too. Only the thread the pane's Codex
  // holds open is the user's.
  const threadId = stringField(payload, "thread-id");
  const record = latestSessionStart(w.paneId);
  if (
    threadId &&
    record?.runtime === "codex" &&
    record.active === true &&
    record.sessionId &&
    record.sessionId.toLowerCase() !== threadId.toLowerCase()
  ) {
    tanLog(`pane=${w.paneId} Codex notify for another thread (${threadId.slice(0, 8)}), ignored`);
    return;
  }
  if (!w.signals.codexNotify) {
    w.signals.codexNotify = true;
    tanLog(`pane=${w.paneId} Codex notify active`);
  }
  const inputs = payload["input-messages"];
  const userInput = Array.isArray(inputs) ? inputs.some((m) => typeof m === "string" && m.trim().length > 0) : null;
  // Taken also when the session file reported this turn first.
  const fromAgent = Array.isArray(inputs) ? takeAgentInput(w, inputs) : null;
  const newest = Array.isArray(inputs) ? inputs.at(-1) : null;
  const sessionId = record?.runtime === "codex" && record.active ? record.sessionId : threadId;
  codexCompleted(w, now, stringField(payload, "turn-id"), payload["last-assistant-message"], userInput, "notify", fromAgent,
    typeof newest === "string" ? newest : undefined, sessionId);
}

let RolloutTail: typeof CodexRolloutTail | undefined;

function pollCodexRollout(w: PaneWatcher): void {
  const record = latestSessionStart(w.paneId);
  if (record?.runtime !== "codex" || record.active !== true || !record.transcriptPath) return;
  if (w.codexRollout?.path !== record.transcriptPath) {
    if (!RolloutTail) {
      void import("./codex-rollout-tail").then(module => {
        RolloutTail = module.CodexRolloutTail;
        if (watchers.get(w.paneId) === w && w.runtime === "codex") pollCodexRollout(w);
      }).catch(() => tanLog("Could not load Codex session tracking"));
      return;
    }
    w.codexRollout = new RolloutTail(record.transcriptPath);
    w.codexRolloutSince = Date.now();
  }
  const tail = w.codexRollout;
  void tail.poll().then((events) => {
    if (watchers.get(w.paneId) !== w || w.codexRollout !== tail) return;
    for (const event of events) handleCodexRolloutEvent(w, event);
  });
}

function handleCodexRolloutEvent(w: PaneWatcher, event: CodexRolloutEvent): void {
  if (w.runtime !== "codex") return;
  // The first read looks back a little; only events from this pane's watch
  // (or from the turn the user just started) are news.
  const cutoff = Math.min(w.codexRolloutSince, w.turn?.startedAt ?? Infinity) - 2_000;
  if (event.at < cutoff) return;
  if (event.type === "user_message") {
    if (w.turn?.promptReported && w.lastSubmitSource === "typed" && event.at >= w.turn.startedAt) w.turn.typedPrompt = event.message;
    return;
  }
  const now = Date.now();
  if (!w.signals.codexRollout) {
    w.signals.codexRollout = true;
    tanLog(`pane=${w.paneId} Codex session file active`);
  }
  if (event.type === "task_started") {
    w.codexAwaitingIdle = false;
    codexTurnSeen(w, now, "session file task_started");
    if (!w.signals.programStatus && !w.codexTitleBlocked) enterWorking(w, now);
    // Program status or an approval owns the chip, but the turn is still
    // work seen since the submit: closeUnstartedCodexTurn must leave it open.
    else w.lastWorkingAt = now;
    return;
  }
  if (event.type === "turn_aborted") {
    closeTurnSilently(w, now, "Codex turn interrupted");
    w.state = "idle";
    if (!w.signals.programStatus) emitPaneState(w, "idle");
    return;
  }
  codexCompleted(w, now, event.turnId, event.lastAgentMessage, null, "session file");
}

export function noteTerminalWillDispose(paneId: string): void {
  const w = watchers.get(paneId);
  if (!w) return;
  w.disposing = true;
  if (w.runtime && !w.excluded) signalAgentBoardChanged();
}

function scheduledWorkNow(w: PaneWatcher): string | null {
  const described = w.scheduled.describe(Date.now());
  for (const note of w.scheduled.takeNotes()) tanLog(`pane=${w.paneId} ${note}`);
  return described;
}

// What agent hibernation (src/main/agent-hibernation.ts) needs to know about
// a pane's agent: whether its turn ended, whether it waits on the user, and
// whether text may sit unsent in its input box. Null for an unknown pane.
export function terminalAgentHibernationEvidence(paneId: string, purpose?: "send"): AgentHibernationEvidence | null {
  const w = watchers.get(paneId);
  if (!w) return null;
  return {
    excluded: w.excluded,
    disposing: w.disposing,
    attached: w.attached,
    // Antigravity's screen is all the notifier has of agy: hibernation adds
    // agy's own busy flag and open conversation (antigravity-presence.ts).
    runtime: w.runtime,
    state: w.state,
    chipState: w.lastEmittedState,
    turnActive: turnActive(w),
    pendingDone: w.pendingDone !== null || !!w.pendingStop,
    pendingToolCalls: w.pendingToolCalls,
    backgroundRunning: w.background.size,
    teammatesActive: w.teammatesActive,
    codexAwaitingIdle: w.codexAwaitingIdle,
    lastUserInputAt: w.lastUserInputAt,
    lastComposerEditAt: w.lastComposerEditAt,
    lastSubmitAt: w.lastSubmitAt,
    lastComposerClearAt: w.lastComposerClearAt,
    composerOnScreen: draftBelieved(w) ? composerOnScreen(w, Date.now(), purpose === "send") : null,
    scheduledWork: scheduledWorkNow(w),
    screenDialog: screenDialogOpen(w),
    lastOutputAt: w.lastOutputAt,
    // Hooks speak for Claude only; a program status report for any agent.
    structured: (w.signals.hooks && w.runtime === "claude") || w.signals.programStatus || engineAgents.has(paneId),
    settledAt: Math.max(
      w.activity.stateSince,
      w.lastTurnStartedAt,
      w.lastTurnEnd?.at ?? 0,
      w.lastHookEventAt,
      w.lastWorkingAt,
      w.backgroundDrainedAt,
      w.lastSubmitAt,
    ),
  };
}

// Idle also describes a fresh prompt. Bulk close needs an actual successful
// turn end for this session, plus the state checks that protect sleeping agents.
// Work outside the turn is closableFinishedPanes' to refuse (agent-hibernation.ts).
export function finishedAgentPanes(): string[] {
  const finished: string[] = [];
  for (const w of watchers.values()) {
    const end = w.lastTurnEnd;
    if (!w.runtime || w.agentProcGone || w.runtimeFromScreen || !end || end.failed ||
        !end.origin || end.origin === "heuristic" || w.lastEmittedState !== "idle" ||
        end.at < w.activity.sessionSince || end.at < w.lastTurnStartedAt ||
        w.lastUserInputAt >= end.at || w.heldDone || !pty.hasSession(w.paneId)) continue;
    if (judgeAgentEvidence(terminalAgentHibernationEvidence(w.paneId), w.runtime) === null) {
      finished.push(w.paneId);
    }
  }
  return finished;
}

// Snapshot foreground agent panes before app-level PTY teardown begins.
export function activeTerminalAgentPaneIds(): string[] {
  const active: string[] = [];
  for (const watcher of watchers.values()) {
    if (!watcher.disposing && watcher.runtime && pty.hasSession(watcher.paneId)) {
      active.push(watcher.paneId);
    }
  }
  return active;
}

export interface TerminalAgentMidTurn {
  paneId: string;
  workspaceId: string;
  workspaceName: string;
  tabTitle: string;
  runtime: PublicAgentRuntime;
  // "waiting": stopped inside a turn on a prompt for the user. Quitting still
  // ends the turn, so it counts, but nothing will finish it on its own.
  // "background": between turns, with background work (subagents, shells)
  // that quitting would kill.
  state: "working" | "waiting" | "background";
}

// Terminal agents a quit or an update restart would cut off in the middle of
// a turn. Synchronous and memory-only, like liveWorkForQuit in run-store.ts,
// because the quit guard decides inside before-quit. Cora worker panes are
// excluded: run-store already counts their runs. So are agents inside tmux,
// which outlive the quit.
export function terminalAgentsMidTurn(): TerminalAgentMidTurn[] {
  const out: TerminalAgentMidTurn[] = [];
  for (const w of watchers.values()) {
    if (w.excluded || w.disposing || w.tmux || !w.runtime || !agentRuns(w)) continue;
    const state =
      w.state === "working"
        ? "working"
        : w.state === "blocked" && turnActive(w)
          ? "waiting"
          : w.lastEmittedState === "background"
            ? "background"
            : null;
    if (!state) continue;
    out.push({
      paneId: w.paneId,
      workspaceId: w.workspaceId,
      workspaceName: w.workspaceName,
      tabTitle: w.tabTitle,
      runtime: w.runtime,
      state,
    });
  }
  return out;
}

/**
 * What each terminal agent does, for keep-awake. Not the chip alone: an agent
 * that waits for the user can still have subagents at work. Agents in Chat
 * are not here: they answer for themselves (chat-engine/studio-events.ts).
 */
export function terminalAgentWork(now = Date.now()): { paneId: string; state: RuntimeState; wakesSoon: boolean }[] {
  const out: { paneId: string; state: RuntimeState; wakesSoon: boolean }[] = [];
  for (const w of watchers.values()) {
    if (w.excluded || w.disposing || !w.runtime || w.lastEmittedState === null || engineAgents.has(w.paneId)) continue;
    const state = !runtimeStateIsBusy(w.lastEmittedState) && backgroundActive(w, now) ? "background" : w.lastEmittedState;
    out.push({ paneId: w.paneId, state, wakesSoon: w.scheduled.wakesSoon(now) });
  }
  return out;
}

// The agent in this pane already tells the notifier when its turns end and
// when it waits on the user (hooks, status reports, Codex notify or its
// session file). An agent-sent alert on top of that would arrive mid-turn,
// before the real end, and the policy would then swallow the exact one.
export function terminalAgentTurnsSignaled(paneId: string): boolean {
  const w = watchers.get(paneId);
  if (!w || w.excluded || !w.runtime) return false;
  const s = w.signals;
  return engineAgents.has(paneId) || s.hooks || s.programStatus || s.codexNotify || s.codexRollout;
}

function delegatedPane(w: PaneWatcher): boolean {
  return (w.runtime === "grok" || w.runtime === "pi" || w.runtime === "omp" || w.runtime === "antigravity") &&
    parseDelegatedStartup(pty.sessionStartupCommand(w.paneId))?.runtime === w.runtime;
}

// True when the current/just-ended working phase ran long enough to be a
// real turn rather than a boot blip or pattern flap (see MIN_WORK_MS).
function workedLongEnough(w: PaneWatcher): boolean {
  return w.lastWorkingAt - w.workingSince >= MIN_WORK_MS ||
    (w.workingSince > 0 && turnActive(w) && delegatedPane(w));
}

// ── Per-chunk stream scanning ────────────────────────────────────────────

// Explicit desktop-notification escapes, exactly the set WezTerm renders:
//   OSC 9:   `ESC ] 9 ; message BEL`   (iTerm2/growl style)
//   OSC 777: `ESC ] 777 ; notify ; title ; body BEL` (rxvt extension)
// `ESC ] 9 ; 4 ; …` is the ConEmu progress protocol, filtered below.
const OSC9_G = /\x1b\]9;([^\x07\x1b]*)(?:\x07|\x1b\\)/g;
const OSC777_G = /\x1b\]777;notify;([^\x07\x1b]*)(?:\x07|\x1b\\)/g;
const OSC633E_G = /\x1b\]633;E;([^\x07\x1b]*)(?:\x07|\x1b\\)/g;
// ConEmu/Windows-Terminal progress protocol (Claude Code with
// `terminalProgressBarEnabled`): state 0 = clear, otherwise busy.
const OSC9_PROGRESS_G = /\x1b\]9;4(?:;(\d*))?(?:;\d*)?(?:\x07|\x1b\\)/g;
// iTerm2 tab-status extension (Claude Code with `showStatusInTerminalTab`).
const OSC21337_G = /\x1b\]21337;([^\x07\x1b]*)(?:\x07|\x1b\\)/g;
// OSC 7501 program status. `?` alone is the support query; anything else is a
// report of `key=value` fields separated by `:`.
const OSC7501_G = /\x1b\]7501;([^\x07\x1b]*)(?:\x07|\x1b\\)/g;
const PROGRAM_STATUS_REPLY =
  "\x1b]7501;?:states=idle,working,done,blocked,error:kinds=permission,question,auth\x1b\\";
// Window title (OSC 0 / 2). Codex titles the window "[ ! ] Action Required"
// while an approval waits.
const OSC_TITLE_G = /\x1b\][02];([^\x07\x1b]*)(?:\x07|\x1b\\)/g;
const CODEX_ACTION_REQUIRED_RE = /Action Required/i;
// Prompt-back markers (OSC 633 A/B/D/P + OSC 133;A / 133;D). Kept in sync
// with the shared PROMPT_MARKER_RE.
const PROMPT_MARKER_G = /\x1b\]633;[ABDP](?:;|\x07|\x1b\\)|\x1b\]133;[AD](?:\x07|\x1b\\)/g;
// Pi paints BEL-terminated OSC 133 zones around every chat message; in a Pi
// pane only the shell's ST-terminated 133 (and any 633) marker means the
// prompt is back. Kept in sync with the shared PI_PROMPT_MARKER_RE.
const PI_PROMPT_MARKER_G = /\x1b\]633;[ABDP](?:;|\x07|\x1b\\)|\x1b\]133;[AD]\x1b\\/g;
const PI_EXIT_LINE_G = new RegExp(PI_EXIT_LINE_RE.source, "g");
const ALT_SCREEN_LEAVE = "\x1b[?1049l";

// High-confidence terminal problems. A banner OWNS its line: each candidate
// line is normalized (TUI glyphs and box drawing stripped), rejected if it
// carries code punctuation, and matched anchored at the start. Substring scans
// used to alert on the agent's own code about authentication (2026-08-29: 45
// of 195 delivered alerts in 32h).
const CREDENTIAL_LINE_RE =
  /^(?:not\s+(?:logged|signed)\s+in|authentication\s+(?:is\s+)?(?:required|failed)|oauth\s+token\s+(?:expired|invalid)|unauthorized\s+(?:request|account)|invalid\s+api\s+key)\b/i;
const HARD_FAILURE_LINE_RE =
  /^(?:you(?:'|’)ve\s+hit\s+your\s+(?:usage|rate)\s+limit|(?:usage|rate)\s+limit\s+(?:reached|exceeded|exhausted)|credit\s+balance\s+(?:is\s+)?too\s+low|(?:credit|quota)\s+(?:balance\s+)?(?:is\s+)?(?:exhausted|exceeded)|(?:request|connection)\s+failed\s+after\s+\d+\s+retr(?:y|ies))\b/i;

const LINE_DECORATION_RE = /^[\s>│┃|*•●○◆◇⏺⎿└├─┌┐┘╭╮╰╯═║✗✘×✖!⚠]+/u;
// Punctuation that effectively never appears in a CLI status banner but is
// everywhere in source code, diffs and log lines. The apostrophe is
// deliberately absent ("You've hit your usage limit").
const CODE_PUNCTUATION_RE = /[{}();=<>[\]"`\\]|\/\/|\/\*|::|=>/;
const MAX_BANNER_LINE_LENGTH = 160;

function bannerLine(rawLine: string): string | null {
  const line = rawLine.replace(LINE_DECORATION_RE, "").trim();
  if (!line || line.length > MAX_BANNER_LINE_LENGTH) return null;
  if (CODE_PUNCTUATION_RE.test(line)) return null;
  return line;
}

// One stream line → the problem it announces, if any. Exported so the false-
// alarm corpus in scripts/test-terminal-agent-notify.cjs tests the SHIPPING
// patterns rather than a copy of them.
export function classifyBannerLine(rawLine: string): "blocked" | "failed" | null {
  const line = bannerLine(rawLine);
  if (!line) return null;
  if (CREDENTIAL_LINE_RE.test(line)) return "blocked";
  if (HARD_FAILURE_LINE_RE.test(line)) return "failed";
  return null;
}

// `plain` is the already-stripped carry+chunk text; `freshFrom` is an offset
// into it. Segments break on CR as well as LF (TUIs rewrite a row with \r).
function detectTerminalProblem(
  plain: string,
  freshFrom: number,
): { kind: "blocked" | "failed"; body: string } | null {
  let segmentStart = 0;
  for (let i = 0; i <= plain.length; i++) {
    const ch = i < plain.length ? plain[i] : "\n";
    if (ch !== "\n" && ch !== "\r") continue;
    if (i > freshFrom) {
      const kind = classifyBannerLine(plain.slice(segmentStart, i));
      if (kind) return { kind, body: bannerLine(plain.slice(segmentStart, i)) as string };
    }
    segmentStart = i + 1;
  }
  return null;
}

// Collect regex matches that END inside the newly arrived text (index >=
// minEnd). Matches fully contained in the carry were processed already.
function newMatches(re: RegExp, text: string, minEnd: number): RegExpExecArray[] {
  const out: RegExpExecArray[] = [];
  re.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    if (m.index + m[0].length > minEnd) out.push(m);
    if (m[0].length === 0) re.lastIndex += 1;
  }
  return out;
}

export interface ProgramStatusReport {
  state: string;
  app: string | null;
  id: string | null;
  kind: string | null;
  msg: string | null;
  // A child record's display title.
  title: string | null;
}

function decodeStatusText(value: string | undefined): string | null {
  if (!value) return null;
  try {
    const text = Buffer.from(value, "base64").toString("utf8");
    // The protocol rejects decoded text with control characters.
    if (!text || /[\x00-\x1f\x7f]/.test(text)) return null;
    return text;
  } catch {
    return null;
  }
}

// Parse the body of one OSC 7501 report; null for the query and for bodies
// without a state.
export function parseProgramStatus(body: string): ProgramStatusReport | null {
  if (body.trim().startsWith("?")) return null;
  const fields = new Map<string, string>();
  for (const part of body.split(":")) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    fields.set(part.slice(0, eq).trim(), part.slice(eq + 1).trim());
  }
  const state = fields.get("state");
  if (!state) return null;
  return {
    state,
    app: fields.get("app") ?? null,
    id: fields.get("id") ?? null,
    kind: fields.get("kind") ?? null,
    msg: decodeStatusText(fields.get("msg")),
    title: decodeStatusText(fields.get("title")),
  };
}

function blockedBody(kind: string | null, msg: string | null): string {
  if (msg) return oneLine(msg, SUMMARY_MAX_CHARS);
  if (kind === "permission") return "Wants your permission to continue.";
  if (kind === "question") return "Has a question for you.";
  if (kind === "auth") return "Needs you to sign in.";
  return "Waiting for your answer.";
}

function handleProgramStatus(w: PaneWatcher, report: ProgramStatusReport, now: number): void {
  if (report.state === "done" && !report.id && report.msg && !w.pendingStop) w.finalMessage = report.msg;
  // Child tasks can run on after the parent reports its turn done.
  if (report.id) {
    if (report.state === "clear") w.background.end(report.id, now);
    else if (report.state === "working" || report.state === "blocked") {
      w.background.applyStatusChild(report.id, report.title ?? report.msg, now, report.kind);
    }
    syncBackground(w, now);
    return;
  }
  const app = report.app ?? "";
  const reported: PublicAgentRuntime | null =
    app === "codex" || app === "antigravity" ? app : app.startsWith("claude") ? "claude" : null;
  // The agent's own report outranks a name read off its screen: Antigravity's
  // "shift+tab to cycle modes" hint reads as Claude Code's mode line.
  const onlyScreenNamed = w.runtimeFromScreen && !hasTrustedSignals(w);
  if (reported && reported !== w.runtime && (!w.runtime || onlyScreenNamed)) {
    identifyRuntime(w, reported, "program status");
  }
  if (reported && w.runtime && reported !== w.runtime) return;
  if (!w.signals.programStatus) {
    // The report arrives through the terminal like screen text, so the name
    // stays a guess: over ssh or docker exec nothing here sees the agent quit.
    w.signals.programStatus = true;
    tanLog(`pane=${w.paneId} program status active (${app || "unknown app"})`);
  }
  const previous = w.lastProgramState;
  w.lastProgramState = report.state;
  // What the last "working" stood for when it was only Codex starting up.
  const startupOnly = w.codexStarting;
  if (report.state !== "working") w.codexStarting = false;
  switch (report.state) {
    case "working":
      if (w.state === "blocked") promptResolved(w, now);
      else if (
        w.runtime === "codex" &&
        !w.codexTurnSeen &&
        codexLaunchedWithoutPrompt(w) &&
        w.codexScreen?.turnState() !== "working"
      ) {
        // The servers are starting and no turn exists: the chip stays where
        // it is (launching) and the pane reads idle.
        if (!w.codexStarting) tanLog(`pane=${w.paneId} Codex reports working before any turn (starting up), state stays ${w.state}`);
        w.codexStarting = true;
      } else {
        // A held start-up whose turn shows now moves to working here.
        codexTurnSeen(w, now, "working report with a busy footer or a launch prompt");
        // Only a transition into working is new activity (a queued message
        // started); repeated working reports carry progress.
        if (previous !== "working") {
          cancelPendingDone(w, "program working again");
          enterWorking(w, now);
        } else {
          w.lastWorkingAt = now;
        }
      }
      return;
    case "blocked":
      // A sign-in prompt can come before any turn; the others ask inside one.
      if (report.kind !== "auth") w.codexTurnSeen ||= w.runtime === "codex";
      needsYou(w, now, blockedBody(report.kind, report.msg),
        `program status blocked${report.kind ? ` ${report.kind}` : ""}`, report.kind === "auth");
      return;
    case "done":
      if (w.pendingStop) return;
      w.state = "idle";
      emitPaneState(w, "idle");
      if (w.runtime === "codex") {
        // Notify or the session file can report the turn's end first.
        w.codexAwaitingIdle = false;
        return;
      }
      // With hooks, the Stop hook's list of background work may still be on
      // its way; the hook's own done replaces this one.
      requestDone(w, {
        origin: "program",
        body: report.msg,
        delayMs: w.signals.hooks ? PROGRAM_DONE_HOOK_GRACE_MS : PROGRAM_DONE_CONFIRM_MS,
      });
      return;
    case "idle": {
      const wasActive = (previous === "working" && !startupOnly) || previous === "blocked";
      w.state = "idle";
      emitPaneState(w, "idle");
      if (!wasActive) return;
      if (w.runtime === "codex") {
        // Codex reports a finished turn as `done` (0.173) or, before that, as
        // idle after working; an interrupt looks the same, so a structured
        // source is preferred.
        w.codexAwaitingIdle = true;
        w.codexScreen?.markCompleted();
        codexTurnEndedOnScreen(w, now);
        return;
      }
      // Claude reports a turn the user stopped as idle.
      closeTurnSilently(w, now, "program status idle (stopped)");
      return;
    }
    case "clear":
      // The program took its status down (it is exiting); so are its records.
      w.background.clearStatusChildren();
      syncBackground(w, now);
      return;
    case "error":
      w.state = "failed";
      // Why it stopped; without a reason, not the last good message either.
      noteActivity(w, { message: report.msg ? report.msg.slice(0, ACTIVITY_TEXT_MAX) : null });
      emitPaneState(w, "error");
      if (!turnActive(w)) return;
      closeTurnSilently(w, now, "program status error");
      deliver(w, "failed", { body: report.msg ? oneLine(report.msg, SUMMARY_MAX_CHARS) : "The turn ended with an error." });
      return;
    default:
      return;
  }
}

function identifyRuntime(w: PaneWatcher, runtime: PublicAgentRuntime, why: string): void {
  // A banner repainted by the same agent (or a restored runtime hint) keeps
  // the session's trusted signals; a launched command is a new session.
  const sameSession = w.runtime === runtime && why !== "command marker";
  w.runtime = runtime;
  w.runtimeFromScreen = why === "banner" || why === "program status";
  w.agentProcSeen = false;
  w.agentProcGone = false;
  w.lastAgentProcCheckAt = 0;
  if (!sameSession) resetAgentSession(w);
  // Launching an agent is not a turn. The Enter that started the CLI must not
  // arm a "finished" for whatever the CLI does at startup (Codex can run a
  // startup task with no user message).
  cancelPendingDone(w, "agent identified");
  w.turn = null;
  tanLog(`pane=${w.paneId} runtime identified: ${runtime} (${why})`);
  // Show "starting" until the first real signal classifies the state.
  emitPaneState(w, "launching");
}

function onChunk(w: PaneWatcher, chunk: Buffer): void {
  if (w.excluded) return;
  // Raw bytes, before decoding: xterm keeps its own UTF-8 state. A replay
  // is output the screen was seeded with already.
  if (w.composerScreen && !w.replayingTail) {
    const dimensions = pty.sessionDimensions(w.paneId);
    if (dimensions) w.composerScreen.resize(dimensions.cols, dimensions.rows);
    w.composerScreen.write(chunk);
  }
  const decoded = w.decoder.decode(chunk, { stream: true });
  if (decoded.length === 0) return;
  w.lastOutputAt = Date.now();
  if (w.background.size > 0 && !w.replayingTail) w.background.noteScreenSign(w.lastOutputAt);
  const carryLen = w.carry.length;
  const text = w.carry + decoded;

  // 0) OSC 7501. The query is answered here rather than in the renderer: this
  // tap sees the stream when the pane's workspace is hidden, and the reply
  // must reach the program before its end-of-query marker is answered.
  if (text.includes("\x1b]7501;")) {
    for (const m of newMatches(OSC7501_G, text, carryLen)) {
      const body = m[1] ?? "";
      if (body.trim() === "?") {
        if (!w.replayingTail) {
          tanLog(`pane=${w.paneId} answered OSC 7501 query`);
          pty.write(w.paneId, PROGRAM_STATUS_REPLY);
        }
        continue;
      }
      const report = parseProgramStatus(body);
      if (report) handleProgramStatus(w, report, Date.now());
    }
  }

  // 1) Explicit notification escapes, honored for ANY foreground program.
  for (const m of newMatches(OSC9_G, text, carryLen)) {
    const message = m[1] ?? "";
    // ConEmu overloaded OSC 9 with numeric subcommands (`9;4` progress,
    // `9;9;<cwd>`); none of them are toasts.
    if (/^\d{1,2}(?:;|$)/.test(message)) continue;
    handleExplicitNotify(w, message.trim());
  }
  for (const m of newMatches(OSC777_G, text, carryLen)) {
    const parts = (m[1] ?? "").split(";");
    const message = parts.filter((p) => p.trim().length > 0).join(": ");
    handleExplicitNotify(w, message.trim());
  }

  // 2) Agent lifecycle. Runtime identification first (shell-integration
  // command marker beats banner sniffing), then live-state classification.
  w.ring = (w.ring + decoded).slice(-RING_MAX);
  let launchedRuntime: PublicAgentRuntime | null = null;
  let launchCommand = "";
  for (const m of newMatches(OSC633E_G, text, carryLen)) {
    w.startupCommandSpent = true;
    const command = unescapeOsc633(m[1] ?? "");
    const fromCmd = runtimeFromCommandLine(command);
    const publicRuntime = fromCmd ? coercePublicRuntime(fromCmd) : null;
    if (publicRuntime) {
      launchedRuntime = publicRuntime;
      launchCommand = command;
    }
  }
  if (launchedRuntime) {
    // A shell command marker means the user launched an agent. Launching a
    // TUI is not an agent turn.
    identifyRuntime(w, launchedRuntime, "command marker");
    if (launchedRuntime === "codex") w.codexLaunchPrompted = codexLaunchPrompted(launchCommand);
    rearm(paneSourceKey(w.paneId));
  } else if ((!w.runtime || w.lastEmittedState === null) && !w.tmuxNoAgent) {
    const window = w.ring.slice(-(decoded.length + SNIFF_OVERLAP));
    const banner = sniffRuntime(window);
    let sniffed = screenPublicRuntime(banner);
    if (!sniffed) sniffed = sniffLiveRuntime(w.ring.slice(-2048));
    if (sniffed) identifyRuntime(w, sniffed, "banner");
  }

  if (w.runtime) {
    const now = Date.now();
    if (w.runtime === "codex" && !w.excluded) {
      const dimensions = pty.sessionDimensions(w.paneId);
      if (dimensions) {
        if (!w.codexScreen) {
          w.codexScreen = new CodexTerminalScreen(dimensions.cols, dimensions.rows, () => {
            w.codexAwaitingIdle = false;
          });
          w.codexScreen.write(w.ring);
        } else {
          w.codexScreen.resize(dimensions.cols, dimensions.rows);
          w.codexScreen.write(chunk);
        }
      }
      if (text.includes("\x1b]")) scanCodexTitle(w, text, carryLen, now);
    }
    let chunkAssertedWorking = false;
    // Offset into the STRIPPED text where the fresh bytes begin.
    const fresh = carryLen === 0 ? 0 : stripAnsi(w.carry).length;
    const plain = stripAnsi(text);
    const programOwned = w.signals.programStatus;
    const hookOwned = !programOwned && w.signals.hooks && w.runtime === "claude";

    // Codex shimmers "Working" between full footer repaints. Sustain an
    // existing turn on those frames, but not on arbitrary output (editing the
    // composer also emits bytes).
    if (
      w.state === "working" &&
      (w.runtime !== "codex" || /^(?:\s*[•●]?\s*Working\s*)+$/i.test(stripAnsi(decoded)))
    ) {
      w.lastWorkingAt = now;
    }

    // Teammate lifecycle bookkeeping (heuristic Claude panes). Must run
    // BEFORE the turn-stopped handlers: a "1 teammate started" line and the
    // main turn's progress-clear can land in the same chunk. The 16-char
    // slack biases boundary errors toward double counting (a delayed alert)
    // instead of a lost "started" (a false finish).
    if (w.runtime === "claude" && !programOwned && !hookOwned) {
      const tm = countTeammateEvents(plain, Math.max(0, fresh - 16), { preStripped: true });
      if (tm.started || tm.finished) {
        w.teammatesActive = Math.max(0, w.teammatesActive + tm.started - tm.finished);
        tanLog(`pane=${w.paneId} teammates ${tm.started}+/${tm.finished}- -> ${w.teammatesActive}`);
      }
    }

    if (!programOwned) {
      // Structured busy/idle signals (opt-in Claude Code settings).
      for (const m of newMatches(OSC9_PROGRESS_G, text, carryLen)) {
        const state = m[1] ?? "";
        if (state === "" || state === "0") {
          heuristicIdle(w, now, "progress cleared", 0, STRUCTURED_IDLE_SETTLE_MS);
        } else {
          w.codexAwaitingIdle = false;
          enterWorking(w, now);
          chunkAssertedWorking = true;
        }
      }
      for (const m of newMatches(OSC21337_G, text, carryLen)) {
        const status = /(?:^|;)status=([^;]*)/.exec(m[1] ?? "")?.[1] ?? "";
        if (/working/i.test(status)) {
          w.codexAwaitingIdle = false;
          enterWorking(w, now);
          chunkAssertedWorking = true;
        } else if (/waiting/i.test(status) && w.runtime === "claude") {
          if (!hookOwned || w.pendingToolCalls > 0) needsYou(w, now, w.lastToolDetail ? `Permission for ${w.lastToolDetail}` : null, "tab status waiting");
        } else if (/idle/i.test(status)) {
          heuristicIdle(w, now, "tab status idle", 0, STRUCTURED_IDLE_SETTLE_MS);
        }
      }
    }

    const problem = detectTerminalProblem(plain, fresh);
    const applyProblem =
      problem !== null && !(problem.kind === "blocked" && w.runtime !== "claude");
    if (applyProblem && problem) {
      const priorState = w.state;
      const shouldAlert = priorState !== problem.kind && (priorState === "working" || turnActive(w));
      if (w.runtime === "codex") {
        w.codexAwaitingIdle = true;
        w.codexScreen?.markCompleted();
      }
      w.state = problem.kind;
      emitPaneState(w, problem.kind === "failed" ? "error" : "blocked");
      if (problem.kind === "failed") noteActivity(w, { message: problem.body });
      else noteQuestion(w, problem.body);
      if (shouldAlert && now - w.lastOscNotifyAt >= OSC_NOTIFY_MUTE_MS && !w.replayingTail) {
        // A positive new outcome, not the tail of a prior completion.
        rearm(paneSourceKey(w.paneId));
        if (problem.kind === "failed") closeTurnSilently(w, now, "hard failure banner");
        else cancelPendingDone(w, "credential banner");
        deliver(w, problem.kind, { body: problem.body, auth: problem.kind === "blocked" });
      }
    }

    // Claude's prompt footer is up: no startup dialog is on screen, and none
    // comes. The launch banner is not enough, it is drawn above a dialog too.
    if (w.runtime === "claude" && (w.dialogWindowUntil > 0 || w.screenDialogAt > 0) && CLAUDE_PROMPT_FOOTER_RE.test(plain.slice(fresh))) {
      if (w.screenDialogAt > 0) tanLog(`pane=${w.paneId} prompt is up: the startup dialog is gone`);
      w.dialogWindowUntil = 0;
      w.screenDialogAt = 0;
    }

    // Only pattern matches that END in the freshly arrived bytes count.
    const cls =
      applyProblem || w.codexScreen || programOwned
        ? null
        : classifyTail(w.runtime, plain, fresh, { preStripped: true });
    if (cls === "blocked" && (w.runtime === "claude" || w.runtime === "pi" || w.runtime === "omp" || w.runtime === "antigravity" ||
        delegatedPane(w))) {
      // With hooks, a permission dialog exists only while a tool call waits;
      // anything else that matches is transcript text that looks like one.
      if (!hookOwned || w.pendingToolCalls > 0) {
        if (w.state !== "blocked") tanLog(`pane=${w.paneId} screen shows a prompt (was ${w.state})`);
        needsYou(w, now, hookOwned && w.lastToolDetail ? `Permission for ${w.lastToolDetail}` : null, "screen prompt");
      } else if (!turnActive(w) && now < w.dialogWindowUntil && !screenDialogOpen(w, now)) {
        // Not a needs-you, but enough to keep hibernation off the pane for a
        // while: a startup dialog (MCP server approval) has no hook of its
        // own. Only in the startup window: later it is transcript text.
        tanLog(`pane=${w.paneId} screen shows a startup dialog with no tool call waiting`);
        w.screenDialogAt = now;
      }
    } else if (cls === "working") {
      if (w.runtime === "pi") {
        const loader = newMatches(/\bCompacting(?:\s*context)?\.\.\.\s*\(\S+\s*to\s*cancel\)|[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]\s*Working\b/gi, plain, fresh).at(-1);
        if (loader) noteActivity(w, { tool: /^Compacting/i.test(loader[0]) ? COMPACTING_CONTEXT : null });
      }
      enterWorking(w, now);
      chunkAssertedWorking = true;
    } else if (cls === "idle") {
      if (hookOwned) {
        hookScreenIdle(w, now);
      } else {
        w.completedTurnPending = true;
        heuristicIdle(w, now, "idle frame", HEURISTIC_IDLE_CONFIRM_MS);
      }
    } else if (cls === "done") {
      // Positive session end line ("Session ended."). Any teammate
      // bookkeeping dies with the session.
      w.teammatesActive = 0;
      const wasWorking = w.state === "working";
      w.state = "idle";
      emitPaneState(w, "idle");
      if (wasWorking && !hasTrustedSignals(w) && workedLongEnough(w) && now - w.lastOscNotifyAt >= OSC_NOTIFY_MUTE_MS) {
        requestDone(w, { origin: "heuristic", delayMs: 0 });
      }
    }

    w.lastChunkAssertedWorking = chunkAssertedWorking;

    // Agent exit: the shell prompt is back, the TUI left the alt screen, or
    // Pi printed the resume line it writes on an interactive quit.
    const promptReturned =
      newMatches(w.runtime === "pi" || w.runtime === "omp" ? PI_PROMPT_MARKER_G : PROMPT_MARKER_G, text, carryLen).length > 0;
    const leftAltScreen = text.indexOf(ALT_SCREEN_LEAVE, Math.max(0, carryLen - ALT_SCREEN_LEAVE.length + 1)) !== -1;
    const piQuit = w.runtime === "pi" && newMatches(PI_EXIT_LINE_G, plain, fresh).length > 0;
    // Pi 1.x draws fullscreen and leaves the alternate screen while it keeps
    // running (Ctrl+G opens the editor). Its quit prints the resume line and
    // gives the shell its prompt back, so those two end a Pi session.
    // Antigravity leaves it when a full-screen view closes; its prompt marker
    // or process ends the session.
    const altScreenExit = leftAltScreen && !w.codexScreen && w.runtime !== "pi" && w.runtime !== "omp" &&
      w.runtime !== "antigravity";
    if (promptReturned || altScreenExit || piQuit) {
      markAgentExited(w, now, piQuit ? "pi exit line" : promptReturned ? "prompt marker" : "alt-screen leave");
    }
    // Codex also leaves the alternate screen when closing transcript views;
    // its process exit or a shell prompt marker confirms when the agent left.
  }

  w.carry = text.slice(-CARRY_MAX);
}

function scanCodexTitle(w: PaneWatcher, text: string, carryLen: number, now: number): void {
  for (const m of newMatches(OSC_TITLE_G, text, carryLen)) {
    const blocked = CODEX_ACTION_REQUIRED_RE.test(m[1] ?? "");
    if (blocked === w.codexTitleBlocked) continue;
    w.codexTitleBlocked = blocked;
    if (blocked) {
      if (!w.signals.programStatus) needsYou(w, now, "Wants your approval to continue.", "title Action Required");
    } else if (!w.signals.programStatus) {
      promptResolved(w, now);
    }
  }
}

// An idle frame in a pane whose turns come from hooks. The chip follows only
// when the user just interrupted; otherwise the Stop hook decides, and the
// sweep settles a turn that ended without one. The turn itself is left to the
// Stop hook even after an interrupt key: Claude sends no Stop for a turn the
// user stopped, and an Esc that only closed a menu is followed by a real Stop
// that may land after this frame.
function hookScreenIdle(w: PaneWatcher, now: number): void {
  if (!turnActive(w) && !w.hookFollowUp) {
    if (w.state === "working" || w.state === "blocked") {
      w.state = "idle";
      emitPaneState(w, "idle");
    }
    return;
  }
  if (interruptedThisTurn(w, now) && w.pendingDone === null) {
    if (w.state !== "idle") tanLog(`pane=${w.paneId} idle after an interrupt key; the Stop hook decides the turn`);
    w.hookFollowUp = false;
    w.state = "idle";
    emitPaneState(w, "idle");
    return;
  }
  w.screenIdleSince ??= now;
}

// A screen or stream signal that the turn is over, in a pane with no trusted
// source. The idle state must hold for `confirmMs` without a working frame.
// `confirmMs` both delays the announcement and requires a real working phase
// first; `settleMs` only delays it, and resumed work cancels it meanwhile.
function heuristicIdle(w: PaneWatcher, now: number, why: string, confirmMs: number, settleMs = 0): void {
  if (w.teammatesActive > 0) {
    tanLog(`pane=${w.paneId} ${why} held: ${w.teammatesActive} teammate(s) running`);
    // A blocked chip stays blocked; a pending prompt is the actionable cue.
    if (w.state !== "blocked") emitPaneState(w, "background");
    return;
  }
  const finished = w.state === "working";
  if (w.state !== "failed") w.state = "idle";
  if (w.runtime === "codex") {
    w.codexAwaitingIdle = true;
    w.codexScreen?.markCompleted();
  }
  emitPaneState(w, "idle");
  if (!finished || hasTrustedSignals(w)) return;
  if (now - w.lastOscNotifyAt < OSC_NOTIFY_MUTE_MS) return;
  if (confirmMs > 0 && !workedLongEnough(w)) return;
  if (interruptedThisTurn(w, now)) {
    closeTurnSilently(w, now, "interrupted by the user");
    return;
  }
  requestDone(w, { origin: "heuristic", delayMs: Math.max(confirmMs, settleMs) });
}

// The foreground agent handed control back to the shell, seen either in the
// stream (prompt marker, alt-screen leave) or in the process tree.
function markAgentExited(
  w: PaneWatcher, now: number, reason: "process tree" | "pi exit line" | "prompt marker" | "alt-screen leave",
): void {
  tanLog(`pane=${w.paneId} agent exited (${reason}); state was ${w.state}`);
  w.startupCommandSpent = true;
  // A turn that was still mid-work when the TUI vanished ended somehow;
  // surface it. The user quitting the agent themselves is watching the pane.
  if (
    w.state === "working" &&
    turnActive(w) &&
    workedLongEnough(w) &&
    now - w.lastOscNotifyAt >= OSC_NOTIFY_MUTE_MS
  ) {
    requestDone(w, { origin: "explicit", body: "The agent exited.", delayMs: 0 });
  }
  // The agent handed the pane back to its shell: what it asked goes too.
  // Not while saved output is replayed: an old shell prompt in it is not the
  // live agent leaving.
  if (!w.disposing && !w.replayingTail) emitAgentReport(w, { kind: "ended", sessionId: null, message: null });
  w.leadSessionId = null;
  w.agentPrompts = [];
  // Emit while w.runtime is still set so the payload names the agent, then
  // reset lastEmittedState so a relaunch re-emits "launching".
  emitPaneState(w, "done", !w.disposing && !w.replayingTail && reason !== "alt-screen leave");
  w.lastEmittedState = null;
  w.runtime = null;
  w.runtimeFromScreen = false;
  resetAgentSession(w);
  w.agentProcSeen = false;
  w.agentProcGone = false;
  w.lastAgentProcCheckAt = 0;
  w.ring = "";
}

function clearComposerScreen(w: PaneWatcher): void {
  w.composerScreen?.dispose();
  w.composerScreen = null;
}

function clearCodexScreen(w: PaneWatcher): void {
  w.codexScreen?.dispose();
  w.codexScreen = null;
  w.codexIdleSince = null;
  w.codexAwaitingIdle = false;
  w.codexTitleBlocked = false;
}

// The shallowest process the agent table can name.
function outermostAgentProcess(
  below: readonly OwnedProcessIdentity[],
): { proc: OwnedProcessIdentity; runtime: PublicAgentRuntime } | null {
  let found: { proc: OwnedProcessIdentity; runtime: PublicAgentRuntime } | null = null;
  for (const proc of below) {
    const runtime = runtimeFromProcessCommand(proc.command);
    if (runtime && (!found || proc.depth < found.proc.depth)) found = { proc, runtime };
  }
  return found;
}

// Whether every process between the pane's shell and `proc` is a shell or a
// launcher that only runs the command it was given. Anything else is a
// program of its own (an agent the table cannot name) that started `proc`.
function launchedByShell(below: readonly OwnedProcessIdentity[], proc: OwnedProcessIdentity): boolean {
  const byPid = new Map(below.map((entry) => [entry.pid, entry]));
  const visited = new Set<number>();
  let parent = byPid.get(proc.parentPid);
  while (parent && !visited.has(parent.pid)) {
    visited.add(parent.pid);
    if (!isShellProcessCommand(parent.command) && !isPassThroughProcessCommand(parent.command)) return false;
    parent = byPid.get(parent.parentPid);
  }
  return true;
}

// Whether the pane's own signals confirm a runtime read off the screen. Hooks
// reach the pane from any claude in it, a `claude -p` another agent runs as a
// tool included, so they confirm it only until a process of that agent is
// found, which the process tree can then place.
function signalsConfirmScreen(w: PaneWatcher, ownProcessSeen: boolean): boolean {
  if (w.signals.programStatus) return true;
  if (w.runtime === "codex" && codexHasStructuredDone(w)) return true;
  return w.signals.hooks && !ownProcessSeen;
}

// The process tree names the pane's agent. Presence is not a turn, so the
// chip starts ready.
function adoptProcessRuntime(w: PaneWatcher, runtime: PublicAgentRuntime): void {
  identifyRuntime(w, runtime, "process tree");
  w.agentProcSeen = true;
  emitPaneState(w, "idle");
  if (runtime === "codex") seedCodexScreenFromTail(w);
}

// Codex's screen rebuilt from the pty's recorded output (what a reloaded
// view replays); false when there is none to build from.
function seedCodexScreenFromTail(w: PaneWatcher): boolean {
  const dimensions = pty.sessionDimensions(w.paneId);
  const recent = pty.readTailChunks(w.paneId, BOOTSTRAP_TAIL_BYTES) ?? [];
  if (!dimensions || recent.length === 0) return false;
  w.codexScreen?.dispose();
  w.codexScreen = new CodexTerminalScreen(dimensions.cols, dimensions.rows, () => {
    w.codexAwaitingIdle = false;
  });
  for (const chunk of recent) w.codexScreen.write(chunk);
  return true;
}

// A script or a short-lived CLI can escape process identification entirely.
// Only a childless shell that owns its terminal proves it has returned:
// `exec codex` can replace the shell at the very same pid.
async function foregroundShell(pid: number): Promise<boolean> {
  if (process.platform !== "linux") return false;
  const stat = await fs.promises.readFile(`/proc/${pid}/stat`, "utf8");
  return parseProcStatForegroundGroup(stat) === pid &&
    isShellProcessCommand(stat.slice(stat.indexOf("(") + 1, stat.lastIndexOf(")")));
}

let tmuxSink: ((change: { paneId: string; tmux: TmuxTarget | null }) => void) | null = null;

export function setTmuxPaneSink(sink: typeof tmuxSink): void {
  tmuxSink = sink;
}

const REMOTE_SHELL_RE = /^(?:\S*\/)?(?:ssh|mosh-client|et|docker|podman|kubectl|limactl|orb)(?:\s|$)/;

// tmux runs its panes under its server, not under this pane's shell. While a
// client is attached here, the processes of its session count as the pane's.
// Those of the other windows count as deeper, so an agent on screen names it.
async function withTmuxPanes(
  w: PaneWatcher,
  below: OwnedProcessIdentity[],
  outputAt: number,
): Promise<OwnedProcessIdentity[] | null> {
  const client = below.find((proc) => tmuxServerArgs(proc.command) !== null);
  let view: TmuxClientView | null = null;
  if (client) {
    const known = w.tmuxView;
    view = known?.clientPid === client.pid && known.outputAt === outputAt
      ? known.view
      : await tmuxClientView(client.pid, client.command);
  }
  if (watchers.get(w.paneId) !== w || w.disposing) return null;
  w.tmuxNoAgent = false;
  w.tmuxView = client && view ? { clientPid: client.pid, outputAt, view } : null;
  // A client still attaching, or a server that did not answer, says nothing.
  if (client && !view) return w.tmux ? null : below;
  const target = view?.target ?? null;
  if (w.tmux === undefined || !sameTmuxTarget(w.tmux, target)) {
    w.tmux = target;
    if (!w.excluded) tmuxSink?.({ paneId: w.paneId, tmux: target });
  }
  if (!view) return below;
  const inside = await processTreesWithCommands(view.visiblePids, PROCESS_LIST_MAX_AGE_MS);
  const hidden = await processTreesWithCommands(view.hiddenPids, PROCESS_LIST_MAX_AGE_MS);
  if (!inside || !hidden) return null;
  w.tmuxNoAgent = ![...inside, ...hidden].some((proc) =>
    runtimeFromProcessCommand(proc.command) || REMOTE_SHELL_RE.test(proc.command));
  return [...below, ...inside, ...hidden.map((proc) => ({ ...proc, depth: proc.depth + 1_000 }))];
}

// Recover missed launches even when an idle agent emits no more output, and
// return true once a previously seen agent is gone. A process proves
// presence, never busy state.
function checkAgentProcess(w: PaneWatcher, now: number): boolean {
  if (w.agentProcGone) {
    w.agentProcGone = false;
    return true;
  }
  if (w.agentProcCheckInflight) return false;
  // An agent that quits inside tmux leaves neither the alternate screen nor a
  // shell marker behind, so new output between turns is worth a look.
  const quitUnseen = w.tmux && w.state !== "working" && w.lastOutputAt > w.lastAgentProcCheckAt;
  const recheckMs = w.runtime && w.agentProcSeen && !quitUnseen ? agentProcKnownRecheckMs : AGENT_PROC_RECHECK_MS;
  if (now - w.lastAgentProcCheckAt < recheckMs) return false;
  w.lastAgentProcCheckAt = now;
  const rootPid = pty.sessionPid(w.paneId);
  if (rootPid === null) return false;
  const runtime = w.runtime;
  const outputAt = w.lastOutputAt;
  w.agentProcCheckInflight = true;
  void descendantProcessesWithCommands(rootPid, PROCESS_LIST_MAX_AGE_MS)
    .then(async (listed) => {
      const below = listed && await withTmuxPanes(w, listed, outputAt);
      const shellAlone = runtime && !w.agentProcSeen && w.lastEmittedState !== null &&
        below?.length === 0 && await foregroundShell(rootPid);
      if (
        below === null ||
        watchers.get(w.paneId) !== w ||
        w.disposing ||
        pty.sessionPid(w.paneId) !== rootPid ||
        w.runtime !== runtime
      ) return;
      // Prefer the outer agent over a different CLI it launched as a worker.
      const outer = outermostAgentProcess(below);
      if (!runtime) {
        if (outer) adoptProcessRuntime(w, outer.runtime);
        return;
      }
      const own = below.filter((proc) => runtimeFromProcessCommand(proc.command) === runtime);
      if (
        w.runtimeFromScreen &&
        !signalsConfirmScreen(w, own.length > 0 || w.agentProcSeen) &&
        outer &&
        outer.runtime !== runtime &&
        own.every((proc) => proc.depth > outer.proc.depth) &&
        launchedByShell(below, outer.proc)
      ) {
        // The screen named an agent that is not the one the user started: that
        // agent printed the text (Antigravity quoting Claude Code's banner or
        // mode line), or runs it as a tool. The process is the fact. Only an
        // agent the shell started counts, so an agent this table cannot name
        // by its process keeps its label over a CLI it started.
        tanLog(`pane=${w.paneId} screen said ${runtime}, process tree says ${outer.runtime}`);
        adoptProcessRuntime(w, outer.runtime);
        return;
      }
      if (own.length > 0) {
        if (!w.agentProcSeen) tanLog(`pane=${w.paneId} ${runtime} process seen under pid ${rootPid}`);
        w.agentProcSeen = true;
        if (outer?.runtime === runtime && w.runtimeFromScreen) {
          w.runtimeFromScreen = false;
          // The renderer kept its own name over the guess; the name is a fact now.
          if (w.lastEmittedState !== null) sendPaneState(w, w.lastEmittedState);
        }
        // A restored runtime hint can bypass banner discovery entirely.
        if (w.lastEmittedState === null) {
          emitPaneState(w, w.state === "failed" ? "error" : w.state);
        }
      } else if (w.agentProcSeen || w.tmuxNoAgent || (shellAlone && outputAt === w.lastOutputAt)) {
        w.agentProcGone = true;
      }
    })
    .catch(() => undefined)
    .finally(() => {
      w.agentProcCheckInflight = false;
    });
  return false;
}

// Codex's desktop notifications for an approval, a plan or a question
// (tui.notifications). Everything else it sends is a finished turn.
const CODEX_PROMPT_NOTIFY_RE = /^(?:approval requested\b|codex wants to\b|plan mode prompt\b|question:)/i;

// An explicit OSC 9/777 from the foreground program. In an agent pane with a
// trusted source the structured signal already covers the same moment.
// "Claude is waiting for your input" is Claude Code's idle reminder, sent a
// minute after the turn ended, not a permission prompt.
function handleExplicitNotify(w: PaneWatcher, message: string): void {
  const now = Date.now();
  const kind = /waiting\s*for\s*your\s*input/i.test(message)
    ? ("done" as const)
    : (w.runtime === "claude" &&
          /approv|permission|review|needs|attention|confirm|waiting|input/i.test(message)) ||
        (w.runtime === "codex" && CODEX_PROMPT_NOTIFY_RE.test(message))
      ? ("blocked" as const)
      : ("done" as const);
  if (w.runtime !== null && hasTrustedSignals(w)) {
    tanLog(`pane=${w.paneId} explicit notification left to the structured source`);
    return;
  }
  if (kind === "done" && w.teammatesActive > 0) {
    tanLog(`pane=${w.paneId} explicit done held: ${w.teammatesActive} teammate(s) running`);
    if (w.state !== "blocked") emitPaneState(w, "background");
    return;
  }
  if (kind === "blocked") {
    w.state = "blocked";
  } else {
    w.state = "idle";
    if (w.runtime === "codex") {
      w.codexAwaitingIdle = true;
      w.codexScreen?.markCompleted();
    }
    w.teammatesActive = 0;
  }
  emitPaneState(w, kind === "blocked" ? "blocked" : "idle");
  if (kind === "blocked") noteQuestion(w, message ? oneLine(message, SUMMARY_MAX_CHARS) : null);
  if (w.replayingTail) return;
  if (w.runtime === null && !/\b(?:claude|codex|grok)\b/i.test(message)) {
    // A plain program's notification is shown the way a terminal would.
    w.lastOscNotifyAt = now;
    rearm(paneSourceKey(w.paneId));
    deliver(w, kind === "blocked" ? "blocked" : "done", { body: message || null, plain: true });
    return;
  }
  // Agent CLIs can emit a ready/waiting notification while their opening
  // screen paints. Without a submitted turn there is nothing to announce.
  if (!turnActive(w)) {
    tanLog(`pane=${w.paneId} explicit notification outside a turn, no alert`);
    return;
  }
  const isAgentIdleEcho = kind === "done" && /waiting\s*for\s*your\s*input/i.test(message);
  if (isAgentIdleEcho && !workedLongEnough(w)) {
    tanLog(`pane=${w.paneId} idle echo without a turn since last input, no alert`);
    return;
  }
  w.lastOscNotifyAt = now;
  if (kind === "blocked") {
    deliver(w, "blocked", { body: message || null });
    return;
  }
  requestDone(w, { origin: "explicit", body: isAgentIdleEcho ? null : message, delayMs: 0 });
}

function runtimeLabel(runtime: PublicAgentRuntime | null): string {
  if (runtime === "claude") return "Claude Code";
  if (runtime === "codex") return "Codex";
  if (runtime === "grok") return "Grok";
  if (runtime === "pi") return "Pi";
  if (runtime === "omp") return "Oh My Pi";
  if (runtime === "antigravity") return "Antigravity";
  return "Terminal";
}

// Push a translated chip RuntimeState to the renderer, focus-independent. The
// chip must update even while the user is looking elsewhere (the case where
// the renderer's own poller is frozen). Dedup on lastEmittedState.
function emitPaneState(w: PaneWatcher, chipState: RuntimeState, shellReturned = false): void {
  if (w.excluded) return;
  // An agent between turns with work of its own still running is not ready.
  if (chipState === "idle" && backgroundActive(w, Date.now())) chipState = "background";
  if (w.lastEmittedState === chipState) return;
  const previousState = w.lastEmittedState;
  w.lastEmittedState = chipState;
  if (chipState !== "blocked") w.authPrompts = undefined;
  const now = Date.now();
  noteClockState(w, chipState, now);
  const workingSince = nextWorkingSince(previousState, chipState, w.activity.workingSince, now);
  // A prompt answered or gone takes its question with it, and a pane that
  // stopped working (its turn ended, Esc, a failure) its step: work that
  // starts again without a new prompt has no step of its own yet.
  const working = chipState === "working" || chipState === "stalled";
  noteActivity(
    w,
    chipState === "blocked"
      ? { stateSince: now, workingSince }
      : { stateSince: now, workingSince, question: null, ...(working ? {} : { step: null }),
        ...(!working && w.activity.tool === COMPACTING_CONTEXT ? { tool: null } : {}) },
  );
  tanLog(`pane=${w.paneId} chip-state -> ${chipState} (runtime=${w.runtime})`);
  sendPaneState(w, chipState, shellReturned);
}

function sendPaneState(w: PaneWatcher, state: RuntimeState, shellReturned = false): void {
  emitTerminalAgentState({
    workspaceId: w.workspaceId,
    tabId: w.tabId,
    paneId: w.paneId,
    runtime: w.runtime,
    state,
    runtimeFromScreen: w.runtimeFromScreen,
    ...(shellReturned ? { shellReturned } : {}),
    ...(engineAgents.has(w.paneId) ? { engineChat: true } : {}),
  });
}

// Where the renderer last placed a user pane, whether or not an agent in it
// ever reported a state. Survives a window reload, after which the renderer no
// longer holds the layouts of workspaces it has not reopened. Cora worker
// panes stay unplaced: their run decides where their calls go.
export function terminalPanePlacement(
  paneId: string,
): { workspaceId: string; tabId: string; tabTitle: string } | null {
  const watcher = watchers.get(paneId);
  if (!watcher || watcher.disposing || watcher.excluded) return null;
  return { workspaceId: watcher.workspaceId, tabId: watcher.tabId, tabTitle: watcher.tabTitle };
}

// Level-triggered companion to the live terminal-agent:state event, for
// renderer reloads and cold hydration.
export function manualTerminalPaneIds(): Set<string> {
  return new Set([...watchers.values()].filter((w) => !w.excluded && !w.disposing).map((w) => w.paneId));
}

export function terminalAgentStateSnapshot(workspaceId?: string, paneId?: string): TerminalAgentStatePayload[] {
  const out: TerminalAgentStatePayload[] = [];
  // A mounting terminal and its silent-shell check need just their own row.
  const candidates = paneId === undefined ? watchers.values() : [watchers.get(paneId)];
  for (const w of candidates) {
    if (!w || w.excluded || w.lastEmittedState === null) continue;
    if (workspaceId && w.workspaceId !== workspaceId) continue;
    out.push({
      workspaceId: w.workspaceId,
      tabId: w.tabId,
      paneId: w.paneId,
      runtime: w.runtime,
      state: w.lastEmittedState,
      runtimeFromScreen: w.runtimeFromScreen,
      ...(engineAgents.has(w.paneId) ? { engineChat: true } : {}),
    });
  }
  return out;
}

function compactDuration(ms: number | null | undefined): string | null {
  if (ms === null || ms === undefined || !Number.isFinite(ms) || ms < 10_000) return null;
  const seconds = Math.round(ms / 1_000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

export interface TerminalAgentTurnEnd {
  paneId: string;
  failed: boolean;
  /** The agent's whole final message, or what went wrong. */
  message: string | null;
  at: number;
}

const turnEndListeners = new Set<(event: TerminalAgentTurnEnd) => void>();
type TurnStartListener = (paneId: string, at: number, source: AgentTurn["source"], studio: boolean) => void;
const turnStartListeners = new Set<TurnStartListener>();

export function onTerminalAgentTurnStarted(listener: TurnStartListener): () => void {
  turnStartListeners.add(listener);
  return () => turnStartListeners.delete(listener);
}

/**
 * Every end-of-turn message of a lead agent, wake-ups after background work
 * included, every prompt the user submitted, and the agent's session ending
 * or its program quitting: what the Catch-up panel reads (catch-up.ts).
 * Nothing is built while nobody listens.
 */
export interface TerminalAgentReport {
  paneId: string;
  runtime: PublicAgentRuntime | null;
  workspaceId: string;
  tabId: string;
  tabTitle: string;
  kind: "report" | "prompt" | "ended";
  sessionId: string | null;
  message: string | null;
  /** Claude's UserPromptSubmit, or the typed input reported by Codex with its answer. */
  prompt?: string | null;
  /** The prompt was sent with Enter from the keyboard in the pane, not injected or given on the command line. */
  typed?: boolean;
  /** Codex echoes the input at completion, sometimes long after the transcript was read. */
  promptStartedAt?: number;
  /** The prompt is only text the user did not write: another session's message, or a line Studio typed. */
  fromAgent?: boolean;
  /** The pane's last Esc or Ctrl+C before the prompt (ms), when there was one. */
  interruptAt?: number;
  at: number;
}

const reportListeners = new Set<(event: TerminalAgentReport) => void>();

export function onTerminalAgentReport(listener: (event: TerminalAgentReport) => void): () => void {
  reportListeners.add(listener);
  return () => reportListeners.delete(listener);
}

function emitAgentReport(
  w: PaneWatcher,
  report: Pick<TerminalAgentReport, "kind" | "sessionId" | "message" | "prompt" | "typed" | "fromAgent" | "interruptAt" | "promptStartedAt">,
): void {
  if (reportListeners.size === 0 || w.excluded || w.disposing || w.replayingTail) return;
  // A one-shot run beside the pane's own session says nothing for it.
  if (report.sessionId && w.leadSessionId && report.sessionId !== w.leadSessionId) return;
  const record = w.runtime === "codex" ? latestSessionStart(w.paneId) : null;
  const sessionId = report.sessionId ?? (record?.runtime === "codex" && record.active ? record.sessionId : null);
  const event = { paneId: w.paneId, workspaceId: w.workspaceId, tabId: w.tabId, tabTitle: w.tabTitle, runtime: w.runtime, ...report, sessionId, at: Date.now() };
  for (const listener of reportListeners) {
    try {
      listener(event);
    } catch (err) {
      console.warn("[terminal-agent-notify] report listener failed:", err);
    }
  }
}

// A turn counts as ended where its alert goes out: after the confirm delay,
// and only once the background work it started has drained.
export function onTerminalAgentTurnEnded(listener: (event: TerminalAgentTurnEnd) => void): () => void {
  turnEndListeners.add(listener);
  return () => turnEndListeners.delete(listener);
}

function emitTurnEnded(w: PaneWatcher, failed: boolean, body: string | null, origin: DoneOrigin | null): void {
  const event = { paneId: w.paneId, failed, message: failed ? body : (w.finalMessage ?? body), at: Date.now() };
  w.lastTurnEnd = { at: event.at, failed, origin: failed ? null : origin };
  stampWork(w, event.at, true);
  for (const listener of turnEndListeners) {
    try {
      listener(event);
    } catch (err) {
      console.warn("[terminal-agent-notify] turn-end listener failed:", err);
    }
  }
}

// Publish a turn-boundary alert into the unified pipeline. Suppression (the
// user looking at the pane, same-kind repeats) is the notify policy's job.
function deliver(
  w: PaneWatcher,
  kind: "done" | "blocked" | "failed",
  detail: {
    body?: string | null;
    durationMs?: number | null;
    backgroundRunning?: number;
    followUp?: boolean;
    plain?: boolean;
    auth?: boolean;
    origin?: DoneOrigin;
  } = {},
): void {
  if (w.excluded) return;
  if (w.replayingTail) {
    tanLog(`pane=${w.paneId} replay suppressed alert kind=${kind}`);
    return;
  }
  tanLog(`pane=${w.paneId} ALERT kind=${kind} runtime=${w.runtime} ws=${w.workspaceId} tab=${w.tabId}`);
  if (kind !== "blocked") emitTurnEnded(w, kind === "failed", detail.body ?? null, detail.origin ?? null);
  const label = detail.plain ? "Terminal" : runtimeLabel(w.runtime);
  const where = w.tabTitle ? ` · ${w.tabTitle}` : "";
  const status =
    kind === "done"
      ? detail.followUp
        ? "finished background work"
        : "finished"
      : kind === "failed"
        ? "stopped"
        : "needs you";
  const parts: string[] = [];
  if (detail.body) parts.push(detail.body);
  else if (kind === "done") parts.push(detail.followUp ? "Its background tasks are done." : "Finished its turn.");
  else if (kind === "blocked") parts.push("Waiting for your answer.");
  else parts.push("Stopped unexpectedly.");
  if (kind === "done") {
    const duration = compactDuration(detail.durationMs);
    if (duration) parts.push(`took ${duration}`);
    const running = detail.backgroundRunning ?? 0;
    if (running > 0) parts.push(`${running} background task${running === 1 ? "" : "s"} still running`);
  }
  const account = !detail.auth ? null
    : w.runtime === "claude" ? pty.nativeClaudeProfileId(w.paneId)
    : w.runtime === "codex" ? pty.nativeCodexProfileId(w.paneId)
    : w.runtime === "grok" ? pty.nativeGrokProfileId(w.paneId) : null;
  const session = latestSessionStart(w.paneId);
  const conversationId = w.turn?.sessionId || engineAgents.get(w.paneId)?.sessionId || (session?.runtime === w.runtime && session.active !== false &&
    Date.parse(session.timestamp) >= w.activity.sessionSince - 5_000 ? session.sessionId : null);
  publish({
    kind:
      kind === "done"
        ? "terminal.agent.done"
        : kind === "failed"
          ? "terminal.agent.failed"
          : "terminal.agent.needs-input",
    sourceKey: paneSourceKey(w.paneId),
    ...(account ? { signInAccount: `${w.runtime}:${account}` } : {}),
    ...(kind === "blocked" && !detail.auth ? { approval: true } : {}),
    // A prompt reads amber, a finished turn green, an explicit failure red.
    tone: kind === "done" ? "success" : kind === "failed" ? "danger" : "warning",
    title: `${label} ${status}${where}`,
    ...(w.workspaceName ? { workspaceName: w.workspaceName } : {}),
    body: parts.join(" · "),
    soundKind: kind === "done" ? "done" : kind === "failed" ? "failed" : "needs-you",
    target: { type: "terminal", workspaceId: w.workspaceId, tabId: w.tabId, paneId: w.paneId,
      ...(conversationId ? { conversationId } : {}) },
  });
  // A finished turn is when the subscription quota actually moved.
  nudgeUsageRefresh();
}

// What a pane keeps of an agent message for the board; it shows one line.
const ACTIVITY_TEXT_MAX = 4_000;

interface PaneActivity {
  stateSince: number;
  /** Start of the current working stretch; null while not working. */
  workingSince: number | null;
  sessionSince: number;
  prompt: string | null;
  message: string | null;
  question: string | null;
  tool: string | null;
  /** The lead's newest step this turn (agentStepText); unlike `tool`, kept between calls. */
  step: string | null;
}

function emptyActivity(): PaneActivity {
  const now = Date.now();
  return { stateSince: now, workingSince: null, sessionSince: now, prompt: null, message: null, question: null, tool: null, step: null };
}

// Screen readers report the same prompt on every repaint; only a real change
// is recorded and pings the board.
function noteActivity(w: PaneWatcher, patch: Partial<PaneActivity>): void {
  let changed = false;
  for (const key of Object.keys(patch) as (keyof PaneActivity)[]) {
    if (w.activity[key] !== patch[key]) {
      changed = true;
      break;
    }
  }
  if (!changed) return;
  w.activity = { ...w.activity, ...patch };
  if (!w.excluded) signalAgentBoardChanged();
}

// What a blocked pane waits on. The first account of a prompt is the most
// specific (a hook's question text before the screen's "Permission for ..."
// or a generic notification), so a repaint or a later report of the same
// prompt keeps it; emitPaneState clears it once the pane leaves blocked.
function noteQuestion(w: PaneWatcher, body: string | null): void {
  if (w.lastEmittedState === "blocked" && w.activity.question) return;
  noteActivity(w, { question: body });
}

// Every user pane hosting an agent, for the rail's Agents view. Cora worker
// panes are left out: their runs stand for them. Accounts are filled in by
// agent-board.ts, which owns the pty lookups.
export function terminalAgentActivitySnapshot(): TerminalAgentActivity[] {
  const out: TerminalAgentActivity[] = [];
  for (const w of watchers.values()) {
    if (w.excluded || w.disposing || !w.runtime) continue;
    const state = w.lastEmittedState ?? "launching";
    const active = state === "working" || state === "blocked" || state === "stalled";
    const background = state === "background" ? w.background.summary(Date.now()) : null;
    out.push({
      paneId: w.paneId,
      workspaceId: w.workspaceId,
      tabId: w.tabId,
      tabTitle: w.tabTitle,
      runtime: w.runtime,
      state,
      stateSince: w.activity.stateSince,
      workingSince: w.activity.workingSince ?? undefined,
      sessionSince: w.activity.sessionSince,
      turnStartedAt: w.turn && !w.turn.announced ? w.turn.startedAt : null,
      tool: active ? w.activity.tool : null,
      step: active ? w.activity.step : null,
      prompt: w.activity.prompt,
      message: summarizeAgentMessage(w.activity.message),
      question: state === "blocked" ? w.activity.question : null,
      background,
      accountProfileId: null,
    });
  }
  return out;
}

// ── The worktree idle clock ──────────────────────────────────────────────

// A turn's start and its end, however it ended (done, interrupted, closed,
// gone). Blocked counts only after work began: a prompt at startup is no
// work yet, a permission asked inside a turn is.
function noteClockState(w: PaneWatcher, state: RuntimeState, now: number): void {
  const busy =
    state === "working" ||
    state === "background" ||
    state === "stalled" ||
    (state === "blocked" && (w.clockBusy || (w.turn !== null && !w.turn.announced)));
  if (busy === w.clockBusy) {
    if (busy) stampWork(w, now, false);
    return;
  }
  w.clockBusy = busy;
  stampWork(w, now, true);
  if (!busy) w.clockCwds.clear();
}

// Every folder the pane's agent may be working in: the one its last Claude
// hook reported, the one its live session started in, the terminal's
// foreground process's (Linux) and the shell's start. Crediting each errs
// towards "worked here lately", never towards idle.
function workCwds(w: PaneWatcher): string[] {
  const cwds = new Set<string>();
  if (w.hookCwd) cwds.add(w.hookCwd);
  const engine = engineAgents.get(w.paneId);
  if (engine) cwds.add(engine.cwd);
  const record = latestSessionStart(w.paneId);
  if (record?.cwd && record.runtime === w.runtime && record.sessionId && record.sessionId === w.scheduledSession) cwds.add(record.cwd);
  const foreground = foregroundCwd(w.paneId);
  if (foreground) cwds.add(foreground);
  try {
    const start = pty.sessionCwd(w.paneId);
    if (start) cwds.add(start);
  } catch {
    // No session: the other folders.
  }
  const resolved = new Set<string>();
  for (const cwd of cwds) addClockCwd(resolved, cwd);
  return [...resolved];
}

// The folder of the terminal's foreground process (Linux), else null.
function foregroundCwd(paneId: string): string | null {
  try {
    const pid = process.platform === "linux" ? pty.sessionPid(paneId) : null;
    if (!pid) return null;
    const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
    const foreground = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[5]);
    return fs.readlinkSync(`/proc/${Number.isSafeInteger(foreground) && foreground > 0 ? foreground : pid}/cwd`);
  } catch {
    // A process that exited.
    return null;
  }
}

/**
 * Where a pane works now, for Source Control: the folder its Claude agent's
 * last hook reported (its Bash tool may have moved), else the terminal's
 * foreground process's folder (Linux), else null for the caller's own record.
 */
export function paneWorkCwd(paneId: string): string | null {
  const w = watchers.get(paneId);
  if (w && !w.excluded && w.hookCwd) return w.hookCwd;
  const engine = engineAgents.get(paneId);
  if (engine) return engine.cwd;
  return foregroundCwd(paneId);
}

// A folder as spelled and as resolved through links: the clean-up compares
// against resolved paths, the pane may know only a symlinked spelling.
function addClockCwd(cwds: Set<string>, cwd: string): void {
  cwds.add(cwd);
  try {
    cwds.add(fs.realpathSync(cwd));
  } catch {
    // Gone or unreadable: the spelling alone.
  }
}

const CLOCK_STAMP_EVERY_MS = 10_000;

// The work is credited to every folder seen since it began, through to its end.
function stampWork(w: PaneWatcher, at: number, edge: boolean): void {
  // Replayed output is history, not work now.
  if (w.excluded || !w.runtime || w.replayingTail) return;
  // Inside a turn, a stamp every few seconds is plenty.
  if (!edge && at - w.clockStampedAt < CLOCK_STAMP_EVERY_MS) return;
  w.clockStampedAt = at;
  for (const cwd of workCwds(w)) w.clockCwds.add(cwd);
  noteAgentTurn(w.workspaceId, [...w.clockCwds], at, edge);
}

/**
 * When an agent `include` takes (by the pane's workspace and a folder it
 * worked in, null when none is known) last worked: now while one is at
 * work, else its last turn's start or end, also for a pane closed since or
 * a turn before a restart; null when none did.
 */
export function terminalAgentLastTurnAt(include: (workspaceId: string, cwd: string | null) => boolean, now = Date.now()): number | null {
  for (const w of watchers.values()) {
    if (w.excluded || w.disposing || !w.runtime || !w.clockBusy) continue;
    const cwds = new Set([...w.clockCwds, ...workCwds(w)]);
    if (cwds.size ? [...cwds].some((cwd) => include(w.workspaceId, cwd)) : include(w.workspaceId, null)) return now;
  }
  return lastAgentTurnAt(include);
}

export function codexAgentRevision(paneId: string): number {
  return watchers.get(paneId)?.codexRollout?.agentRevision ?? 0;
}

export function codexAgentClosed(paneId: string, transcriptPath: string | undefined, id: string): boolean {
  const tail = watchers.get(paneId)?.codexRollout;
  return !!tail && tail.path === transcriptPath && tail.agentClosed(id);
}

export function terminalAgentTaskHints(paneId: string, runtime: string, sessionId: string): BackgroundTaskHint[] {
  const w = watchers.get(paneId);
  if (!w?.attached || w.disposing || w.excluded || w.runtime !== runtime) return [];
  if (runtime === "claude" && sessionId === w.backgroundSessionId) return w.background.chatTasks(Date.now());
  if (runtime === "codex" && w.codexRollout) {
    const record = latestSessionStart(paneId);
    if (record?.sessionId === sessionId && record.transcriptPath === w.codexRollout.path) return w.codexRollout.chatTasks();
  }
  return [];
}

// What codara_session_status reads of one pane; null when no watcher holds it.
export function terminalAgentSessionLive(paneId: string): AgentSessionLive | null {
  const w = watchers.get(paneId);
  if (!w || w.excluded || w.disposing) return null;
  const state = w.lastEmittedState ?? "launching";
  return {
    runtime: w.runtime,
    state,
    tool: state === "working" && w.codexScreen?.compacting() ? COMPACTING_CONTEXT : w.activity.tool,
    question: state === "blocked" ? w.activity.question : null,
    lastTurnStartedAt: w.lastTurnStartedAt,
    turnActive: turnActive(w),
    hibernatedAt: w.hibernatedAt,
  };
}

/** When input other than Studio's own notices last reached the pane. */
export function terminalAgentOutsideInputAt(paneId: string): number {
  return watchers.get(paneId)?.lastOutsideInputAt ?? 0;
}

// Whether a relayed answer may be typed into the pane is decided from this
// (relayAnswerTargetRefusal in shared/session-relay.ts). Null for an unknown,
// closing or Cora-run pane.
export function terminalAgentAnswerEvidence(paneId: string): RelayAnswerEvidence | null {
  const w = watchers.get(paneId);
  if (!w || w.excluded || w.disposing) return null;
  return {
    runtime: w.runtime,
    running: w.attached && !w.agentProcGone && agentRuns(w),
    hooks: w.signals.hooks,
    // In Chat the agent reports its own state, as a program status does.
    programStatus: w.signals.programStatus || engineAgents.has(paneId),
    programState: engineAgents.has(paneId) ? w.state : w.lastProgramState,
    state: w.state,
    chipState: w.lastEmittedState,
    turnActive: turnActive(w),
    pendingDone: w.pendingDone !== null || !!w.pendingStop || w.heldDone !== null,
    pendingToolCalls: w.pendingToolCalls,
    backgroundRunning: w.background.size,
    teammatesActive: w.teammatesActive,
    codexAwaitingIdle: w.codexAwaitingIdle,
    lastTurnStartedAt: w.lastTurnStartedAt,
    lastTurnEnd: w.lastTurnEnd,
    lastUserInputAt: w.lastUserInputAt,
    lastSubmitAt: w.lastSubmitAt,
  };
}

// Test/maintenance escape hatch: drop every watcher. Safe to call repeatedly.
export function disposeAllTerminalAgentWatchers(): void {
  for (const paneId of [...watchers.keys()]) removeWatcher(paneId);
}

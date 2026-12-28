// Tab discriminated union for the workspace's tabs+stacks layout.
//
// Every "kind" maps 1:1 to a Stack component (ChatStack, EditorStack,
// TerminalStack, PreviewStack, RunsStack). The Stack is responsible for keeping every tab
// of its kind mounted in an absolutely positioned div and toggling
// `visibility: hidden` + `pointer-events: none` based on whether the tab
// owns the active id. Mounting is the contract that keeps editor cursors,
// terminal PTYs, and dev-server iframes alive across tab switches.

import type { ChatEngineRuntime, ChatSettings } from "@shared/chat-engine";
import type { AgentHibernationRuntime, AgentSleepSummary } from "@shared/agent-hibernation";
import type { TerminalAgentOwner } from "@shared/agent-terminal-owner";
import type { EditorViewState } from "./editorView";
import type { ScopedTabView, ScrollTabView } from "./tabView";
import type { AgentPermission } from "../workers/launch-commands";
import type { SentenceDraft } from "../components/automations/flow/sentence-model";
import type {
  FsEntry,
  RuntimeState,
  TerminalAgentRuntime,
} from "@shared/types";

export type TabId = string;

// The colors Chrome offers for its tab groups, so a group an agent mirrors
// into the user's Chrome keeps its color there.
export type TabGroupColor =
  | "grey"
  | "blue"
  | "red"
  | "yellow"
  | "green"
  | "pink"
  | "purple"
  | "cyan"
  | "orange";

// A named, colored run of adjacent tabs in one workspace's strip. Every member
// carries the same record (see tabGroups.ts), so the group persists and moves
// with the tab list alone.
export interface TabGroup {
  id: string;
  name: string;
  color: TabGroupColor;
  collapsed?: boolean;
}

export interface BaseTab {
  id: TabId;
  title: string;
  group?: TabGroup;
}

export interface ChatTab extends BaseTab {
  kind: "chat";
  tooltip?: string;
}

export interface EditorTab extends BaseTab {
  kind: "editor";
  // Path on disk; the editor stack uses path as its content key.
  path: string;
  // Synthesized FsEntry that the existing EditorPane component expects. The
  // tab carries it so the FileTree click → openFileTab path can pre-fill
  // ext/name without a second IPC round-trip.
  entry: FsEntry;
  dirty: boolean;
  // VS Code-style preview tabs are temporary: opening another file replaces
  // the preview until the tab is pinned by double-clicking or by editing.
  preview?: boolean;
  // The view set in this tab's viewer (mode, zoom, scroll); see editorView.ts.
  view?: EditorViewState;
}

// A sleeping agent pane (see TerminalLeaf.hibernation).
export interface TerminalLeafHibernation {
  runtime: AgentHibernationRuntime;
  sleptAt: number;
  // The card's line about the session, when main found one.
  summary?: AgentSleepSummary | null;
  // The memory the stop gave back, where the platform reports it.
  freedBytes?: number | null;
  // The user asked for the agent back (Resume, Enter): the pane resumes it
  // once on screen. Showing a sleeping pane alone never resumes it.
  resumeRequested?: boolean;
  // The last resume failed; the card shows why and offers it again.
  wakeError?: string | null;
  // The session comes from Chat: its first start takes Chat's model and effort.
  fromChat?: ChatSettings;
}

// A session open in Chat through the chat engine (src/main/chat-engine), not
// through this pane's terminal. See TerminalLeaf.engineChat.
export interface TerminalLeafEngineChat {
  runtime: ChatEngineRuntime;
  // Null until the agent has a conversation to come back to.
  nativeSessionId: string | null;
  cwd: string;
  accountProfileId?: string;
  settings?: ChatSettings;
  // The chosen permission mode asks before it acts, so the terminal must not
  // start with the skip-permissions flag Studio's own launches carry.
  asksFirst?: boolean;
  // Runtime-only: the session is on its way out of or into the terminal,
  // which is what the pane shows meanwhile. A quit in between comes back as
  // the chat.
  handoff?: "to-chat" | "to-terminal";
}

// What a pane asleep at quit keeps on disk so it comes back asleep, with its
// card, instead of relaunching its agent (see TerminalLeaf.restoreAsleep).
export interface TerminalLeafRestoreAsleep {
  runtime: AgentHibernationRuntime;
  sleptAt: number;
  summary?: AgentSleepSummary | null;
}

// Durable pointer to a Claude/Codex CLI session detected in a terminal leaf,
// whether it came from Codara's launcher or a command typed by the user.
// Persisted with the tab layout so a reopen can relaunch the same conversation
// with `claude --resume <id>` /
// `codex resume <id>`. Only the session id (+ its cwd) is stored — the transcript
// itself lives in the CLI's own on-disk history and is rehydrated by --resume.
// Unlike `worker`/`autorun` (transient, stripped on save), this survives restart.
export interface TerminalAgentSession {
  runtime: "claude" | "codex" | "grok" | "pi" | "omp" | "antigravity";
  /** Frozen native Claude account. Undefined is legacy personal/unset. */
  nativeClaudeProfileId?: string;
  /** Frozen native Codex account home. Undefined is legacy/personal. */
  nativeCodexProfileId?: string;
  /** Frozen native Grok Build account home. Undefined is legacy/personal. */
  nativeGrokProfileId?: string;
  // Claude: UUID we forced with `--session-id`. Codex: UUID discovered from the
  // rollout filename after launch. Pi: the id main attributes to the pane's Pi
  // process (pi-session-tracker.ts), resumed with `pi --session <id>`. Empty
  // string means "capture still pending" (Codex, before discovery resolves).
  sessionId: string;
  // The exact cwd the session was launched from. Claude resume is scoped to this
  // directory's project bucket, so restore must relaunch from the same cwd.
  cwd: string;
  // Full path to the CLI's jsonl transcript, when known — lets restore probe
  // existence with a single stat (mainly for Codex, whose sessions are not
  // path-addressable by cwd).
  transcriptPath?: string;
  // ISO timestamp of capture; debugging / staleness only.
  capturedAt: string;
  // True while the pane's runtime poller currently detects this agent running;
  // undefined/false = not running. Restore eligibility requires active===true
  // in the persisted blob — old blobs without the field are deliberately not
  // restore-eligible (only sessions RUNNING at quit come back on reopen).
  active?: boolean;
}

export type TerminalLeafOrigin = {
  kind: "phone";
  deviceName: string;
  // Initial phone grid, carried only by the runtime-only origin metadata so
  // the renderer can spawn the shared PTY at the correct size on its first
  // frame. Later terminal.resize messages remain authoritative.
  initialCols?: number;
  initialRows?: number;
};

// Tab kinds that may be docked into a terminal tab's split grid. A docked tab
// keeps living in the `tabs` array and stays mounted by its own Stack — only
// its RECT comes from the pane tree (see dockGeometry.ts). Moving the content
// itself into TerminalStack's subtree would re-parent it, which reloads a
// <webview> guest and throws away editor/chat state.
//
// Every workspace-level surface is here: if a tab can fill the workbench, it
// can take half of it instead. The two exclusions are structural rather than
// arbitrary — a terminal tab IS the grid (its panes already move between tabs
// by drag), and run-owned tabs live in the chat panel's inner strip, so
// canDockTab() screens those out on top of this list.
export type DockableTabKind =
  | "preview"
  | "editor"
  | "chat"
  | "diff"
  | "workspace"
  | "whiteboard"
  | "usage"
  | "automations";

// What a grid cell hosts. `undefined` on a leaf means a terminal, which keeps
// every pre-dock persisted layout structurally valid.
export type PaneContent =
  | { type: "terminal" }
  | { type: "tab"; tabId: TabId; tabKind: DockableTabKind };

// Each terminal tab owns a recursive tree of panes. A leaf is one PTY-backed
// pane (or, when `content` names a tab, a docked cell lending its rect to
// another tab's content); a split renders two children separated by a
// draggable handle. The tab remembers which leaf is "active" so split / close
// shortcuts know what to operate on, and so per-pane URL detection can
// highlight the right surface.
export interface TerminalLeaf {
  machineAttachment?: import("@shared/machines").MachineAttachment;
  kind: "leaf";
  // Durable. While set (and not in a handoff) the pane shows Chat and has no
  // pty: agentSession and autorun stay empty, so nothing can start a second
  // owner of the session. `worker` mirrors the chat's state for tabs and rail.
  engineChat?: TerminalLeafEngineChat | null;
  /** What Chat's composer starts with. Stays out of the persisted layout. */
  chatDraft?: string;
  // Cell identity. For terminal cells this is also the PTY session id; dock
  // cells use a `dock_*` id that is never handed to the PTY layer. Every
  // paneTree operation keys off this alone, which is why splitting, moving,
  // resizing and closing work on dock cells without a generic Pane<T>.
  paneId: string;
  // Absent === { type: "terminal" }.
  content?: PaneContent;
  cwd?: string;
  // Runtime-only trusted origin for the live PTY. Keeping ownership on the leaf
  // makes it follow that pane through tab moves and detaches without marking
  // unrelated sibling panes. Cold hydration strips it before spawning a fresh
  // local shell.
  origin?: TerminalLeafOrigin;
  // Runtime-only: the workspace whose agent opened this pane from there
  // (codara_terminal_create with `workspace`), shown on the tab. Stripped on
  // persist like origin, since a relaunch starts a fresh shell.
  openedBy?: string;
  // Session started through delegation, distinct from an agent's shell.
  delegated?: boolean;
  // Durable: the agent that opened this pane through codara_terminal_create,
  // so it may still close the pane after a relaunch.
  agentOwner?: TerminalAgentOwner;
  // Runtime scrollback snapshot used to preserve context while panes move
  // between mounted workspace layers. Cold hydration strips it, so a full app
  // relaunch always starts with a clean shell.
  scrollback?: string;
  // Locally remembered URL sniffed on this leaf's stdout. Used to suppress
  // repeat preview-tab spawns from the same pane.
  detectedUrl?: string;
  // Set when an orchestration worker is hosted in this leaf. The pane still
  // renders as a normal TerminalPane (so the user sees live agent output);
  // the meta drives a small chip overlay and prevents the leaf from being
  // claimed for another worker while one is running.
  worker?: TerminalLeafWorker | null;
  // One-shot shell command typed into the PTY once the shell prompt has
  // settled. Used by the "Worker — Claude/Codex" entries in the new-tab
  // picker to auto-launch the agent CLI without the user having to retype
  // the flags. Consumed by useTerminalSession on first spawn and ignored on
  // any later re-mount (the PTY persists across remounts, so the command
  // should only fire once per session).
  autorun?: string;
  // Single-use ticket for a past session on the SSH guest. Main holds what it
  // opens, so the layout never learns the session and never saves the ticket.
  guestSession?: string;
  // Durable Claude/Codex session pointer for an agent running in this pane.
  // Cold hydration validates it and marks an active session as eligible for the
  // opt-in resume-on-launch flow; the preference is checked before any command
  // is started.
  agentSession?: TerminalAgentSession | null;
  // Durable: what this pane's session was allowed in Chat before it moved to
  // the terminal. Beside the pointer, not in it, because hooks, discovery and
  // main all replace pointers. Every resume of this pane keeps it.
  agentPermission?: AgentPermission;
  // Runtime-only, one-shot cold-restore marker. It is derived from a validated
  // active agentSession during hydration and is never written to localStorage.
  bootResume?: boolean;
  // Runtime-only: Codara stopped this pane's idle agent to save memory (agent
  // hibernation, lib/agentHibernation.ts); the pane shows a card and resumes
  // the agent when the user asks. Never written to localStorage as is.
  hibernation?: TerminalLeafHibernation | null;
  // Durable, written only with the restore preference: the pane was asleep
  // when Codara quit, so the next launch mounts it asleep (hibernation with
  // its card) instead of relaunching the agent. Its agentSession stays the
  // session that Resume brings back.
  restoreAsleep?: TerminalLeafRestoreAsleep;
  // The user pinned this pane awake: agent hibernation never stops it.
  keepAwake?: boolean;
  // Runtime-only frozen account for a phone-created Claude pane before its
  // durable session pointer has been discovered.
  nativeClaudeProfileId?: string;
  nativeGrokProfileId?: string;
}

export interface TerminalLeafWorker {
  runtime?: TerminalAgentRuntime;
  /** Frozen native Codex account for CLI-backed worker panes. */
  nativeCodexProfileId?: string;
  /** Frozen native Claude account for CLI-backed worker panes. */
  nativeClaudeProfileId?: string;
  /** Frozen native Grok Build account for CLI-backed worker panes. */
  nativeGrokProfileId?: string;
  runId: string;
  workerTaskId: string;
  attemptId: string;
  source: "spark" | "manual";
  // Human task title (WorkerTask.title) shown in the worker pane header so the
  // user can tell panes apart. Best-effort: filled from a getRun lookup, so it
  // can lag the pane by a beat or stay unset if the lookup fails.
  title?: string;
  // 1-based WorkerAttempt.attemptNumber. The pane header shows "attempt N"
  // when > 1, and open-from-graph prefers the leaf with the highest ordinal.
  attemptOrdinal?: number;
  // Which harness executes the attempt: "cli" panes host a real provider TUI,
  // "pi" panes mirror the main-process Pi event stream. Derived from
  // WorkerAttempt.command, which is only stamped at launch — undefined before
  // then.
  harness?: "pi" | "cli";
  // WorkerAttempt.model, the model this attempt actually launched on. The
  // pane header names this rather than the provider, because under Pi every
  // worker runs on the same harness and "Claude"/"Codex" only identifies the
  // subscription. Undefined for attempts recorded before the field existed,
  // which is why the header still falls back to the harness/provider label.
  model?: string;
  // WorkerAttempt.startedAt (ISO). Drives the header's live elapsed readout;
  // absent until the attempt has actually launched.
  startedAt?: string;
  // Lifecycle of the worker attempt. While "running" the chip pulses; on
  // "done" the pane may show a static completion chip until the foreground
  // agent exits and the shell prompt is back.
  state: "running" | "done";
  // Foreground Claude/Codex process state as sniffed from the terminal
  // stream. Codara can finish the attempt before the user exits the TUI; once
  // the shell prompt is back, the pane should stop showing an agent chip.
  agentRunning?: boolean;
  // Finer-grained live state of the foreground agent. Two writers feed it: the
  // visible-buffer poller in useTerminalSession (fast, freezes when the pane is
  // hidden) and the focus-independent main-process notifier
  // (terminal-agent-notify.ts → terminal-agent:state → App's onState effect),
  // which covers the hidden case where a turn finishes off-screen. Distinct from
  // `state` (the attempt LIFECYCLE): `runtimeState` drives the chip's label +
  // dot tone — "launching" (calm "starting"), "working" (pulsing accent),
  // "blocked" (steady amber "needs you"), "idle" (calm green "ready" — your
  // turn), "error" (red "exited"), or "done". Undefined until the first report.
  runtimeState?: RuntimeState;
}

export interface TerminalSplit {
  kind: "split";
  // "horizontal" = side-by-side (a | b); "vertical" = stacked (a / b).
  direction: "horizontal" | "vertical";
  // Fraction of the container occupied by `a` (0..1). Persisted so the user's
  // drag survives tab switches and re-renders.
  ratio: number;
  a: PaneNode;
  b: PaneNode;
}

export type PaneNode = TerminalLeaf | TerminalSplit;

export interface TerminalTab extends BaseTab {
  kind: "terminal";
  root: PaneNode;
  activePaneId: string;
  // Opaque CSS color token (e.g. "var(--agent-tab-accent)") marking the tab as
  // owned by a background agent that created it on the user's behalf. Drives the
  // tinted glyph + pill edge in TabBar so the user can tell an agent opened it.
  // Undefined for ordinary user-opened terminals. Stored as a token reference
  // rather than a literal so palette changes need no tab-model migration.
  // Persisted with the tab (it is not a leaf field, so the transient-state
  // strippers leave it intact).
  color?: string;
  // Run-scoped worker tabs are mounted like normal terminals so their PTYs
  // keep running, but the tab strip only shows them while their run is the
  // active chat.
  scope?: {
    kind: "workers";
    runId: string;
  };
  // When set, the named leaf is displayed at full tab size and every other
  // leaf is hidden via CSS (display:none) — but kept mounted, so xterm
  // canvases and PTY connections survive the zoom toggle. The split tree and
  // its ratios are untouched; on unzoom the original layout is restored
  // pixel-for-pixel. Cleared automatically when the leaf is closed or the
  // pane is split.
  zoomedPaneId?: string | null;
}

export interface PreviewTab extends BaseTab {
  kind: "preview";
  url: string;
  // Retained as provenance and the default automation target. Browser tabs
  // belong to the workspace and survive their originating chat/run.
  runId?: string;
  // A logged-out tab's in-memory Electron partition (codara-fresh-...). It is
  // fixed when the webview is created; after a restart the same name is an
  // empty partition again, so the tab comes back logged out.
  partition?: string;
  // How the person left the tab's view, restored after a restart: its own
  // page zoom (absent until the tab first saved one: it then opens at the
  // browser's default level) and the Phone, tablet and desktop view.
  view?: PreviewTabView;
}

export interface PreviewTabView {
  zoom?: number;
  responsive?: boolean;
}

// Runs tabs are derived from the selected chat. `runId === null` is kept only
// for backward-compatible persisted shapes; new visible Runs tabs point at a
// concrete chat/run.
export interface RunsTab extends BaseTab {
  kind: "runs";
  runId: string | null;
}

// A working-tree / index diff opened as its own workbench tab (VS Code's
// "file.ts (Working Tree)"). Identity is (path, staged) — everything else
// (untracked, renamed, still-changed-at-all) is derived live from the shared
// GitStatus at render time, so rename/commit/discard while the tab is open
// degrade gracefully instead of needing invalidation plumbing. The payload is
// intentionally this small so persistence needs no special casing.
export interface DiffTab extends BaseTab {
  kind: "diff";
  // Repo-relative path, forward-slash separated — matches GitFileChange.path.
  path: string;
  // true = diff of the index vs HEAD (staged); false = working tree vs index.
  // Ignored when commitHash is set (a committed diff has no staged side).
  staged: boolean;
  // When set, this tab shows the file's diff INSIDE that commit (read-only,
  // fetched via git.commitFileDiff) instead of a working-tree/index diff.
  // Identity becomes (path, commitHash). Persisted like any other field; a
  // hash gone after a rebase simply loads as a diff error, same degradation
  // contract as the working-tree case.
  commitHash?: string;
  // VS Code-style preview semantics: opening another diff (working-tree or
  // commit) REPLACES this tab until it is pinned by a double-click on the
  // row or the tab pill. One shared preview slot across both diff flavors.
  // Mirrors EditorTab.preview.
  preview?: boolean;
  // The review tab: every change of the workspace in one diff, with notes for
  // an agent (components/review). One per workspace; path is "" and staged,
  // commitHash and preview are unused.
  review?: boolean;
  // Where the diff was scrolled and, in the review, which files are folded;
  // scope is the repository it was set for (see tabView.ts).
  view?: DiffTabView;
}

export interface DiffTabView extends ScrollTabView {
  collapsed?: string[];
}

// Automations tabs host the workspace's scheduler + overnight-queue panel.
// Modeled on RunsTab: a single workspace-scoped surface mounted absolutely by
// AutomationsStack (the panel reads the active workspace's id/name/cwd from
// props passed down by App).
export interface AutomationsTab extends BaseTab {
  kind: "automations";
  // The search word and a New automation form not created yet; scope is the
  // workspace (see tabView.ts). For this run only: never in the saved layout.
  view?: AutomationsTabView;
}

export interface AutomationsTabView extends ScopedTabView {
  search?: string;
  draft?: SentenceDraft;
}

// Usage tabs host the token/cost analytics scanned from the provider CLIs'
// on-disk transcripts, fetched through window.spark.usageAnalytics.
// Machine-wide rather than workspace-scoped:
// the transcripts it reads cover every project on this machine.
export interface UsageTab extends BaseTab {
  kind: "usage";
  // The window, metric and breakdown chosen (see tabView.ts). For this run
  // only: never in the saved layout.
  view?: UsageTabView;
}

export interface UsageTabView extends ScopedTabView {
  windowDays?: number;
  /** "today" or a date while a single day is shown. */
  day?: string;
  metric?: string;
  breakdown?: string;
}

// An untitled whiteboard draft opened from the "+" picker. The board content
// itself is runtime-only (a module-level draft map in WhiteboardFilePreview
// keyed by this tab's id), so these tabs are never restored from a persisted
// layout — the first save-as replaces the draft tab with a regular editor tab
// bound to the saved .coraboard file, which IS durable.
export interface WhiteboardTab extends BaseTab {
  kind: "whiteboard";
}

// The home page as a tab of its own. It holds nothing: whatever is started
// from it takes its place (newTerminalTab's replaceTab).
export interface HomeTab extends BaseTab {
  kind: "home";
}

export interface WorkspaceTab extends BaseTab {
  kind: "workspace";
  tool: import("../components/catch-up/workspace-views").WorkspaceView;
}

export type Tab =
  | HomeTab
  | WorkspaceTab
  | ChatTab
  | EditorTab
  | TerminalTab
  | PreviewTab
  | RunsTab
  | AutomationsTab
  | UsageTab
  | WhiteboardTab
  | DiffTab;

// True when a tab represents content owned by an orchestration run (worker
// terminal or Runs canvas). These render inside
// the chat panel's inner tab strip instead of the top tab bar — which also
// means they have NO pill anywhere once their owning chat tab is closed, so
// tab-close/reroute logic must never leave one of them as the active tab.
// Shared by App (strip filtering) and useTabs (close-time active rerouting).
export function isRunOwnedTab(tab: Tab): boolean {
  if (tab.kind === "terminal" && tab.scope?.kind === "workers") return true;
  if (tab.kind === "runs") return true;
  return false;
}

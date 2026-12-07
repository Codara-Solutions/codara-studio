import { ipcMain, dialog, BrowserWindow, app, shell, webContents, clipboard, nativeImage, type WebContents } from "electron";
import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { homedir, tmpdir } from "node:os";
import { kernelPath } from "./open-file";
import { listShells, defaultShell } from "./shells";
import { createFile, createFolder, deleteFile, deleteToStash, importEntries, listDir, listFiles, moveEntries, purgeDeleteStash, readFileBytes, readFileEx, readTextFile, readTextFileTail, renameFile, statFile, undoDeleteFromStash, writeTextFile } from "./fs-tree";
import {
  assertAllowedReadPathResolved,
  grantReadFile,
  grantResolvedFile,
  isInsideWorkspaceRoot,
  setAllowedRoots,
  showPaneFolder,
} from "./fs-sandbox";
import type { PaneFolderAnswer } from "@shared/explorer-follow";
import type { SshKeyImportResult, SshKeyInfo } from "@shared/ssh-keys";
import {
  answerAuthPrompt,
  answerHostKeyPrompt,
  disconnectHost,
  forgetChangedHostKey,
  getConnection,
  getConnectionStatus,
  onConnectionLifecycle,
  setAuthPromptSender,
  setHostKeyConfirmation,
  setHostKeyPromptClosedSender,
  setHostKeyPromptSender,
  setStatusSender,
  trustChangedHostKey,
} from "./remote/connections";
import type { MachinesSnapshot } from "@shared/machines";
import { isRemotePath } from "@shared/remote";
import { RUN_ID_SHAPE } from "@shared/run-delete-guard";
import type { LaneChanges } from "@shared/source-lanes";
import type { SourceRepoScan } from "@shared/source-repo";
import type { WorkerActivity, WorkerFeedSnapshot } from "@shared/worker-feed";
import { MUTE_KEY_PATTERN } from "@shared/notify-center";
import type { UsageSummaryInput } from "@shared/usage-analytics";
import type {
  CodaraBoxConnectInfoResult,
  CodaraBoxesListResult,
  HostKeyPromptAnswer,
  RemoteAuthPromptAnswer,
  RemoteBrowseResult,
  RemoteConnectionStatus,
  RemoteHostConfig,
} from "@shared/remote";

// Managed orchestration (Cora chat backend, automations, autopilot,
// checkpoints) is wired to local file side-channels — the CLI's on-disk
// transcript, the hook queue/turn files, the checkpoint temp index — all of
// which assume the agent runs on the same machine as the app. Those don't hold
// for a remote host yet, so we refuse cleanly instead of hanging. Running the
// agent CLI directly on the VPS works today via a "Worker — Claude/Codex"
// terminal on the remote workspace.
function assertLocalWorkspace(cwd: string, feature: string): void {
  if (isRemotePath(cwd)) {
    throw new Error(
      `${feature} isn't available for remote (SSH) workspaces yet. Open a terminal on the host and run the agent there instead.`,
    );
  }
}
import { loadSettings, loadState, saveSettings, saveState } from "./storage";
import { workspaceAllowedRoots } from "./workspace-state-edits";
import { codaraHome } from "./codara-home";
import type { MoneyRate } from "@shared/money";
import { logMain } from "./file-log";
import { isTrustedOnSender, requireTrustedSender } from "./main-window-trust";
import { detectAgentRuntimes } from "./agent-runtimes";
import { getPreferenceCached, loadPreferences, onPreferenceChange, setPreference } from "./preferences-store";
import { openInSystemBrowser, openLinkFromApp } from "./open-link";
import * as pty from "./pty-manager";
import type { PaneRoot } from "./system-metrics";
import { serversService } from "./servers/service";
import { registerKeepAwakeIpc } from "./keep-awake";
import { registerGpuDrawingIpc } from "./gpu-drawing";
import { isLoopbackPreviewServerUp } from "./preview-navigation";
import * as fsWatcher from "./fs-watcher";
import type { StreamGrepHandle } from "./search/grep";
import { listEvents, subscribeToEvents } from "./orchestration/event-log";
import type {
  SavedWorkflow,
  SavedWorkflowSummary,
  StartWorkflowRunInput,
  WorkflowCaps,
  WorkflowCheckResult,
  WorkflowRunStatus,
} from "@shared/workflow";
import {
  resolveFrozenNativeGrokProfile,
  resolveNewNativeGrokProfile,
} from "./orchestration/native-grok-profile-runtime";
import { latestSessionStart } from "./agent-session-registry";
import { findPiSessionFile } from "./pi-session-tracker";
import { parseManualAgentStartupCommand, startupCommandRunsUserAgent } from "./manual-agent-startup";
import { workspaceProjectPolicyModeForTerminalCwd } from "./orchestration/project-policy";
import {
  resolveFrozenNativeCodexProfile,
  resolveNewNativeCodexProfile,
} from "./orchestration/native-codex-profile-runtime";
import {
  resolveFrozenNativeClaudeProfile,
  resolveNewNativeClaudeProfile,
} from "./orchestration/native-claude-profile-runtime";
import {
  codexAccounts,
  grokAccounts,
  providerForRuntime,
  unifiedAccountsFor,
} from "./orchestration/unified-account-registry";
import { unifiedAccountsReady } from "./orchestration/unified-account-migration";
import {
  assertPiAccountProfileIsNotActive as assertPiAccountProfileIsNotActiveInRuns,
  PI_ACCOUNT_IN_USE_MESSAGE,
} from "./orchestration/pi-account-run-guard";
import { anthropicAccounts } from "./orchestration/unified-account-registry";
import { detectNativeCliShellProfileLeftover } from "./orchestration/native-cli-terminal-cleanup";
import type { NativeCliShellProfileLeftover } from "@shared/native-cli-shell-leftover";
import type { ClaudeFollowStatus } from "@shared/claude-follow";
import type {
  CoraMemoryItem,
  MemoryItemKind,
  MemoryItemPatch,
  MemoryItemScope,
  MemoryItemsView,
  MemoryLearningSettings,
} from "@shared/memory-items";
import {
  centerSummary,
  clearCenter,
  listCenterEntries,
  markCenterAllRead,
  markCenterRead,
  markCenterViewed,
  muteCenterSource,
  noteCenterWorkspaces,
  removeCenterEntries,
  removeCenterEntry,
  restoreCenterEntries,
  setAttention,
  setCenterRead,
  settleCenterEntries,
  unmuteCenterSource,
} from "./notify";
import {
  noteTerminalWillDispose,
  noteTerminalUserInput,
  paneWorkCwd,
  syncTerminalNotifyPanes,
  terminalAgentActivitySnapshot,
  terminalAgentStateSnapshot,
  terminalPanePlacement,
  type TerminalNotifyPaneEntry,
} from "./terminal-agent-notify";
import { registerAgentBoardIpc } from "./agent-board";
import { forgetCatchUpPane, registerCatchUpIpc } from "./catch-up-ipc";
import { registerSessionRelayIpc } from "./session-relay";
import type {
  InlineAiCompletionRequest,
  InlineAiCompletionResponse,
} from "./inline-ai";
import type {
  RemoteAccessStatus,
  RemotePairedDevice,
  RemotePairingSession,
} from "@shared/remote-access";
import type {
  GitHubMarkReadyInput,
  GitHubMarkReadyResult,
  GitHubMergeInput,
  GitHubMergeResult,
  GitHubPullRequestDetails,
  GitHubWorkspaceStatus,
  GitHubWorkQueueStatus,
  StartGitHubIssueInput,
  StartGitHubIssueResult,
  StartGitHubPullRequestInput,
  StartGitHubPullRequestResult,
} from "@shared/github";

// Heavy modules deferred via dynamic import to keep cold startup snappy. Each
// cache slot is populated on the first IPC call that needs the module and
// reused thereafter, so we pay the resolve+evaluate cost once per process.
let gitOpsMod: typeof import("./git-ops") | undefined;
async function getGitOps(): Promise<typeof import("./git-ops")> {
  gitOpsMod ??= await import("./git-ops");
  return gitOpsMod;
}

let gitCommitMessageMod: typeof import("./git-commit-message") | undefined;
async function getGitCommitMessage(): Promise<typeof import("./git-commit-message")> {
  gitCommitMessageMod ??= await import("./git-commit-message");
  return gitCommitMessageMod;
}

let gitBranchesMod: typeof import("./git-branches") | undefined;
async function getGitBranches(): Promise<typeof import("./git-branches")> {
  gitBranchesMod ??= await import("./git-branches");
  return gitBranchesMod;
}

let gitStashMod: typeof import("./git-stash") | undefined;
async function getGitStash(): Promise<typeof import("./git-stash")> {
  gitStashMod ??= await import("./git-stash");
  return gitStashMod;
}

let gitInspectMod: typeof import("./git-inspect") | undefined;
async function getGitInspect(): Promise<typeof import("./git-inspect")> {
  gitInspectMod ??= await import("./git-inspect");
  return gitInspectMod;
}

let gitApplyMod: typeof import("./git-apply") | undefined;
async function getGitApply(): Promise<typeof import("./git-apply")> {
  gitApplyMod ??= await import("./git-apply");
  return gitApplyMod;
}

let githubCliMod: typeof import("./github-cli") | undefined;
async function getGitHubCli(): Promise<typeof import("./github-cli")> {
  githubCliMod ??= await import("./github-cli");
  return githubCliMod;
}

let githubShareMod: typeof import("./github-share") | undefined;
async function getGitHubShare(): Promise<typeof import("./github-share")> {
  githubShareMod ??= await import("./github-share");
  return githubShareMod;
}

let gitSplitMod: typeof import("./git-split-commits") | undefined;
async function getGitSplit(): Promise<typeof import("./git-split-commits")> {
  gitSplitMod ??= await import("./git-split-commits");
  return gitSplitMod;
}

let githubMergeMod: typeof import("./github-merge") | undefined;
async function getGitHubMerge(): Promise<typeof import("./github-merge")> {
  githubMergeMod ??= await import("./github-merge");
  return githubMergeMod;
}

let githubReadyMod: typeof import("./github-ready") | undefined;
async function getGitHubReady(): Promise<typeof import("./github-ready")> {
  githubReadyMod ??= await import("./github-ready");
  return githubReadyMod;
}

async function getGitWorktrees(): Promise<typeof import("./git-worktrees")> {
  return import("./git-worktrees");
}

let agentSyncMod: typeof import("./agent-sync") | undefined;
async function getAgentSync(): Promise<typeof import("./agent-sync")> {
  if (!agentSyncMod) {
    const mod = await import("./agent-sync");
    mod.configureAgentSync({
      trashItem: (path) => shell.trashItem(path),
      piAgentDir: join(codaraHome(), "pi-agent"),
    });
    agentSyncMod = mod;
  }
  return agentSyncMod;
}

let inlineAiMod: typeof import("./inline-ai") | undefined;
async function getInlineAi(): Promise<typeof import("./inline-ai")> {
  inlineAiMod ??= await import("./inline-ai");
  return inlineAiMod;
}

let piSubscriptionAuthMod: typeof import("./orchestration/pi-subscription-auth") | undefined;
async function getPiSubscriptionAuth(): Promise<typeof import("./orchestration/pi-subscription-auth")> {
  piSubscriptionAuthMod ??= await import("./orchestration/pi-subscription-auth");
  return piSubscriptionAuthMod;
}

let runStoreMod: typeof import("./orchestration/run-store") | undefined;
async function getRunStore(): Promise<typeof import("./orchestration/run-store")> {
  runStoreMod ??= await import("./orchestration/run-store");
  return runStoreMod;
}

let schedulerMod: typeof import("./orchestration/scheduler") | undefined;
async function getScheduler(): Promise<typeof import("./orchestration/scheduler")> {
  schedulerMod ??= await import("./orchestration/scheduler");
  return schedulerMod;
}

export function getLoadedScheduler(): typeof import("./orchestration/scheduler") | undefined {
  return schedulerMod;
}

let secretFileCheckMod: Promise<typeof import("./secret-file-check")> | null = null;
const getSecretFileCheck = () => (secretFileCheckMod ??= import("./secret-file-check"));

let shellInitMod: Promise<typeof import("./shell-init")> | null = null;
const getShellInit = () => (shellInitMod ??= import("./shell-init"));

let clipboardFilesMod: Promise<typeof import("./clipboard-files")> | null = null;
const getClipboardFiles = () => (clipboardFilesMod ??= import("./clipboard-files"));

let sshHostsMod: Promise<typeof import("./remote/ssh-hosts")> | null = null;
const getSshHosts = () => (sshHostsMod ??= import("./remote/ssh-hosts"));

let systemMetricsMod: Promise<typeof import("./system-metrics")> | null = null;
const getSystemMetrics = () => (systemMetricsMod ??= import("./system-metrics"));

let openRouterMod: Promise<typeof import("./openrouter-config")> | null = null;
const getOpenRouter = () => (openRouterMod ??= import("./openrouter-config"));

let grepMod: Promise<typeof import("./search/grep")> | null = null;
const getGrep = () => (grepMod ??= import("./search/grep"));

let claudePathsMod: Promise<typeof import("./orchestration/claude-paths")> | null = null;
const getClaudePaths = () => (claudePathsMod ??= import("./orchestration/claude-paths"));

let codexSessionsMod: Promise<typeof import("./orchestration/codex-sessions")> | null = null;
const getCodexSessions = () => (codexSessionsMod ??= import("./orchestration/codex-sessions"));

let grokSessionsMod: Promise<typeof import("./orchestration/grok-sessions")> | null = null;
const getGrokSessions = () => (grokSessionsMod ??= import("./orchestration/grok-sessions"));

let nativeCliAccountsMod: Promise<typeof import("./orchestration/native-cli-accounts")> | null = null;
const getNativeCliAccounts = () => (nativeCliAccountsMod ??= import("./orchestration/native-cli-accounts"));

let mcpInstallerMod: Promise<typeof import("./mcp-installer")> | null = null;
const getMcpInstaller = () => (mcpInstallerMod ??= import("./mcp-installer"));

let builtinMcpActionsMod: Promise<typeof import("./builtin-mcp-actions")> | null = null;
const getBuiltinMcpActions = () => (builtinMcpActionsMod ??= import("./builtin-mcp-actions"));

let coraMemoryMod: Promise<typeof import("./orchestration/cora-memory")> | null = null;
const getCoraMemory = () => (coraMemoryMod ??= import("./orchestration/cora-memory"));

let memoryItemsMod: typeof import("./orchestration/memory-items") | undefined;
let memoryItemsModPromise: Promise<typeof import("./orchestration/memory-items")> | null = null;
let memoryItemsBroadcastWired = false;
export function isMemoryItemsLoaded(): boolean {
  return memoryItemsMod !== undefined;
}
export async function getMemoryItems(): Promise<typeof import("./orchestration/memory-items")> {
  memoryItemsModPromise ??= import("./orchestration/memory-items").then((mod) => {
    memoryItemsMod = mod;
    return mod;
  });
  const mod = await memoryItemsModPromise;
  if (!memoryItemsBroadcastWired) {
    memoryItemsBroadcastWired = true;
    mod.onMemoryItemsChanged((profileId) => {
      for (const window of BrowserWindow.getAllWindows()) {
        const contents = window.webContents;
        if (contents.isDestroyed()) continue;
        try {
          contents.send("memory:items-changed", { profileId });
        } catch {
          // A closing window must not fail the write that already landed.
        }
      }
    });
  }
  return mod;
}

let sessionSearchMod: typeof import("./session-search/service") | undefined;
let sessionSearchModPromise: Promise<typeof import("./session-search/service")> | null = null;
export function getLoadedSessionSearch(): typeof import("./session-search/service") | undefined {
  return sessionSearchMod;
}
function getSessionSearch(): Promise<typeof import("./session-search/service")> {
  sessionSearchModPromise ??= import("./session-search/service").then((mod) => {
    sessionSearchMod = mod;
    return mod;
  });
  return sessionSearchModPromise;
}

let agentDeliveryMod: Promise<typeof import("./agent-delivery")> | null = null;
const getAgentDelivery = () => (agentDeliveryMod ??= import("./agent-delivery"));


// Remote Access (phone pairing + listener). Deferred like the git modules:
// the hyperswarm stack only loads when the user first touches the feature.
// Status and pairing pushes are wired to every webContents on first access
// so the Settings panel updates live wherever it is open.
let remoteAccessMod: typeof import("./remote-access/production") | undefined;
let remoteAccessPushesWired = false;
async function getRemoteAccess(): Promise<
  import("./remote-access/index").RemoteAccessService
> {
  remoteAccessMod ??= await import("./remote-access/production");
  const service = remoteAccessMod.getRemoteAccessService();
  if (!remoteAccessPushesWired) {
    remoteAccessPushesWired = true;
    const push = (channel: string, payload: unknown) => {
      for (const wc of webContents.getAllWebContents()) {
        if (!wc.isDestroyed()) {
          try {
            wc.send(channel, payload);
          } catch {
            /* window mid-teardown */
          }
        }
      }
    };
    service.onStatusChanged((status) => push("remoteAccess:statusChanged", status));
    service.onPairingChanged((state) => push("remoteAccess:pairingChanged", state));
  }
  return service;
}

// ── Cora-only kill authority for worker ptys ────────────────────────────────
// Worker panes use their attemptId as the pty session id, and every renderer
// pane-close path funnels into "pty:dispose". Killing a live worker is the
// orchestrator's decision alone (run-store's activeWorkerProcesses and its
// cancel/fail paths call pty-manager directly and never cross this IPC
// boundary), so the handler downgrades a renderer dispose of a still-live
// attempt to a detach: the view lets go, the session survives for follow-ups.
// The attempt→run map is fed from the durable event journal; attempts that
// never launched (preparing/prompt_ready) are deliberately not protected —
// their pty is an idle shell no worker owns yet.
const workerAttemptRunIds = new Map<string, string>();
subscribeToEvents((event) => {
  if (!event.attemptId) return;
  if (event.type === "worker_task.envelope_prepared" && event.runId) {
    workerAttemptRunIds.set(event.attemptId, event.runId);
  } else if (event.type === "worker_attempt.finished") {
    workerAttemptRunIds.delete(event.attemptId);
  }
});

const KILL_PROTECTED_ATTEMPT_STATUSES = new Set(["launching", "running", "finishing"]);

async function isLiveWorkerAttemptPty(id: string): Promise<boolean> {
  const runId = workerAttemptRunIds.get(id);
  if (!runId) return false;
  try {
    const { getRun } = await getRunStore();
    const run = await getRun(runId);
    const attempt = run?.workerAttempts.find((item) => item.id === id);
    if (attempt && KILL_PROTECTED_ATTEMPT_STATUSES.has(attempt.status)) return true;
    // Terminal (or unknown) attempt: forget it so the map stays bounded and
    // later disposes take the fast path.
    workerAttemptRunIds.delete(id);
    return false;
  } catch {
    // Fail closed: an unreadable run must not let the UI kill a worker.
    return true;
  }
}
import type {
  AddRunMessageInput,
  CancelQueuedMessageInput,
  CancelQueuedMessageResult,
  AnswerRunQuestionInput,
  AppPreferences,
  AppSettings,
  AgentMcpProbeRequest,
  AgentMcpServerDraft,
  AppState,
  CreateEntryInput,
  AutomationDetail,
  AutomationWorkerInfo,
  LoomStepResult,
  TestStepInput,
  AutomationPrecheckResult,
  TestPrecheckInput,
  CreateScheduledJobInput,
  CreateStepInput,
  CreateRunInput,
  CreateWorkerTaskInput,
  FileListResult,
  HomeFileSearchResult,
  PathPickResult,
  PathQueryResult,
  HomePickResult,
  FsEntry,
  FsFileContent,
  FsReadResult,
  FsWriteResult,
  GitBranchList,
  GitCommitDetailResult,
  GitCommitMessageResult,
  GitConflictSide,
  GitCopyWorktreeResult,
  GitDiff,
  GitDiffStats,
  GitFileChange,
  GitLog,
  GitOpResult,
  GitRemoveWorktreeResult,
  GitStashList,
  GitStatus,
  LaunchWorkerAttemptInput,
  MarkRunSeenInput,
  RunBoard,
  RunBoardUpdateInput,
  RunBoardUpdateResult,
  CoraMemoryScope,
  CoraMemoryStatus,
  CoraProfile,
  CoraProfileCreateInput,
  CoraProfileDeleteResult,
  CoraProfileDocumentView,
  MemoryClearInput,
  MemoryEnsureFileInput,
  MemorySetEnabledInput,
  MemoryStatusInput,
  AgentMcpSnippetParseResult,
  AgentSkillCreateInput,
  AgentSkillImportSource,
  UpdateChatBackendInput,
  UpdateCoraWhiteboardInput,
  ExportCoraWhiteboardFileInput,
  ExportFileDialogInput,
  ImportedCoraWhiteboardFile,
  NativeCliAccountDeleteResult,
  NativeCliAccountMutationResult,
  NativeCliAccountProfileInput,
  NativeCliAccountRenameInput,
  NativeCliAccountsInspection,
  OpenRouterValidationInput,
  OpenRouterValidationResult,
  NativeCliAccountRuntime,
  PiCodexResetResult,
  PiSubscriptionAddAccountInput,
  PiSubscriptionDeleteAccountInput,
  PiSubscriptionMakeDefaultInput,
  PiSubscriptionOverview,
  PiSubscriptionProvider,
  PiSubscriptionReconnectAccountInput,
  PiSubscriptionRenameAccountInput,
  ProjectPolicyMode,
  PrefKey,
  PreferencesChange,
  GitRemoteUpdatedPayload,
  PrepareWorkerTaskInput,
  NotificationCenterEntry,
  NotificationCenterSummary,
  NotificationViewSnapshot,
  LiveWorkerActivity,
  RenameRunInput,
  ResumeRunInput,
  RenameFileInput,
  RunState,
  RuntimeState,
  ScheduledJob,
  SearchHit,
  SearchOptions,
  SearchSummary,
  ShellInfo,
  SparkBuiltinMcpId,
  SparkBuiltinRuntime,
  SparkEvent,
  StartAutopilotInput,
  StartSearchResponse,
  SystemResource,
  UiAttentionSnapshot,
  UndoToCheckpointInput,
  UndoToCheckpointResult,
  UpdateScheduledJobInput,
  DeleteWorkerSessionInput,
  DeleteWorkerSessionResult,
  WorkerSessionSummary,
} from "@shared/types";
import { isPiSubscriptionProvider } from "../shared/agent-families";
import { isPiResetCreditId } from "@shared/types";
import type { AgentDeliveryRequest, AgentDeliveryResult } from "../shared/agent-delivery";
import { registerCaptureIpc } from "./browser/capture/ipc";
import { registerPreviewTabsIpc } from "./browser/preview-tabs";
import { registerPointIpc } from "./browser/point";
import { registerReviewIpc, reviewBaseDeps } from "./review";
import { registerGitFixIpc } from "./git-fix-ipc";
import { registerDiagnosticsIpc } from "./diagnostics";
import { registerFeatureTipsIpc } from "./feature-tips";
import { registerServersIpc } from "./servers";
import { registerWorkspaceStatusIpc } from "./workspace-status";
import { registerPullRequestWatchIpc } from "./pull-request-watch-ipc";
import { registerCosTasksIpc } from "./cos";
import { afterSkillAssetDeleted, afterSkillAssetInstalled, registerSkillUpdatesIpc, skillOriginsDir } from "./skill-updates-ipc";
import {
  forgetTerminalScrollback,
  registerTerminalScrollbackIpc,
  setTerminalScrollbackEnabled,
  trackTerminalScrollbackPanes,
} from "./terminal-scrollback";
import { agentPaneAsleep, onAgentHibernationMessage, registerAgentHibernationIpc } from "./agent-hibernation";
import { registerWorktreeCleanupIpc } from "./worktree-cleanup";
import { registerCrossWorkspaceIpc } from "./cross-workspace-ipc";
import { registerTabActionIpc } from "./tab-action-ipc";
import { registerShareIpc } from "./share/ipc";
import { registerFeedbackIpc } from "./feedback/ipc";

function nativeCliAccountRuntimeFromIpc(value: unknown): NativeCliAccountRuntime {
  if (value === "claude" || value === "codex" || value === "grok") return value;
  throw new TypeError("Native CLI account runtime must be Claude, Codex, or Grok.");
}

function nativeCliAccountProfileIdFromIpc(value: unknown): string {
  if (
    typeof value !== "string" ||
    value.length < 1 ||
    value.length > 64 ||
    /[\u0000-\u0020\u007f]/.test(value)
  ) {
    throw new TypeError("Native CLI account profile id is invalid.");
  }
  return value;
}

function nativeCliAccountLabelFromIpc(value: unknown): string {
  if (typeof value !== "string") {
    throw new TypeError("Native CLI account name is required.");
  }
  const label = value.trim();
  if (!label || label.length > 80 || /[\u0000-\u001f\u007f]/.test(label)) {
    throw new TypeError("Native CLI account name must be 1 to 80 characters.");
  }
  return label;
}

function nativeCliAccountProfileInputFromIpc(
  value: unknown,
): NativeCliAccountProfileInput {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError("Native CLI account input is required.");
  }
  const input = value as Partial<NativeCliAccountProfileInput>;
  return {
    runtime: nativeCliAccountRuntimeFromIpc(input.runtime),
    profileId: nativeCliAccountProfileIdFromIpc(input.profileId),
  };
}

function broadcastNativeCliAccountsChanged(): void {
  for (const contents of webContents.getAllWebContents()) {
    if (!contents.isDestroyed()) {
      contents.send("native-cli-accounts:changed");
    }
  }
}

const PI_ACCOUNT_PROFILE_ID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
function piSubscriptionProviderFromIpc(value: unknown): PiSubscriptionProvider {
  if (isPiSubscriptionProvider(value)) return value;
  throw new TypeError("Unsupported Pi subscription provider");
}

function piAccountProfileIdFromIpc(value: unknown): string {
  if (typeof value !== "string" || !PI_ACCOUNT_PROFILE_ID_PATTERN.test(value)) {
    throw new TypeError("Pi account profile id must be a lowercase UUIDv4");
  }
  return value;
}

/** ChatGPT's id of one banked reset, as the usage read reported it. Absent
 * lets ChatGPT pick, as before credit ids were read. */
/** A reset is only spent by naming it: no id, no spend. */
function codexResetCreditIdFromIpc(value: unknown): string {
  if (!isPiResetCreditId(value)) throw new TypeError("Reset credit id must be a short id string");
  return value;
}

function piAccountLabelFromIpc(value: unknown, required: boolean): string | undefined {
  if (value === undefined && !required) return undefined;
  if (typeof value !== "string") throw new TypeError("Account label must be a string");
  const label = value.trim();
  if (!label) {
    if (!required) return undefined;
    throw new TypeError("Account label cannot be empty");
  }
  return label;
}

async function assertPiAccountProfileIsNotActive(profileId: string): Promise<void> {
  try {
    const { listRuns } = await getRunStore();
    const runs = await listRuns();
    assertPiAccountProfileIsNotActiveInRuns(runs, profileId);
  } catch (error) {
    if (error instanceof Error && error.message === PI_ACCOUNT_IN_USE_MESSAGE) throw error;
    // Deletion is the unsafe branch when durable ownership cannot be read.
    throw new Error(
      "Codara could not verify whether this account is used by an active run. The account was not deleted.",
    );
  }
}

function broadcastPiSubscriptionChanged(provider: PiSubscriptionProvider): void {
  for (const contents of webContents.getAllWebContents()) {
    if (!contents.isDestroyed()) {
      contents.send("pi-subscriptions:event", { type: "changed", provider });
    }
  }
}

async function inspectAfterPiAccountMetadataChange(
  provider: PiSubscriptionProvider,
): Promise<PiSubscriptionOverview> {
  const [{ invalidatePiSubscriptionUsageCache }, { invalidatePiModelCatalogCache }] =
    await Promise.all([
      import("./orchestration/pi-subscription-usage"),
      import("./orchestration/pi-model-catalog"),
    ]);
  invalidatePiSubscriptionUsageCache();
  invalidatePiModelCatalogCache();
  broadcastPiSubscriptionChanged(provider);
  const { inspectPiSubscriptions } = await getPiSubscriptionAuth();
  return inspectPiSubscriptions();
}

import {
  parseCoraWhiteboard,
  parseCoraWhiteboardFile,
  serializeCoraWhiteboardFile,
  whiteboardFileName,
} from "@shared/cora-whiteboard-file";

// A small document glyph used as the drag image for `webContents.startDrag`.
// Windows rejects an empty icon ("Must specify non-empty 'icon' option"), so
// we ship a tiny generated PNG and build the NativeImage once, lazily.
const DRAG_ICON_DATA_URL =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAYAAABzenr0AAAAcUlEQVR4nO3RMQrAIAyFYc/p1FM59ZjStU4BESpRiz/EPHiLqHwkIXg8ncR4vdr27i8Bcn5UlTft+XZAi0AANQIDCAIFyB8oYCkjgK9um4B9QEr3UO0B8BXgAHwFOABfAQ7QjtwuAF/BuYA/Og3wHJECBKtIBObIWvMAAAAASUVORK5CYII=";
let dragIcon: Electron.NativeImage | null = null;
function getDragIcon(): Electron.NativeImage {
  dragIcon ??= nativeImage.createFromDataURL(DRAG_ICON_DATA_URL);
  return dragIcon;
}

const MAX_PASTED_IMAGE_BYTES = 12 * 1024 * 1024;
const PASTED_IMAGE_EXTENSIONS = new Map([
  ["image/png", ".png"],
  ["image/jpeg", ".jpg"],
  ["image/webp", ".webp"],
  ["image/gif", ".gif"],
  ["image/bmp", ".bmp"],
]);

// Callback registered by index.ts so the IPC handler can manipulate the tray
// without creating a circular import (index → ipc is fine; ipc → index would
// cycle). index.ts calls setTrayHook() once after defining ensureTray /
// destroyTray; the handler calls them on keepRunningInBackground changes.
type TrayHook = { ensure: () => void; destroy: () => void };
let _trayHook: TrayHook | null = null;

export function setTrayHook(hook: TrayHook): void {
  _trayHook = hook;
}

// Fan a preferences change out to every live webContents so the main window
// and the settings window stay in sync regardless of which one wrote.
// Exported for the agent-socket's app.prefs.set RPC, which writes through the
// same store and must trigger the same fanout.
export function broadcastPreferencesChanged<K extends PrefKey>(
  change: PreferencesChange<K>,
): void {
  const payload: PreferencesChange = change;
  for (const wc of webContents.getAllWebContents()) {
    if (wc.isDestroyed()) continue;
    wc.send("preferences:changed", payload);
  }
}

// Background auto-fetch moved remote refs for these workspace roots. The
// renderer's shared git poll refreshes the active workspace at once instead
// of waiting for its next 10s tick; other roots are picked up when activated.
export function broadcastGitRemoteUpdated(cwds: string[]): void {
  const payload: GitRemoteUpdatedPayload = { cwds };
  for (const wc of webContents.getAllWebContents()) {
    if (wc.isDestroyed()) continue;
    wc.send("git:remote-updated", payload);
  }
  // Same pass also feeds the automation scheduler's `git` triggers.
  void import("./git-events").then((m) => m.emitGitRemoteUpdated(cwds));
}

// ── Privileged-channel sender gating ────────────────────────────────────────
// Almost every IPC channel here can spawn processes, run arbitrary shell
// commands (pty:write / pty:inject), enable remote access, widen the filesystem
// sandbox, write arbitrary paths, drive git in an arbitrary cwd, or mutate
// preferences. Those must only ever be driven by the app's own trusted
// renderer, never by attacker-controlled content that somehow became a frame of
// a window (or by a preview <webview> guest).
//
// The trust decision (which sender is the main window's current, allowlisted
// main frame) lives in ./main-window-trust so ipc.ts, index.ts, and the
// preview/terminal bridges all key their sender checks off one implementation.
// requireTrustedSender throws for the invoke gate below; isTrustedOnSender
// returns false for the ipcMain.on gates. registerTrustedMainWindow (called by
// index.ts) maintains the "current allowlisted main frame" state that both read.
//
// The gate here is DEFAULT-ON: registrations go through `handle()` below, which
// runs requireTrustedSender before the listener. The rare channel that must
// accept any sender uses `handleOpen()` with a comment justifying it (there are
// none today: only one BrowserWindow exists and the webview inspector preload
// exposes no ipcRenderer.invoke, so no non-main-window sender can reach these
// channels at all).

const SYSTEM_RESOURCES: readonly SystemResource[] = ["cpu", "memory", "gpu", "swap"];

// The local panes the System activity popover groups processes under, with
// main's own placement for panes the window has not loaded since a reload,
// and the agent main sees in each (its runtime and latest prompt name the row).
function systemPaneRoots(): PaneRoot[] {
  let keeper: ReturnType<ReturnType<typeof serversService>["keeper"]> | null = null;
  try {
    keeper = serversService().keeper();
  } catch {
    keeper = null;
  }
  const agents = new Map(terminalAgentActivitySnapshot().map((entry) => [entry.paneId, entry]));
  return pty
    .resourceSnapshot()
    .sessions.filter((session) => !session.remote && session.pid > 0)
    .map((session) => {
      const placement = terminalPanePlacement(session.id);
      const server = keeper?.serverOfPane(session.id) ?? null;
      const agent = agents.get(session.id);
      return {
        paneId: session.id,
        pid: session.pid,
        workspaceId: placement?.workspaceId ?? server?.workspaceId ?? null,
        tabId: placement?.tabId ?? null,
        serverId: server?.id ?? null,
        runtime: agent?.runtime ?? null,
        task: agent?.prompt ?? null,
      };
    });
}

// Mirror Electron's own ipcMain.handle listener signature exactly (its args are
// `...args: any[]`), so every existing typed listener stays assignable through
// the wrapper without widening or casting at 200 call sites.
type InvokeListener = Parameters<typeof ipcMain.handle>[1];
/** The gated registration, handed to the areas that keep their channels in their own module. */
export type IpcHandle = (channel: string, listener: InvokeListener) => void;

// Gate-by-default registration. Every channel registered through `handle`
// requires the trusted main-window sender BEFORE its listener runs. This is the
// only registration path used in registerIpc, so a newly-added channel cannot
// silently land ungated (see scripts/test-ipc-gate-default.cjs, which fails the
// build if a raw ipcMain.handle appears in any main-process file, or an
// ipcMain.on registration whose body does not consult the sender gate).
function handle(channel: string, listener: InvokeListener): void {
  ipcMain.handle(channel, (event, ...args) => {
    requireTrustedSender(event, channel);
    return listener(event, ...args);
  });
}

// Register an area's channels synchronously through `handle()` while deferring
// the heavy module import until the first call on any of its channels.
function registerLazyArea(
  channels: readonly string[],
  load: () => Promise<(register: IpcHandle) => void>,
): void {
  let handlersPromise: Promise<Map<string, InvokeListener>> | null = null;
  const resolveHandlers = (): Promise<Map<string, InvokeListener>> => {
    if (!handlersPromise) {
      handlersPromise = load().then((register) => {
        const map = new Map<string, InvokeListener>();
        register((ch, listener) => {
          map.set(ch, listener);
        });
        return map;
      });
    }
    return handlersPromise;
  };
  for (const channel of channels) {
    handle(channel, async (event, ...args) => {
      const map = await resolveHandlers();
      const listener = map.get(channel);
      if (!listener) throw new Error(`IPC channel not registered: ${channel}`);
      return listener(event, ...args);
    });
  }
}

// Explicit, commented opt-out: NOT gated, for the (currently empty) set of
// channels that must accept a non-main-window sender. Kept as a distinct,
// greppable entry point so every ungated channel is auditable at a glance and
// the gate-by-default test can enumerate the opt-outs. If you reach for this,
// justify it in a comment at the call site. `void handleOpen` below marks it
// used while the opt-out set is empty, so it stays available without a lint
// error.
function handleOpen(channel: string, listener: InvokeListener): void {
  ipcMain.handle(channel, listener);
}
void handleOpen;

function notifyIdsFromIpc(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter((id): id is string => typeof id === "string" && id.length > 0).slice(0, 500);
}

function notifyViewFromIpc(
  raw: Partial<NotificationViewSnapshot> | null | undefined,
): NotificationViewSnapshot | null {
  if (!raw || typeof raw !== "object") return null;
  const str = (value: unknown): string | null =>
    typeof value === "string" && value.length > 0 ? value : null;
  const terminal = raw.terminal;
  const workspaceId = str(terminal?.workspaceId);
  const tabId = str(terminal?.tabId);
  const paneId = str(terminal?.paneId);
  const automationWorkspaceId = str(raw.automation?.workspaceId);
  const jobId = str(raw.automation?.jobId);
  return {
    workspaceId: str(raw.workspaceId),
    visibleRunId: str(raw.visibleRunId),
    terminal: workspaceId && tabId && paneId ? { workspaceId, tabId, paneId } : null,
    automation: automationWorkspaceId && jobId ? { workspaceId: automationWorkspaceId, jobId } : null,
  };
}

export function registerIpc(): void {
  handle("onboarding:load", async () => (await import("./onboarding")).loadOnboardingProgress());
  handle("onboarding:save", async (_event, value: unknown) => (await import("./onboarding")).saveOnboardingProgress(value));
  handle("onboarding:check", async () => (await import("./onboarding")).setupService.check());
  handle("onboarding:install", async (_event, tool: unknown) => (await import("./onboarding")).setupService.installTool(tool));
  handle("onboarding:install-status", async () => (await import("./onboarding")).setupService.installStatus());
  // Account changes never close a terminal: a deleted account's home waits
  // for its terminals to exit. The pty layer owns the session table, so the
  // services learn which lease owners are still alive from it.
  for (const accounts of [anthropicAccounts, codexAccounts, grokAccounts]) {
    accounts.setTerminalSessions({ liveOwnerIds: () => pty.liveSessionOwnerIds() });
  }
  for (const provider of ["anthropic", "openai-codex", "xai"] as const) {
    unifiedAccountsFor(provider).setBroadcast(() => {
      broadcastPiSubscriptionChanged(provider);
      broadcastNativeCliAccountsChanged();
    });
  }

  handle("state:load", async (): Promise<AppState> => {
    return loadState();
  });

  handle("state:save", async (_event, state: AppState): Promise<void> => {
    // Persisting workspaces re-seeds the fs sandbox allowlist (below), so this
    // channel can widen readable roots. It is gated to the trusted renderer by
    // default via handle() (see the sender-gating section above).
    // A save that crossed a main-process workspace edit in flight is
    // reconciled with it, so roots come from what was stored.
    const saved = await saveState(state, { fromRenderer: true });
    // Refresh the fs sandbox allowlist whenever workspaces change. The
    // renderer also pushes via ui:setAllowedRoots, but updating here means a
    // newly-added workspace is reachable the instant it's persisted, even
    // before the renderer effect that calls setAllowedRoots fires.
    setAllowedRoots(workspaceAllowedRoots(saved));
    void noteCenterWorkspaces(saved.workspaces.map((w) => w.id)).catch(() => undefined);
  });

  handle("settings:load", async (): Promise<AppSettings> => {
    return loadSettings();
  });

  handle("settings:save", async (_e, settings: AppSettings): Promise<AppSettings> => {
    return saveSettings(settings);
  });

  handle(
    "openrouter:validate",
    async (
      _event,
      input: OpenRouterValidationInput,
    ): Promise<OpenRouterValidationResult> => {
      const apiKey = typeof input?.apiKey === "string" ? input.apiKey.slice(0, 512) : "";
      const coraModelIds = Array.isArray(input?.coraModelIds)
        ? input.coraModelIds
            .filter((id): id is string => typeof id === "string")
            .map((id) => id.slice(0, 240))
            .slice(0, 12)
        : [];
      return (await getOpenRouter()).validateOpenRouterConfiguration({ apiKey, coraModelIds });
    },
  );

  handle("openrouter:cora-models", async (): Promise<string[]> => {
    return (await getOpenRouter()).configuredOpenRouterCoraModels(await loadSettings());
  });

  // Every account handler waits for the unified-account startup pass so no
  // window observes a half-migrated store and no card pops in later.
  handle(
    "native-cli-accounts:inspect",
    async (): Promise<NativeCliAccountsInspection> => {
      await unifiedAccountsReady();
      return (await getNativeCliAccounts()).nativeCliAccounts.inspect();
    },
  );
  handle(
    "native-cli-accounts:rename",
    async (
      _event,
      rawInput: Partial<NativeCliAccountRenameInput> | null,
    ): Promise<NativeCliAccountMutationResult> => {
      await unifiedAccountsReady();
      const profile = nativeCliAccountProfileInputFromIpc(rawInput);
      const input: NativeCliAccountRenameInput = {
        ...profile,
        label: nativeCliAccountLabelFromIpc(rawInput?.label),
      };
      const result = await (await getNativeCliAccounts()).nativeCliAccounts.rename(input);
      broadcastNativeCliAccountsChanged();
      return result;
    },
  );
  handle(
    "native-cli-accounts:delete",
    async (
      _event,
      rawInput: Partial<NativeCliAccountProfileInput> | null,
    ): Promise<NativeCliAccountDeleteResult> => {
      await unifiedAccountsReady();
      const input = nativeCliAccountProfileInputFromIpc(rawInput);
      // Only a terminal-only half (a managed profile no account links) can
      // be deleted here; a paired one is deleted with its account.
      const provider = providerForRuntime(input.runtime);
      const { deleted } = await unifiedAccountsFor(provider).deleteTerminalOnlyProfile(
        input.profileId,
      );
      broadcastPiSubscriptionChanged(provider);
      broadcastNativeCliAccountsChanged();
      return { runtime: input.runtime, profileId: input.profileId, deleted };
    },
  );

  // READ-ONLY: reports whether a shell startup file still carries the block
  // the retired "Active account in your terminal" feature appended, so the
  // Accounts panel can tell the user how to delete it themselves. That
  // feature's block is never edited; the one line Codara does keep in
  // startup files now is claude-follow's, handled below.
  handle(
    "claude-follow:status",
    async (): Promise<ClaudeFollowStatus> => {
      const { claudeFollowStatus } = await import("./claude-follow/claude-follow-service");
      return claudeFollowStatus();
    },
  );
  handle(
    "claude-follow:set",
    async (_event, input?: { enabled?: unknown }): Promise<ClaudeFollowStatus> => {
      if (typeof input?.enabled !== "boolean") throw new TypeError("enabled must be true or false");
      const { setClaudeFollowEnabled } = await import("./claude-follow/claude-follow-service");
      const status = await setClaudeFollowEnabled(input.enabled);
      broadcastPreferencesChanged({ key: "claudeFollowsActiveAccount", value: status.enabled });
      return status;
    },
  );
  handle(
    "native-cli-shell-leftover:status",
    async (): Promise<NativeCliShellProfileLeftover | null> => {
      return detectNativeCliShellProfileLeftover();
    },
  );

  handle("pi-subscriptions:status", async () => {
    await unifiedAccountsReady();
    const { inspectPiSubscriptions } = await getPiSubscriptionAuth();
    return inspectPiSubscriptions();
  });
  handle(
    "pi-subscriptions:add-account",
    async (event, input?: Partial<PiSubscriptionAddAccountInput>) => {
      await unifiedAccountsReady();
      const provider = piSubscriptionProviderFromIpc(input?.provider);
      const label = piAccountLabelFromIpc(input?.label, false);
      const { startPiSubscriptionProfileLogin } = await getPiSubscriptionAuth();
      return startPiSubscriptionProfileLogin(
        {
          provider,
          ...(label ? { label } : {}),
        },
        event.sender,
      );
    },
  );
  handle(
    "pi-subscriptions:reconnect-account",
    async (event, input?: Partial<PiSubscriptionReconnectAccountInput>) => {
      await unifiedAccountsReady();
      const provider = piSubscriptionProviderFromIpc(input?.provider);
      const profileId = piAccountProfileIdFromIpc(input?.profileId);
      const { startPiSubscriptionProfileLogin } = await getPiSubscriptionAuth();
      return startPiSubscriptionProfileLogin(
        { provider, profileId },
        event.sender,
      );
    },
  );
  handle(
    "pi-subscriptions:rename-account",
    async (_event, input?: Partial<PiSubscriptionRenameAccountInput>) => {
      await unifiedAccountsReady();
      const profileId = piAccountProfileIdFromIpc(input?.profileId);
      const label = piAccountLabelFromIpc(input?.label, true)!;
      const { renamePiAccountProfile } = await getPiSubscriptionAuth();
      const profile = await renamePiAccountProfile(profileId, label);
      return inspectAfterPiAccountMetadataChange(profile.provider);
    },
  );
  handle(
    "pi-subscriptions:make-default",
    async (_event, input?: Partial<PiSubscriptionMakeDefaultInput>) => {
      await unifiedAccountsReady();
      const provider = piSubscriptionProviderFromIpc(input?.provider);
      const profileId = piAccountProfileIdFromIpc(input?.profileId);
      // One switch for both halves: Cora and the CLI move together.
      await unifiedAccountsFor(provider).useAccount(profileId);
      broadcastNativeCliAccountsChanged();
      return inspectAfterPiAccountMetadataChange(provider);
    },
  );
  // The System login: new sessions use the CLI's own login, the offer line
  // adds it as an account, or hides it. None of them touches that login.
  handle(
    "pi-subscriptions:use-system-login",
    async (_event, input?: Partial<Record<"provider", unknown>>) => {
      await unifiedAccountsReady();
      const provider = piSubscriptionProviderFromIpc(input?.provider);
      await unifiedAccountsFor(provider).useSystemLogin();
      broadcastNativeCliAccountsChanged();
      return inspectAfterPiAccountMetadataChange(provider);
    },
  );
  handle(
    "pi-subscriptions:add-system-account",
    async (_event, input?: Partial<Record<"provider", unknown>>) => {
      await unifiedAccountsReady();
      const provider = piSubscriptionProviderFromIpc(input?.provider);
      await unifiedAccountsFor(provider).addSystemAccount();
      broadcastNativeCliAccountsChanged();
      return inspectAfterPiAccountMetadataChange(provider);
    },
  );
  handle(
    "pi-subscriptions:dismiss-system-offer",
    async (_event, input?: Partial<Record<"provider", unknown>>) => {
      await unifiedAccountsReady();
      const provider = piSubscriptionProviderFromIpc(input?.provider);
      await unifiedAccountsFor(provider).dismissSystemOffer();
      return inspectAfterPiAccountMetadataChange(provider);
    },
  );
  handle(
    "pi-subscriptions:delete-account",
    async (_event, input?: Partial<PiSubscriptionDeleteAccountInput>) => {
      await unifiedAccountsReady();
      const profileId = piAccountProfileIdFromIpc(input?.profileId);
      const { inspectPiSubscriptions } = await getPiSubscriptionAuth();
      const target = (await inspectPiSubscriptions()).profiles?.find(
        (profile) => profile.id === profileId,
      );
      if (!target) throw new Error(`Pi account profile not found: ${profileId}`);
      await unifiedAccountsFor(target.provider).deleteAccount(profileId, {
        ownershipGuard: async (profile) => {
          await assertPiAccountProfileIsNotActive(profile.id);
          return false;
        },
      });
      broadcastNativeCliAccountsChanged();
      return inspectAfterPiAccountMetadataChange(target.provider);
    },
  );
  handle(
    "pi-subscriptions:share-login",
    async (
      _event,
      input?: Partial<Record<"coraProfileId" | "cliProfileId" | "provider", unknown>>,
    ) => {
      await unifiedAccountsReady();
      let provider: PiSubscriptionProvider;
      if (input?.coraProfileId !== undefined) {
        const coraProfileId = piAccountProfileIdFromIpc(input.coraProfileId);
        const { inspectPiSubscriptions } = await getPiSubscriptionAuth();
        const row = (await inspectPiSubscriptions()).profiles?.find(
          (profile) => profile.id === coraProfileId,
        );
        if (!row) throw new Error(`Pi account profile not found: ${coraProfileId}`);
        provider = row.provider;
        await unifiedAccountsFor(provider).shareLogin({ coraProfileId });
      } else {
        // A CLI profile id is only unique within its provider.
        provider =
          input?.provider === undefined
            ? "anthropic"
            : piSubscriptionProviderFromIpc(input.provider);
        await unifiedAccountsFor(provider).shareLogin({
          cliProfileId: nativeCliAccountProfileIdFromIpc(input?.cliProfileId),
        });
      }
      broadcastNativeCliAccountsChanged();
      return inspectAfterPiAccountMetadataChange(provider);
    },
  );
  handle(
    "pi-subscriptions:respond",
    async (event, input?: { requestId?: unknown; promptId?: unknown; value?: unknown }) => {
      await unifiedAccountsReady();
      const { answerPiSubscriptionPrompt } = await getPiSubscriptionAuth();
      answerPiSubscriptionPrompt(input ?? {}, event.sender);
    },
  );
  handle("pi-subscriptions:cancel", async (event, input?: { requestId?: unknown }) => {
    await unifiedAccountsReady();
    const { cancelPiSubscriptionLogin } = await getPiSubscriptionAuth();
    cancelPiSubscriptionLogin(input?.requestId, event.sender);
  });
  handle("pi-subscriptions:resume-login", async (event) => {
    await unifiedAccountsReady();
    const { resumePiSubscriptionLogin } = await getPiSubscriptionAuth();
    return resumePiSubscriptionLogin(event.sender);
  });
  handle("pi-runtime:install", async (event) => {
    const { installPiRuntimeForWindow } = await getPiSubscriptionAuth();
    return installPiRuntimeForWindow(event.sender);
  });
  handle("pi-subscriptions:usage", async (_event, input?: { force?: unknown }) => {
    await unifiedAccountsReady();
    const { inspectPiSubscriptionUsage } = await import("./orchestration/pi-subscription-usage");
    const overview = await inspectPiSubscriptionUsage(input?.force === true);
    if (getPreferenceCached("usageForecast") === true) {
      void import("./usage-forecast")
        .then(({ recordUsageReadings }) => recordUsageReadings(overview))
        .catch((err: unknown) => logMain("usage", `forecast reading not recorded: ${String(err).slice(0, 200)}`));
    }
    return overview;
  });
  onPreferenceChange((key, prefs) => {
    if (key !== "usageForecast" || prefs.usageForecast === true) return;
    void import("./usage-analytics")
      .then(({ releaseForecastWorker }) => releaseForecastWorker())
      .catch(() => undefined);
  });
  handle("usage-forecast:read", async () => {
    if (getPreferenceCached("usageForecast") !== true) return null;
    await unifiedAccountsReady();
    const [{ inspectPiSubscriptionUsage }, { buildUsageForecastReport }] = await Promise.all([
      import("./orchestration/pi-subscription-usage"),
      import("./usage-forecast"),
    ]);
    const overview = await inspectPiSubscriptionUsage(false);
    return buildUsageForecastReport(overview, getPreferenceCached("usageForecastIdeas"));
  });
  // Spends one Codex rate-limit reset of one account, after the user
  // confirmed it in the usage panel. Every window then re-reads that
  // account, whose cached reading the call dropped.
  handle(
    "pi-subscriptions:codex-reset",
    async (_event, input?: { profileId?: unknown; creditId?: unknown }): Promise<PiCodexResetResult> => {
      await unifiedAccountsReady();
      const profileId = piAccountProfileIdFromIpc(input?.profileId);
      const creditId = codexResetCreditIdFromIpc(input?.creditId);
      const { redeemCodexRateLimitReset } = await import("./orchestration/pi-subscription-usage");
      try {
        return { outcome: await redeemCodexRateLimitReset(profileId, creditId) };
      } finally {
        for (const contents of webContents.getAllWebContents()) {
          if (!contents.isDestroyed()) contents.send("pi-subscriptions:event", { type: "usage" });
        }
      }
    },
  );
  // Lazily imported like the pi-subscription handlers: the scanner pulls in the
  // transcript readers and the persisted memo, none of which is worth loading
  // for a session that never opens the Usage tab.
  handle("usage-analytics:summary", async (_event, input: UsageSummaryInput) => {
    const { readUsageSummary } = await import("./usage-analytics");
    return readUsageSummary(input);
  });
  // The chat and manager pickers read the same discovered list as the worker
  // models page, so a model the provider lists for the account is pickable
  // everywhere at once.
  handle("pi-models:catalog", async (_event, input?: { force?: unknown }) => {
    const { inspectUnifiedPiModelCatalog } = await import("./orchestration/worker-model-catalog");
    return inspectUnifiedPiModelCatalog(input?.force === true);
  });
  handle("worker-models:catalog", async (_event, input?: { force?: unknown }) => {
    const { inspectWorkerModelCatalog } = await import("./orchestration/worker-model-catalog");
    return inspectWorkerModelCatalog(input?.force === true);
  });

  handle(
    "agents:sync",
    async (_e, input?: { cwd?: string | null; dryRun?: boolean }) => {
      const { syncAgentAssets } = await getAgentSync();
      const dryRun = input?.dryRun === true;
      const result = await syncAgentAssets({ cwd: input?.cwd ?? null, dryRun });
      // The built-in repair below writes, so a preview leaves it out.
      if (dryRun) return result;
      // Sync is also the manual repair path for the opt-in global entries: one
      // stranded by a moved install (command path gone) is rewritten to the
      // current app path. Repair only, and only while "Codara tools in other
      // apps" is on: without the opt-in Codara keeps out of the CLIs' configs.
      const settings = await loadSettings();
      if (settings.studioToolsInOtherApps === true) {
        try {
          const { repairSparkBuiltinEntries, SPARK_BUILTIN_SERVER_NAME } = await getMcpInstaller();
          const repaired = await repairSparkBuiltinEntries();
          if (repaired.claude) result.mcp.toClaude.push(SPARK_BUILTIN_SERVER_NAME);
          if (repaired.codex) result.mcp.toCodex.push(SPARK_BUILTIN_SERVER_NAME);
          if (repaired.grok) (result.mcp.toGrok ??= []).push(SPARK_BUILTIN_SERVER_NAME);
        } catch (err) {
          result.mcp.errors.push(
            `Could not refresh the built-in MCP entry: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
      return result;
    },
  );
  handle(
    "agents:assets",
    async (_e, input?: { cwd?: string | null }) => {
      const { listAgentAssets } = await getAgentSync();
      const { keepAgentsInChromeEnabled } = await import("./browser/chrome/keep-agents-in-chrome");
      return listAgentAssets({
        cwd: input?.cwd ?? null,
        settings: await loadSettings(),
        separateBrowserToolsOff: keepAgentsInChromeEnabled(),
      });
    },
  );
  handle(
    "agents:deleteAsset",
    async (_e, input: { id: string }) => {
      const { deleteAgentAsset } = await getAgentSync();
      const result = await deleteAgentAsset({ id: input.id });
      await afterSkillAssetDeleted(result);
      return result;
    },
  );
  handle(
    "agents:installAsset",
    async (_e, input: { id: string; target: "claude" | "codex" | "grok" }) => {
      const { installAgentAssetToRuntime } = await getAgentSync();
      const result = await installAgentAssetToRuntime({ id: input.id, target: input.target });
      await afterSkillAssetInstalled(input.id, result);
      return result;
    },
  );
  handle(
    "agents:mcpTargets",
    async (_e, input?: { cwd?: string | null }) => {
      const { listMcpWriteTargets } = await getAgentSync();
      return listMcpWriteTargets({ cwd: input?.cwd ?? null });
    },
  );
  handle(
    "agents:mcpDetail",
    async (_e, input: { id: string }) => {
      const { readMcpServerDetail } = await getAgentSync();
      return readMcpServerDetail({ id: input.id });
    },
  );
  handle(
    "agents:saveMcpServer",
    async (
      _e,
      input: {
        cwd?: string | null;
        targetId: string;
        server: AgentMcpServerDraft;
        replaceId?: string | null;
      },
    ) => {
      const { saveMcpServer } = await getAgentSync();
      return saveMcpServer({
        cwd: input.cwd ?? null,
        targetId: input.targetId,
        server: input.server,
        replaceId: input.replaceId ?? null,
      });
    },
  );
  handle(
    "agents:piMcpPreview",
    async (_e, input?: { cwd?: string | null }) => {
      const [{ describePiMcpDelivery }, piElectron, settings] = await Promise.all([
        getAgentSync(),
        import("./orchestration/pi-runtime-electron"),
        loadSettings(),
      ]);
      const preview = describePiMcpDelivery({
        cwd: input?.cwd ?? null,
        settings,
        live: await piElectron.readLivePiMcpStatuses(),
      });
      const discoveryError = piElectron.piMcpDiscoveryError();
      if (discoveryError) preview.errors.push(discoveryError);
      return preview;
    },
  );
  handle(
    "agents:probeMcp",
    async (_e, input: AgentMcpProbeRequest) => {
      await getAgentSync();
      const [{ runMcpProbe }, state] = await Promise.all([import("./mcp-probe"), loadState()]);
      return runMcpProbe(input ?? {}, { workspaces: state.workspaces, piAgentDir: join(codaraHome(), "pi-agent") });
    },
  );
  handle(
    "agents:parseMcpSnippet",
    async (_e, input: { text?: unknown }): Promise<AgentMcpSnippetParseResult> => {
      const [{ parseMcpSnippet }, { mcpServerFromDraft }] = await Promise.all([
        import("./mcp-snippet"),
        getAgentSync(),
      ]);
      const parsed = parseMcpSnippet(typeof input?.text === "string" ? input.text : "");
      if (!parsed.ok) return parsed;
      // Same rules as the save path, reported up front. A missing name is
      // left for the form, where the user types one.
      for (const server of parsed.servers) {
        if (!server.name) continue;
        const checked = mcpServerFromDraft(server);
        if ("error" in checked) parsed.notes.push(`'${server.name}': ${checked.error}`);
      }
      return parsed;
    },
  );
  handle(
    "agents:mcpImportCandidates",
    async (_e, input?: { cwd?: string | null }) => {
      const { listMcpImportCandidates } = await getAgentSync();
      return listMcpImportCandidates({ cwd: input?.cwd ?? null });
    },
  );
  handle(
    "agents:importMcp",
    async (_e, input: { cwd?: string | null; ids?: unknown }) => {
      const { importMcpServersToCodara } = await getAgentSync();
      const ids = Array.isArray(input?.ids) ? input.ids.filter((id): id is string => typeof id === "string") : [];
      return importMcpServersToCodara({ cwd: input?.cwd ?? null, ids });
    },
  );
  handle("agents:createSkill", async (_e, input: AgentSkillCreateInput) => {
    const [{ codaraSkillsDir }, { createCodaraSkill }] = await Promise.all([getAgentSync(), import("./skill-import")]);
    return createCodaraSkill(
      {
        name: typeof input?.name === "string" ? input.name : "",
        description: typeof input?.description === "string" ? input.description : "",
        instructions: typeof input?.instructions === "string" ? input.instructions : "",
      },
      { skillsDir: codaraSkillsDir(), originsDir: skillOriginsDir() },
    );
  });
  handle("agents:importSkill", async (_e, input: AgentSkillImportSource) => {
    const [{ codaraSkillsDir }, { importCodaraSkill }] = await Promise.all([getAgentSync(), import("./skill-import")]);
    const subdir = typeof input?.subdir === "string" && input.subdir ? input.subdir : undefined;
    const source: AgentSkillImportSource | null =
      input?.kind === "folder" && typeof input.path === "string"
        ? { kind: "folder", path: input.path, subdir }
        : input?.kind === "zip" && typeof input.path === "string"
          ? { kind: "zip", path: input.path, subdir }
          : input?.kind === "git" && typeof input.url === "string"
            ? { kind: "git", url: input.url, subdir }
            : null;
    if (!source) return { ok: false, error: "Choose a folder, a zip file or a git address to import." };
    return importCodaraSkill(source, {
      skillsDir: codaraSkillsDir(),
      stagingDir: join(codaraHome(), "tmp"),
      originsDir: skillOriginsDir(),
    });
  });
  handle("dialog:openSkillArchive", async (e): Promise<string | null> => {
    const win = BrowserWindow.fromWebContents(e.sender);
    const result = await dialog.showOpenDialog(win!, {
      title: "Import a skill archive",
      properties: ["openFile"],
      defaultPath: app.getPath("downloads"),
      filters: [{ name: "Zip archive", extensions: ["zip"] }],
    });
    if (result.canceled || result.filePaths.length === 0) return null;
    return result.filePaths[0];
  });
  handle("agents:builtins", async () => {
    const [{ getSparkBuiltinStatus }, runtimes] = await Promise.all([
      getMcpInstaller(),
      detectAgentRuntimes(false),
    ]);
    const isAvailable = (kind: "claude" | "codex" | "grok") =>
      runtimes.some((r) => r.kind === kind && r.installed);
    return getSparkBuiltinStatus({
      claudeRuntimeAvailable: isAvailable("claude"),
      codexRuntimeAvailable: isAvailable("codex"),
      grokRuntimeAvailable: isAvailable("grok"),
    });
  });
  handle(
    "agents:installBuiltin",
    async (_e, input: { id: SparkBuiltinMcpId; runtime: SparkBuiltinRuntime }) =>
      (await getBuiltinMcpActions()).setSparkBuiltinInstalled(input.id, input.runtime, true),
  );
  handle(
    "agents:uninstallBuiltin",
    async (_e, input: { id: SparkBuiltinMcpId; runtime: SparkBuiltinRuntime }) =>
      (await getBuiltinMcpActions()).setSparkBuiltinInstalled(input.id, input.runtime, false),
  );

  handle("preferences:load", async (): Promise<AppPreferences> => {
    return loadPreferences();
  });

  handle(
    "preferences:set",
    async <K extends PrefKey>(
      _event: Electron.IpcMainInvokeEvent,
      args: { key: K; value: AppPreferences[K] },
    ): Promise<AppPreferences> => {
      const next = await setPreference(args.key, args.value);
      broadcastPreferencesChanged({ key: args.key, value: next[args.key] });
      // Off deletes every saved terminal output at once, not at the next save.
      if (args.key === "restoreTerminalOutput") {
        void setTerminalScrollbackEnabled(next.restoreTerminalOutput !== false).catch(() => undefined);
      }
      // Reflect keepRunningInBackground changes in the tray immediately so the
      // user doesn't have to restart the app to see the menu-bar icon appear or
      // disappear. The hook is registered by index.ts after ensureTray /
      // destroyTray are defined; it's null if somehow called before that.
      // The claude-follow setting adds or takes out the line in the user's
      // startup files; Settings uses claude-follow:set, this keeps any
      // other writer of the preference in step.
      if (args.key === "claudeFollowsActiveAccount") {
        void import("./claude-follow/claude-follow-service")
          .then(({ applyClaudeFollowSetting }) => applyClaudeFollowSetting())
          .catch(() => undefined);
      }
      // New sessions follow "Keep agents in your Chrome": the launch flags
      // are rewritten with or without the browser tools it turns off.
      if (args.key === "keepAgentsInYourChrome") {
        void import("./browser/chrome/keep-agents-in-chrome")
          .then(({ applyKeepAgentsInChrome }) => applyKeepAgentsInChrome())
          .catch(() => undefined);
      }
      if (args.key === "keepRunningInBackground" && _trayHook) {
        if (args.value) {
          _trayHook.ensure();
        } else {
          _trayHook.destroy();
        }
      }
      return next;
    },
  );

  // Cora's writable memory. The markdown files are the source of truth and the
  // user edits them in the editor, so these three channels only report on them
  // and toggle/clear a whole tier. Every one resolves to the fresh status PAIR,
  // including the mutations, so the Capability Center never has to re-read.
  handle(
    "memory:get",
    async (_e, input?: MemoryStatusInput): Promise<CoraMemoryStatus> => {
      return readMemoryStatus(input?.workspaceId ?? null, input?.profileId);
    },
  );

  handle(
    "memory:setEnabled",
    async (_e, input: MemorySetEnabledInput): Promise<CoraMemoryStatus> => {
      const workspaceId = requireMemoryWorkspace(input.scope, input.workspaceId);
      const [{ setMemoryEnabled }, { resolveCoraProfile }] = await Promise.all([
        getCoraMemory(),
        import("./orchestration/cora-profiles"),
      ]);
      await setMemoryEnabled(input.scope, workspaceId, input.enabled, resolveCoraProfile(input.profileId).id);
      return readMemoryStatus(input.workspaceId ?? null, input.profileId);
    },
  );

  handle(
    "memory:ensureFile",
    async (_e, input: MemoryEnsureFileInput): Promise<string> => {
      const workspaceId = requireMemoryWorkspace(input.scope, input.workspaceId);
      const [{ ensureMemoryFile }, { resolveCoraProfile }] = await Promise.all([
        getCoraMemory(),
        import("./orchestration/cora-profiles"),
      ]);
      return ensureMemoryFile(input.scope, workspaceId, resolveCoraProfile(input.profileId).id);
    },
  );

  handle(
    "memory:clear",
    async (_e, input: MemoryClearInput): Promise<CoraMemoryStatus> => {
      const workspaceId = requireMemoryWorkspace(input.scope, input.workspaceId);
      const [{ clearMemory }, { resolveCoraProfile }] = await Promise.all([
        getCoraMemory(),
        import("./orchestration/cora-profiles"),
      ]);
      // The user's own lines survive unless the caller opted in explicitly:
      // a missing flag must never be read as permission to delete them.
      await clearMemory(
        input.scope,
        workspaceId,
        input.includeUserLines === true,
        resolveCoraProfile(input.profileId).id,
      );
      return readMemoryStatus(input.workspaceId ?? null, input.profileId);
    },
  );

  // Learned memory (memory v3): the items Cora learned by itself, under the
  // two files. Every channel resolves to the fresh view so the Memory page
  // never re-reads after a change; getMemoryItems() wires "memory:items-changed"
  // once the store module loads so an open chat updates its chips.
  handle(
    "memory:items",
    async (_e, input?: { workspaceId?: string | null; profileId?: string }): Promise<MemoryItemsView> =>
      readMemoryItemsView(input?.workspaceId ?? null, input?.profileId),
  );

  handle(
    "memory:items:update",
    async (
      _e,
      input: { workspaceId?: string | null; profileId?: string; id: string; patch: MemoryItemPatch },
    ): Promise<MemoryItemsView> => {
      const [profileId, memoryItems] = await Promise.all([
        resolveMemoryProfileId(input.profileId),
        getMemoryItems(),
      ]);
      await memoryItems.updateMemoryItem(profileId, String(input.id), sanitizeMemoryPatch(input.patch), input.workspaceId ?? null);
      return readMemoryItemsView(input.workspaceId ?? null, profileId);
    },
  );

  handle(
    "memory:items:delete",
    async (_e, input: { workspaceId?: string | null; profileId?: string; id: string }): Promise<MemoryItemsView> => {
      const [profileId, memoryItems] = await Promise.all([
        resolveMemoryProfileId(input.profileId),
        getMemoryItems(),
      ]);
      await memoryItems.deleteMemoryItem(profileId, String(input.id));
      return readMemoryItemsView(input.workspaceId ?? null, profileId);
    },
  );

  handle(
    "memory:items:add",
    async (
      _e,
      input: { workspaceId?: string | null; profileId?: string; scope: MemoryItemScope; kind?: MemoryItemKind; text: string },
    ): Promise<MemoryItemsView> => {
      const [profileId, memoryItems] = await Promise.all([
        resolveMemoryProfileId(input.profileId),
        getMemoryItems(),
      ]);
      const scope: MemoryItemScope = input.scope === "workspace" ? "workspace" : "global";
      if (scope === "workspace" && !input.workspaceId) throw new Error("Open a workspace to add a workspace memory.");
      await memoryItems.addManualMemoryItem(profileId, {
        scope,
        workspaceId: input.workspaceId ?? null,
        kind: MEMORY_KINDS.has(input.kind as MemoryItemKind) ? (input.kind as MemoryItemKind) : "preference",
        text: String(input.text ?? ""),
      });
      return readMemoryItemsView(input.workspaceId ?? null, profileId);
    },
  );

  handle(
    "memory:learning:set",
    async (
      _e,
      input: { workspaceId?: string | null; profileId?: string; patch: Partial<MemoryLearningSettings> },
    ): Promise<MemoryItemsView> => {
      const { writeMemoryLearningSettings } = await import("./orchestration/memory-learning");
      const patch: Partial<MemoryLearningSettings> = {};
      for (const key of ["capture", "reflection", "consolidation"] as const) {
        if (typeof input.patch?.[key] === "boolean") patch[key] = input.patch[key];
      }
      await writeMemoryLearningSettings(patch);
      return readMemoryItemsView(input.workspaceId ?? null, input.profileId);
    },
  );

  handle(
    "memory:runHistory:clear",
    async (_e, input: { workspaceId: string; profileId?: string }): Promise<MemoryItemsView> => {
      if (!input.workspaceId) throw new Error("Open a workspace first.");
      const profileId = await resolveMemoryProfileId(input.profileId);
      const { clearRunHistory } = await import("./orchestration/run-memory");
      await clearRunHistory(input.workspaceId, profileId);
      return readMemoryItemsView(input.workspaceId, profileId);
    },
  );

  // What one chat taught memory, for the "Remembered" chips under its
  // messages. Resolved from the run so the renderer cannot ask for another
  // profile's items through a chat it does not show, and so Undo deletes in
  // the profile the item was learned in rather than the default one.
  handle(
    "memory:runItems",
    async (_e, input: { runId: string }): Promise<{ profileId: string; items: CoraMemoryItem[] }> => {
      const { getRun } = await import("./orchestration/run-store");
      const run = await getRun(String(input.runId));
      if (!run) return { profileId: "default", items: [] };
      const [profileId, memoryItems] = await Promise.all([
        resolveMemoryProfileId(run.coraProfileId),
        getMemoryItems(),
      ]);
      return {
        profileId,
        items: memoryItems
          .listMemoryItems(profileId, { workspaceId: run.workspaceId })
          .filter((item) => item.evidence.some((entry) => entry.runId === run.id)),
      };
    },
  );

  handle("cora-profiles:list", async (): Promise<CoraProfile[]> => {
    const { listCoraProfiles } = await import("./orchestration/cora-profiles");
    return listCoraProfiles();
  });

  handle(
    "cora-profiles:create",
    async (_e, input: CoraProfileCreateInput): Promise<CoraProfile[]> => {
      const { createCoraProfile, listCoraProfiles } = await import("./orchestration/cora-profiles");
      await createCoraProfile(input);
      return listCoraProfiles();
    },
  );

  handle(
    "cora-profiles:use",
    async (_e, reference: string): Promise<CoraProfile[]> => {
      const { listCoraProfiles, setDefaultCoraProfile } = await import("./orchestration/cora-profiles");
      await setDefaultCoraProfile(reference);
      return listCoraProfiles();
    },
  );

  // PROFILE.md as one revision-checked document, the same pair the phone
  // edits through, so the Capability Center edits instructions in place
  // instead of opening a file behind its own modal.
  handle(
    "cora-profiles:readDocument",
    async (_e, reference: string): Promise<CoraProfileDocumentView> => {
      const { readCoraProfileDocument } = await import("./orchestration/cora-profiles");
      return readCoraProfileDocument(reference);
    },
  );

  handle(
    "cora-profiles:saveDocument",
    async (
      _e,
      input: { reference: string; revision: string; content: string },
    ): Promise<CoraProfileDocumentView> => {
      const { saveCoraProfileDocument } = await import("./orchestration/cora-profiles");
      return saveCoraProfileDocument(input.reference, input.revision, String(input.content ?? ""));
    },
  );

  handle(
    "cora-profiles:delete",
    async (_e, reference: string): Promise<CoraProfileDeleteResult> => {
      const { deleteCoraProfileWithChats } = await import("./orchestration/delete-cora-profile");
      const runStore = await getRunStore();
      return deleteCoraProfileWithChats(reference, {
        reassignRuns: runStore.reassignCoraProfileRuns,
        trashItem: (path) => shell.trashItem(path),
      });
    },
  );

  // Inline-AI editor autocomplete proxy. Renderer-side fetch to OpenRouter
  // hits CORS in dev; routing through main bypasses that.
  handle(
    "inline-ai:complete",
    async (_e, req: InlineAiCompletionRequest): Promise<InlineAiCompletionResponse> => {
      // The editor turns completion off for a .env or key file by its name;
      // a link named notes.txt that points at a .env is caught here.
      if (await (await getSecretFileCheck()).isSecretFileOnDisk(req?.filename)) return { text: "", error: "Inline completion is off for files with secrets." };
      const { runInlineAiCompletion } = await getInlineAi();
      return runInlineAiCompletion(req);
    },
  );
  handle("inline-ai:abort", async (_e, requestId: string): Promise<void> => {
    const { abortInlineAiCompletion } = await getInlineAi();
    abortInlineAiCompletion(requestId);
  });

  handle("shells:list", async (): Promise<ShellInfo[]> => {
    return listShells();
  });

  handle("shells:default", async (): Promise<ShellInfo | null> => {
    return defaultShell();
  });

  handle("shells:integratedDefault", async (): Promise<ShellInfo> => {
    // Materializes the bundled OSC 7/133/633/8888 shell-integration scripts
    // into ~/.cache/spark/shell-integration/ and returns a ShellInfo whose
    // args/env wire the shell to dot-source them on startup. Used by the
    // bottom-strip terminal so a fresh interactive pane gets cwd/prompt/
    // open-file markers without modifying the orchestration shell list.
    const launch = await (await getShellInit()).buildIntegratedShellLaunch();
    return {
      id: launch.exe,
      label: launch.label,
      exe: launch.exe,
      args: launch.args,
      family: launch.family,
      env: launch.env,
    };
  });

  handle("dialog:openDirectory", async (e, defaultPath?: string): Promise<string | null> => {
    const win = BrowserWindow.fromWebContents(e.sender);
    const result = await dialog.showOpenDialog(win!, {
      properties: ["openDirectory", "createDirectory"],
      defaultPath: defaultPath || app.getPath("home"),
    });
    if (result.canceled || result.filePaths.length === 0) return null;
    return result.filePaths[0];
  });


  handle("dialog:openSshKey", async (e): Promise<string | null> => {
    const win = BrowserWindow.fromWebContents(e.sender);
    const result = await dialog.showOpenDialog(win!, {
      title: "Import SSH key",
      properties: ["openFile", "showHiddenFiles"],
      defaultPath: join(app.getPath("home"), ".ssh"),
    });
    if (result.canceled || result.filePaths.length === 0) return null;
    return result.filePaths[0];
  });

  handle(
    "dialog:exportWhiteboard",
    async (e, input: ExportCoraWhiteboardFileInput): Promise<string | null> => {
      const win = BrowserWindow.fromWebContents(e.sender);
      const board = parseCoraWhiteboard(input?.board);
      const suggestedName = whiteboardFileName(input?.suggestedName || board.title);
      const result = await dialog.showSaveDialog(win!, {
        title: "Export Cora whiteboard",
        defaultPath: input?.defaultPath || join(app.getPath("documents"), suggestedName),
        filters: [{ name: "Codara Whiteboard", extensions: ["coraboard"] }],
      });
      if (result.canceled || !result.filePath) return null;
      const destination = result.filePath.toLowerCase().endsWith(".coraboard")
        ? result.filePath
        : `${result.filePath}.coraboard`;
      await fs.writeFile(destination, serializeCoraWhiteboardFile(board), "utf8");
      return destination;
    },
  );

  handle(
    "dialog:importWhiteboard",
    async (e, defaultPath?: string): Promise<ImportedCoraWhiteboardFile | null> => {
      const win = BrowserWindow.fromWebContents(e.sender);
      const result = await dialog.showOpenDialog(win!, {
        title: "Import Cora whiteboard",
        properties: ["openFile"],
        defaultPath: defaultPath || app.getPath("documents"),
        filters: [
          { name: "Codara Whiteboard", extensions: ["coraboard"] },
          { name: "JSON", extensions: ["json"] },
        ],
      });
      if (result.canceled || result.filePaths.length === 0) return null;
      const path = result.filePaths[0];
      const stat = await fs.stat(path);
      if (stat.size > 4 * 1024 * 1024) throw new Error("Whiteboard files must be smaller than 4 MB.");
      const board = parseCoraWhiteboardFile(await fs.readFile(path, "utf8"));
      return { path, board };
    },
  );

  // Generic dialog-based export: prompt for a destination and write a
  // renderer-produced payload (board SVG/PNG images today). One narrow channel
  // instead of one IPC surface per format; the extension is forced onto the
  // chosen name exactly like dialog:exportWhiteboard does for .coraboard.
  handle(
    "dialog:exportFile",
    async (e, input: ExportFileDialogInput): Promise<string | null> => {
      const win = BrowserWindow.fromWebContents(e.sender);
      if (typeof input?.data !== "string") throw new Error("Export payload must be a string.");
      if (input.data.length > 64 * 1024 * 1024) throw new Error("Export payload is too large.");
      const filters = (Array.isArray(input.filters) ? input.filters : []).filter(
        (filter) =>
          filter &&
          typeof filter.name === "string" &&
          Array.isArray(filter.extensions) &&
          filter.extensions.every((ext) => typeof ext === "string" && /^[a-z0-9]+$/i.test(ext)) &&
          filter.extensions.length > 0,
      );
      if (filters.length === 0) throw new Error("Export requires at least one file filter.");
      const extensions = filters.flatMap((filter) => filter.extensions.map((ext) => ext.toLowerCase()));
      const result = await dialog.showSaveDialog(win!, {
        title: input.title || "Export file",
        defaultPath:
          input.defaultPath ||
          join(app.getPath("documents"), input.suggestedName || `export.${extensions[0]}`),
        filters,
      });
      if (result.canceled || !result.filePath) return null;
      const lower = result.filePath.toLowerCase();
      const destination = extensions.some((ext) => lower.endsWith(`.${ext}`))
        ? result.filePath
        : `${result.filePath}.${extensions[0]}`;
      if (input.encoding === "base64") {
        await fs.writeFile(destination, Buffer.from(input.data, "base64"));
      } else {
        await fs.writeFile(destination, input.data, "utf8");
      }
      return destination;
    },
  );

  handle(
    "attachments:savePastedImage",
    async (_e, input: { dataUrl?: unknown; name?: unknown }): Promise<string> => {
      const parsed = parsePastedImageDataUrl(input?.dataUrl);
      const ext = PASTED_IMAGE_EXTENSIONS.get(parsed.mimeType);
      if (!ext) throw new Error("Unsupported pasted image type.");
      if (parsed.buffer.byteLength > MAX_PASTED_IMAGE_BYTES) {
        throw new Error("Pasted image is too large.");
      }

      const dir = join(app.getPath("userData"), "pasted-images");
      await fs.mkdir(dir, { recursive: true });
      const path = join(dir, `${Date.now()}-${randomUUID()}-${pastedImageStem(input?.name)}${ext}`);
      await fs.writeFile(path, parsed.buffer, { flag: "wx" });
      return path;
    },
  );

  // Save a draw-mode screenshot (page capture + freehand annotation, both
  // already composited in the renderer) under <tmp>/spark-drawings as a PNG.
  // Returning the path — not the base64 bytes — keeps the chat message small
  // and lets Claude Code use its native image-read tool on the file. Inputs
  // are validated as a `data:image/png;base64,...` URL; everything else is
  // rejected so a compromised webview can't drop arbitrary bytes on disk.
  handle(
    "drawing:save",
    async (_e, input: { dataUrl?: unknown }): Promise<string> => {
      const value = input?.dataUrl;
      if (typeof value !== "string") throw new Error("Missing drawing data.");
      const match = value.match(/^data:image\/png;base64,([A-Za-z0-9+/=\s]+)$/);
      if (!match) throw new Error("Drawing must be a PNG data URL.");
      const buffer = Buffer.from(match[1].replace(/\s/g, ""), "base64");
      if (buffer.byteLength === 0) throw new Error("Drawing is empty.");
      if (buffer.byteLength > MAX_PASTED_IMAGE_BYTES) {
        throw new Error("Drawing is too large.");
      }
      const dir = join(tmpdir(), "spark-drawings");
      await fs.mkdir(dir, { recursive: true });
      const path = join(dir, `${Date.now()}-${randomUUID()}.png`);
      await fs.writeFile(path, buffer, { flag: "wx" });
      return path;
    },
  );

  // Read-path sandbox: each handler below rejects paths outside the active
  // workspace roots + a small static allowlist (see fs-sandbox.ts). Write/
  // create/delete handlers further down are intentionally NOT gated — they
  // have a different attack surface and broader internal use; future work can
  // extend the sandbox to those if needed.
  handle("fs:list", async (_e, dir: string) => {
    await assertAllowedReadPathResolved(dir);
    return listDir(dir);
  });

  handle("fs:listFiles", async (_e, root: string): Promise<FileListResult> => {
    await assertAllowedReadPathResolved(root);
    return listFiles(root);
  });

  handle("fs:readText", async (_e, path: string): Promise<FsFileContent> => {
    await assertAllowedReadPathResolved(path);
    return readTextFile(path);
  });

  handle(
    "fs:readTextTail",
    async (_e, args: { path: string; maxBytes: number }): Promise<FsFileContent> => {
      await assertAllowedReadPathResolved(args.path);
      return readTextFileTail(args.path, args.maxBytes);
    },
  );

  handle("fs:readEx", async (_e, path: string): Promise<FsReadResult> => {
    await assertAllowedReadPathResolved(path);
    return readFileEx(path);
  });

  // Existence probe for the terminal link provider's ctrl/cmd-click feature.
  // Resolves `target` against an optional `baseDir` (the terminal pane's
  // tracked cwd), then checks via fs.stat. Sandboxed against the same
  // allow-list as the other read primitives so a hostile pty can't make the
  // renderer probe arbitrary disk locations.
  const checkPathExists = async (
    targetInput: unknown,
    baseDirInput?: unknown,
  ): Promise<{ exists: boolean; isFile: boolean; resolved: string }> => {
    const target = typeof targetInput === "string" ? targetInput : "";
    if (!target) return { exists: false, isFile: false, resolved: "" };
    const base =
      typeof baseDirInput === "string" && baseDirInput.length > 0
        ? baseDirInput
        : undefined;
    // Terminal ctrl-click link probing is a local-fs feature; for a remote
    // pane the base cwd is a ssh:// path and there's nothing local to stat.
    if (isRemotePath(target) || (base && isRemotePath(base))) {
      return { exists: false, isFile: false, resolved: target };
    }
    // `~/` is the user's home, as in a shell; an absolute target ignores
    // the pane's cwd.
    const expanded = /^~(?=[\\/])/.test(target) ? `${homedir()}${sep}${target.slice(2)}` : target;
    // A relative name with no known folder names nothing; resolving it
    // against Codara's own working directory would be a guess.
    if (!base && !isAbsolute(expanded)) return { exists: false, isFile: false, resolved: expanded };
    // Joined as text: kernelPath resolves any ".." through links the way
    // the file will be read.
    const resolved = await kernelPath(base && !isAbsolute(expanded) ? `${base}${sep}${expanded}` : expanded);
    try {
      await assertAllowedReadPathResolved(resolved);
    } catch {
      return { exists: false, isFile: false, resolved };
    }
    try {
      const stat = await fs.stat(resolved);
      return { exists: true, isFile: stat.isFile(), resolved };
    } catch {
      return { exists: false, isFile: false, resolved };
    }
  };

  handle(
    "fs:pathExists",
    async (
      _e,
      args: { target: string; baseDir?: string },
    ): Promise<{ exists: boolean; isFile: boolean; resolved: string }> =>
      checkPathExists(args?.target, args?.baseDir),
  );

  // Batch path existence probe replacing N parallel fs:pathExists IPCs on focus.
  const MAX_PATHS_EXIST_BATCH = 500;
  handle(
    "fs:pathsExist",
    async (_e, paths: string[]): Promise<Record<string, boolean>> => {
      if (!Array.isArray(paths) || paths.length === 0) return {};
      const unique = [
        ...new Set(paths.filter((p): p is string => typeof p === "string" && p.length > 0)),
      ].slice(0, MAX_PATHS_EXIST_BATCH);
      const results = await Promise.all(unique.map((target) => checkPathExists(target)));
      const out: Record<string, boolean> = {};
      for (let i = 0; i < unique.length; i += 1) {
        out[unique[i]] = results[i].exists;
      }
      return out;
    },
  );

  // The editor asks whether an open file is a secret on disk (a link named
  // notes.html that points at a .env): such a file opens as plain text, with
  // no preview, share or inline completion. Answers yes or no, never content.
  handle("fs:isSecretFile", async (_e, file: unknown): Promise<boolean> =>
    (await getSecretFileCheck()).isSecretFileOnDisk(file),
  );

  // Quick Open's "Elsewhere on this computer": file names under the home
  // folder. One search per window at a time; the pick grants the read sandbox
  // that one file, and only when the window's last search returned it.
  type HomeSearchService = ReturnType<typeof import("./quick-open-anywhere").createHomeSearchService>;
  type PathQueryService = ReturnType<typeof import("./quick-open-path").createPathQueryService>;
  let homeSearchInst: HomeSearchService | null = null;
  let homeSearchPromise: Promise<HomeSearchService> | null = null;
  const getHomeSearch = (): Promise<HomeSearchService> => {
    if (homeSearchInst) return Promise.resolve(homeSearchInst);
    homeSearchPromise ??= import("./quick-open-anywhere").then(({ createHomeSearchService }) => {
      homeSearchInst = createHomeSearchService({
        home: homedir,
        enabled: () => getPreferenceCached("quickOpenAnywhere") !== false,
        grantReadFile,
        // A Codara home set outside ~/.codarastudio (CODARA_HOME) holds the same
        // keys and runs, so it stays out too.
        extraSkipped: () => {
          const rel = relative(homedir(), codaraHome()).split(sep).join("/");
          return rel && !rel.startsWith("..") && !isAbsolute(rel) ? [rel] : [];
        },
      });
      return homeSearchInst;
    });
    return homeSearchPromise;
  };
  // Quick Open's path mode: the names in the one folder a typed path names.
  let pathQueryInst: PathQueryService | null = null;
  let pathQueryPromise: Promise<PathQueryService> | null = null;
  const getPathQuery = (): Promise<PathQueryService> => {
    if (pathQueryInst) return Promise.resolve(pathQueryInst);
    pathQueryPromise ??= import("./quick-open-path").then(({ createPathQueryService }) => {
      pathQueryInst = createPathQueryService({
        home: homedir,
        codaraHome,
        enabled: () => getPreferenceCached("quickOpenAnywhere") !== false,
        grantResolvedFile,
      });
      return pathQueryInst;
    });
    return pathQueryPromise;
  };
  const homeSearchSenders = new Set<number>();
  const trackHomeSearchSender = (sender: WebContents): number => {
    const id = sender.id;
    if (!homeSearchSenders.has(id)) {
      homeSearchSenders.add(id);
      sender.once("destroyed", () => {
        homeSearchSenders.delete(id);
        homeSearchInst?.forget(id);
        pathQueryInst?.forget(id);
      });
    }
    return id;
  };
  handle("fs:searchHome", async (e, query: unknown, excludeRoot: unknown): Promise<HomeFileSearchResult> =>
    (await getHomeSearch()).search(trackHomeSearchSender(e.sender), query, excludeRoot),
  );
  handle("fs:cancelHomeSearch", async (e): Promise<void> => {
    homeSearchInst?.cancel(e.sender.id);
  });
  handle("fs:openHomeSearchPick", async (e, file: unknown): Promise<HomePickResult> =>
    (await getHomeSearch()).pick(e.sender.id, file),
  );
  handle("fs:searchPath", async (e, query: unknown, cwd: unknown): Promise<PathQueryResult> =>
    (await getPathQuery()).search(trackHomeSearchSender(e.sender), query, cwd),
  );
  handle("fs:cancelPathSearch", async (e): Promise<void> => {
    pathQueryInst?.cancel(e.sender.id);
  });
  handle("fs:openPathPick", async (e, target: unknown): Promise<PathPickResult> =>
    (await getPathQuery()).pick(e.sender.id, target),
  );


  handle(
    "fs:statFile",
    async (_e, path: string): Promise<{ size: number; mtimeMs: number }> => {
      await assertAllowedReadPathResolved(path);
      return statFile(path);
    },
  );

  handle("fs:readFileBytes", async (_e, path: string): Promise<Uint8Array> => {
    await assertAllowedReadPathResolved(path);
    return readFileBytes(path);
  });

  handle(
    "fs:writeText",
    async (
      _event,
      args: { path: string; content: string; expectedMtimeMs?: number },
    ): Promise<FsWriteResult> => {
      // Write/create/delete/rename/import/move take arbitrary destination paths
      // and are intentionally NOT read-sandboxed; they rely on the default-on
      // sender gate (handle()) to keep untrusted content out instead.
      return writeTextFile(
        args.path,
        args.content,
        typeof args.expectedMtimeMs === "number" ? { expectedMtimeMs: args.expectedMtimeMs } : undefined,
      );
    },
  );

  handle("fs:renameFile", async (_event, args: RenameFileInput): Promise<FsEntry> => {
    return renameFile(args.path, args.newName);
  });

  handle("fs:deleteFile", async (_event, path: string): Promise<void> => {
    await deleteFile(path);
  });

  // Undoable delete: the entry moves into the app-owned delete stash instead
  // of the OS trash, so fs:undoDelete can restore it. Evicted/stale stash
  // entries end up in the OS trash via fs:purgeDeleteStash (and the startup
  // sweep below), so delete still ultimately means "goes to trash".
  handle("fs:deleteToStash", async (_event, path: string) => {
    return deleteToStash(path);
  });

  handle(
    "fs:undoDelete",
    async (_event, args: { token: string; originalPath: string }) => {
      if (typeof args?.token !== "string" || typeof args?.originalPath !== "string") {
        throw new Error("Invalid undo request.");
      }
      return undoDeleteFromStash(args.token, args.originalPath);
    },
  );

  handle("fs:purgeDeleteStash", async (_event, tokens: string[]): Promise<void> => {
    const list = Array.isArray(tokens)
      ? tokens.filter((t): t is string => typeof t === "string")
      : [];
    await purgeDeleteStash(list);
  });

  // Leftover stash entries from a previous session (crash, or undo history
  // that was never consumed) move on to the OS trash at startup.
  void purgeDeleteStash().catch(() => undefined);

  handle("fs:createFile", async (_event, args: CreateEntryInput): Promise<FsEntry> => {
    return createFile(args.parentPath, args.name);
  });

  handle("fs:createFolder", async (_event, args: CreateEntryInput): Promise<FsEntry> => {
    return createFolder(args.parentPath, args.name);
  });

  // Import external files/folders dropped onto the Explorer. The DESTINATION
  // is gated by the read sandbox so a hostile renderer can't make Codara write
  // a copy outside the folders it allows (the open workspaces, and a pane's
  // folder the user had the Explorer show); the sources can live anywhere on disk
  // (that's the whole point of importing them in).
  handle(
    "fs:importEntries",
    async (_event, args: { destDir: string; sourcePaths: string[] }): Promise<FsEntry[]> => {
      const destDir = typeof args?.destDir === "string" ? args.destDir : "";
      if (!destDir) throw new Error("Missing import destination.");
      await assertAllowedReadPathResolved(destDir);
      const sourcePaths = Array.isArray(args?.sourcePaths)
        ? args.sourcePaths.filter((p): p is string => typeof p === "string" && p.length > 0)
        : [];
      if (sourcePaths.length === 0) return [];
      return importEntries(destDir, sourcePaths);
    },
  );

  // Move workspace files/folders into another workspace directory (drag-and-drop
  // MOVE). Both the destination AND every source are gated by the read sandbox:
  // unlike importEntries — whose sources may live anywhere on disk because it
  // only copies — a move DELETES from the source location, so each source must
  // already sit inside a folder the read sandbox allows (a workspace root, or a
  // pane's folder the Explorer shows, whose tree moves files like any other).
  handle(
    "fs:moveEntries",
    async (_event, args: { destDir: string; sourcePaths: string[] }): Promise<FsEntry[]> => {
      const destDir = typeof args?.destDir === "string" ? args.destDir : "";
      if (!destDir) throw new Error("Missing move destination.");
      await assertAllowedReadPathResolved(destDir);
      const sourcePaths = Array.isArray(args?.sourcePaths)
        ? args.sourcePaths.filter((p): p is string => typeof p === "string" && p.length > 0)
        : [];
      if (sourcePaths.length === 0) return [];
      for (const src of sourcePaths) await assertAllowedReadPathResolved(src);
      return moveEntries(destDir, sourcePaths);
    },
  );

  // Native OS drag-out: the renderer's `dragstart` on an Explorer row sends the
  // selected file paths here, and we hand them to Chromium's drag machinery so
  // the user can drop them onto the desktop, another app, etc. Fire-and-forget
  // (`ipcMain.on`) because `webContents.startDrag` returns nothing and must run
  // on the sender's own contents while the drag gesture is live.
  ipcMain.on(
    "fs:startDrag",
    (e, paths: unknown, icon?: { dataUrl?: unknown; scaleFactor?: unknown }) => {
      // Starts an OS drag of arbitrary paths on behalf of the sender; gate it to
      // the trusted main frame like the invoke channels.
      if (!isTrustedOnSender(e, "fs:startDrag")) return;
      const files = Array.isArray(paths)
        ? paths.filter((p): p is string => typeof p === "string" && p.length > 0)
        : typeof paths === "string" && paths.length > 0
          ? [paths]
          : [];
      if (files.length === 0) return;
      // Optional renderer-drawn drag badge (name + count chip). Registered at
      // the renderer's devicePixelRatio so it stays crisp on retina. Falls back
      // to the built-in glyph on any malformed payload.
      let dragImage = getDragIcon();
      if (
        typeof icon?.dataUrl === "string" &&
        icon.dataUrl.startsWith("data:image/png;base64,") &&
        icon.dataUrl.length < 1024 * 1024
      ) {
        try {
          const scale =
            typeof icon.scaleFactor === "number" && icon.scaleFactor >= 1 && icon.scaleFactor <= 4
              ? icon.scaleFactor
              : 1;
          const img = nativeImage.createEmpty();
          img.addRepresentation({ scaleFactor: scale, dataURL: icon.dataUrl });
          if (!img.isEmpty()) dragImage = img;
        } catch {
          // Keep the fallback glyph.
        }
      }
      try {
        e.sender.startDrag({
          // `file` is the legacy single-path field some platforms still read;
          // `files` carries the full (possibly multi-) selection.
          file: files[0],
          files,
          icon: dragImage,
        });
      } catch (err) {
        console.warn("[main] fs:startDrag failed:", err);
      }
    },
  );

  handle("fs:addWatchRoot", async (e, root: string): Promise<void> => {
    // Remote (ssh://) roots have no local fs.watch — the git panel's 10s poll
    // + manual refresh cover change detection, exactly as on Linux where
    // recursive fs.watch is unavailable. No-op here so nothing throws.
    if (isRemotePath(root)) return;
    // Gate only the root path here; downstream watcher events do not need a
    // per-event check (they all fire inside the gated root).
    await assertAllowedReadPathResolved(root);
    await fsWatcher.addWatchRoot(e.sender, root);
  });

  handle("fs:removeWatchRoot", async (e, root: string): Promise<void> => {
    fsWatcher.removeWatchRoot(e.sender, root);
  });

  // The folders a root's Explorer shows expanded. Only folders inside a root
  // this window already armed (and so gated) are accepted.
  handle("fs:setWatchedDirs", async (e, root: string, dirs: unknown): Promise<string[]> => {
    if (typeof root !== "string" || isRemotePath(root) || !Array.isArray(dirs)) return [];
    const cleaned = dirs.filter((d): d is string => typeof d === "string" && d.length > 0);
    return fsWatcher.setWatchedDirs(e.sender, root, cleaned);
  });

  handle("fs:watchPreviewFile", async (e, path: string): Promise<void> => {
    if (typeof path !== "string" || isRemotePath(path)) return;
    await assertAllowedReadPathResolved(path);
    fsWatcher.watchPreviewFile(e.sender, path);
  });

  handle("fs:unwatchPreviewFile", async (e, path: string): Promise<void> => {
    if (typeof path !== "string" || isRemotePath(path)) return;
    fsWatcher.unwatchPreviewFile(e.sender, path);
  });

  // The renderer is authoritative about which workspaces are open, but the
  // sandbox lives in main. Renderer pushes the cwd list whenever it changes;
  // main treats the list as the source of truth for read-path checks.
  handle("ui:setAllowedRoots", async (_event, roots: unknown): Promise<void> => {
    // This directly sets the fs read-sandbox allowlist, so only the trusted
    // renderer may call it.
    if (!Array.isArray(roots)) return;
    const cleaned = roots.filter((r): r is string => typeof r === "string" && r.length > 0);
    setAllowedRoots(cleaned);
  });

  handle("fs:revealInOS", async (_e, path: string): Promise<void> => {
    // No OS file manager for a path on a remote host — silently ignore.
    if (isRemotePath(path)) return;
    try {
      const stat = await fs.stat(path);
      if (stat.isDirectory()) {
        await shell.openPath(path);
        return;
      }
    } catch {
      // Fall through to showItemInFolder so callers still get the OS-level
      // behavior for missing paths or paths that disappeared between clicks.
    }
    shell.showItemInFolder(path);
  });

  handle("git:status", async (_e, cwd: string): Promise<GitStatus> => {
    const { getGitStatus } = await getGitOps();
    return getGitStatus(cwd);
  });

  // Cheap current-branch read for the workspace rail: HEAD's file when it
  // names a loose branch, one rev-parse otherwise. Detached HEAD reports the
  // short hash; non-repos report null.
  handle("git:currentBranch", async (_e, cwd: string): Promise<string | null> => {
    const { branchFromFiles } = await import("./git-state");
    const fromFiles = typeof cwd === "string" ? await branchFromFiles(cwd).catch(() => null) : null;
    if (fromFiles) return fromFiles;
    const { readGitText } = await import("./git-exec");
    const name = await readGitText(cwd, ["rev-parse", "--abbrev-ref", "HEAD"]);
    if (!name) return null;
    if (name !== "HEAD") return name;
    const short = await readGitText(cwd, ["rev-parse", "--short", "HEAD"]);
    return short || null;
  });

  handle("git:log", async (_e, cwd: string): Promise<GitLog> => {
    const { getGitLog } = await getGitOps();
    return getGitLog(cwd);
  });

  handle("git:diffStats", async (_e, cwd: string): Promise<GitDiffStats> => {
    const { getGitDiffStats } = await getGitOps();
    return getGitDiffStats(cwd);
  });

  // Fingerprints of each checkout's git state, read from files: the renderer
  // runs its git reads only for checkouts whose fingerprint moved.
  handle("git:signatures", async (_e, cwds: unknown): Promise<Record<string, string | null>> => {
    if (!Array.isArray(cwds)) return {};
    const wanted = [...new Set(cwds.filter((cwd): cwd is string => typeof cwd === "string" && cwd.length > 0 && cwd.length <= 16_384))].slice(0, 1_000);
    const { gitStateSignature } = await import("./git-state");
    const entries = await Promise.all(wanted.map(async (cwd) => [cwd, await gitStateSignature(cwd).catch(() => null)] as const));
    return Object.fromEntries(entries);
  });

  // The repositories Source Control may show for a workspace: file reads
  // only, inside the workspace folder and upward from the panes' folders.
  handle("git:sourceRepos", async (_e, workspaceCwd: unknown, paneCwds: unknown, picked: unknown): Promise<SourceRepoScan> => {
    // Only an open workspace folder is scanned.
    if (
      typeof workspaceCwd !== "string" ||
      !isAbsolute(workspaceCwd) ||
      isRemotePath(workspaceCwd) ||
      !isInsideWorkspaceRoot(workspaceCwd)
    ) {
      return { workspaceRepo: null, found: [], panes: {} };
    }
    const cwds = Array.isArray(paneCwds) ? paneCwds.filter((cwd): cwd is string => typeof cwd === "string" && cwd.length <= 16_384) : [];
    const pick = typeof picked === "string" && picked.length <= 16_384 ? picked : null;
    const { sourceRepoScan } = await import("./source-repos");
    return sourceRepoScan(workspaceCwd, cwds, pick);
  });

  handle("git:laneChanges", async (_e, cwds: unknown): Promise<Record<string, LaneChanges>> => {
    if (!Array.isArray(cwds)) return {};
    const wanted = cwds.filter((cwd): cwd is string => typeof cwd === "string" && cwd.length > 0 && cwd.length <= 16_384);
    const { readLaneChanges } = await import("./git-lanes");
    return readLaneChanges(wanted, reviewBaseDeps);
  });

  handle("git:laneCollisions", async (_e, cwds: unknown) => {
    if (!Array.isArray(cwds)) return {};
    const wanted = cwds.filter((cwd): cwd is string => typeof cwd === "string" && cwd.length > 0 && cwd.length <= 16_384);
    const { readLaneCollisions } = await import("./git-lane-collisions");
    return readLaneCollisions(wanted);
  });

  handle("github:status", async (_e, request: unknown): Promise<GitHubWorkspaceStatus> => {
    const candidate =
      request && typeof request === "object" && !Array.isArray(request)
        ? (request as { cwd?: unknown; refresh?: unknown })
        : null;
    const cwd = candidate?.cwd;
    if (typeof cwd !== "string" || !cwd.trim() || cwd.length > 16_384) {
      return {
        kind: "error",
        message: "GitHub status requires a valid local workspace.",
      };
    }
    if (isRemotePath(cwd)) {
      return {
        kind: "unavailable",
        message: "GitHub status is currently available for local workspaces only.",
      };
    }
    const { readCachedGitHubWorkspaceStatus } = await getGitHubCli();
    // Only a read the user asked for bypasses the cache; the renderer's
    // background reads ride it. See GitHubSection.tsx for which is which.
    return readCachedGitHubWorkspaceStatus(cwd, {
      refresh: candidate?.refresh === true,
    });
  });

  handle(
    "github:workQueue",
    async (_e, request?: unknown): Promise<GitHubWorkQueueStatus> => {
      if (!request || typeof request !== "object" || Array.isArray(request)) {
        return {
          kind: "error",
          message: "The GitHub work queue requires an active workspace.",
        };
      }
      const candidate = request as {
        sourceWorkspaceId?: unknown;
        refresh?: unknown;
      };
      const sourceWorkspaceId =
        typeof candidate.sourceWorkspaceId === "string"
          ? candidate.sourceWorkspaceId.trim()
          : "";
      if (!sourceWorkspaceId || sourceWorkspaceId.length > 256) {
        return {
          kind: "error",
          message: "The GitHub work queue requires a valid active workspace.",
        };
      }
      const queue = await import("./github-work-queue");
      // Only this workspace's list is being refreshed, so only its scope is
      // dropped — clearing every scope made one panel's refresh cost every
      // other cached workspace (and the phone's aggregate) a full `gh` rescan.
      if (candidate.refresh === true) {
        queue.invalidateGitHubWorkQueueCacheForScope(sourceWorkspaceId);
      }
      return queue.readGitHubWorkQueue(undefined, { sourceWorkspaceId });
    },
  );

  handle(
    "github:pullRequestDetails",
    async (
      _e,
      request?: unknown,
    ): Promise<GitHubPullRequestDetails> => {
      const candidate =
        request && typeof request === "object" && !Array.isArray(request)
          ? (request as { cwd?: unknown; pullRequestNumber?: unknown })
          : null;
      const cwd = candidate?.cwd;
      const pullRequestNumber = candidate?.pullRequestNumber;
      if (typeof cwd !== "string" || !cwd.trim() || cwd.length > 16_384) {
        throw new Error("Pull request details require a valid local workspace.");
      }
      if (isRemotePath(cwd)) {
        throw new Error(
          "Pull request details are currently available for local workspaces only.",
        );
      }
      if (
        !Number.isSafeInteger(pullRequestNumber) ||
        (pullRequestNumber as number) < 1
      ) {
        throw new Error("Pull request details require a valid pull request number.");
      }
      const github = await getGitHubCli();
      const adapter = github.createGitHubCliAdapter();
      if (!adapter.getPullRequestDetails) {
        throw new Error("This Codara build cannot load pull request details.");
      }
      const repository = await adapter.resolveRepository(cwd);
      return adapter.getPullRequestDetails(
        cwd,
        repository,
        pullRequestNumber as number,
      );
    },
  );

  handle(
    "github:shareDraft",
    async (_e, request: { cwd?: unknown } | null) => {
      const cwd = request?.cwd;
      if (typeof cwd !== "string" || !cwd.trim() || cwd.length > 16_384) {
        throw new Error("Drafting a share requires a valid local workspace.");
      }
      if (isRemotePath(cwd)) {
        throw new Error("Sharing for review is currently available for local workspaces only.");
      }
      const { draftGitHubShare } = await getGitHubShare();
      return draftGitHubShare(cwd);
    },
  );
  handle(
    "github:share",
    async (_e, request: { cwd?: unknown; input?: unknown } | null) => {
      const cwd = request?.cwd;
      if (typeof cwd !== "string" || !cwd.trim() || cwd.length > 16_384) {
        throw new Error("Sharing for review requires a valid local workspace.");
      }
      if (isRemotePath(cwd)) {
        throw new Error("Sharing for review is currently available for local workspaces only.");
      }
      const { shareGitHubWorktree } = await getGitHubShare();
      return shareGitHubWorktree(cwd, request?.input);
    },
  );
  // "Split into commits": plan is read-only (model call over the diff);
  // execute mutates the repo but only through file-level add+commit, gated by
  // the shared plan validator. Local workspaces only, like share.
  handle(
    "git:splitPlan",
    async (_e, request: { cwd?: unknown } | null) => {
      const cwd = request?.cwd;
      if (typeof cwd !== "string" || !cwd.trim() || cwd.length > 16_384) {
        throw new Error("Splitting commits requires a valid local workspace.");
      }
      if (isRemotePath(cwd)) {
        throw new Error("Splitting commits is currently available for local workspaces only.");
      }
      const { planSplitCommits } = await getGitSplit();
      return planSplitCommits(cwd);
    },
  );
  handle(
    "git:splitExecute",
    async (_e, request: { cwd?: unknown; groups?: unknown } | null) => {
      const cwd = request?.cwd;
      if (typeof cwd !== "string" || !cwd.trim() || cwd.length > 16_384) {
        throw new Error("Splitting commits requires a valid local workspace.");
      }
      if (isRemotePath(cwd)) {
        throw new Error("Splitting commits is currently available for local workspaces only.");
      }
      if (!Array.isArray(request?.groups)) {
        throw new Error("A reviewed split plan is required.");
      }
      const { executeSplitCommits } = await getGitSplit();
      return executeSplitCommits(cwd, request.groups as never);
    },
  );
  handle(
    "github:markReady",
    async (
      _e,
      request: { cwd?: unknown; input?: GitHubMarkReadyInput } | null,
    ): Promise<GitHubMarkReadyResult> => {
      const cwd = request?.cwd;
      if (typeof cwd !== "string" || !cwd.trim() || cwd.length > 16_384) {
        throw new Error("Marking a GitHub pull request ready requires a valid local workspace.");
      }
      if (isRemotePath(cwd)) {
        throw new Error(
          "Marking pull requests ready is currently available for local workspaces only.",
        );
      }
      const { markGitHubPullRequestReady } = await getGitHubReady();
      return markGitHubPullRequestReady(cwd, request?.input);
    },
  );
  handle(
    "github:merge",
    async (
      _e,
      request: { cwd?: unknown; input?: GitHubMergeInput } | null,
    ): Promise<GitHubMergeResult> => {
      const cwd = request?.cwd;
      if (typeof cwd !== "string" || !cwd.trim() || cwd.length > 16_384) {
        throw new Error("GitHub merge requires a valid local workspace.");
      }
      if (isRemotePath(cwd)) {
        throw new Error(
          "Merging pull requests is currently available for local workspaces only.",
        );
      }
      const { mergeGitHubPullRequest } = await getGitHubMerge();
      return mergeGitHubPullRequest(cwd, request?.input);
    },
  );
  handle(
    "github:startIssue",
    async (
      _e,
      input: StartGitHubIssueInput,
    ): Promise<StartGitHubIssueResult> => {
      const { startGitHubIssueWorkspace } = await import("./github-issue-workspace");
      return startGitHubIssueWorkspace(input);
    },
  );
  handle(
    "github:startPullRequest",
    async (
      _e,
      input: StartGitHubPullRequestInput,
    ): Promise<StartGitHubPullRequestResult> => {
      const { startGitHubPullRequestWorkspace } = await import(
        "./github-pull-request-workspace"
      );
      return startGitHubPullRequestWorkspace(input);
    },
  );

  handle(
    "git:diff",
    async (
      _e,
      input: { cwd: string; path: string; staged: boolean; untracked: boolean },
    ): Promise<GitDiff> => {
      const { getGitDiff } = await getGitOps();
      return getGitDiff(input.cwd, input.path, {
        staged: input.staged,
        untracked: input.untracked,
      });
    },
  );

  handle(
    "git:stage",
    async (_e, input: { cwd: string; paths: string[] }): Promise<GitOpResult> => {
      const { stageFiles } = await getGitOps();
      return stageFiles(input.cwd, input.paths);
    },
  );

  handle(
    "git:unstage",
    async (_e, input: { cwd: string; paths: string[] }): Promise<GitOpResult> => {
      const { unstageFiles } = await getGitOps();
      return unstageFiles(input.cwd, input.paths);
    },
  );

  handle("git:stageAll", async (_e, cwd: string): Promise<GitOpResult> => {
    const { stageAll } = await getGitOps();
    return stageAll(cwd);
  });

  handle("git:unstageAll", async (_e, cwd: string): Promise<GitOpResult> => {
    const { unstageAll } = await getGitOps();
    return unstageAll(cwd);
  });

  handle(
    "git:discard",
    async (_e, input: { cwd: string; files: GitFileChange[] }): Promise<GitOpResult> => {
      const { discardChanges } = await getGitOps();
      return discardChanges(input.cwd, input.files);
    },
  );

  handle(
    "git:discardFolder",
    async (_e, input: { cwd: string; dir: string; files: string[] }): Promise<GitOpResult> => {
      const { discardNewFolder } = await getGitOps();
      return discardNewFolder(input.cwd, input.dir, input.files);
    },
  );

  handle(
    "git:commit",
    async (
      _e,
      input: { cwd: string; message: string; amend?: boolean },
    ): Promise<GitOpResult> => {
      const { commitChanges } = await getGitOps();
      return commitChanges(input.cwd, input.message, { amend: input.amend });
    },
  );

  handle("git:generateCommitMessage", async (_e, cwd: string): Promise<GitCommitMessageResult> => {
    const { generateCommitMessage } = await getGitCommitMessage();
    return generateCommitMessage(cwd);
  });

  handle("git:push", async (_e, cwd: string): Promise<GitOpResult> => {
    const { push } = await getGitOps();
    return push(cwd);
  });

  handle("git:pull", async (_e, cwd: string): Promise<GitOpResult> => {
    const { pull } = await getGitOps();
    return pull(cwd);
  });

  handle("git:fetch", async (_e, cwd: string): Promise<GitOpResult> => {
    const { fetchRemote } = await getGitOps();
    return fetchRemote(cwd);
  });

  handle("git:undoLastCommit", async (_e, cwd: string): Promise<GitOpResult> => {
    const { undoLastCommit } = await getGitOps();
    return undoLastCommit(cwd);
  });

  handle(
    "git:checkout",
    async (_e, input: { cwd: string; ref: string }): Promise<GitOpResult> => {
      const { checkoutRef } = await getGitOps();
      return checkoutRef(input.cwd, input.ref);
    },
  );

  handle(
    "git:revert",
    async (_e, input: { cwd: string; hash: string }): Promise<GitOpResult> => {
      const { revertCommit } = await getGitOps();
      return revertCommit(input.cwd, input.hash);
    },
  );

  handle("git:init", async (_e, cwd: string): Promise<GitOpResult> => {
    const { initRepo } = await getGitOps();
    return initRepo(cwd);
  });

  // ── Branches ──────────────────────────────────────────────────────────────
  handle("git:branches", async (_e, cwd: string): Promise<GitBranchList> => {
    const { listBranches } = await getGitBranches();
    return listBranches(cwd);
  });

  handle(
    "git:checkoutBranch",
    async (_e, input: { cwd: string; name: string }): Promise<GitOpResult> => {
      const { checkoutBranch } = await getGitBranches();
      return checkoutBranch(input.cwd, input.name);
    },
  );

  handle(
    "git:createBranch",
    async (
      _e,
      input: { cwd: string; name: string; checkout?: boolean; startPoint?: string },
    ): Promise<GitOpResult> => {
      const { createBranch } = await getGitBranches();
      return createBranch(input.cwd, input.name, {
        checkout: input.checkout,
        startPoint: input.startPoint,
      });
    },
  );

  handle(
    "git:renameBranch",
    async (_e, input: { cwd: string; oldName: string; newName: string }): Promise<GitOpResult> => {
      const { renameBranch } = await getGitBranches();
      return renameBranch(input.cwd, input.oldName, input.newName);
    },
  );

  handle(
    "git:deleteBranch",
    async (_e, input: { cwd: string; name: string; force?: boolean }): Promise<GitOpResult> => {
      const { deleteBranch } = await getGitBranches();
      return deleteBranch(input.cwd, input.name, { force: input.force });
    },
  );

  handle(
    "git:mergeBranch",
    async (_e, input: { cwd: string; name: string }): Promise<GitOpResult> => {
      const { mergeBranch } = await getGitBranches();
      return mergeBranch(input.cwd, input.name);
    },
  );

  // ── Copy-branch worktrees ───────────────────────────────────────────────────
  handle(
    "git:createCopyWorktree",
    async (
      _e,
      input: {
        repoCwd: string;
        // Exactly one of these: check an existing branch out, or create a new
        // user-named branch off the repo's default branch.
        checkoutBranch?: string;
        checkoutIsRemote?: boolean;
        newBranch?: string;
      },
    ): Promise<GitCopyWorktreeResult> => {
      const { createRailWorktree, managedWorktreesRoot } = await getGitWorktrees();
      // Folders rows still name are not handed out again; without the rows,
      // nothing is made.
      const result = await createRailWorktree(
        { ...input, worktreesRoot: managedWorktreesRoot(codaraHome(), input.repoCwd) },
        loadState,
      );
      if (result.ok) {
        // The new branch is a shared ref — refresh the source repo's panel.
        const { invalidateGitCache } = await getGitOps();
        invalidateGitCache(input.repoCwd);
        void import("./claude-pretrust")
          .then(({ pretrustClaudeWorktree }) =>
            pretrustClaudeWorktree(result.path, input.repoCwd, { branch: input.checkoutBranch ?? null }),
          )
          .catch(() => undefined);
      }
      return result;
    },
  );

  handle(
    "git:removeCopyWorktree",
    async (
      _e,
      input: {
        repoCwd: string;
        worktreePath: string;
        branch: string;
        force?: boolean;
        deleteBranch?: boolean;
      },
    ): Promise<GitRemoveWorktreeResult> => {
      const { removeCopyWorktree } = await getGitWorktrees();
      const result = await removeCopyWorktree(input, {
        // A shell or agent pane whose cwd is the worktree holds the directory
        // open on Windows (EBUSY). Only kill those PTYs once a lock actually
        // blocks the removal — so an unrelated refusal (e.g. a dirty worktree)
        // never needlessly destroys the user's terminals.
        onBusy: () => {
          pty.disposeUnderCwd(input.worktreePath);
        },
      });
      const { invalidateGitCache } = await getGitOps();
      invalidateGitCache(input.repoCwd);
      return result;
    },
  );

  // ── Stash ───────────────────────────────────────────────────────────────────
  handle("git:stashes", async (_e, cwd: string): Promise<GitStashList> => {
    const { listStashes } = await getGitStash();
    return listStashes(cwd);
  });

  handle(
    "git:stashSave",
    async (
      _e,
      input: { cwd: string; message?: string; includeUntracked?: boolean },
    ): Promise<GitOpResult> => {
      const { saveStash } = await getGitStash();
      return saveStash(input.cwd, {
        message: input.message,
        includeUntracked: input.includeUntracked,
      });
    },
  );

  handle(
    "git:stashApply",
    async (_e, input: { cwd: string; ref: string }): Promise<GitOpResult> => {
      const { applyStash } = await getGitStash();
      return applyStash(input.cwd, input.ref);
    },
  );

  handle(
    "git:stashPop",
    async (_e, input: { cwd: string; ref: string }): Promise<GitOpResult> => {
      const { popStash } = await getGitStash();
      return popStash(input.cwd, input.ref);
    },
  );

  handle(
    "git:stashDrop",
    async (_e, input: { cwd: string; ref: string }): Promise<GitOpResult> => {
      const { dropStash } = await getGitStash();
      return dropStash(input.cwd, input.ref);
    },
  );

  // ── Commit inspection ────────────────────────────────────────────────────────
  handle(
    "git:commitDetail",
    async (_e, input: { cwd: string; hash: string }): Promise<GitCommitDetailResult> => {
      const { getCommitDetail } = await getGitInspect();
      return getCommitDetail(input.cwd, input.hash);
    },
  );

  handle(
    "git:commitFileDiff",
    async (_e, input: { cwd: string; hash: string; path: string }): Promise<GitDiff> => {
      const { getCommitFileDiff } = await getGitInspect();
      return getCommitFileDiff(input.cwd, input.hash, input.path);
    },
  );

  // ── Partial staging + conflict resolution ─────────────────────────────────────
  handle(
    "git:applyPatch",
    async (
      _e,
      input: { cwd: string; patch: string; cached: boolean; reverse: boolean },
    ): Promise<GitOpResult> => {
      const { applyPatch } = await getGitApply();
      return applyPatch(input.cwd, input.patch, {
        cached: input.cached,
        reverse: input.reverse,
      });
    },
  );

  handle(
    "git:resolveConflict",
    async (
      _e,
      input: { cwd: string; path: string; side: GitConflictSide },
    ): Promise<GitOpResult> => {
      const { resolveConflict } = await getGitApply();
      return resolveConflict(input.cwd, input.path, input.side);
    },
  );

  handle("orchestration:createRun", async (_e, input: CreateRunInput): Promise<RunState> => {
    assertLocalWorkspace(input.cwd, "Managed chat");
    const { createRun } = await getRunStore();
    return createRun(input);
  });

  handle("orchestration:getRun", async (_e, runId: string): Promise<RunState | null> => {
    const { getRun } = await getRunStore();
    return getRun(runId);
  });

  handle(
    "orchestration:readWorkerPrompt",
    async (_e, input: { runId: string; attemptId: string }): Promise<string> => {
      if (!input || typeof input.runId !== "string" || typeof input.attemptId !== "string") {
        throw new Error("Invalid worker prompt request.");
      }
      const { readWorkerAttemptPrompt } = await getRunStore();
      return readWorkerAttemptPrompt(input.runId, input.attemptId);
    },
  );

  handle(
    "orchestration:readWorkerLog",
    async (
      _e,
      input: { runId: string; attemptId: string },
    ): Promise<{ text: string; truncated: boolean } | null> => {
      if (!input || typeof input.runId !== "string" || typeof input.attemptId !== "string") {
        throw new Error("Invalid worker log request.");
      }
      const { readWorkerAttemptLog } = await getRunStore();
      return readWorkerAttemptLog(input.runId, input.attemptId);
    },
  );

  handle(
    "orchestration:readWorkerFeed",
    async (_e, input: { runId: string; attemptId: string }): Promise<WorkerFeedSnapshot> => {
      if (!input || typeof input.runId !== "string" || typeof input.attemptId !== "string") {
        throw new Error("Invalid worker feed request.");
      }
      const { readWorkerAttemptFeed } = await getRunStore();
      return readWorkerAttemptFeed(input.runId, input.attemptId);
    },
  );

  handle("orchestration:readWorkerActivity", async (_e, runId: unknown): Promise<WorkerActivity[]> => {
    if (typeof runId !== "string" || !runId || runId.length > 200) throw new Error("Invalid worker activity request.");
    const { readRunWorkerActivity } = await getRunStore();
    return readRunWorkerActivity(runId);
  });

  handle(
    "orchestration:messageWorker",
    async (
      _e,
      input: { runId: string; attemptId: string; text: string },
    ): Promise<{ delivered: boolean }> => {
      if (
        !input ||
        typeof input.runId !== "string" ||
        typeof input.attemptId !== "string" ||
        typeof input.text !== "string" ||
        input.text.length > 64_000
      ) {
        throw new Error("Invalid worker message.");
      }
      const { messageWorkerAttempt } = await getRunStore();
      return messageWorkerAttempt(input.runId, input.attemptId, input.text);
    },
  );

  handle(
    "orchestration:stopWorkerAttempt",
    async (_e, input: { runId: string; attemptId: string }): Promise<RunState> => {
      if (!input || typeof input.runId !== "string" || typeof input.attemptId !== "string") {
        throw new Error("Invalid worker stop request.");
      }
      const { stopWorkerAttempt } = await getRunStore();
      return stopWorkerAttempt(input.runId, input.attemptId);
    },
  );

  handle(
    "orchestration:retryWorkerTask",
    async (_e, input: { runId: string; workerTaskId: string }): Promise<RunState> => {
      if (!input || typeof input.runId !== "string" || typeof input.workerTaskId !== "string") {
        throw new Error("Invalid worker retry request.");
      }
      const { retryWorkerTask } = await getRunStore();
      return retryWorkerTask(input.runId, input.workerTaskId);
    },
  );

  handle(
    "orchestration:getLiveActivity",
    async (_e, workspaceId: string): Promise<LiveWorkerActivity[]> => {
      if (typeof workspaceId !== "string") return [];
      const { liveWorkerActivity } = await getRunStore();
      return liveWorkerActivity(workspaceId);
    },
  );

  handle("orchestration:listRuns", async (_e, workspaceId?: string): Promise<RunState[]> => {
    const { listRuns } = await getRunStore();
    return listRuns(workspaceId);
  });

  handle("orchestration:listRunSummaries", async (_e, workspaceId?: string): Promise<RunState[]> => {
    const { listRunSummaries } = await getRunStore();
    return listRunSummaries(workspaceId);
  });

  handle("orchestration:listEvents", async (_e, runId: string): Promise<SparkEvent[]> => {
    return listEvents(runId);
  });



  handle("orchestration:startAutopilot", async (_e, input: StartAutopilotInput): Promise<RunState> => {
    assertLocalWorkspace(input.cwd, "Automations and autopilot");
    const { startAutopilot } = await getRunStore();
    // initialNoteTypedByUser arrives only from the chat composer's first send
    // (OrchestrationSidebar.tsx startChat); selections, plans and imports
    // never carry it.
    return startAutopilot(input);
  });



  handle("orchestration:forcePauseRun", async (_e, runId: string): Promise<RunState> => {
    const { forcePauseRun } = await getRunStore();
    return forcePauseRun(runId);
  });

  handle(
    "orchestration:stopAndUndoPending",
    async (_e, runId: string): Promise<UndoToCheckpointResult> => {
      const { stopAndUndoPending } = await getRunStore();
      return stopAndUndoPending(runId);
    },
  );

  handle("orchestration:resumeRun", async (_e, input: ResumeRunInput): Promise<RunState> => {
    const { resumeRun } = await getRunStore();
    return resumeRun(input);
  });

  handle("orchestration:addRunMessage", async (_e, input: AddRunMessageInput): Promise<RunState> => {
    const { addRunMessage } = await getRunStore();
    // typedByUser arrives only from the chat composer (ChatComposer.tsx).
    return addRunMessage(input);
  });

  handle(
    "orchestration:cancelQueuedMessage",
    async (_e, input: CancelQueuedMessageInput): Promise<CancelQueuedMessageResult> => {
      const { cancelQueuedMessage } = await getRunStore();
      return cancelQueuedMessage(input);
    },
  );

  handle(
    "orchestration:deliverQueuedMessagesNow",
    async (_e, runId: string): Promise<RunState> => {
      const { deliverQueuedMessagesNow } = await getRunStore();
      return deliverQueuedMessagesNow(runId);
    },
  );

  handle(
    "orchestration:answerRunQuestion",
    async (_e, input: AnswerRunQuestionInput): Promise<RunState> => {
      const { answerRunQuestion } = await getRunStore();
      return answerRunQuestion(input);
    },
  );

  handle(
    "orchestration:undoToCheckpoint",
    async (_e, input: UndoToCheckpointInput): Promise<UndoToCheckpointResult> => {
      const { undoToCheckpoint } = await getRunStore();
      return undoToCheckpoint(input);
    },
  );


  handle("orchestration:markRunSeen", async (_e, input: MarkRunSeenInput): Promise<RunState> => {
    const { markRunSeen } = await getRunStore();
    return markRunSeen(input);
  });

  handle("orchestration:renameRun", async (_e, input: RenameRunInput): Promise<RunState> => {
    const { renameRun } = await getRunStore();
    return renameRun(input);
  });

  handle(
    "orchestration:updateWhiteboard",
    async (_e, input: UpdateCoraWhiteboardInput): Promise<RunState> => {
      const { updateCoraWhiteboard } = await getRunStore();
      return updateCoraWhiteboard(input);
    },
  );

  handle(
    "orchestration:updateChatBackend",
    async (_e, input: UpdateChatBackendInput): Promise<RunState> => {
      const { updateChatBackend } = await getRunStore();
      return updateChatBackend(input);
    },
  );

  handle("orchestration:createStep", async (_e, input: CreateStepInput): Promise<RunState> => {
    const { createStep } = await getRunStore();
    return createStep(input);
  });


  handle("orchestration:createWorkerTask", async (_e, input: CreateWorkerTaskInput): Promise<RunState> => {
    const { createWorkerTask } = await getRunStore();
    return createWorkerTask(input);
  });


  handle("orchestration:prepareWorkerTask", async (_e, input: PrepareWorkerTaskInput) => {
    const { prepareWorkerTask } = await getRunStore();
    return prepareWorkerTask(input);
  });

  handle("orchestration:launchWorkerAttempt", async (_e, input: LaunchWorkerAttemptInput): Promise<RunState> => {
    const { launchWorkerAttempt } = await getRunStore();
    return launchWorkerAttempt(input);
  });

  handle("orchestration:readWorkerReport", async (_e, path: string) => {
    // The renderer only ever passes an attempt's recorded finalReportPath,
    // which lives under the runs root. Gating it keeps this from doubling as an
    // arbitrary-path existence oracle, and matches the confinement its sibling
    // orchestration:readWorkerPrompt already enforces internally.
    await assertAllowedReadPathResolved(path);
    const { readWorkerReport } = await getRunStore();
    return readWorkerReport(path);
  });

  handle("orchestration:deleteRun", async (_e, runId: unknown, options?: { refuseLive?: unknown }): Promise<void> => {
    // The id names a folder under runs/ that is removed whole.
    if (typeof runId !== "string" || !RUN_ID_SHAPE.test(runId)) throw new Error("Not a run id.");
    const { deleteRun } = await getRunStore();
    await deleteRun(runId, { refuseLive: options?.refuseLive === true });
  });

  // ── Cora Board ──────────────────────────────────────────────────────────
  // Thin IPC over the per-chat board on RunState.board (run-store). Two
  // reads-and-writes plus a push: the board is also written by Cora over the
  // agent socket and by the one-time legacy adoption, so the renderer cannot
  // assume its own writes are the only ones and subscribes to "board:changed"
  // for everything else. The read also triggers legacy adoption (see
  // run-store.getRunBoard), which is why opening the surface goes through it.
  handle("board:get", async (_e, runId: string): Promise<RunBoard> => {
    if (typeof runId !== "string" || !runId.trim()) {
      throw new Error("board:get requires a runId");
    }
    const { getRunBoard } = await getRunStore();
    return getRunBoard(runId.trim());
  });

  // A stale baseRevision resolves with ok:false plus the current board rather
  // than throwing — losing a race with Cora is an ordinary outcome the
  // renderer rebases on, not an error to surface.
  handle(
    "board:update",
    async (
      _e,
      input: RunBoardUpdateInput & { workspaceCwd?: string },
    ): Promise<RunBoardUpdateResult> => {
      if (!input || typeof input.runId !== "string" || !input.runId.trim()) {
        throw new Error("board:update requires a runId");
      }
      const { updateRunBoard } = await getRunStore();
      return updateRunBoard(input);
    },
  );

  // Push accepted board writes at every window. Board commits ride the
  // orchestration event bus (run.board_updated / run.board_nudged), so the
  // push is derived from it rather than a second listener registry. Load
  // run-store lazily only when a board event actually fires so boot does not
  // eagerly pull in run-store during IPC registration.
  subscribeToEvents((event) => {
    if (!event.runId) return;
    if (event.type !== "run.board_updated" && event.type !== "run.board_nudged") return;
    const runId = event.runId;
    void getRunStore()
      .then(({ getRun }) => getRun(runId))
      .then((run) => {
        if (!run?.board) return;
        for (const win of BrowserWindow.getAllWindows()) {
          if (win.webContents.isDestroyed()) continue;
          win.webContents.send("board:changed", { runId, board: run.board });
        }
      })
      .catch((err: unknown) => console.warn("[board] change push failed:", err));
  });

  // ── Scheduler ───────────────────────────────────────────────────────────
  // Thin IPC over the scheduler registry stub (scheduler.ts). Cron firing is
  // stubbed for the scaffold; these channels manage the job registry and let
  // the renderer trigger a job immediately via runNow.
  handle("scheduler:list", async (): Promise<ScheduledJob[]> => {
    const { listJobs } = await getScheduler();
    return listJobs();
  });

  handle(
    "scheduler:create",
    async (_e, input: CreateScheduledJobInput): Promise<ScheduledJob> => {
      const { createJob } = await getScheduler();
      return createJob(input);
    },
  );

  handle("scheduler:delete", async (_e, id: string): Promise<void> => {
    const { deleteJob } = await getScheduler();
    await deleteJob(id);
  });

  handle(
    "scheduler:setEnabled",
    async (_e, input: { id: string; enabled: boolean }): Promise<ScheduledJob> => {
      const { setEnabled } = await getScheduler();
      return setEnabled(input.id, input.enabled);
    },
  );

  handle("scheduler:runNow", async (_e, id: string): Promise<RunState> => {
    const { runJobNow } = await getScheduler();
    return runJobNow(id);
  });

  // Edit an automation's definition (name / trigger / input / loop / prompt).
  handle(
    "scheduler:update",
    async (_e, input: UpdateScheduledJobInput): Promise<ScheduledJob> => {
      const { updateJob } = await getScheduler();
      return updateJob(input);
    },
  );

  // Remove one recorded pass from an automation's history (live pass refused).
  handle(
    "scheduler:deleteHistoryEntry",
    async (
      _e,
      input: { jobId: string; runId: string; startedAt: string },
    ): Promise<ScheduledJob | undefined> => {
      const { deleteHistoryEntry } = await getScheduler();
      return deleteHistoryEntry(input.jobId, input.runId, input.startedAt);
    },
  );

  // Pause an automation's loop (trigger stays armed).
  handle("scheduler:pause", async (_e, id: string): Promise<ScheduledJob | undefined> => {
    const { pauseJob } = await getScheduler();
    return pauseJob(id);
  });

  // Resume a paused loop.
  handle("scheduler:resume", async (_e, id: string): Promise<ScheduledJob | undefined> => {
    const { resumeJob } = await getScheduler();
    return resumeJob(id);
  });

  // Stop an automation's loop now (finalize + force-pause the live run).
  handle("scheduler:stop", async (_e, id: string): Promise<ScheduledJob | undefined> => {
    const { stopJob } = await getScheduler();
    return stopJob(id);
  });

  // Resolve an automation + its live worker run for the Hub detail pane.
  handle("scheduler:getDetail", async (_e, id: string): Promise<AutomationDetail | null> => {
    const { getDetail } = await getScheduler();
    return getDetail(id);
  });

  // Looms v3: run ONE step node standalone (the editor's "Run step" console).
  // Same executor the pass engine uses, so the console shows exactly what a
  // pass would record. Never rejects: failures come back as ok:false results.
  handle("automations:testStep", async (_e, input: TestStepInput): Promise<LoomStepResult> => {
    const { executeStep, sampleStepVars } = await import("./orchestration/loom-steps");
    const nodeOutputs = input.nodeOutputs ?? {};
    return executeStep(input.node, {
      cwd: input.cwd,
      vars: sampleStepVars(input.vars?.name ?? "automation", input.vars),
      nodeOutputs,
      incoming: Object.values(nodeOutputs),
      env: { SPARK_NODE_ID: input.node.id, SPARK_STEP_TEST: "1" },
    });
  });

  // The editor's "Test check": run an automation's precheck once, exactly as
  // the loop driver would before a pass. Never rejects.
  handle(
    "automations:testPrecheck",
    async (_e, input: TestPrecheckInput): Promise<AutomationPrecheckResult> => {
      const { normalizeAutomationPrecheck } = await import("@shared/automation-catchup");
      const precheck = normalizeAutomationPrecheck(input?.precheck);
      if (!precheck) {
        return { passed: false, exitCode: null, timedOut: false, durationMs: 0, outputTail: "", error: "no command" };
      }
      // A missing or relative folder is the runner's to report, in its words.
      const cwd = typeof input.cwd === "string" ? input.cwd : "";
      const { runAutomationPrecheck } = await import("./orchestration/automation-precheck");
      return runAutomationPrecheck(precheck, { cwd, env: { CODARA_AUTOMATION_PRECHECK: "1" } });
    },
  );

  // The euro rate behind the Automations money display (ECB, cached daily).
  handle("money:rate", async (): Promise<MoneyRate> => {
    const { refreshFxRate } = await import("./fx-rate");
    return refreshFxRate(codaraHome());
  });

  // Looms v2: live direct-worker inventory for the Hub's Workers sub-tab.
  handle("automations:listActiveWorkers", async (): Promise<AutomationWorkerInfo[]> => {
    const { listActiveAutomationWorkers } = await import("./orchestration/direct-worker");
    return listActiveAutomationWorkers();
  });

  // Workflows: the hub's saved workflows, run form and progress tree. Running
  // from here is the user acting, so there is no consent card.
  handle("workflows:list", async (_e, cwd?: string): Promise<SavedWorkflowSummary[]> => {
    const { listWorkflows } = await import("./orchestration/workflow-driver");
    return listWorkflows(cwd || undefined);
  });
  handle("workflows:get", async (_e, input: { ref: string; cwd?: string }): Promise<SavedWorkflow | null> => {
    const { getWorkflow } = await import("./orchestration/workflow-driver");
    return getWorkflow(input.ref, input.cwd || undefined);
  });
  handle(
    "workflows:check",
    async (
      _e,
      input: { workflow?: string; source?: string; args?: unknown; caps?: Partial<WorkflowCaps>; cwd?: string },
    ): Promise<WorkflowCheckResult> => {
      const { checkWorkflow } = await import("./orchestration/workflow-driver");
      return checkWorkflow(input);
    },
  );
  handle("workflows:start", async (_e, input: StartWorkflowRunInput): Promise<RunState> => {
    const { startWorkflowRun } = await import("./orchestration/workflow-driver");
    return startWorkflowRun(input);
  });
  handle("workflows:status", async (_e, runId: string): Promise<WorkflowRunStatus> => {
    const { workflowRunStatus } = await import("./orchestration/workflow-driver");
    return workflowRunStatus(runId, { includeResult: true });
  });
  handle("workflows:listRuns", async (_e, workspaceId?: string): Promise<RunState[]> => {
    const { listWorkflowRuns } = await import("./orchestration/workflow-driver");
    return listWorkflowRuns(workspaceId || undefined);
  });
  handle("workflows:stop", async (_e, runId: string): Promise<void> => {
    const { stopWorkflowRun } = await import("./orchestration/workflow-driver");
    await stopWorkflowRun(runId, "Stopped by the user");
  });
  handle(
    "workflows:resume",
    async (_e, input: { runId: string; useLatestScript?: boolean }): Promise<void> => {
      const { resumeWorkflowRun } = await import("./orchestration/workflow-driver");
      await resumeWorkflowRun(input.runId, { useLatestScript: input.useLatestScript === true });
    },
  );
  handle("workflows:cancel", async (_e, runId: string): Promise<void> => {
    const { cancelWorkflowRun } = await import("./orchestration/workflow-driver");
    await cancelWorkflowRun(runId, "Cancelled by the user");
  });
  handle("workflows:skip", async (_e, input: { runId: string; seq: number }): Promise<boolean> => {
    const { skipWorkflowCall } = await import("./orchestration/workflow-driver");
    return skipWorkflowCall(input.runId, input.seq);
  });
  handle(
    "workflows:save",
    async (
      _e,
      input: { sourceText: string; scope: "user" | "project"; cwd?: string; overwrite?: boolean },
    ): Promise<SavedWorkflowSummary> => {
      const { saveWorkflow } = await import("./orchestration/workflow-driver");
      return saveWorkflow(input);
    },
  );
  handle("workflows:delete", async (_e, input: { ref: string; cwd?: string }): Promise<boolean> => {
    const { deleteWorkflow } = await import("./orchestration/workflow-driver");
    return deleteWorkflow(input.ref, input.cwd || undefined);
  });

  handle(
    "pty:spawn",
    async (
      e,
      args: {
        id: string;
        shell: ShellInfo;
        cwd: string;
        cols: number;
        rows: number;
        env?: Record<string, string>;
        startupCommand?: string;
        nativeCodexProfileId?: string;
        nativeClaudeProfileId?: string;
        nativeGrokProfileId?: string;
        mirror?: boolean;
        preserveSizeOnAttach?: boolean;
      },
    ) => {
      // Spawning a pty starts a real OS process; only the trusted renderer may.
      let projectPolicyMode: ProjectPolicyMode | undefined;
      if (
        parseManualAgentStartupCommand(args.startupCommand) ||
        startupCommandRunsUserAgent(args.startupCommand)
      ) {
        // Security boundary: trust for a managed agent autorun comes only from
        // the persisted workspace origin loaded in main. The renderer supplies
        // a process cwd, never a policy label, and cannot mark an imported pull
        // request trusted. Plain shells skip this read and remain available.
        const state = await loadState();
        projectPolicyMode = await workspaceProjectPolicyModeForTerminalCwd(
          args.cwd,
          state.workspaces,
        );
      }
      return pty.spawn({
        id: args.id,
        shell: args.shell,
        cwd: args.cwd,
        cols: args.cols,
        rows: args.rows,
        env: args.env,
        startupCommand: args.startupCommand,
        projectPolicyMode,
        nativeCodexProfileId: args.nativeCodexProfileId,
        nativeClaudeProfileId: args.nativeClaudeProfileId,
        nativeGrokProfileId: args.nativeGrokProfileId,
        mirror: args.mirror,
        preserveSizeOnAttach: args.preserveSizeOnAttach,
        webContents: e.sender,
      });
    },
  );

  // A pane's first input can outrun its own pty:spawn: the renderer mounts,
  // spawns, and focuses in one tick, but main can hold the spawn for seconds
  // (native-account resolution shells out to the claude/codex CLIs before a
  // plain shell starts). pty.write/inject silently no-op on an unknown id, so
  // bytes sent in that window (early keystrokes, or an injected launch
  // command landing in a still-booting pane) used to vanish.
  // Ride out the in-flight spawn instead; a session that never comes up still
  // drops the bytes after the bound. IPC arrival order is preserved across the
  // wait: spawnWaiters resolve in registration order, so queued writes land in
  // the pty in the order they were sent.
  const awaitPendingSpawn = async (id: string) => {
    if (!pty.hasSession(id)) await pty.waitForSpawn(id, 10_000);
  };

  handle("pty:write", async (_e, args: { id: string; data: string; typed?: boolean }) => {
    await awaitPendingSpawn(args.id);
    pty.write(args.id, args.data, { typed: args.typed === true });
    // A submit starts the pane's next agent turn; other keys can answer a
    // prompt or interrupt (see noteTerminalUserInput).
    noteTerminalUserInput(args.id, args.data);
  });

  // UI sends to an agent: pasted into a pane's prompt, added to a Cora chat,
  // or queued for an agent to pull. Each send carries its own workspace; the
  // service refuses a pane or chat that belongs to another one.
  handle("agent:deliver", async (_e, request: AgentDeliveryRequest): Promise<AgentDeliveryResult> => {
    // A sleeping agent's pane spawns only when the user resumes it: no point
    // waiting for it, the service refuses the send right away.
    if (request?.target?.kind === "pane" && !agentPaneAsleep(request.target.paneId)) {
      await awaitPendingSpawn(request.target.paneId);
    }
    return (await getAgentDelivery()).agentDelivery().deliver(request);
  });

  handle(
    "pty:inject",
    async (_e, args: { id: string; text: string; submit?: boolean; stashDraft?: boolean }) => {
      await awaitPendingSpawn(args.id);
      pty.inject(args.id, args.text, {
        submit: args.submit ?? true,
        stashDraft: args.stashDraft === true,
      });
      // A submitted injection (slash command, Cora handing a prompt over)
      // starts a turn the way Enter does; an unsubmitted one is only text.
      noteTerminalUserInput(args.id, (args.submit ?? true) ? undefined : "");
    },
  );

  handle("pty:resize", async (_e, args: { id: string; cols: number; rows: number }) => {
    pty.resize(args.id, args.cols, args.rows);
  });

  handle("pty:dispose", async (_e, args: { id: string }) => {
    // Only Cora may kill a live worker attempt — downgrade to detach so the
    // session keeps running headless (the workers-tab reconcile loop can
    // re-attach it later). See workerAttemptRunIds above.
    if (await isLiveWorkerAttemptPty(args.id)) {
      pty.detach(args.id);
      return;
    }
    noteTerminalWillDispose(args.id);
    forgetCatchUpPane(args.id);
    pty.dispose(args.id);
    // Every renderer pane close funnels here, and nothing else does: the
    // user is done with this pane, so its saved output goes too.
    void forgetTerminalScrollback(args.id).catch(() => undefined);
  });

  // Probe for an existing session. Used by ChatPanel's backend-terminal tab
  // to decide whether to mount a TerminalPane (which would try to spawn —
  // and fail with ENOENT — if the session hasn't been spawned yet in main).
  // Cheap: just a Map.has() check.
  handle("pty:exists", async (_e, args: { id: string }) => {
    return pty.exists(args.id);
  });
  handle("pty:shellBusyIds", async () => pty.shellBusyIds());
  handle("pty:workCwds", async (_e, ids: unknown): Promise<Record<string, string | null>> => {
    if (!Array.isArray(ids)) return {};
    const wanted = ids.filter((id): id is string => typeof id === "string" && id.length > 0 && id.length <= 256).slice(0, 256);
    return Object.fromEntries(wanted.map((id) => [id, paneWorkCwd(id)]));
  });
  // The Explorer shows the folder a pane works in (its repository when it is
  // in one). Main finds the folder from the pane; the renderer only says which
  // folder its row named, and main grants nothing but its own choice.
  handle("fs:showPaneFolder", async (_e, paneId: unknown, named: unknown): Promise<PaneFolderAnswer> => {
    if (typeof paneId !== "string" || paneId.length === 0 || paneId.length > 256) return { status: "unknown", folder: null };
    // The same folder pty:workCwds gives the row, never where the pane started.
    const cwd = paneWorkCwd(paneId);
    if (!cwd || !isAbsolute(cwd) || isRemotePath(cwd)) return { status: "unknown", folder: null };
    const { repoRootOf } = await import("./source-repos");
    return showPaneFolder(cwd, await repoRootOf(cwd), named);
  });
  handle("pty:resourceSnapshot", async () => {
    return pty.resourceSnapshot();
  });
  handle("system:resourceSnapshot", async (_e, args: unknown) => {
    const options = typeof args === "object" && args !== null ? (args as { detail?: unknown; focus?: unknown }) : {};
    const focus = SYSTEM_RESOURCES.find((resource) => resource === options.focus);
    const { systemResourceSnapshot } = await getSystemMetrics();
    return systemResourceSnapshot({ detail: options.detail === true, focus }, systemPaneRoots);
  });
  // Keep awake, the control beside the system meters.
  registerKeepAwakeIpc(handle);
  // Drawing with the graphics card: Settings, General, Window.
  registerGpuDrawingIpc(handle);
  // Agent CLI updates (agent-cli-updates/): Settings and the worker picker.
  const agentCliUpdates = () => import("./agent-cli-updates");
  handle("agentCliUpdates:status", async () => (await agentCliUpdates()).agentCliUpdatesStatus());
  handle("agentCliUpdates:check", async () => (await agentCliUpdates()).checkAgentCliUpdates());
  handle("agentCliUpdates:update", async (_event, tool: unknown) => (await agentCliUpdates()).updateAgentCli(tool));
  handle("agentCliUpdates:cancel", async (_event, tool: unknown) => (await agentCliUpdates()).cancelAgentCliUpdate(tool));
  // The status bar's dev-build update line (dev-update-hint.ts); null when not running.
  handle("devUpdate:status", async () => (app.isPackaged ? null : (await import("./dev-update-hint")).devUpdateStatus()));

  // Pause / resume the live byte stream while the renderer-side TerminalPane
  // is unmounted (workspace switch). Paused sessions buffer pty output into a
  // detached backlog instead of sending it to webContents — the listener is
  // gone, so the send would be dropped. Resume drains the backlog through the
  // same data channel before live output continues.
  handle("pty:pause", async (_e, args: { id: string }) => {
    pty.pause(args.id);
  });
  handle("pty:resume", async (_e, args: { id: string; redraw?: boolean }) => {
    pty.resume(args.id, args.redraw === true);
  });
  // Renderer backpressure ack: xterm reports parsed bytes so pty-manager can
  // pause the child at the OS level when the screen falls too far behind.
  // Fire-and-forget on purpose: it runs on every write callback under a
  // flood, and an invoke round-trip per ack would cost more than it saves.
  ipcMain.on("pty:ack", (e, args: { id?: unknown; bytes?: unknown }) => {
    if (!isTrustedOnSender(e, "pty:ack")) return;
    if (typeof args?.id !== "string" || typeof args.bytes !== "number") return;
    pty.ackRenderBytes(args.id, args.bytes);
  });
  // Detach — the raw-tail-reattach variant of pause used by ChatPanel's backend
  // terminal. Nulls the renderer sink and DISCARDS the pause/backlog state so
  // the next spawn() replays the raw pty tail into a fresh xterm (like a first
  // attach) instead of resuming a backlog that would double-deliver tail bytes.
  handle("pty:detach", async (_e, args: { id: string }) => {
    pty.detach(args.id);
  });

  // Is a local dev server actually listening at this URL? The renderer asks
  // before auto-opening a preview tab for a URL it sniffed on a terminal, so a
  // banner line that arrives as replayed history (or one a resumed agent CLI
  // reprints from an old transcript) can't spawn a tab onto a dead port.
  handle("preview:probeLocalServer", async (_e, args: { url: string }): Promise<boolean> => {
    if (!args || typeof args.url !== "string" || !args.url.trim()) return false;
    return isLoopbackPreviewServerUp(args.url);
  });

  // ── Agent session restore (manual Claude/Codex terminal panes) ──────────
  handle(
    "agentSession:listAll",
    async (): Promise<WorkerSessionSummary[]> => {
      const [execution, claudeExecution, grokExecution, { listAllWorkerSessions }] = await Promise.all([
        resolveNewNativeCodexProfile(),
        resolveNewNativeClaudeProfile(),
        resolveNewNativeGrokProfile(),
        import("./worker-sessions"),
      ]);
      const items = await listAllWorkerSessions({
        codexHome: execution.stateHome,
        claudeStateDir:
          claudeExecution.env.CLAUDE_CONFIG_DIR ?? null,
        grokHome: grokExecution.env.GROK_HOME,
      });
      const { withSessionNames } = await getSessionSearch();
      return (await withSessionNames(items)).map((item) =>
        item.runtime === "codex"
          ? { ...item, nativeCodexProfileId: execution.profileId }
          : item.runtime === "grok"
            ? { ...item, nativeGrokProfileId: grokExecution.profileId }
            : { ...item, nativeClaudeProfileId: claudeExecution.profileId },
      );
    },
  );

  handle(
    "agentSession:delete",
    async (_e, input: DeleteWorkerSessionInput): Promise<DeleteWorkerSessionResult> => {
      if (typeof input?.cwd === "string") {
        assertLocalWorkspace(input.cwd, "Worker session deletion");
      }
      const { deleteWorkerSession } = await import("./worker-sessions");
      if (input.runtime === "claude") {
        const execution = await resolveFrozenNativeClaudeProfile(
          input.nativeClaudeProfileId,
        );
        return deleteWorkerSession(input, {
          claudeStateDir:
            execution.env.CLAUDE_CONFIG_DIR ?? null,
        });
      }
      if (input.runtime === "grok") {
        const execution = await resolveFrozenNativeGrokProfile(
          input.nativeGrokProfileId,
        );
        return deleteWorkerSession(input, {
          grokHome: execution.env.GROK_HOME,
        });
      }
      const execution = await resolveFrozenNativeCodexProfile(
        input.nativeCodexProfileId,
      );
      return deleteWorkerSession(input, {
        codexHome: execution.stateHome,
      });
    },
  );

  // Capture: when the renderer detects a `claude`/`codex` agent running in a
  // pane, find the transcript it just started writing and return its session id
  // so a future reopen can `--resume` it. Neither CLI reports its id back over
  // the PTY, so it is discovered from disk: Claude buckets transcripts per-cwd
  // (newest .jsonl in ~/.claude/projects/<enc-cwd>/); Codex date-buckets rollout
  // files (newest matching this cwd). Polls up to 15s since the file may appear
  // a beat after the TUI does.
  handle(
    "agentSession:capture",
    async (
      _e,
      args: {
        runtime: "claude" | "codex" | "grok";
        paneId?: string;
        nativeCodexProfileId?: string;
        nativeClaudeProfileId?: string;
        nativeGrokProfileId?: string;
        cwd: string;
        sinceMs: number;
        // Session ids already bound to OTHER panes. Two agents launched in the
        // same cwd within the discovery window would otherwise both bind to the
        // newest transcript — one pane silently stealing the other's session, so
        // its own conversation is never restore-reachable again.
        excludeSessionIds?: string[];
      },
    ): Promise<{
      sessionId: string;
      transcriptPath: string;
      nativeCodexProfileId?: string;
      nativeClaudeProfileId?: string;
      nativeGrokProfileId?: string;
    } | null> => {
      const since = args.sinceMs;
      const spawnDate = new Date(since);
      const deadline = Date.now() + 15_000;
      const exclude = new Set(
        (args.excludeSessionIds ?? []).map((id) => id.toLowerCase()).filter(Boolean),
      );
      // The pane's live process is the authority on its account. The
      // renderer's pointer can predate an account switch, and a pane that
      // re-attached after one still runs where it started.
      const liveCodexProfileId = args.paneId ? pty.nativeCodexProfileId(args.paneId) : undefined;
      const liveClaudeProfileId = args.paneId ? pty.nativeClaudeProfileId(args.paneId) : undefined;
      const liveGrokProfileId = args.paneId ? pty.nativeGrokProfileId(args.paneId) : undefined;
      const nativeCodexProfileId =
        args.runtime === "codex"
          ? liveCodexProfileId ?? args.nativeCodexProfileId
          : undefined;
      const nativeCodexExecution =
        args.runtime === "codex"
          ? await resolveFrozenNativeCodexProfile(nativeCodexProfileId)
          : null;
      const nativeClaudeProfileId =
        args.runtime === "claude"
          ? liveClaudeProfileId ?? args.nativeClaudeProfileId
          : undefined;
      const nativeClaudeExecution =
        args.runtime === "claude"
          ? await resolveFrozenNativeClaudeProfile(nativeClaudeProfileId)
          : null;
      const nativeGrokProfileId =
        args.runtime === "grok"
          ? liveGrokProfileId ?? args.nativeGrokProfileId
          : undefined;
      const nativeGrokExecution =
        args.runtime === "grok"
          ? await resolveFrozenNativeGrokProfile(nativeGrokProfileId)
          : null;
      for (;;) {
        let found: {
          sessionId: string;
          transcriptPath: string;
          nativeCodexProfileId?: string;
          nativeClaudeProfileId?: string;
          nativeGrokProfileId?: string;
        } | null = null;
        if (args.runtime === "claude") {
          const { discoverClaudeSessionForCwd } = await getClaudePaths();
          const discovered = await discoverClaudeSessionForCwd(
            args.cwd,
            since,
            exclude,
            nativeClaudeExecution?.env.CLAUDE_CONFIG_DIR ?? null,
          ).catch(() => null);
          found = discovered
            ? {
                ...discovered,
                // Claude resolution always returns the Active account, so it
                // would rename a pane that started on another one.
                nativeClaudeProfileId: liveClaudeProfileId ?? nativeClaudeExecution?.profileId,
              }
            : null;
        } else if (args.runtime === "grok") {
          const { discoverGrokSessionForCwd } = await getGrokSessions();
          const discovered = await discoverGrokSessionForCwd(
            args.cwd,
            since,
            exclude,
            nativeGrokExecution?.env.GROK_HOME ?? null,
          ).catch(() => null);
          found = discovered
            ? {
                ...discovered,
                nativeGrokProfileId: nativeGrokExecution?.profileId,
              }
            : null;
        } else if (args.paneId && process.platform === "darwin") {
          // Continuous process tracking owns manual Codex identity. A cwd/mtime
          // guess here can steal another pane's conversation while it starts.
          const bound = latestSessionStart(args.paneId);
          if (bound?.runtime === "codex" && bound.active && !bound.restoreOnBoot && bound.transcriptPath) {
            found = { sessionId: bound.sessionId, transcriptPath: bound.transcriptPath,
              nativeCodexProfileId: bound.nativeCodexProfileId };
          }
        } else {
          // strict: an unmatched-cwd fallback here would bind the pane to some
          // OTHER session's rollout. This poll loop retries for 15s, so a
          // not-yet-flushed session_meta line just means "try again next tick".
          const { discoverRolloutForCwd, extractSessionUuid } = await getCodexSessions();
          const path = await discoverRolloutForCwd(since, spawnDate, args.cwd, {
            strict: true,
            excludeSessionIds: exclude,
            codexHome: nativeCodexExecution?.stateHome,
          }).catch(() => null);
          if (path) {
            const sessionId = extractSessionUuid(path);
            if (sessionId) {
              found = {
                sessionId,
                transcriptPath: path,
                nativeCodexProfileId:
                  nativeCodexExecution?.profileId,
              };
            }
          }
        }
        if (found) return found;
        if (Date.now() >= deadline) return null;
        await new Promise((resolve) => setTimeout(resolve, 400));
      }
    },
  );

  // Persistent trail of restore decisions (fire-and-forget from the renderer).
  // "Some panes resume, some don't" is undebuggable without knowing what each
  // pane decided at boot — this lands every decision in <codaraHome>/logs/main.log.
  ipcMain.on("agentSession:logRestore", (e, line: string) => {
    if (!isTrustedOnSender(e, "agentSession:logRestore")) return;
    if (typeof line === "string" && line.length < 2048) logMain("restore", line);
  });
  // Agent hibernation's fire-and-forget channels: panes the user showed or
  // touched (they restart the idle clock) and the renderer's own skips.
  ipcMain.on("agentHibernation:touched", (e, paneIds: unknown) => {
    if (!isTrustedOnSender(e, "agentHibernation:touched")) return;
    onAgentHibernationMessage("touched", paneIds);
  });
  ipcMain.on("agentHibernation:log", (e, line: unknown) => {
    if (!isTrustedOnSender(e, "agentHibernation:log")) return;
    onAgentHibernationMessage("log", line);
  });

  // Newest SessionStart hook record for a pane (see agent-session-registry.ts).
  // The renderer consults this before every restore/hint so a pointer that
  // went stale via in-TUI `/resume` or `/clear` heals to the session that
  // ACTUALLY last ran in the pane, instead of resuming a dead id.
  handle(
    "agentSession:latestStart",
    async (_e, args: { paneId: string }) =>
      args?.paneId ? latestSessionStart(args.paneId) : null,
  );

  // Probe: on reopen, before a restored pane fires its `--resume` autorun, check
  // that the CLI's transcript still exists on disk AND is actually resumable.
  // Existence alone isn't enough: a session that was killed at birth leaves a
  // ~2KB .jsonl with no user message, and `claude --resume` refuses those with
  // "No conversation found with session ID" — stranding the pane on an error.
  // `resumable: false` → the renderer self-heals (fresh forced-id Claude, or a
  // plain shell for codex) instead of delivering a doomed resume.
  handle(
    "agentSession:probe",
    async (
      _e,
      args: {
        runtime: "claude" | "codex" | "grok" | "pi" | "antigravity";
        sessionId: string;
        cwd: string;
        transcriptPath?: string;
        capturedAt?: string;
        nativeCodexProfileId?: string;
        nativeClaudeProfileId?: string;
        nativeGrokProfileId?: string;
      },
    ): Promise<{
      exists: boolean;
      resumable?: boolean;
      repairable?: boolean;
      transcriptPath?: string;
      cwd?: string;
    }> => {
      // A throw here reaches the renderer as a rejected probe, which keeps
      // the pointer: "could not look" must never read as "the session is gone".
      if (!args.sessionId) return { exists: false };
      if (args.runtime === "antigravity") {
        // agy keeps no transcript Codara reads: a conversation in its own
        // list reopens with `agy --conversation <id>`. An unreadable list is
        // an error, never "gone".
        const [{ isAntigravityConversationId }, { currentAntigravityConversations }] = await Promise.all([
          import("./antigravity-presence"),
          import("./session-search/antigravity-summaries"),
        ]);
        if (!isAntigravityConversationId(args.sessionId)) return { exists: false };
        const conversations = currentAntigravityConversations();
        if (!conversations) throw new Error("agy's conversation list could not be read");
        return conversations.some((item) => item.id === args.sessionId) ? { exists: true, resumable: true } : { exists: false };
      }
      if (args.runtime === "pi") {
        // `pi --session <id>` looks the id up in the pane's cwd. Pi writes a
        // session file only once it has a reply, so a file is resumable.
        const path = await findPiSessionFile(args.cwd, args.sessionId).catch(() => null);
        return path ? { exists: true, resumable: true, transcriptPath: path } : { exists: false };
      }
      if (args.runtime === "grok") {
        const [execution, { grokSessionTranscriptPath, resolveSafeGrokTranscriptPath }] = await Promise.all([
          resolveFrozenNativeGrokProfile(args.nativeGrokProfileId),
          getGrokSessions(),
        ]);
        const expectedPath = grokSessionTranscriptPath(
          args.cwd,
          args.sessionId,
          execution.env.GROK_HOME ?? null,
        );
        // Throws only for an unsafe or unreadable store: an error, not a
        // missing session, so it must not start a fresh one over the pointer.
        const path = await resolveSafeGrokTranscriptPath(
          args.cwd,
          args.sessionId,
          execution.env.GROK_HOME ?? null,
        );
        if (!path) return { exists: false, transcriptPath: expectedPath };
        const stat = await fs.stat(path).catch(() => null);
        if (!stat) return { exists: false, transcriptPath: path };
        return {
          exists: true,
          resumable: stat.size >= 64,
          transcriptPath: path,
        };
      }
      if (args.runtime === "claude") {
        const [
          execution,
          {
            claudeSessionTranscriptPath,
            inspectClaudeTranscriptTail,
            locateClaudeTranscript,
            resolveSafeClaudeTranscriptPath,
          },
        ] = await Promise.all([
          resolveFrozenNativeClaudeProfile(args.nativeClaudeProfileId),
          getClaudePaths(),
        ]);
        const expectedPath = claudeSessionTranscriptPath(
          args.cwd,
          args.sessionId,
          execution.env.CLAUDE_CONFIG_DIR ?? null,
        );
        let path = await resolveSafeClaudeTranscriptPath(
          args.cwd,
          args.sessionId,
          execution.env.CLAUDE_CONFIG_DIR ?? null,
        ).catch(() => null);
        let exists = path ? await fs.access(path).then(() => true, () => false) : false;
        // A pointer saved by an older build can carry a directory the agent
        // cd'ed into instead of the one the session started in, which names
        // another project folder. Find the transcript by id and report the cwd
        // that maps to its folder; the renderer resumes from there.
        let relocatedCwd: string | undefined;
        if (!exists) {
          const located = await locateClaudeTranscript({
            sessionId: args.sessionId,
            cwd: args.cwd,
            transcriptPath: args.transcriptPath,
            stateDir: execution.env.CLAUDE_CONFIG_DIR ?? null,
          }).catch(() => null);
          if (located) {
            path = located.path;
            exists = true;
            if (located.cwd !== args.cwd) relocatedCwd = located.cwd;
          }
        }
        if (!path) return { exists: false, transcriptPath: expectedPath };
        if (!exists) return { exists: false, transcriptPath: path };
        const where = relocatedCwd ? { cwd: relocatedCwd } : {};
        // Resumability: the transcript must contain at least one real user
        // message line. Scan only the head: a genuine conversation has its
        // first user message within the first few KB.
        const resumable = await fs
          .open(path, "r")
          .then(async (handle) => {
            try {
              const buf = Buffer.alloc(65_536);
              const { bytesRead } = await handle.read(buf, 0, buf.length, 0);
              return buf.subarray(0, bytesRead).toString("utf8").includes('"type":"user"');
            } finally {
              await handle.close().catch(() => undefined);
            }
          })
          .catch(() => true); // unreadable head -> don't block the resume attempt
        if (!resumable) return { exists: true, resumable: false, transcriptPath: path, ...where };
        // The head scan passes even when a sleep/crash cut the writer mid-line,
        // leaving a truncated LAST record that `claude --resume` may refuse.
        // Check the TAIL and flag it repairable so the renderer truncates the
        // partial line (preserving the conversation) instead of self-healing
        // into a fresh session and losing it.
        const { repairable } = await inspectClaudeTranscriptTail(path);
        return { exists: true, resumable: true, repairable, transcriptPath: path, ...where };
      }
      // Codex: rollouts are date-bucketed, not addressable by cwd. The path
      // captured at launch can be missing (a pane resumed from the picker),
      // spelled in another home's path, or an earlier segment, so the rollout
      // is found again by its session id in the home `codex resume` will use.
      // Size floor stands in for the message scan (rollout formats vary): a
      // stillborn rollout is a few hundred bytes. It is judged on the largest
      // of the session's files, since a new segment starts small.
      const [execution, { CODEX_RESUMABLE_MIN_BYTES, locateCodexRollout }] = await Promise.all([
        resolveFrozenNativeCodexProfile(args.nativeCodexProfileId),
        getCodexSessions(),
      ]);
      const capturedAt = args.capturedAt ? Date.parse(args.capturedAt) : NaN;
      const found = await locateCodexRollout({
        sessionId: args.sessionId,
        transcriptPath: args.transcriptPath,
        codexHome: execution.stateHome,
        hintTimesMs: [Number.isFinite(capturedAt) ? capturedAt : null],
      });
      if (!found) return { exists: false };
      return {
        exists: true,
        resumable: found.largestSize >= CODEX_RESUMABLE_MIN_BYTES,
        transcriptPath: found.path,
      };
    },
  );


  // Repair a Claude transcript whose tail was truncated by an abrupt kill
  // (sleep/crash mid-write) so `claude --resume` accepts it. Truncates the
  // trailing partial JSON line, keeping a `<path>.bak`. Claude only: Codex
  // rollout formats are not safely truncatable, so this is a no-op for them.
  // Returns whether a repair was actually written.
  handle(
    "agentSession:repairTranscript",
    async (
      _e,
      args: {
        runtime: "claude" | "codex";
        sessionId: string;
        cwd: string;
        nativeClaudeProfileId?: string;
      },
    ): Promise<{ repaired: boolean }> => {
      if (args.runtime !== "claude" || !args.sessionId) return { repaired: false };
      const [execution, { repairClaudeTranscriptTail, resolveSafeClaudeTranscriptPath }] = await Promise.all([
        resolveFrozenNativeClaudeProfile(args.nativeClaudeProfileId),
        getClaudePaths(),
      ]);
      const path = await resolveSafeClaudeTranscriptPath(
        args.cwd,
        args.sessionId,
        execution.env.CLAUDE_CONFIG_DIR ?? null,
        { requireExisting: true },
      );
      const repaired = await repairClaudeTranscriptTail(path).catch(() => false);
      return { repaired };
    },
  );

  // Live runtime-state report from the renderer-side terminal poller. Main
  // forwards the report into run-store (which finds the worker attempt by
  // paneId/attemptId and updates its `runtimeState` field, broadcasting a
  // change event). Reports for panes with no matching attempt — manual
  // claude/codex panes started by the user — are silently ignored.
  handle(
    "terminalState:report",
    async (_e, input: { paneId: string; state: RuntimeState }) => {
      if (!input?.paneId || !input.state) return;
      const store = await getRunStore();
      await store.reportTerminalState(input.paneId, input.state);
    },
  );

  // Terminal-agent notifier registry. The renderer ships the full pane set
  // for a workspace whenever its terminal layout changes; main reconciles
  // watchers against it (see terminal-agent-notify.ts). Cheap enough to call
  // on every layout change — the per-pane upsert is a Map write.
  handle(
    "terminalNotify:sync",
    async (
      _e,
      input: { workspaceId: string; workspaceName?: string; panes: TerminalNotifyPaneEntry[] },
    ) => {
      const states = syncTerminalNotifyPanes(input);
      if (Array.isArray(input?.panes)) {
        trackTerminalScrollbackPanes(
          input.panes
            .filter((pane) => pane && !pane.excluded && typeof pane.paneId === "string")
            .map((pane) => pane.paneId),
        );
      }
      return states;
    },
  );
  handle("terminalNotify:snapshot", async () => terminalAgentStateSnapshot());
  // The rail's Agents view: per-pane activity and its change ping.
  registerAgentBoardIpc(handle);
  // The Catch-up panel: agents' reports, read only while its setting is on.
  registerCatchUpIpc(handle);
  // Messages an outside caller asked to send, waiting for the user's Send.
  registerSessionRelayIpc(handle);

  // Renderer reports what the user is looking at (focus + active workspace/
  // tab/run/pane) in one snapshot; the notify policy suppresses alerts for
  // the surface the user is already watching.
  handle(
    "ui:setAttention",
    async (_e, snapshot: Partial<UiAttentionSnapshot> | null): Promise<void> => {
      setAttention(snapshot);
    },
  );

  // Notification center (src/main/notify/center-store).
  handle(
    "notify:list",
    async (): Promise<NotificationCenterEntry[]> => listCenterEntries(),
  );
  handle(
    "notify:summary",
    async (): Promise<NotificationCenterSummary> => centerSummary(),
  );
  handle("notify:markRead", async (_e, id: string): Promise<void> => {
    if (typeof id === "string") await markCenterRead(id);
  });
  handle(
    "notify:setRead",
    async (_e, input: { ids?: unknown; read?: unknown } | null): Promise<void> => {
      const ids = notifyIdsFromIpc(input?.ids);
      if (ids.length > 0) await setCenterRead(ids, input?.read !== false);
    },
  );
  handle("notify:markAllRead", async (): Promise<void> => {
    await markCenterAllRead();
  });
  handle("notify:remove", async (_e, id: unknown): Promise<void> => {
    if (typeof id === "string") await removeCenterEntry(id);
    else {
      const ids = notifyIdsFromIpc(id);
      if (ids.length > 0) await removeCenterEntries(ids);
    }
  });
  handle("notify:settle", async (_e, ids: unknown): Promise<void> => {
    const list = notifyIdsFromIpc(ids);
    if (list.length > 0) await settleCenterEntries(list);
  });
  handle("notify:clear", async (): Promise<void> => {
    await clearCenter();
  });
  // Undo for Dismiss and Clear all: the renderer hands back the rows it just
  // removed. The store sanitizes them like a persisted file.
  handle("notify:restore", async (_e, rows: unknown): Promise<void> => {
    if (Array.isArray(rows)) await restoreCenterEntries(rows.slice(0, 500));
  });
  handle(
    "notify:markViewed",
    async (_e, view: Partial<NotificationViewSnapshot> | null): Promise<void> => {
      const snapshot = notifyViewFromIpc(view);
      if (snapshot) await markCenterViewed(snapshot);
    },
  );
  handle(
    "notify:mute",
    async (
      _e,
      input: { key?: unknown; label?: unknown; durationMs?: unknown } | null,
    ): Promise<void> => {
      const key = typeof input?.key === "string" ? input.key.slice(0, 512) : "";
      if (!MUTE_KEY_PATTERN.test(key)) return;
      const durationMs = typeof input?.durationMs === "number" ? input.durationMs : 60 * 60_000;
      if (!Number.isFinite(durationMs)) return;
      const label = typeof input?.label === "string" ? input.label.slice(0, 200) : key;
      await muteCenterSource(key, label, durationMs);
    },
  );
  handle("notify:unmute", async (_e, key: unknown): Promise<void> => {
    if (typeof key === "string") await unmuteCenterSource(key);
  });

  handle("window:minimize", async (e): Promise<void> => {
    BrowserWindow.fromWebContents(e.sender)?.minimize();
  });

  handle("window:toggleMaximize", async (e): Promise<boolean> => {
    const win = BrowserWindow.fromWebContents(e.sender);
    if (!win) return false;
    if (win.isMaximized()) {
      win.unmaximize();
    } else {
      win.maximize();
    }
    return win.isMaximized();
  });

  handle("window:isMaximized", async (e): Promise<boolean> => {
    return BrowserWindow.fromWebContents(e.sender)?.isMaximized() ?? false;
  });

  handle("window:close", async (e): Promise<void> => {
    BrowserWindow.fromWebContents(e.sender)?.close();
  });

  // Hide the window to the system tray (close-to-tray) without quitting. On
  // win32 we also drop the taskbar button so the hidden window doesn't linger
  // there — mirrors the close-to-tray path in main's window `close` handler.

  handle(
    "window:setTitleBarTheme",
    async (e, theme: { color?: unknown; symbolColor?: unknown }): Promise<void> => {
      const win = BrowserWindow.fromWebContents(e.sender);
      if (!win) return;
      const color = typeof theme?.color === "string" && theme.color ? theme.color : "#171513";
      try {
        // All platforms: keep the window's own background in key with the
        // active theme so resize exposes theme-colored (not hardcoded-dark)
        // pixels — the BrowserWindow is created with the classic dark color.
        win.setBackgroundColor(color);
      } catch {
        /* Unsupported color strings should not break theme switches. */
      }
      if (process.platform !== "win32") return;
      const symbolColor =
        typeof theme?.symbolColor === "string" && theme.symbolColor
          ? theme.symbolColor
          : "#bdbcb8";
      try {
        win.setTitleBarOverlay({ color, symbolColor, height: 30 });
      } catch {
        /* Platform quirks should not break theme switches. */
      }
    },
  );

  handle("app:platform", async (): Promise<NodeJS.Platform> => process.platform);
  handle("app:home", async (): Promise<string> => app.getPath("home"));
  handle("app:global-config-cleanup-notice", async (): Promise<string | null> => {
    const { globalConfigCleanupNotice } = await import("./global-config-cleanup");
    return globalConfigCleanupNotice();
  });

  // Resolve the absolute file:// URL of the webview-side inspector preload
  // bundle so the renderer can attach it via `<webview preload="...">`.
  // The bundle is emitted by electron-vite alongside the main renderer
  // preload, so we walk relative to `__dirname` (out/main).
  handle("app:inspectorPreloadUrl", async (): Promise<string> => {
    const path = join(__dirname, "..", "preload", "inspector-preload.js");
    return pathToFileURL(path).toString();
  });

  // Project-wide search. The renderer kicks off a search and gets back an
  // ID; the main process then streams `search:hit:<id>` and ends with
  // `search:done:<id>`. Cancellation goes through `search:cancel`.
  const activeSearches = new Map<
    string,
    { handle: StreamGrepHandle; sender: WebContents; onDestroyed: () => void }
  >();
  let searchCounter = 0;

  handle(
    "search:start",
    async (e, opts: SearchOptions): Promise<StartSearchResponse> => {
      const sender = e.sender;
      const remote = isRemotePath(opts.root);
      if (!remote) await assertAllowedReadPathResolved(opts.root);
      const searchId = `search-${Date.now().toString(36)}-${(searchCounter++).toString(36)}`;
      const hitChannel = `search:hit:${searchId}`;
      const doneChannel = `search:done:${searchId}`;
      const runGrep = remote
        ? (await import("./remote/remote-search")).remoteStreamGrep
        : (await getGrep()).streamGrep;
      const handle = runGrep(
        opts,
        // streamGrep batches hits, so each message carries an array — keeps
        // a 2000-hit search to a handful of IPC sends.
        (hits: SearchHit[]) => {
          if (sender.isDestroyed()) return;
          sender.send(hitChannel, hits);
        },
        (summary: SearchSummary) => {
          const entry = activeSearches.get(searchId);
          if (entry) sender.removeListener("destroyed", entry.onDestroyed);
          activeSearches.delete(searchId);
          if (sender.isDestroyed()) return;
          sender.send(doneChannel, summary);
        },
      );
      const onDestroyed = (): void => {
        handle.cancel();
        activeSearches.delete(searchId);
      };
      activeSearches.set(searchId, { handle, sender, onDestroyed });
      sender.once("destroyed", onDestroyed);
      return { searchId };
    },
  );

  handle("search:cancel", async (_e, searchId: string): Promise<void> => {
    const entry = activeSearches.get(searchId);
    if (entry) {
      entry.handle.cancel();
      if (!entry.sender.isDestroyed()) entry.sender.removeListener("destroyed", entry.onDestroyed);
      activeSearches.delete(searchId);
    }
  });

  // Clipboard bridge for terminal Ctrl+Shift+C / Ctrl+Shift+V. The xterm.js
  // canvas can't reach navigator.clipboard reliably inside Electron when the
  // renderer hasn't been granted clipboard-read permission, so route through
  // main where Electron's `clipboard` API works unconditionally.
  handle("clipboard:readText", async (): Promise<string> => {
    try {
      return clipboard.readText();
    } catch {
      return "";
    }
  });
  handle("clipboard:writeText", async (_e, text: string): Promise<void> => {
    if (typeof text !== "string" || text.length === 0) return;
    try {
      clipboard.writeText(text);
    } catch {
      /* best-effort */
    }
  });
  // ── SSH remote workspaces ──────────────────────────────────────────────
  // Host registry, pre-workspace folder browsing, connection lifecycle, and
  // the auth-prompt bridge (main asks → renderer modal answers).
  const broadcast = (channel: string, payload: unknown) => {
    for (const wc of webContents.getAllWebContents()) {
      if (!wc.isDestroyed()) {
        try {
          wc.send(channel, payload);
        } catch {
          /* window mid-teardown */
        }
      }
    }
  };
  setAuthPromptSender((request) => broadcast("remote:authPrompt", request));
  setHostKeyPromptSender((request) => broadcast("remote:hostKeyPrompt", request));
  setHostKeyPromptClosedSender((requestId) => broadcast("remote:hostKeyPromptClosed", requestId));
  setHostKeyConfirmation(async () => (await loadPreferences()).machinesEnabled === true);
  setStatusSender((status) => broadcast("remote:status", status));
  type MachinesService = ReturnType<typeof import("./remote/machines").createMachinesService>;
  let machinesPromise: Promise<MachinesService> | null = null;
  const getMachines = (): Promise<MachinesService> => {
    machinesPromise ??= Promise.all([
      import("./remote/machines"),
      getSshHosts(),
      getSystemMetrics(),
    ]).then(([{ createMachinesService, readLocalStats }, { listHosts }, { readSystemCpuTimes }]) =>
      createMachinesService({
        listHosts,
        connectionStatus: getConnectionStatus,
        exec: async (hostId, command, timeoutMs) => {
          // Never opens a connection: only hosts the snapshot saw connected get
          // here, and one that drops in between is not reconnected (quiet).
          const conn = await getConnection(hostId);
          if (conn.state !== "connected") throw new Error(`${hostId} is not connected.`);
          return conn.exec(command, { timeoutMs, quiet: true });
        },
        agentActivity: terminalAgentActivitySnapshot,
        sessions: pty.sessionCwds,
        localStats: (previous) => readLocalStats(previous, () => readSystemCpuTimes().total),
        now: Date.now,
      }),
    );
    return machinesPromise;
  };
  handle("machines:snapshot", async (): Promise<MachinesSnapshot> => (await getMachines()).snapshot());
  handle(
    "machines:stopSession",
    async (_e, args: { hostId: string; sessionName: string }): Promise<boolean> =>
      (await getMachines()).stopSession(String(args?.hostId ?? ""), String(args?.sessionName ?? "")),
  );
  handle(
    "remote:trustChangedHostKey",
    async (_e, hostId: string, fingerprint: string): Promise<RemoteConnectionStatus> => {
      if (await trustChangedHostKey(String(hostId), String(fingerprint))) {
        try {
          await (await getConnection(hostId)).ensure();
        } catch {
          // getConnectionStatus below carries the error detail.
        }
      }
      return getConnectionStatus(hostId);
    },
  );
  ipcMain.on("remote:hostKeyPromptAnswer", (e, answer: HostKeyPromptAnswer) => {
    // Trusting a host key is the user's decision: never a webview guest's.
    if (!isTrustedOnSender(e, "remote:hostKeyPromptAnswer")) return;
    answerHostKeyPrompt(answer);
  });

  handle("remote:listHosts", async (): Promise<RemoteHostConfig[]> => (await getSshHosts()).listHosts());
  handle(
    "remote:saveHost",
    async (_e, host: RemoteHostConfig): Promise<RemoteHostConfig[]> => {
      // An edited host may point somewhere else: a key offered before is not its key.
      forgetChangedHostKey(String(host?.id ?? ""));
      return (await getSshHosts()).saveManualHost(host);
    },
  );
  handle(
    "remote:deleteHost",
    async (_e, hostId: string): Promise<RemoteHostConfig[]> => {
      forgetChangedHostKey(String(hostId));
      return (await getSshHosts()).deleteManualHost(hostId);
    },
  );
  // Codara Cloud boxes, read through the codaracloud CLI. connect-info saves
  // the host (main-only, with its proxy argv) so remote:connect can use it.
  handle(
    "remote:codara-boxes:list",
    async (): Promise<CodaraBoxesListResult> => (await import("./remote/codara-boxes")).listCodaraBoxes(),
  );
  handle(
    "remote:codara-boxes:connect-info",
    async (_e, boxId: string): Promise<CodaraBoxConnectInfoResult> => {
      const { codaraBoxConnectInfo, isBoxId } = await import("./remote/codara-boxes");
      if (!isBoxId(boxId)) return { ok: false, code: "failed", message: "That is not a box id." };
      const info = await codaraBoxConnectInfo(boxId);
      if (!info.ok) return info;
      try {
        return { ok: true, host: await (await getSshHosts()).saveCodaraHost(info.host) };
      } catch {
        return { ok: false, code: "failed", message: "The box host could not be saved." };
      }
    },
  );
  handle(
    "remote:connect",
    async (_e, hostId: string): Promise<RemoteConnectionStatus> => {
      try {
        const conn = await getConnection(hostId);
        await conn.ensure();
      } catch {
        // getConnectionStatus below carries the error detail.
      }
      return getConnectionStatus(hostId);
    },
  );
  handle("remote:disconnect", async (_e, hostId: string): Promise<void> => {
    disconnectHost(hostId);
  });
  // SSH key management for the SSH manager dialog's Keys tab.
  handle("sshKeys:list", async (): Promise<SshKeyInfo[]> => (await import("./remote/ssh-keys")).listKeys());
  handle(
    "sshKeys:generate",
    async (
      _e,
      opts: { name: string; passphrase?: string; comment?: string },
    ): Promise<SshKeyInfo> => (await import("./remote/ssh-keys")).generateKey(opts),
  );
  handle(
    "sshKeys:import",
    async (_e, sourcePath: string): Promise<SshKeyImportResult> =>
      (await import("./remote/ssh-keys")).importKey(sourcePath),
  );
  handle("sshKeys:delete", async (_e, name: string): Promise<void> =>
    (await import("./remote/ssh-keys")).deleteKey(name),
  );
  handle(
    "remote:status",
    async (_e, hostId: string): Promise<RemoteConnectionStatus> => getConnectionStatus(hostId),
  );
  handle(
    "remote:browse",
    async (_e, args: { hostId: string; path: string | null }): Promise<RemoteBrowseResult> =>
      (await import("./remote/browse")).browseRemoteDir(args.hostId, args.path),
  );
  ipcMain.on("remote:authPromptAnswer", (e, answer: RemoteAuthPromptAnswer) => {
    // Answers an SSH auth prompt (password/passphrase/host-key acceptance);
    // only the trusted renderer may answer, never a webview guest process.
    if (!isTrustedOnSender(e, "remote:authPromptAnswer")) return;
    answerAuthPrompt(answer);
  });
  // Remote access (phone app pairing). The renderer only ever sees status,
  // device summaries, the pairing state, and the QR payload string; key
  // material and pairing secret internals stay in main.
  handle("remoteAccess:getStatus", async (_event): Promise<RemoteAccessStatus> => {
    if (!remoteAccessMod && getPreferenceCached("remoteAccessEnabled") !== true) {
      const prefs = await loadPreferences();
      if (prefs.remoteAccessEnabled !== true) {
        return { state: "disabled", detail: "", port: null, relayReady: false };
      }
    }
    const service = await getRemoteAccess();
    return service.getStatus();
  });
  handle(
    "remoteAccess:setEnabled",
    async (_event, enabled: boolean): Promise<RemoteAccessStatus> => {
      const on = enabled === true;
      // Persist first so a crash mid-start still remembers the intent, then
      // fan the preference out exactly like the preferences:set handler.
      const next = await setPreference("remoteAccessEnabled", on);
      broadcastPreferencesChanged({ key: "remoteAccessEnabled", value: next.remoteAccessEnabled });
      const service = await getRemoteAccess();
      return service.setEnabled(on);
    },
  );
  handle("remoteAccess:startPairing", async (_event): Promise<RemotePairingSession> => {
    const service = await getRemoteAccess();
    return service.startPairing();
  });
  handle("remoteAccess:cancelPairing", async (_event): Promise<void> => {
    const service = await getRemoteAccess();
    service.cancelPairing();
  });
  handle("remoteAccess:listDevices", async (_event): Promise<RemotePairedDevice[]> => {
    const service = await getRemoteAccess();
    return service.listPairedDevices();
  });
  handle(
    "remoteAccess:revokeDevice",
    async (_event, publicKey: string): Promise<RemotePairedDevice[]> => {
      const service = await getRemoteAccess();
      // Awaited: the renderer's list must not repaint as "revoked" until the
      // removal is durable, so the UI can never claim a revocation that a
      // crash could undo.
      await service.revokeDevice(publicKey);
      return service.listPairedDevices();
    },
  );
  // Approving is what actually writes a device into the trust store, so it is
  // gated like the rest: only the real renderer's top frame can decide, never
  // a navigated-away document or a preview guest.
  handle("remoteAccess:approvePairing", async (_event): Promise<void> => {
    const service = await getRemoteAccess();
    service.approvePairing();
  });
  handle("remoteAccess:denyPairing", async (_event): Promise<void> => {
    const service = await getRemoteAccess();
    service.denyPairing();
  });

  // File clipboard bridge for the explorer's copy/cut/paste. Real OS-clipboard
  // interop with the native file manager via clipboard-files.ts (Windows
  // CF_HDROP, macOS NSPasteboard file URLs); both directions fail soft so the
  // renderer's in-app clipboard keeps working regardless.
  handle("clipboard:readFilePaths", async (): Promise<string[] | null> => {
    return (await getClipboardFiles()).readClipboardFilePaths();
  });
  handle(
    "clipboard:writeFilePaths",
    async (_e, args: { paths: string[] }): Promise<boolean> => {
      const paths = Array.isArray(args?.paths)
        ? args.paths.filter((p): p is string => typeof p === "string" && p.length > 0)
        : [];
      return (await getClipboardFiles()).writeClipboardFilePaths(paths);
    },
  );
  // Image paste bridge for terminal panes. Agent CLIs (Claude Code) accept an
  // image by its file path — dragging or pasting an image into their TUI turns
  // into an `[Image #N]` chip when they see a bracketed-paste of a path ending
  // in an image extension. The system clipboard, however, holds the image as
  // raw pixels, not a path. So when the clipboard carries an image (and no
  // usable text), materialise it as a PNG in the OS temp dir and return that
  // path for the renderer to shell-escape and bracketed-paste. Returns null
  // when the clipboard has no image, so the caller can fall back cleanly.
  handle("clipboard:readImageAsTempFile", async (): Promise<string | null> => {
    try {
      const image = clipboard.readImage();
      if (!image || image.isEmpty()) return null;
      const png = image.toPNG();
      if (!png || png.length === 0) return null;
      const filePath = join(
        app.getPath("temp"),
        `spark-paste-${Date.now()}-${randomUUID().slice(0, 8)}.png`,
      );
      await fs.writeFile(filePath, png);
      return filePath;
    } catch {
      return null;
    }
  });

  handle("app:openExternal", async (_e, url: string): Promise<void> => {
    if (typeof url !== "string" || url.length === 0) return;
    // file: URLs are deliberately NOT handed to shell.openExternal — on
    // Windows that executes the file with its default handler (e.g. a .bat),
    // so a malicious file:// URL would be remote code execution. Instead
    // reveal the target in the OS file manager (never run it). Plain link
    // clicks go through app:openLink, which opens file:// in Codara's viewer,
    // so this branch only fires for callers (openInSystemBrowser) that hit the
    // channel directly.
    if (/^file:/i.test(url)) {
      try {
        const filePath = fileURLToPath(url);
        shell.showItemInFolder(filePath);
      } catch {
        /* malformed file: URL — drop it rather than guess a path. */
      }
      return;
    }
    // openInSystemBrowser accepts only http(s) and mailto, so a malicious URL
    // detected on the PTY stream cannot launch arbitrary handlers.
    await openInSystemBrowser(url);
  });

  // A plain link click. The user's linkOpenTarget preference decides whether
  // it opens in the default browser or a Codara browser tab.
  handle("app:openLink", async (event, url: string): Promise<void> => {
    if (typeof url !== "string" || url.length === 0) return;
    await openLinkFromApp(url, event.sender);
  });

  // Auto-updater: renderer's "Restart and install" button calls this after
  // the download-complete event arrives. Lazy-imported so loading ipc.ts
  // never pulls in electron-updater on the dev/test path.
  handle("updater:quitAndInstall", async (): Promise<void> => {
    const { quitAndInstall } = await import("./auto-updater");
    quitAndInstall();
  });
  // While that restart waits for agents to finish: Restart now, or stop
  // waiting. The update stays downloaded either way.
  handle("updater:restartNow", async (): Promise<void> => {
    const { restartForUpdateNow } = await import("./auto-updater");
    restartForUpdateNow();
  });
  handle("updater:cancelRestart", async (): Promise<void> => {
    const { cancelUpdateRestart } = await import("./auto-updater");
    cancelUpdateRestart();
  });

  // Manual "Check for updates" button in Settings › About. Returns a summary
  // the panel renders inline; lifecycle events still stream to the banner.
  handle("updater:check", async () => {
    const { checkForUpdatesNow } = await import("./auto-updater");
    return checkForUpdatesNow();
  });

  // Areas that keep their channels next to their code.
  registerDiagnosticsIpc(handle);
  registerServersIpc(handle);
  registerSkillUpdatesIpc(handle);
  registerGitFixIpc(handle);
  registerLazyArea(
    [
      "worktreeSetup:preview",
      "worktreeSetup:suggest",
      "worktreeSetup:writeFiles",
      "worktreeSetup:start",
      "worktreeSetup:approve",
      "worktreeSetup:get",
      "worktreeSetup:list",
      "worktreeSetup:stop",
      "worktreeSetup:rerun",
      "worktreeSetup:readLog",
      "worktreeSetup:dismiss",
    ],
    async () => (await import("./worktree-setup")).registerWorktreeSetupIpc,
  );
  registerLazyArea(
    [
      "chromeLink:state",
      "chromeLink:approve",
      "chromeLink:deny",
      "chromeLink:disconnect",
      "chromeLink:giveBack",
      "chromeLink:separateBrowserTools",
      "chromeLink:setPresence",
      "chromeLink:prepareExtension",
      "chromeLink:revealExtension",
      "chromeLink:prepareFirefoxManifest",
      "chromeLink:canOpenFirefoxDebugging",
      "chromeLink:openFirefoxDebugging",
      "chromeLink:revealFirefoxExtension",
      "chromeLink:updateExtension",
    ],
    async () => (await import("./browser/chrome")).registerChromeLinkIpc,
  );
  registerCaptureIpc(handle);
  registerPreviewTabsIpc(handle);
  registerPointIpc(handle);
  registerWorkspaceStatusIpc(handle);
  registerPullRequestWatchIpc(handle);
  registerCosTasksIpc(handle);
  registerReviewIpc(handle);
  registerTerminalScrollbackIpc(handle);
  registerAgentHibernationIpc(handle);
  registerLazyArea(
    [
      "antigravity:live-conversations",
      "antigravity:claim-continue",
      "antigravity:release-continue",
      "antigravity:status",
      "antigravity:runs-in-pane",
      "antigravity:pane-conversation",
      "antigravity:conversation-held",
    ],
    async () => (await import("./antigravity-cli")).registerAntigravityIpc,
  );
  registerWorktreeCleanupIpc(handle);
  registerCrossWorkspaceIpc(handle);
  registerTabActionIpc(handle);
  registerFeatureTipsIpc(handle);
  let portForwardModPromise: Promise<typeof import("./remote/port-forward-runtime")> | null = null;
  const loadPortForward = () => (portForwardModPromise ??= import("./remote/port-forward-runtime"));
  const unsubPortForwardBootstrap = onConnectionLifecycle((hostId, event) => {
    if (event !== "connected") return;
    unsubPortForwardBootstrap();
    void loadPortForward()
      .then((mod) => {
        const pf = mod.portForwarding();
        pf.connectionEvent(hostId, event);
      })
      .catch(() => undefined);
  });
  registerLazyArea(["ports:snapshot", "ports:forward", "ports:stop"], async () => {
    unsubPortForwardBootstrap();
    return (await loadPortForward()).registerPortForwardIpc;
  });
  registerShareIpc(handle);
  registerLazyArea(
    [
      "sessionSearch:status",
      "sessionSearch:search",
      "sessionSearch:refresh",
      "sessionSearch:transcript",
      "sessionSearch:preview",
      "sessionSearch:set-label",
      "sessionSearch:reveal",
      "sessionSearch:handoff",
      "sessionSearch:rebuild",
      "sessionSearch:forget",
      "sessionSearch:forget-kept",
      "sessionSearch:delete",
      "sessionSearch:dismiss-intro",
    ],
    async () => (await getSessionSearch()).registerSessionSearchIpc,
  );
  registerFeedbackIpc(handle);
}

const MEMORY_KINDS = new Set<MemoryItemKind>(["preference", "correction", "fact", "procedure", "lesson"]);

async function resolveMemoryProfileId(profileId?: string): Promise<string> {
  const { resolveCoraProfile } = await import("./orchestration/cora-profiles");
  return resolveCoraProfile(profileId).id;
}

function sanitizeMemoryPatch(raw: MemoryItemPatch | undefined): MemoryItemPatch {
  const patch: MemoryItemPatch = {};
  if (!raw || typeof raw !== "object") return patch;
  if (typeof raw.text === "string") patch.text = raw.text;
  if (typeof raw.pinned === "boolean") patch.pinned = raw.pinned;
  if (raw.scope === "global" || raw.scope === "workspace") patch.scope = raw.scope;
  if (MEMORY_KINDS.has(raw.kind as MemoryItemKind)) patch.kind = raw.kind;
  if (raw.status === "active" || raw.status === "archived") patch.status = raw.status;
  if (raw.feedback === 1 || raw.feedback === -1) patch.feedback = raw.feedback;
  return patch;
}

async function readMemoryItemsView(workspaceId: string | null, profileReference?: string): Promise<MemoryItemsView> {
  const [profileId, memoryItems, { readMemoryLearningSettings }, { countRunHistory }] = await Promise.all([
    resolveMemoryProfileId(profileReference),
    getMemoryItems(),
    import("./orchestration/memory-learning"),
    import("./orchestration/run-memory"),
  ]);
  return {
    profileId,
    items: memoryItems.listMemoryItems(profileId, { workspaceId }),
    digest: memoryItems.memoryDigest(profileId, workspaceId),
    settings: readMemoryLearningSettings(),
    runHistoryCount: countRunHistory(workspaceId, profileId),
  };
}

// cora-memory keys the workspace tier by workspaceId and sanitizes whatever it
// is given, so an empty id would silently resolve to a real "_unknown.md" file
// the user could then toggle and clear. With no workspace open there is no
// workspace tier to report, so say so instead of inventing one.
// `profileId` absent means the default profile for new chats. An unknown id
// throws (resolveCoraProfile), so a deleted profile is an error the dialog can
// show rather than a silent switch to someone else's memory.
async function readMemoryStatus(workspaceId: string | null, profileId?: string): Promise<CoraMemoryStatus> {
  const [{ getMemoryStatus, MEMORY_FILE_MAX_BYTES }, { resolveCoraProfile }] = await Promise.all([
    getCoraMemory(),
    import("./orchestration/cora-profiles"),
  ]);
  const status = await getMemoryStatus(workspaceId ?? "", resolveCoraProfile(profileId).id);
  if (workspaceId) return status;
  return {
    profile: status.profile,
    global: status.global,
    workspace: {
      enabled: false,
      blockedByGlobal: false,
      path: "",
      bytesUsed: 0,
      bytesCap: MEMORY_FILE_MAX_BYTES,
      overCap: false,
      counts: { user: 0, cora: 0, auto: 0 },
    },
  };
}

// The renderer disables the workspace controls when no workspace is open; this
// is the boundary check that makes that a guarantee rather than a UI habit.
function requireMemoryWorkspace(scope: CoraMemoryScope, workspaceId: string | null): string {
  if (scope !== "workspace") return workspaceId ?? "";
  if (!workspaceId) throw new Error("Open a workspace before changing its memory.");
  return workspaceId;
}

function parsePastedImageDataUrl(value: unknown): { mimeType: string; buffer: Buffer } {
  if (typeof value !== "string") throw new Error("Missing pasted image data.");
  const match = value.match(/^data:([^;,]+);base64,([A-Za-z0-9+/=\s]+)$/);
  if (!match) throw new Error("Invalid pasted image data.");
  const mimeType = match[1].toLowerCase();
  const buffer = Buffer.from(match[2].replace(/\s/g, ""), "base64");
  if (buffer.byteLength === 0) throw new Error("Pasted image is empty.");
  return { mimeType, buffer };
}

function pastedImageStem(name: unknown): string {
  if (typeof name !== "string") return "pasted-image";
  const withoutExt = name.trim().replace(/\.[A-Za-z0-9]+$/, "");
  const safe = withoutExt.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "");
  return safe || "pasted-image";
}

import { contextBridge, ipcRenderer, webFrame, webUtils } from "electron";
import type {
  CodaraBoxConnectInfoResult,
  CodaraBoxesListResult,
  HostKeyPromptAnswer,
  HostKeyPromptRequest,
  RemoteAuthPromptAnswer,
  RemoteAuthPromptRequest,
  RemoteBrowseResult,
  RemoteConnectionStatus,
  RemoteHostConfig,
} from "@shared/remote";
import type {
  RemoteAccessStatus,
  RemotePairedDevice,
  RemotePairingSession,
  RemotePairingState,
} from "@shared/remote-access";
import type {
  GitHubShareDraft,
  GitHubShareInput,
  GitHubShareResult,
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
import type {
  GitSplitExecuteResult,
  GitSplitGroup,
  GitSplitPlanResult,
} from "@shared/git-split";
import type { LaneChanges } from "@shared/source-lanes";
import type { OpenInAppResult } from "@shared/open-in-app";
import type { SourceRepoScan } from "@shared/source-repo";
import type { PaneFolderAnswer } from "@shared/explorer-follow";
import type { LaneCollisions } from "@shared/lane-collisions";
import type { BrowserFullScreenRequest, BrowserTabMemory } from "@shared/browser-tabs";
import type { MoneyRate } from "@shared/money";
import type { NativeCliShellProfileLeftover } from "@shared/native-cli-shell-leftover";
import type { ClaudeFollowStatus } from "@shared/claude-follow";
import type { AgentDeliveryRequest, AgentDeliveryResult } from "@shared/agent-delivery";
import type { PaneChatAction, PaneChatSnapshot, PaneChatTarget } from "@shared/pane-chat";
import { agentBoardApi } from "./areas/agent-board";
import { catchUpApi } from "./areas/catch-up";
import { sessionRelayApi } from "./areas/session-relay";
import { captureApi } from "./areas/capture";
import { chromeLinkApi } from "./areas/chrome-link";
import { keepAwakeApi } from "./areas/keep-awake";
import { gpuDrawingApi } from "./areas/gpu-drawing";
import { devUpdateApi } from "./areas/dev-update";
import { agentCliUpdatesApi } from "./areas/agent-cli-updates";
import { gitFixApi } from "./areas/git-fix";
import { diagnosticsApi } from "./areas/diagnostics";
import { pointApi } from "./areas/point";
import { reviewApi } from "./areas/review";
import { featureTipsApi } from "./areas/feature-tips";
import { sessionSearchApi } from "./areas/session-search";
import { serversApi } from "./areas/servers";
import { workspaceStatusApi } from "./areas/workspace-status";
import { pullRequestWatchApi } from "./areas/pull-request-watch";
import { cosTasksApi } from "./areas/cos-tasks";
import { skillOriginsApi } from "./areas/skill-origins";
import { terminalScrollbackApi } from "./areas/terminal-scrollback";
import { agentHibernationApi } from "./areas/agent-hibernation";
import { antigravityApi } from "./areas/antigravity";
import { worktreeCleanupApi } from "./areas/worktree-cleanup";
import { crossWorkspaceApi } from "./areas/cross-workspace";
import { tabActionsApi } from "./areas/tab-actions";
import { feedbackApi } from "./areas/feedback";
import { worktreeSetupApi } from "./areas/worktree-setup";
import { workerFeedApi } from "./areas/worker-feed";
import { portsApi } from "./areas/ports";
import { shareApi } from "./areas/share";
import type {
  CoraMemoryItem,
  MemoryItemKind,
  MemoryItemPatch,
  MemoryItemScope,
  MemoryItemsView,
  MemoryLearningSettings,
} from "@shared/memory-items";
import type { SshKeyImportResult, SshKeyInfo } from "@shared/ssh-keys";
import type { MachinesSnapshot } from "@shared/machines";
import type { UsageSummary, UsageSummaryInput } from "@shared/usage-analytics";
import type { UsageForecastReport } from "@shared/usage-forecast";
import type {
  SavedWorkflow,
  SavedWorkflowSummary,
  StartWorkflowRunInput,
  WorkflowCaps,
  WorkflowCheckResult,
  WorkflowRunStatus,
} from "@shared/workflow";
import type {
  AddRunMessageInput,
  AnswerRunQuestionInput,
  CancelQueuedMessageInput,
  CancelQueuedMessageResult,
  AgentAssetDeleteResult,
  AgentAssetInstallResult,
  AgentAssetInventory,
  AgentMcpSaveResult,
  AgentMcpServerDetail,
  AgentMcpProbeRequest,
  AgentMcpProbeResult,
  AgentMcpServerDraft,
  AgentMcpSnippetParseResult,
  AgentMcpImportCandidate,
  AgentMcpImportResult,
  AgentSkillCreateInput,
  AgentSkillImportSource,
  AgentSkillWriteResult,
  AgentPiMcpPreview,
  AgentMcpTarget,
  AgentSyncResult,
  SparkBuiltinActionResult,
  SparkBuiltinMcpId,
  SparkBuiltinMcpStatus,
  SparkBuiltinRuntime,
  AppPreferences,
  AppSettings,
  AppState,
  AutomationDetail,
  AutomationWorkerInfo,
  LoomStepResult,
  TestStepInput,
  AutomationPrecheckResult,
  TestPrecheckInput,
  RunBoard,
  RunBoardChangedPayload,
  RunBoardUpdateInput,
  RunBoardUpdateResult,
  CoraMemoryScope,
  CoraMemoryStatus,
  CoraProfile,
  CoraProfileCreateInput,
  CoraProfileDeleteResult,
  CoraProfileDocumentView,
  CreateEntryInput,
  CreateStepInput,
  CreateRunInput,
  CreateScheduledJobInput,
  CreateWorkerTaskInput,
  DeleteWorkerSessionInput,
  DeleteWorkerSessionResult,
  FileListResult,
  HomeFileSearchResult,
  PathPickResult,
  PathQueryResult,
  DesktopOpenPathOutcome,
  DesktopOpenPathRequest,
  HomePickResult,
  FsChangeEvent,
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
  GitRemoteUpdatedPayload,
  GitStashList,
  GitStatus,
  LaunchWorkerAttemptInput,
  MarkRunSeenInput,
  NavigationTarget,
  NativeCliAccountDeleteResult,
  NativeCliAccountMutationResult,
  NativeCliAccountProfileInput,
  NativeCliAccountRenameInput,
  NativeCliAccountsInspection,
  OpenRouterValidationInput,
  OpenRouterValidationResult,
  NotificationCenterEntry,
  NotificationCenterSummary,
  NotificationViewSnapshot,
  NotificationSoundKind,
  NotifyEvent,
  UpdateChatBackendInput,
  UpdateCoraWhiteboardInput,
  ExportCoraWhiteboardFileInput,
  ExportFileDialogInput,
  ImportedCoraWhiteboardFile,
  WorkerSessionSummary,
  PiSubscriptionAddAccountInput,
  PiRuntimeInstallEvent,
  PiSubscriptionAuthEvent,
  PiCatalogModel,
  WorkerModelCatalog,
  PiSubscriptionDeleteAccountInput,
  PiSubscriptionShareLoginInput,
  PiSubscriptionMakeDefaultInput,
  PiSubscriptionOverview,
  PiSubscriptionProvider,
  PiSubscriptionProfileLoginRequest,
  PiSubscriptionReconnectAccountInput,
  PiSubscriptionRenameAccountInput,
  PiUsageOverview,
  PiCodexResetResult,
  PrefKey,
  PreferencesChange,
  PrepareWorkerTaskInput,
  PtyExitInfo,
  PtyResourceSnapshot,
  SystemResourceSnapshot,
  SystemResourceSnapshotOptions,
  RenameRunInput,
  ResumeRunInput,
  RenameFileInput,
  LiveWorkerActivity,
  RunState,
  RuntimeState,
  ScheduledJob,
  SearchHit,
  SearchOptions,
  SearchSummary,
  ShellInfo,
  SparkEvent,
  StartAutopilotInput,
  StartSearchResponse,
  TerminalAgentAttentionPayload,
  TerminalAgentStatePayload,
  UiAttentionSnapshot,
  UndoToCheckpointInput,
  UndoToCheckpointResult,
  UpdateScheduledJobInput,
  WorkerReport,
  WorkerTaskEnvelope,
  AgentWorktreeEvent,
} from "@shared/types";

type PtyDataHandler = (data: Uint8Array | string) => void;
type PtyReplayHandler = (info: { bytes: number }) => void;
type PtyExitHandler = (info: PtyExitInfo) => void;
type HostResumeHandler = (info: {
  reason: "resume" | "unlock-screen" | "window-visible";
  at: number;
}) => void;
type OrchestrationEventHandler = (event: SparkEvent) => void;
type FsChangeHandler = (event: FsChangeEvent) => void;
type WindowStateHandler = (state: { maximized: boolean }) => void;
type PreferencesChangeHandler = (change: PreferencesChange) => void;
type InAppNotificationHandler = (payload: NotifyEvent) => void;
type NotificationSoundHandler = (info: { kind: NotificationSoundKind }) => void;
// Hits arrive batched (one IPC message per ~100 hits or per ~24ms) — see
// `streamGrep` in the main process. The handler receives the whole batch.
type SearchHitHandler = (hits: SearchHit[]) => void;
type SearchDoneHandler = (summary: SearchSummary) => void;

// electron-updater event surface. The main process narrows each
// autoUpdater.on(...) callback into one of these `kind` strings and bundles
// the relevant fields under `payload`. Renderer treats payload as an opaque
// bag and inspects only the fields it cares about per kind.
export type UpdaterEventKind =
  | "checking-for-update"
  | "update-available"
  | "update-not-available"
  | "download-progress"
  | "update-downloaded"
  | "error"
  | "restart-waiting"
  | "restart-cancelled"
  | "restart-starting";

export interface UpdaterEvent {
  kind: UpdaterEventKind;
  payload?: unknown;
}

type UpdaterEventHandler = (event: UpdaterEvent) => void;

export interface SearchStartCallbacks {
  onHit: SearchHitHandler;
  onDone: SearchDoneHandler;
}

export interface SearchHandle {
  searchId: string;
  /** Cancels the search and removes the streaming listeners. */
  cancel: () => Promise<void>;
}

function isMissingIpcHandlerError(err: unknown, channel: string): boolean {
  const message = err instanceof Error ? err.message : String(err);
  return message.includes(`No handler registered for '${channel}'`);
}

// One SessionStart hook record from the pane → session-identity registry
// (src/main/agent-session-registry.ts). Mirrors that module's shape; kept
// local so the preload stays free of main-process imports.
interface AgentSessionStartRecord {
  paneId: string;
  runtime: "claude" | "codex" | "pi";
  nativeClaudeProfileId?: string;
  nativeCodexProfileId?: string;
  active?: boolean;
  restoreOnBoot?: boolean;
  sessionId: string;
  transcriptPath?: string;
  cwd?: string;
  // "startup" | "resume" | "clear" | "compact" (SessionStart's `source`).
  source?: string;
  timestamp: string;
}

const api = {
  onboarding: {
    load: (): Promise<import("@shared/onboarding").OnboardingProgress> => ipcRenderer.invoke("onboarding:load"),
    save: (value: import("@shared/onboarding").OnboardingProgress): Promise<import("@shared/onboarding").OnboardingProgress> => ipcRenderer.invoke("onboarding:save", value),
    check: (): Promise<import("@shared/onboarding").SetupSnapshot> => ipcRenderer.invoke("onboarding:check"),
    install: (tool: import("@shared/onboarding").SetupToolId): Promise<import("@shared/onboarding").SetupInstallStatus> => ipcRenderer.invoke("onboarding:install", tool),
    installStatus: (): Promise<import("@shared/onboarding").SetupInstallStatus | null> => ipcRenderer.invoke("onboarding:install-status"),
  },
  state: {
    load: (): Promise<AppState> => ipcRenderer.invoke("state:load"),
    save: (state: AppState): Promise<void> => ipcRenderer.invoke("state:save", state),
    // Main-side clients such as the `cora` CLI can create a workspace while
    // the renderer is already open. Push the authoritative state immediately
    // so the new Cora session appears without requiring an app restart.
    onChanged: (handler: (state: AppState) => void): (() => void) => {
      const listener = (_event: Electron.IpcRendererEvent, state: AppState) => handler(state);
      ipcRenderer.on("state:changed", listener);
      return () => ipcRenderer.off("state:changed", listener);
    },
  },
  workspace: {
    // An agent created or removed a worktree through the Codara Studio MCP.
    // The rail itself follows state:changed; this only carries the toast.
    onAgentEvent: (handler: (event: AgentWorktreeEvent) => void): (() => void) => {
      const listener = (_event: Electron.IpcRendererEvent, payload: AgentWorktreeEvent) => handler(payload);
      ipcRenderer.on("workspace:agentEvent", listener);
      return () => ipcRenderer.off("workspace:agentEvent", listener);
    },
  },
  settings: {
    load: (): Promise<AppSettings> => ipcRenderer.invoke("settings:load"),
    save: (settings: AppSettings): Promise<AppSettings> => ipcRenderer.invoke("settings:save", settings),
    // A paired phone can flip a global setting (fast mode) while the renderer
    // is open. Push the saved record so the composer bolt and App's settings
    // copy re-hydrate instead of reverting it on the next Settings save.
    onChanged: (handler: (settings: AppSettings) => void): (() => void) => {
      const listener = (_event: Electron.IpcRendererEvent, settings: AppSettings) =>
        handler(settings);
      ipcRenderer.on("settings:changed", listener);
      return () => ipcRenderer.off("settings:changed", listener);
    },
  },
  openRouter: {
    validate: (input: OpenRouterValidationInput): Promise<OpenRouterValidationResult> =>
      ipcRenderer.invoke("openrouter:validate", input),
    coraModels: (): Promise<string[]> => ipcRenderer.invoke("openrouter:cora-models"),
  },
  // READ-ONLY leftover check for the retired "Use the Active account in your
  // terminal" feature. Codara never writes to shell startup files; this only
  // reports a block the removed feature left behind so the user can delete it.
  nativeCliShellLeftover: {
    status: (): Promise<NativeCliShellProfileLeftover | null> =>
      ipcRenderer.invoke("native-cli-shell-leftover:status"),
  },
  // A plain `claude` in other terminals uses the active Claude account.
  claudeFollow: {
    status: (): Promise<ClaudeFollowStatus> => ipcRenderer.invoke("claude-follow:status"),
    set: (enabled: boolean): Promise<ClaudeFollowStatus> =>
      ipcRenderer.invoke("claude-follow:set", { enabled }),
  },
  nativeCliAccounts: {
    inspect: (): Promise<NativeCliAccountsInspection> =>
      ipcRenderer.invoke("native-cli-accounts:inspect"),
    rename: (
      input: NativeCliAccountRenameInput,
    ): Promise<NativeCliAccountMutationResult> =>
      ipcRenderer.invoke("native-cli-accounts:rename", input),
    // Only a terminal-only half (a managed profile no account links) is
    // deleted here; a paired one is deleted with its account. Sign-in,
    // switch and sign-out are account actions on piSubscriptions.
    delete: (
      input: NativeCliAccountProfileInput,
    ): Promise<NativeCliAccountDeleteResult> =>
      ipcRenderer.invoke("native-cli-accounts:delete", input),
    onChanged: (handler: () => void): (() => void) => {
      const listener = () => handler();
      ipcRenderer.on("native-cli-accounts:changed", listener);
      return () => ipcRenderer.off("native-cli-accounts:changed", listener);
    },
  },
  piSubscriptions: {
    status: (): Promise<PiSubscriptionOverview> => ipcRenderer.invoke("pi-subscriptions:status"),
    addAccount: (
      input: PiSubscriptionAddAccountInput,
    ): Promise<PiSubscriptionProfileLoginRequest> =>
      ipcRenderer.invoke("pi-subscriptions:add-account", input),
    reconnectAccount: (
      input: PiSubscriptionReconnectAccountInput,
    ): Promise<PiSubscriptionProfileLoginRequest> =>
      ipcRenderer.invoke("pi-subscriptions:reconnect-account", input),
    renameAccount: (
      input: PiSubscriptionRenameAccountInput,
    ): Promise<PiSubscriptionOverview> =>
      ipcRenderer.invoke("pi-subscriptions:rename-account", input),
    makeDefault: (
      input: PiSubscriptionMakeDefaultInput,
    ): Promise<PiSubscriptionOverview> =>
      ipcRenderer.invoke("pi-subscriptions:make-default", input),
    deleteAccount: (
      input: PiSubscriptionDeleteAccountInput,
    ): Promise<PiSubscriptionOverview> =>
      ipcRenderer.invoke("pi-subscriptions:delete-account", input),
    // The System login (the CLI's own ~/.claude or ~/.codex login): use it
    // as is for new sessions, add it as a Codara account, or hide the offer.
    // None of them changes that login.
    useSystemLogin: (provider: PiSubscriptionProvider): Promise<PiSubscriptionOverview> =>
      ipcRenderer.invoke("pi-subscriptions:use-system-login", { provider }),
    addSystemAccount: (provider: PiSubscriptionProvider): Promise<PiSubscriptionOverview> =>
      ipcRenderer.invoke("pi-subscriptions:add-system-account", { provider }),
    dismissSystemOffer: (provider: PiSubscriptionProvider): Promise<PiSubscriptionOverview> =>
      ipcRenderer.invoke("pi-subscriptions:dismiss-system-offer", { provider }),
    // Give a half account its other half: a Cora row gets a Claude Code
    // profile, or a terminal-only Claude Code profile gets a Cora row.
    shareLogin: (
      input: PiSubscriptionShareLoginInput,
    ): Promise<PiSubscriptionOverview> =>
      ipcRenderer.invoke("pi-subscriptions:share-login", input),
    respond: (input: { requestId: string; promptId: string; value: string }): Promise<void> =>
      ipcRenderer.invoke("pi-subscriptions:respond", input),
    // Without a request id, cancels every sign-in this window has open.
    cancel: (requestId?: string): Promise<void> =>
      ipcRenderer.invoke("pi-subscriptions:cancel", { requestId }),
    // Re-sends this window's open sign-in as events; resolves to its request.
    resumeLogin: (): Promise<PiSubscriptionProfileLoginRequest | null> =>
      ipcRenderer.invoke("pi-subscriptions:resume-login"),
    onEvent: (handler: (event: PiSubscriptionAuthEvent) => void): (() => void) => {
      const listener = (_event: Electron.IpcRendererEvent, authEvent: PiSubscriptionAuthEvent) =>
        handler(authEvent);
      ipcRenderer.on("pi-subscriptions:event", listener);
      return () => ipcRenderer.off("pi-subscriptions:event", listener);
    },
    installRuntime: (): Promise<PiSubscriptionOverview> =>
      ipcRenderer.invoke("pi-runtime:install"),
    usage: (force = false): Promise<PiUsageOverview> =>
      ipcRenderer.invoke("pi-subscriptions:usage", { force }),
    // Spends one of the account's Codex rate-limit resets, the one named by
    // creditId when given; the caller has already asked the user to confirm.
    redeemCodexReset: (profileId: string, creditId: string): Promise<PiCodexResetResult> =>
      ipcRenderer.invoke("pi-subscriptions:codex-reset", { profileId, creditId }),
    // Returns [] rather than throwing when Pi is absent, so the picker falls
    // back to its curated rows instead of failing to render.
    catalog: (force = false): Promise<PiCatalogModel[]> =>
      ipcRenderer.invoke("pi-models:catalog", { force }).catch(() => []),
    onRuntimeInstallEvent: (handler: (event: PiRuntimeInstallEvent) => void): (() => void) => {
      const listener = (_event: Electron.IpcRendererEvent, installEvent: PiRuntimeInstallEvent) =>
        handler(installEvent);
      ipcRenderer.on("pi-runtime:install-event", listener);
      return () => ipcRenderer.off("pi-runtime:install-event", listener);
    },
  },
  workerModels: {
    catalog: (force = false): Promise<WorkerModelCatalog> =>
      ipcRenderer.invoke("worker-models:catalog", { force }),
  },
  usageAnalytics: {
    // Scans the provider CLIs' on-disk transcripts. Cold scans take seconds on
    // a large history, so callers show a scanning state rather than assuming
    // this resolves promptly.
    summary: (input: UsageSummaryInput): Promise<UsageSummary> =>
      ipcRenderer.invoke("usage-analytics:summary", input),
    // When each limit window runs out. Null while the usageForecast
    // preference is off. The first read scans transcripts and takes seconds.
    forecast: (): Promise<UsageForecastReport | null> =>
      ipcRenderer.invoke("usage-forecast:read"),
  },
  agents: {
    sync: (input?: { cwd?: string | null; dryRun?: boolean }): Promise<AgentSyncResult> =>
      ipcRenderer.invoke("agents:sync", input ?? {}).catch((err: unknown) => {
        if (!isMissingIpcHandlerError(err, "agents:sync")) throw err;
        const now = new Date().toISOString();
        return {
          startedAt: now,
          completedAt: now,
          mcp: { toClaude: [], toCodex: [], skipped: [], errors: ["Restart Codara to enable agent sync."] },
          skills: { toClaude: [], toCodex: [], skipped: [], errors: ["Restart Codara to enable agent sync."] },
        };
      }),
    assets: (input?: { cwd?: string | null }): Promise<AgentAssetInventory> =>
      ipcRenderer.invoke("agents:assets", input ?? {}).catch((err: unknown) => {
        if (isMissingIpcHandlerError(err, "agents:assets")) return { mcp: [], skills: [] };
        throw err;
      }),
    deleteAsset: (id: string): Promise<AgentAssetDeleteResult> =>
      ipcRenderer.invoke("agents:deleteAsset", { id }).catch((err: unknown) => {
        if (isMissingIpcHandlerError(err, "agents:deleteAsset")) {
          return { ok: false, deleted: [], error: "Restart Codara to enable agent asset deletion." };
        }
        throw err;
      }),
    installAsset: (id: string, target: "claude" | "codex" | "grok"): Promise<AgentAssetInstallResult> =>
      ipcRenderer.invoke("agents:installAsset", { id, target }).catch((err: unknown) => {
        if (isMissingIpcHandlerError(err, "agents:installAsset")) {
          return { ok: false, installed: [], error: "Restart Codara to enable installing to another runtime." };
        }
        throw err;
      }),
    mcpTargets: (input?: { cwd?: string | null }): Promise<AgentMcpTarget[]> =>
      ipcRenderer.invoke("agents:mcpTargets", input ?? {}).catch((err: unknown) => {
        if (isMissingIpcHandlerError(err, "agents:mcpTargets")) return [];
        throw err;
      }),
    mcpDetail: (id: string): Promise<AgentMcpServerDetail | null> =>
      ipcRenderer.invoke("agents:mcpDetail", { id }).catch((err: unknown) => {
        if (isMissingIpcHandlerError(err, "agents:mcpDetail")) return null;
        throw err;
      }),
    saveMcpServer: (input: {
      cwd?: string | null;
      targetId: string;
      server: AgentMcpServerDraft;
      replaceId?: string | null;
    }): Promise<AgentMcpSaveResult> =>
      ipcRenderer.invoke("agents:saveMcpServer", input).catch((err: unknown) => {
        if (isMissingIpcHandlerError(err, "agents:saveMcpServer")) {
          return { ok: false, error: "Restart Codara to enable adding MCP servers." };
        }
        throw err;
      }),
    piMcpPreview: (input?: { cwd?: string | null }): Promise<AgentPiMcpPreview> =>
      ipcRenderer.invoke("agents:piMcpPreview", input ?? {}).catch((err: unknown) => {
        if (!isMissingIpcHandlerError(err, "agents:piMcpPreview")) throw err;
        return { cora: [], worker: [], maxServers: 0, errors: ["Restart Codara to see which servers reach Cora."] };
      }),
    probeMcp: (input: AgentMcpProbeRequest): Promise<AgentMcpProbeResult> =>
      ipcRenderer.invoke("agents:probeMcp", input).catch((err: unknown) => {
        if (!isMissingIpcHandlerError(err, "agents:probeMcp")) throw err;
        return { ok: false, tools: [], durationMs: 0, error: "Restart Codara to enable testing MCP servers." };
      }),
    parseMcpSnippet: (text: string): Promise<AgentMcpSnippetParseResult> =>
      ipcRenderer.invoke("agents:parseMcpSnippet", { text }).catch((err: unknown) => {
        if (!isMissingIpcHandlerError(err, "agents:parseMcpSnippet")) throw err;
        return { ok: false, error: "Restart Codara to paste server definitions." };
      }),
    mcpImportCandidates: (input?: { cwd?: string | null }): Promise<AgentMcpImportCandidate[]> =>
      ipcRenderer.invoke("agents:mcpImportCandidates", input ?? {}).catch((err: unknown) => {
        if (isMissingIpcHandlerError(err, "agents:mcpImportCandidates")) return [];
        throw err;
      }),
    importMcp: (input: { cwd?: string | null; ids: string[] }): Promise<AgentMcpImportResult> =>
      ipcRenderer.invoke("agents:importMcp", input).catch((err: unknown) => {
        if (!isMissingIpcHandlerError(err, "agents:importMcp")) throw err;
        return { ok: false, imported: [], skipped: [], error: "Restart Codara to import MCP servers." };
      }),
    createSkill: (input: AgentSkillCreateInput): Promise<AgentSkillWriteResult> =>
      ipcRenderer.invoke("agents:createSkill", input).catch((err: unknown) => {
        if (!isMissingIpcHandlerError(err, "agents:createSkill")) throw err;
        return { ok: false, error: "Restart Codara to add skills." };
      }),
    importSkill: (source: AgentSkillImportSource): Promise<AgentSkillWriteResult> =>
      ipcRenderer.invoke("agents:importSkill", source).catch((err: unknown) => {
        if (!isMissingIpcHandlerError(err, "agents:importSkill")) throw err;
        return { ok: false, error: "Restart Codara to import skills." };
      }),
    pickSkillArchive: (): Promise<string | null> => ipcRenderer.invoke("dialog:openSkillArchive"),
    builtins: (): Promise<SparkBuiltinMcpStatus[]> =>
      ipcRenderer.invoke("agents:builtins").catch((err: unknown) => {
        if (isMissingIpcHandlerError(err, "agents:builtins")) return [];
        throw err;
      }),
    installBuiltin: (
      id: SparkBuiltinMcpId,
      runtime: SparkBuiltinRuntime,
    ): Promise<SparkBuiltinActionResult> =>
      ipcRenderer.invoke("agents:installBuiltin", { id, runtime }).catch((err: unknown) => {
        if (isMissingIpcHandlerError(err, "agents:installBuiltin")) {
          return { ok: false, error: "Restart Codara to enable installing built-in MCP servers." };
        }
        throw err;
      }),
    uninstallBuiltin: (
      id: SparkBuiltinMcpId,
      runtime: SparkBuiltinRuntime,
    ): Promise<SparkBuiltinActionResult> =>
      ipcRenderer.invoke("agents:uninstallBuiltin", { id, runtime }).catch((err: unknown) => {
        if (isMissingIpcHandlerError(err, "agents:uninstallBuiltin")) {
          return { ok: false, error: "Restart Codara to enable removing built-in MCP servers." };
        }
        throw err;
      }),
  },
  // Cora's writable memory files. Reads and mutations both resolve to the
  // fresh status pair for both tiers, so a toggle or a clear needs no follow-up
  // read. Content is edited in the editor, not through this bridge.
  // `profileId` picks whose memory; leaving it out means the default profile
  // for new chats.
  memory: {
    get: (workspaceId: string | null, profileId?: string): Promise<CoraMemoryStatus> =>
      ipcRenderer.invoke("memory:get", { workspaceId, profileId }),
    setEnabled: (
      scope: CoraMemoryScope,
      workspaceId: string | null,
      enabled: boolean,
      profileId?: string,
    ): Promise<CoraMemoryStatus> =>
      ipcRenderer.invoke("memory:setEnabled", { scope, workspaceId, enabled, profileId }),
    clear: (
      scope: CoraMemoryScope,
      workspaceId: string | null,
      includeUserLines: boolean,
      profileId?: string,
    ): Promise<CoraMemoryStatus> =>
      ipcRenderer.invoke("memory:clear", { scope, workspaceId, includeUserLines, profileId }),
    ensureFile: (
      scope: CoraMemoryScope,
      workspaceId: string | null,
      profileId?: string,
    ): Promise<string> =>
      ipcRenderer.invoke("memory:ensureFile", { scope, workspaceId, profileId }),
    // What Cora learned by itself, under the two files. Each mutation
    // resolves to the fresh view.
    items: (workspaceId: string | null, profileId?: string): Promise<MemoryItemsView> =>
      ipcRenderer.invoke("memory:items", { workspaceId, profileId }),
    updateItem: (
      workspaceId: string | null,
      id: string,
      patch: MemoryItemPatch,
      profileId?: string,
    ): Promise<MemoryItemsView> =>
      ipcRenderer.invoke("memory:items:update", { workspaceId, id, patch, profileId }),
    deleteItem: (workspaceId: string | null, id: string, profileId?: string): Promise<MemoryItemsView> =>
      ipcRenderer.invoke("memory:items:delete", { workspaceId, id, profileId }),
    addItem: (
      workspaceId: string | null,
      input: { scope: MemoryItemScope; kind?: MemoryItemKind; text: string },
      profileId?: string,
    ): Promise<MemoryItemsView> =>
      ipcRenderer.invoke("memory:items:add", { workspaceId, profileId, ...input }),
    setLearning: (
      workspaceId: string | null,
      patch: Partial<MemoryLearningSettings>,
      profileId?: string,
    ): Promise<MemoryItemsView> =>
      ipcRenderer.invoke("memory:learning:set", { workspaceId, patch, profileId }),
    clearRunHistory: (workspaceId: string, profileId?: string): Promise<MemoryItemsView> =>
      ipcRenderer.invoke("memory:runHistory:clear", { workspaceId, profileId }),
    runItems: (runId: string): Promise<{ profileId: string; items: CoraMemoryItem[] }> =>
      ipcRenderer.invoke("memory:runItems", { runId }),
    onItemsChanged: (handler: (event: { profileId: string }) => void): (() => void) => {
      const listener = (_event: unknown, payload: { profileId: string }) => handler(payload);
      ipcRenderer.on("memory:items-changed", listener);
      return () => ipcRenderer.off("memory:items-changed", listener);
    },
  },
  coraProfiles: {
    onChanged: (handler: () => void): (() => void) => {
      const listener = () => handler();
      ipcRenderer.on("cora-profiles:changed", listener);
      return () => ipcRenderer.off("cora-profiles:changed", listener);
    },
    list: (): Promise<CoraProfile[]> => ipcRenderer.invoke("cora-profiles:list"),
    create: (input: CoraProfileCreateInput): Promise<CoraProfile[]> =>
      ipcRenderer.invoke("cora-profiles:create", input),
    use: (reference: string): Promise<CoraProfile[]> =>
      ipcRenderer.invoke("cora-profiles:use", reference),
    delete: (reference: string): Promise<CoraProfileDeleteResult> =>
      ipcRenderer.invoke("cora-profiles:delete", reference),
    readDocument: (reference: string): Promise<CoraProfileDocumentView> =>
      ipcRenderer.invoke("cora-profiles:readDocument", reference),
    saveDocument: (
      reference: string,
      revision: string,
      content: string,
    ): Promise<CoraProfileDocumentView> =>
      ipcRenderer.invoke("cora-profiles:saveDocument", { reference, revision, content }),
  },
  preferences: {
    load: (): Promise<AppPreferences> => ipcRenderer.invoke("preferences:load"),
    set: <K extends PrefKey>(
      key: K,
      value: AppPreferences[K],
    ): Promise<AppPreferences> => ipcRenderer.invoke("preferences:set", { key, value }),
    onChanged: (handler: PreferencesChangeHandler): (() => void) => {
      const listener = (_e: Electron.IpcRendererEvent, change: PreferencesChange) =>
        handler(change);
      ipcRenderer.on("preferences:changed", listener);
      return () => ipcRenderer.off("preferences:changed", listener);
    },
  },
  // Renderer surface of the unified notifications pipeline: the two
  // renderer-side delivery channels (in-app toast + embedded sound clip),
  // the click-routing target push ("notify:focus", fired by native
  // notification clicks for every kind), and the notification-center store.
  notifications: {
    onInAppNotification: (handler: InAppNotificationHandler): (() => void) => {
      const listener = (
        _e: Electron.IpcRendererEvent,
        payload: NotifyEvent,
      ) => handler(payload);
      ipcRenderer.on("notification:in-app", listener);
      return () => ipcRenderer.off("notification:in-app", listener);
    },
    onNotificationSound: (handler: NotificationSoundHandler): (() => void) => {
      const listener = (
        _e: Electron.IpcRendererEvent,
        info: { kind: NotificationSoundKind },
      ) => handler(info);
      ipcRenderer.on("notification:sound", listener);
      return () => ipcRenderer.off("notification:sound", listener);
    },
    // Where a clicked notification should navigate. Main sends this after
    // focusing the window (native-notification clicks); the renderer's
    // single routing listener dispatches on the target type. entryId is the
    // center row the notification belongs to.
    onFocusTarget: (
      handler: (target: NavigationTarget, entryId?: string) => void,
    ): (() => void) => {
      const listener = (
        _e: Electron.IpcRendererEvent,
        target: NavigationTarget,
        entryId?: unknown,
      ) => handler(target, typeof entryId === "string" ? entryId : undefined);
      ipcRenderer.on("notify:focus", listener);
      return () => ipcRenderer.off("notify:focus", listener);
    },
    // Notification-center history (persisted main-side, capped at 200 rows,
    // repeats folded per source, aged out after a week once read).
    list: (): Promise<NotificationCenterEntry[]> => ipcRenderer.invoke("notify:list"),
    summary: (): Promise<NotificationCenterSummary> => ipcRenderer.invoke("notify:summary"),
    markRead: (id: string): Promise<void> => ipcRenderer.invoke("notify:markRead", id),
    setRead: (ids: string[], read: boolean): Promise<void> =>
      ipcRenderer.invoke("notify:setRead", { ids, read }),
    markAllRead: (): Promise<void> => ipcRenderer.invoke("notify:markAllRead"),
    // Dismiss rows. Only an explicit Dismiss or Clear all removes history;
    // opening or viewing a row marks it read and keeps it.
    remove: (id: string | string[]): Promise<void> => ipcRenderer.invoke("notify:remove", id),
    clear: (): Promise<void> => ipcRenderer.invoke("notify:clear"),
    // Settle open questions whose pane, run or workspace this window can no
    // longer find, so main stops counting them toward the dock badge.
    settle: (ids: string[]): Promise<void> => ipcRenderer.invoke("notify:settle", ids),
    restore: (entries: NotificationCenterEntry[]): Promise<void> =>
      ipcRenderer.invoke("notify:restore", entries),
    // Mark read every row whose target is the surface now on screen.
    markViewed: (view: NotificationViewSnapshot): Promise<void> =>
      ipcRenderer.invoke("notify:markViewed", view),
    mute: (key: string, label: string, durationMs: number): Promise<void> =>
      ipcRenderer.invoke("notify:mute", { key, label, durationMs }),
    unmute: (key: string): Promise<void> => ipcRenderer.invoke("notify:unmute", key),
    onCenterUpdated: (
      handler: (summary: NotificationCenterSummary) => void,
    ): (() => void) => {
      const listener = (
        _e: Electron.IpcRendererEvent,
        summary: NotificationCenterSummary,
      ) => handler(summary);
      ipcRenderer.on("notify:center-updated", listener);
      return () => ipcRenderer.off("notify:center-updated", listener);
    },
  },
  shells: {
    list: (): Promise<ShellInfo[]> => ipcRenderer.invoke("shells:list"),
    default: (): Promise<ShellInfo | null> => ipcRenderer.invoke("shells:default"),
    // Returns the user's default shell with bundled OSC 7/133/633/8888
    // shell-integration wired in via cwd-staged scripts. Used by the bottom
    // terminal strip so a fresh interactive pane gets cwd/prompt/open-file
    // markers without touching the orchestration shell list.
    integratedDefault: (): Promise<ShellInfo> =>
      ipcRenderer.invoke("shells:integratedDefault"),
  },
  dialog: {
    openDirectory: (defaultPath?: string): Promise<string | null> =>
      ipcRenderer.invoke("dialog:openDirectory", defaultPath),    openSshKey: (): Promise<string | null> => ipcRenderer.invoke("dialog:openSshKey"),
    exportWhiteboard: (input: ExportCoraWhiteboardFileInput): Promise<string | null> =>
      ipcRenderer.invoke("dialog:exportWhiteboard", input),
    importWhiteboard: (defaultPath?: string): Promise<ImportedCoraWhiteboardFile | null> =>
      ipcRenderer.invoke("dialog:importWhiteboard", defaultPath),
    // Generic dialog-based export for renderer-produced artifacts (board
    // images, …): prompts for a destination and writes utf8 text or base64
    // bytes. See dialog:exportFile in ipc.ts.
    exportFile: (input: ExportFileDialogInput): Promise<string | null> =>
      ipcRenderer.invoke("dialog:exportFile", input),
  },
  attachments: {
    savePastedImage: (input: { dataUrl: string; name?: string }): Promise<string> =>
      ipcRenderer.invoke("attachments:savePastedImage", input),
  },
  drawing: {
    save: (input: { dataUrl: string }): Promise<string> =>
      ipcRenderer.invoke("drawing:save", input),
  },
  fs: {
    list: (dir: string): Promise<FsEntry[]> => ipcRenderer.invoke("fs:list", dir),
    listFiles: (root: string): Promise<FileListResult> =>
      ipcRenderer.invoke("fs:listFiles", root),
    readText: (path: string): Promise<FsFileContent> => ipcRenderer.invoke("fs:readText", path),
    // Trailing-window read for the live log tails, which poll a growing file
    // and only render the last few tens of KB.
    readTextTail: (path: string, maxBytes: number): Promise<FsFileContent> =>
      ipcRenderer.invoke("fs:readTextTail", { path, maxBytes }),
    readEx: (path: string): Promise<FsReadResult> => ipcRenderer.invoke("fs:readEx", path),
    // Resolve a dropped File's absolute filesystem path. `File.path` was removed
    // under the sandbox in Electron 32; webUtils.getPathForFile is the supported
    // replacement (Electron 30+, synchronous, callable from a sandboxed preload).
    // Used by the terminal's Finder drag-and-drop (iTerm2-style path insertion).
    getPathForFile: (file: File): string => webUtils.getPathForFile(file),
    // Existence probe used by the terminal's file-link provider. `baseDir`
    // is the resolution base for relative targets (the tracked cwd of the
    // pane); absolute targets ignore it. Returns `{exists:false}` for any
    // path that fails the read sandbox so the caller can simply not light
    // up the link.
    pathExists: (input: { target: string; baseDir?: string }): Promise<{
      exists: boolean;
      isFile: boolean;
      resolved: string;
    }> => ipcRenderer.invoke("fs:pathExists", input),
    // True when the file is a secret by its name, a link on the way to it or
    // its real name: the editor then opens it as plain text only.
    isSecretFile: (path: string): Promise<boolean> => ipcRenderer.invoke("fs:isSecretFile", path),
    // Quick Open's "Elsewhere on this computer": file names under the home
    // folder (a newer call cancels the previous one), and opening a result,
    // which lets the editor read that one file.
    searchHome: (query: string, excludeRoot: string | null): Promise<HomeFileSearchResult> =>
      ipcRenderer.invoke("fs:searchHome", query, excludeRoot),
    searchPath: (query: string, cwd: string | null): Promise<PathQueryResult> =>
      ipcRenderer.invoke("fs:searchPath", query, cwd),
    cancelPathSearch: (): Promise<void> => ipcRenderer.invoke("fs:cancelPathSearch"),
    openPathPick: (target: string): Promise<PathPickResult> => ipcRenderer.invoke("fs:openPathPick", target),
    cancelHomeSearch: (): Promise<void> => ipcRenderer.invoke("fs:cancelHomeSearch"),
    openHomeSearchPick: (path: string): Promise<HomePickResult> => ipcRenderer.invoke("fs:openHomeSearchPick", path),
    // Size + mtime only — used by the file previewers, which load content
    // via file:// URLs and never round-trip bytes through IPC.
    statFile: (path: string): Promise<{ size: number; mtimeMs: number }> =>
      ipcRenderer.invoke("fs:statFile", path),
    // Raw bytes (capped main-side) — pdf.js document data and the blob-URL
    // fallback path for previews when file:// subresources are unavailable.
    readFileBytes: (path: string): Promise<Uint8Array> =>
      ipcRenderer.invoke("fs:readFileBytes", path),
    // Editor save. `expectedMtimeMs` (autosave) makes the write conditional:
    // the main process refuses with kind:"conflict" if the file on disk
    // changed since the buffer loaded. Omitted (manual save) = always write.
    writeText: (
      path: string,
      content: string,
      opts?: { expectedMtimeMs?: number },
    ): Promise<FsWriteResult> =>
      ipcRenderer.invoke("fs:writeText", { path, content, expectedMtimeMs: opts?.expectedMtimeMs }),
    renameFile: (input: RenameFileInput): Promise<FsEntry> =>
      ipcRenderer.invoke("fs:renameFile", input),
    deleteFile: (path: string): Promise<void> => ipcRenderer.invoke("fs:deleteFile", path),
    // Undoable delete: moves the entry into the app-owned delete stash and
    // returns a token undoDelete can restore it with. purgeDeleteStash moves
    // stashed payloads on to the OS trash once their undo slot is gone.
    deleteToStash: (
      path: string,
    ): Promise<{ token: string; originalPath: string; name: string; isDir: boolean }> =>
      ipcRenderer.invoke("fs:deleteToStash", path),
    undoDelete: (input: { token: string; originalPath: string }): Promise<FsEntry> =>
      ipcRenderer.invoke("fs:undoDelete", input),
    purgeDeleteStash: (tokens: string[]): Promise<void> =>
      ipcRenderer.invoke("fs:purgeDeleteStash", tokens),
    createFile: (input: CreateEntryInput): Promise<FsEntry> =>
      ipcRenderer.invoke("fs:createFile", input),
    createFolder: (input: CreateEntryInput): Promise<FsEntry> =>
      ipcRenderer.invoke("fs:createFolder", input),
    // Copy externally-dropped files/folders into a workspace directory.
    importEntries: (input: { destDir: string; sourcePaths: string[] }): Promise<FsEntry[]> =>
      ipcRenderer.invoke("fs:importEntries", input),
    // Move workspace-internal files/folders into another workspace directory
    // (drag-and-drop MOVE). Each source must already live inside a workspace
    // root; the main side renames (copy+delete across volumes) rather than copy.
    moveEntries: (input: { destDir: string; sourcePaths: string[] }): Promise<FsEntry[]> =>
      ipcRenderer.invoke("fs:moveEntries", input),
    // Begin a native OS drag-out of the given workspace paths so the user can
    // drop them onto the desktop or another app. Fire-and-forget: the main
    // process owns the drag session via webContents.startDrag.
    startDrag: (
      paths: string[],
      icon?: { dataUrl: string; scaleFactor?: number },
    ): void => ipcRenderer.send("fs:startDrag", paths, icon),
    // Watch roots are additive: a window watches its workspace root plus any
    // external Explorer folders, each armed/removed independently.
    addWatchRoot: (root: string): Promise<void> => ipcRenderer.invoke("fs:addWatchRoot", root),
    removeWatchRoot: (root: string): Promise<void> =>
      ipcRenderer.invoke("fs:removeWatchRoot", root),
    // The expanded folders of a watched root. Resolves with the ones that were
    // not watched until now, which the caller should re-list.
    setWatchedDirs: (root: string, dirs: string[]): Promise<string[]> =>
      ipcRenderer.invoke("fs:setWatchedDirs", root, dirs),
    // Keep fs:changed coming for a previewed file's folder, wherever it is.
    watchPreviewFile: (path: string): Promise<void> =>
      ipcRenderer.invoke("fs:watchPreviewFile", path),
    unwatchPreviewFile: (path: string): Promise<void> =>
      ipcRenderer.invoke("fs:unwatchPreviewFile", path),
    revealInOS: (path: string): Promise<void> => ipcRenderer.invoke("fs:revealInOS", path),
    // Opens the file in the system's app for its type; main refuses anything that could run.
    openInDefaultApp: (path: string): Promise<OpenInAppResult> => ipcRenderer.invoke("fs:openInDefaultApp", path),
    onChanged: (handler: FsChangeHandler): (() => void) => {
      const listener = (_e: Electron.IpcRendererEvent, event: FsChangeEvent) => handler(event);
      ipcRenderer.on("fs:changed", listener);
      return () => ipcRenderer.off("fs:changed", listener);
    },
  },
  git: {
    status: (cwd: string): Promise<GitStatus> => ipcRenderer.invoke("git:status", cwd),
    currentBranch: (cwd: string): Promise<string | null> =>
      ipcRenderer.invoke("git:currentBranch", cwd),
    signatures: (cwds: string[]): Promise<Record<string, string | null>> =>
      ipcRenderer.invoke("git:signatures", cwds),
    log: (cwd: string): Promise<GitLog> => ipcRenderer.invoke("git:log", cwd),
    diff: (
      cwd: string,
      path: string,
      staged: boolean,
      untracked: boolean,
    ): Promise<GitDiff> =>
      ipcRenderer.invoke("git:diff", { cwd, path, staged, untracked }),
    stage: (cwd: string, paths: string[]): Promise<GitOpResult> =>
      ipcRenderer.invoke("git:stage", { cwd, paths }),
    unstage: (cwd: string, paths: string[]): Promise<GitOpResult> =>
      ipcRenderer.invoke("git:unstage", { cwd, paths }),
    stageAll: (cwd: string): Promise<GitOpResult> =>
      ipcRenderer.invoke("git:stageAll", cwd),
    unstageAll: (cwd: string): Promise<GitOpResult> =>
      ipcRenderer.invoke("git:unstageAll", cwd),
    discard: (cwd: string, files: GitFileChange[]): Promise<GitOpResult> =>
      ipcRenderer.invoke("git:discard", { cwd, files }),
    /** Deletes a folded folder's new files, only if they are still exactly `files`. */
    discardFolder: (cwd: string, dir: string, files: string[]): Promise<GitOpResult> =>
      ipcRenderer.invoke("git:discardFolder", { cwd, dir, files }),
    commit: (cwd: string, message: string, amend?: boolean): Promise<GitOpResult> =>
      ipcRenderer.invoke("git:commit", { cwd, message, amend }),
    generateCommitMessage: (cwd: string): Promise<GitCommitMessageResult> =>
      ipcRenderer.invoke("git:generateCommitMessage", cwd),
    push: (cwd: string): Promise<GitOpResult> => ipcRenderer.invoke("git:push", cwd),
    pull: (cwd: string): Promise<GitOpResult> => ipcRenderer.invoke("git:pull", cwd),
    fetch: (cwd: string): Promise<GitOpResult> => ipcRenderer.invoke("git:fetch", cwd),
    // Main→renderer push: the background auto-fetcher moved remote refs for
    // the listed workspace roots (see git-auto-fetch.ts).
    onRemoteUpdated: (
      handler: (payload: GitRemoteUpdatedPayload) => void,
    ): (() => void) => {
      const listener = (_e: Electron.IpcRendererEvent, payload: GitRemoteUpdatedPayload) =>
        handler(payload);
      ipcRenderer.on("git:remote-updated", listener);
      return () => ipcRenderer.off("git:remote-updated", listener);
    },
    undoLastCommit: (cwd: string): Promise<GitOpResult> =>
      ipcRenderer.invoke("git:undoLastCommit", cwd),
    checkout: (cwd: string, ref: string): Promise<GitOpResult> =>
      ipcRenderer.invoke("git:checkout", { cwd, ref }),
    revert: (cwd: string, hash: string): Promise<GitOpResult> =>
      ipcRenderer.invoke("git:revert", { cwd, hash }),
    init: (cwd: string): Promise<GitOpResult> => ipcRenderer.invoke("git:init", cwd),

    // Branches
    branches: (cwd: string): Promise<GitBranchList> =>
      ipcRenderer.invoke("git:branches", cwd),
    checkoutBranch: (cwd: string, name: string): Promise<GitOpResult> =>
      ipcRenderer.invoke("git:checkoutBranch", { cwd, name }),
    createBranch: (
      cwd: string,
      name: string,
      opts?: { checkout?: boolean; startPoint?: string },
    ): Promise<GitOpResult> =>
      ipcRenderer.invoke("git:createBranch", {
        cwd,
        name,
        checkout: opts?.checkout,
        startPoint: opts?.startPoint,
      }),
    renameBranch: (cwd: string, oldName: string, newName: string): Promise<GitOpResult> =>
      ipcRenderer.invoke("git:renameBranch", { cwd, oldName, newName }),
    deleteBranch: (cwd: string, name: string, force?: boolean): Promise<GitOpResult> =>
      ipcRenderer.invoke("git:deleteBranch", { cwd, name, force }),
    mergeBranch: (cwd: string, name: string): Promise<GitOpResult> =>
      ipcRenderer.invoke("git:mergeBranch", { cwd, name }),

    // Copy-branch worktrees
    createCopyWorktree: (
      repoCwd: string,
      opts?: {
        checkoutBranch?: string;
        checkoutIsRemote?: boolean;
        newBranch?: string;
      },
    ): Promise<GitCopyWorktreeResult> =>
      ipcRenderer.invoke("git:createCopyWorktree", {
        repoCwd,
        checkoutBranch: opts?.checkoutBranch,
        checkoutIsRemote: opts?.checkoutIsRemote,
        newBranch: opts?.newBranch,
      }),
    removeCopyWorktree: (input: {
      repoCwd: string;
      worktreePath: string;
      branch: string;
      force?: boolean;
      deleteBranch?: boolean;
    }): Promise<GitRemoveWorktreeResult> => ipcRenderer.invoke("git:removeCopyWorktree", input),

    // Stash
    stashes: (cwd: string): Promise<GitStashList> => ipcRenderer.invoke("git:stashes", cwd),
    stashSave: (
      cwd: string,
      opts?: { message?: string; includeUntracked?: boolean },
    ): Promise<GitOpResult> =>
      ipcRenderer.invoke("git:stashSave", {
        cwd,
        message: opts?.message,
        includeUntracked: opts?.includeUntracked,
      }),
    stashApply: (cwd: string, ref: string): Promise<GitOpResult> =>
      ipcRenderer.invoke("git:stashApply", { cwd, ref }),
    stashPop: (cwd: string, ref: string): Promise<GitOpResult> =>
      ipcRenderer.invoke("git:stashPop", { cwd, ref }),
    stashDrop: (cwd: string, ref: string): Promise<GitOpResult> =>
      ipcRenderer.invoke("git:stashDrop", { cwd, ref }),

    // Commit inspection
    commitDetail: (cwd: string, hash: string): Promise<GitCommitDetailResult> =>
      ipcRenderer.invoke("git:commitDetail", { cwd, hash }),
    commitFileDiff: (cwd: string, hash: string, path: string): Promise<GitDiff> =>
      ipcRenderer.invoke("git:commitFileDiff", { cwd, hash, path }),

    // "Split into commits": AI plan + user-reviewed execution.
    splitPlan: (cwd: string): Promise<GitSplitPlanResult> =>
      ipcRenderer.invoke("git:splitPlan", { cwd }),
    splitExecute: (cwd: string, groups: GitSplitGroup[]): Promise<GitSplitExecuteResult> =>
      ipcRenderer.invoke("git:splitExecute", { cwd, groups }),

    // Per-file +added/−removed counts for the change lists (Hermes-style).
    diffStats: (cwd: string): Promise<GitDiffStats> =>
      ipcRenderer.invoke("git:diffStats", cwd),

    // What each checkout changed since its base, for the agent lanes.
    laneChanges: (cwds: string[]): Promise<Record<string, LaneChanges>> =>
      ipcRenderer.invoke("git:laneChanges", cwds),
    laneCollisions: (cwds: string[]): Promise<LaneCollisions> => ipcRenderer.invoke("git:laneCollisions", cwds),
    // The repositories Source Control may show: the workspace's, the ones
    // inside it, and the ones these pane folders are in.
    sourceRepos: (workspaceCwd: string, paneCwds: string[], picked: string | null = null): Promise<SourceRepoScan> =>
      ipcRenderer.invoke("git:sourceRepos", workspaceCwd, paneCwds, picked),

    // Partial staging + conflict resolution
    applyPatch: (
      cwd: string,
      patch: string,
      opts: { cached: boolean; reverse: boolean },
    ): Promise<GitOpResult> =>
      ipcRenderer.invoke("git:applyPatch", {
        cwd,
        patch,
        cached: opts.cached,
        reverse: opts.reverse,
      }),
    resolveConflict: (cwd: string, path: string, side: GitConflictSide): Promise<GitOpResult> =>
      ipcRenderer.invoke("git:resolveConflict", { cwd, path, side }),
  },
  github: {
    workQueue: (
      sourceWorkspaceId: string,
      refresh = false,
    ): Promise<GitHubWorkQueueStatus> =>
      ipcRenderer.invoke("github:workQueue", { sourceWorkspaceId, refresh }),
    pullRequestDetails: (
      cwd: string,
      pullRequestNumber: number,
    ): Promise<GitHubPullRequestDetails> =>
      ipcRenderer.invoke("github:pullRequestDetails", {
        cwd,
        pullRequestNumber,
      }),
    status: (
      cwd: string,
      options: { refresh?: boolean } = {},
    ): Promise<GitHubWorkspaceStatus> =>
      ipcRenderer.invoke("github:status", {
        cwd,
        refresh: options.refresh === true,
      }),
    shareDraft: (cwd: string): Promise<GitHubShareDraft> =>
      ipcRenderer.invoke("github:shareDraft", { cwd }),
    share: (cwd: string, input: GitHubShareInput): Promise<GitHubShareResult> =>
      ipcRenderer.invoke("github:share", { cwd, input }),
    markReady: (
      cwd: string,
      input: GitHubMarkReadyInput,
    ): Promise<GitHubMarkReadyResult> =>
      ipcRenderer.invoke("github:markReady", { cwd, input }),
    merge: (
      cwd: string,
      input: GitHubMergeInput,
    ): Promise<GitHubMergeResult> =>
      ipcRenderer.invoke("github:merge", { cwd, input }),
    startIssue: (input: StartGitHubIssueInput): Promise<StartGitHubIssueResult> =>
      ipcRenderer.invoke("github:startIssue", input),
    startPullRequest: (
      input: StartGitHubPullRequestInput,
    ): Promise<StartGitHubPullRequestResult> =>
      ipcRenderer.invoke("github:startPullRequest", input),
  },
  orchestration: {
    createRun: (input: CreateRunInput): Promise<RunState> =>
      ipcRenderer.invoke("orchestration:createRun", input),
    getRun: (runId: string): Promise<RunState | null> =>
      ipcRenderer.invoke("orchestration:getRun", runId),
    readWorkerPrompt: (runId: string, attemptId: string): Promise<string> =>
      ipcRenderer.invoke("orchestration:readWorkerPrompt", { runId, attemptId }),
    readWorkerLog: (
      runId: string,
      attemptId: string,
    ): Promise<{ text: string; truncated: boolean } | null> =>
      ipcRenderer.invoke("orchestration:readWorkerLog", { runId, attemptId }),
    stopWorkerAttempt: (runId: string, attemptId: string): Promise<RunState> =>
      ipcRenderer.invoke("orchestration:stopWorkerAttempt", { runId, attemptId }),
    retryWorkerTask: (runId: string, workerTaskId: string): Promise<RunState> =>
      ipcRenderer.invoke("orchestration:retryWorkerTask", { runId, workerTaskId }),
    listRuns: (workspaceId?: string): Promise<RunState[]> =>
      ipcRenderer.invoke("orchestration:listRuns", workspaceId),
    getLiveActivity: (workspaceId: string): Promise<LiveWorkerActivity[]> =>
      ipcRenderer.invoke("orchestration:getLiveActivity", workspaceId),
    listEvents: (runId: string): Promise<SparkEvent[]> =>
      ipcRenderer.invoke("orchestration:listEvents", runId),
    startAutopilot: (input: StartAutopilotInput): Promise<RunState> =>
      ipcRenderer.invoke("orchestration:startAutopilot", input),
    forcePauseRun: (runId: string): Promise<RunState> =>
      ipcRenderer.invoke("orchestration:forcePauseRun", runId),
    stopAndUndoPending: (runId: string): Promise<UndoToCheckpointResult> =>
      ipcRenderer.invoke("orchestration:stopAndUndoPending", runId),
    resumeRun: (input: ResumeRunInput): Promise<RunState> =>
      ipcRenderer.invoke("orchestration:resumeRun", input),
    addRunMessage: (input: AddRunMessageInput): Promise<RunState> =>
      ipcRenderer.invoke("orchestration:addRunMessage", input),
    answerRunQuestion: (input: AnswerRunQuestionInput): Promise<RunState> =>
      ipcRenderer.invoke("orchestration:answerRunQuestion", input),
    cancelQueuedMessage: (input: CancelQueuedMessageInput): Promise<CancelQueuedMessageResult> =>
      ipcRenderer.invoke("orchestration:cancelQueuedMessage", input),
    deliverQueuedMessagesNow: (runId: string): Promise<RunState> =>
      ipcRenderer.invoke("orchestration:deliverQueuedMessagesNow", runId),
    undoToCheckpoint: (input: UndoToCheckpointInput): Promise<UndoToCheckpointResult> =>
      ipcRenderer.invoke("orchestration:undoToCheckpoint", input),
    markRunSeen: (input: MarkRunSeenInput): Promise<RunState> =>
      ipcRenderer.invoke("orchestration:markRunSeen", input),
    renameRun: (input: RenameRunInput): Promise<RunState> =>
      ipcRenderer.invoke("orchestration:renameRun", input),
    updateWhiteboard: (input: UpdateCoraWhiteboardInput): Promise<RunState> =>
      ipcRenderer.invoke("orchestration:updateWhiteboard", input),
    updateChatBackend: (input: UpdateChatBackendInput): Promise<RunState> =>
      ipcRenderer.invoke("orchestration:updateChatBackend", input),
    createStep: (input: CreateStepInput): Promise<RunState> =>
      ipcRenderer.invoke("orchestration:createStep", input),
    createWorkerTask: (input: CreateWorkerTaskInput): Promise<RunState> =>
      ipcRenderer.invoke("orchestration:createWorkerTask", input),
    prepareWorkerTask: (input: PrepareWorkerTaskInput): Promise<WorkerTaskEnvelope> =>
      ipcRenderer.invoke("orchestration:prepareWorkerTask", input),
    launchWorkerAttempt: (input: LaunchWorkerAttemptInput): Promise<RunState> =>
      ipcRenderer.invoke("orchestration:launchWorkerAttempt", input),
    readWorkerReport: (path: string): Promise<WorkerReport | null> =>
      ipcRenderer.invoke("orchestration:readWorkerReport", path),
    // refuseLive: refuse a run that is working or that a Loom still holds (the session picker's cleanup).
    deleteRun: (runId: string, options?: { refuseLive?: boolean }): Promise<void> =>
      ipcRenderer.invoke("orchestration:deleteRun", runId, options),
    // Main coalesces token-cadence stream events into one IPC message on
    // "orchestration:events-batch" (see event-log.ts broadcast). Fan it back out
    // one event at a time, in journal order, so subscribers keep the same
    // per-event contract regardless of how the events crossed the boundary.
    onEvent: (handler: OrchestrationEventHandler): (() => void) => {
      const listener = (_e: Electron.IpcRendererEvent, event: SparkEvent) => handler(event);
      const batchListener = (_e: Electron.IpcRendererEvent, events: SparkEvent[]) => {
        for (const event of events) handler(event);
      };
      ipcRenderer.on("orchestration:event", listener);
      ipcRenderer.on("orchestration:events-batch", batchListener);
      return () => {
        ipcRenderer.off("orchestration:event", listener);
        ipcRenderer.off("orchestration:events-batch", batchListener);
      };
    },
  },
  // Cora Board: the per-chat kanban of task cards, persisted on
  // RunState.board (run-store). Two writers share one board — this renderer
  // and the chat's Cora (over the agent socket) — so every update carries the
  // revision it read and onChanged is the only reliable way to stay current.
  // get() also triggers the one-time legacy workspace-board adoption.
  board: {
    get: (runId: string): Promise<RunBoard> => ipcRenderer.invoke("board:get", runId),
    // Resolves ok:false with the current board when baseRevision went stale;
    // rebase onto result.board and re-send rather than treating it as an error.
    update: (
      input: RunBoardUpdateInput & { workspaceCwd?: string },
    ): Promise<RunBoardUpdateResult> => ipcRenderer.invoke("board:update", input),
    onChanged: (handler: (payload: RunBoardChangedPayload) => void): (() => void) => {
      const listener = (_e: Electron.IpcRendererEvent, payload: RunBoardChangedPayload) =>
        handler(payload);
      ipcRenderer.on("board:changed", listener);
      return () => ipcRenderer.off("board:changed", listener);
    },
  },
  // Scheduler registry: cron-style jobs that enqueue autopilot runs on a
  // schedule. Channels registered in main (T4); backed by the scheduler
  // registry stub in orchestration/scheduler.ts.
  scheduler: {
    list: (): Promise<ScheduledJob[]> => ipcRenderer.invoke("scheduler:list"),
    create: (input: CreateScheduledJobInput): Promise<ScheduledJob> =>
      ipcRenderer.invoke("scheduler:create", input),
    remove: (id: string): Promise<void> => ipcRenderer.invoke("scheduler:delete", id),
    setEnabled: (id: string, enabled: boolean): Promise<ScheduledJob> =>
      ipcRenderer.invoke("scheduler:setEnabled", { id, enabled }),
    runNow: (id: string): Promise<RunState> => ipcRenderer.invoke("scheduler:runNow", id),
    // Loop-aware controls (see automation-loop.ts).
    update: (input: UpdateScheduledJobInput): Promise<ScheduledJob> =>
      ipcRenderer.invoke("scheduler:update", input),
    pause: (id: string): Promise<ScheduledJob | undefined> =>
      ipcRenderer.invoke("scheduler:pause", id),
    resume: (id: string): Promise<ScheduledJob | undefined> =>
      ipcRenderer.invoke("scheduler:resume", id),
    stop: (id: string): Promise<ScheduledJob | undefined> =>
      ipcRenderer.invoke("scheduler:stop", id),
    // History housekeeping: remove one recorded pass (live pass refused).
    deleteHistoryEntry: (
      jobId: string,
      runId: string,
      startedAt: string,
    ): Promise<ScheduledJob | undefined> =>
      ipcRenderer.invoke("scheduler:deleteHistoryEntry", { jobId, runId, startedAt }),
    getDetail: (id: string): Promise<AutomationDetail | null> =>
      ipcRenderer.invoke("scheduler:getDetail", id),
    // Looms v2: live direct-worker inventory for the Hub's Workers sub-tab.
    listActiveWorkers: (): Promise<AutomationWorkerInfo[]> =>
      ipcRenderer.invoke("automations:listActiveWorkers"),
    testStep: (input: TestStepInput): Promise<LoomStepResult> =>
      ipcRenderer.invoke("automations:testStep", input),
    testPrecheck: (input: TestPrecheckInput): Promise<AutomationPrecheckResult> =>
      ipcRenderer.invoke("automations:testPrecheck", input),
  },
  money: {
    rate: (): Promise<MoneyRate> => ipcRenderer.invoke("money:rate"),
  },
  // Workflows: saved scripts and their runs (src/main/orchestration/workflow-driver.ts).
  workflows: {
    list: (cwd?: string): Promise<SavedWorkflowSummary[]> => ipcRenderer.invoke("workflows:list", cwd),
    get: (ref: string, cwd?: string): Promise<SavedWorkflow | null> =>
      ipcRenderer.invoke("workflows:get", { ref, cwd }),
    check: (input: {
      workflow?: string;
      source?: string;
      args?: unknown;
      caps?: Partial<WorkflowCaps>;
      cwd?: string;
    }): Promise<WorkflowCheckResult> => ipcRenderer.invoke("workflows:check", input),
    start: (input: StartWorkflowRunInput): Promise<RunState> => ipcRenderer.invoke("workflows:start", input),
    status: (runId: string): Promise<WorkflowRunStatus> => ipcRenderer.invoke("workflows:status", runId),
    listRuns: (workspaceId?: string): Promise<RunState[]> => ipcRenderer.invoke("workflows:listRuns", workspaceId),
    stop: (runId: string): Promise<void> => ipcRenderer.invoke("workflows:stop", runId),
    resume: (runId: string, useLatestScript = false): Promise<void> =>
      ipcRenderer.invoke("workflows:resume", { runId, useLatestScript }),
    cancel: (runId: string): Promise<void> => ipcRenderer.invoke("workflows:cancel", runId),
    skip: (runId: string, seq: number): Promise<boolean> => ipcRenderer.invoke("workflows:skip", { runId, seq }),
    save: (input: {
      sourceText: string;
      scope: "user" | "project";
      cwd?: string;
      overwrite?: boolean;
    }): Promise<SavedWorkflowSummary> => ipcRenderer.invoke("workflows:save", input),
    remove: (ref: string, cwd?: string): Promise<boolean> => ipcRenderer.invoke("workflows:delete", { ref, cwd }),
  },
  // Send to an agent of any runtime, a Cora chat, or the workspace inbox
  // (src/main/agent-delivery.ts).
  agentDelivery: {
    deliver: (request: AgentDeliveryRequest): Promise<AgentDeliveryResult> =>
      ipcRenderer.invoke("agent:deliver", request),
  },
  paneChat: {
    read: (target: PaneChatTarget): Promise<PaneChatSnapshot> => ipcRenderer.invoke("paneChat:read", target),
    act: (action: PaneChatAction): Promise<string | null> => ipcRenderer.invoke("paneChat:act", action),
  },
  pty: {
    spawn: (args: {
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
      // Mirror attach: observe an EXISTING session without touching its
      // state (no resize / no sink change / no tail replay). Set by readOnly
      // TerminalPanes; throws if the session does not exist.
      mirror?: boolean;
      // Reattach as the canonical renderer sink without resizing an existing
      // PTY. Phone-origin terminals use this while the phone owns the grid.
      preserveSizeOnAttach?: boolean;
      // Result `attached` is true when spawn bound to an EXISTING session
      // (remount / mirror) instead of creating a fresh pty — startupCommand
      // is never delivered in that case.
    }): Promise<{
      id: string;
      pid: number;
      startupCommandHandled?: boolean;
      attached?: boolean;
      nativeCodexProfileId?: string;
      nativeClaudeProfileId?: string;
      nativeGrokProfileId?: string;
    }> =>
      ipcRenderer.invoke("pty:spawn", args),
    // typed: a key the user pressed in the pane (see pty-manager write).
    write: (id: string, data: string, opts?: { typed?: boolean }): Promise<void> =>
      ipcRenderer.invoke("pty:write", { id, data, typed: opts?.typed === true }),
    inject: (
      id: string,
      text: string,
      opts?: { submit?: boolean; stashDraft?: boolean },
    ): Promise<void> =>
      ipcRenderer.invoke("pty:inject", {
        id,
        text,
        submit: opts?.submit,
        stashDraft: opts?.stashDraft,
      }),
    resize: (id: string, cols: number, rows: number): Promise<void> =>
      ipcRenderer.invoke("pty:resize", { id, cols, rows }),
    dispose: (id: string): Promise<void> => ipcRenderer.invoke("pty:dispose", { id }),
    exists: (id: string): Promise<boolean> => ipcRenderer.invoke("pty:exists", { id }),
    resourceSnapshot: (): Promise<PtyResourceSnapshot> =>
      ipcRenderer.invoke("pty:resourceSnapshot"),
    // Panes whose shell is running a command (OSC 133/633 C without its D):
    // the current set once, then each change.
    shellBusyIds: (): Promise<string[]> => ipcRenderer.invoke("pty:shellBusyIds"),
    // Where each pane works now (its agent's last hook, else its foreground
    // process on Linux), null when main does not know.
    workCwds: (ids: string[]): Promise<Record<string, string | null>> => ipcRenderer.invoke("pty:workCwds", ids),
    /** Lets the Explorer show the folder the pane works in, when it is the one `named` (main checks). */
    showFolder: (paneId: string, named: string): Promise<PaneFolderAnswer> => ipcRenderer.invoke("fs:showPaneFolder", paneId, named),
    onShellBusy: (handler: (change: { id: string; busy: boolean }) => void): (() => void) => {
      const listener = (_e: Electron.IpcRendererEvent, change: { id: string; busy: boolean }) => handler(change);
      ipcRenderer.on("pty:shell-busy", listener);
      return () => ipcRenderer.off("pty:shell-busy", listener);
    },
    pause: (id: string): Promise<void> => ipcRenderer.invoke("pty:pause", { id }),
    resume: (id: string, redraw = false): Promise<void> =>
      ipcRenderer.invoke("pty:resume", { id, redraw }),
    // Backpressure ack (see pty-manager ackRenderBytes). Fire-and-forget.
    ack: (id: string, bytes: number): void => {
      ipcRenderer.send("pty:ack", { id, bytes });
    },
    onHostResume: (handler: HostResumeHandler): (() => void) => {
      const listener = (
        _e: Electron.IpcRendererEvent,
        info: {
          reason: "resume" | "unlock-screen" | "window-visible";
          at: number;
        },
      ) => handler(info);
      ipcRenderer.on("terminal:host-resumed", listener);
      return () => ipcRenderer.off("terminal:host-resumed", listener);
    },
    // Raw-tail-reattach variant of pause: drops main's renderer sink and
    // discards the pause/backlog state so the next spawn() replays the raw pty
    // tail into a fresh xterm (like a first attach). Used by ChatPanel's
    // backend terminal so a live Ink TUI reattaches cleanly instead of garbling.
    detach: (id: string): Promise<void> => ipcRenderer.invoke("pty:detach", { id }),
    onData: (id: string, handler: PtyDataHandler): (() => void) => {
      const channel = `pty:data:${id}`;
      const listener = (_e: Electron.IpcRendererEvent, data: Uint8Array | string) => handler(data);
      ipcRenderer.on(channel, listener);
      return () => ipcRenderer.off(channel, listener);
    },
    // Replay marker: main fires this right before pushing N bytes of REPLAYED
    // history down the data channel (raw-tail reattach frame, post-sleep
    // backlog drain). Subscribe alongside onData and count the announced bytes
    // off the next chunks to tell history from live output — the URL sniffer
    // must not read a dev-server banner from last week as a server that just
    // started. See announceReplay in src/main/pty-manager.ts.
    onReplay: (id: string, handler: PtyReplayHandler): (() => void) => {
      const channel = `pty:replay:${id}`;
      const listener = (_e: Electron.IpcRendererEvent, info: { bytes: number }) => handler(info);
      ipcRenderer.on(channel, listener);
      return () => ipcRenderer.off(channel, listener);
    },
    onExit: (id: string, handler: PtyExitHandler): (() => void) => {
      const channel = `pty:exit:${id}`;
      const listener = (_e: Electron.IpcRendererEvent, info: PtyExitInfo) => handler(info);
      ipcRenderer.on(channel, listener);
      return () => ipcRenderer.off(channel, listener);
    },
  },
  system: {
    resourceSnapshot: (options?: SystemResourceSnapshotOptions): Promise<SystemResourceSnapshot> =>
      ipcRenderer.invoke("system:resourceSnapshot", { detail: options?.detail === true, focus: options?.focus }),
  },
  // Manual Claude/Codex terminal-pane session restore. Capture a launched
  // session's id, probe whether it still exists before resuming, and pre-seed
  // Codex directory trust. See src/main/ipc.ts "agentSession:*" handlers.
  agentSession: {
    listAll: (): Promise<WorkerSessionSummary[]> => ipcRenderer.invoke("agentSession:listAll"),
    delete: (input: DeleteWorkerSessionInput): Promise<DeleteWorkerSessionResult> =>
      ipcRenderer.invoke("agentSession:delete", input),
    // Discover the session id of a Claude/Codex agent just detected running in a
    // pane, by finding the transcript it started writing for this cwd. Resolves
    // null on timeout.
    capture: (args: {
      runtime: "claude" | "codex" | "grok";
      paneId?: string;
      nativeCodexProfileId?: string;
      nativeClaudeProfileId?: string;
      nativeGrokProfileId?: string;
      cwd: string;
      sinceMs: number;
      // Session ids already bound to other panes — discovery must never rebind
      // them to this pane (same-cwd concurrent-launch race).
      excludeSessionIds?: string[];
    }): Promise<{
      sessionId: string;
      transcriptPath: string;
      nativeCodexProfileId?: string;
      nativeClaudeProfileId?: string;
      nativeGrokProfileId?: string;
    } | null> =>
      ipcRenderer.invoke("agentSession:capture", args),
    // Fire-and-forget diagnostic trail: restore decisions land in
    // <codaraHome>/logs/main.log so "this pane didn't resume" is debuggable.
    logRestore: (line: string): void => {
      ipcRenderer.send("agentSession:logRestore", line);
    },
    // Check a saved session's transcript still exists — and is resumable
    // (has a real user message; stillborn transcripts make `--resume` refuse)
    // — before resuming it.
    probe: (args: {
      runtime: "claude" | "codex" | "grok" | "pi" | "antigravity";
      sessionId: string;
      cwd: string;
      transcriptPath?: string;
      capturedAt?: string;
      nativeCodexProfileId?: string;
      nativeClaudeProfileId?: string;
      nativeGrokProfileId?: string;
    }): Promise<{ exists: boolean; resumable?: boolean; repairable?: boolean; transcriptPath?: string; cwd?: string }> =>
      ipcRenderer.invoke("agentSession:probe", args),
    // Repair a Claude transcript whose tail a sleep/crash truncated, so
    // `claude --resume` accepts it (keeps a .bak). No-op for Codex.
    repairTranscript: (args: {
      runtime: "claude" | "codex" | "grok";
      sessionId: string;
      cwd: string;
      nativeClaudeProfileId?: string;
    }): Promise<{ repaired: boolean }> =>
      ipcRenderer.invoke("agentSession:repairTranscript", args),
    // Newest SessionStart hook record for a pane — the EXACT session identity
    // last seen running there (covers in-TUI `/resume` and `/clear`, which
    // filesystem discovery can't observe). Null when no hook ever fired for
    // the pane (hooks not installed / python missing / external launch).
    latestStart: (paneId: string): Promise<AgentSessionStartRecord | null> =>
      ipcRenderer.invoke("agentSession:latestStart", { paneId }),
    // Live SessionStart events, fired as Claude sessions start / resume /
    // clear inside Codara panes. Returns an unsubscribe.
    onStarted: (handler: (rec: AgentSessionStartRecord) => void): (() => void) => {
      const listener = (_e: Electron.IpcRendererEvent, rec: AgentSessionStartRecord) =>
        handler(rec);
      ipcRenderer.on("agentSession:started", listener);
      return () => ipcRenderer.off("agentSession:started", listener);
    },
  },
  terminalState: {
    /**
     * Report a transition in the live agent state for a single pane. Fired by
     * the renderer-side poller in `useTerminalSession`; main forwards the
     * update into run-store so any worker attempt hosted in that pane carries
     * the freshest "what is the agent doing" state.
     *
     * `paneId` is the same id used for pty:spawn — for Cora workers this is
     * the attemptId, for manual claude/codex panes it's the leaf id. Main
     * silently drops reports for panes that have no live WorkerAttempt
     * attached (manual user panes), so the IPC is safe to call from every
     * pane the poller is watching.
     */
    report: (input: { paneId: string; state: RuntimeState }): Promise<void> =>
      ipcRenderer.invoke("terminalState:report", input),
  },
  // Terminal-agent notifier (main-process watcher over manual claude/codex
  // panes). `sync` ships the active workspace's full terminal-pane registry.
  // Alert click navigation now arrives via notifications.onFocusTarget.
  terminalNotify: {
    sync: (input: {
      workspaceId: string;
      workspaceName?: string;
      panes: Array<{
        paneId: string;
        tabId: string;
        tabTitle: string;
        excluded: boolean;
        runtimeHint?: "claude" | "codex" | "grok" | "pi" | "antigravity" | null;
      }>;
    }): Promise<TerminalAgentStatePayload[]> => ipcRenderer.invoke("terminalNotify:sync", input),
    // Level-triggered recovery for renderer reload/cold hydration. Live events
    // stay the fast path; this snapshot repairs any transition emitted before
    // the listener or restored worker chip existed.
    snapshot: (): Promise<TerminalAgentStatePayload[]> =>
      ipcRenderer.invoke("terminalNotify:snapshot"),
    // Fires alongside every terminal-agent alert (regardless of channel
    // settings) so the workspace rail can mark the owning workspace as
    // needing attention until the user visits the pane's tab.
    onAttention: (
      handler: (payload: TerminalAgentAttentionPayload) => void,
    ): (() => void) => {
      const listener = (
        _e: Electron.IpcRendererEvent,
        payload: TerminalAgentAttentionPayload,
      ) => handler(payload);
      ipcRenderer.on("terminal-agent:attention", listener);
      return () => ipcRenderer.off("terminal-agent:attention", listener);
    },
    // Focus-independent live chip state from the main-process notifier. Fires
    // on every turn-boundary transition the notifier detects on the raw pty
    // stream — including while the pane is hidden, which is exactly when the
    // renderer's own visible-buffer poller is frozen and the chip would
    // otherwise stay stuck on "working". The renderer routes `state` onto the
    // matching leaf.worker.runtimeState (never minting a worker).
    onState: (
      handler: (payload: TerminalAgentStatePayload) => void,
    ): (() => void) => {
      const listener = (
        _e: Electron.IpcRendererEvent,
        payload: TerminalAgentStatePayload,
      ) => handler(payload);
      ipcRenderer.on("terminal-agent:state", listener);
      return () => ipcRenderer.off("terminal-agent:state", listener);
    },
  },
  agentBoard: agentBoardApi,
  catchUp: catchUpApi,
  sessionRelay: sessionRelayApi,
  windowControls: {
    minimize: (): Promise<void> => ipcRenderer.invoke("window:minimize"),
    toggleMaximize: (): Promise<boolean> => ipcRenderer.invoke("window:toggleMaximize"),
    isMaximized: (): Promise<boolean> => ipcRenderer.invoke("window:isMaximized"),
    close: (): Promise<void> => ipcRenderer.invoke("window:close"),
    // Hide the window to the system tray without quitting (close-to-tray).
    setTitleBarTheme: (theme: { color: string; symbolColor: string }): Promise<void> =>
      ipcRenderer.invoke("window:setTitleBarTheme", theme),
    onStateChanged: (handler: WindowStateHandler): (() => void) => {
      const listener = (_e: Electron.IpcRendererEvent, state: { maximized: boolean }) => handler(state);
      ipcRenderer.on("window:state-changed", listener);
      return () => ipcRenderer.off("window:state-changed", listener);
    },
    // Fired by the tray menu's "Open Automations" item and the global
    // CommandOrControl+Shift+A accelerator so the renderer can switch to the
    // Automations view. Returns an unsubscribe function.
    onOpenAutomations: (handler: () => void): (() => void) => {
      const listener = () => handler();
      ipcRenderer.on("window:open-automations", listener);
      return () => ipcRenderer.off("window:open-automations", listener);
    },
    // Fired for the desktop command socket. The handler says whether the
    // command ran, which main relays to the caller outside Studio.
    onDesktopNewTerminal: (handler: () => boolean): (() => void) => {
      const listener = (_e: Electron.IpcRendererEvent, reqId: string) => {
        ipcRenderer.send("desktop-command:result", { reqId, ran: handler() });
      };
      ipcRenderer.on("desktop-command:new-terminal", listener);
      return () => ipcRenderer.off("desktop-command:new-terminal", listener);
    },
    onDesktopOpenPath: (
      handler: (request: DesktopOpenPathRequest) => Promise<DesktopOpenPathOutcome>,
    ): (() => void) => {
      const listener = (_e: Electron.IpcRendererEvent, reqId: string, request: DesktopOpenPathRequest) => {
        void handler(request).then(
          (outcome) => ipcRenderer.send("desktop-command:result", { reqId, outcome }),
          () => ipcRenderer.send("desktop-command:result", { reqId }),
        );
      };
      ipcRenderer.on("desktop-command:open-path", listener);
      return () => ipcRenderer.off("desktop-command:open-path", listener);
    },
  },
  app: {
    /**
     * True only in the e2e suite, which sets CODARA_E2E_SEED_TERMINAL so the
     * many specs written around a workspace that starts with a chat and a terminal keep
     * them. A real workspace always starts empty.
     */
    e2eSeedTerminal: process.argv.includes("--codara-e2e-seed-terminal"),
    /** True only in the e2e suite, whose window is shown without focus. */
    e2eBackground: process.argv.includes("--codara-e2e-background"),
    platform: (): Promise<NodeJS.Platform> => ipcRenderer.invoke("app:platform"),
    home: (): Promise<string> => ipcRenderer.invoke("app:home"),
    /** Where the one-time cleanup of older builds' global config put its backup; null if it never cleaned anything. */
    globalConfigCleanupNotice: (): Promise<string | null> =>
      ipcRenderer.invoke("app:global-config-cleanup-notice"),
    inspectorPreloadUrl: (): Promise<string> =>
      ipcRenderer.invoke("app:inspectorPreloadUrl"),
    // Fired by main just before the OS suspends (system sleep). The renderer
    // should synchronously flush any state it wouldn't want to lose if the
    // process is torn down during sleep (terminal tab tree + scrollback).
    // Returns an unsubscribe function.
    onCheckpoint: (handler: () => void): (() => void) => {
      const listener = () => handler();
      ipcRenderer.on("app:checkpoint", listener);
      return () => ipcRenderer.off("app:checkpoint", listener);
    },
    // Fired by main at the START of a quit (before-quit / window-all-closed),
    // BEFORE it kills the PTYs, so the renderer can mark teardown and stop
    // deactivating running agents' restore pointers as their shells die. Returns
    // an unsubscribe function.
    onBeforeQuit: (
      handler: (payload: { activeAgentPaneIds: string[]; authoritative: boolean }) => void,
    ): (() => void) => {
      const listener = (
        _event: Electron.IpcRendererEvent,
        payload?: { activeAgentPaneIds?: unknown; authoritative?: unknown },
      ) =>
        handler({
          authoritative: payload?.authoritative === true,
          activeAgentPaneIds: Array.isArray(payload?.activeAgentPaneIds)
            ? payload.activeAgentPaneIds.filter(
                (paneId): paneId is string => typeof paneId === "string" && paneId.length > 0,
              )
            : [],
        });
      ipcRenderer.on("app:before-quit", listener);
      return () => ipcRenderer.off("app:before-quit", listener);
    },
    // Renderer boot handshake: App calls this once React has mounted. Main's
    // boot watchdog escalates (reload → relaunch/dialog) if a loaded page never
    // signals ready — the "splash breathing forever" hang after system sleep.
    signalReady: (): void => {
      ipcRenderer.send("app:renderer-ready");
    },
  },
  ui: {
    // Tell main which filesystem roots the renderer considers in scope right
    // now. Main uses this list to gate fs:* read handlers; renderer should
    // call it on boot and whenever the workspace list changes.
    setAllowedRoots: (roots: string[]): Promise<void> =>
      ipcRenderer.invoke("ui:setAllowedRoots", roots),
    // Tells main what the user is looking at — window focus + active
    // workspace/tab/run/pane in one snapshot — so the notify policy can
    // suppress alerts for the surface already on screen.
    setAttention: (snapshot: UiAttentionSnapshot): Promise<void> =>
      ipcRenderer.invoke("ui:setAttention", snapshot),
  },
  clipboard: {
    readText: (): Promise<string> => ipcRenderer.invoke("clipboard:readText"),
    writeText: (text: string): Promise<void> =>
      ipcRenderer.invoke("clipboard:writeText", text),
    // When the system clipboard holds an image, write it to a PNG in the OS
    // temp dir and return its absolute path (null if the clipboard has no
    // image). Used by the terminal paste path so agent CLIs receive an image
    // file path they can turn into an `[Image #N]` chip.
    readImageAsTempFile: (): Promise<string | null> =>
      ipcRenderer.invoke("clipboard:readImageAsTempFile"),
    // Explorer file clipboard (Windows CF_HDROP interop). Null / false when
    // the OS clipboard holds no files or interop is unavailable — callers
    // fall back to the in-app clipboard state.
    readFilePaths: (): Promise<string[] | null> =>
      ipcRenderer.invoke("clipboard:readFilePaths"),
    writeFilePaths: (paths: string[]): Promise<boolean> =>
      ipcRenderer.invoke("clipboard:writeFilePaths", { paths }),
  },
  // SSH remote workspaces: host registry, connection lifecycle, the
  // pre-workspace folder browser, and the auth-prompt bridge.
  remote: {
    listHosts: (): Promise<RemoteHostConfig[]> => ipcRenderer.invoke("remote:listHosts"),
    saveHost: (host: RemoteHostConfig): Promise<RemoteHostConfig[]> =>
      ipcRenderer.invoke("remote:saveHost", host),
    deleteHost: (hostId: string): Promise<RemoteHostConfig[]> =>
      ipcRenderer.invoke("remote:deleteHost", hostId),
    codaraBoxes: {
      list: (): Promise<CodaraBoxesListResult> => ipcRenderer.invoke("remote:codara-boxes:list"),
      connectInfo: (boxId: string): Promise<CodaraBoxConnectInfoResult> =>
        ipcRenderer.invoke("remote:codara-boxes:connect-info", boxId),
    },
    connect: (hostId: string): Promise<RemoteConnectionStatus> =>
      ipcRenderer.invoke("remote:connect", hostId),
    disconnect: (hostId: string): Promise<void> => ipcRenderer.invoke("remote:disconnect", hostId),
    status: (hostId: string): Promise<RemoteConnectionStatus> =>
      ipcRenderer.invoke("remote:status", hostId),
    browse: (hostId: string, path: string | null): Promise<RemoteBrowseResult> =>
      ipcRenderer.invoke("remote:browse", { hostId, path }),
    answerAuthPrompt: (answer: RemoteAuthPromptAnswer): void => {
      ipcRenderer.send("remote:authPromptAnswer", answer);
    },
    onAuthPrompt: (handler: (request: RemoteAuthPromptRequest) => void): (() => void) => {
      const listener = (_e: Electron.IpcRendererEvent, request: RemoteAuthPromptRequest) =>
        handler(request);
      ipcRenderer.on("remote:authPrompt", listener);
      return () => ipcRenderer.off("remote:authPrompt", listener);
    },
    onStatus: (handler: (status: RemoteConnectionStatus) => void): (() => void) => {
      const listener = (_e: Electron.IpcRendererEvent, status: RemoteConnectionStatus) =>
        handler(status);
      ipcRenderer.on("remote:status", listener);
      return () => ipcRenderer.off("remote:status", listener);
    },
    // Which agent CLIs (claude/codex) are installed on the host — used to
    // hint before launching a remote agent terminal.
    answerHostKeyPrompt: (answer: HostKeyPromptAnswer): void => {
      ipcRenderer.send("remote:hostKeyPromptAnswer", answer);
    },
    onHostKeyPrompt: (handler: (request: HostKeyPromptRequest) => void): (() => void) => {
      const listener = (_e: Electron.IpcRendererEvent, request: HostKeyPromptRequest) => handler(request);
      ipcRenderer.on("remote:hostKeyPrompt", listener);
      return () => ipcRenderer.off("remote:hostKeyPrompt", listener);
    },
    /** A prompt ended (answered here or in another window, cancelled, or timed out). */
    onHostKeyPromptClosed: (handler: (requestId: string) => void): (() => void) => {
      const listener = (_e: Electron.IpcRendererEvent, requestId: string) => handler(requestId);
      ipcRenderer.on("remote:hostKeyPromptClosed", listener);
      return () => ipcRenderer.off("remote:hostKeyPromptClosed", listener);
    },
    /** Trusts the changed key only if it is still `fingerprint`, the one the user was shown. */
    trustChangedHostKey: (hostId: string, fingerprint: string): Promise<RemoteConnectionStatus> =>
      ipcRenderer.invoke("remote:trustChangedHostKey", hostId, fingerprint),
  },
  // The Machines page: this computer and SSH hosts, their load and agents.
  machines: {
    snapshot: (): Promise<MachinesSnapshot> => ipcRenderer.invoke("machines:snapshot"),
    stopSession: (hostId: string, sessionName: string): Promise<boolean> =>
      ipcRenderer.invoke("machines:stopSession", { hostId, sessionName }),
  },
  // SSH key management (SSH manager → Keys tab). Paths never leave ~/.ssh
  // except the import source, which comes from the native file picker.
  sshKeys: {
    list: (): Promise<SshKeyInfo[]> => ipcRenderer.invoke("sshKeys:list"),
    generate: (opts: { name: string; passphrase?: string; comment?: string }): Promise<SshKeyInfo> =>
      ipcRenderer.invoke("sshKeys:generate", opts),
    import: (sourcePath: string): Promise<SshKeyImportResult> =>
      ipcRenderer.invoke("sshKeys:import", sourcePath),
    delete: (name: string): Promise<void> => ipcRenderer.invoke("sshKeys:delete", name),
  },
  // Phone Remote Access (Settings, "Remote access"): listener lifecycle,
  // QR pairing, and the paired-device list. Distinct from `remote` above
  // (SSH remote workspaces). The renderer receives only status objects,
  // device summaries, and the QR payload string; never key material.
  remoteAccess: {
    getStatus: (): Promise<RemoteAccessStatus> => ipcRenderer.invoke("remoteAccess:getStatus"),
    setEnabled: (enabled: boolean): Promise<RemoteAccessStatus> =>
      ipcRenderer.invoke("remoteAccess:setEnabled", enabled),
    startPairing: (): Promise<RemotePairingSession> =>
      ipcRenderer.invoke("remoteAccess:startPairing"),
    cancelPairing: (): Promise<void> => ipcRenderer.invoke("remoteAccess:cancelPairing"),
    listDevices: (): Promise<RemotePairedDevice[]> =>
      ipcRenderer.invoke("remoteAccess:listDevices"),
    revokeDevice: (publicKey: string): Promise<RemotePairedDevice[]> =>
      ipcRenderer.invoke("remoteAccess:revokeDevice", publicKey),
    // A device that proved the pairing secret waits in pending-approval until
    // the user compares its fingerprint against the one on the phone and
    // decides. Nothing reaches the trust store without an approve.
    approvePairing: (): Promise<void> => ipcRenderer.invoke("remoteAccess:approvePairing"),
    denyPairing: (): Promise<void> => ipcRenderer.invoke("remoteAccess:denyPairing"),
    onStatusChanged: (handler: (status: RemoteAccessStatus) => void): (() => void) => {
      const listener = (_e: Electron.IpcRendererEvent, status: RemoteAccessStatus) =>
        handler(status);
      ipcRenderer.on("remoteAccess:statusChanged", listener);
      return () => ipcRenderer.off("remoteAccess:statusChanged", listener);
    },
    onPairingChanged: (handler: (state: RemotePairingState) => void): (() => void) => {
      const listener = (_e: Electron.IpcRendererEvent, state: RemotePairingState) =>
        handler(state);
      ipcRenderer.on("remoteAccess:pairingChanged", listener);
      return () => ipcRenderer.off("remoteAccess:pairingChanged", listener);
    },
  },
  // cora-preview MCP bridge: main forwards preview-tool requests here, the
  // renderer dispatches against the picked preview tab and sends a response
  // back through ipcRenderer.send. One listener per renderer process.
  preview: {
    // True only when something is accepting connections on the URL's loopback
    // port right now. Gates auto-opening a preview tab for a sniffed dev-server
    // URL so replayed terminal history can't spawn a tab onto a dead port.
    probeLocalServer: (url: string): Promise<boolean> =>
      ipcRenderer.invoke("preview:probeLocalServer", { url }),
  },
  previewBridge: {
    onRequest: (
      handler: (req: { reqId: string; op: string; params: Record<string, unknown> }) => void,
    ): (() => void) => {
      const listener = (
        _e: Electron.IpcRendererEvent,
        req: { reqId: string; op: string; params: Record<string, unknown> },
      ) => handler(req);
      ipcRenderer.on("preview-bridge:request", listener);
      return () => ipcRenderer.off("preview-bridge:request", listener);
    },
    sendResponse: (response: { reqId: string; ok: boolean; result?: unknown; error?: string }): void => {
      ipcRenderer.send("preview-bridge:response", response);
    },
    // Announce a preview tab's guest webContents id (fired at dom-ready) so
    // main's computer-use executor can wire console capture before the
    // agent's first op.
    announce: (payload: { tabId: string; webContentsId: number }): void => {
      ipcRenderer.send("preview-bridge:announce", payload);
    },
    /** Memory of each browser tab's page and of Codara as a whole. */
    tabMemory: (): Promise<BrowserTabMemory> => ipcRenderer.invoke("preview-bridge:tab-memory"),
    /** Tells main a tab went full screen, so Escape in its page leaves and "display" fills the screen. */
    fullScreen: (request: BrowserFullScreenRequest): Promise<boolean> =>
      ipcRenderer.invoke("preview-bridge:full-screen", request),
  },
  // codara-studio MCP terminal bridge: main forwards terminal.create requests
  // here, the renderer mints an agent-tinted terminal tab via useTabs and sends
  // back the new tabId + paneId. One listener per renderer process. (Mirrors
  // previewBridge; terminal.write/read talk to the PTY directly in main and do
  // not use this channel.)
  terminalBridge: {
    onRequest: (
      handler: (req: { reqId: string; op: string; params: Record<string, unknown> }) => void,
    ): (() => void) => {
      const listener = (
        _e: Electron.IpcRendererEvent,
        req: { reqId: string; op: string; params: Record<string, unknown> },
      ) => handler(req);
      ipcRenderer.on("terminal-bridge:request", listener);
      return () => ipcRenderer.off("terminal-bridge:request", listener);
    },
    sendResponse: (response: { reqId: string; ok: boolean; result?: unknown; error?: string }): void => {
      ipcRenderer.send("terminal-bridge:response", response);
    },
    // From App.tsx whenever the shareable Studio terminals change (opened,
    // closed, retitled, moved, regrouped), with the panes themselves: main
    // answers terminal.list from them and relays a ping to the remote-access
    // service so paired phones can re-list without polling.
    notifyInventoryChanged: (inventory?: unknown[]): void => {
      ipcRenderer.send("terminal-bridge:inventory-changed", inventory);
    },
  },
  updater: {
    // Subscribe to electron-updater lifecycle events. The returned function
    // unsubscribes the listener; callers should invoke it in a useEffect
    // cleanup so the banner component doesn't leak listeners on remount.
    onEvent: (handler: UpdaterEventHandler): (() => void) => {
      const listener = (_e: Electron.IpcRendererEvent, event: UpdaterEvent) => handler(event);
      ipcRenderer.on("updater:event", listener);
      return () => ipcRenderer.off("updater:event", listener);
    },
    // Triggered by the "Restart and install" button after the
    // update-downloaded event. Main quits and runs the installer, or first
    // waits while an agent is in the middle of a turn.
    quitAndInstall: (): Promise<void> => ipcRenderer.invoke("updater:quitAndInstall"),
    // While that restart waits for agents to finish (a "restart-waiting"
    // event): restart right away, or stop waiting.
    restartNow: (): Promise<void> => ipcRenderer.invoke("updater:restartNow"),
    cancelRestart: (): Promise<void> => ipcRenderer.invoke("updater:cancelRestart"),
    // Manual check from Settings › About. Resolves with a summary object
    // ({ status, updateAvailable?, version?, message? }) so the panel can
    // show "up to date" — an outcome the passive banner never surfaces.
    check: (): Promise<{
      status: "dev" | "checked" | "error";
      updateAvailable?: boolean;
      version?: string;
      message?: string;
    }> => ipcRenderer.invoke("updater:check"),
  },
  inlineAi: {
    complete: (req: {
      prefix: string;
      suffix: string;
      filename: string | null;
      language: string | null;
      modelId: string;
      requestId: string;
    }): Promise<{ text: string; error: string | null }> =>
      ipcRenderer.invoke("inline-ai:complete", req),
    abort: (requestId: string): Promise<void> =>
      ipcRenderer.invoke("inline-ai:abort", requestId),
  },
  search: {
    /**
     * Start a streaming search. The promise resolves to a handle exposing
     * the assigned `searchId` and a `cancel()` that both kills the rg
     * process in main and unsubscribes the renderer-side listeners. Hits
     * arrive via `onHit` and the search ends with a single `onDone` call
     * carrying the summary.
     */
    start: async (
      opts: SearchOptions,
      callbacks: SearchStartCallbacks,
    ): Promise<SearchHandle> => {
      const { searchId } = (await ipcRenderer.invoke(
        "search:start",
        opts,
      )) as StartSearchResponse;
      const hitChannel = `search:hit:${searchId}`;
      const doneChannel = `search:done:${searchId}`;
      const hitListener = (_e: Electron.IpcRendererEvent, hits: SearchHit[]) =>
        callbacks.onHit(hits);
      const doneListener = (
        _e: Electron.IpcRendererEvent,
        summary: SearchSummary,
      ) => {
        ipcRenderer.off(hitChannel, hitListener);
        ipcRenderer.off(doneChannel, doneListener);
        callbacks.onDone(summary);
      };
      ipcRenderer.on(hitChannel, hitListener);
      ipcRenderer.on(doneChannel, doneListener);
      return {
        searchId,
        cancel: async () => {
          ipcRenderer.off(hitChannel, hitListener);
          ipcRenderer.off(doneChannel, doneListener);
          await ipcRenderer.invoke("search:cancel", searchId);
        },
      };
    },
  },
  // A plain link click. Main decides the destination from the user's
  // linkOpenTarget preference (default browser or a Codara browser tab);
  // file: always opens in Codara and unknown schemes are dropped.
  openExternal: (url: string): Promise<void> =>
    ipcRenderer.invoke("app:openLink", url),
  // Explicit user action: unlike a normal link navigation, this must never
  // recycle an orchestration-owned/background preview. It creates a focused,
  // workspace-level Preview tab with the normal top-strip controls.
  openInNewPreview: async (url: string): Promise<void> => {
    if (isBrowserUrl(url)) {
      dispatchOpenInSparkBrowser(url, { forceNew: true });
      return;
    }
    await ipcRenderer.invoke("app:openExternal", url);
  },
  openInSystemBrowser: (url: string): Promise<void> =>
    ipcRenderer.invoke("app:openExternal", url),
  view: {
    // Chromium zoom levels are integer-ish steps where each unit is ~20% of
    // the page scale. Clamp to the same range Chrome uses (~25% → ~500%) so
    // repeated keypresses can't pin the UI at an unusable scale.
    setZoomLevel: (level: number): void => {
      const clamped = Math.max(-5, Math.min(8, level));
      webFrame.setZoomLevel(clamped);
    },
    zoomBy: (delta: number): void => {
      const next = webFrame.getZoomLevel() + delta;
      const clamped = Math.max(-5, Math.min(8, next));
      webFrame.setZoomLevel(clamped);
    },
    getZoomFactor: (): number => webFrame.getZoomFactor(),
    // Ctrl+wheel or a pinch in a browser page, by the page's webContents id.
    onGuestWheelZoom: (handler: (webContentsId: number, direction: "in" | "out") => void): (() => void) => {
      const listener = (_e: unknown, p: { webContentsId: number; direction: "in" | "out" }) => handler(p.webContentsId, p.direction);
      ipcRenderer.on("webview:wheel-zoom", listener);
      return () => ipcRenderer.removeListener("webview:wheel-zoom", listener);
    },
  },
  servers: serversApi,
  skillOrigins: skillOriginsApi,
  gitFix: gitFixApi,
  diagnostics: diagnosticsApi,
  agentHibernation: agentHibernationApi,
  antigravity: antigravityApi,
  worktreeSetup: worktreeSetupApi,
  workerFeed: workerFeedApi,
  share: shareApi,
  chromeLink: chromeLinkApi,
  keepAwake: keepAwakeApi,
  gpuDrawing: gpuDrawingApi,
  devUpdate: devUpdateApi,
  agentCliUpdates: agentCliUpdatesApi,
  capture: captureApi,
  point: pointApi,
  workspaceStatus: workspaceStatusApi,
  pullRequestWatch: pullRequestWatchApi,
  cosTasks: cosTasksApi,
  review: reviewApi,
  terminalScrollback: terminalScrollbackApi,
  worktreeCleanup: worktreeCleanupApi,
  crossWorkspace: crossWorkspaceApi,
  tabActions: tabActionsApi,
  featureTips: featureTipsApi,
  ports: portsApi,
  sessionSearch: sessionSearchApi,
  feedback: feedbackApi,
};

function isBrowserUrl(url: string): boolean {
  return /^(https?:|file:)/i.test(url);
}

interface OpenInSparkBrowserOptions {
  forceNew?: boolean;
  background?: boolean;
  sourceWebContentsId?: number;
}

function dispatchOpenInSparkBrowser(url: string, options?: OpenInSparkBrowserOptions): void {
  const rendererWindow = globalThis as unknown as {
    dispatchEvent: (event: CustomEvent) => boolean;
  };
  rendererWindow.dispatchEvent(
    new CustomEvent("spark:open-browser-url", {
      detail: {
        url,
        forceNew: options?.forceNew === true,
        background: options?.background === true,
        ...(typeof options?.sourceWebContentsId === "number"
          ? { sourceWebContentsId: options.sourceWebContentsId }
          : {}),
      },
    }),
  );
}

ipcRenderer.on(
  "app:open-browser-url",
  (_event, url: string, options?: OpenInSparkBrowserOptions) => {
    if (typeof url === "string" && isBrowserUrl(url)) {
      dispatchOpenInSparkBrowser(url, {
        forceNew: options?.forceNew === true,
        background: options?.background === true,
        ...(typeof options?.sourceWebContentsId === "number"
          ? { sourceWebContentsId: options.sourceWebContentsId }
          : {}),
      });
    }
  },
);

// A codara://tab or codara://group link clicked anywhere that reaches main's
// link router; App focuses the tab (tabs/tabLinkBridge.ts).
ipcRenderer.on("app:open-tab-link", (_event, url: unknown) => {
  if (typeof url !== "string" || !/^codara:\/\/(tab|group)\//i.test(url)) return;
  const rendererWindow = globalThis as unknown as {
    dispatchEvent: (event: CustomEvent) => boolean;
  };
  rendererWindow.dispatchEvent(new CustomEvent("spark:open-tab-link", { detail: { url } }));
});

// Replay chord keystrokes from a focused <webview> guest as a synthetic
// KeyboardEvent on the host window. The main process is the one that
// observes them via `before-input-event` (a WebContents-only event — the
// <webview> tag does not surface it) and pushes the relevant fields here.
// useGlobalShortcuts.ts registers a capture-phase listener on window, so
// dispatching on window is what makes Ctrl+1, Cmd+P Quick Open, … work when
// focus is inside an embedded page.
type WebviewChordKey = {
  key: string;
  code?: string;
  modifiers?: ReadonlyArray<string>;
};
ipcRenderer.on("webview:chord-key", (_event, payload: WebviewChordKey) => {
  if (!payload || typeof payload.key !== "string" || !payload.key) return;
  const mods = payload.modifiers ?? [];
  const synth = new KeyboardEvent("keydown", {
    key: payload.key,
    code: payload.code ?? "",
    ctrlKey: mods.includes("ctrl") || mods.includes("control"),
    shiftKey: mods.includes("shift"),
    altKey: mods.includes("alt"),
    metaKey: mods.includes("meta") || mods.includes("cmd"),
    bubbles: true,
    cancelable: true,
  });
  window.dispatchEvent(synth);
});

// Liveness pong. Main sends `app:health-ping` with a nonce on wake-from-sleep
// (and can at any time) to check the renderer is still pumping its event loop;
// we echo the nonce straight back. Handled here in preload rather than in React
// so a healthy-but-mid-reload renderer still answers — and, crucially, a
// renderer whose JS main thread is WEDGED (the "frozen/blank after sleep"
// symptom) can't run this listener either, so main's ping simply times out and
// it recovers the window. No React dependency, no per-component wiring.
ipcRenderer.on("app:health-ping", (_event, nonce: number) => {
  ipcRenderer.send("app:health-pong", nonce);
});

contextBridge.exposeInMainWorld("spark", api);

export type SparkApi = typeof api;

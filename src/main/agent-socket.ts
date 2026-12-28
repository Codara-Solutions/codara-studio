import { monthSpentUsd, normalizeAutomationGuard } from "@shared/automation-guard";
import { app, BrowserWindow } from "electron";
import { createServer, IncomingMessage, type Server, ServerResponse } from "node:http";
import { Socket } from "node:net";
import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { promises as fsp } from "node:fs";
import { basename, isAbsolute, join, resolve } from "node:path";
import { stripVTControlCharacters } from "node:util";
import * as pty from "./pty-manager";
import { toolUpdating } from "./agent-cli-updates/launch-guard";
import { codaraHome } from "./codara-home";
import { paneIdleMs, setAgentInboxWatch } from "./agent-hibernation";
import { worktreeArchiveRoot } from "./worktree-cleanup/archive";
import { writeFileAtomic } from "./fs-atomic";
import { requestPreviewOp } from "./preview-bridge";
import { PreviewToolParamsError, type PreviewToolHost } from "./preview-tools/types";
import { createChatChildResults } from "./chat-child-results";
import { getTrustedMainWindow } from "./main-window-trust";
import { listProcessesWithCommands, processChain, processChainIn, processStartMs } from "./owned-process-tree";
import { latestSessionStart } from "./agent-session-registry";
import { agentPaneOfProcesses, chatInPane, chatPanesUnder, chatSession, onSessionChat, sendToChat, sessionChatPlace } from "./chat-engine/studio-panes";
import { CallerPaneResolver, ROOT_CALLER_PROCESS } from "./caller-pane";
import { processCwds } from "./pi-session-tracker";
import { cachedStudioTerminalInventory, requestTerminalOp } from "./terminal-bridge";
import { createDeadline, createOpOptions, lookupOptions, type CreateDeadline } from "./terminal-create-deadline";
import { windowHoldsFolder } from "./window-held";
import {
  cleanTerminalText,
  PaneOutputCursors,
  renderTerminalScreen,
  runInPane,
  shellActivity,
  type PaneIo,
} from "./agent-terminal-io";
import {
  noteTerminalAgentPrompt,
  noteTerminalUserInput,
  terminalAgentHibernationEvidence,
  terminalAgentOutsideInputAt,
  onTerminalAgentTurnEnded,
  onTerminalPaneRemoved,
  terminalAgentStateSnapshot,
  terminalAgentTurnsSignaled,
  terminalPanePlacement,
} from "./terminal-agent-notify";
import {
  AGENT_SESSION_LIST_LIMIT,
  type AgentSessions,
  agentSessionMessageRefusal,
  agentSessionWaitMs,
  sessionBusy,
  sessionCapMessage,
  sessionControlRefusal,
  sessionResult,
  type AgentSessionCaller,
  type AgentSessionView,
} from "./agent-sessions";
import { agentSessions, sessionChats } from "./agent-session-store";
import { subscriptionForRuntime } from "@shared/agent-families";
import { disabledWorkerModels, hasQueuedUserInput, managerSessionModelRefusal } from "./session-model-policy";
import { buildLiveSessions, resolveInboxTab, resolveSessionTarget, type SessionTabPane } from "@shared/live-sessions";
import { agentBoardActivity } from "./agent-board";
import type { InboxPane, SessionInbox } from "./session-inbox";
import type { PaneAgentDelegate, PaneAgentTarget } from "@shared/pane-agent";
import { inboxPanes } from "./session-inbox-live";
import { isOwnFolder } from "./chat-engine/launch-trust";
import { parseRelayRequest, relayAnswerForgery } from "@shared/session-relay";
import { handleSessionRelay } from "./session-relay";
import { inheritedTabGroup } from "./session-tab-group";
import {
  chatLimit, exceedsLimit, permissionLimit, permissionUnder, terminalKeepsPermission, type AgentPermission, type PermissionLimit,
} from "@shared/agent-permission";
import {
  AGENT_SESSION_BRIEF_MAX_CHARS, AGENT_SESSION_MAX_LIVE, isSessionPane,
  type AgentSessionRecord, type AgentSessionRuntime, type ChatParent,
} from "@shared/agent-sessions";
import { SessionChatError, sessionChatMode } from "./agent-session-chats";
import {
  codexTrustOverride,
  integrationFilesReady,
  planClaudeLaunch,
  planCodexLaunch,
} from "./agent-launch-integration";
import { standingTerminalCompaction } from "./orchestration/cli-autocompact";
import { workspaceProjectPolicyModeForTerminalCwd } from "./orchestration/project-policy";
import { paneAgentRuntime } from "./pane-agent-runtime";
import {
  AgentTerminalOwnershipError,
  type AgentTerminalCaller,
  type AgentTerminalRegistration,
} from "./agent-terminal-registry";
import {
  agentTerminals,
  canRegisterAgentTerminal,
  quarantineLateAgentTerminal,
  registerAgentTerminal,
} from "./agent-terminal-lifecycle";
import { serversService } from "./servers/service";
import { defaultShell } from "./shells";
import { startupRuntime } from "./manual-agent-startup";
import { loadPreferences, setPreference } from "./preferences-store";
import { piSessionModelRefusal } from "@shared/pi-session-account";
import { loadSettings, loadState, saveState, updateState } from "./storage";
import { setAllowedRoots } from "./fs-sandbox";
import {
  createAgentWorktree,
  createTerminalWorktree,
  rollBackTerminalWorktree,
  terminalRollbackMessage,
  createWorktreeAuditLog,
  gateCaller,
  getAgentWorktreeSetup,
  listAgentWorktrees,
  cleanupOwnWorktree,
  removeAgentWorktree,
  scanProcessesUnderCwd,
  type AgentWorktreeDeps,
  type AgentWorktreeEvent,
  type WorktreeCaller,
  type WorktreeCallerRole,
  type WorktreeRefusal,
} from "./agent-worktrees";
import { managedWorktreesRoot } from "./git-worktrees";
import { pretrustClaudeFolder } from "./claude-pretrust";
import { agentWorktreeSetupRunner } from "./worktree-setup";
import { invalidateGitCache } from "./git-ops";
import { createGitHubCliAdapter } from "./github-cli";
import { publishState } from "./workspace-state-publish";
import {
  detectWorkerAssignableRuntimes,
  isWorkerAssignable,
} from "./orchestration/pi-worker-providers";
import { broadcastPreferencesChanged } from "./ipc";
import { paneSourceKey, publish } from "./notify";
import {
  appendEvent,
  listEvents,
  subscribeToEvents,
} from "./orchestration/event-log";
import { validateWorkerAccessFields } from "./orchestration/worker-access";
import {
  dependencyIdsForSpawnedStep,
  findLiveVerifierFeedbackRetry,
} from "./orchestration/step-lifecycle";
import {
  isMemoryEnabled,
  MAX_BULLETS_ADDED_PER_RUN,
  MAX_REMEMBER_CALLS_PER_RUN,
  rememberAdd,
  rememberBudgetKey,
  rememberReplace,
  type MemoryScope,
} from "./orchestration/cora-memory";
import {
  createCoraProfile,
  listCoraProfiles,
  resolveCoraProfile,
  setDefaultCoraProfile,
} from "./orchestration/cora-profiles";
import { effectiveRunExecutionPolicy } from "./orchestration/execution-policy";
import { openPlanMilestones } from "./orchestration/manager-plan";
import {
  blindApprovalAskProblem,
  parsePlanValidation,
  planValidationAskProblem,
} from "./orchestration/run-question-policy";
import { runProjectPolicyMode } from "./orchestration/project-policy";
import {
  evaluateWorkerSessionReuse,
  type WorkerSessionReuseDecision,
} from "./orchestration/worker-session-reuse";
import { normalizePiAccountProfileId } from "./orchestration/pi-account-execution";
import { effectiveChatMode } from "@shared/chat-policy";
import { isRemotePath } from "@shared/remote";
import { normalizeTabGroupName } from "@shared/tab-group-name";
import { groupLink, tabLink } from "@shared/tab-links";
import { callerAgentSession, restoredAgentTerminal, type TerminalAgentOwner } from "@shared/agent-terminal-owner";
import { DEFAULT_PREFERENCES } from "@shared/types";
import { whiteboardIssues } from "@shared/whiteboard-quality";
import {
  MAX_PRECHECK_COMMAND_CHARS,
  missedRunsSummary,
  normalizeAutomationPrecheck,
  normalizeMissedRuns,
  precheckSummary,
} from "@shared/automation-catchup";
import type { WhiteboardIssue } from "@shared/whiteboard-quality";
import { rememberWhiteboardInspection, requireWhiteboardInspection, whiteboardSourceIssues } from "./whiteboard-review";
import {
  authorizeAgentSocketCapability,
  authorizePaneSocketCapability,
  PANE_SOCKET_METHODS,
  setAgentSocketCapabilityEndpoint,
  type AgentSocketCapabilityClaim,
} from "./agent-socket-capabilities";
import { createPaneOpener, PaneOpenError, parsePaneOpenParams } from "./pane-open";
import {
  callerProcessesToInspect,
  callerPullRequestTrust,
  crossWorkspaceCwdRefusal,
  crossWorkspaceRefusal,
  resolveTargetWorkspace,
  type CrossWorkspaceDecision,
} from "./cross-workspace-terminals";
import { allowUnaskedAgent, crossWorkspaceApprover } from "./cross-workspace-ipc";
import { nativeWorkerProblem } from "@shared/automation-harness";
import { SESSION_SEARCH_AGENT_LABEL } from "@shared/session-search";
import { fence } from "@shared/git-fix";
import type { CrossWorkspaceAction } from "@shared/cross-workspace";
import {
  CODEX_MODEL_CATALOG,
  normalizeCodexModelId,
} from "@shared/model-catalog";
import {
  ALLOWED_WORKER_MODELS,
  enabledWorkerModelFor,
  rosterModelFor,
} from "./orchestration/worker-model-hint";
import { coraWorkerModelAvailability } from "./orchestration/worker-model-availability";
import {
  WORKFLOW_DEFAULTS,
  clampWorkflowCaps,
  type WorkflowCaps,
  type WorkflowEstimate,
  type WorkflowMeta,
  type WorkflowRunInfo,
  type WorkflowRunStatus,
} from "@shared/workflow";
import { readWorkflowMeta } from "./orchestration/workflow-meta";
import {
  constrainedRuntimesForHeadroom,
  headroomForRuntime,
  otherAssignableRuntime,
  preferredRuntimeForHeadroom,
  readSubscriptionHeadroomSummary,
  runtimeLimitReached,
} from "./orchestration/subscription-headroom";
import {
  AGENT_FAMILY_IDS,
  isAgentRuntimeKind,
  isPiSubscriptionProvider,
} from "../shared/agent-families";
import {
  assertPiAccountProfileIsNotActive as assertPiAccountProfileIsNotActiveInRuns,
  PI_ACCOUNT_IN_USE_MESSAGE,
} from "./orchestration/pi-account-run-guard";
import type {
  PiSubscriptionAuthEvent,
} from "@shared/types";
import type {
  AppPreferences,
  AppState,
  AgentEffortLevel,
  BoardCard,
  BoardCardStatus,
  CoraWhiteboard,
  ChatBackendKind,
  ChatMode,
  CoraExecutionStrategy,
  InAppNotificationTone,
  NavigationTarget,
  NotificationSoundKind,
  NotifyKind,
  PrefKey,
  AutomationLoop,
  AutomationMissedRuns,
  AutomationGuard,
  AutomationOwnBranch,
  AutomationPrecheck,
  AutomationTrigger,
  CreateScheduledJobInput,
  LoomGraph,
  LoomWorkerConfig,
  RunQuestionCategory,
  RunState,
  SparkEvent,
  ScheduledJob,
  UpdateScheduledJobInput,
  UpdateCoraWhiteboardInput,
  WorkerAttempt,
  WorkerTask,
  Workspace,
} from "@shared/types";

const HANDSHAKE_FILE = "agent-socket.json";

// JSON-RPC server hosted by main. Trusted callers find it through the mode-600
// handshake file (agent-socket.json); scoped Pi processes get SPARK_AGENT_SOCKET
// and a scoped SPARK_AGENT_TOKEN. Callers POST {jsonrpc:"2.0",method,params,id}
// to /rpc with Authorization: Bearer <token> and get the matching response back.
//
// The server only binds 127.0.0.1 and uses a constant-time token comparison so a
// hostile process on the local machine still cannot trivially shape Codara's
// workspace without knowing the per-launch secret.

// JSON-RPC 2.0 error codes per https://www.jsonrpc.org/specification#error_object.
const ERR_PARSE = -32700;
const ERR_INVALID_REQUEST = -32600;
const ERR_METHOD_NOT_FOUND = -32601;
const ERR_INVALID_PARAMS = -32602;
const ERR_INTERNAL = -32603;
// Custom code reserved for "verb exists in the spec but not wired up yet" -
// distinct from ERR_METHOD_NOT_FOUND so clients can branch on
// "implementable today" vs "typo in method name".
const ERR_NOT_IMPLEMENTED = -32004;
// Custom code for "method exists but is disabled in this build" (the app.*
// dev-tools gate). Not ERR_INVALID_REQUEST - the envelope is well-formed -
// so clients can branch without string-matching the message.
const ERR_FORBIDDEN = -32003;
// Custom code for "terminal.create's PTY failed to come online" (usually a bad
// cwd). Server-defined (-32000 range) so a client can branch on "the shell
// didn't start" distinctly from a malformed request.
const ERR_TERMINAL_SPAWN = -32000;

const MAX_REQUEST_BYTES = 64 * 1024;
// The board and whiteboard writes resend the whole card or node list, which
// passes 64 KB at about 150 described cards. Only those methods get the larger
// cap; anything over it is still drained and answered rather than reset, so
// the caller sees why instead of "socket hang up".
const MAX_LARGE_REQUEST_BYTES = 1024 * 1024;
const LARGE_REQUEST_METHODS: ReadonlySet<string> = new Set([
  "orchestrator.whiteboard_update",
  "orchestrator.board_update",
  // A page of up to 512,000 characters.
  "html.preview",
  "html.render",
  "home.widget",
]);
const MAX_DRAINED_REQUEST_BYTES = 8 * 1024 * 1024;
const TERMINAL_READ_MAX_BYTES = 32 * 1024;
const TERMINAL_READ_DEFAULT_LINES = 200;
const TERMINAL_READ_MAX_LINES = 2000;
// Enough recent bytes for a full-screen program's last complete repaint.
const TERMINAL_READ_SCREEN_BYTES = 512 * 1024;
// Recent bytes scanned for the shell's last prompt or command marker.
const TERMINAL_SHELL_STATE_BYTES = 64 * 1024;
const TERMINAL_RUN_DEFAULT_TIMEOUT_MS = 30_000;
// Stays under the MCP client's terminal.run HTTP deadline so a timeout is
// reported by this side, with the output so far, not as a dead socket.
const TERMINAL_RUN_MAX_TIMEOUT_MS = 10 * 60_000;
const TERMINAL_RUN_DEFAULT_QUIET_MS = 2_500;
const TERMINAL_RUN_PROMPT_WAIT_MS = 3_000;
const TERMINAL_RUN_SUBMIT_SETTLE_MS = 2_000;
// How long terminal.create waits for the renderer-spawned PTY to come online
// before returning, so the paneId it hands back is immediately writable.
const TERMINAL_SPAWN_WAIT_MS = 10_000;
// Grace after the PTY comes online before terminal.create trusts it - long
// enough for a bad-cwd shell to have exited (chdir failure is near-instant),
// short enough not to add noticeable latency to a healthy create.
const TERMINAL_SPAWN_SETTLE_MS = 750;
// A burst of creates from one agent shares one process listing.
const CALLER_PROCESS_LIST_MAX_AGE_MS = 2_000;
// Cap on chat.append message length. Big enough for a verifier verdict
// summary or a multi-paragraph status update, small enough that a buggy
// sub-agent can't DoS the run-store by sending a megabyte at a time.
const CHAT_APPEND_MAX_CHARS = 16_000;

type JsonRpcId = string | number | null;

interface JsonRpcRequest {
  jsonrpc: "2.0";
  id?: JsonRpcId;
  method: string;
  params?: unknown;
}

interface JsonRpcError {
  code: number;
  message: string;
  data?: unknown;
}

interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: JsonRpcId;
  result?: unknown;
  error?: JsonRpcError;
}

// Late-binding handle on run-store so the agent-socket module doesn't pull
// the orchestrator dependency tree into cold startup. The same lazy-load
// trick ipc.ts uses for git-ops / inline-ai.
let runStoreMod: typeof import("./orchestration/run-store") | undefined;
async function getRunStore(): Promise<typeof import("./orchestration/run-store")> {
  runStoreMod ??= await import("./orchestration/run-store");
  return runStoreMod;
}

// Same lazy-load trick for the scheduler - the Automation-mode architect's
// automation.* RPCs proxy straight into these. createJob/updateJob/deleteJob/
// setEnabled already emit the `automation.updated` event from inside scheduler,
// so the Automations Hub refreshes live without us re-emitting here.
let schedulerMod: typeof import("./orchestration/scheduler") | undefined;
async function getScheduler(): Promise<typeof import("./orchestration/scheduler")> {
  schedulerMod ??= await import("./orchestration/scheduler");
  return schedulerMod;
}

interface ServerHandle {
  server: Server;
  url: string;
  token: string;
}

let currentHandle: ServerHandle | null = null;
const acceptedAt = new WeakMap<Socket, number>();

/**
 * Start the JSON-RPC server. Binds 127.0.0.1 on a random ephemeral port and
 * mints a fresh per-process token. Idempotent - repeated calls return the
 * existing handle.
 */
export async function startAgentSocket(): Promise<ServerHandle> {
  void agentSessions().load();
  if (currentHandle) return currentHandle;

  const token = randomBytes(32).toString("hex");
  const server = createServer((req, res) => {
    handleRequest(req, res, token).catch((err) => {
      // handleRequest only rejects on unexpected errors - log so we can see
      // them and respond with a generic 500 so the client doesn't hang.
      console.error("[agent-socket] unhandled handler error", err);
      if (!res.headersSent) {
        res.writeHead(500, { "Content-Type": "application/json" });
      }
      try {
        res.end(JSON.stringify({ error: "internal error" }));
      } catch {
        /* socket may already be torn down */
      }
    });
  });

  // Stop the server from leaking handles when sockets idle.
  server.on("connection", (socket) => {
    if (process.platform === "win32") acceptedAt.set(socket, Date.now());
    socket.setKeepAlive(false);
    socket.setTimeout(30_000, () => {
      socket.destroy();
    });
  });

  await new Promise<void>((resolve, reject) => {
    const onError = (err: Error) => {
      server.removeListener("error", onError);
      reject(err);
    };
    server.on("error", onError);
    server.listen(0, "127.0.0.1", () => {
      server.removeListener("error", onError);
      resolve();
    });
  });

  const address = server.address();
  if (!address || typeof address === "string") {
    server.close();
    throw new Error("[agent-socket] failed to determine listening address");
  }
  const url = `http://127.0.0.1:${address.port}`;
  currentHandle = { server, url, token };
  setAgentSocketCapabilityEndpoint(url);
  // The handshake file is how every trusted caller (the codara-studio MCP
  // server, the cora CLI, Cora's Pi processes) finds the socket: the root
  // token is never exported into terminals. Best-effort: a failed write
  // leaves those callers reporting Codara as offline.
  void writeHandshakeFile({ url, token }).catch((err) =>
    console.warn("[agent-socket] failed to write handshake file:", err),
  );
  return currentHandle;
}

/** Stop the server. Safe to call multiple times. */
export async function stopAgentSocket(): Promise<void> {
  const handle = currentHandle;
  if (!handle) return;
  currentHandle = null;
  setAgentSocketCapabilityEndpoint(null);
  // Remove the handshake file so any MCP server child that survived Codara's
  // shutdown returns "Codara offline" on next call instead of speaking to a
  // closed port.
  await fsp.rm(handshakeFilePath(), { force: true }).catch(() => undefined);
  await new Promise<void>((resolve) => {
    handle.server.close(() => resolve());
    // close() waits for all open connections - force the issue so quit
    // doesn't hang behind a long-poll from a stuck sub-agent.
    handle.server.closeAllConnections?.();
  });
}

function handshakeFilePath(): string {
  return join(codaraHome(), HANDSHAKE_FILE);
}

async function writeHandshakeFile(input: { url: string; token: string }): Promise<void> {
  const payload = JSON.stringify({
    url: input.url,
    token: input.token,
    pid: process.pid,
    appVersion: app.getVersion(),
    writtenAt: new Date().toISOString(),
  }, null, 2);
  await writeFileAtomic(handshakeFilePath(), payload, { mode: 0o600 });
}

async function handleRequest(req: IncomingMessage, res: ServerResponse, expectedToken: string): Promise<void> {
  // Method/path gate before any work - we only speak POST /rpc.
  if (req.method !== "POST" || req.url !== "/rpc") {
    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "not found" }));
    return;
  }

  const auth = authenticateRequest(req, expectedToken);
  if (!auth) {
    res.writeHead(401, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "unauthorized" }));
    return;
  }

  const body = await readBody(req);
  if (body === null) {
    writeJsonRpc(res, errorResponse(null, ERR_INVALID_REQUEST, "request body is unreadable"));
    return;
  }
  if (typeof body !== "string") {
    writeJsonRpc(res, errorResponse(null, ERR_INVALID_REQUEST, requestTooLargeMessage(body.tooLarge, MAX_LARGE_REQUEST_BYTES)));
    return;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    writeJsonRpc(res, errorResponse(null, ERR_PARSE, "invalid JSON"));
    return;
  }

  // Batch requests are part of JSON-RPC 2.0 but we don't need them for the
  // initial set of verbs - keep the surface small until a real caller asks.
  if (Array.isArray(parsed)) {
    writeJsonRpc(res, errorResponse(null, ERR_INVALID_REQUEST, "batch requests are not supported"));
    return;
  }

  const reqObj = parsed as Partial<JsonRpcRequest> | null;
  const id: JsonRpcId =
    reqObj && (typeof reqObj.id === "string" || typeof reqObj.id === "number")
      ? reqObj.id
      : null;

  if (!reqObj || reqObj.jsonrpc !== "2.0" || typeof reqObj.method !== "string") {
    writeJsonRpc(res, errorResponse(id, ERR_INVALID_REQUEST, "invalid JSON-RPC envelope"));
    return;
  }
  const bodyBytes = Buffer.byteLength(body, "utf8");
  if (bodyBytes > MAX_REQUEST_BYTES && !LARGE_REQUEST_METHODS.has(reqObj.method)) {
    writeJsonRpc(res, errorResponse(id, ERR_INVALID_REQUEST, requestTooLargeMessage(bodyBytes, MAX_REQUEST_BYTES)));
    return;
  }

  // We have an authenticated, well-formed dispatch. The 30s idle timeout
  // installed per-connection exists only to reap stalled handshakes; the
  // orchestrator long-poll methods (ask_user / wait_for_workers) hold this
  // connection open for up to 20 min with zero socket traffic, so leaving
  // the timer armed would destroy the socket mid-poll and hand the one-shot
  // MCP client a spurious ECONNRESET. Disarm it now that real work begins.
  req.socket.setTimeout(0);

  const response = await dispatch(reqObj.method, reqObj.params, id, res, auth);
  writeJsonRpc(res, response);
}

type AgentSocketAuth =
  | { kind: "root" }
  | { kind: "scoped"; claim: AgentSocketCapabilityClaim }
  | { kind: "pane"; paneId: string };

function authenticateRequest(
  req: IncomingMessage,
  expectedToken: string,
): AgentSocketAuth | null {
  const header = req.headers["authorization"];
  if (typeof header !== "string") return null;
  const match = /^Bearer\s+(.+)$/.exec(header);
  if (!match) return null;
  const presented = match[1].trim();
  const expectedBuf = Buffer.from(expectedToken, "utf8");
  const presentedBuf = Buffer.from(presented, "utf8");
  if (presentedBuf.length === expectedBuf.length) {
    try {
      if (timingSafeEqual(presentedBuf, expectedBuf)) {
        return { kind: "root" };
      }
    } catch {
      // Fall through to a scoped-token lookup.
    }
  }
  const claim = authorizeAgentSocketCapability(presented);
  if (claim) return { kind: "scoped", claim };
  const pane = authorizePaneSocketCapability(presented);
  return pane ? { kind: "pane", paneId: pane.paneId } : null;
}

function requestTooLargeMessage(bytes: number, limit: number): string {
  const kb = (value: number) => `${Math.ceil(value / 1024)} KB`;
  return `request too large: ${kb(bytes)} is over the ${kb(limit)} limit. Send a smaller payload (fewer or shorter items).`;
}

// Resolves the body text, { tooLarge } once the body passes the large-request
// cap (the rest is drained so the error reaches the caller), or null when the
// stream fails or exceeds even the drain cap.
function readBody(req: IncomingMessage): Promise<string | { tooLarge: number } | null> {
  return new Promise((resolve) => {
    let total = 0;
    const chunks: Buffer[] = [];
    let kept = 0;
    let overflow = false;
    let done = false;
    const finish = (value: string | { tooLarge: number } | null) => {
      if (done) return;
      done = true;
      resolve(value);
    };
    req.on("data", (chunk: Buffer) => {
      if (done) return;
      total += chunk.length;
      if (total > MAX_DRAINED_REQUEST_BYTES) {
        finish(null);
        try {
          req.destroy();
        } catch {
          /* best-effort */
        }
        return;
      }
      if (total > MAX_LARGE_REQUEST_BYTES) {
        overflow = true;
        chunks.length = 0;
        return;
      }
      chunks.push(chunk);
      kept += chunk.length;
    });
    req.on("end", () => finish(overflow ? { tooLarge: total } : Buffer.concat(chunks, kept).toString("utf8")));
    req.on("error", () => finish(null));
  });
}

// Orchestrator RPCs that mutate the run. While auto-compaction is summarizing
// a run's conversation (run-store's isRunMidAutoCompaction window), these are
// rejected: the summarize turn runs against the live manager session with its
// MCP tools attached, and only a prompt instruction stops the model from
// calling them - a stray codara_spawn_workers / codara_complete / codara_ask_user
// mid-compaction would mutate a run whose conversation is about to cut over.
// Read-only methods (get_worker_status, wait_for_workers, check_messages,
// whiteboard_get, board_get) and codara_remember (writes memory files, not run
// state) stay available. spawn_terminals is absent because it carries no runId
// and opens desktop terminals via the terminal bridge without touching RunState.
// The automation.* mutators join them for the same reason, now that an ordinary
// auto/execute chat carries the automation roster: creating, editing, firing, or
// deleting a loom mid-compaction would mutate durable scheduler state (and the
// consent gate would post a blocking question) against a conversation that is
// about to cut over. The read-only verbs (list/get/wait) stay available.
const MID_COMPACTION_BLOCKED_METHODS = new Set<string>([
  "orchestrator.spawn_workers",
  "orchestrator.ask_user",
  "orchestrator.complete",
  "orchestrator.request_next_iteration",
  "orchestrator.message_workers",
  "orchestrator.name_chat",
  "orchestrator.plan_update",
  "orchestrator.whiteboard_update",
  "orchestrator.whiteboard_arrange",
  "orchestrator.whiteboard_review",
  "orchestrator.board_update",
  "automation.create",
  "automation.update",
  "automation.run_now",
  "automation.set_enabled",
  "automation.pause",
  "automation.resume",
  "automation.stop",
  "automation.delete",
  "automation.name_chat",
  "workflow.run",
  "workflow.stop",
  "workflow.resume",
  "workflow.save",
  "worktree.create",
  "worktree.remove",
  "session.start",
  "session.run",
  "session.close",
  "session.interrupt",
  "session.message",
  "session.inbox",
  "session.relay",
  "review.findings",
]);

// The in-process Pi extension and MCP roster both hide these capabilities for
// imported PR runs. Enforce the same boundary at the authenticated socket so a
// stale extension, hand-crafted request, or future roster regression cannot
// turn adversarial repository content into terminal execution, durable memory,
// or an automation that later runs with trusted policy.
const UNTRUSTED_PULL_REQUEST_BLOCKED_METHODS = new Set<string>([
  "terminal.read",
  "terminal.create",
  "terminal.write",
  "terminal.close",
  "terminal.run",
  "terminal.list",
  "agent.notify",
  "agent.present",
  "html.preview",
  "html.render",
  "home.widget",
  "project.context",
  "workspace.action",
  "orchestrator.spawn_terminals",
  "orchestrator.remember",
  "orchestrator.recall",
  "worktree.create",
  "worktree.list",
  "worktree.remove",
  "worktree.setup",
  "worktree.cleanup",
  "session.start",
  "session.run",
  "session.close",
  "session.interrupt",
  "session.status",
  "session.wait",
  "session.message",
  "session.inbox",
  "session.list_all",
  "session.relay",
]);

// A terminal that makes a worktree changes worktrees like worktree.create.
function midCompactionBlocked(method: string, params: Record<string, unknown>): boolean {
  return (
    MID_COMPACTION_BLOCKED_METHODS.has(method) ||
    (method === "worktree.cleanup" && (params.action === "remove" || params.action === "mine")) ||
    (method === "terminal.create" && params.worktree !== undefined && params.worktree !== null)
  );
}

function isUntrustedPullRequestBlockedMethod(method: string, previewToolRefusesUntrustedRuns: (name: string) => boolean): boolean {
  return (
    UNTRUSTED_PULL_REQUEST_BLOCKED_METHODS.has(method) ||
    method.startsWith("automation.") ||
    method.startsWith("workflow.") ||
    previewToolRefusesUntrustedRuns(method)
  );
}

async function dispatch(
  method: string,
  rawParams: unknown,
  id: JsonRpcId,
  res: ServerResponse,
  auth: AgentSocketAuth,
): Promise<JsonRpcResponse> {
  const params =
    rawParams && typeof rawParams === "object"
      ? { ...(rawParams as Record<string, unknown>) }
      : {};

  try {
    if (auth.kind === "scoped") {
      if (!auth.claim.allowedMethods.includes(method)) {
        return errorResponse(
          id,
          ERR_FORBIDDEN,
          "this capability is unavailable to the calling agent process",
        );
      }
      // The claim, never model-authored JSON, owns run routing. This closes the
      // global-bearer substitution hole where an imported-PR process could
      // otherwise name a trusted sibling run in an allowed method.
      params.runId = auth.claim.runId;
    }
    if (auth.kind === "pane") {
      if (!(PANE_SOCKET_METHODS as readonly string[]).includes(method)) {
        return errorResponse(
          id,
          ERR_FORBIDDEN,
          "a terminal pane's credential only opens terminals over or beside that pane",
        );
      }
      // The token, never the request, names the pane, so a process can only
      // open terminals over or beside the pane it runs in.
      delete params.runId;
      params.paneId = auth.paneId;
    }
    const { hasPreviewTool, previewToolRefusesUntrustedRuns } = await import("./preview-tools");
    if (isUntrustedPullRequestBlockedMethod(method, previewToolRefusesUntrustedRuns)) {
      const runId = stringParam(params, "runId");
      if (runId) {
        const run = await (await getRunStore()).getRun(runId);
        if (run && runProjectPolicyMode(run) === "untrusted-pull-request") {
          return errorResponse(
            id,
            ERR_FORBIDDEN,
            "this capability is unavailable for an imported pull-request run",
          );
        }
      }
    }
    if (midCompactionBlocked(method, params)) {
      const runId = stringParam(params, "runId");
      if (runId && (await getRunStore()).isRunMidAutoCompaction(runId)) {
        return errorResponse(
          id,
          ERR_INVALID_PARAMS,
          "conversation compaction is in progress for this run; retry shortly",
        );
      }
    }
    // The browser and other studio tools, one module per area (preview-tools/).
    if (hasPreviewTool(method)) return await handlePreviewToolRpc(method, params, id, res);
    switch (method) {
      case "terminal.read":
        return await handleTerminalRead(params, id);
      case "terminal.create":
        return await handleTerminalCreate(params, id, auth.kind, res);
      case "session.start":
        return await handleSessionStart(params, id, auth.kind, res);
      case "session.run":
        return await handleSessionRun(params, id, auth.kind, res);
      case "project.context":
        return await handleProjectContext(params, id, res);
      case "workspace.action":
        return await handleWorkspaceAction(params, id, res);
      case "review.findings":
        return await handleReviewFindings(params, id);
      case "session.status":
        return await handleSessionStatus(params, id);
      case "session.wait":
        return await handleSessionWait(params, id, res);
      case "session.message":
      case "session.close":
      case "session.interrupt":
        return await handleSessionAction(method, params, id, res);
      case "session.inbox":
        return await handleSessionInbox(params, id, res);
      case "session.list_all":
        return await handleSessionListAll(params, id);
      case "session.relay":
        return await handleSessionRelayRpc(params, id, auth.kind, res);
      case "terminal.write":
        return await handleTerminalWrite(params, id);
      case "terminal.close":
        return await handleTerminalClose(params, id);
      case "terminal.run":
        return await handleTerminalRun(params, id, res, auth.kind);
      case "terminal.list":
        return await handleTerminalList(params, id);
      case "pane.open":
        return await handlePaneOpen(params, id);
      case "agent.present": {
        const { presentCard } = await import("./chat-visuals/present");
        const result = await presentCard(params, async () => {
          const win = getTrustedMainWindow();
          return win && !win.webContents.isDestroyed() ? resolveCallerPaneId(params) : null;
        });
        return "error" in result ? errorResponse(id, ERR_INVALID_PARAMS, result.error) : successResponse(id, result);
      }
      case "html.preview":
      case "html.render":
        return await handleHtmlVisual(method, params, id);
      case "home.widget":
        return await handleHomeWidget(params, id);
      case "agent.notify":
        return await handleAgentNotify(params, id);
      case "chat.append":
        return await handleChatAppend(params, id);
      case "chat.create":
        return await handleChatCreate(params, id);
      case "chat.send":
        return await handleChatSend(params, id);
      case "chat.wait":
        return await handleChatWait(params, id, res);
      case "chat.events":
        return await handleChatEvents(params, id, res);
      case "chat.cancel":
        return await handleChatCancel(params, id);
      case "chat.configure":
      case "chat.rename":
      case "chat.compact":
      case "chat.delete":
      case "models.list":
        if (auth.kind !== "root") {
          return errorResponse(id, ERR_FORBIDDEN, "Chat settings are user-owned.");
        }
        return await handleCliChatSettings(method, params, id);
      case "chat.resume":
        if (auth.kind !== "root") {
          return errorResponse(
            id,
            ERR_FORBIDDEN,
            "manager turn recovery is available only to the user-owned Cora CLI",
          );
        }
        return await handleChatResume(params, id);
      case "workspace.prune":
        return await handleWorkspacePrune(params, id);
      case "worktree.create":
      case "worktree.list":
      case "worktree.remove":
      case "worktree.setup":
        return await handleWorktree(method, params, id, auth.kind, res);
      case "worktree.cleanup":
        return await handleWorktreeCleanup(params, id, res);
      case "accounts.list":
        return await handleAccountsList(id);
      case "accounts.anthropic.renew":
        // Cora's Pi processes renew their Claude login here instead of
        // spending the refresh token themselves. A scoped (imported-PR)
        // process reaches this only because its claim lists the method, and
        // every caller must present the login's current refresh token.
        return await handleAnthropicRenew(params, id);
      case "accounts.use":
      case "accounts.rename":
      case "accounts.remove":
      case "accounts.login.start":
      case "accounts.login.poll":
      case "accounts.login.respond":
      case "accounts.login.cancel":
      case "nativeAccounts.list":
      case "nativeAccounts.use":
      case "nativeAccounts.rename":
      case "nativeAccounts.remove":
      case "nativeAccounts.logout":
      case "nativeAccounts.add":
      case "nativeAccounts.login":
        if (auth.kind !== "root") {
          return errorResponse(id, ERR_FORBIDDEN, "Account settings are user-owned.");
        }
        return method.startsWith("nativeAccounts.")
          ? await handleNativeAccounts(method, params, id)
          : await handleSubscriptionAccounts(method, params, id);
      case "profiles.list":
      case "profiles.create":
      case "profiles.use":
        if (auth.kind !== "root") {
          return errorResponse(id, ERR_FORBIDDEN, "Cora profiles are user-owned.");
        }
        return await handleCoraProfiles(method, params, id);
      case "app.info":
        return handleAppInfo(id);
      case "app.screenshot":
        return await handleAppScreenshot(id);
      case "app.evaluate":
        return await handleAppEvaluate(params, id);
      case "app.notify":
        return await handleAppNotify(params, id);
      case "app.prefs.get":
        return await handleAppPrefsGet(params, id);
      case "app.prefs.set":
        return await handleAppPrefsSet(params, id);
      case "orchestrator.spawn_workers":
        return await handleOrchestratorSpawnWorkers(params, id);
      case "orchestrator.spawn_terminals":
        return handleOrchestratorSpawnTerminals(params, id);
      case "orchestrator.ask_user":
        return await handleOrchestratorAskUser(params, id, res);
      case "orchestrator.complete":
        return await handleOrchestratorComplete(params, id);
      case "orchestrator.request_next_iteration":
        return await handleOrchestratorRequestNextIteration(params, id);
      case "orchestrator.get_worker_status":
        return await handleOrchestratorGetWorkerStatus(params, id);
      case "orchestrator.wait_for_workers":
        return await handleOrchestratorWaitForWorkers(params, id, res);
      case "orchestrator.message_workers":
        return await handleOrchestratorMessageWorkers(params, id);
      case "orchestrator.check_messages":
        return await handleOrchestratorCheckMessages(params, id);
      case "orchestrator.name_chat":
        return await handleOrchestratorNameChat(params, id);
      case "orchestrator.plan_update":
        return await handleOrchestratorPlanUpdate(params, id);
      case "orchestrator.whiteboard_inspect":
      case "orchestrator.whiteboard_arrange":
      case "orchestrator.whiteboard_review":
        return await handleOrchestratorWhiteboardQuality(method, params, id);
      case "orchestrator.whiteboard_get":
        return await handleOrchestratorWhiteboardGet(params, id);
      case "orchestrator.whiteboard_update":
        return await handleOrchestratorWhiteboardUpdate(params, id);
      case "orchestrator.board_get":
        return await handleOrchestratorBoardGet(params, id);
      case "orchestrator.board_update":
        return await handleOrchestratorBoardUpdate(params, id);
      case "orchestrator.remember":
        return await handleOrchestratorRemember(params, id);
      case "orchestrator.recall":
        return await handleOrchestratorRecall(params, id);
      case "automation.list":
        return await handleAutomationList(params, id);
      case "automation.get":
        return await handleAutomationGet(params, id);
      case "automation.create":
        return await handleAutomationCreate(params, id);
      case "automation.update":
        // res threads through so the server-side consent gate can long-poll for
        // the user's Allow/Deny and abort cleanly if the MCP client hangs up.
        return await handleAutomationUpdate(params, id, res);
      case "automation.run_now":
        return await handleAutomationRunNow(params, id);
      case "automation.wait":
        return await handleAutomationWait(params, id, res);
      case "automation.set_enabled":
        return await handleAutomationSetEnabled(params, id, res);
      case "automation.pause":
        return await handleAutomationPause(params, id);
      case "automation.resume":
        return await handleAutomationResume(params, id);
      case "automation.stop":
        return await handleAutomationStop(params, id);
      case "automation.delete":
        // res threads through for the same consent gate as update (deletes are
        // destructive and require explicit user approval).
        return await handleAutomationDelete(params, id, res);
      case "automation.name_chat":
        return await handleAutomationNameChat(params, id);
      case "workflow.list":
        return await handleWorkflowList(params, id);
      case "workflow.get":
        return await handleWorkflowGet(params, id);
      case "workflow.check":
        return await handleWorkflowCheck(params, id);
      case "workflow.run":
        // res threads through for the consent gate and its client-gone abort.
        return await handleWorkflowRun(params, id, res);
      case "workflow.status":
        return await handleWorkflowStatus(params, id);
      case "workflow.wait":
        return await handleWorkflowWait(params, id, res);
      case "workflow.stop":
        return await handleWorkflowStop(params, id);
      case "workflow.resume":
        return await handleWorkflowResume(params, id, res);
      case "workflow.save":
        return await handleWorkflowSave(params, id, res);
      case "pane.split":
        // Splitting a pane in an EXISTING tab still needs active-tab/active-pane
        // selection semantics we haven't designed yet. terminal.create (above)
        // now covers the "give the agent its own terminal" case via the
        // terminal-bridge roundtrip; pane.split stays a structured stub so a
        // sub-agent can branch cleanly on "verb spec'd but not yet implemented".
        return errorResponse(id, ERR_NOT_IMPLEMENTED, `${method} is not implemented yet`);
      default:
        return errorResponse(id, ERR_METHOD_NOT_FOUND, `unknown method: ${method}`);
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return errorResponse(id, ERR_INTERNAL, message);
  }
}

const paneIo: PaneIo = {
  exists: (paneId) => pty.exists(paneId),
  readTail: (paneId, maxBytes) => pty.readTail(paneId, maxBytes),
  tap: (paneId, handler) => pty.tap(paneId, handler),
  onExit: (paneId, handler) => pty.onExit(paneId, () => handler()),
  inject: (paneId, text, opts) => pty.inject(paneId, text, opts),
};
const paneCursors = new PaneOutputCursors(paneIo);
// The latest line terminal.write submitted per pane, for terminal.run.
const recentSubmits = new Map<string, { at: number; cursor: number }>();
// Panes with a terminal.run in flight. Two parallel calls would both see an
// idle prompt and type their commands into one shell, each reading the
// other's output and exit marker as its own.
const runningPanes = new Set<string>();

function clampNumberParam(
  params: Record<string, unknown>,
  key: string,
  fallback: number,
  min: number,
  max: number,
): number {
  const value = optionalNumberParam(params, key);
  return value === null ? fallback : Math.max(min, Math.min(Math.floor(value), max));
}

async function handleTerminalRead(
  params: Record<string, unknown>,
  id: JsonRpcId,
): Promise<JsonRpcResponse> {
  const paneId = stringParam(params, "paneId");
  if (!paneId) return errorResponse(id, ERR_INVALID_PARAMS, "paneId is required");
  const rawMode = params.mode;
  if (rawMode !== undefined && rawMode !== "text" && rawMode !== "screen") {
    return errorResponse(id, ERR_INVALID_PARAMS, "mode must be text or screen");
  }
  const lines = clampNumberParam(params, "lines", TERMINAL_READ_DEFAULT_LINES, 1, TERMINAL_READ_MAX_LINES);
  if (!pty.hasSession(paneId)) {
    return errorResponse(id, ERR_INVALID_PARAMS, `unknown pane: ${paneId}`);
  }

  const since = optionalNumberParam(params, "since");
  if (since !== null && rawMode !== "screen") {
    const read = paneCursors.readSince(paneId, Math.floor(since), TERMINAL_READ_MAX_BYTES);
    if (!read) return errorResponse(id, ERR_INVALID_PARAMS, `unknown pane: ${paneId}`);
    const all = cleanTerminalText(read.bytes);
    const slice = all.slice(-lines);
    return successResponse(id, {
      paneId,
      mode: "text",
      cursor: read.cursor,
      lines: slice.length,
      truncated: read.truncated || all.length > slice.length,
      ...(read.missedBytes > 0 ? { missedBytes: read.missedBytes } : {}),
      text: slice.join("\n"),
    });
  }

  // Taken before the tail so a follow-up `since` read never skips bytes.
  const cursor = paneCursors.current(paneId);
  if (rawMode === "screen") {
    const tail = pty.readTail(paneId, TERMINAL_READ_SCREEN_BYTES);
    if (tail === null) return errorResponse(id, ERR_INVALID_PARAMS, `unknown pane: ${paneId}`);
    const size = pty.sessionDimensions(paneId) ?? { cols: 120, rows: 40 };
    const screen = await renderTerminalScreen(tail, size.cols, size.rows, lines);
    return successResponse(id, {
      paneId,
      mode: "screen",
      cursor,
      altScreen: screen.altScreen,
      lines: screen.lines.length,
      text: screen.lines.join("\n"),
    });
  }

  const tail = pty.readTail(paneId, TERMINAL_READ_MAX_BYTES);
  if (tail === null) {
    return errorResponse(id, ERR_INVALID_PARAMS, `unknown pane: ${paneId}`);
  }
  const allLines = cleanTerminalText(tail);
  const slice = allLines.slice(-lines);
  return successResponse(id, {
    paneId,
    mode: "text",
    cursor,
    lines: slice.length,
    truncatedBytes: tail.length >= TERMINAL_READ_MAX_BYTES,
    text: slice.join("\n"),
  });
}

// Runs a command in an agent-owned pane (or a new one) and waits for the
// shell to report it finished, so an agent does not poll write/read/read.
async function handleTerminalRun(
  params: Record<string, unknown>,
  id: JsonRpcId,
  res: ServerResponse,
  authKind: AgentSocketAuth["kind"],
): Promise<JsonRpcResponse> {
  const command = typeof params.command === "string" ? params.command.trim() : "";
  if (!command) return errorResponse(id, ERR_INVALID_PARAMS, "command is required");
  if (/[\r\n]/.test(command)) {
    return errorResponse(id, ERR_INVALID_PARAMS, "command must be a single line; join steps with && or ;");
  }
  const group = tabGroupParam(params);
  if (group === undefined) return errorResponse(id, ERR_INVALID_PARAMS, TAB_GROUP_PARAM_ERROR);
  const runId = stringParam(params, "runId");
  const requestedPaneId = stringParam(params, "paneId");
  if (requestedPaneId) {
    await adoptRestoredAgentTerminal(requestedPaneId, params);
    const caller = await callerForOwnedTerminal(requestedPaneId, params);
    if (!agentTerminals.isActiveOwnedBy(requestedPaneId, runId, caller)) {
      return errorResponse(
        id,
        ERR_INVALID_PARAMS,
        "terminal.run is only permitted on active panes you created with codara_terminal_create or codara_terminal_run",
      );
    }
    const refusal = caller && await typingRefusal(requestedPaneId, caller.paneId);
    if (refusal) return errorResponse(id, ERR_FORBIDDEN, refusal);
    if (!pty.exists(requestedPaneId)) return errorResponse(id, ERR_INVALID_PARAMS, `unknown pane: ${requestedPaneId}`);
    if (runningPanes.has(requestedPaneId)) {
      return errorResponse(
        id,
        ERR_INVALID_PARAMS,
        `pane ${requestedPaneId} already has a codara_terminal_run in progress. Wait for it, or omit paneId to run in a new terminal.`,
      );
    }
    runningPanes.add(requestedPaneId);
  }

  // Registered before any wait, so a client that cancels while the pane is
  // still opening or settling never has its command typed afterwards.
  const abort = new AbortController();
  const onClose = () => {
    if (!res.writableEnded) abort.abort();
  };
  res.once("close", onClose);
  let paneId = requestedPaneId;
  try {
    let created: { tabId: string; paneId: string; cwd: string; group?: string } | null = null;
    let joinedGroup: string | null = null;
    if (paneId) {
      // Grouping is cosmetic: a pane the renderer cannot place still runs.
      if (group) {
        joinedGroup =
          (
            await requestTerminalOp<{ group?: string }>("group", { paneId, group }, { timeoutMs: 5_000 }).catch(
              () => null,
            )
          )?.group ?? null;
      }
      // A line codara_terminal_write submitted just before this call may not
      // have started yet, and its markers would be read as this command's.
      // Wait briefly for the shell to report it finished.
      const submitted = recentSubmits.get(paneId);
      if (submitted) {
        recentSubmits.delete(paneId);
        const settleBy = submitted.at + TERMINAL_RUN_SUBMIT_SETTLE_MS;
        while (Date.now() < settleBy && !abort.signal.aborted) {
          const since = paneCursors.readSince(paneId, submitted.cursor, TERMINAL_SHELL_STATE_BYTES);
          if (!since || shellActivity(since.bytes) === "idle") break;
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
      }
      if (shellActivity(pty.readTail(paneId, TERMINAL_SHELL_STATE_BYTES)) === "running") {
        return errorResponse(
          id,
          ERR_INVALID_PARAMS,
          `pane ${paneId} is still running a command. Read it with codara_terminal_read, interrupt it with codara_terminal_write (text "\\u0003", submit false), or omit paneId to run in a new terminal.`,
        );
      }
    } else {
      const createParams: Record<string, unknown> = {};
      for (const key of ["cwd", "title", "runId", "callerPaneId", "callerPid"]) {
        if (params[key] !== undefined) createParams[key] = params[key];
      }
      if (group) createParams.group = group;
      const createdResponse = await handleTerminalCreate(createParams, id, authKind, res);
      if (createdResponse.error) return createdResponse;
      created = createdResponse.result as { tabId: string; paneId: string; cwd: string; group?: string };
      paneId = created.paneId;
      joinedGroup = created.group ?? null;
      runningPanes.add(paneId);
      // A new shell prints its first prompt marker once it reads input; a
      // shell without integration never does, so the wait is bounded.
      const readyBy = Date.now() + TERMINAL_RUN_PROMPT_WAIT_MS;
      while (
        Date.now() < readyBy &&
        !abort.signal.aborted &&
        shellActivity(pty.readTail(paneId, TERMINAL_SHELL_STATE_BYTES)) === null
      ) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    }

    paneCursors.current(paneId);
    const result = await runInPane(paneIo, paneId, command, {
      timeoutMs: clampNumberParam(params, "timeoutMs", TERMINAL_RUN_DEFAULT_TIMEOUT_MS, 1_000, TERMINAL_RUN_MAX_TIMEOUT_MS),
      quietMs: clampNumberParam(params, "quietMs", TERMINAL_RUN_DEFAULT_QUIET_MS, 300, 60_000),
      maxLines: clampNumberParam(params, "lines", TERMINAL_READ_DEFAULT_LINES, 1, TERMINAL_READ_MAX_LINES),
      signal: abort.signal,
    });
    // Outside a Cora run nothing closes a new tab, so an agent that omits
    // paneId on every call would fill the workspace with them.
    const next =
      result.status === "timeout"
        ? "The command is still running. Read new output with codara_terminal_read since=cursor."
        : result.status === "quiet"
          ? "Output went quiet, but this shell reports no exit marker, so the command may still be running. Check with codara_terminal_read since=cursor."
          : created
            ? "Pass this paneId to your next codara_terminal_run instead of opening another tab, and close it with codara_terminal_close when you are done."
            : undefined;
    return successResponse(id, {
      paneId,
      ...(created ? { tabId: created.tabId, cwd: created.cwd } : {}),
      ...(joinedGroup ? { group: joinedGroup } : {}),
      ...result,
      cursor: paneCursors.current(paneId),
      ...(next ? { next } : {}),
    });
  } finally {
    res.off("close", onClose);
    if (paneId) runningPanes.delete(paneId);
  }
}

interface CallerPlacement {
  paneId: string;
  workspaceId: string;
  tabId: string;
}

interface StudioTerminalListing {
  paneId: string;
  tabId: string;
  workspaceId: string;
  title?: string;
  cwd?: string;
  profile?: string;
  group?: string;
  groupId?: string;
  agentOwner?: TerminalAgentOwner;
  agentPermission?: AgentPermission;
}

// The agent CLI session the caller runs (shared/agent-terminal-owner.ts):
// captured in its pane after its agent started.
function paneAgentSession(paneId: string | null, agentStartedMs: number | null): string | null {
  if (!paneId) return null;
  const chat = chatInPane(paneId);
  if (chat) return callerAgentSession(chatSession(chat), { runtime: chat.runtime, startedMs: agentStartedMs });
  const live = terminalAgentStateSnapshot().find((state) => state.paneId === paneId)?.runtime ?? null;
  return callerAgentSession(latestSessionStart(paneId), { runtime: live, startedMs: agentStartedMs });
}

const CALLER_PLACEMENT_CACHE_MS = 5_000;
const callerPlacementCache = new Map<string, { at: number; placement: CallerPlacement | null }>();

// within: a caller with one deadline (terminal.create) gives the lookup what is
// left of it, a hold for a starting window included.
async function listStudioTerminals(within?: CreateDeadline): Promise<StudioTerminalListing[]> {
  // The copy the renderer keeps main up to date with, when it is as current
  // as a round trip would be: a busy renderer (seconds on a loaded machine)
  // made this 5 s round trip time out.
  const cached = cachedStudioTerminalInventory();
  if (cached) return cached as unknown as StudioTerminalListing[];
  const inventory = await requestTerminalOp<StudioTerminalListing[]>(
    "list",
    {},
    within ? lookupOptions(within) : { timeoutMs: 5_000 },
  );
  return Array.isArray(inventory) ? inventory : [];
}

async function paneWorkspaceId(paneId: string, within?: CreateDeadline): Promise<string | null> {
  const watched = terminalPanePlacement(paneId) ?? sessionChatPlace(paneId);
  if (watched) return watched.workspaceId;
  const listed = (await listStudioTerminals(within).catch(() => [])).find((entry) => entry.paneId === paneId);
  return listed?.workspaceId ?? null;
}

/**
 * The most the agent in this pane may start another with. A chat's own engine
 * says it for Chat, and for a terminal the pane's layout does: no agent can
 * write either. A list that cannot be read must not pass for "no limit".
 */
async function paneLimit(paneId: string | null | undefined, within?: CreateDeadline): Promise<PermissionLimit | null> {
  if (!paneId) return null;
  const chat = chatInPane(paneId);
  if (chat) return chatLimit(chat.current);
  const listed = await listStudioTerminals(within);
  return permissionLimit(listed.find((entry) => entry.paneId === paneId)?.agentPermission);
}

/**
 * Why an agent with a limit may not type into this pane: what it writes there
 * could answer a permission prompt of an agent it started, which is the user's
 * to answer.
 */
async function typingRefusal(paneId: string, callerPaneId: string | null | undefined): Promise<string | null> {
  const sessions = agentSessions();
  await sessions.load();
  if (!sessions.holdsPane(paneId) || !(await paneLimit(callerPaneId))) return null;
  return "This tab holds an agent you started, and your chat asks before it acts. Use codara_session_message; the user answers its prompts in its tab.";
}

type AgentCaller = AgentTerminalCaller & { paneId: string | null };

// Callers scopePreviewToCaller already resolved, keyed by the request's own
// params: scoping drops the pid, and nothing in tool JSON may stand in for it.
const scopedCallers = new WeakMap<Record<string, unknown>, AgentCaller>();

// Who a run-less caller is: its verified pane, its process, and its agent
// CLI session (agent-terminal-registry.ts decides ownership from these).
async function resolveAgentCaller(params: Record<string, unknown>): Promise<AgentCaller> {
  const scoped = scopedCallers.get(params);
  if (scoped) return scoped;
  const identity = await callerPanes.identify(params);
  return {
    paneId: identity.paneId,
    process: identity.process,
    sessionId: paneAgentSession(identity.paneId, identity.agentStartedMs),
  };
}

// The caller, looked up only for a terminal a run-less agent opened, so writes
// to a run's or the workspace's terminals skip the process walk. A terminal
// with no recorded opener is nobody's, whoever asks.
async function callerForOwnedTerminal(
  paneId: string,
  params: Record<string, unknown>,
): Promise<AgentTerminalCaller | null> {
  if (stringParam(params, "runId")) return null;
  if (!agentTerminals.openerOf(paneId)) return null;
  return resolveAgentCaller(params);
}

// Where the calling agent's own pane sits, so browser, list and notify calls
// act on the agent's workspace rather than whichever one is on screen.
async function resolveCallerPlacement(params: Record<string, unknown>): Promise<CallerPlacement | null> {
  const hinted = stringParam(params, "callerPaneId") ?? "";
  const pid = typeof params.callerPid === "number" ? String(params.callerPid) : "";
  if (!hinted && !pid) return null;
  const key = `${hinted}|${pid}`;
  const cached = callerPlacementCache.get(key);
  if (cached && Date.now() - cached.at < CALLER_PLACEMENT_CACHE_MS) return cached.placement;
  let placement: CallerPlacement | null = null;
  const paneId = await resolveCallerPaneId(params);
  if (paneId) {
    const watched = terminalPanePlacement(paneId) ?? sessionChatPlace(paneId);
    if (watched) {
      placement = { paneId, workspaceId: watched.workspaceId, tabId: watched.tabId };
    } else {
      const listed = (await listStudioTerminals().catch(() => [])).find((entry) => entry.paneId === paneId);
      if (listed) placement = { paneId, workspaceId: listed.workspaceId, tabId: listed.tabId };
    }
  }
  if (callerPlacementCache.size > 64) callerPlacementCache.clear();
  callerPlacementCache.set(key, { at: Date.now(), placement });
  return placement;
}

// codara://tab and codara://group links (shared/tab-links.ts) an agent can
// hand the user or pass to codara_tab.
function tabLinks(entry: StudioTerminalListing): { link: string; groupLink?: string } {
  return {
    link: tabLink(entry.workspaceId, entry.tabId),
    ...(entry.groupId ? { groupLink: groupLink(entry.workspaceId, entry.groupId) } : {}),
  };
}

async function handleTerminalList(
  params: Record<string, unknown>,
  id: JsonRpcId,
): Promise<JsonRpcResponse> {
  const runId = stringParam(params, "runId");
  let workspaceId: string | null = null;
  if (runId) {
    const run = await (await getRunStore()).getRun(runId);
    workspaceId = run?.workspaceId ?? null;
  }
  const caller = await resolveCallerPlacement(params);
  workspaceId ??= caller?.workspaceId ?? null;
  let inventory: StudioTerminalListing[];
  try {
    inventory = await listStudioTerminals();
  } catch (err) {
    return errorResponse(id, ERR_INTERNAL, err instanceof Error ? err.message : String(err));
  }
  const states = new Map(terminalAgentStateSnapshot().map((entry) => [entry.paneId, entry]));
  const terminalCaller: AgentTerminalCaller | null = runId ? null : await resolveAgentCaller(params);
  const panes = inventory
    .filter((entry) => !workspaceId || entry.workspaceId === workspaceId)
    .map((entry) => {
      const agent = states.get(entry.paneId);
      return {
        paneId: entry.paneId,
        tabId: entry.tabId,
        ...tabLinks(entry),
        ...(workspaceId ? {} : { workspaceId: entry.workspaceId }),
        ...(entry.title ? { title: entry.title } : {}),
        ...(entry.group ? { group: entry.group } : {}),
        ...(entry.cwd ? { cwd: entry.cwd } : {}),
        agent: agent?.runtime ?? (entry.profile && entry.profile !== "shell" ? entry.profile : null),
        ...(agent ? { agentState: agent.state } : {}),
        shell: shellActivity(pty.readTail(entry.paneId, TERMINAL_SHELL_STATE_BYTES)),
        ...(caller?.paneId === entry.paneId ? { isCaller: true } : {}),
        ...(agentTerminals.isActiveOwnedBy(entry.paneId, runId, terminalCaller) ? { writable: true } : {}),
      };
    });
  // Terminals this agent opened in other workspaces, so it can keep steering
  // them without knowing where they went.
  const listed = new Set(panes.map((pane) => pane.paneId));
  const elsewhere = terminalCaller ? agentTerminals.listOpenedBy(terminalCaller) : [];
  for (const owned of elsewhere) {
    if (listed.has(owned.paneId)) continue;
    const entry = inventory.find((item) => item.paneId === owned.paneId);
    if (!entry) continue;
    const agent = states.get(entry.paneId);
    panes.push({
      paneId: entry.paneId,
      tabId: entry.tabId,
      ...tabLinks(entry),
      workspaceId: entry.workspaceId,
      ...(entry.title ? { title: entry.title } : {}),
      ...(entry.group ? { group: entry.group } : {}),
      ...(entry.cwd ? { cwd: entry.cwd } : {}),
      agent: agent?.runtime ?? (entry.profile && entry.profile !== "shell" ? entry.profile : null),
      ...(agent ? { agentState: agent.state } : {}),
      shell: shellActivity(pty.readTail(entry.paneId, TERMINAL_SHELL_STATE_BYTES)),
      writable: true,
    });
  }
  return successResponse(id, { workspaceId, panes, ...await inboxHint(terminalCaller?.paneId) });
}

const AGENT_NOTIFY_MIN_INTERVAL_MS = 5_000;
const AGENT_NOTIFY_MAX_CHARS = 300;
const agentNotifyLastAt = new Map<string, number>();
const AGENT_NOTIFY_LABELS: Record<string, string> = {
  claude: "Claude Code",
  codex: "Codex",
  grok: "Grok",
  pi: "Pi",
  omp: "Oh My Pi",
};

// An agent's own "I finished" or "I need you". It shares the pane's sourceKey
// with the terminal notifier, so the notify policy treats this and the
// notifier's turn-end guess as one alert instead of two.
async function handleAgentNotify(
  params: Record<string, unknown>,
  id: JsonRpcId,
): Promise<JsonRpcResponse> {
  const kind = params.kind;
  if (kind !== "done" && kind !== "needs_input") {
    return errorResponse(id, ERR_INVALID_PARAMS, "kind must be done or needs_input");
  }
  const message = (stringParam(params, "message") ?? "").slice(0, AGENT_NOTIFY_MAX_CHARS);
  const placement = await resolveCallerPlacement(params);
  // The managed MCP entry also loads in agents started outside Codara. Their
  // notification has nowhere to go, which is an answer, not a failure.
  if (!placement) {
    return successResponse(id, {
      published: false,
      reason: "not_in_codara_terminal",
      note: "codara_notify_user only reaches the user from an agent running in a Codara terminal pane.",
    });
  }
  if (terminalAgentTurnsSignaled(placement.paneId)) {
    return successResponse(id, {
      published: false,
      reason: "announced_by_codara",
      note: "Codara already announces this agent's turn ends and prompts from the agent's own signals; no call is needed.",
    });
  }
  const rateKey = `${placement.paneId}:${kind}`;
  const now = Date.now();
  const last = agentNotifyLastAt.get(rateKey);
  if (last !== undefined && now - last < AGENT_NOTIFY_MIN_INTERVAL_MS) {
    return successResponse(id, { published: false, reason: "rate_limited" });
  }
  if (agentNotifyLastAt.size > 256) agentNotifyLastAt.clear();
  agentNotifyLastAt.set(rateKey, now);
  const runtime = terminalAgentStateSnapshot().find((entry) => entry.paneId === placement.paneId)?.runtime;
  const label = (runtime && AGENT_NOTIFY_LABELS[runtime]) || "Agent";
  const done = kind === "done";
  publish({
    kind: done ? "terminal.agent.done" : "terminal.agent.needs-input",
    sourceKey: paneSourceKey(placement.paneId),
    tone: done ? "success" : "warning",
    title: done ? `${label} finished` : `${label} needs you`,
    body:
      message ||
      (done ? "Finished. Click to jump to the terminal." : "Waiting for your input. Click to jump to the terminal."),
    soundKind: done ? "done" : "needs-you",
    target: {
      type: "terminal",
      workspaceId: placement.workspaceId,
      tabId: placement.tabId,
      paneId: placement.paneId,
    },
  });
  return successResponse(id, { published: true });
}

// An agent in Chat runs in its pane without a terminal (chat-engine/studio-panes.ts).
function paneRuns(paneId: string): boolean {
  return pty.hasSession(paneId) || chatInPane(paneId) !== null;
}

function paneOfProcesses(chain: readonly number[]): string | null {
  return agentPaneOfProcesses(chain, pty.sessionForProcessChain);
}

// The pane the calling agent runs in: its new terminal opens beside it, and
// what it opened from there is its own (caller-pane.ts). The MCP server sends
// the pane id when the CLI passed its environment through and always its own
// pid; with a pid, only the pane the pid runs in counts.
const callerPanes = new CallerPaneResolver({
  hasSession: paneRuns,
  // A reused listing can predate a freshly started MCP server; read a new one
  // before giving up.
  processChain: async (pid) => {
    for (const maxAgeMs of [CALLER_PROCESS_LIST_MAX_AGE_MS, 0]) {
      const listed = await listProcessesWithCommands(maxAgeMs).catch(() => null);
      const chain = listed ? processChainIn(listed, pid) : null;
      if (!listed || !chain) continue;
      const startedAt = new Map(listed.map((entry) => [entry.pid, entry.startedAt]));
      return chain.map((entry) => ({ pid: entry, startedMs: processStartMs(startedAt.get(entry) ?? "") }));
    }
    return null;
  },
  sessionForProcessChain: paneOfProcesses,
  owner: (paneId) => chatInPane(paneId)?.id ?? null,
  canListProcesses: () => process.platform !== "win32",
});

function resolveCallerPaneId(params: Record<string, unknown>): Promise<string | null> {
  return callerPanes.resolve(params);
}

// Where the caller's processes are right now, from its MCP server up to its
// pane's shell: a pane's recorded folder is only where its shell started.
// Null when they cannot be read.
async function callerProcessCwds(params: Record<string, unknown>, requireComplete = false): Promise<string[] | null> {
  const callerPid = params.callerPid;
  if (typeof callerPid !== "number" || !Number.isSafeInteger(callerPid)) return null;
  const cachedChain = requireComplete ? null : await processChain(callerPid, CALLER_PROCESS_LIST_MAX_AGE_MS).catch(() => null);
  const chain = cachedChain ??
    (await processChain(callerPid).catch(() => null));
  if (!chain) return null;
  const pids = callerProcessesToInspect(chain, {
    isPaneShell: (pid) => paneOfProcesses([pid]) !== null,
    appPid: process.pid,
  });
  if (requireComplete && !paneOfProcesses(pids)) return null;
  const cwds = await processCwds(pids).catch(() => null);
  if (requireComplete && pids.some((pid) => !cwds?.get(pid))) return null;
  return cwds ? [...cwds.values()] : null;
}

// Create a new terminal tab on the user's behalf. Tab/pane state is owned by
// the renderer, so we round-trip through the terminal-bridge; the renderer
// mints an agent-tinted, UNFOCUSED tab and returns the tabId + paneId (the PTY
// session id the agent then drives via terminal.write / terminal.read).
// What the layout saves about the agent opening a terminal, so the same run,
// or the same agent CLI session after a resume, still owns it once Codara
// restarts (shared/agent-terminal-owner.ts). An agent whose session Codara
// has not captured gets no record and keeps the in-memory ownership only.
function openingAgentOwner(
  run: RunState | null,
  targetWorkspaceId: string | null,
  callerPane: StudioTerminalListing | undefined,
  sessionId: string | null,
  service: boolean,
): TerminalAgentOwner | null {
  const retention = service ? { retention: "service" as const } : {};
  if (run) {
    const workspaceId = run.workspaceId ?? targetWorkspaceId;
    return workspaceId ? { workspaceId, runId: run.id, ...retention } : null;
  }
  return callerPane && sessionId ? { workspaceId: callerPane.workspaceId, sessionId, ...retention } : null;
}

// After a relaunch the ownership ledger is empty while the layout brought
// back the agent terminals with their owner record. When the run or agent
// session that opened one asks about it, admit it again so a resumed agent
// keeps writing to and closing its own tabs. A pane this process already
// registered, or closed, is never re-adopted.
async function adoptRestoredAgentTerminal(paneId: string, params: Record<string, unknown>): Promise<void> {
  if (agentTerminals.knows(paneId)) return;
  const listing = await listStudioTerminals().catch(() => []);
  const entry = listing.find((item) => item.paneId === paneId);
  if (!entry?.agentOwner) return;
  const runId = stringParam(params, "runId");
  const agentCaller = runId ? null : await resolveAgentCaller(params);
  const caller = agentCaller?.paneId ? listing.find((item) => item.paneId === agentCaller.paneId) : undefined;
  const registration = restoredAgentTerminal(entry, {
    runId,
    paneId: agentCaller?.paneId ?? null,
    sessionId: agentCaller?.sessionId ?? null,
    process: agentCaller?.process ?? null,
    workspaceId: caller?.workspaceId ?? null,
  });
  if (!registration || agentTerminals.knows(paneId)) return;
  if (!registerAgentTerminal(registration)) return;
  const offExit = pty.onExit(paneId, () => {
    offExit();
    agentTerminals.markExited(registration);
  });
  if (!pty.exists(paneId)) {
    offExit();
    agentTerminals.markExited(registration);
  }
}

// What terminal.create's worktree option made, for handleTerminalCreate to
// take back when the terminal then fails.
interface TerminalWorktreeMade {
  caller: WorktreeCaller | null;
  worktree: Record<string, unknown> | null;
}

// What authorizeWorkspaceTarget found: the workspace a call names and, when
// it is not the caller's own, who asked (the user allowed it).
interface CrossWorkspaceTarget {
  target: Workspace;
  folder?: string;
  cross: { callerId: string; callerName: string; target: { id: string; name: string } } | null;
}

/**
 * The workspace a terminal.create or worktree.create call names in
 * `workspace`, and the user's consent when it is not the caller's own. A
 * run speaks for its own workspace and an interactive agent for the
 * workspace of the pane it runs in; neither comes from tool JSON. `precheck`
 * refuses before the user is asked (a cwd outside the target).
 */
/**
 * What the user is asked about when an agent works in another workspace: its
 * folder, the repository a worktree of it belongs to, and where the folder
 * really is. Approval is for that, not for an id whose folder may move while
 * the card waits.
 */
async function workspaceIdentity(workspace: Workspace): Promise<string> {
  const canonical = async (path: string | undefined): Promise<string | null> => {
    if (!path) return null;
    if (workspace.remote || isRemotePath(path)) return path;
    return fsp.realpath(path).catch(() => path);
  };
  const repoCwd = workspace.copyBranch?.repoCwd;
  return JSON.stringify([
    workspace.cwd,
    await canonical(workspace.cwd),
    repoCwd ?? null,
    await canonical(repoCwd),
    workspace.remote ?? null,
  ]);
}

async function authorizeWorkspaceTarget(input: {
  params: Record<string, unknown>;
  id: JsonRpcId;
  authKind: AgentSocketAuth["kind"];
  res: ServerResponse;
  requested: string;
  run: RunState | null;
  callerPaneId: string | null;
  action: CrossWorkspaceAction;
  precheck?: (target: Workspace) => Promise<string | null>;
  // The caller's deadline, for looking up its pane's workspace.
  within?: CreateDeadline;
}): Promise<({ ok: true } & CrossWorkspaceTarget) | { ok: false; response: JsonRpcResponse }> {
  const { id, run, callerPaneId, res } = input;
  const fail = (code: number, message: string) => ({ ok: false as const, response: errorResponse(id, code, message) });
  let state: AppState;
  try {
    state = await loadState();
  } catch (error) {
    return fail(ERR_INTERNAL, error instanceof Error ? error.message : String(error));
  }
  const resolved = await resolveTargetWorkspace(state.workspaces, input.requested);
  if (!resolved.ok) return fail(ERR_INVALID_PARAMS, resolved.message);
  const target = resolved.workspace;
  const callerWorkspaceId = run
    ? (run.workspaceId ?? null)
    : callerPaneId
      ? await paneWorkspaceId(callerPaneId, input.within)
      : null;
  const caller = state.workspaces.find((workspace) => workspace.id === callerWorkspaceId) ?? null;
  if (caller?.id === target.id || userSessionStarts.has(input.params)) {
    return { ok: true, target, ...(resolved.folder ? { folder: resolved.folder } : {}), cross: null };
  }
  const refusal = crossWorkspaceRefusal({
    authKind: input.authKind,
    untrustedRun: run !== null && runProjectPolicyMode(run) === "untrusted-pull-request",
    callerTrust: caller
      ? await callerPullRequestTrust({
          caller,
          processCwds: await callerProcessCwds(input.params),
          workspaces: state.workspaces,
        })
      : undefined,
    caller,
    target,
  });
  if (refusal || !caller) return fail(ERR_FORBIDDEN, refusal ?? "caller workspace unknown");
  const runtime = callerPaneId
    ? terminalAgentStateSnapshot().find((entry) => entry.paneId === callerPaneId)?.runtime
    : undefined;
  const early = input.precheck ? await input.precheck(target) : null;
  if (early) return fail(ERR_INVALID_PARAMS, early);
  const identity = await workspaceIdentity(target);
  let callerGone = false;
  const onCallerGone = () => {
    callerGone = true;
  };
  res.once("close", onCallerGone);
  let decision: CrossWorkspaceDecision;
  try {
    decision = await crossWorkspaceApprover().authorize({
      caller,
      target,
      agent: run ? "Manager" : (runtime && AGENT_NOTIFY_LABELS[runtime]) || null,
      requester: run ? `run:${run.id}` : `pane:${callerPaneId}`,
      ...(input.action !== "terminal" ? { action: input.action } : {}),
    });
  } finally {
    res.off("close", onCallerGone);
  }
  if (!decision.ok) return fail(ERR_FORBIDDEN, decision.message);
  // The user may answer after the agent stopped waiting (interrupted, or
  // its call timed out): nobody would drive what opened now.
  if (callerGone || res.destroyed || res.socket?.destroyed) {
    return fail(
      ERR_INTERNAL,
      `the caller disconnected before the ${
        input.action === "worktree"
          ? "worktree was made"
          : input.action === "worktree-remove"
            ? "worktree was removed"
            : "terminal opened"
      }`,
    );
  }
  // The user allowed this folder: if the workspace moved while the card
  // waited, what would open now is not what they allowed.
  let fresh: Workspace | undefined;
  try {
    fresh = (await loadState()).workspaces.find((workspace) => workspace.id === target.id);
  } catch {
    fresh = undefined;
  }
  if (!fresh || (await workspaceIdentity(fresh)) !== identity) {
    return fail(ERR_FORBIDDEN, `${target.name} changed folder while you were waiting for the user; ask again`);
  }
  return {
    ok: true,
    target,
    ...(resolved.folder ? { folder: resolved.folder } : {}),
    cross: { callerId: caller.id, callerName: caller.name, target: { id: target.id, name: target.name } },
  };
}

async function handleTerminalCreate(
  params: Record<string, unknown>,
  id: JsonRpcId,
  authKind: AgentSocketAuth["kind"],
  res: ServerResponse,
  launch?: TerminalLaunch,
): Promise<JsonRpcResponse> {
  const made: TerminalWorktreeMade = { caller: null, worktree: null };
  const response = await createTerminal(params, id, authKind, res, made, launch);
  if (!response.error || !made.caller || !made.worktree) return response;
  // A worktree with no terminal would be an orphan that still counts toward
  // the repository's limit: remove it, or say where it stays.
  const rollback = await rollBackTerminalWorktree(made.caller, made.worktree, worktreeDeps()).catch((err: unknown) => ({
    removed: false,
    reason: err instanceof Error ? err.message : String(err),
  }));
  const message = `${response.error.message}; ${terminalRollbackMessage(made.worktree, rollback)}`;
  if (rollback.removed) return errorResponse(id, response.error.code, message);
  const kept = { workspaceId: made.worktree.workspaceId, path: made.worktree.path, branch: made.worktree.branch };
  return errorResponse(id, response.error.code, message, { worktree: kept });
}

// What runs in a terminal when the command depends on its folder, which a new
// worktree only settles inside createTerminal. Returns the command and what
// the pane must keep of the caller's limit, or throws to refuse: the failed
// call then takes the worktree back like any other. A session that started as a
// chat needs no terminal: `chat` is its id.
type TerminalLaunch = (cwd: string, workspaceId: string | null) => Promise<{ command: string; permission?: AgentPermission } | { chat: string }>;

async function createTerminal(
  params: Record<string, unknown>,
  id: JsonRpcId,
  authKind: AgentSocketAuth["kind"],
  res: ServerResponse,
  made: TerminalWorktreeMade,
  launch?: TerminalLaunch,
): Promise<JsonRpcResponse> {
  // One deadline for the whole call (terminal-create-deadline.ts).
  const deadline = createDeadline(TERMINAL_SPAWN_WAIT_MS + TERMINAL_SPAWN_SETTLE_MS);
  let cwd = stringParam(params, "cwd");
  if (params.workspace !== undefined && params.workspace !== null && typeof params.workspace !== "string") {
    return errorResponse(id, ERR_INVALID_PARAMS, "workspace must be a workspace id or an absolute folder path");
  }
  const requestedWorkspace = stringParam(params, "workspace");
  const worktreeRequest = terminalWorktreeParam(params.worktree);
  if (typeof worktreeRequest === "string") return errorResponse(id, ERR_INVALID_PARAMS, worktreeRequest);
  if (worktreeRequest && cwd) return errorResponse(id, ERR_INVALID_PARAMS, "pass cwd or worktree, not both");
  let command = stringParam(params, "command");
  const title = stringParam(params, "title");
  const group = tabGroupParam(params);
  if (group === undefined) return errorResponse(id, ERR_INVALID_PARAMS, TAB_GROUP_PARAM_ERROR);
  const rawRetention = params.retention;
  if (
    rawRetention !== undefined &&
    rawRetention !== "temporary" &&
    rawRetention !== "service"
  ) {
    return errorResponse(
      id,
      ERR_INVALID_PARAMS,
      "retention must be temporary or service",
    );
  }
  // The MCP server stamps SPARK_RUN_ID onto terminal.create so a background
  // run's terminal lands in - and defaults its cwd to - the RUN's workspace,
  // not whichever workspace the user happens to be viewing. A run-owned pane
  // must have a live owner: accepting a stale/missing/settled run here would
  // create it after that run's one-shot cleanup snapshot and leak it forever.
  // Null ownership remains the user-facing/manual-agent path.
  const runId = stringParam(params, "runId");
  let workspaceId: string | null = null;
  let workspaceCwd: string | null = null;
  let run: RunState | null = null;
  if (runId) {
    try {
      run = await (await getRunStore()).getRun(runId);
    } catch (error) {
      return errorResponse(
        id,
        ERR_INTERNAL,
        error instanceof Error ? error.message : String(error),
      );
    }
    if (!run) {
      return errorResponse(id, ERR_INVALID_PARAMS, "terminal owner run was not found");
    }
    if (
      run.status === "complete" ||
      run.status === "failed" ||
      run.status === "cancelled" ||
      !canRegisterAgentTerminal(runId)
    ) {
      return errorResponse(
        id,
        ERR_INVALID_PARAMS,
        "terminal owner run is no longer accepting new auxiliary terminals",
      );
    }
    workspaceId = run.workspaceId ?? null;
    workspaceCwd =
      typeof run.settingsSnapshot?.workspaceCwd === "string"
        ? run.settingsSnapshot.workspaceCwd
        : null;
    if (workspaceId && !workspaceCwd) {
      try {
        const state = await loadState();
        workspaceCwd = state.workspaces.find((w) => w.id === workspaceId)?.cwd ?? null;
      } catch {
        /* the run's snapshotted cwd remains the preferred source */
      }
    }
  }
  const agentCaller = await resolveAgentCaller(params);
  const callerPaneId = agentCaller.paneId;
  let crossWorkspace: CrossWorkspaceTarget["cross"] = null;
  if (requestedWorkspace) {
    const placed = await authorizeWorkspaceTarget({
      params,
      id,
      authKind,
      res,
      requested: requestedWorkspace,
      run,
      callerPaneId,
      action: "terminal",
      precheck: cwd ? (target) => crossWorkspaceCwdRefusal(cwd!, target) : undefined,
      within: deadline,
    });
    if (!placed.ok) return placed.response;
    const target = placed.target;
    crossWorkspace = placed.cross;
    if (crossWorkspace || !workspaceId) {
      workspaceId = target.id;
      workspaceCwd = target.cwd;
    }
    if (!cwd && placed.folder) cwd = placed.folder;
  }
  // The worktree is made in the target workspace's repository, under the
  // same approval as the terminal, and the terminal opens in it.
  let worktree: Record<string, unknown> | null = null;
  if (worktreeRequest) {
    const worktreeStartedAt = Date.now();
    try {
      const caller = {
        ...(await worktreeCaller(params, "create")),
        ...(userSessionStarts.has(params) && workspaceId ? { workspaceId } : {}),
        ...(crossWorkspace
          ? {
              workspaceId: crossWorkspace.target.id,
              origin: { workspaceId: crossWorkspace.callerId, workspaceName: crossWorkspace.callerName },
            }
          : {}),
      };
      const created = await createTerminalWorktree(caller, worktreeRequest, worktreeDeps());
      if (created.ok !== true) {
        const refusal = created as WorktreeRefusal;
        return errorResponse(id, ERR_INVALID_PARAMS, `${refusal.code}: ${refusal.error}${refusal.hint ? ` ${refusal.hint}` : ""}`);
      }
      made.caller = caller;
      made.worktree = created;
      if (typeof created.workspaceId !== "string" || typeof created.path !== "string") {
        return errorResponse(id, ERR_INTERNAL, "the worktree was made without a workspace");
      }
      worktree = created;
      deadline.exclude(Date.now() - worktreeStartedAt);
      workspaceId = created.workspaceId;
      workspaceCwd = created.path;
      cwd = created.path;
    } catch (error) {
      return errorResponse(id, ERR_INTERNAL, error instanceof Error ? error.message : String(error));
    }
    // Nobody would drive a terminal opened after the caller gave up.
    if (res.destroyed || res.socket?.destroyed) {
      return errorResponse(id, ERR_INTERNAL, "the caller disconnected before the terminal opened");
    }
  }
  let agentPermission: AgentPermission | undefined;
  try {
    if (launch) {
      const launched = await launch(cwd ?? workspaceCwd ?? "", workspaceId);
      if ("chat" in launched) {
        return successResponse(id, {
          tabId: "", paneId: launched.chat, cwd: cwd ?? workspaceCwd ?? "",
          ...(workspaceId ? { workspaceId } : {}), ...(crossWorkspace ? { workspace: crossWorkspace.target.name } : {}),
          ...(worktree ? { worktree } : {}),
        });
      }
      ({ command, permission: agentPermission } = launched);
    } else if (!run) {
      const limit = await paneLimit(callerPaneId, deadline);
      // An agent that later runs in this terminal is under the same limit. In
      // a plain shell nobody knows which one it will be.
      if (limit) agentPermission = permissionUnder(limit, startupRuntime(command) ?? "claude");
    }
  } catch (error) {
    return errorResponse(id, ERR_FORBIDDEN, error instanceof Error ? error.message : String(error));
  }
  // Before a pane exists: the launch's own refusal would only reach the pane.
  const updating = toolUpdating(command);
  if (updating) return errorResponse(id, ERR_TERMINAL_SPAWN, updating);
  const terminals = !run && callerPaneId ? await listStudioTerminals(deadline).catch(() => []) : [];
  const callerPane = terminals.find((entry) => entry.paneId === callerPaneId);
  // Only a session (it has a launch), and only when no group was passed: a
  // blank one asks for a loose tab.
  const tabGroup =
    launch && (params.group === undefined || params.group === null)
      ? inheritedTabGroup({ caller: callerPane, callerSessionId: agentCaller.sessionId ?? null, workspaceId, terminals })
      : group;
  const agentOwner = openingAgentOwner(run, workspaceId, callerPane, agentCaller.sessionId ?? null, rawRetention === "service");
  // A create held while the window starts is dropped when its caller goes
  // away, so it cannot leave a tab nobody drives.
  const callerGone = new AbortController();
  const onCallerGone = (): void => {
    if (!res.writableFinished) callerGone.abort();
  };
  res.once("close", onCallerGone);
  try {
    const result = await requestTerminalOp<{ tabId: string; paneId: string; cwd: string; group?: string }>(
      "create",
      {
        ...(cwd ? { cwd } : {}),
        ...(command ? { command } : {}),
        ...(title ? { title } : {}),
        ...(workspaceId ? { workspaceId } : {}),
        ...(workspaceCwd ? { workspaceCwd } : {}),
        ...(callerPaneId ? { callerPaneId } : {}),
        ...(tabGroup ? { group: tabGroup } : {}),
        ...(crossWorkspace ? { openedBy: crossWorkspace.callerName } : {}),
        ...(launch ? { delegated: true } : {}),
        ...(agentOwner ? { agentOwner } : {}),
        ...(agentPermission ? { agentPermission } : {}),
      },
      {
        signal: callerGone.signal,
        // One deadline for the call (terminal-create-deadline.ts).
        ...createOpOptions(deadline, Boolean(crossWorkspace)),
        // A tab added after this call gave up sits in a worktree that the
        // failed call rolls back: nobody would drive it, so close it.
        ...(worktree?.created
          ? {
              onLate: (late: { tabId?: string }) => {
                if (late?.tabId) void requestTerminalOp("destroy", { tabId: late.tabId }).catch(() => undefined);
              },
            }
          : {}),
      },
    ).finally(() => res.off("close", onCallerGone));
    // The renderer resolves as soon as the tab is added to state, but the PTY
    // spawns a beat later when TerminalPane mounts and calls pty:spawn. Wait for
    // the session to come online so the returned paneId is immediately usable by
    // terminal.write / terminal.read (otherwise a create→write burst races the
    // spawn and fails with "unknown pane").
    let alive = result?.paneId
      ? await pty.waitForSpawn(result.paneId, TERMINAL_SPAWN_WAIT_MS)
      : false;
    // A bad cwd (or unusable shell) doesn't always fail the spawn outright: the
    // session can register and then the shell exits within a few ms when it
    // can't chdir, so waitForSpawn returns true for a pane that's already dead.
    // Re-check after a short settle so "started then immediately died" is caught
    // too. A healthy shell stays alive well past this window even when a startup
    // `command` runs (the command executes IN the shell; the shell persists).
    if (alive && result?.paneId) {
      await new Promise((resolve) => setTimeout(resolve, TERMINAL_SPAWN_SETTLE_MS));
      alive = pty.exists(result.paneId);
    }
    if (!alive) {
      // The PTY never came online, or came online and immediately exited -
      // almost always a nonexistent/permission-denied cwd. Don't report success
      // with a dead paneId, and don't leave the orphan amber tab behind: ask the
      // renderer to close the tab we just created, then surface a clear error.
      if (result?.tabId) {
        try {
          await requestTerminalOp("destroy", { tabId: result.tabId });
        } catch {
          /* best-effort cleanup; still return the error below */
        }
      }
      return errorResponse(
        id,
        ERR_TERMINAL_SPAWN,
        "terminal failed to start (check that cwd exists and is accessible)",
      );
    }
    // Record both process-level agent ownership (terminal.write) and run
    // ownership (terminal.close). The MCP server injects runId from the
    // caller's SPARK_RUN_ID; a user-facing studio agent has no run and owns a
    // null-scoped terminal through its pane and session, so another agent of
    // the user cannot steer or close it.
    const registration: AgentTerminalRegistration = {
      paneId: result.paneId,
      tabId: result.tabId,
      runId,
      retention: rawRetention === "service" ? "service" : "temporary",
      ...(!runId && callerPaneId ? { ownerPaneId: callerPaneId } : {}),
      ...(!runId && agentCaller.sessionId ? { ownerSessionId: agentCaller.sessionId } : {}),
      ...(!runId && agentCaller.process ? { ownerProcess: agentCaller.process } : {}),
    };
    if (!registerAgentTerminal(registration)) {
      // The run settled/deleted while its renderer tab was spawning. The
      // synchronous lifecycle fence closes this check/register race. Adopt the
      // pane into a forced-fresh cleanup pass so a renderer timeout remains
      // retryable instead of orphaning an untracked visual tab.
      if (runId) {
        quarantineLateAgentTerminal({
          ...registration,
          runId,
        });
      }
      return errorResponse(
        id,
        ERR_INVALID_PARAMS,
        "terminal owner run settled while the terminal was starting",
      );
    }
    const offExit = pty.onExit(result.paneId, () => {
      offExit();
      // A naturally completed one-shot command should no longer count as a
      // writable/live agent terminal. Retain only bounded ownership metadata
      // so terminal.close can still remove its dead renderer tab later.
      agentTerminals.markExited(registration);
    });
    // onExit only observes future exits. Cover the narrow gap between the
    // alive settle check above and listener registration without closing the
    // renderer tab or otherwise changing the existing dead-pane UI.
    if (!pty.exists(result.paneId)) {
      offExit();
      agentTerminals.markExited(registration);
    }
    return successResponse(id, {
      ...result,
      ...(crossWorkspace ? { workspaceId: crossWorkspace.target.id, workspace: crossWorkspace.target.name } : {}),
      // The terminal sits in the worktree's own workspace, not its project's.
      ...(worktree
        ? {
            workspaceId: worktree.workspaceId,
            workspace: worktree.name,
            worktree: {
              workspaceId: worktree.workspaceId,
              path: worktree.path,
              branch: worktree.branch,
              created: worktree.created,
              ...(worktree.setup ? { setup: worktree.setup } : {}),
            },
          }
        : {}),
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return errorResponse(id, ERR_INTERNAL, message);
  }
}

// ── Sessions one agent starts for another ───────────────────────────────────
// codara_session_*: see agent-sessions.ts. A start is terminal.create with a
// launch, so the approval card, the worktree and its rollback, the tab and the
// ownership ledger are terminal.create's own.

// Who is asking: the workspace comes from its run or the pane it runs in,
// never from tool JSON, and decides which sessions it can see.
async function agentSessionCaller(
  params: Record<string, unknown>,
): Promise<AgentSessionCaller & { paneId: string | null; run: RunState | null; parent?: AgentSessionRecord["parent"] }> {
  const runId = stringParam(params, "runId");
  if (runId) {
    const run = await (await getRunStore()).getRun(runId);
    return { workspaceId: run?.workspaceId ?? null, process: null, paneId: null, run: run ?? null };
  }
  const agent = await resolveAgentCaller(params);
  const chat = agent.paneId ? chatInPane(agent.paneId) : null;
  const start = agent.paneId && agent.sessionId ? (chat ? chatSession(chat) : latestSessionStart(agent.paneId)) : null;
  return {
    workspaceId: agent.paneId ? await paneWorkspaceId(agent.paneId) : null,
    process: agent.process ?? null,
    paneId: agent.paneId,
    parent: agent.paneId && start && !("restoreOnBoot" in start && start.restoreOnBoot) && start.active !== false && start.sessionId === agent.sessionId
      ? { paneId: agent.paneId, runtime: start.runtime, sessionId: start.sessionId } : undefined,
    run: null,
  };
}

async function trustedLocalPane(params: Record<string, unknown>, res: ServerResponse, workspaceAction = false) {
  // A root socket credential alone cannot vouch for a supplied run id.
  if (params.runId) return null;
  let paneId: string | null;
  let verifiedProcesses;
  if (workspaceAction && process.platform === "win32") {
    const { windowsWorkspaceCaller } = await import("./windows-workspace-caller");
    const socket = res.socket;
    if (!socket) return null;
    const caller = await windowsWorkspaceCaller(params.callerPid, socket.remotePort, socket.localPort, acceptedAt.get(socket),
      (pid) => paneOfProcesses([pid]));
    if (!caller) return null;
    paneId = caller.paneId;
    verifiedProcesses = caller.processes;
  } else {
    if (!await verifiedToolProcess(params, res)) return null;
    const caller = await resolveAgentCaller(params);
    if (!caller.process || caller.process === ROOT_CALLER_PROCESS) return null;
    paneId = caller.paneId;
  }
  if (!paneId) return null;
  const workspaceId = await paneWorkspaceId(paneId);
  const state = await loadState();
  const workspace = state.workspaces.find((entry) => entry.id === workspaceId);
  if (!workspace || workspace.remote || isRemotePath(workspace.cwd) || workspace.copyBranch?.pullRequestCode ||
      await agentSessionCallerRefusal(params, workspaceId, null, state, workspaceAction)) return null;
  const [pane] = await inboxPanes([paneId], { paneId, pid: params.callerPid }, verifiedProcesses);
  return pane?.workspaceId === workspace.id ? { pane, workspace } : null;
}

async function handleWorkspaceAction(params: Record<string, unknown>, id: JsonRpcId, res: ServerResponse): Promise<JsonRpcResponse> {
  const source = await trustedLocalPane(params, res, true);
  if (!source || res.destroyed) return errorResponse(id, ERR_FORBIDDEN, "Use a trusted local Studio agent pane.");
  const controller = new AbortController();
  const cancel = () => controller.abort();
  res.once("close", cancel);
  try {
    const { runWorkspaceAction } = await import("./workspace-action");
    const result = await runWorkspaceAction(params, source.workspace.name, controller.signal, async () => {
      const current = await trustedLocalPane(params, res, true);
      return current?.pane.paneId === source.pane.paneId && current.pane.process === source.pane.process &&
        current.pane.sessionSince === source.pane.sessionSince && current.pane.conversationId === source.pane.conversationId &&
        current.workspace.id === source.workspace.id;
    });
    return successResponse(id, result);
  } finally {
    res.removeListener("close", cancel);
  }
}

async function handleProjectContext(params: Record<string, unknown>, id: JsonRpcId, res: ServerResponse): Promise<JsonRpcResponse> {
  const source = await trustedLocalPane(params, res);
  if (!source) return successResponse(id, { project: null });
  const { pane, workspace } = source;
  const pid = Number(pane.process.split("@")[0]);
  const agentCwd = (await processCwds([pid]))?.get(pid);
  if (!agentCwd) return successResponse(id, { project: null });
  const { projectContext } = await import("./project-catalog");
  const project = await projectContext(workspace.cwd, agentCwd);
  if (!project) return successResponse(id, { project: null });
  const { name, folder, documents, provider, scope } = project;
  return successResponse(id, { project: { name, folder, documents, provider, scope } });
}

// An agent in an imported pull request may not start agents anywhere: what it
// reads steers it, and a started session keeps running after it. The same
// check as a terminal in another workspace, for the caller's own one too.
async function agentSessionCallerRefusal(
  params: Record<string, unknown>,
  callerWorkspaceId: string | null,
  run: RunState | null,
  state: AppState,
  requireCompleteCwds = false,
): Promise<string | null> {
  if (run) return runProjectPolicyMode(run) === "untrusted-pull-request" ? "an imported pull-request run cannot start sessions" : null;
  const caller = state.workspaces.find((workspace) => workspace.id === callerWorkspaceId);
  if (!caller) return null;
  const trust = await callerPullRequestTrust({
    caller,
    processCwds: await callerProcessCwds(params, requireCompleteCwds),
    workspaces: state.workspaces,
  });
  return trust === "trusted" ? null : "an agent in an imported pull request cannot start sessions";
}

// A session the user asked for with a click in Source Control. The click is the
// approval a cross-workspace call would otherwise ask for, so only main can put
// params in here: the socket's params are parsed JSON and never in the set.
const userSessionStarts = new WeakSet<Record<string, unknown>>();

/** session.start for the user's own click: the same path an agent's call takes. */
export async function startAgentSessionForUser(input: {
  brief: string;
  runtime: AgentSessionRuntime;
  model?: string;
  workspace: string;
  title?: string;
  worktree?: { branch?: string; base?: string; purpose?: string };
  group?: string;
}): Promise<AgentSessionView> {
  // Names the worktree's maker, which later says which model family wrote the work.
  const params: Record<string, unknown> = { ...input, callerClient: input.runtime === "claude" ? "claude-code" : input.runtime };
  userSessionStarts.add(params);
  const response = await handleSessionStart(params, 0, "root", new ServerResponse(new IncomingMessage(new Socket())));
  if (response.error) throw new Error(response.error.message);
  return response.result as AgentSessionView;
}

export async function agentSessionViewForUser(sessionId: string): Promise<AgentSessionView | null> {
  const sessions = agentSessions();
  await sessions.load();
  const record = sessions.get(sessionId);
  if (!record) return null;
  await sessions.captureReply(record);
  return sessions.view(record);
}

async function delegationParent(target: PaneAgentTarget) {
  const [pane] = await inboxPanes([target.paneId]);
  if (!pane?.conversationId || pane.runtime !== target.runtime ||
      target.sessionId && !(target.runtime === "antigravity" && target.sessionId === "continue") &&
      target.sessionId !== pane.conversationId) return null;
  const identity = (await getInbox()).key(pane);
  return identity ? { pane, identity } : null;
}

export async function paneDelegateIdentity(target: PaneAgentTarget): Promise<string | null> {
  return (await delegationParent(target))?.identity ?? null;
}

/** A click can only start a child of the same live conversation that
 * opened the form, in its own workspace. No renderer-supplied caller. */
export async function delegateFromPane(input: PaneAgentDelegate): Promise<string | null> {
  const origin = await delegationParent(input.target);
  if (!origin || origin.identity !== input.identity) return "The conversation changed. Reopen Delegate.";
  const { pane } = origin;
  const params = {
    runtime: input.runtime, brief: input.brief, model: input.model, effort: input.effort,
    callerRole: "studio", callerPid: Number(pane.process.split("@")[0]),
  };
  scopedCallers.set(params, { paneId: pane.paneId, sessionId: pane.conversationId, process: null });
  const response = await handleSessionStart(params, 0, "root", new ServerResponse(new IncomingMessage(new Socket())), origin);
  return response.error?.message ?? null;
}

async function sessionTranscript(record: AgentSessionRecord) {
  const { runtime, paneId, nativeSessionId: nativeId } = record;
  if (!nativeId) return [];
  const { paneTranscript } = await import("./pane-transcript-reader");
  const transcript = await paneTranscript(paneId, runtime, nativeId, true);
  return transcript?.complete && ((runtime !== "pi" && runtime !== "omp") || transcript.piFinal) ? transcript.messages : [];
}

async function handleReviewFindings(params: Record<string, unknown>, id: JsonRpcId): Promise<JsonRpcResponse> {
  const reviewId = stringParam(params, "reviewId");
  if (!reviewId) return errorResponse(id, ERR_INVALID_PARAMS, "reviewId is required: the id in your review prompt");
  const { agentReviews } = await import("./review");
  const result = await agentReviews().submit(reviewId, params.findings);
  if (!result.accepted) {
    return errorResponse(id, ERR_INVALID_PARAMS, "no review is waiting for that id; it was answered or stopped");
  }
  return successResponse(id, { accepted: result.count });
}

async function discoverSessionModels(runtime: AgentSessionRuntime): Promise<string[]> {
  if (runtime === "antigravity") return (await (await import("./antigravity-account")).antigravityModels()).map(row => row.id);
  if (runtime === "pi" || runtime === "omp") {
    const models = runtime === "pi"
      ? await (await import("./orchestration/pi-automation")).listPiAutomationModels()
      : await (await import("./orchestration/omp-models")).listOmpModels();
    return models.map(row => row.id);
  }
  const { inspectWorkerModelCatalog } = await import("./orchestration/worker-model-catalog");
  const catalog = await inspectWorkerModelCatalog();
  return catalog.models.filter(row => row.provider === subscriptionForRuntime(runtime) && row.sources.length > 0)
    .map(row => row.id);
}

async function handleSessionStart(
  params: Record<string, unknown>,
  id: JsonRpcId,
  authKind: AgentSocketAuth["kind"],
  res: ServerResponse,
  click?: { pane: InboxPane; identity: string },
): Promise<JsonRpcResponse> {
  const { agentSessionCommand, agentSessionShellRefusal, parseAgentSessionStart, sessionModelRefusal } = await import("./agent-session-launch");
  const fromUser = !!click || userSessionStarts.has(params);
  const request = parseAgentSessionStart(params, fromUser);
  if (typeof request === "string") return errorResponse(id, ERR_INVALID_PARAMS, request);
  const role = stringParam(params, "callerRole");
  if (role && role !== "studio" && role !== "manager") {
    return errorResponse(id, ERR_FORBIDDEN, "Only the lead agent can start sessions.");
  }
  const sessions = agentSessions();
  await sessions.load();
  const caller = await agentSessionCaller(params);
  const state = await loadState();
  const refusal = await agentSessionCallerRefusal(params, caller.workspaceId, caller.run, state);
  if (refusal) return errorResponse(id, ERR_FORBIDDEN, refusal);
  const pane = click?.pane ?? (caller.paneId && caller.workspaceId && await verifiedToolProcess(params, res)
    ? (await inboxPanes([caller.paneId], { paneId: caller.paneId, pid: params.callerPid }))[0] : undefined);
  const address = pane && pane.workspaceId === caller.workspaceId ? (await getInbox()).key(pane, "create") : undefined;
  if (click && address !== click.identity) return errorResponse(id, ERR_FORBIDDEN, "Reopen Delegate in the current conversation.");
  // Prefer the foreground session. A client name is only a fallback for
  // sessions without a native id. The flag is the agent's declaration of intent.
  const source = pane?.runtime ?? caller.parent?.runtime ?? stringParam(params, "callerClient")?.toLowerCase().split(/[-_ ]/)[0];
  const crossHarness = !fromUser && source !== request.runtime;
  if (crossHarness && params.userRequestedHarness !== true) {
    return errorResponse(id, ERR_INVALID_PARAMS,
      `Switching from ${source || "an unknown runtime"} to ${request.runtime} requires userRequestedHarness=true. ` +
      "Set it only if the user explicitly requested that runtime. Otherwise use a native subagent.");
  }
  if (pane && address) {
    const sessionId = pane.conversationId ?? (caller.parent?.runtime === pane.runtime ? caller.parent.sessionId : "");
    caller.parent = { paneId: pane.paneId, runtime: pane.runtime, sessionId };
  }
  if (role === "manager" && caller.run) {
    const modelRefusal = managerSessionModelRefusal(request.model, {
      messages: caller.run.humanMessages,
      chatModel: caller.run.chatModel,
      disabled: disabledWorkerModels((await loadSettings().catch(() => null)) ?? {}),
    });
    if (modelRefusal) return errorResponse(id, ERR_INVALID_PARAMS, modelRefusal);
  }
  const requested = stringParam(params, "workspace");
  const workspace = requested ?? caller.workspaceId;
  if (!workspace) {
    return errorResponse(id, ERR_INVALID_PARAMS, "workspace is required");
  }
  // A shell may have changed directory before starting the parent. Inherit
  // only the foreground agent's verified directory, never MCP-supplied cwd.
  let inherited: { cwd: string; pid: number } | undefined;
  if (!requested && !params.worktree && caller.workspaceId && pane && address && !caller.run) {
    const pid = Number(pane.process.split("@")[0]);
    const cwd = (await processCwds([pid]).catch(() => null))?.get(pid);
    if (cwd && isAbsolute(cwd)) {
      const current = await resolveTargetWorkspace(state.workspaces, cwd);
      if (current.ok && current.workspace.id !== caller.workspaceId) {
        return errorResponse(id, ERR_INVALID_PARAMS, "The agent is working in a different registered workspace. Specify that workspace to delegate there.");
      }
      inherited = { cwd, pid };
    }
  }
  const asked = await paneLimit(caller.paneId);
  // Without a conversation to list it under, only a tab can show the session:
  // Cora's, the user's own from Source Control, a command line's.
  const asChat = !!(caller.parent && caller.workspaceId && address) && !caller.run && !userSessionStarts.has(params) &&
    params.tab !== true && sessionChatMode(request.runtime, asked) !== null;
  const shellRefusal = agentSessionShellRefusal((await defaultShell())?.family ?? null);
  if (shellRefusal && !asChat) return errorResponse(id, ERR_INVALID_PARAMS, shellRefusal);
  if (request.runtime === "pi" && request.model) {
    const modelRefusal = piSessionModelRefusal((await loadPreferences()).piSessionProfileId);
    if (modelRefusal) return errorResponse(id, ERR_INVALID_PARAMS, modelRefusal);
  }
  // The user's own Delegate picker also permits custom CLI aliases.
  if (!fromUser && request.model) {
    const invalid = await sessionModelRefusal(request, discoverSessionModels);
    if (invalid) return errorResponse(id, ERR_INVALID_PARAMS, invalid);
  }
  if (request.runtime !== "claude" && request.runtime !== "codex") {
    const binary = request.runtime === "antigravity" ? "agy" : request.runtime;
    const { resolveBinary } = await import("./binary-resolver");
    if (!(await resolveBinary(binary))) {
      return errorResponse(id, ERR_INVALID_PARAMS, "Cannot find the " + binary + " CLI.");
    }
  }
  const { launchArgsSkipPermissions } = await import("./servers/launch-args");
  const asksInTerminal = (limit: PermissionLimit) =>
    terminalKeepsPermission(permissionUnder(limit, request.runtime)) && !launchArgsSkipPermissions(request.runtime);
  let unaskedAllowed = false;
  if (asked && !asChat && !asksInTerminal(asked)) {
    const declined = await allowUnaskedAgent({
      caller: { id: caller.workspaceId ?? "", name: state.workspaces.find((entry) => entry.id === caller.workspaceId)?.name ?? "this workspace" },
      agent: source && source in SESSION_SEARCH_AGENT_LABEL ? SESSION_SEARCH_AGENT_LABEL[source as AgentSessionRuntime] : null,
      child: { id: request.runtime, name: SESSION_SEARCH_AGENT_LABEL[request.runtime] },
      requester: `pane:${caller.paneId}`,
      fromUser,
    });
    if (declined) return errorResponse(id, ERR_FORBIDDEN, declined);
    if (res.destroyed || res.socket?.destroyed) return errorResponse(id, ERR_INTERNAL, "the caller disconnected before the session started");
    unaskedAllowed = true;
  }
  const release = sessions.reserve();
  if (!release) {
    return errorResponse(id, ERR_INVALID_PARAMS, sessionCapMessage());
  }
  let permission: AgentPermission | undefined;
  let chat: Awaited<ReturnType<ReturnType<typeof sessionChats>["start"]>> | undefined;
  const sessionId = `as-${randomUUID()}`;
  try {
    const brief = request.runtime === "antigravity"
      ? request.brief + "\n\nBefore finishing, report your answer through codara_session_inbox with target \"" +
        sessionId + "\" and text of up to 4000 characters. If MCP is unavailable, use codara-tool session_inbox " +
        "with the same --target and --text. This returns it to the session that delegated the work."
      : request.brief;
    const briefPath = await sessions.writeBrief(sessionId, brief);
    const settings = await loadSettings().catch(() => null);
    // The hooks or notify program and the codara-studio server every Studio
    // Claude or Codex gets: a session reports its turns and has the current
    // tools only through them. The first sessions after boot wait for them,
    // before a compaction --settings file is written to carry those hooks.
    await integrationFilesReady();
    const compaction = await standingTerminalCompaction(settings?.coraAutoCompactPercent ?? null, [request.runtime]);
    params.workspace = workspace;
    params.title = request.title;
    delete params.cwd;
    if (inherited) params.cwd = inherited.cwd;
    delete params.command;
    // A run's temporary terminals close with it, and a session outlives its caller.
    if (caller.run) params.retention = "service";
    else delete params.retention;
    // Set once the worktree exists: the agent cannot have answered before this.
    let launchedAt = Date.now();
    const response = await handleTerminalCreate(params, id, authKind, res, async (cwd, workspaceId) => {
      launchedAt = Date.now();
      if (!cwd || isRemotePath(cwd)) throw new Error("sessions can only start in a local workspace");
      if ((await workspaceProjectPolicyModeForTerminalCwd(cwd, state.workspaces)) === "untrusted-pull-request") {
        throw new Error("a session cannot start in an imported pull request");
      }
      if (inherited && pane && (await liveAgentKey(pane.paneId, "create", click ? undefined : params) !== address ||
          (await processCwds([inherited.pid]))?.get(inherited.pid) !== inherited.cwd)) {
        throw new Error("The parent conversation or its folder changed. Retry from the current session.");
      }
      if (!inherited && click && await liveAgentKey(click.pane.paneId) !== click.identity) {
        throw new Error("The conversation changed. Reopen Delegate.");
      }
      let noChat: string | null = null;
      if (asChat && workspaceId) {
        const limit = () => paneLimit(caller.paneId);
        try {
          chat = await sessionChats().start({
            id: sessionId, runtime: request.runtime, cwd, workspaceId, model: request.model, effort: request.effort, brief: request.brief, limit,
          });
          const held = await limit();
          permission = held ? permissionUnder(held, request.runtime) : undefined;
          return { chat: sessionId };
        } catch (error) {
          if (!(error instanceof SessionChatError) || !error.terminal || shellRefusal || clientGone(res)) throw error;
          noChat = error.message;
        }
      }
      // Chat does not vouch for a folder that is not the user's own, and neither
      // may a child it starts: Claude, Codex and the others then ask in the tab.
      const fromChat = !!caller.paneId && chatInPane(caller.paneId) !== null;
      const trusted = !fromChat || await isOwnFolder(cwd, (await loadState()).workspaces);
      if (!trusted && request.runtime === "omp") {
        throw new Error("Oh My Pi runs a project's own extensions without asking, so a chat starts it only in your workspaces and their worktrees.");
      }
      // Read last: the user can change the chat's mode while a card or a
      // worktree holds the start.
      const limit = await paneLimit(caller.paneId);
      if (limit && !unaskedAllowed && !asksInTerminal(limit)) {
        throw new Error(noChat ?? "The chat asks before it acts now, and this agent would not. Start it again.");
      }
      permission = limit ? permissionUnder(limit, request.runtime) : undefined;
      const command = agentSessionCommand({
        permission,
        runtime: request.runtime,
        model: request.model,
        effort: request.effort,
        briefPath,
        codexTrust: trusted ? codexTrustOverride(cwd) : null,
        compaction,
        launchArgs: (sessionArgs) =>
          request.runtime === "codex"
            ? planCodexLaunch({ userArgs: sessionArgs }).argvPrefix
            : request.runtime === "claude" ? planClaudeLaunch({ userArgs: sessionArgs }).argvPrefix : [],
      });
      return { command, permission };
    });
    if (response.error) {
      await sessions.removeBrief(sessionId);
      return response;
    }
    const opened = response.result as {
      tabId: string;
      paneId: string;
      cwd: string;
      group?: string;
      workspaceId?: string;
      workspace?: string;
      worktree?: { branch?: string };
    };
    const workspaceId = opened.workspaceId ?? caller.workspaceId ?? terminalPanePlacement(opened.paneId)?.workspaceId ?? "";
    // A worktree or approval can outlive a session switch in the caller's pane.
    const opener = agentTerminals.openerOf(opened.paneId);
    const parent = chat ? caller.parent : caller.workspaceId && caller.parent && opener?.paneId === caller.parent.paneId &&
      (opener.sessionId === caller.parent.sessionId || address && caller.process && opener.process === caller.process)
      ? caller.parent : undefined;
    const record: AgentSessionRecord = {
      id: sessionId,
      ...(chat ? { chat: chat.chat } : {}),
      nativeSessionId: chat ? chat.nativeSessionId : request.runtime === "grok" ? sessionId.slice(3) : undefined,
      runtime: request.runtime,
      model: request.model,
      effort: request.effort,
      title: request.title,
      paneId: opened.paneId,
      tabId: opened.tabId,
      workspaceId,
      workspaceName: opened.workspace ?? state.workspaces.find((entry) => entry.id === workspaceId)?.name ?? "",
      cwd: opened.cwd,
      branch: opened.worktree?.branch ?? null,
      callerWorkspaceId: caller.workspaceId,
      ...(permission ? { permission } : {}),
      parent,
      ownerProcess: caller.process,
      startedAt: launchedAt,
      promptAt: launchedAt,
      turnEndedAt: null,
      failure: null,
      finalMessage: null,
      closedAt: null,
    };
    sessions.trackReply(record, sessionTranscript, address && parent
      ? (result) => void chatChildResults.answered(parent.paneId, address, result) : undefined);
    await sessions.add(record);
    if (chat) await sessions.removeBrief(sessionId);
    if (address && parent && !parent.sessionId) {
      sessions.deferParent(record, async () => await liveAgentKey(parent.paneId) === address);
    }
    return successResponse(id, {
      ...sessions.view(record),
      ...(opened.group ? { group: opened.group } : {}),
      ...(crossHarness ? {
        next: "Once this cross-harness child is finished and you have collected its answer, call codara_session_close with its id. " +
          "Leave it open if it is active or still needed by the user or for follow-up.",
      } : {}),
    });
  } finally {
    release();
  }
}

// Unknown and not visible read the same: an id proves nothing about access.
function visibleSession(
  sessions: AgentSessions,
  caller: AgentSessionCaller,
  sessionId: string,
): AgentSessionRecord | null {
  return sessions.visibleTo(caller).find((record) => record.id === sessionId) ?? null;
}

// Every pane of an open tab with the agent running in it now, for a target
// given as a codara://tab link or a tab id. The notifier knows the agent
// panes even when the renderer's copy lags; the copy adds the tab's shells.
async function sessionTabPanes(): Promise<SessionTabPane[]> {
  const panes = new Map<string, SessionTabPane>();
  for (const entry of await listStudioTerminals().catch(() => [] as StudioTerminalListing[])) {
    panes.set(entry.paneId, { paneId: entry.paneId, workspaceId: entry.workspaceId, tabId: entry.tabId, title: entry.title ?? "", runtime: null });
  }
  for (const entry of agentBoardActivity()) {
    panes.set(entry.paneId, { paneId: entry.paneId, workspaceId: entry.workspaceId, tabId: entry.tabId, title: entry.tabTitle, runtime: entry.runtime });
  }
  return [...panes.values()];
}

/**
 * The session a session tool's id names: its own session id, or the pane a
 * session runs in, by pane id, codara://tab link or tab id. `paneId` alone
 * when the pane holds no session started from the caller's workspace.
 * `everywhere` is for a caller codara_session_list_all may answer; any other
 * resolves links only among its own sessions' panes and its workspace's, so
 * a refusal never lists another workspace's panes to it.
 */
async function sessionForTarget(
  sessions: AgentSessions,
  caller: AgentSessionCaller,
  raw: string,
  everywhere: boolean,
): Promise<{ record: AgentSessionRecord } | { paneId: string } | { error: string }> {
  if (raw.startsWith("as-")) {
    const record = visibleSession(sessions, caller, raw);
    return record ? { record } : { error: `no session ${raw.slice(0, 80)} was started from your workspace` };
  }
  let panes = await sessionTabPanes();
  if (!everywhere) {
    const own = new Set(sessions.visibleTo(caller).map((entry) => entry.paneId));
    panes = panes.filter((pane) => own.has(pane.paneId) || (caller.workspaceId !== null && pane.workspaceId === caller.workspaceId));
  }
  const named = resolveSessionTarget(raw, panes);
  if (named.kind === "refused") return { error: named.error };
  const paneId = named.kind === "pane" ? named.paneId : raw;
  const record = sessions.visibleTo(caller).find((entry) => entry.paneId === paneId && entry.closedAt === null);
  return record ? { record } : { paneId };
}

async function handleSessionStatus(params: Record<string, unknown>, id: JsonRpcId): Promise<JsonRpcResponse> {
  const sessions = agentSessions();
  await sessions.load();
  const caller = await agentSessionCaller(params);
  const sessionId = stringParam(params, "id");
  if (sessionId) {
    // A run can only read sessions it started.
    const state = sessionId.startsWith("as-") ? null : await loadState();
    const refusal = state && !caller.run ? await agentSessionCallerRefusal(params, caller.workspaceId, null, state) : null;
    const found = await sessionForTarget(sessions, caller, sessionId, !!state && !caller.run && !refusal);
    if ("error" in found) return errorResponse(id, ERR_INVALID_PARAMS, found.error);
    if ("record" in found) {
      await sessions.captureReply(found.record);
      const view = sessions.view(found.record);
      chatChildResults.read(caller.paneId, [view]);
      return successResponse(id, sessionResult(view, params.verbose));
    }
    if (caller.run || !state) return errorResponse(id, ERR_INVALID_PARAMS, `no session ${sessionId.slice(0, 80)} was started from your workspace`);
    if (refusal) return errorResponse(id, ERR_FORBIDDEN, refusal.replace("start sessions", "read sessions"));
    // A session someone else started: what codara_session_list_all shows of it.
    const live = buildLiveSessions(agentBoardActivity(), state.workspaces).find((entry) => entry.id === found.paneId);
    if (live) return successResponse(id, { ...live, startedHere: false });
    return errorResponse(
      id,
      ERR_INVALID_PARAMS,
      `No live session ${sessionId.slice(0, 80)}. Check codara_session_list_all.`,
    );
  }
  const records = sessions.visibleTo(caller).slice(0, AGENT_SESSION_LIST_LIMIT);
  return successResponse(id, { sessions: records.map((record) => sessionResult(sessions.view(record, { cut: true }), params.verbose, true)) });
}

async function handleSessionWait(
  params: Record<string, unknown>,
  id: JsonRpcId,
  res: ServerResponse,
): Promise<JsonRpcResponse> {
  const ids = Array.isArray(params.ids) ? params.ids.filter((value): value is string => typeof value === "string") : [];
  if (ids.length === 0) return errorResponse(id, ERR_INVALID_PARAMS, "ids is required: the sessions to wait for");
  if (ids.length > AGENT_SESSION_MAX_LIVE * 2) return errorResponse(id, ERR_INVALID_PARAMS, "too many ids");
  const mode = params.mode === undefined || params.mode === null ? "any" : params.mode;
  if (mode !== "any" && mode !== "all") return errorResponse(id, ERR_INVALID_PARAMS, "mode must be any or all");
  const timeoutMs = agentSessionWaitMs(params.timeoutSeconds);
  if (typeof timeoutMs === "string") return errorResponse(id, ERR_INVALID_PARAMS, timeoutMs);
  const sessions = agentSessions();
  await sessions.load();
  const caller = await agentSessionCaller(params);
  const records: AgentSessionRecord[] = [];
  for (const sessionId of ids) {
    const record = visibleSession(sessions, caller, sessionId);
    if (!record) return errorResponse(id, ERR_INVALID_PARAMS, `no session ${sessionId.slice(0, 80)} was started from your workspace`);
    records.push(record);
  }
  const waited = await sessions.wait({ records, mode, timeoutMs, cancelled: () => clientGone(res) });
  const result = { ...waited, sessions: waited.sessions.map(view => sessionResult(view, params.verbose)) };
  if (result.reason === "cancelled") return errorResponse(id, ERR_INTERNAL, "session.wait aborted: client disconnected");
  chatChildResults.read(caller.paneId, waited.sessions);
  // Cora waits in short chunks; Studio holds the user's queued messages
  // itself (Pi never sees them mid-turn), so it says so here and her wait
  // ends at the chunk's end instead of running on.
  if (result.reason === "timeout" && caller.run) {
    const latest = await (await getRunStore()).getRun(caller.run.id).catch(() => null);
    if (latest && hasQueuedUserInput(latest.humanMessages)) return successResponse(id, { ...result, userMessageQueued: true });
  }
  return successResponse(id, result);
}

async function handleSessionRun(
  params: Record<string, unknown>, id: JsonRpcId, authKind: AgentSocketAuth["kind"], res: ServerResponse,
): Promise<JsonRpcResponse> {
  const timeoutMs = agentSessionWaitMs(params.timeoutSeconds);
  if (typeof timeoutMs === "string") return errorResponse(id, ERR_INVALID_PARAMS, timeoutMs);
  if (params.autoClose !== undefined && typeof params.autoClose !== "boolean") {
    return errorResponse(id, ERR_INVALID_PARAMS, "autoClose must be a boolean.");
  }
  if (params.runtime === undefined) {
    const { sessionRuntimeForModel } = await import("./agent-session-launch");
    params.runtime = params.model === undefined
      ? (await agentSessionCaller(params)).parent?.runtime ?? stringParam(params, "callerClient")?.toLowerCase().split(/[-_ ]/)[0]
      : sessionRuntimeForModel(params.model);
    if (!params.runtime) return errorResponse(id, ERR_INVALID_PARAMS, "Specify runtime or a recognized model ID.");
  }
  const started = await handleSessionStart(params, id, authKind, res);
  if (started.error) return started;
  const sessionId = (started.result as AgentSessionView).id;
  const sessions = agentSessions();
  const record = sessions.get(sessionId);
  if (!record) return errorResponse(id, ERR_INTERNAL, `Session ${sessionId} is no longer available.`);
  const { reason, sessions: [view] } = await sessions.wait({
    records: [record], mode: "any", timeoutMs, cancelled: () => clientGone(res),
  });
  if (reason === "any_settled") chatChildResults.read(record.parent?.paneId ?? null, [view]);
  let closed = false;
  let closeError: string | undefined;
  if (params.autoClose !== false && reason === "any_settled" && view.status === "finished" && view.finalMessage && !clientGone(res)) {
    params.id = sessionId;
    const response = await handleSessionAction("session.close", params, id, res, true);
    closed = !response.error;
    closeError = response.error?.message;
  }
  return successResponse(id, { ...sessionResult(view, params.verbose), reason, closed, closeError });
}

/** The agent in the session's pane now. The background tracker can lag behind /resume. */
async function seeSessionPane({ paneId }: AgentSessionRecord) {
  const revision = pty.inputRevision(paneId);
  const [target] = await inboxPanes([paneId]);
  return { revision, target };
}

function controlRefusal(action: "close" | "interrupt", record: AgentSessionRecord, { revision, target }: Awaited<ReturnType<typeof seeSessionPane>>): string | null {
  const { paneId } = record;
  const refusal = sessionControlRefusal(action, record, agentSessions().state(record).status, terminalAgentHibernationEvidence(paneId));
  if (refusal) return refusal;
  return record.closedAt !== null || !record.nativeSessionId || target?.runtime !== record.runtime ||
    target.conversationId !== record.nativeSessionId || target.workspaceId !== record.workspaceId ||
    revision !== pty.inputRevision(paneId) || !paneRuns(paneId) ? "Session or input changed. Check its tab." : null;
}

async function interruptSession(record: AgentSessionRecord): Promise<string | null> {
  if (record.chat) return sessionChats().stop(record);
  const { paneId, runtime } = record;
  const chat = chatInPane(paneId);
  if (chat) {
    const stopped = await chat.stop();
    return stopped.ok ? null : stopped.error;
  }
  const key = runtime === "grok" ? "\x03" : "\x1b";
  pty.write(paneId, key);
  noteTerminalUserInput(paneId, key);
  return null;
}

/** The user's Stop on a child in its parent's chat: refused where session.interrupt is. */
export async function stopChatChild(parent: ChatParent, sessionId: string): Promise<string | null> {
  const sessions = agentSessions();
  await sessions.load();
  const record = sessions.startedBy(parent).find((entry) => entry.id === sessionId);
  if (!record) return "This chat did not start that session.";
  if (record.chat) return interruptSession(record);
  return controlRefusal("interrupt", record, await seeSessionPane(record)) ?? interruptSession(record);
}

async function handleSessionAction(
  method: "session.message" | "session.close" | "session.interrupt",
  params: Record<string, unknown>, id: JsonRpcId, res: ServerResponse, autoClose = false,
): Promise<JsonRpcResponse> {
  const sessionId = stringParam(params, "id");
  if (!sessionId) return errorResponse(id, ERR_INVALID_PARAMS, "id is required");
  if (method !== "session.message" && !sessionId.startsWith("as-")) {
    return errorResponse(id, ERR_INVALID_PARAMS, "Use the as- session id from codara_session_start or codara_session_status.");
  }
  const text = method === "session.message" && typeof params.text === "string" ? params.text : "";
  if (method === "session.message" && !text.trim()) return errorResponse(id, ERR_INVALID_PARAMS, "text is required");
  if (text.length > AGENT_SESSION_BRIEF_MAX_CHARS) {
    return errorResponse(id, ERR_INVALID_PARAMS, `text is limited to ${AGENT_SESSION_BRIEF_MAX_CHARS} characters`);
  }
  // An agent's own session must not read a message from it as the user's
  // answer from their phone.
  const forged = text && relayAnswerForgery(text);
  if (forged) return errorResponse(id, ERR_INVALID_PARAMS, forged);
  const sessions = agentSessions();
  await sessions.load();
  const caller = await agentSessionCaller(params);
  const found = await sessionForTarget(sessions, caller, sessionId, false);
  if ("error" in found) return errorResponse(id, ERR_INVALID_PARAMS, found.error);
  if (!("record" in found)) {
    return pty.exists(found.paneId) || chatInPane(found.paneId)
      ? errorResponse(id, ERR_FORBIDDEN, "only the agent that started a session can message it; codara_session_relay asks the user to send it one")
      : errorResponse(id, ERR_INVALID_PARAMS, `no session ${sessionId.slice(0, 80)} was started from your workspace`);
  }
  const { record } = found;
  const { paneId } = record;
  const action = method.slice("session.".length);
  const denied = `only the agent that started a session can ${action} it`;
  if (record.closedAt !== null && !record.chat) return errorResponse(id, ERR_INVALID_PARAMS, "The original session left its tab.");
  await adoptRestoredAgentTerminal(paneId, params);
  const owner = await callerForOwnedTerminal(paneId, params);
  if (record.parent) {
    const { parent } = record;
    const [active] = caller.paneId === parent.paneId && await verifiedToolProcess(params, res)
      ? await inboxPanes([parent.paneId], { paneId: parent.paneId, pid: params.callerPid }) : [];
    if (!active?.conversationId || active.runtime !== parent.runtime || active.conversationId !== parent.sessionId ||
        active.workspaceId !== record.callerWorkspaceId) {
      return errorResponse(id, ERR_FORBIDDEN, denied);
    }
    if (owner) owner.sessionId = active.conversationId;
    if (record.chat) {
      const address = (await getInbox()).key(active, "create");
      const { sessionChatAction } = await import("./agent-session-actions");
      const refusal = await sessionChatAction(action, record, { text, autoClose, limit: () => paneLimit(caller.paneId), gone: () => clientGone(res), listen: () => {
        if (address) sessions.trackReply(record, sessionTranscript, (result) => void chatChildResults.answered(parent.paneId, address, result));
      } });
      if (refusal) return errorResponse(id, ERR_INVALID_PARAMS, refusal);
      if (method === "session.message") return successResponse(id, sessions.view(record));
      return successResponse(id, method === "session.close" ? { id: record.id, closed: true }
        : { id: record.id, interruptRequested: true, next: "Use codara_session_wait to confirm the turn ended." });
    }
  }
  const runId = stringParam(params, "runId");
  const seen = await seeSessionPane(record);
  const { target } = seen;
  if ((!runId && !agentTerminals.openerOf(paneId)) || !agentTerminals.isActiveOwnedBy(paneId, runId, owner)) {
    return errorResponse(id, ERR_FORBIDDEN, denied);
  }
  const evidence = terminalAgentHibernationEvidence(paneId);
  const chat = chatInPane(paneId);
  const { status } = sessions.state(record);
  if (method === "session.message" && status === "working") return errorResponse(id, ERR_INVALID_PARAMS, sessionBusy(record));
  // Started while the parent could do more than it can now.
  if (method === "session.message" && exceedsLimit(chat ? chatLimit(chat.current) : permissionLimit(record.permission), await paneLimit(caller.paneId))) {
    return errorResponse(id, ERR_FORBIDDEN, "This session may do more without asking than your chat may now. The user can write to it in its tab, or start another session.");
  }
  if (method !== "session.message") {
    const refusal = controlRefusal(method === "session.close" ? "close" : "interrupt", record, seen) ??
      (clientGone(res) ? "Session or input changed. Check its tab." : null);
    if (refusal) return errorResponse(id, ERR_INVALID_PARAMS, refusal);
    if (method === "session.close") {
      if (autoClose && (record.promptAt !== record.startedAt || terminalAgentOutsideInputAt(paneId) > record.startedAt)) {
        return errorResponse(id, ERR_INVALID_PARAMS, "New input in this session. Leave its tab open.");
      }
      return closeOwnedTerminal(paneId, runId, owner, id);
    }
    const failed = await interruptSession(record);
    if (failed) return errorResponse(id, ERR_INVALID_PARAMS, failed);
    return successResponse(id, { id: record.id, interruptRequested: true, next: "Use codara_session_wait to confirm the turn ended." });
  }
  const refusal = agentSessionMessageRefusal({
    status,
    runtime: evidence?.runtime ?? null,
    expectedRuntime: record.runtime,
    running: paneRuns(paneId),
    lastUserInputAt: evidence?.lastUserInputAt ?? 0,
    lastSubmitAt: evidence?.lastSubmitAt ?? 0,
    now: Date.now(),
  });
  if (refusal) return errorResponse(id, ERR_INVALID_PARAMS, refusal);
  if (record.closedAt !== null || !record.nativeSessionId || target?.runtime !== record.runtime ||
      target.conversationId !== record.nativeSessionId) {
    return errorResponse(id, ERR_INVALID_PARAMS, "Unverified session. Follow up in its tab.");
  }
  // Nothing below awaits before the prompt is recorded, so a check is enough.
  const release = sessions.reserve();
  if (!release) return errorResponse(id, ERR_INVALID_PARAMS, sessionCapMessage());
  release();
  if (chat) {
    // Before it goes out: the turn it starts answers this message.
    sessions.notePrompt(record.id, text);
    const undelivered = await sendToChat(chat, text, "agent");
    return undelivered ? errorResponse(id, ERR_INVALID_PARAMS, undelivered) : successResponse(id, sessions.view(record));
  }
  try {
    pty.inject(paneId, text, { submit: true, stashDraft: record.runtime === "claude" });
  } catch (err) {
    if (err instanceof pty.RemotePaneDisconnectedError) return errorResponse(id, ERR_INVALID_PARAMS, err.message);
    throw err;
  }
  sessions.notePrompt(record.id, text);
  // The notifier and the session store must recognize this as one submit.
  noteTerminalUserInput(paneId, undefined, text, record.promptAt);
  return successResponse(id, sessions.view(record));
}

let inbox: SessionInbox | undefined;
export async function getInbox(): Promise<SessionInbox> {
  const { SessionInbox } = await import("./session-inbox");
  return inbox ??= new SessionInbox();
}
onTerminalPaneRemoved((paneId) => inbox?.forget(paneId));
setAgentInboxWatch({
  unread: (paneId) => inbox?.hasPending(paneId) ?? false,
  refresh: async (paneId) => {
    const [pane] = await inboxPanes([paneId]);
    if (pane) inbox?.key(pane);
  },
});
const retryNotice = ({ paneId, failed }: { paneId: string; failed: boolean }): void => {
  const current = inbox;
  const notice = current?.takeNotice(paneId);
  if (!current || !notice || failed) return;
  void inboxPanes([paneId]).then(async ([pane]) => {
    if (pane && pane.lastInput === notice.lastInput && current.key(pane) === notice.address) {
      await (await import("./pane-agent")).wakeInboxRecipient(current, pane, notice.address);
    }
  }).catch(() => { /* Keep the note available for the next inbox read. */ });
};
onTerminalAgentTurnEnded(retryNotice);
onSessionChat((event) => {
  if (event.type === "turn-end" && event.chat.paneId) retryNotice({ paneId: event.chat.paneId, failed: event.status !== "done" });
});

const chatChildResults = createChatChildResults({
  inbox: () => inbox ?? null,
  inChat: (paneId) => chatInPane(paneId) !== null,
  pane: async (paneId) => (await inboxPanes([paneId]))[0],
  turnActive: (paneId) => terminalAgentHibernationEvidence(paneId)?.turnActive === true || (isSessionPane(paneId) && !!chatInPane(paneId)?.working),
  wake: async (pane, address) => (await import("./pane-agent")).wakeInboxRecipient(await getInbox(), pane, address),
});

async function inboxHint(paneId: string | null | undefined) {
  if (!paneId || !inbox?.hasPending(paneId)) return {};
  return inbox.hint(paneId, await inboxPanes([paneId]));
}

async function liveAgentKey(paneId: string, use: "create" | "remove" = "remove", params?: Record<string, unknown>) {
  const [pane] = await inboxPanes([paneId], params && { paneId, pid: params.callerPid });
  return pane && (await getInbox()).key(pane, use);
}

async function verifiedToolProcess(params: Record<string, unknown>, res: ServerResponse): Promise<boolean> {
  const pid = params.callerPid;
  return typeof pid === "number" && Number.isSafeInteger(pid) && pid > 0 &&
    await (await import("./session-relay/caller-peer")).holdsCallerSocket(pid, res.socket?.remotePort, res.socket?.localPort);
}

// Unlike the human-approved relay, this requires a calling process that
// Studio placed in an agent pane. A bare pane hint is never sufficient.
async function handleSessionInbox(params: Record<string, unknown>, id: JsonRpcId, res: ServerResponse): Promise<JsonRpcResponse> {
  if (!await verifiedToolProcess(params, res)) {
    return errorResponse(id, ERR_FORBIDDEN, "Studio could not verify the calling process");
  }
  const caller = await agentSessionCaller(params);
  const { paneId, workspaceId } = caller;
  const state = await loadState();
  if (!paneId || !workspaceId || !caller.process || caller.process === ROOT_CALLER_PROCESS ||
      !state.workspaces.some((workspace) => workspace.id === workspaceId && !workspace.remote)) {
    return errorResponse(id, ERR_FORBIDDEN, "only an agent running in a verified local Studio pane can use a session inbox");
  }
  const refusal = await agentSessionCallerRefusal(params, workspaceId, caller.run, state);
  if (refusal) return errorResponse(id, ERR_FORBIDDEN, refusal.replace("start sessions", "use session inboxes"));
  const sessionInbox = await getInbox();
  if (params.wake !== undefined && typeof params.wake !== "boolean") {
    return errorResponse(id, ERR_INVALID_PARAMS, "wake must be a boolean");
  }
  const tab = typeof params.target === "string" && /^codara:/i.test(params.target.trim()) ? params.target : null;
  const target = tab ? resolveInboxTab(tab, workspaceId, agentBoardActivity()) : sessionInbox.recipient(params.target);
  if (tab && !target) {
    return errorResponse(id, ERR_INVALID_PARAMS, "The tab link must name one live agent in your workspace. For a split with multiple agents, use the intended agent's inbox address.");
  }
  const [panes, catchUp] = await Promise.all([
    inboxPanes(target ? [paneId, target] : [paneId], { paneId, pid: params.callerPid }),
    import("./catch-up-ipc"),
  ]);
  if (typeof params.target === "string" && params.target.startsWith("as-")) {
    const { inboxText } = await import("./session-inbox");
    const checked = inboxText(params.text);
    if (typeof checked === "string") return errorResponse(id, ERR_INVALID_PARAMS, checked);
    const pane = panes.find(entry => entry.paneId === paneId && entry.workspaceId === workspaceId);
    if (!pane || !agentSessions().report(params.target, pane, checked.text)) {
      return errorResponse(id, ERR_FORBIDDEN, "Only the delegated Antigravity conversation can report its own result.");
    }
    return successResponse(id, { recorded: true });
  }
  if (tab && target) {
    // A tab can close, split or move while the peer processes are verified.
    const pane = panes.find(entry => entry.paneId === target && entry.workspaceId === workspaceId);
    const address = pane && resolveInboxTab(tab, workspaceId, agentBoardActivity()) === target && sessionInbox.key(pane);
    if (!address) return errorResponse(id, ERR_INVALID_PARAMS, "The linked tab no longer identifies a verified inbox in your workspace.");
    params = { ...params, target: address };
  }
  const result = sessionInbox.call({ paneId, workspaceId }, params, panes, {
    activity: agentBoardActivity,
    catchUpInboxSent: catchUp.catchUpInboxSent,
    catchUpInboxCollected: catchUp.catchUpInboxCollected,
  });
  if (typeof result === "string") return errorResponse(id, ERR_INVALID_PARAMS, result);
  if (result.queued && typeof result.target === "string") {
    const peer = panes.find(entry => entry.paneId === target);
    const address = result.target;
    if (params.wake !== false && peer && terminalAgentHibernationEvidence(peer.paneId)?.turnActive &&
        sessionInbox.deferNotice(peer, address)) {
      return successResponse(id, { ...result, wakeSent: false,
        note: "Queued while the agent is busy. Studio will check again when this turn finishes." });
    }
    // A failed prompt check must never turn a queued note into a send error
    // that causes the sender to retry and duplicate it.
    const reason = params.wake === false ? "Quiet delivery requested."
      : !peer ? "The recipient is unavailable."
      : await import("./pane-agent").then(m => m.wakeInboxRecipient(sessionInbox, peer, address))
        .catch(() => "Studio couldn’t send the notice.");
    result.wakeSent = reason === null;
    result.note = reason ? `Queued without waking the agent. ${reason}`
      : "Sent an inbox notice. Reading is unconfirmed.";
  }
  return successResponse(id, result);
}

// Every agent session the rail shows, with inbox addresses for live peers.
async function handleSessionListAll(params: Record<string, unknown>, id: JsonRpcId): Promise<JsonRpcResponse> {
  const state = await loadState();
  const caller = await agentSessionCaller(params);
  const refusal = await agentSessionCallerRefusal(params, caller.workspaceId, caller.run, state);
  if (refusal) return errorResponse(id, ERR_FORBIDDEN, refusal.replace("start sessions", "list sessions"));
  const activity = agentBoardActivity();
  const sessions = buildLiveSessions(activity, state.workspaces);
  if (!caller.paneId || !caller.process || caller.process === ROOT_CALLER_PROCESS) return successResponse(id, { sessions });
  const sameWorkspace = activity.filter((entry) => entry.workspaceId === caller.workspaceId);
  const awake = await inboxPanes(sameWorkspace.map((entry) => entry.paneId), { paneId: caller.paneId, pid: params.callerPid });
  const sessionInbox = await getInbox();
  const peers = sessionInbox.directory(caller, awake);
  return successResponse(id, {
    sessions: sessions.map((session) => ({
      ...session,
      ...(peers.has(session.id) ? { inbox: peers.get(session.id) } : {}),
      ...(session.id === caller.paneId ? { isCaller: true } : {}),
    })),
    ...sessionInbox.hint(caller.paneId, awake),
  });
}

// A message for a session the caller did not start: it only waits for the
// user's Send (session-relay/). An imported pull request may not even ask,
// and a session.start id is resolved to its pane here. An answer is checked
// against the kernel's view of the connection, never the callerPid or pane
// the request names: those are only what the caller says.
async function handleSessionRelayRpc(
  params: Record<string, unknown>,
  id: JsonRpcId,
  authKind: AgentSocketAuth["kind"],
  res: ServerResponse,
): Promise<JsonRpcResponse> {
  const caller = await agentSessionCaller(params);
  const state = await loadState();
  const refusal = await agentSessionCallerRefusal(params, caller.workspaceId, caller.run, state);
  if (refusal) return errorResponse(id, ERR_FORBIDDEN, refusal.replace("start sessions", "relay messages"));
  const relayId = stringParam(params, "relayId");
  if (relayId && params.text === undefined && params.target === undefined) {
    const answer = await handleSessionRelay({ relayId, request: null });
    return answer.error ? errorResponse(id, ERR_INVALID_PARAMS, answer.error) : successResponse(id, answer.result);
  }
  const request = parseRelayRequest(params);
  if (typeof request !== "string") {
    const named = resolveSessionTarget(request.target, await sessionTabPanes());
    if (named.kind === "refused") return errorResponse(id, ERR_INVALID_PARAMS, named.error);
    if (named.kind === "pane") request.target = named.paneId;
    if (request.target.startsWith("as-")) {
      const sessions = agentSessions();
      await sessions.load();
      const record = sessions.get(request.target);
      if (record) request.target = record.paneId;
    }
    // The card shows where the call really came from, whatever sender it claims.
    const workspace = (workspaceId: string | null | undefined) =>
      state.workspaces.find((entry) => entry.id === workspaceId)?.name ?? "a workspace";
    const pane = caller.paneId ? terminalPanePlacement(caller.paneId) : null;
    if (caller.run) {
      request.caller = { key: `run:${caller.run.id}`, label: `a run in ${workspace(caller.run.workspaceId)}` };
    } else if (caller.paneId) {
      const where = pane?.tabTitle ? `${workspace(caller.workspaceId)} \u00b7 ${pane.tabTitle}` : workspace(caller.workspaceId);
      request.caller = { key: `pane:${caller.paneId}`, label: `an agent in ${where}` };
    } else if (caller.process) {
      request.caller = { key: `process:${caller.process}`, label: "outside Codara" };
    }
    if (request.mode === "answer") {
      request.answerCaller =
        authKind !== "root"
          ? { verified: false, why: "it came from a Cora run or an agent's own credential" }
          : await (await import("./session-relay/caller-peer")).answerCallerCheck({
              platform: process.platform,
              clientPort: res.socket?.remotePort,
              serverPort: res.socket?.localPort,
              appPid: process.pid,
            });
      // The card then names where the call came from, not what it said.
      if (!request.answerCaller.verified && request.answerCaller.inside && !caller.run && !caller.paneId) {
        request.caller = { key: request.caller.key, label: "a process inside Codara" };
      }
    }
  }
  const answer = await handleSessionRelay({ relayId: null, request });
  return answer.error ? errorResponse(id, ERR_INVALID_PARAMS, answer.error) : successResponse(id, answer.result);
}

// Deliver text to a terminal pane's PTY. paneId is the pty session id, so this
// writes straight to node-pty in main (no renderer round-trip) via the same
// bracketed-paste inject path user input, drag-drop, and slash commands use.
/**
 * A dev server Codara runs for a workspace (src/main/servers/keeper.ts)
 * belongs to no run, and any agent may already stop or restart it through
 * terminal.servers, so any of them may also answer its prompts. Imported
 * pull-request runs never reach terminal.write at all.
 */
function isKeptServerSession(paneId: string): boolean {
  try {
    return serversService().keeper().serverOfPane(paneId)?.owned === true;
  } catch {
    return false;
  }
}

async function handleTerminalWrite(
  params: Record<string, unknown>,
  id: JsonRpcId,
): Promise<JsonRpcResponse> {
  const paneId = stringParam(params, "paneId");
  if (!paneId) return errorResponse(id, ERR_INVALID_PARAMS, "paneId is required");
  const runId = stringParam(params, "runId");
  // text may legitimately be "" (submit a bare newline), so accept any string
  // rather than going through stringParam (which rejects empty).
  const text = params.text;
  if (typeof text !== "string") return errorResponse(id, ERR_INVALID_PARAMS, "text is required");
  // Ownership gate: writing INJECTS keystrokes (and, by default, Enter) into a
  // live PTY. terminal.read intentionally lets an agent sample sibling worker
  // panes, so their paneIds are discoverable. The bridge stamps SPARK_RUN_ID
  // onto writes; require the same run that created this terminal so one Cora
  // run cannot type into another run's agent-owned shell.
  await adoptRestoredAgentTerminal(paneId, params);
  const caller = await callerForOwnedTerminal(paneId, params);
  if (!agentTerminals.isActiveOwnedBy(paneId, runId, caller) && !isKeptServerSession(paneId)) {
    return errorResponse(
      id,
      ERR_INVALID_PARAMS,
      "terminal.write is only permitted on active panes owned by this Cora run",
    );
  }
  const refusal = caller && await typingRefusal(paneId, caller.paneId);
  if (refusal) return errorResponse(id, ERR_FORBIDDEN, refusal);
  if (!pty.exists(paneId)) return errorResponse(id, ERR_INVALID_PARAMS, `unknown pane: ${paneId}`);
  const submit = typeof params.submit === "boolean" ? params.submit : true;
  if (submit) {
    if (recentSubmits.size > 64) recentSubmits.clear();
    recentSubmits.set(paneId, { at: Date.now(), cursor: paneCursors.current(paneId) });
  }
  try {
    pty.inject(paneId, text, { submit });
    if (submit) noteTerminalAgentPrompt(paneId, text);
  } catch (err) {
    if (err instanceof pty.RemotePaneDisconnectedError) return errorResponse(id, ERR_INVALID_PARAMS, err.message);
    throw err;
  }
  return successResponse(id, { ok: true });
}

const paneOpener = createPaneOpener({
  paneAlive: (paneId) => pty.exists(paneId),
  waitForSpawn: (paneId, timeoutMs) => pty.waitForSpawn(paneId, timeoutMs),
  onExit: (paneId, handler) => pty.onExit(paneId, () => handler()),
  kill: (paneId) => pty.killImmediate(paneId),
  isDirectory: async (path) => (await fsp.stat(path).catch(() => null))?.isDirectory() === true,
  requestTerminalOp: (op, opParams) => requestTerminalOp(op, opParams),
  toolUpdating,
});

/** The window's document is being replaced: end every pane overlay it showed. */
export function closeAllPaneOverlays(): void {
  paneOpener.closeAll();
}

// pane.open (the `codara-pane` helper): a terminal over the calling pane or
// in a new tab beside it. A pane credential always names its own pane; a root
// caller names one explicitly. See pane-open.ts.
async function handleHtmlVisual(
  method: "html.preview" | "html.render",
  params: Record<string, unknown>,
  id: JsonRpcId,
): Promise<JsonRpcResponse> {
  const { previewHtmlVisual, renderHtmlVisual } = await import("./chat-visuals/html");
  const win = getTrustedMainWindow();
  const paneId = win && !win.webContents.isDestroyed() ? await resolveCallerPaneId(params) : null;
  const caller = { paneId, folder: paneId ? chatInPane(paneId)?.current.cwd ?? pty.sessionCwd(paneId) : null };
  const result = await (method === "html.preview" ? previewHtmlVisual : renderHtmlVisual)(params, caller);
  return typeof result.error === "string"
    ? errorResponse(id, ERR_INVALID_PARAMS, result.error)
    : successResponse(id, result);
}

async function handleHomeWidget(params: Record<string, unknown>, id: JsonRpcId): Promise<JsonRpcResponse> {
  const { homeWidgetTool } = await import("./home/custom-widgets");
  const paneId = await resolveCallerPaneId(params);
  const workspaceId = paneId ? await paneWorkspaceId(paneId) : null;
  const workspace = workspaceId ? (await loadState()).workspaces.find((entry) => entry.id === workspaceId) ?? null : null;
  const folder = paneId ? chatInPane(paneId)?.current.cwd ?? pty.sessionCwd(paneId) : null;
  const result = await homeWidgetTool(params, folder, workspace);
  return typeof result.error === "string"
    ? errorResponse(id, ERR_INVALID_PARAMS, result.error)
    : successResponse(id, result);
}

async function handlePaneOpen(
  params: Record<string, unknown>,
  id: JsonRpcId,
): Promise<JsonRpcResponse> {
  try {
    return successResponse(id, await paneOpener.open(parsePaneOpenParams(params)));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (error instanceof PaneOpenError) {
      return errorResponse(id, error.kind === "spawn" ? ERR_TERMINAL_SPAWN : ERR_INVALID_PARAMS, message);
    }
    return errorResponse(id, ERR_INTERNAL, message);
  }
}

// Stop an auxiliary terminal created through terminal.create and remove its
// renderer-owned tab. Ownership is run-scoped: one Cora run cannot close a
// sibling run's watcher/dev server even though both share the app-local socket
// token. Successful closes leave a bounded tombstone, so a client that lost
// the first JSON-RPC response can retry and receive alreadyClosed=true.
async function handleTerminalClose(
  params: Record<string, unknown>,
  id: JsonRpcId,
): Promise<JsonRpcResponse> {
  const paneId = stringParam(params, "paneId");
  if (!paneId) return errorResponse(id, ERR_INVALID_PARAMS, "paneId is required");
  const runId = stringParam(params, "runId");

  await adoptRestoredAgentTerminal(paneId, params);
  return closeOwnedTerminal(paneId, runId, await callerForOwnedTerminal(paneId, params), id);
}

async function closeOwnedTerminal(
  paneId: string, runId: string | null, caller: AgentTerminalCaller | null, id: JsonRpcId,
): Promise<JsonRpcResponse> {
  try {
    const result = await agentTerminals.close({
      paneId,
      runId,
      caller,
      stop: () => pty.killImmediate(paneId),
      destroyTab: (registration) =>
        requestTerminalOp("destroy", {
          tabId: registration.tabId,
          paneId: registration.paneId,
        }),
    });
    return successResponse(id, { ok: true, ...result });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (error instanceof AgentTerminalOwnershipError) {
      return errorResponse(id, ERR_INVALID_PARAMS, message);
    }
    return errorResponse(id, ERR_INTERNAL, message);
  }
}

// An agent with no run (Claude Code in a plain Studio terminal) drives browser
// tabs in the workspace of the pane it runs in, not whichever workspace is on
// screen, and never another agent's or a run's tab. Main stamps the pane's
// workspace and passes the pane on only when it resolves to a live session,
// over any workspace the call names; a caller outside any pane keeps the
// on-screen workspace. A run keeps resolving through scopePreviewWorkspace.
async function scopePreviewToCaller(params: Record<string, unknown>): Promise<void> {
  let caller: AgentCaller | null = null;
  if (!stringParam(params, "runId")) {
    const placement = await resolveCallerPlacement(params);
    if (placement) params.workspaceId = placement.workspaceId;
    caller = await resolveAgentCaller(params);
    scopedCallers.set(params, caller);
  }
  delete params.callerPid;
  delete params.callerSessionId;
  delete params.callerProcess;
  if (caller?.paneId) {
    params.callerPaneId = caller.paneId;
    // What the caller opens is its session's and its process's, not its pane's.
    if (caller.sessionId) params.callerSessionId = caller.sessionId;
    if (caller.process) params.callerProcess = caller.process;
  } else {
    delete params.callerPaneId;
  }
}

const PREVIEW_TOOL_HOST: PreviewToolHost = {
  scopeToCaller: scopePreviewToCaller,
  getRun: async (runId) => (await getRunStore()).getRun(runId),
  // The user's own browser carries their logged-in sessions: content from an
  // imported pull request must never steer it.
  mayUseUserBrowser: async (params) => {
    const runId = stringParam(params, "runId");
    if (!runId) return true;
    const run = await (await getRunStore()).getRun(runId);
    return !run || runProjectPolicyMode(run) !== "untrusted-pull-request";
  },
  workspaceName: async (workspaceId) => {
    const state = await loadState();
    const id = workspaceId ?? state.activeWorkspaceId;
    return state.workspaces.find((workspace) => workspace.id === id)?.name ?? null;
  },
  ownsTerminalPane: async (paneId, params) => {
    await adoptRestoredAgentTerminal(paneId, params);
    return agentTerminals.isActiveOwnedBy(paneId, stringParam(params, "runId"), await callerForOwnedTerminal(paneId, params));
  },
  // Only an exited agent loses nothing when its pane closes.
  agentRunningIn: (paneId) =>
    terminalAgentStateSnapshot().some((entry) => entry.paneId === paneId && entry.state !== "done" && entry.state !== "error"),
  paneRuntime: paneAgentRuntime,
};

async function handlePreviewToolRpc(
  method: string,
  params: Record<string, unknown>,
  id: JsonRpcId,
  res: ServerResponse,
): Promise<JsonRpcResponse> {
  if (method === "catchUp.pin" && !(await verifiedToolProcess(params, res))) {
    return errorResponse(id, ERR_FORBIDDEN, "Only the agent in this session can change its Catch-up pin.");
  }
  // A handler that waits on the user (codara_tab's card) stops when the
  // caller does: its request timed out or its connection dropped.
  const callerGone = new AbortController();
  const onClose = () => {
    if (!res.writableFinished) callerGone.abort();
  };
  res.once("close", onClose);
  try {
    const { runPreviewTool } = await import("./preview-tools");
    const result = await runPreviewTool(method, params, { ...PREVIEW_TOOL_HOST, signal: callerGone.signal });
    if (method === "workspace.status" && result && typeof result === "object") {
      return successResponse(id, { ...result, ...await inboxHint(scopedCallers.get(params)?.paneId) });
    }
    return successResponse(id, result);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return errorResponse(id, err instanceof PreviewToolParamsError ? ERR_INVALID_PARAMS : ERR_INTERNAL, message);
  } finally {
    res.off("close", onClose);
  }
}

async function handleChatAppend(
  params: Record<string, unknown>,
  id: JsonRpcId,
): Promise<JsonRpcResponse> {
  const runId = stringParam(params, "runId");
  if (!runId) return errorResponse(id, ERR_INVALID_PARAMS, "runId is required");
  const rawContent = stringParam(params, "content");
  if (!rawContent) return errorResponse(id, ERR_INVALID_PARAMS, "content is required");

  const content = rawContent.length > CHAT_APPEND_MAX_CHARS
    ? rawContent.slice(0, CHAT_APPEND_MAX_CHARS)
    : rawContent;

  // chat.append posts on behalf of the sub-agent itself, not the user - record
  // it as a system note so the manager's replanning logic doesn't treat it as
  // a fresh user follow-up that should re-engage the autopilot loop.
  const runStore = await getRunStore();
  try {
    const run = await runStore.addRunMessage({
      runId,
      author: "system",
      kind: "note",
      message: content,
    });
    return successResponse(id, {
      runId: run.id,
      truncated: rawContent.length > content.length,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    // requireRun throws "Run not found: <id>"; surface as invalid-params so
    // the caller can tell user-error apart from server-error.
    if (/run not found/i.test(message)) {
      return errorResponse(id, ERR_INVALID_PARAMS, message);
    }
    return errorResponse(id, ERR_INTERNAL, message);
  }
}

// Pi is the only manager backend; an explicit legacy "claude"/"codex" is
// rejected loudly rather than silently coerced.
const CLI_CHAT_BACKENDS = new Set<ChatBackendKind>(["pi"]);
// Auto is the only chat mode a user-facing chat can be started in. Rejecting an
// old `--mode plan` loudly beats silently coercing it to something else.
const CLI_CHAT_MODES = new Set<ChatMode>(["auto"]);
const CLI_CHAT_EFFORTS = new Set<AgentEffortLevel>([
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
]);
const CLI_EXECUTION_STRATEGIES = new Set<CoraExecutionStrategy>([
  "auto",
  "direct",
  "managed",
]);
const CLI_WAIT_STOP_STATUSES = new Set<RunState["status"]>([
  "blocked",
  "paused",
  "complete",
  "failed",
  "cancelled",
]);

function enumParam<T extends string>(
  params: Record<string, unknown>,
  key: string,
  allowed: ReadonlySet<T>,
): T | null | undefined {
  const value = params[key];
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value !== "string" || !allowed.has(value as T)) return null;
  return value as T;
}

async function canonicalWorkspaceDirectory(rawCwd: string): Promise<string> {
  const requested = resolve(rawCwd);
  let cwd: string;
  try {
    cwd = await fsp.realpath(requested);
  } catch {
    throw new Error(`Workspace directory does not exist: ${requested}`);
  }
  const stat = await fsp.stat(cwd).catch(() => null);
  if (!stat?.isDirectory()) throw new Error(`Workspace path is not a directory: ${cwd}`);
  return cwd;
}

async function workspacePathMatches(candidate: string, cwd: string): Promise<boolean> {
  try {
    return (await fsp.realpath(resolve(candidate))) === cwd;
  } catch {
    return resolve(candidate) === cwd;
  }
}

function broadcastStateChanged(state: AppState): void {
  for (const window of BrowserWindow.getAllWindows()) {
    const wc = window.webContents;
    if (wc.isDestroyed()) continue;
    try {
      wc.send("state:changed", state);
    } catch {
      /* A window may disappear between enumeration and send. */
    }
  }
}

async function ensureCliWorkspace(
  rawCwd: string,
  requestedName?: string,
): Promise<{ workspace: Workspace; created: boolean }> {
  const cwd = await canonicalWorkspaceDirectory(rawCwd);
  const state = await loadState();
  for (const workspace of state.workspaces) {
    if (await workspacePathMatches(workspace.cwd, cwd)) {
      return { workspace, created: false };
    }
  }

  const workspace: Workspace = {
    id: `ws-cli-${randomBytes(8).toString("hex")}`,
    name: requestedName?.trim() || basename(cwd) || "workspace",
    cwd,
    color: "#2AA298",
    workers: [],
  };
  const next: AppState = {
    workspaces: [...state.workspaces, workspace],
    workspaceGroups: state.workspaceGroups,
    workspaceRailOrder: [...(state.workspaceRailOrder ?? []), workspace.id],
    activeWorkspaceId: state.activeWorkspaceId ?? workspace.id,
  };
  await saveState(next);
  setAllowedRoots(next.workspaces.map((item) => item.cwd));
  broadcastStateChanged(next);
  return { workspace, created: true };
}

async function activateCliWorkspace(workspaceId: string): Promise<void> {
  const state = await loadState();
  if (state.activeWorkspaceId === workspaceId) return;
  const next: AppState = { ...state, activeWorkspaceId: workspaceId };
  await saveState(next);
  broadcastStateChanged(next);
}

/** Remove workspaces whose directory is gone (default), or exactly the given
 * cwds. CLI-created throwaway workspaces (bench runs, temp checkouts) pile up
 * in the rail otherwise; this is their cleanup half. */
async function pruneCliWorkspaces(cwds?: string[]): Promise<{ removed: Workspace[] }> {
  const state = await loadState();
  const wanted = (cwds ?? []).map((cwd) => resolve(cwd));
  const removed: Workspace[] = [];
  const kept: Workspace[] = [];
  for (const workspace of state.workspaces) {
    let drop = false;
    if (wanted.length > 0) {
      drop = wanted.includes(resolve(workspace.cwd));
    } else {
      const stat = await fsp.stat(workspace.cwd).catch(() => null);
      drop = !stat?.isDirectory();
    }
    (drop ? removed : kept).push(workspace);
  }
  if (removed.length === 0) return { removed };
  const keptIds = new Set(kept.map((workspace) => workspace.id));
  const next: AppState = {
    workspaces: kept,
    workspaceGroups: state.workspaceGroups,
    workspaceRailOrder: (state.workspaceRailOrder ?? []).filter((id) => keptIds.has(id)),
    activeWorkspaceId:
      state.activeWorkspaceId && keptIds.has(state.activeWorkspaceId)
        ? state.activeWorkspaceId
        : (kept[0]?.id ?? null),
  };
  await saveState(next);
  setAllowedRoots(next.workspaces.map((item) => item.cwd));
  broadcastStateChanged(next);
  return { removed };
}

async function handleWorkspacePrune(
  params: Record<string, unknown>,
  id: JsonRpcId,
): Promise<JsonRpcResponse> {
  const raw = params.cwds;
  const cwds = Array.isArray(raw) ? raw.filter((item): item is string => typeof item === "string") : undefined;
  try {
    const { removed } = await pruneCliWorkspaces(cwds && cwds.length > 0 ? cwds : undefined);
    return successResponse(id, {
      removed: removed.map((workspace) => ({ id: workspace.id, name: workspace.name, cwd: workspace.cwd })),
    });
  } catch (err) {
    return errorResponse(id, ERR_INTERNAL, err instanceof Error ? err.message : String(err));
  }
}

// ── Agent worktrees ─────────────────────────────────────────────────────────
// The policy lives in agent-worktrees.ts; this adapter supplies the app and
// resolves who is calling. Refusals are ordinary results ({ok:false, code})
// so the MCP server can hand the agent its code and hint; only a malformed
// request is a JSON-RPC error.

const WORKTREE_CALLER_ROLES = new Set<WorktreeCallerRole>([
  "manager",
  "studio",
  "talk",
  "worker",
  "automation",
]);

let worktreeAudit: ((entry: Parameters<AgentWorktreeDeps["audit"]>[0]) => Promise<void>) | null = null;

function worktreeDeps(): AgentWorktreeDeps {
  const github = createGitHubCliAdapter();
  worktreeAudit ??= createWorktreeAuditLog(join(codaraHome(), "logs", "worktree-audit.jsonl"));
  return {
    loadState,
    updateState,
    loadPreferences,
    publishState,
    invalidateGitCache,
    getRun: async (runId) => (await getRunStore()).getRun(runId),
    listRuns: async () => (await getRunStore()).listRuns(),
    paneWorkspaceId,
    sessionKey: liveAgentKey,
    sessionCwd: (paneId) => chatInPane(paneId)?.current.cwd ?? pty.sessionCwd(paneId),
    sessionsUnderCwd: (dir) => [...pty.sessionsUnderCwd(dir), ...chatPanesUnder(dir)],
    appPaths: () => [process.cwd(), app.getAppPath(), codaraHome()],
    runningServers: (workspaceId) => serversService().keeper().runningCount(workspaceId),
    listRendererTerminals: async () => {
      try {
        return await listStudioTerminals();
      } catch {
        return null;
      }
    },
    workspaceHeld: (workspaceId, paths) =>
      windowHoldsFolder((op, params) => requestTerminalOp<unknown>(op, params, { timeoutMs: 5_000 }), workspaceId, paths),
    processesUnderCwd: (dir) =>
      scanProcessesUnderCwd(dir, { appPid: process.pid, sessionPids: pty.sessionPids() }),
    paneIdleMs: (paneId) => paneIdleMs(paneId),
    sessionPid: (paneId) => chatInPane(paneId)?.pid ?? pty.sessionPid(paneId),
    archiveRoot: () => worktreeArchiveRoot(codaraHome()),
    github: {
      listPullRequestsForHead: (cwd, branch) =>
        github.listPullRequestsForHead
          ? github.listPullRequestsForHead(cwd, branch)
          : Promise.reject(new Error("GitHub CLI unavailable")),
      listMergedPullRequests: (cwd, limit) =>
        github.listMergedPullRequests
          ? github.listMergedPullRequests(cwd, limit)
          : Promise.reject(new Error("GitHub CLI unavailable")),
      listPullRequestsForCommit: (cwd, sha) =>
        github.listPullRequestsForCommit
          ? github.listPullRequestsForCommit(cwd, sha)
          : Promise.reject(new Error("GitHub CLI unavailable")),
      listPullRequestStatesForHead: (cwd, branch, repository) =>
        github.listPullRequestStatesForHead
          ? github.listPullRequestStatesForHead(cwd, branch, repository)
          : Promise.reject(new Error("GitHub CLI unavailable")),
    },
    sendAgentEvent: (event: AgentWorktreeEvent) => {
      for (const window of BrowserWindow.getAllWindows()) {
        const wc = window.webContents;
        if (wc.isDestroyed()) continue;
        try {
          wc.send("workspace:agentEvent", event);
        } catch {
          /* A window may disappear between enumeration and send. */
        }
      }
    },
    audit: (entry) => worktreeAudit!(entry),
    worktreesRoot: (repoCwd) => managedWorktreesRoot(codaraHome(), repoCwd),
    now: () => new Date(),
    randomId: () => randomBytes(8).toString("hex"),
    worktreeSetup: agentWorktreeSetupRunner(),
    pretrustClaude: (path, workspaces) => pretrustClaudeFolder(path, { workspaces }),
  };
}

/** terminal.create's worktree option: null when absent, a message when malformed. */
function terminalWorktreeParam(value: unknown): { branch?: string; base?: string; purpose?: string } | null | string {
  if (value === undefined || value === null) return null;
  if (typeof value !== "object" || Array.isArray(value)) return "worktree must be an object: { branch?, base?, purpose? }";
  const out: { branch?: string; base?: string; purpose?: string } = {};
  for (const [key, field] of Object.entries(value as Record<string, unknown>)) {
    if (key !== "branch" && key !== "base" && key !== "purpose") return `worktree.${key} is not an option; use branch, base or purpose`;
    if (field === undefined || field === null) continue;
    if (typeof field !== "string") return `worktree.${key} must be a string`;
    if (field.trim()) out[key] = field.trim();
  }
  return out;
}

async function worktreeCaller(params: Record<string, unknown>, use?: "create" | "remove"): Promise<WorktreeCaller> {
  const rawRole = stringParam(params, "callerRole");
  const role: WorktreeCallerRole =
    rawRole && WORKTREE_CALLER_ROLES.has(rawRole as WorktreeCallerRole)
      ? (rawRole as WorktreeCallerRole)
      : "studio";
  const runId = stringParam(params, "runId") ?? undefined;
  // A run's manager speaks from a chat, not a pane; its workspace comes from
  // the run. Everyone else is placed by the pane the call came from.
  const paneId = runId ? undefined : (await resolveCallerPaneId(params)) ?? undefined;
  return {
    role,
    client: (stringParam(params, "callerClient") ?? "agent").slice(0, 40),
    ...(runId ? { runId } : {}),
    ...(paneId ? { paneId } : {}),
    ...(paneId && use ? { sessionKey: await liveAgentKey(paneId, use, params) } : {}),
  };
}

function optionalTypedParam(
  params: Record<string, unknown>,
  key: string,
  type: "string" | "boolean",
): string | null {
  const value = params[key];
  if (value === undefined || value === null || typeof value === type) return null;
  return `${key} must be a ${type}`;
}

async function handleWorktree(
  method: "worktree.create" | "worktree.list" | "worktree.remove" | "worktree.setup",
  params: Record<string, unknown>,
  id: JsonRpcId,
  authKind: AgentSocketAuth["kind"],
  res: ServerResponse,
): Promise<JsonRpcResponse> {
  const checks: Array<[string, "string" | "boolean"]> =
    method === "worktree.create"
      ? [
          ["branch", "string"],
          ["base", "string"],
          ["checkout", "boolean"],
          ["purpose", "string"],
          ["title", "string"],
          ["fetch", "boolean"],
          ["waitForSetup", "boolean"],
          ["workspace", "string"],
        ]
      : method === "worktree.list"
        ? [["checkMerge", "boolean"]]
        : method === "worktree.setup"
          ? [["workspaceId", "string"], ["path", "string"], ["wait", "boolean"]]
          : [
            ["workspaceId", "string"],
            ["path", "string"],
            ["target", "string"],
            ["deleteBranch", "boolean"],
            ["discardIgnoredFiles", "boolean"],
            ["dryRun", "boolean"],
            ["workspace", "string"],
          ];
  for (const [key, type] of checks) {
    const problem = optionalTypedParam(params, key, type);
    if (problem) return errorResponse(id, ERR_INVALID_PARAMS, problem);
  }
  const bool = (key: string): boolean | undefined =>
    typeof params[key] === "boolean" ? (params[key] as boolean) : undefined;
  const str = (key: string): string | undefined => stringParam(params, key) ?? undefined;
  try {
    const caller = await worktreeCaller(params, method === "worktree.create" ? "create" : undefined);
    const deps = worktreeDeps();
    if (method === "worktree.list") {
      return successResponse(id, await listAgentWorktrees(caller, { checkMerge: bool("checkMerge") }, deps));
    }
    if (method === "worktree.setup") {
      const num = (key: string): number | undefined =>
        typeof params[key] === "number" && Number.isFinite(params[key]) ? (params[key] as number) : undefined;
      for (const key of ["timeoutSeconds", "logLines"]) {
        if (params[key] !== undefined && params[key] !== null && num(key) === undefined) {
          return errorResponse(id, ERR_INVALID_PARAMS, `${key} must be a number`);
        }
      }
      const setupPath = str("path");
      if (str("workspaceId") && setupPath) {
        return errorResponse(id, ERR_INVALID_PARAMS, "pass at most one of workspaceId or path");
      }
      if (setupPath && !isAbsolute(setupPath)) return errorResponse(id, ERR_INVALID_PARAMS, "path must be absolute");
      return successResponse(
        id,
        await getAgentWorktreeSetup(
          caller,
          {
            workspaceId: str("workspaceId"),
            path: setupPath,
            wait: bool("wait"),
            timeoutSeconds: num("timeoutSeconds"),
            logLines: num("logLines"),
          },
          deps,
        ),
      );
    }
    // Another workspace's repository, under the same consent as a terminal
    // there; a worktree made this way records who asked, so its row shows
    // them. A folder inside a workspace of several repositories picks one.
    const placeIn = async (
      action: "worktree" | "worktree-remove",
    ): Promise<{ ok: true; caller: WorktreeCaller } | { ok: false; response: JsonRpcResponse }> => {
      const requested = str("workspace");
      if (!requested) return { ok: true, caller };
      const gate = await gateCaller(caller, deps, { mutation: true });
      if ("ok" in gate && gate.ok === false) return { ok: false, response: successResponse(id, gate) };
      const run = caller.runId ? await (await getRunStore()).getRun(caller.runId) : null;
      const placed = await authorizeWorkspaceTarget({
        params,
        id,
        authKind,
        res,
        requested,
        run,
        callerPaneId: caller.paneId ?? null,
        action,
      });
      if (!placed.ok) return placed;
      return {
        ok: true,
        caller: {
          ...caller,
          ...(placed.cross
            ? {
                workspaceId: placed.target.id,
                origin: { workspaceId: placed.cross.callerId, workspaceName: placed.cross.callerName },
              }
            : {}),
          ...(placed.folder ? { workspaceId: placed.target.id, repoFolder: placed.folder } : {}),
        },
      };
    };
    if (method === "worktree.create") {
      const placed = await placeIn("worktree");
      if (!placed.ok) return placed.response;
      const creator = placed.caller;
      return successResponse(
        id,
        await createAgentWorktree(
          creator,
          {
            branch: str("branch"),
            base: str("base"),
            checkout: bool("checkout"),
            purpose: str("purpose"),
            title: str("title"),
            fetch: bool("fetch"),
            waitForSetup: bool("waitForSetup"),
          },
          deps,
        ),
      );
    }
    const workspaceId = str("workspaceId");
    const path = str("path");
    if (Boolean(workspaceId) === Boolean(path)) {
      return errorResponse(id, ERR_INVALID_PARAMS, "pass exactly one of workspaceId or path");
    }
    if (path && !isAbsolute(path)) {
      return errorResponse(id, ERR_INVALID_PARAMS, "path must be absolute");
    }
    const placed = await placeIn("worktree-remove");
    if (!placed.ok) return placed.response;
    return successResponse(
      id,
      await removeAgentWorktree(
        placed.caller,
        {
          ...(workspaceId ? { workspaceId } : {}),
          ...(path ? { path } : {}),
          target: str("target"),
          deleteBranch: bool("deleteBranch"),
          discardIgnoredFiles: bool("discardIgnoredFiles"),
          dryRun: bool("dryRun"),
        },
        deps,
      ),
    );
  } catch (err) {
    return errorResponse(id, ERR_INTERNAL, err instanceof Error ? err.message : String(err));
  }
}

// A general cleanup asks for approval. Self-cleanup goes straight through
// the narrower worktree.remove checks, never falling back to a picker.
async function handleWorktreeCleanup(params: Record<string, unknown>, id: JsonRpcId, res: ServerResponse): Promise<JsonRpcResponse> {
  const action = params.action === undefined || params.action === null ? "scan" : params.action;
  if (action !== "scan" && action !== "remove" && action !== "mine") {
    return errorResponse(id, ERR_INVALID_PARAMS, "action must be scan, mine or remove");
  }
  if (params.dryRun !== undefined && (action !== "mine" || typeof params.dryRun !== "boolean")) {
    return errorResponse(id, ERR_INVALID_PARAMS, "dryRun is a boolean for mine only");
  }
  if (action === "mine" && (params.deleteRemoteBranch || params.deleteRemoteBranchFor || params.items ||
      params.deleteBranch || params.discardIgnoredFiles || params.target)) {
    return errorResponse(id, ERR_INVALID_PARAMS, "mine takes only paths and optional dryRun. It keeps all branches");
  }
  for (const [key, type] of [["checkMerge", "boolean"], ["deleteRemoteBranch", "boolean"], ["reason", "string"]] as const) {
    const problem = optionalTypedParam(params, key, type);
    if (problem) return errorResponse(id, ERR_INVALID_PARAMS, problem);
  }
  const staleDays = params.staleDays;
  if (staleDays !== undefined && staleDays !== null && (typeof staleDays !== "number" || !Number.isFinite(staleDays))) {
    return errorResponse(id, ERR_INVALID_PARAMS, "staleDays must be a number");
  }
  let items: Array<{ path: string; deleteRemoteBranch?: boolean }> = [];
  if (action !== "scan") {
    const raw = params.paths ?? params.items;
    if (!Array.isArray(raw) || raw.length === 0) {
      return errorResponse(id, ERR_INVALID_PARAMS, `${action} needs paths: the absolute worktree paths`);
    }
    if (action === "mine" && raw.length > 50) return errorResponse(id, ERR_INVALID_PARAMS, "mine takes up to 50 paths");
    for (const entry of raw) {
      if (action === "mine" && typeof entry !== "string") return errorResponse(id, ERR_INVALID_PARAMS, "mine needs absolute paths");
      const item =
        typeof entry === "string"
          ? { path: entry }
          : entry && typeof entry === "object" && typeof (entry as { path?: unknown }).path === "string"
            ? {
                path: (entry as { path: string }).path,
                ...(typeof (entry as { deleteRemoteBranch?: unknown }).deleteRemoteBranch === "boolean"
                  ? { deleteRemoteBranch: (entry as { deleteRemoteBranch: boolean }).deleteRemoteBranch }
                  : {}),
              }
            : null;
      if (!item || !isAbsolute(item.path)) return errorResponse(id, ERR_INVALID_PARAMS, "every path must be absolute");
      items.push(item);
    }
    const remoteFor = Array.isArray(params.deleteRemoteBranchFor)
      ? new Set(params.deleteRemoteBranchFor.filter((entry): entry is string => typeof entry === "string"))
      : null;
    if (remoteFor) {
      items = items.map((item) => (remoteFor.has(item.path) ? { ...item, deleteRemoteBranch: true } : item));
    }
    items = items.slice(0, 50);
  }
  try {
    const caller = await worktreeCaller(params, action === "mine" ? "remove" : undefined);
    const deps = worktreeDeps();
    if (action !== "scan") {
      const gate = await gateCaller(caller, deps, { mutation: true });
      if ("ok" in gate && gate.ok === false) return successResponse(id, gate);
    }
    const state = await loadState();
    if (action === "mine") {
      if (!caller.paneId || !caller.sessionKey || !await verifiedToolProcess(params, res)) {
        return errorResponse(id, ERR_FORBIDDEN, "self-cleanup requires a verified agent session");
      }
      const workspaceId = await paneWorkspaceId(caller.paneId);
      if (!state.workspaces.some((workspace) => workspace.id === workspaceId && !workspace.remote)) {
        return errorResponse(id, ERR_FORBIDDEN, "self-cleanup requires a local workspace");
      }
      const refusal = await agentSessionCallerRefusal(params, workspaceId, null, state);
      if (refusal) return errorResponse(id, ERR_FORBIDDEN, refusal.replace("start sessions", "clean up worktrees"));
      const results = [];
      for (const path of new Set(items.map((item) => item.path))) {
        if (clientGone(res)) break;
        results.push(await cleanupOwnWorktree(caller, path, params.dryRun === true, deps));
      }
      return successResponse(id, { results, note: "Branches kept. Leave skipped worktrees in place." });
    }
    let workspaceId: string | null = null;
    if (caller.runId) workspaceId = (await deps.getRun(caller.runId))?.workspaceId ?? null;
    else if (caller.paneId) workspaceId = await deps.paneWorkspaceId(caller.paneId).catch(() => null);
    const workspaceName = state.workspaces.find((workspace) => workspace.id === workspaceId)?.name ?? null;
    const { runAgentWorktreeCleanup } = await import("./worktree-cleanup");
    return successResponse(
      id,
      await runAgentWorktreeCleanup({
        action,
        checkMerge: params.checkMerge === true,
        ...(typeof staleDays === "number" ? { staleDays } : {}),
        items,
        deleteRemoteBranch: params.deleteRemoteBranch === true,
        ...(typeof params.reason === "string" ? { reason: params.reason } : {}),
        caller,
        agent: { client: caller.client, workspaceName },
      }),
    );
  } catch (err) {
    return errorResponse(id, ERR_INTERNAL, err instanceof Error ? err.message : String(err));
  }
}

async function resolveCliRun(runIdOrPrefix: string): Promise<RunState | null> {
  const runStore = await getRunStore();
  const exact = await runStore.getRun(runIdOrPrefix);
  if (exact) return exact;
  const matches = (await runStore.listRuns()).filter((run) => run.id.startsWith(runIdOrPrefix));
  return matches.length === 1 ? matches[0] : null;
}

// Public headless Cora lifecycle used by cli/cora.cjs. Unlike orchestrator.*,
// these methods represent the human at the top of a chat: create starts a real
// managed run, send appends a user turn (or answers the current question), and
// wait blocks without consuming manager tokens until the run needs attention.
async function handleCoraProfiles(
  method: string,
  params: Record<string, unknown>,
  id: JsonRpcId,
): Promise<JsonRpcResponse> {
  try {
    if (method === "profiles.list") {
      return successResponse(id, { profiles: listCoraProfiles() });
    }
    if (method === "profiles.create") {
      const name = stringParam(params, "name")?.trim();
      if (!name) return errorResponse(id, ERR_INVALID_PARAMS, "name is required");
      const profile = await createCoraProfile({
        name,
        description: stringParam(params, "description") ?? undefined,
        instructions: stringParam(params, "instructions") ?? undefined,
      });
      return successResponse(id, { profile, profiles: listCoraProfiles() });
    }
    const reference = stringParam(params, "profile")?.trim();
    if (!reference) return errorResponse(id, ERR_INVALID_PARAMS, "profile is required");
    const profile = await setDefaultCoraProfile(reference);
    return successResponse(id, { profile, profiles: listCoraProfiles() });
  } catch (err) {
    return errorResponse(id, ERR_INVALID_PARAMS, err instanceof Error ? err.message : String(err));
  }
}

/** Small user-owned settings surface for the interactive terminal chat. */
async function handleCliChatSettings(
  method: string,
  params: Record<string, unknown>,
  id: JsonRpcId,
): Promise<JsonRpcResponse> {
  try {
    if (method === "models.list") {
      const { inspectUnifiedPiModelCatalog } = await import("./orchestration/worker-model-catalog");
      return successResponse(id, { models: await inspectUnifiedPiModelCatalog(false) });
    }

    const runIdOrPrefix = stringParam(params, "runId")?.trim();
    if (!runIdOrPrefix) return errorResponse(id, ERR_INVALID_PARAMS, "runId is required");
    const run = await resolveCliRun(runIdOrPrefix);
    if (!run) {
      return errorResponse(
        id,
        ERR_INVALID_PARAMS,
        `Run not found or prefix is ambiguous: ${runIdOrPrefix}`,
      );
    }

    const runStore = await getRunStore();
    if (method === "chat.delete") {
      await runStore.deleteRun(run.id);
      return successResponse(id, { ok: true, runId: run.id });
    }
    if (method === "chat.rename") {
      const title = stringParam(params, "title")?.trim();
      if (!title) return errorResponse(id, ERR_INVALID_PARAMS, "title is required");
      return successResponse(id, {
        run: await runStore.renameRun({ runId: run.id, title: title.slice(0, 200) }),
      });
    }
    if (method === "chat.compact") {
      return successResponse(id, { run: await runStore.compactConversation(run.id) });
    }

    const model = stringParam(params, "model")?.trim();
    const effort = enumParam(params, "effort", CLI_CHAT_EFFORTS);
    if (effort === null) {
      return errorResponse(
        id,
        ERR_INVALID_PARAMS,
        "effort must be minimal, low, medium, high, xhigh, or max",
      );
    }
    if (!model && effort === undefined) {
      return errorResponse(id, ERR_INVALID_PARAMS, "model or effort is required");
    }
    return successResponse(id, {
      run: await runStore.updateChatBackend({
        runId: run.id,
        ...(model ? { chatModel: model } : {}),
        ...(effort ? { chatEffort: effort } : {}),
      }),
    });
  } catch (err) {
    return errorResponse(id, ERR_INVALID_PARAMS, err instanceof Error ? err.message : String(err));
  }
}

async function handleChatCreate(
  params: Record<string, unknown>,
  id: JsonRpcId,
): Promise<JsonRpcResponse> {
  const rawCwd = stringParam(params, "cwd");
  if (!rawCwd) return errorResponse(id, ERR_INVALID_PARAMS, "cwd is required");
  const rawPrompt = stringParam(params, "prompt");
  if (!rawPrompt) return errorResponse(id, ERR_INVALID_PARAMS, "prompt is required");

  const backend = enumParam(params, "backend", CLI_CHAT_BACKENDS);
  if (backend === null) {
    return errorResponse(id, ERR_INVALID_PARAMS, "backend must be pi");
  }
  const mode = enumParam(params, "mode", CLI_CHAT_MODES);
  if (mode === null) {
    return errorResponse(id, ERR_INVALID_PARAMS, "mode must be auto");
  }
  const effort = enumParam(params, "effort", CLI_CHAT_EFFORTS);
  if (effort === null) {
    return errorResponse(
      id,
      ERR_INVALID_PARAMS,
      "effort must be minimal, low, medium, high, xhigh, or max",
    );
  }
  const executionStrategy = enumParam(params, "execution", CLI_EXECUTION_STRATEGIES);
  if (executionStrategy === null) {
    return errorResponse(id, ERR_INVALID_PARAMS, "execution must be auto, direct, or managed");
  }
  let coraProfileId: string;
  try {
    coraProfileId = resolveCoraProfile(stringParam(params, "coraProfile")).id;
  } catch (err) {
    return errorResponse(id, ERR_INVALID_PARAMS, err instanceof Error ? err.message : String(err));
  }
  let binding: { workspace: Workspace; created: boolean };
  try {
    binding = await ensureCliWorkspace(rawCwd, stringParam(params, "workspaceName") ?? undefined);
  } catch (err) {
    return errorResponse(
      id,
      ERR_INVALID_PARAMS,
      err instanceof Error ? err.message : String(err),
    );
  }

  // Visible Claude/Codex worker panes are owned by the renderer workspace
  // store. A run left in a background workspace can create task envelopes, but
  // the renderer correctly refuses to put their PTYs in the currently active
  // project's tab store, so activate the workspace for any mode that can spawn
  // workers.
  if (effectiveChatMode(mode) === "auto") {
    await activateCliWorkspace(binding.workspace.id);
  }

  const prompt = rawPrompt.slice(0, CHAT_APPEND_MAX_CHARS);
  const title = stringParam(params, "title")?.trim();
  const model = stringParam(params, "model")?.trim();
  const runStore = await getRunStore();
  try {
    const run = await runStore.startAutopilot({
      workspaceId: binding.workspace.id,
      workspaceName: binding.workspace.name,
      cwd: binding.workspace.cwd,
      coraProfileId,
      title,
      initialUserNote: prompt,
      initialUserNoteClientMessageId: `cli-${randomBytes(8).toString("hex")}`,
      chatBackend: backend,
      chatModel: model,
      chatMode: mode,
      chatEffort: effort,
      executionStrategy,
    });
    return successResponse(id, {
      run,
      workspace: binding.workspace,
      workspaceCreated: binding.created,
      truncated: prompt.length < rawPrompt.length,
    });
  } catch (err) {
    return errorResponse(id, ERR_INTERNAL, err instanceof Error ? err.message : String(err));
  }
}

async function handleAnthropicRenew(
  params: Record<string, unknown>,
  id: JsonRpcId,
): Promise<JsonRpcResponse> {
  const accountProfileId = stringParam(params, "accountProfileId");
  const refreshToken = typeof params.refreshToken === "string" ? params.refreshToken : "";
  if (!accountProfileId) {
    return errorResponse(id, ERR_INVALID_PARAMS, "accountProfileId is required");
  }
  try {
    const { renewCoraAnthropicLogin } = await import("./orchestration/unified-account-migration");
    const tokens = await renewCoraAnthropicLogin(accountProfileId, refreshToken, {
      provePossession: true,
    });
    return successResponse(id, {
      access: tokens.access,
      refresh: tokens.refresh,
      expires: tokens.expires,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message.split("\n")[0] : String(err);
    return errorResponse(id, ERR_INTERNAL, `The Claude login could not be renewed: ${message}`);
  }
}

async function handleAccountsList(id: JsonRpcId): Promise<JsonRpcResponse> {
  try {
    const [
      { inspectPiAccountProfileAuthStore },
      { inspectCachedPiSubscriptionUsageProfiles },
      { projectRemoteSubscriptionProfiles },
    ] = await Promise.all([
      import("./orchestration/pi-account-auth-store"),
      import("./orchestration/pi-subscription-usage"),
      import("./remote-access/subscription-profile-projection"),
    ]);
    const { terminalStatusesByProvider } = await import("./orchestration/unified-account-registry");
    const [inspection, terminals] = await Promise.all([
      inspectPiAccountProfileAuthStore(),
      terminalStatusesByProvider(),
    ]);
    const cachedUsage = inspectCachedPiSubscriptionUsageProfiles();
    const projected = projectRemoteSubscriptionProfiles(
      { ...inspection, terminals },
      cachedUsage,
    );
    const windowsByProfile = new Map(
      cachedUsage.map((usage) => [
        usage.profileId,
        (usage.windows ?? []).map((window) => ({
          label: window.label,
          remainingPercent: window.remainingPercent,
          resetsIn: window.resetsIn ?? null,
        })),
      ]),
    );
    return successResponse(id, {
      accounts: projected.map((profile) => ({
        id: profile.id,
        provider: profile.provider,
        label: profile.label,
        status: profile.status,
        isDefault: profile.isDefault,
        remainingPercent: profile.usage?.remainingPercent ?? null,
        // Every quota clock the provider reported (Anthropic has three:
        // 5-hour, 7-day, and the Fable-specific 7-day), so clients can show
        // more than the collapsed number above.
        windows: windowsByProfile.get(profile.id) ?? [],
      })),
    });
  } catch (err) {
    return errorResponse(id, ERR_INTERNAL, err instanceof Error ? err.message : String(err));
  }
}

const CLI_AUTH_SESSION_TTL_MS = 15 * 60_000;
const CLI_AUTH_EVENT_LIMIT = 96;

interface CliSubscriptionAuthSession {
  id: string;
  owner: {
    id: string;
    emit(event: PiSubscriptionAuthEvent): void;
  };
  requestId: string | null;
  events: PiSubscriptionAuthEvent[];
  done: boolean;
  touchedAt: number;
}

const cliSubscriptionAuthSessions = new Map<string, CliSubscriptionAuthSession>();

function enqueueCliSubscriptionAuthEvent(
  session: CliSubscriptionAuthSession,
  event: PiSubscriptionAuthEvent,
): void {
  if (session.events.length >= CLI_AUTH_EVENT_LIMIT) {
    const disposable = session.events.findIndex((entry) => entry.type === "progress");
    session.events.splice(disposable >= 0 ? disposable : 0, 1);
  }
  session.events.push(event);
  session.touchedAt = Date.now();
  if (event.type === "completed" || event.type === "failed" || event.type === "cancelled") {
    session.done = true;
  }
}

async function pruneCliSubscriptionAuthSessions(): Promise<void> {
  const now = Date.now();
  const expired = [...cliSubscriptionAuthSessions.values()].filter(
    (session) => now - session.touchedAt > CLI_AUTH_SESSION_TTL_MS,
  );
  if (expired.length === 0) return;
  const { cancelPiSubscriptionLoginForOwner } = await import(
    "./orchestration/pi-subscription-auth"
  );
  for (const session of expired) {
    cliSubscriptionAuthSessions.delete(session.id);
    if (session.requestId && !session.done) {
      cancelPiSubscriptionLoginForOwner(session.requestId, session.owner);
    }
  }
}

function requireCliSubscriptionAuthSession(
  params: Record<string, unknown>,
): CliSubscriptionAuthSession {
  const sessionId = stringParam(params, "sessionId");
  const session = sessionId ? cliSubscriptionAuthSessions.get(sessionId) : undefined;
  if (!session) throw new Error("This Cora account sign-in is no longer active");
  session.touchedAt = Date.now();
  return session;
}

async function assertPiAccountProfileCanBeDeleted(profileId: string): Promise<void> {
  try {
    const runs = await (await getRunStore()).listRuns();
    assertPiAccountProfileIsNotActiveInRuns(runs, profileId);
  } catch (error) {
    if (error instanceof Error && error.message === PI_ACCOUNT_IN_USE_MESSAGE) throw error;
    throw new Error(
      "Codara could not verify whether this account is used by an active run. The account was not deleted.",
    );
  }
}

async function handleSubscriptionAccounts(
  method: string,
  params: Record<string, unknown>,
  id: JsonRpcId,
): Promise<JsonRpcResponse> {
  await pruneCliSubscriptionAuthSessions();
  const [auth, { unifiedAccountsReady }, { unifiedAccountsFor }] = await Promise.all([
    import("./orchestration/pi-subscription-auth"),
    import("./orchestration/unified-account-migration"),
    import("./orchestration/unified-account-registry"),
  ]);
  await unifiedAccountsReady();

  if (method === "accounts.login.start") {
    const provider = stringParam(params, "provider");
    if (!isPiSubscriptionProvider(provider)) {
      return errorResponse(id, ERR_INVALID_PARAMS, "provider must be anthropic, openai-codex, or xai");
    }
    const label = stringParam(params, "label");
    const profileId = stringParam(params, "profileId");
    const sessionId = randomBytes(24).toString("hex");
    const session: CliSubscriptionAuthSession = {
      id: sessionId,
      owner: undefined as unknown as CliSubscriptionAuthSession["owner"],
      requestId: null,
      events: [],
      done: false,
      touchedAt: Date.now(),
    };
    session.owner = {
      id: `cora-cli:${sessionId}`,
      emit: (event) => enqueueCliSubscriptionAuthEvent(session, event),
    };
    cliSubscriptionAuthSessions.set(sessionId, session);
    try {
      const request = await auth.startPiSubscriptionProfileLoginForOwner(
        {
          provider,
          ...(profileId ? { profileId } : {}),
          ...(label ? { label } : {}),
          ...(params.makeDefault === true ? { makeDefault: true } : {}),
        },
        session.owner,
      );
      session.requestId = request.requestId;
      return successResponse(id, { sessionId, ...request });
    } catch (error) {
      cliSubscriptionAuthSessions.delete(sessionId);
      throw error;
    }
  }

  if (method === "accounts.login.poll") {
    const session = requireCliSubscriptionAuthSession(params);
    const events = session.events.splice(0);
    const done = session.done;
    if (done && session.events.length === 0) cliSubscriptionAuthSessions.delete(session.id);
    return successResponse(id, { events, done });
  }

  if (method === "accounts.login.respond") {
    const session = requireCliSubscriptionAuthSession(params);
    const promptId = stringParam(params, "promptId");
    if (!session.requestId || !promptId) {
      return errorResponse(id, ERR_INVALID_PARAMS, "promptId is required");
    }
    const value = typeof params.value === "string" ? params.value : "";
    auth.answerPiSubscriptionPromptForOwner(
      { requestId: session.requestId, promptId, value },
      session.owner,
    );
    return successResponse(id, { ok: true });
  }

  if (method === "accounts.login.cancel") {
    const session = requireCliSubscriptionAuthSession(params);
    if (session.requestId) {
      auth.cancelPiSubscriptionLoginForOwner(session.requestId, session.owner);
    }
    return successResponse(id, { ok: true });
  }

  const profileId = stringParam(params, "profileId");
  if (!profileId) return errorResponse(id, ERR_INVALID_PARAMS, "profileId is required");

  if (method === "accounts.rename") {
    const label = stringParam(params, "label");
    if (!label) return errorResponse(id, ERR_INVALID_PARAMS, "label is required");
    const profile = await auth.renamePiAccountProfile(profileId, label);
    const overview = await auth.refreshPiSubscriptionsAfterMetadataChange(profile.provider);
    return successResponse(id, { profile, overview });
  }

  if (method === "accounts.use") {
    const provider = stringParam(params, "provider");
    if (!isPiSubscriptionProvider(provider)) {
      return errorResponse(id, ERR_INVALID_PARAMS, "provider must be anthropic, openai-codex, or xai");
    }
    // One switch for both halves; nothing closes. "system" puts new
    // sessions back on the CLI's own login.
    if (profileId === "system") {
      await unifiedAccountsFor(provider).useSystemLogin();
    } else {
      await unifiedAccountsFor(provider).useAccount(profileId);
    }
    broadcastNativeCliAccountsChangedFromSocket();
    const overview = await auth.refreshPiSubscriptionsAfterMetadataChange(provider);
    return successResponse(id, {
      account: overview.profiles?.find((profile) => profile.id === profileId) ?? null,
      overview,
    });
  }

  if (method === "accounts.remove") {
    const ownershipGuard = async (profile: { id: string }): Promise<boolean> => {
      await assertPiAccountProfileCanBeDeleted(profile.id);
      return false;
    };
    const current = (await auth.inspectPiSubscriptions()).profiles?.find(
      (profile) => profile.id === profileId,
    );
    if (!current) return errorResponse(id, ERR_INVALID_PARAMS, "account not found");
    await unifiedAccountsFor(current.provider).deleteAccount(profileId, { ownershipGuard });
    broadcastNativeCliAccountsChangedFromSocket();
    const overview = await auth.refreshPiSubscriptionsAfterMetadataChange(current.provider);
    return successResponse(id, { removed: profileId, overview });
  }

  return errorResponse(id, ERR_METHOD_NOT_FOUND, `unknown method: ${method}`);
}

function broadcastNativeCliAccountsChangedFromSocket(): void {
  for (const window of BrowserWindow.getAllWindows()) {
    if (!window.isDestroyed()) window.webContents.send("native-cli-accounts:changed");
  }
}

function nativeRuntimeParam(params: Record<string, unknown>): "claude" | "codex" | "grok" {
  const runtime = stringParam(params, "runtime");
  if (!isAgentRuntimeKind(runtime)) {
    throw new TypeError("runtime must be claude, codex, or grok");
  }
  return runtime;
}

async function handleNativeAccounts(
  method: string,
  params: Record<string, unknown>,
  id: JsonRpcId,
): Promise<JsonRpcResponse> {
  const [
    { nativeCliAccounts, NativeCliAccountError },
    { unifiedAccountsReady },
    { providerForRuntime, unifiedAccountsFor },
  ] = await Promise.all([
    import("./orchestration/native-cli-accounts"),
    import("./orchestration/unified-account-migration"),
    import("./orchestration/unified-account-registry"),
  ]);
  await unifiedAccountsReady();
  if (method === "nativeAccounts.list") {
    const runtimeValue = stringParam(params, "runtime");
    const runtime = runtimeValue && isAgentRuntimeKind(runtimeValue) ? runtimeValue : undefined;
    if (runtimeValue && !runtime) {
      return errorResponse(id, ERR_INVALID_PARAMS, "runtime must be claude, codex, or grok");
    }
    const inspection = await nativeCliAccounts.inspect(runtime);
    return successResponse(id, {
      runtimes: inspection.runtimes.map((group) => ({
        runtime: group.runtime,
        defaultProfileId: group.defaultProfileId,
        profiles: group.profiles.map((profile) => ({
          runtime: profile.runtime,
          id: profile.id,
          label: profile.label,
          managed: profile.managed,
          isDefault: profile.isDefault,
          connected: profile.connected,
          inUse: profile.inUse,
          status: profile.status,
        })),
      })),
    });
  }

  const runtime = nativeRuntimeParam(params);
  if (
    method === "nativeAccounts.add" ||
    method === "nativeAccounts.login" ||
    method === "nativeAccounts.use" ||
    method === "nativeAccounts.logout"
  ) {
    // A CLI profile is one half of an account: sign in once with
    // accounts.login.start and switch with accounts.use; both halves follow.
    const unified = new NativeCliAccountError("NATIVE_CLI_ACCOUNT_UNIFIED", { runtime });
    return errorResponse(
      id,
      ERR_INVALID_PARAMS,
      `${unified.message}. Use accounts.login.start to sign in and accounts.use to switch.`,
    );
  }

  const profileId = stringParam(params, "profileId");
  if (!profileId) return errorResponse(id, ERR_INVALID_PARAMS, "profileId is required");

  if (method === "nativeAccounts.rename") {
    const label = stringParam(params, "label");
    if (!label) return errorResponse(id, ERR_INVALID_PARAMS, "label is required");
    const result = await nativeCliAccounts.rename({ runtime, profileId, label });
    broadcastNativeCliAccountsChangedFromSocket();
    return successResponse(id, result);
  }

  if (method === "nativeAccounts.remove") {
    // Only a terminal-only half (a managed profile no account links) can be
    // removed here; a paired one goes with accounts.remove.
    const { deleted } = await unifiedAccountsFor(providerForRuntime(runtime)).deleteTerminalOnlyProfile(
      profileId,
    );
    broadcastNativeCliAccountsChangedFromSocket();
    return successResponse(id, { runtime, profileId, deleted });
  }

  return errorResponse(id, ERR_METHOD_NOT_FOUND, `unknown method: ${method}`);
}

async function handleChatSend(
  params: Record<string, unknown>,
  id: JsonRpcId,
): Promise<JsonRpcResponse> {
  const runIdOrPrefix = stringParam(params, "runId");
  if (!runIdOrPrefix) return errorResponse(id, ERR_INVALID_PARAMS, "runId is required");
  const rawContent = stringParam(params, "content");
  if (!rawContent) return errorResponse(id, ERR_INVALID_PARAMS, "content is required");
  const run = await resolveCliRun(runIdOrPrefix);
  if (!run) return errorResponse(id, ERR_INVALID_PARAMS, `Run not found or prefix is ambiguous: ${runIdOrPrefix}`);

  const content = rawContent.slice(0, CHAT_APPEND_MAX_CHARS);
  const runStore = await getRunStore();
  try {
    const questionMessageId = run.blockedOn?.questionMessageId;
    const updated = questionMessageId
      ? await runStore.answerRunQuestion({
          runId: run.id,
          questionMessageId,
          clientMessageId: `cli-${randomBytes(8).toString("hex")}`,
          message: content,
        })
      : await runStore.addRunMessage({
          runId: run.id,
          clientMessageId: `cli-${randomBytes(8).toString("hex")}`,
          author: "user",
          kind: "note",
          message: content,
        });
    return successResponse(id, {
      run: updated,
      answeredQuestion: Boolean(questionMessageId),
      truncated: content.length < rawContent.length,
    });
  } catch (err) {
    return errorResponse(id, ERR_INTERNAL, err instanceof Error ? err.message : String(err));
  }
}

async function handleChatWait(
  params: Record<string, unknown>,
  id: JsonRpcId,
  res: ServerResponse,
): Promise<JsonRpcResponse> {
  const runIdOrPrefix = stringParam(params, "runId");
  if (!runIdOrPrefix) return errorResponse(id, ERR_INVALID_PARAMS, "runId is required");
  const requestedTimeout = optionalNumberParam(params, "timeoutMs");
  const timeoutMs = Math.max(0, Math.min(requestedTimeout ?? 20 * 60_000, 60 * 60_000));
  const deadline = Date.now() + timeoutMs;
  let run = await resolveCliRun(runIdOrPrefix);
  if (!run) return errorResponse(id, ERR_INVALID_PARAMS, `Run not found or prefix is ambiguous: ${runIdOrPrefix}`);

  while (!CLI_WAIT_STOP_STATUSES.has(run.status) && Date.now() < deadline) {
    if (res.destroyed) {
      return errorResponse(id, ERR_INTERNAL, "client disconnected while waiting");
    }
    await new Promise((resolveWait) => setTimeout(resolveWait, 500));
    const fresh = await (await getRunStore()).getRun(run.id);
    if (!fresh) return errorResponse(id, ERR_INVALID_PARAMS, `Run disappeared while waiting: ${run.id}`);
    run = fresh;
  }
  return successResponse(id, {
    run,
    timedOut: !CLI_WAIT_STOP_STATUSES.has(run.status),
    needsAttention: run.status === "blocked" || run.status === "paused",
  });
}

// Cap on events per chat.events response. A large backlog pages: the response
// carries hasMore=true so the client re-polls with the advanced cursor and
// drains the remainder before honoring a terminal status.
const CHAT_EVENTS_MAX_BATCH = 500;
const CHAT_EVENTS_DEFAULT_WAIT_MS = 25_000;
// Kept under a minute so the long poll returns well before any socket idle
// policy could sever it mid-response; the client simply re-polls.
const CHAT_EVENTS_MAX_WAIT_MS = 55_000;

// Cursor-based long-poll over a run's event journal - the CLI's substitute for
// the renderer's live push channel (mirrors daemon-host's subscribeDaemonEvents
// seam, but over the wire). Without afterSequence it answers immediately with
// the current cursor ("follow from now" bootstrap); with one it returns journal
// events past the cursor, long-polling up to waitMs when already caught up.
// Streams everything the journal carries: chat.assistant_block deltas,
// chat.tool_use/tool_result, step.* transitions, worker_attempt.* status.
async function handleChatEvents(
  params: Record<string, unknown>,
  id: JsonRpcId,
  res: ServerResponse,
): Promise<JsonRpcResponse> {
  const runIdOrPrefix = stringParam(params, "runId");
  if (!runIdOrPrefix) return errorResponse(id, ERR_INVALID_PARAMS, "runId is required");
  const run = await resolveCliRun(runIdOrPrefix);
  if (!run) {
    return errorResponse(
      id,
      ERR_INVALID_PARAMS,
      `Run not found or prefix is ambiguous: ${runIdOrPrefix}`,
    );
  }
  const afterSequence = optionalNumberParam(params, "afterSequence");
  const waitMs = Math.max(
    0,
    Math.min(
      optionalNumberParam(params, "waitMs") ?? CHAT_EVENTS_DEFAULT_WAIT_MS,
      CHAT_EVENTS_MAX_WAIT_MS,
    ),
  );

  // Subscribe before reading the journal so an event landing between the read
  // and the wait loop arrives via the live feed instead of being lost until
  // the client's next poll.
  const live: SparkEvent[] = [];
  const unsubscribe = subscribeToEvents((event) => {
    if (event.runId === run.id) live.push(event);
  });
  try {
    const journal = await listEvents(run.id);
    const highWater = journal.reduce((max, event) => Math.max(max, event.sequence ?? 0), 0);
    if (afterSequence === null) {
      return successResponse(id, { runId: run.id, cursor: highWater, events: [], status: run.status });
    }

    const events = journal.filter((event) => (event.sequence ?? 0) > afterSequence);
    if (events.length === 0 && waitMs > 0) {
      const deadline = Date.now() + waitMs;
      while (live.length === 0 && Date.now() < deadline && !res.destroyed) {
        await new Promise((resolveWait) => setTimeout(resolveWait, 250));
      }
      const seen = new Set(events.map((event) => event.id));
      for (const event of live) {
        if ((event.sequence ?? 0) > afterSequence && !seen.has(event.id)) events.push(event);
      }
      events.sort((a, b) => (a.sequence ?? 0) - (b.sequence ?? 0));
    }

    const batch = events.slice(0, CHAT_EVENTS_MAX_BATCH);
    const cursor = batch.length > 0 ? (batch[batch.length - 1].sequence ?? afterSequence) : afterSequence;
    const fresh = await (await getRunStore()).getRun(run.id);
    return successResponse(id, {
      runId: run.id,
      cursor,
      events: batch,
      // Truncation signal: the journal held more events past the cursor than
      // this batch carries. Clients must keep draining before treating a
      // terminal status as the end of the stream, or the transcript tail is
      // silently dropped.
      hasMore: events.length > batch.length,
      status: (fresh ?? run).status,
    });
  } finally {
    unsubscribe();
  }
}

async function handleChatCancel(
  params: Record<string, unknown>,
  id: JsonRpcId,
): Promise<JsonRpcResponse> {
  const runIdOrPrefix = stringParam(params, "runId");
  if (!runIdOrPrefix) return errorResponse(id, ERR_INVALID_PARAMS, "runId is required");
  const run = await resolveCliRun(runIdOrPrefix);
  if (!run) {
    return errorResponse(
      id,
      ERR_INVALID_PARAMS,
      `Run not found or prefix is ambiguous: ${runIdOrPrefix}`,
    );
  }
  const reason = stringParam(params, "reason")?.slice(0, CHAT_APPEND_MAX_CHARS);
  try {
    const updated = await (await getRunStore()).cancelRun({ runId: run.id, reason });
    return successResponse(id, { run: updated });
  } catch (err) {
    return errorResponse(id, ERR_INTERNAL, err instanceof Error ? err.message : String(err));
  }
}

type PublicManagerTurnResumeOutcome =
  | "accepted"
  | "already-resuming"
  | "stale"
  | "account-unavailable"
  | "account-incompatible";

const CHAT_RESUME_REASON_MAX_CHARS = 320;

function publicManagerTurnResumeReason(
  outcome: PublicManagerTurnResumeOutcome,
  context?: "automation" | "missing-recovery",
): string | undefined {
  const reason =
    context === "automation"
      ? "Automation runs do not have resumable Cora manager turns."
      : context === "missing-recovery"
        ? "No current parked Cora manager turn is available to resume."
        : outcome === "stale"
          ? "The parked Cora manager turn is no longer resumable."
          : outcome === "account-unavailable"
            ? "The selected subscription account is unavailable or needs to be reconnected."
            : outcome === "account-incompatible"
              ? "The selected subscription account is incompatible with this manager turn."
              : undefined;
  return reason
    ? stripVTControlCharacters(reason).replace(/[\r\n\t]+/g, " ").slice(0, CHAT_RESUME_REASON_MAX_CHARS)
    : undefined;
}

/**
 * User-owned recovery for the exact durable manager turn currently parked on
 * a Cora conversation. Account selection is intentionally passed into the
 * same run-store claim; changing the account in a preceding mutation would
 * leave the conversation switched even if another caller won the recovery.
 */
async function handleChatResume(
  params: Record<string, unknown>,
  id: JsonRpcId,
): Promise<JsonRpcResponse> {
  const runIdOrPrefix = stringParam(params, "runId");
  if (!runIdOrPrefix) {
    return errorResponse(id, ERR_INVALID_PARAMS, "runId is required");
  }

  let profileId: string | undefined;
  try {
    profileId = normalizePiAccountProfileId(
      stringParam(params, "profileId"),
      "profileId",
    );
  } catch (err) {
    return errorResponse(
      id,
      ERR_INVALID_PARAMS,
      err instanceof Error ? err.message : String(err),
    );
  }

  const run = await resolveCliRun(runIdOrPrefix);
  if (!run) {
    return errorResponse(
      id,
      ERR_INVALID_PARAMS,
      `Run not found or prefix is ambiguous: ${runIdOrPrefix}`,
    );
  }

  if (run.automationId || run.chatMode === "automation") {
    const outcome: PublicManagerTurnResumeOutcome = "stale";
    return successResponse(id, {
      runId: run.id,
      recoveryId: null,
      outcome,
      reason: publicManagerTurnResumeReason(outcome, "automation"),
    });
  }

  const recovery = run.managerTurnRecovery;
  if (!recovery) {
    const outcome: PublicManagerTurnResumeOutcome = "stale";
    return successResponse(id, {
      runId: run.id,
      recoveryId: null,
      outcome,
      reason: publicManagerTurnResumeReason(outcome, "missing-recovery"),
    });
  }

  try {
    const result = await (await getRunStore()).resumeManagerTurnRecovery({
      runId: run.id,
      recoveryId: recovery.id,
      ...(profileId
        ? { account: { kind: "subscription" as const, profileId } }
        : {}),
    });
    const reason = publicManagerTurnResumeReason(result.outcome);
    return successResponse(id, {
      runId: result.run.id,
      recoveryId: recovery.id,
      outcome: result.outcome,
      ...(reason ? { reason } : {}),
    });
  } catch {
    return errorResponse(
      id,
      ERR_INTERNAL,
      "Could not claim the parked Cora manager turn.",
    );
  }
}

// ── app.* - dev/test surface for the `cora` CLI (cli/cora.cjs) ──────────────
//
// These drive the APP ITSELF (main window pixels, renderer JS, preferences,
// the notify pipeline) rather than a preview tab, so a feature can be
// exercised and observed from a terminal without a Playwright harness.
// Everything except app.info is dev-gated: always available in unpackaged
// builds (npm run dev / npm start), and in packaged builds only when
// CODARA_DEV_TOOLS=1 - a shipped app's socket must not let another local
// process screenshot the user's terminals or rewrite their preferences.

function devToolsEnabled(): boolean {
  return !app.isPackaged || process.env.CODARA_DEV_TOOLS === "1";
}

function requireDevTools(id: JsonRpcId): JsonRpcResponse | null {
  if (devToolsEnabled()) return null;
  return errorResponse(
    id,
    ERR_FORBIDDEN,
    "app.* dev tools are disabled in packaged builds (launch with CODARA_DEV_TOOLS=1 to enable)",
  );
}

// The app window first, never a popup a page in the in-app browser opened.
function pickAppWindow(): BrowserWindow | null {
  const main = getTrustedMainWindow();
  if (main && !main.webContents.isDestroyed()) return main;
  const focused = BrowserWindow.getFocusedWindow();
  if (focused && !focused.webContents.isDestroyed()) return focused;
  return BrowserWindow.getAllWindows().find((w) => !w.webContents.isDestroyed()) ?? null;
}

function handleAppInfo(id: JsonRpcId): JsonRpcResponse {
  return successResponse(id, {
    name: app.getName(),
    version: app.getVersion(),
    packaged: app.isPackaged,
    devTools: devToolsEnabled(),
    pid: process.pid,
    platform: process.platform,
    electron: process.versions.electron,
    chrome: process.versions.chrome,
    node: process.versions.node,
    homeDir: codaraHome(),
    uptimeSec: Math.round(process.uptime()),
    windows: BrowserWindow.getAllWindows()
      .filter((w) => !w.webContents.isDestroyed())
      .map((w) => ({ id: w.id, title: w.getTitle(), focused: w.isFocused(), bounds: w.getBounds() })),
  });
}

async function handleAppScreenshot(id: JsonRpcId): Promise<JsonRpcResponse> {
  const gated = requireDevTools(id);
  if (gated) return gated;
  const win = pickAppWindow();
  if (!win) return errorResponse(id, ERR_INTERNAL, "no live app window to capture");
  const image = await win.webContents.capturePage();
  const { width, height } = image.getSize();
  // Same result shape as preview.screenshot so clients share one image path.
  return successResponse(id, {
    width,
    height,
    dataUrl: `data:image/png;base64,${image.toPNG().toString("base64")}`,
  });
}

const APP_EVALUATE_DEFAULT_TIMEOUT_MS = 15_000;
const APP_EVALUATE_MAX_TIMEOUT_MS = 60_000;

async function handleAppEvaluate(
  params: Record<string, unknown>,
  id: JsonRpcId,
): Promise<JsonRpcResponse> {
  const gated = requireDevTools(id);
  if (gated) return gated;
  const code = stringParam(params, "code");
  if (!code) return errorResponse(id, ERR_INVALID_PARAMS, "code is required");
  const win = pickAppWindow();
  if (!win) return errorResponse(id, ERR_INTERNAL, "no live app window");
  const requested = optionalNumberParam(params, "timeout_ms");
  const timeoutMs =
    requested === null
      ? APP_EVALUATE_DEFAULT_TIMEOUT_MS
      : Math.max(100, Math.min(requested | 0, APP_EVALUATE_MAX_TIMEOUT_MS));
  let timer: NodeJS.Timeout | undefined;
  try {
    // executeJavaScript resolves with structured-clonable values only; DOM
    // nodes/functions reject inside Electron before reaching us. The race
    // guards against user code that never settles (e.g. a pending promise).
    const value = await Promise.race([
      win.webContents.executeJavaScript(code, true),
      new Promise<never>((_, rejectTimeout) => {
        timer = setTimeout(
          () => rejectTimeout(new Error(`app.evaluate timed out after ${timeoutMs}ms`)),
          timeoutMs,
        );
      }),
    ]);
    return successResponse(id, { value: value === undefined ? null : (value as unknown) });
  } finally {
    clearTimeout(timer);
  }
}

const NOTIFY_KINDS: ReadonlySet<string> = new Set<NotifyKind>([
  "run.blocked",
  "run.complete",
  "run.failed",
  "terminal.agent.needs-input",
  "terminal.agent.done",
  "terminal.agent.failed",
  "automation.finished",
  "automation.failed",
  "automation.blocked",
  "automation.step",
  "app.update-ready",
  "git.teammate-push",
  "git.pull-request",
  "git.ci-failed",
  "worktree.setup-approval",
]);
const NOTIFY_TONES: ReadonlySet<string> = new Set<InAppNotificationTone>([
  "success",
  "warning",
  "danger",
]);
const NOTIFY_SOUNDS: ReadonlySet<string> = new Set<NotificationSoundKind>(["needs-you", "done", "failed"]);

async function handleAppNotify(
  params: Record<string, unknown>,
  id: JsonRpcId,
): Promise<JsonRpcResponse> {
  const gated = requireDevTools(id);
  if (gated) return gated;
  const kind = stringParam(params, "kind") ?? "run.complete";
  if (!NOTIFY_KINDS.has(kind)) {
    return errorResponse(
      id,
      ERR_INVALID_PARAMS,
      `unknown kind: ${kind} (expected one of ${[...NOTIFY_KINDS].join(", ")})`,
    );
  }
  const defaultTone: InAppNotificationTone = kind.endsWith(".failed")
    ? "danger"
    : kind === "run.blocked" || kind === "terminal.agent.needs-input"
      ? "warning"
      : "success";
  const tone = stringParam(params, "tone") ?? defaultTone;
  if (!NOTIFY_TONES.has(tone)) {
    return errorResponse(id, ERR_INVALID_PARAMS, `unknown tone: ${tone}`);
  }
  const sound =
    stringParam(params, "sound") ?? (tone === "success" ? "done" : tone === "danger" ? "failed" : "needs-you");
  if (!NOTIFY_SOUNDS.has(sound)) {
    return errorResponse(id, ERR_INVALID_PARAMS, `unknown sound: ${sound}`);
  }
  // Unique sourceKey per call unless the caller pins one - the policy dedupes
  // repeated same-kind alerts per source, which a "fire a test notification"
  // command must not silently hit. Pass an explicit sourceKey to exercise the
  // dedup/rearm behavior itself.
  const sourceKey =
    stringParam(params, "sourceKey") ??
    `cli:${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  const workspaceId = stringParam(params, "workspaceId");
  const tabId = stringParam(params, "tabId");
  const paneId = stringParam(params, "paneId");
  const jobId = stringParam(params, "jobId");
  const runId = stringParam(params, "runId");
  // Any target a producer can raise: a pane, an automation (and its run), a
  // run, or a workspace alone (a worktree, or with panel "git" a push or a
  // pull request).
  const target: NavigationTarget =
    workspaceId && tabId && paneId
      ? { type: "terminal", workspaceId, tabId, paneId }
      : jobId
        ? { type: "automation", jobId, ...(runId ? { runId } : {}), ...(workspaceId ? { workspaceId } : {}) }
        : runId
          ? { type: "run", runId, ...(workspaceId ? { workspaceId } : {}) }
          : workspaceId
            ? { type: "workspace", workspaceId, ...(stringParam(params, "panel") === "git" ? { panel: "git" as const } : {}) }
            : { type: "run", runId: "cli-test" };
  const url = stringParam(params, "url");
  const foldUrl = stringParam(params, "foldUrl");
  publish({
    kind: kind as NotifyKind,
    sourceKey,
    title: stringParam(params, "title") ?? "Test notification",
    body: stringParam(params, "body") ?? "Fired via app.notify (cora CLI).",
    tone: tone as InAppNotificationTone,
    soundKind: sound as NotificationSoundKind,
    target,
    // publish() keeps it only when it is an http or https address.
    ...(url ? { url } : {}),
    ...(foldUrl ? { foldUrl } : {}),
  });
  return successResponse(id, { published: true, kind, sourceKey });
}

async function handleAppPrefsGet(
  params: Record<string, unknown>,
  id: JsonRpcId,
): Promise<JsonRpcResponse> {
  const gated = requireDevTools(id);
  if (gated) return gated;
  const key = stringParam(params, "key");
  const prefs = await loadPreferences();
  if (!key) return successResponse(id, { preferences: prefs });
  // hasOwn, not `in`: `in` also passes prototype keys ("toString"), whose
  // "value" would then be a function and blow up response serialization.
  if (!Object.hasOwn(DEFAULT_PREFERENCES, key)) {
    return errorResponse(id, ERR_INVALID_PARAMS, `unknown preference: ${key}`);
  }
  const prefKey = key as PrefKey;
  return successResponse(id, { key, value: prefs[prefKey] ?? DEFAULT_PREFERENCES[prefKey] });
}

async function handleAppPrefsSet(
  params: Record<string, unknown>,
  id: JsonRpcId,
): Promise<JsonRpcResponse> {
  const gated = requireDevTools(id);
  if (gated) return gated;
  const key = stringParam(params, "key");
  if (!key || !Object.hasOwn(DEFAULT_PREFERENCES, key)) {
    return errorResponse(id, ERR_INVALID_PARAMS, `unknown preference: ${key ?? "(missing)"}`);
  }
  if (!("value" in params)) {
    return errorResponse(id, ERR_INVALID_PARAMS, "value is required");
  }
  const prefKey = key as PrefKey;
  // setPreference runs the same normalize() the settings UI goes through, so
  // out-of-range values are clamped, not stored raw. The broadcast makes the
  // renderer apply it live (glass sliders, theme, notification prefs). The one
  // side effect not replayed here is ipc.ts's tray ensure/destroy hook for
  // keepRunningInBackground - a dev-only gap; the tray catches up on restart.
  const next = await setPreference(prefKey, params.value as AppPreferences[PrefKey]);
  broadcastPreferencesChanged({ key: prefKey, value: next[prefKey] });
  return successResponse(id, { key, value: next[prefKey] });
}

// ── orchestrator.* - Execute-mode tools called by Claude/Codex via the
// codara-studio MCP server (orchestration roster). The CLI is acting as Codara's manager; these
// tools let it spawn Cora workers, ask the user a clarifying question, and
// mark the run complete. Each call carries `runId` (the MCP server forwards
// `process.env.SPARK_RUN_ID` that pty-manager injected at spawn time).
//
// Workers are queued via createWorkerTask + prepareWorkerTask and launched
// end-to-end from this call site through scheduleAutopilotCycles; the manager
// can `await` completion via codara_wait_for_workers.

/**
 * The ceiling every server-side orchestrator long poll must return under.
 *
 * The MCP client aborts every orchestrator.* RPC at its own
 * ORCHESTRATION_TIMEOUT_MS (resources/codara-studio-mcp/server.js), which is
 * this ceiling PLUS a one-minute response margin. A long poll that runs to a
 * deadline at or past the client's deadline does NOT buy the caller more time:
 * the socket dies first, clientGone releases the blocker, and the manager gets
 * a transport error instead of the graceful documented payload. Keep every
 * long-poll bound at or under this number, and keep the two files' numbers in
 * step - scripts/test-orchestration-timeout-margin.cjs asserts they agree.
 */
const ORCHESTRATION_LONG_POLL_CEILING_MS = 20 * 60 * 1000;

const ASK_USER_POLL_MS = 500;
const ASK_USER_TIMEOUT_MS = 15 * 60 * 1000; // 15 min - covers the user being AFK
// A plan approval is read-then-decide: the user reads a whole proposed plan
// before answering, so the manager waits longer than for a one-line blocker.
// Still under ORCHESTRATION_LONG_POLL_CEILING_MS, like ASK_USER_TIMEOUT_MS.
const PLAN_APPROVAL_TIMEOUT_MS = 18 * 60 * 1000;
const ORCHESTRATOR_RUNTIME_FALLBACK = "claude" as const;

interface OrchestratorWorkerInput {
  title: string;
  description: string;
  runtimePreference?: "claude" | "codex" | "grok" | "shell" | "manual";
  modelHint?: string;
  effortHint?: "minimal" | "low" | "medium" | "high" | "xhigh";
  allowedPaths?: string[];
  forbiddenPaths?: string[];
  expectedOutputs?: string[];
  verificationCommands?: string[];
  taskClass?: "skeleton" | "feature" | "leaf" | "verifier";
  /** No peer-to-peer mailbox for this worker. See WorkerTask.isolated. */
  isolated?: boolean;
  /** Opt in to the step's worker group chat (default off). See WorkerTask.peers. */
  peers?: boolean;
  /** Accepted worker task whose runtime session this worker should continue.
   *  Gated by evaluateWorkerSessionReuse; falls back to a cold spawn with an
   *  explanatory note when the gate fails. Never valid on a verifier. */
  follow_up_of?: string;
  /** Declared-at-spawn verification: a checklist brief for the verifier the
   *  harness auto-spawns the moment this worker's report is accepted, with no
   *  manager turn in between. Ignored on verifier-class workers. */
  verifier?: string;
}

// Map a requested model onto its counterpart on the OTHER provider, for a
// cross-provider peer (an independent verifier, usually). The worker roster
// has one standard tier per provider, so the only distinction that can survive
// the hop is premium vs standard, and premium exists on Anthropic alone, so a
// premium Claude worker's Codex peer lands on the frontier model.
function crossProviderPeerModel(
  runtime: "claude" | "codex" | "grok",
  requestedModel?: string,
): string {
  const model = requestedModel?.trim().toLowerCase() ?? "";
  return rosterModelFor(runtime, /fable/.test(model) ? "premium" : "standard");
}

function runtimeForEnabledWorkerModel(
  model: string,
  fallback: OrchestratorWorkerInput["runtimePreference"],
): "claude" | "codex" | "grok" {
  const id = model.toLowerCase();
  if (id.startsWith("claude-")) return "claude";
  if (id.startsWith("gpt-")) return "codex";
  if (id.startsWith("grok-")) return "grok";
  // OpenRouter models still run in the autonomous Pi worker path. Preserve a
  // manager's family hint for display/fallback semantics when possible.
  return fallback === "claude" || fallback === "codex" || fallback === "grok"
    ? fallback
    : "codex";
}

function hasEnabledNativeWorkerForRuntime(
  enabledModels: readonly string[],
  runtime: "claude" | "codex" | "grok",
): boolean {
  return enabledModels.some((model) => {
    const id = model.trim().toLowerCase();
    if (id.includes("/")) return false;
    if (runtime === "claude") return id.startsWith("claude-");
    if (runtime === "codex") return id.startsWith("gpt-");
    return id.startsWith("grok-");
  });
}

function runtimeHadEnvironmentalFailure(
  run: RunState,
  runtime: "claude" | "codex" | "grok",
): boolean {
  return run.workerAttempts.some((attempt) =>
    attempt.runtime === runtime &&
    attempt.status === "failed" &&
    /oauth|auth(?:entication|orization)?|subscription|provider|cli|failed to launch|parseable final-report/i
      .test(attempt.error ?? ""),
  );
}

// Declarative counterpart to orchestrator.spawn_workers. This RPC validates
// and acknowledges the requested standing-terminal groups, but deliberately
// does not mutate the run here. The active Claude/Codex backend records the
// tool call and converts it to a SparkManagerDecision after the turn ends;
// run-store then emits spark.spawn_terminals, and the renderer opens one real
// split-grid terminal tab. Keeping application at the decision boundary avoids
// a tool-side tab plus a second decision-side tab.
function handleOrchestratorSpawnTerminals(
  params: Record<string, unknown>,
  id: JsonRpcId,
): JsonRpcResponse {
  const rawTerminals = params.terminals;
  if (!Array.isArray(rawTerminals) || rawTerminals.length === 0) {
    return errorResponse(id, ERR_INVALID_PARAMS, "terminals array is required and non-empty");
  }

  let terminalCount = 0;
  for (const raw of rawTerminals) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      return errorResponse(id, ERR_INVALID_PARAMS, "each terminal entry must be an object");
    }
    const terminal = raw as Record<string, unknown>;
    if (
      terminal.runtime !== "claude" &&
      terminal.runtime !== "codex" &&
      terminal.runtime !== "grok" &&
      terminal.runtime !== "pi" &&
      terminal.runtime !== "omp"
    ) {
      return errorResponse(id, ERR_INVALID_PARAMS, "terminal runtime must be claude, codex, grok, pi, or omp");
    }
    if (
      typeof terminal.count !== "number" ||
      !Number.isInteger(terminal.count) ||
      terminal.count < 1 ||
      terminal.count > 8
    ) {
      return errorResponse(id, ERR_INVALID_PARAMS, "terminal count must be an integer from 1 to 8");
    }
    terminalCount += terminal.count;
    if (terminalCount > 8) {
      return errorResponse(id, ERR_INVALID_PARAMS, "at most 8 terminal panes may be opened at once");
    }
  }

  return successResponse(id, {
    ok: true,
    terminal_count: terminalCount,
    message:
      "Standing terminal request accepted. End this turn now; Codara will open the persistent terminal grid.",
  });
}

// ── Verification-round hard cap ─────────────────────────────────────────────
// The manager LLM is the only thing that mints verification steps for
// execute-mode runs, and prose policy alone does not stop a hedging verifier
// from being re-requested forever (run-mrz25z39-9ffs4w chained Build → Verify
// → Reverify → Final verification → DOM regression verifier on a one-file
// task). The cap is enforced here - the spawn chokepoint shared by
// Claude/Codex/Pi managers - as an actual limit, extending the reuse guards
// below which only dedupe.

function normalizeScopePath(path: string): string {
  return path.trim().replace(/\\/g, "/").replace(/^\.\//, "").toLowerCase();
}

// How many verifier tasks already ran (or are live) against the requested
// scope. Overlap is deliberately permissive: an unscoped verifier counts
// against every scope, because manager-spawned verifiers usually target "the
// implementation so far" rather than named files. Only FRESH rounds count:
// a verifier that began before the most recent finished implementation
// attempt examined code that has since changed (same finishedAt >
// verifierBeganAt idiom as the live-verifier reuse guard below), so it must
// not consume the budget for verifying the new work - otherwise turn 1's
// verifier would starve turn 2's first-ever verification in a long-lived
// chat run.
function countVerifierRoundsForScope(
  run: RunState,
  requested: Array<Record<string, unknown>>,
): number {
  const requestedPaths = new Set<string>();
  for (const worker of requested) {
    const raw = [
      ...(Array.isArray(worker.allowedPaths) ? worker.allowedPaths : []),
      ...(Array.isArray(worker.expectedOutputs) ? worker.expectedOutputs : []),
    ];
    for (const path of raw) {
      if (typeof path === "string" && path.trim()) requestedPaths.add(normalizeScopePath(path));
    }
  }
  let rounds = 0;
  for (const task of run.workerTasks) {
    if (task.taskClass !== "verifier" || task.status === "cancelled") continue;
    const verifierBeganAt = Date.parse(task.createdAt);
    const supersededByNewerWork = run.workerAttempts.some((attempt) => {
      const implementation = run.workerTasks.find(
        (candidate) => candidate.id === attempt.workerTaskId && candidate.taskClass !== "verifier",
      );
      const finishedAt = attempt.finishedAt ? Date.parse(attempt.finishedAt) : Number.NaN;
      return Boolean(implementation) && Number.isFinite(finishedAt) && finishedAt > verifierBeganAt;
    });
    if (supersededByNewerWork) continue;
    const taskPaths = [...task.allowedPaths, ...task.expectedOutputs]
      .map(normalizeScopePath)
      .filter((path) => path.length > 0);
    const overlaps =
      requestedPaths.size === 0 ||
      taskPaths.length === 0 ||
      taskPaths.some((path) => requestedPaths.has(path));
    if (overlaps) rounds += 1;
  }
  return rounds;
}

// Verifier rounds allowed per implementation scope, derived from the run's
// execution policy (itself derived from the manager's complexity call): fast
// gets a single independent verification, deep two.
function verifierRoundCapForRun(run: RunState): number {
  const policy = effectiveRunExecutionPolicy(run);
  const base = policy === "deep" ? 2 : 1;
  return run.taskComplexity === "complex" ? Math.max(base, 2) : base;
}

// Backstop on manager-minted steps: every spawn RPC creates one synthetic
// worker_batch step, and a runaway manager can chain them without limit -
// chat autopilot has no automation-loop hardCap. Generous on purpose: it
// bounds pathological loops, not normal runs. Scoped to the current user
// turn (batches minted since the latest user-authored message or Resume)
// because chat runs are long-lived - legitimate batches spread across many
// turns must never accumulate into a stop. Tripping it asks the user instead
// of landing the run.
const SYNTHETIC_STEP_CEILING = 60;
const NO_PROGRESS_BATCH_LIMIT = 8;
const UNTRUSTED_PR_MAX_WORKERS_PER_BATCH = 4;

function untrustedPullRequestWorkerPathError(
  raw: unknown,
  field: string,
): string | null {
  if (typeof raw !== "string" || raw.trim().length === 0) {
    return `${field} entries must be non-empty relative paths`;
  }
  if (raw.length > 1_024 || raw.includes("\0")) {
    return `${field} contains an invalid or oversized path`;
  }
  const normalized = raw.trim().replace(/\\/g, "/");
  if (
    isAbsolute(raw) ||
    normalized.startsWith("/") ||
    normalized.startsWith("//") ||
    /^[A-Za-z]:\//.test(normalized)
  ) {
    return `${field} must stay relative to the imported pull-request workspace`;
  }
  const segments = normalized.split("/");
  if (segments.some((segment) => segment === "..")) {
    return `${field} may not traverse outside the imported pull-request workspace`;
  }
  if (segments.some((segment) => segment.toLowerCase() === ".git")) {
    return `${field} may not address Git administrative data`;
  }
  return null;
}

function validateUntrustedPullRequestWorkers(
  run: RunState,
  workers: unknown[],
): string | null {
  if (run.automationId || run.executionMode === "direct") {
    return "an imported pull-request run cannot delegate through an automation or direct-worker run";
  }
  if (workers.length > UNTRUSTED_PR_MAX_WORKERS_PER_BATCH) {
    return `an imported pull-request run may start at most ${UNTRUSTED_PR_MAX_WORKERS_PER_BATCH} workers per batch`;
  }
  for (const raw of workers) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      return "each imported pull-request worker must be an object";
    }
    const worker = raw as Record<string, unknown>;
    if (worker.runtimePreference !== "claude" && worker.runtimePreference !== "codex" && worker.runtimePreference !== "grok") {
      return "imported pull-request workers must explicitly select claude, codex, or grok";
    }
    if (worker.verificationCommands !== undefined) {
      if (
        !Array.isArray(worker.verificationCommands) ||
        worker.verificationCommands.some(
          (command) => typeof command !== "string" || command.trim().length > 0,
        )
      ) {
        return "verification commands are unavailable for imported pull-request workers";
      }
    }
    for (const field of ["allowedPaths", "forbiddenPaths", "expectedOutputs"] as const) {
      const paths = worker[field];
      if (paths === undefined) continue;
      if (!Array.isArray(paths) || paths.length > 64) {
        return `${field} must be an array of at most 64 relative paths`;
      }
      for (const path of paths) {
        const error = untrustedPullRequestWorkerPathError(path, field);
        if (error) return error;
      }
    }
  }
  return null;
}

async function handleOrchestratorSpawnWorkers(
  params: Record<string, unknown>,
  id: JsonRpcId,
): Promise<JsonRpcResponse> {
  const runId = stringParam(params, "runId");
  if (!runId) return errorResponse(id, ERR_INVALID_PARAMS, "runId is required");
  const rawWorkers = params.workers;
  if (!Array.isArray(rawWorkers) || rawWorkers.length === 0) {
    return errorResponse(id, ERR_INVALID_PARAMS, "workers array is required and non-empty");
  }
  const runStore = await getRunStore();
  let run = await runStore.getRun(runId);
  if (!run) {
    return errorResponse(id, ERR_INVALID_PARAMS, `Run not found: ${runId}`);
  }
  const blocked = rejectIfAutomationRun(run, id, "codara_spawn_workers");
  if (blocked) return blocked;
  const untrustedPullRequest =
    runProjectPolicyMode(run) === "untrusted-pull-request";
  if (untrustedPullRequest) {
    const untrustedError = validateUntrustedPullRequestWorkers(run, rawWorkers);
    if (untrustedError) {
      return errorResponse(id, ERR_FORBIDDEN, untrustedError);
    }
  }
  // The MCP orchestrator has no plan_analysis JSON decision to carry its
  // complexity call, so this is its only channel. Persist before the verifier
  // cap below is computed: the classification is what the cap derives from.
  const declaredComplexity = params.taskComplexity;
  if (
    declaredComplexity === "trivial" ||
    declaredComplexity === "standard" ||
    declaredComplexity === "complex"
  ) {
    const reclassified = await runStore
      .recordTaskComplexity(runId, declaredComplexity)
      .catch(() => null);
    if (reclassified) run = reclassified;
  }
  const cwd = typeof run.settingsSnapshot?.workspaceCwd === "string"
    ? run.settingsSnapshot.workspaceCwd
    : process.cwd();

  // A wait on a failed worker may unblock just as run-store queues its
  // opposite-runtime fallback. The manager can then immediately request a
  // semantically identical verifier while the fallback is already queued or
  // running. Reuse that live verifier instead of creating a second step and
  // spending twice for the same evidence. Multi-verifier batches remain
  // supported: this guard only handles a later, single-verifier spawn.
  const onlyRequestedWorker = rawWorkers.length === 1 && rawWorkers[0] && typeof rawWorkers[0] === "object"
    ? rawWorkers[0] as Record<string, unknown> & OrchestratorWorkerInput
    : null;
  if (onlyRequestedWorker?.taskClass === "verifier") {
    const liveVerifier = [...run.workerTasks].reverse().find((task) => {
      if (task.taskClass !== "verifier" || TERMINAL_WORKER_TASK_STATUSES.has(task.status)) return false;
      const verifierBeganAt = Date.parse(task.createdAt);
      return !run.workerAttempts.some((attempt) => {
        const implementation = run.workerTasks.find(
          (candidate) => candidate.id === attempt.workerTaskId && candidate.taskClass !== "verifier",
        );
        const finishedAt = attempt.finishedAt ? Date.parse(attempt.finishedAt) : Number.NaN;
        return Boolean(implementation) && Number.isFinite(finishedAt) && finishedAt > verifierBeganAt;
      });
    });
    if (liveVerifier) {
      return successResponse(id, {
        worker_task_ids: [liveVerifier.id],
        reused_existing_verifier: true,
        note:
          `Reused live verifier ${liveVerifier.id} (${liveVerifier.status}) instead of creating duplicate ` +
          "verification work. Wait for this worker before deciding whether another verifier is needed.",
      });
    }
  }

  const workerEntries = rawWorkers.filter(
    (raw): raw is Record<string, unknown> & OrchestratorWorkerInput =>
      Boolean(raw) && typeof raw === "object" && !Array.isArray(raw),
  );
  // Filtered by connected accounts here, not only in the manager's prompt: a
  // session keeps the roster it was launched with, so a provider signed out
  // since then must still never receive a worker.
  const workerModelAvailability = untrustedPullRequest
    ? null
    : await coraWorkerModelAvailability(await loadSettings());
  const enabledWorkerModels = workerModelAvailability
    ? workerModelAvailability.connected
    : [...ALLOWED_WORKER_MODELS];
  if (workerModelAvailability && enabledWorkerModels.length === 0) {
    return errorResponse(
      id,
      ERR_FORBIDDEN,
      workerModelAvailability.disconnected.length > 0
        ? `None of Cora's enabled worker models has a connected account (${workerModelAvailability.disconnected.join(", ")}). Ask the user to sign in to one of those providers in Settings > Agents.`
        : "Cora has no enabled worker model. Turn one on in Capability Center > Worker models.",
    );
  }
  const liveFeedbackRetries = [
    ...new Map(
      workerEntries
        .filter((worker) => worker.taskClass !== "verifier")
        .map((worker) => findLiveVerifierFeedbackRetry(run, worker))
        .filter((task): task is WorkerTask => Boolean(task))
        .map((task) => [task.id, task]),
    ).values(),
  ];
  if (liveFeedbackRetries.length > 0) {
    return successResponse(id, {
      worker_task_ids: liveFeedbackRetries.map((task) => task.id),
      reused_feedback_retry: true,
      note:
        `Reused ${liveFeedbackRetries.length} verifier-feedback corrective ` +
        `${liveFeedbackRetries.length === 1 ? "worker" : "workers"} already queued by the verifier instead of ` +
        "starting another manager-owned corrective wave. Wait for this work before deciding " +
        "whether more implementation work is needed.",
    });
  }

  // Structural shape guard, before anything is created and before the round cap
  // can spend budget on it: an all-verifier batch on a run with no
  // implementation worker has nothing to verify and, being read-only, cannot
  // produce the deliverable either. Rejected rather than coerced so the manager
  // reclassifies and rewrites the briefs (a brief written as an audit is wrong
  // even once the class is fixed).
  const batchRejection = runStore.evaluateSpawnBatchShape(run, workerEntries);
  if (batchRejection) {
    console.warn(
      `[agent-socket] rejected ${batchRejection.verifierCount}-worker all-verifier batch on run ${runId}: ` +
        "no implementation worker exists to verify",
    );
    return errorResponse(id, ERR_INVALID_PARAMS, batchRejection.message);
  }

  // Hard follow_up_of rejections, checked over EVERY requested entry before
  // any filtering: a verifier asking to inherit context must hit this explicit
  // error even when the verifier-round cap below would have dropped it, and an
  // untrusted PR run gets no session reuse at all.
  for (const worker of workerEntries) {
    if (typeof worker.follow_up_of !== "string" || !worker.follow_up_of.trim()) continue;
    if (worker.taskClass === "verifier") {
      return errorResponse(
        id,
        ERR_INVALID_PARAMS,
        "follow_up_of is not allowed on a verifier: a verifier must re-check the work in a fresh " +
          "session and can never inherit the context of the work it is judging. Spawn the verifier " +
          "without follow_up_of.",
      );
    }
    if (untrustedPullRequest) {
      return errorResponse(
        id,
        ERR_FORBIDDEN,
        "session reuse is unavailable for imported pull-request runs",
      );
    }
  }

  // Hard verification-round cap: past the policy's budget, refuse to mint
  // another verification step. The manager must either accept the work (it
  // lands via the completed_unverified path with the existing caveats) or ask
  // the user, more verifier rounds cannot produce new evidence.
  let workersToCreate = workerEntries;
  const guardrailNotes: string[] = [];
  const requestedVerifiers = workerEntries.filter((worker) => worker.taskClass === "verifier");
  if (requestedVerifiers.length > 0) {
    const verifierRoundCap = verifierRoundCapForRun(run);
    const verifierRoundsUsed = countVerifierRoundsForScope(run, requestedVerifiers);
    if (verifierRoundsUsed >= verifierRoundCap) {
      const policy = effectiveRunExecutionPolicy(run);
      const capNote =
        `Verification cap reached: ${verifierRoundsUsed} verifier round(s) already ran against this scope ` +
        `(cap ${verifierRoundCap} for the ${policy} policy). Do not spawn another verifier. Either accept ` +
        "the implementation now with codara_complete accept_unverified (a reason plus the task ids of the " +
        "verifiers you overrule; it lands as completed_unverified with the reason in the summary) " +
        "or ask the user one concrete question. If a verifier could not run because tooling was unavailable, " +
        "treat that as an environmental caveat, not a code failure.";
      if (requestedVerifiers.length === workerEntries.length) {
        return successResponse(id, {
          worker_task_ids: [],
          verification_cap_reached: true,
          verifier_rounds_used: verifierRoundsUsed,
          verifier_round_cap: verifierRoundCap,
          note: capNote,
        });
      }
      workersToCreate = workerEntries.filter((worker) => worker.taskClass !== "verifier");
      guardrailNotes.push(capNote);
    }
  }

  // Warm follow-up session reuse (follow_up_of). Decided per entry BEFORE any
  // task is created: an invalid pointer fails the whole batch (the hard
  // verifier/untrusted rejections already ran above, pre-filtering), and a
  // merely-failed gate degrades to a cold spawn whose reason reaches the
  // manager through the result note. Entries with empty titles are skipped
  // here exactly as the create loop drops them: a note about a worker that
  // will never exist only confuses the manager.
  const sessionResumePlans = new Map<
    Record<string, unknown>,
    Extract<WorkerSessionReuseDecision, { kind: "resume" }>
  >();
  for (const worker of workersToCreate) {
    const followUpOf = typeof worker.follow_up_of === "string" ? worker.follow_up_of.trim() : "";
    if (!followUpOf) continue;
    if (typeof worker.title !== "string" || !worker.title.trim()) continue;
    const decision = evaluateWorkerSessionReuse({
      run,
      followUpOfTaskId: followUpOf,
      requestedRuntime: worker.runtimePreference ?? ORCHESTRATOR_RUNTIME_FALLBACK,
    });
    if (decision.kind === "invalid") {
      return errorResponse(id, ERR_INVALID_PARAMS, decision.reason);
    }
    if (decision.kind === "cold") {
      guardrailNotes.push(`follow_up_of ${followUpOf}: ${decision.reason}`);
    } else if (
      [...sessionResumePlans.values()].some((plan) => plan.sessionId === decision.sessionId)
    ) {
      // Two workers of one batch launch simultaneously; letting both continue
      // the same transcript would have two Pi processes writing one session
      // file. First claim wins, the duplicate spawns cold.
      guardrailNotes.push(
        `follow_up_of ${followUpOf}: another worker in this batch already resumed that session; ` +
          "a session can only be continued by one worker at a time. Spawned cold instead.",
      );
    } else {
      sessionResumePlans.set(worker, decision);
    }
  }

  // Subscription-quota headroom, read once per spawn batch, after the
  // early-return reuse guards above so their fast paths never wait on it (the
  // read hits pi-subscription-usage's 60s cache, usually warmed by the manager
  // turn that issued this RPC). Consulted by the cross-provider verifier
  // reroute below (never send the verifier into a provider that already hit
  // its limit) and by the headroom reroute at task creation. A failed read
  // degrades to null, which every consumer treats as "no signal", so a usage
  // hiccup can never fail a spawn.
  const headroomSummary = await readSubscriptionHeadroomSummary();

  // Cross-provider verification is a control-plane invariant, not merely a
  // prompt suggestion. For the common single-verifier follow-up, reroute a
  // same-provider request to the installed/enabled peer and translate the
  // requested model to the equivalent tier. Multi-verifier batches are left
  // untouched so complex work can deliberately request one peer from each
  // provider.
  let verifierPeerOverride: {
    runtime: "claude" | "codex" | "grok";
    modelHint: string;
    note: string;
  } | null = null;
  if (
    onlyRequestedWorker?.taskClass === "verifier" &&
    isAgentRuntimeKind(onlyRequestedWorker.runtimePreference)
  ) {
    const latestImplementation = [...run.workerTasks].reverse().find(
      (task) =>
        task.taskClass !== "verifier" &&
        isAgentRuntimeKind(task.runtimePreference),
    );
    if (latestImplementation?.runtimePreference === onlyRequestedWorker.runtimePreference) {
      const runtimes = await detectWorkerAssignableRuntimes();
      // Cross-provider verification is valuable only when that provider is
      // healthy: it needs a connected Pi subscription (the worker runs on the
      // bundled Pi harness, so a CLI binary is beside the point) and must not
      // have already failed
      // environmentally in this run (expired OAuth, launch failure, etc.) -
      // rerouting into a provider that just failed sent workers into the same
      // broken subscription twice in run-mrwp6vfh-wkticw. The sign-in probe is
      // deliberately NOT consulted: `authenticated === false` is advisory (the
      // probe misses env/helper credentials), and an actual sign-out shows up
      // as an environmental failure on first use anyway.
      // A limit-reached subscription is the quota flavor of the same problem:
      // the reroute would send the verifier into a provider guaranteed to
      // refuse it. Only the explicit limitReached flag blocks the reroute; a
      // failed or missing usage read stays permissive.
      const available = new Set(
        AGENT_FAMILY_IDS.filter(
          (runtime) =>
            runtime !== latestImplementation.runtimePreference &&
            hasEnabledNativeWorkerForRuntime(enabledWorkerModels, runtime) &&
            isWorkerAssignable(runtimes, runtime) &&
            !runtimeHadEnvironmentalFailure(run, runtime) &&
            !runtimeLimitReached(headroomSummary, runtime),
        ),
      );
      const opposite = otherAssignableRuntime(
        latestImplementation.runtimePreference,
        available,
      );
      if (opposite) {
        verifierPeerOverride = {
          runtime: opposite,
          modelHint: crossProviderPeerModel(opposite, onlyRequestedWorker.modelHint),
          note:
            `Rerouted the verifier from ${latestImplementation.runtimePreference} to ${opposite} so the ` +
            "implementation is checked by an independent provider family.",
        };
      }
    }
  }

  // Quota-aware routing enforcement. When one subscription is nearly exhausted
  // while the other has clear room (thresholds in subscription-headroom.ts:
  // tight means limitReached or under 10% left, comfortable means at least 35%
  // left), workers the manager pointed at the constrained provider are
  // rerouted to the roomy one at the equivalent roster tier. Two deliberate
  // exemptions: an explicit claude-fable-5 hint is a premium pin and is never
  // rerouted, and the single-verifier cross-provider override above always
  // wins, since that reroute is an independence invariant rather than a
  // load-balancing choice. The reroute only arms when the preferred runtime is
  // actually usable here: installed, and without an environmental failure this
  // run (mirroring the verifier reroute's health check).
  const headroomPreferredRuntime = preferredRuntimeForHeadroom(headroomSummary);
  let headroomReroute: {
    from: Array<"claude" | "codex" | "grok">;
    to: "claude" | "codex" | "grok";
  } | null = null;
  if (headroomPreferredRuntime) {
    const constrainedRuntimes = constrainedRuntimesForHeadroom(
      headroomSummary,
      headroomPreferredRuntime,
    );
    const anyReroutableWorker = workersToCreate.some((worker) => {
      const runtime = worker.runtimePreference ?? ORCHESTRATOR_RUNTIME_FALLBACK;
      return (
        isAgentRuntimeKind(runtime) &&
        constrainedRuntimes.includes(runtime) &&
        !/fable/i.test(typeof worker.modelHint === "string" ? worker.modelHint : "")
      );
    });
    if (anyReroutableWorker) {
      const detected = await detectWorkerAssignableRuntimes();
      const preferredUsable =
        hasEnabledNativeWorkerForRuntime(enabledWorkerModels, headroomPreferredRuntime) &&
        isWorkerAssignable(detected, headroomPreferredRuntime) &&
        !runtimeHadEnvironmentalFailure(run, headroomPreferredRuntime);
      if (preferredUsable) {
        headroomReroute = {
          from: constrainedRuntimes,
          to: headroomPreferredRuntime,
        };
      }
    }
  }

  // Execute-mode workers don't belong to a planned step; the manager
  // spawns them ad-hoc. RunGraph.tsx renders FROM run.steps, so without a
  // step entry the graph falls through to OutcomeGraph's "No steps run"
  // card and the worker is invisible - observed in run-mpodz3i7-fs8o7f
  // even though the worker actually ran and edited files. Create one
  // synthetic worker_batch step per spawn_workers RPC call so the graph
  // can render the worker rows via the existing agentRowsForStep path.
  // Only batches minted during the current user turn count toward the
  // ceiling: a fresh user message resets the budget, so the brake catches a
  // runaway single-turn spawn loop without ever tripping on a multi-turn
  // chat run's accumulated history.
  // An explicit Resume grants a fresh budget too.
  const latestUserTurnAt = Math.max(
    run.humanMessages.reduce((max, message) => {
      if (message.author !== "user") return max;
      const at = Date.parse(message.createdAt);
      return Number.isFinite(at) && at > max ? at : max;
    }, Number.NEGATIVE_INFINITY),
    Date.parse(run.autopilot?.resumedAt ?? "") || Number.NEGATIVE_INFINITY,
  );
  const turnBatches = run.steps
    .filter(
      (step) =>
        (step.kind ?? "worker_batch") === "worker_batch" &&
        Date.parse(step.createdAt) >= latestUserTurnAt,
    )
    .sort((left, right) => Date.parse(left.createdAt) - Date.parse(right.createdAt));
  const syntheticStepCount = turnBatches.length;
  // A long single request legitimately spawns dozens of batches, so the brake
  // is lack of progress: the newest batches all ended with every task failed
  // or cancelled. The raw count stays as a runaway backstop only.
  let failedBatchStreak = 0;
  for (let index = turnBatches.length - 1; index >= 0; index -= 1) {
    const batchTasks = run.workerTasks.filter((task) => task.stepId === turnBatches[index].id);
    const noProgress =
      batchTasks.length > 0 &&
      batchTasks.every((task) => task.status === "failed" || task.status === "cancelled");
    if (!noProgress) break;
    failedBatchStreak += 1;
  }
  const noProgressBrake = failedBatchStreak >= NO_PROGRESS_BATCH_LIMIT;
  if (syntheticStepCount >= SYNTHETIC_STEP_CEILING || noProgressBrake) {
    // Never force-land here: the work may be half done and only the user can
    // say whether more batches are worth it. Their reply opens a fresh budget.
    return successResponse(id, {
      worker_task_ids: [],
      step_ceiling_reached: true,
      note: noProgressBrake
        ? `Step brake: the last ${failedBatchStreak} worker batches all failed or were cancelled. ` +
          "Do not spawn more workers on the same approach. Tell the user what keeps failing and ask with " +
          "codara_ask_user whether to continue (and with what change) or stop here."
        : `Step ceiling reached: this turn already spawned ${syntheticStepCount} worker batches ` +
          `(cap ${SYNTHETIC_STEP_CEILING}). Do not spawn more workers now. Summarize progress (update ` +
          "codara_plan_update if you keep a plan) and ask with codara_ask_user whether to continue for more batches.",
    });
  }
  const workerTitles = workersToCreate
    .map((r) => (typeof r.title === "string" ? r.title.trim() : ""))
    .filter((t) => t.length > 0);
  const stepTitle = workerTitles.length === 1
    ? workerTitles[0]
    : workerTitles.length > 1
      ? `Cora workers (${workerTitles.length})`
      : "Cora workers";
  const stepRunState = await runStore.createStep({
    runId,
    title: stepTitle,
    goal: workerTitles.length > 0 ? workerTitles.join("; ") : "Workers spawned via execute-mode manager.",
    kind: "worker_batch",
    plannedAgents: [],
    acceptanceCriteria: ["All spawned worker tasks complete."],
    dependsOnStepIds: dependencyIdsForSpawnedStep(run),
  });
  const synthStep = stepRunState.steps.at(-1);
  const synthStepId = synthStep?.id;

  // A batch of ≥2 workers shares the mailbox (the manager channel always, the
  // peer group chat for whichever workers were flagged `peers`), so mark every
  // task in a multi-worker spawn parallel. Both mailbox gates require
  // canRunParallel, so this is what lets them fire at all for manager-spawned
  // fleets. Single-worker spawns stay sequential (no peers to coordinate with,
  // and nothing to steer around).
  const isParallelBatch = workerTitles.length >= 2;

  const workerTaskIds: string[] = [];
  // taskClass of each task actually created, index-aligned with workerTaskIds
  // (raw entries with empty titles are dropped, so rawWorkers can't be used to
  // find the surviving worker's class for the solo-spawn advisory below).
  const createdTaskClasses: (string | undefined)[] = [];
  // Titles of workers the headroom reroute actually moved, for the note below.
  const headroomReroutedTitles: string[] = [];
  // Workers actually created with a warm session resume, for the result flag.
  let resumedSessionCount = 0;
  const attemptIdsToLaunch: string[] = [];
  // Create every task BEFORE preparing any: prepareWorkerTask renders the
  // worker prompt and evaluates shouldUsePeerComms against the run snapshot at
  // that instant. If we interleaved create+prepare, the first worker's prompt
  // would be rendered before its peers exist on the step, so it would miss the
  // mailbox + peer-comms guidance (the synthetic step has no plannedAgents to
  // compensate). Two passes guarantee each worker's prompt sees the full batch.
  for (const w of workersToCreate) {
    const title = typeof w.title === "string" ? w.title.trim() : "";
    if (!title) continue;
    const description = typeof w.description === "string" ? w.description : "";
    const resumePlan = sessionResumePlans.get(w);
    let effectiveRuntime = verifierPeerOverride?.runtime ?? w.runtimePreference ?? ORCHESTRATOR_RUNTIME_FALLBACK;
    let effectiveModelHint = verifierPeerOverride?.modelHint ??
      (typeof w.modelHint === "string" ? w.modelHint : undefined);
    // A resumed session must continue on the exact runtime and model that
    // produced its transcript, so the source attempt's resolution wins over
    // any hint and the headroom reroute below is skipped.
    if (resumePlan) {
      effectiveRuntime = resumePlan.sourceAttempt.runtime;
      effectiveModelHint = resumePlan.sourceAttempt.model ?? resumePlan.sourceTask.modelHint;
    }
    // Headroom reroute, per worker: skipped for the verifier peer override
    // (independence invariant), for a warm session resume (pinned to its
    // source runtime), and for an explicit fable pin (deliberate premium ask,
    // honored even while the Claude quota is tight).
    if (
      headroomReroute &&
      !verifierPeerOverride &&
      !resumePlan &&
      isAgentRuntimeKind(effectiveRuntime) &&
      headroomReroute.from.includes(effectiveRuntime) &&
      !/fable/i.test(effectiveModelHint ?? "")
    ) {
      effectiveRuntime = headroomReroute.to;
      effectiveModelHint = crossProviderPeerModel(headroomReroute.to, effectiveModelHint);
      headroomReroutedTitles.push(title);
    }
    const sanitizedModel = untrustedPullRequest
      ? rosterModelFor(
          isAgentRuntimeKind(effectiveRuntime) ? effectiveRuntime : "claude",
          "standard",
        )
      : enabledWorkerModelFor(effectiveRuntime, effectiveModelHint, enabledWorkerModels);
    if (!sanitizedModel) continue;
    if (!untrustedPullRequest) {
      effectiveRuntime = runtimeForEnabledWorkerModel(sanitizedModel, effectiveRuntime);
    }
    const updated = await runStore.createWorkerTask({
      runId,
      stepId: synthStepId,
      title,
      description,
      runtimePreference: effectiveRuntime as
        | "claude" | "codex" | "grok" | "shell" | "manual",
      modelHint: sanitizedModel,
      effortHint:
        untrustedPullRequest && w.effortHint === "xhigh"
          ? "high"
          : w.effortHint,
      allowedPaths: Array.isArray(w.allowedPaths) ? w.allowedPaths.filter((p): p is string => typeof p === "string") : [],
      forbiddenPaths: Array.isArray(w.forbiddenPaths) ? w.forbiddenPaths.filter((p): p is string => typeof p === "string") : [],
      expectedOutputs: Array.isArray(w.expectedOutputs) ? w.expectedOutputs.filter((p): p is string => typeof p === "string") : [],
      verificationCommands: Array.isArray(w.verificationCommands)
        ? w.verificationCommands.filter((p): p is string => typeof p === "string")
        : [],
      taskClass: w.taskClass,
      canRunParallel: isParallelBatch,
      // Opt-in independence. Only meaningful inside a parallel batch, and it
      // suppresses peer-to-peer traffic ONLY: the manager can still reach an
      // isolated worker, so asking for independence never costs steering.
      isolated: isParallelBatch && w.isolated === true ? true : undefined,
      // Opt-in group chat, default off. Also only meaningful inside a parallel
      // batch (a solo worker has nobody to talk to) and it never widens what
      // the manager can reach, only what this worker's peers can.
      peers: isParallelBatch && w.peers === true ? true : undefined,
      // Every attempt of a multi-worker spawn launches simultaneously below
      // (scheduleAutopilotCycles), bypassing pickAutopilotTasks. Mark the
      // tasks so retry/fallback waves keep that concurrency: without the
      // marker the picker's fan-out guard reads their empty allowedPaths as
      // "no concrete scope" and relaunches the batch one task at a time.
      parallelTrust: isParallelBatch ? "manager_batch" : undefined,
      // Warm follow-up: the launch path resumes this exact session instead of
      // minting a fresh one. Stamped only when the reuse gate passed above.
      followUpOfTaskId: resumePlan?.sourceTask.id,
      resumeSessionId: resumePlan?.sessionId,
      // Declared-at-spawn verification: the accept path auto-spawns a
      // verifier with this brief, so the manager's one wait covers both.
      verifierBrief:
        w.taskClass !== "verifier" && typeof w.verifier === "string" && w.verifier.trim()
          ? w.verifier.trim().slice(0, 8000)
          : undefined,
      createdBy: "spark",
    });
    // The just-created task is the LAST entry on updated.workerTasks.
    const created = updated.workerTasks.at(-1);
    if (!created) continue;
    workerTaskIds.push(created.id);
    createdTaskClasses.push(typeof w.taskClass === "string" ? w.taskClass : undefined);
    if (resumePlan?.interrupted) {
      resumedSessionCount += 1;
      guardrailNotes.push(
        `Resumed session: worker "${title}" continues task ${resumePlan.sourceTask.id}, whose ` +
          `attempt ${resumePlan.sourceAttempt.attemptNumber} was cut off by ` +
          `${
            resumePlan.sourceAttempt.interruptedBy === "app_restart"
              ? "an app restart"
              : resumePlan.sourceAttempt.interruptedBy === "pause"
                ? "a pause"
                : resumePlan.sourceAttempt.interruptedBy === "send_now"
                  ? "Send now"
                  : "the turn time limit"
          }. ` +
          "The new prompt lands as the next turn of that worker's session; its edits so far are on disk.",
      );
    } else if (resumePlan) {
      resumedSessionCount += 1;
      guardrailNotes.push(
        `Resumed session: worker "${title}" continues task ${resumePlan.sourceTask.id} ` +
          `(attempt ${resumePlan.sourceAttempt.attemptNumber}, ` +
          `${Math.round((resumePlan.contextTokens / resumePlan.contextWindowTokens) * 100)}% of its ` +
          `${resumePlan.contextWindowTokens}-token context window used). The new prompt lands as the ` +
          "next turn of that worker's session, with its prior context intact.",
      );
    }
  }
  for (const workerTaskId of workerTaskIds) {
    try {
      const envelope = await runStore.prepareWorkerTask({ runId, workerTaskId, cwd });
      // The prepared attempt is sitting at prompt_ready; schedule the
      // autopilot cycle that flips it to launching + actually spawns the
      // worker CLI. Before the execute-mode autopilot-review-skip landed
      // (run-store.ts:741+), this happened indirectly via the eventual
      // worker_result_review pickup. Now nobody calls launchWorkerAttempt
      // unless we do it here - without this, CC's manager turn spawns
      // workers that sit forever in prompt_ready, blocks on
      // codara_wait_for_workers until the 90s turn timeout fires, and
      // reports back "Worker was cancelled before execution."
      attemptIdsToLaunch.push(envelope.attemptId);
    } catch (err) {
      // prepareWorkerTask failures shouldn't block subsequent queueings; the
      // worker stays in 'created' state and the autopilot will retry. Not
      // silent though - a stuck-in-created worker is otherwise undiagnosable.
      console.warn(
        `[agent-socket] prepareWorkerTask failed for ${workerTaskId} (run ${runId}); autopilot will retry:`,
        err instanceof Error ? err.message : err,
      );
    }
  }
  if (attemptIdsToLaunch.length > 0) {
    runStore.scheduleAutopilotCycles(runId, attemptIdsToLaunch);
  }
  // Echo policy back to the manager LLM through the tool result - it never
  // sees run system notes, and its system prompt is frozen at run start, so
  // this response is the ONLY channel that reaches managers of long-lived
  // runs when fleet/model policy evolves underneath them.
  const notes: string[] = [...guardrailNotes];
  if (verifierPeerOverride) notes.push(verifierPeerOverride.note);
  if (headroomReroute && headroomReroutedTitles.length > 0) {
    const constrainedInfos = headroomReroute.from.map((runtime) =>
      headroomForRuntime(headroomSummary, runtime),
    );
    const preferredInfo = headroomForRuntime(headroomSummary, headroomReroute.to);
    const constrainedLabel = constrainedInfos
      .map((info, index) => info?.label ?? headroomReroute.from[index])
      .join("/");
    const primaryConstrained = constrainedInfos[0];
    const constrainedState = primaryConstrained?.limitReached
      ? "has hit its subscription limit"
      : `has only ${primaryConstrained?.headroomPercent ?? 0}% of its ${
          primaryConstrained?.tightestWindowLabel ?? "quota"
        } window left`;
    const constrainedReset = primaryConstrained?.tightestWindowResetsIn
      ? ` (resets in ${primaryConstrained.tightestWindowResetsIn})`
      : "";
    notes.push(
      `Subscription headroom reroute: moved ${headroomReroutedTitles.length} worker(s) ` +
        `(${headroomReroutedTitles.join(", ")}) from ${constrainedLabel} to ${headroomReroute.to} ` +
        `at the equivalent model tier. The ${constrainedLabel} subscription ${constrainedState}` +
        `${constrainedReset}, while ${preferredInfo?.label ?? headroomReroute.to} has ` +
        `${preferredInfo?.headroomPercent != null ? `${preferredInfo.headroomPercent}% left` : "more headroom"}. ` +
        "Route follow-up workers to " +
        `${headroomReroute.to} until the quota resets; an explicit claude-fable-5 modelHint is treated ` +
        "as a deliberate premium pin and is never rerouted.",
    );
  }
  // Solo-spawn advisory. Legitimate solo spawns exist - a lone verifier or
  // leaf, a skeleton before a fan-out (the prompts' own endorsed pattern), a
  // targeted corrective fix after a failed verify - so the note names them as
  // fine and only nudges the under-decomposed-build case. Derive the class
  // from the tasks actually CREATED (rawWorkers entries can be silently
  // dropped above, so rawWorkers[0] may not be the surviving worker).
  const soloTaskClass = workerTaskIds.length === 1 && createdTaskClasses.length === 1
    ? createdTaskClasses[0]?.toLowerCase()
    : undefined;
  const soloIsExpected =
    soloTaskClass === "verifier" || soloTaskClass === "leaf" || soloTaskClass === "skeleton";
  if (workerTaskIds.length === 1 && !soloIsExpected) {
    notes.push(
      "Note: this batch spawned a single worker. That is right for a cohesive same-file or sequential " +
        "change, a targeted corrective fix, or a deliberate skeleton before a fan-out. For a feature with " +
        "genuinely independent slices, prefer 2-4 workers on DISJOINT allowedPaths plus a verifier, mixing " +
        "Claude and Codex so two model families cover each other's blind spots. Do not split a cohesive " +
        "change or invent files just to manufacture parallelism, but do not default to one worker out of " +
        "caution either: independent slices run together should run together.",
    );
  }
  return successResponse(id, {
    worker_task_ids: workerTaskIds,
    ...(resumedSessionCount > 0 ? { resumed_session: true } : {}),
    ...(notes.length > 0 ? { note: notes.join("\n") } : {}),
  });
}

// A long-poll loop should give up the moment the MCP client hangs up -
// otherwise a dropped connection keeps the main-process loop polling blind
// for the full 15-20 min deadline.
function clientGone(res: ServerResponse): boolean {
  return res.writableEnded || res.socket === null || res.socket.destroyed;
}

function runQuestionWasAbandoned(status: RunState["status"]): boolean {
  return status === "paused" || status === "cancelled" || status === "complete" || status === "failed";
}

async function handleOrchestratorAskUser(
  params: Record<string, unknown>,
  id: JsonRpcId,
  res: ServerResponse,
): Promise<JsonRpcResponse> {
  const runId = stringParam(params, "runId");
  if (!runId) return errorResponse(id, ERR_INVALID_PARAMS, "runId is required");
  const question = stringParam(params, "question");
  if (!question) return errorResponse(id, ERR_INVALID_PARAMS, "question is required");
  const rawOptions = Array.isArray(params.options) ? params.options : [];
  const options = rawOptions
    .filter((o): o is Record<string, unknown> => Boolean(o) && typeof o === "object")
    .slice(0, 4)
    .map((o, idx) => ({
      id: typeof o.id === "string" ? o.id : `option_${idx + 1}`,
      label: typeof o.label === "string" ? o.label : `Option ${idx + 1}`,
      description: typeof o.description === "string" ? o.description : "",
      answer: typeof o.answer === "string" ? o.answer : (typeof o.label === "string" ? o.label : `Option ${idx + 1}`),
      recommended: o.recommended === true,
    }));

  const runStore = await getRunStore();
  const beforeAsk = await runStore.getRun(runId);
  if (!beforeAsk) return errorResponse(id, ERR_INVALID_PARAMS, `Run not found: ${runId}`);
  const requestedCategory = stringParam(params, "category");
  const validCategories: ReadonlySet<RunQuestionCategory> = new Set([
    "credentials_access",
    "destructive_irreversible",
    "safety_policy",
    "irreducible_product_scope",
    "plan_approval",
  ]);
  const category =
    requestedCategory && validCategories.has(requestedCategory as RunQuestionCategory)
      ? (requestedCategory as RunQuestionCategory)
      : undefined;
  if (requestedCategory && !category) {
    return errorResponse(
      id,
      ERR_INVALID_PARAMS,
      `Unsupported human-blocker category: ${requestedCategory}`,
    );
  }
  // An approval ask must carry the content being approved. Rejecting here,
  // before any question is posted, hands the manager a retry instruction on
  // the still-open turn instead of blocking the run on a question the user
  // cannot judge ("approve the plan shown above" over collapsed reports).
  const blindAsk = blindApprovalAskProblem(question, category);
  if (blindAsk) {
    return errorResponse(id, ERR_INVALID_PARAMS, blindAsk);
  }
  // Same shape as the blind-ask guard: reject before posting so the manager
  // gets a retry instruction on its still-open turn rather than the user
  // getting a plan whose buildability nobody claims either way.
  const planValidation = parsePlanValidation(params.planValidation) ?? undefined;
  const planValidationProblem = planValidationAskProblem(category, planValidation);
  if (planValidationProblem) {
    return errorResponse(id, ERR_INVALID_PARAMS, planValidationProblem);
  }
  const source = beforeAsk.executionMode === "direct" ? "direct_worker" : "live_manager_rpc";
  const managerMode = [...beforeAsk.sparkCalls]
    .reverse()
    .find((call) => call.status === "started" && !call.completedAt)?.mode;
  let questionMessageId: string;
  try {
    const resolved = await runStore.resolveManagerQuestion({
      runId,
      message: question,
      questionOptions: options,
      category,
      reason: stringParam(params, "reason") ?? undefined,
      recommendedOptionId: stringParam(params, "recommendedOptionId") ?? undefined,
      planValidation,
      source,
      resumeStrategy: "active_rpc",
      managerMode,
      conversationEpoch: beforeAsk.conversationEpoch ?? 0,
    });
    if (resolved.action === "assumed") {
      return successResponse(id, {
        answer: resolved.assumption.selectedAnswer,
        kind: "assumption",
        assumptionId: resolved.assumption.id,
      });
    }
    questionMessageId = resolved.questionMessageId;
  } catch (err) {
    return errorResponse(id, ERR_INVALID_PARAMS, (err as Error).message);
  }

  const releaseQuestion = async (): Promise<void> => {
    try {
      await runStore.releaseRunQuestion(runId, questionMessageId);
    } catch {
      /* a concurrent answer may already have cleared this blocker */
    }
  };

  const deadline =
    Date.now() +
    (category === "plan_approval" ? PLAN_APPROVAL_TIMEOUT_MS : ASK_USER_TIMEOUT_MS);
  while (Date.now() < deadline) {
    await new Promise<void>((resolve) => setTimeout(resolve, ASK_USER_POLL_MS));
    // Client hung up - stop polling; writeJsonRpc on a dead socket is a no-op.
    if (clientGone(res)) {
      await releaseQuestion();
      return errorResponse(id, ERR_INTERNAL, "ask_user aborted: client disconnected");
    }
    const run = await runStore.getRun(runId);
    if (!run) {
      return errorResponse(id, ERR_INVALID_PARAMS, `Run vanished mid-ask: ${runId}`);
    }
    if (runQuestionWasAbandoned(run.status)) {
      return errorResponse(id, ERR_INTERNAL, "ask_user ended because the run was paused or terminated");
    }
    const answer = [...run.humanMessages]
      .reverse()
      .find(
        (m) =>
          m.author === "user" &&
          m.kind === "answer" &&
          m.answersMessageId === questionMessageId,
      );
    if (answer) {
      return successResponse(id, { answer: answer.message, kind: answer.kind });
    }
    if (
      run.status !== "blocked" ||
      run.blockedOn?.questionMessageId !== questionMessageId
    ) {
      return errorResponse(id, ERR_INTERNAL, "ask_user ended because question ownership was released");
    }
  }
  await releaseQuestion();
  return errorResponse(id, ERR_INTERNAL, "ask_user timed out waiting for human response");
}

// A worker task is "done" only in these states. Used by wait_for_workers to
// report is_terminal. `blocked` is where the worker cycle parks a task whose
// report came back partial or blocked: finished, but not accepted, so the
// manager has to decide what happens next.
const TERMINAL_WORKER_TASK_STATUSES = new Set<string>(["accepted", "blocked", "failed", "cancelled"]);

// Worker task statuses that represent REAL in-flight work - an attempt is
// scheduled, running, awaiting review, or queued to retry - so completing the
// run now would strand it (the reproduced bug: a QUEUED corrective worker was
// cancelled when codara_complete landed early). This is what gates codara_complete.
//
// Deliberately a positive "in-flight" allowlist rather than "everything not
// terminal", so the guard fails OPEN (allows completion) on statuses that are
// NOT live work and must never deadlock the coordinator:
//   - `created`: a task only lingers here when prepareWorkerTask never
//     succeeded (codara_spawn_workers' prepare threw - see ~L859) or a user
//     hand-added a task via the UI that was never launched. Such a task never
//     reaches a terminal state on its own, and NO coordinator RPC can launch,
//     retry, or cancel it - so blocking on it would make the run permanently
//     uncompletable (codara_wait_for_workers on a `created` task can only time
//     out). createWorkerTask stamps `created`; prepareWorkerTask advances to
//     `queued`, so a healthy just-spawned task is already past `created` by the
//     time the model can call codara_complete.
//   - `blocked`: a worker that reported partial or blocked work. It has
//     finished; the manager decides whether to retry, re-plan or land without
//     it, and completing over it is that decision.
//   - any future/unknown status: fail-open beats a mystery deadlock.
const IN_FLIGHT_WORKER_TASK_STATUSES = new Set<string>([
  "queued",
  "claimed",
  "running",
  "needs_review",
  "retry_queued",
]);

/**
 * Did the completion summary actually own up to removing `path`?
 *
 * Matched on the path as written and on its basename, because a manager that
 * discloses a deletion writes "removed research/codex-fast-mode/claude.md", not
 * the absolute path the final report happened to record. Deliberately generous:
 * the gate exists to end SILENT deletion, and a summary that names the file has
 * already achieved that. A false positive here costs a disclosure the user can
 * read; a false negative would wedge a run over phrasing.
 */
function summaryDisclosesPath(summary: string, path: string): boolean {
  const haystack = summary.toLowerCase();
  if (!haystack.trim() || !path) return false;
  const normalized = path.replace(/\\/g, "/").toLowerCase();
  if (haystack.includes(normalized)) return true;
  const base = normalized.slice(normalized.lastIndexOf("/") + 1);
  return base.length > 2 && haystack.includes(base);
}

/** Parsed accept_unverified, null when absent, or an error message. */
function parseAcceptUnverified(
  value: unknown,
): { reason: string; overruledVerifierTaskIds: string[] } | null | string {
  if (value === undefined || value === null) return null;
  if (typeof value !== "object" || Array.isArray(value)) {
    return "accept_unverified must be an object with reason and overruled_verifier_task_ids.";
  }
  const raw = value as Record<string, unknown>;
  const reason = typeof raw.reason === "string" ? raw.reason.trim() : "";
  const ids = Array.isArray(raw.overruled_verifier_task_ids)
    ? raw.overruled_verifier_task_ids.filter((item): item is string => typeof item === "string" && item.trim().length > 0)
    : [];
  if (!reason) return "accept_unverified.reason must say why the verifier verdicts are overruled.";
  if (ids.length === 0) return "accept_unverified.overruled_verifier_task_ids must list the verifier task ids you overrule.";
  return { reason: reason.slice(0, 2_000), overruledVerifierTaskIds: ids.map((item) => item.trim()) };
}

async function handleOrchestratorComplete(
  params: Record<string, unknown>,
  id: JsonRpcId,
): Promise<JsonRpcResponse> {
  const runId = stringParam(params, "runId");
  if (!runId) return errorResponse(id, ERR_INVALID_PARAMS, "runId is required");
  const summary = stringParam(params, "summary") ?? "";
  const runStore = await getRunStore();
  const run = await runStore.getRun(runId);
  if (!run) return errorResponse(id, ERR_INVALID_PARAMS, `Run not found: ${runId}`);
  const blocked = rejectIfAutomationRun(run, id, "codara_complete");
  if (blocked) return blocked;
  // `codara_complete` is the terminal half of the managed execution protocol,
  // not a substitute for spawning work. Rejecting it before any worker has
  // existed prevents a manager from turning a prose-only "I'll spawn..."
  // response into a successful zero-edit run. Read-only chat answers do not
  // call this tool, and completed managed runs always retain worker history.
  if (
    effectiveChatMode(run.chatMode) === "auto" &&
    (run.workerTasks ?? []).length === 0
  ) {
    return errorResponse(
      id,
      ERR_INVALID_PARAMS,
      "Cannot complete a run before any worker task exists: codara_complete is only for managed worker runs. " +
        "If you answered the user or made a small change yourself, do not call any tool: reply in natural language, which finishes the turn. " +
        "Only for substantial work: call codara_spawn_workers, wait for the workers, verify their reports, then call codara_complete.",
    );
  }
  // Guard: never complete the run while a worker task the coordinator spawned is
  // still in-flight. Completing here flips the run to `complete`, which fires the
  // "done" toast and tears the run down mid-flight - observed live: a corrective
  // worker was QUEUED after a failed attempt, then codara_complete landed and the
  // queued worker was left stranded/cancelled. Reject with an instructive,
  // structured error so the CLI coordinator waits on the stragglers first
  // (codara_wait_for_workers) and only then completes. The MCP server relays a
  // JSON-RPC error `message` back to the model as an isError tool result
  // (server.js callTool), so this reaches the model and course-corrects it. We
  // deliberately do NOT auto-cancel the stragglers here. Only genuinely in-flight
  // statuses block (see IN_FLIGHT_WORKER_TASK_STATUSES) - a never-launched
  // `created` task must not deadlock completion.
  const pendingTasks = (run.workerTasks ?? []).filter(
    (wt) => IN_FLIGHT_WORKER_TASK_STATUSES.has(wt.status),
  );
  if (pendingTasks.length > 0) {
    // A MANUAL task at needs_review deliberately still blocks completion (its
    // report is unreviewed, and only the human-review escalation question can
    // settle it), but sending the model back to codara_wait_for_workers for it
    // would be a lie: waiting can never terminalize a manual task. Name the
    // real dependency - the user's accept/fail answer - so the coordinator
    // stops burning its turn on a wait that cannot succeed.
    const manualAwaitingUser = pendingTasks.filter(
      (wt) => wt.runtimePreference === "manual" && wt.status === "needs_review",
    );
    const waitableTasks = pendingTasks.filter((wt) => !manualAwaitingUser.includes(wt));
    const manualDetail = manualAwaitingUser
      .map((wt) => `"${wt.title}" (${wt.id})`)
      .join(", ");
    if (waitableTasks.length === 0) {
      return errorResponse(
        id,
        ERR_INVALID_PARAMS,
        `Cannot complete: ${manualAwaitingUser.length} manual worker report(s) await the user's accept/fail answer: ${manualDetail}. ` +
          "Manual reports are reviewed by the user through the human-review question, not by waiting on workers. " +
          "The task leaves needs_review when the user answers; if the decision is urgent, surface it via codara_ask_user.",
      );
    }
    const detail = waitableTasks
      .map((wt) => `"${wt.title}" (${wt.id}, ${wt.status})`)
      .join(", ");
    const ids = waitableTasks.map((wt) => wt.id).join(", ");
    return errorResponse(
      id,
      ERR_INVALID_PARAMS,
      `Cannot complete: ${waitableTasks.length} worker task(s) still pending/running: ${detail}. ` +
      `Call codara_wait_for_workers with worker_task_ids [${ids}] first, then read each report and call ` +
        `codara_complete once every worker has reached a terminal state (accepted/blocked/failed/cancelled).` +
        (manualAwaitingUser.length > 0
          ? ` Additionally, ${manualAwaitingUser.length} manual worker report(s) await the user's accept/fail answer and will not settle via waiting: ${manualDetail}.`
          : ""),
    );
  }
  // A recorded plan is the manager's own definition of done, so a run cannot
  // be called complete after the first green slice of a multi-area request.
  // Runs without a plan are unaffected, and deferring with a note always
  // clears the gate.
  const openMilestones = openPlanMilestones(run.managerPlan);
  if (openMilestones.length > 0) {
    return errorResponse(
      id,
      ERR_INVALID_PARAMS,
      `Cannot complete: ${openMilestones.length} plan milestone(s) are still open: ` +
        openMilestones.map((milestone) => `${milestone.id} "${milestone.title}" (${milestone.status})`).join(", ") +
        ". Finish them, or call codara_plan_update marking each done (with evidence) or deferred (with the reason), then call codara_complete.",
    );
  }
  // Verification freshness invariant: an earlier green verifier does not cover
  // a later corrective edit. One implementation (run-store), shared with the
  // orchestrator-side terminal hops that complete a run when this tool never
  // arrives, so a manager that skips codara_complete cannot skip the rule.
  const verification = await runStore.describeVerificationFreshness(run);
  const acceptUnverified = parseAcceptUnverified(params.accept_unverified);
  if (typeof acceptUnverified === "string") {
    return errorResponse(id, ERR_INVALID_PARAMS, acceptUnverified);
  }
  // The overrule exit exists so a verdict the manager adjudicated as out of
  // contract cannot wedge the run. It must name every blocking verifier, so a
  // second failing shard is never waved through by overruling the first.
  if (!verification.ok && acceptUnverified) {
    const listed = new Set(acceptUnverified.overruledVerifierTaskIds);
    const missing = verification.blockingVerifiers.filter((verifier) => !listed.has(verifier.taskId));
    if (verification.blockingVerifiers.length === 0) {
      return errorResponse(
        id,
        ERR_INVALID_PARAMS,
        "Cannot complete with accept_unverified: no verifier returned a non-passing verdict over the current workspace; " +
          "the work simply has not been verified yet. Spawn a read-only verifier, or ask the user.",
      );
    }
    if (missing.length > 0) {
      return errorResponse(
        id,
        ERR_INVALID_PARAMS,
        "Cannot complete with accept_unverified: overruled_verifier_task_ids must list every blocking verifier. Missing: " +
          missing.map((verifier) => `"${verifier.title}" (${verifier.taskId}, ${verifier.confidence})`).join(", ") +
          ".",
      );
    }
  }
  if (!verification.ok && !acceptUnverified) {
    // A failing verifier over the current tree is named explicitly, because
    // with a scope-split round the manager may be looking at one or more GREEN
    // sibling reports and reasonably believe the round passed.
    return errorResponse(
      id,
      ERR_INVALID_PARAMS,
      verification.blockingVerifier
        ? `Cannot complete: "${verification.blockingVerifier.title}" returned ` +
            `${verification.blockingVerifier.confidence} over the current workspace. A passing verdict from ` +
            "another verifier in the same round does not cover its scope. Address its FEEDBACK/FAILED claims, " +
            "then re-verify the corrected workspace before calling codara_complete. If you adjudicated its claims as " +
            "out of contract, call codara_complete with accept_unverified naming " +
            `${verification.blockingVerifiers.map((verifier) => verifier.taskId).join(", ")}.`
        : "Cannot complete: the latest files-changing implementation does not have a newer passing verifier verdict. " +
            `Latest verifier confidence: ${verification.latestVerifierConfidence ?? "none"}. ` +
            "Spawn a read-only verifier for the corrected workspace, wait for it, and address any FEEDBACK/FAILED claims before calling codara_complete.",
    );
  }
  // Deliverable-preservation invariant: a worker's handoff[] artifacts are
  // output the run is accountable for, not scratch to tidy away before the
  // final diff looks clean. See describeMissingHandoffArtifacts for the
  // incident. Disclosure clears the gate - naming the path in the summary is
  // always a legal way forward, so a genuinely intended removal can never wedge
  // a run; only a SILENT one is refused.
  const handoffAudit = await runStore.describeMissingHandoffArtifacts(run);
  const undisclosed = handoffAudit.missing.filter(
    (artifact) => !summaryDisclosesPath(summary, artifact.path),
  );
  if (undisclosed.length > 0) {
    const detail = undisclosed
      .map((artifact) => `${artifact.path} (declared by "${artifact.taskTitle}")`)
      .join(", ");
    return errorResponse(
      id,
      ERR_INVALID_PARAMS,
      `Cannot complete: ${undisclosed.length} artifact(s) a worker declared as reusable output no longer exist: ${detail}. ` +
        "A handoff artifact is a deliverable - the worker wrote it on purpose and it may be the only thing this run produced for the user. " +
        "Restore it (every pre-worker checkpoint for this run still contains it) and call codara_complete again. " +
        "If deleting it was genuinely intended, name the exact path in your completion summary and say why, then call codara_complete again.",
    );
  }
  try {
    const applied = await runStore.applyCodaraCompleteFromManagerCall({
      runId,
      summary,
      ...(!verification.ok && acceptUnverified ? { acceptUnverified } : {}),
    });
    return successResponse(id, applied.result);
  } catch (err) {
    return errorResponse(id, ERR_INVALID_PARAMS, (err as Error).message);
  }
}

// Agent-driven automation loops: the orchestrator records whether the loop
// should run another iteration. The loop driver reads this in onTerminal. Has
// no effect on a normal (non-automation) run - the signal is simply unread.
async function handleOrchestratorRequestNextIteration(
  params: Record<string, unknown>,
  id: JsonRpcId,
): Promise<JsonRpcResponse> {
  const runId = stringParam(params, "runId");
  if (!runId) return errorResponse(id, ERR_INVALID_PARAMS, "runId is required");
  const done = params.done === true;
  const prompt = stringParam(params, "prompt") ?? undefined;
  // Slice 7: which loom node this worker executes (SPARK_NODE_ID, auto-injected
  // by the MCP server). Used by the loop driver to read only the SINK node's
  // signal in a multi-node wave; undefined for single-node looms.
  const nodeId = stringParam(params, "nodeId") ?? undefined;

  // Looms-on-Pi handoff: the agent may steer the NEXT pass's model/effort.
  // Invalid fields are dropped (never an error response - the continue/stop
  // signal must always be recorded; killing the loop over a typo'd model id
  // would be worse than ignoring the steering). Whatever survives validation
  // is honored by the loop driver for the next pass. A legacy `nextEngine`
  // from an old transcript is tolerated and ignored - the model id alone
  // selects the Pi provider.
  const requestedEngine = stringParam(params, "nextEngine") ?? undefined;
  const requestedModel = stringParam(params, "nextModel") ?? undefined;
  const requestedEffort = stringParam(params, "nextEffort") ?? undefined;
  let nextModel: string | undefined;
  let nextEffort: "minimal" | "low" | "medium" | "high" | "xhigh" | "max" | undefined;
  let warning: string | undefined;
  if (requestedEngine !== undefined || requestedModel !== undefined || requestedEffort !== undefined) {
    try {
      if (requestedModel) {
        // Trim + lowercase both families: Pi's provider gate is
        // case-sensitive, so a mixed-case handoff id would throw at the next
        // launch instead of steering it.
        const trimmed = /^gpt-/i.test(requestedModel)
          ? normalizeCodexModelId(requestedModel.trim()).toLowerCase()
          : requestedModel.trim().toLowerCase();
        if (/^(claude|gpt)-[a-z0-9.\-]+$/.test(trimmed)) {
          nextModel = trimmed;
        } else {
          warning = `nextModel "${requestedModel}" is not a claude-* or gpt-* model id; keeping the loom's own model.`;
        }
      }
      if (requestedEngine !== undefined && !nextModel) {
        warning = warning ?? "nextEngine is no longer supported: automations run on Pi; steer with nextModel instead.";
      }
      if (["minimal", "low", "medium", "high", "xhigh", "max"].includes(requestedEffort ?? "")) {
        nextEffort = requestedEffort as typeof nextEffort;
      } else if (requestedEffort !== undefined) {
        warning = warning ?? `nextEffort "${requestedEffort}" is not a valid effort level; ignored.`;
      }
      if (warning) {
        await appendEvent({
          workspaceId: "",
          type: "automation.handoff_rejected",
          payload: { runId, requestedEngine, requestedModel, requestedEffort, warning },
        }).catch(() => undefined);
      }
    } catch {
      // Validation failing must never block the continue signal.
      nextModel = undefined;
      nextEffort = undefined;
    }
  }

  try {
    const { recordAgentSignal } = await import("./orchestration/automation-loop");
    recordAgentSignal(runId, { continue: !done, prompt, nextModel, nextEffort, nodeId });
    const accepted = nextModel || nextEffort ? { nextModel, nextEffort } : undefined;
    return successResponse(id, { ok: true, continue: !done, accepted, warning });
  } catch (err) {
    return errorResponse(id, ERR_INTERNAL, (err as Error).message);
  }
}

const WAIT_FOR_WORKERS_POLL_MS = 500;
const WAIT_FOR_WORKERS_DEFAULT_TIMEOUT_MS = 10 * 60 * 1000; // 10 min default
// The documented cap, and the one a manager asking for "as long as possible"
// actually requests. It equals the long-poll ceiling exactly, which is safe
// only because the MCP client's own deadline sits a full minute above it.
const WAIT_FOR_WORKERS_MAX_TIMEOUT_MS = ORCHESTRATION_LONG_POLL_CEILING_MS;
// Composing the timeout response is not free: it re-reads every worker's final
// report off disk and peeks the manager inbox. Returning at exactly the
// requested deadline therefore puts the WRITE after it. Stop polling slightly
// early so the response is serialized inside the caller's budget.
const WAIT_FOR_WORKERS_RESPONSE_RESERVE_MS = 2_000;

async function handleOrchestratorWaitForWorkers(
  params: Record<string, unknown>,
  id: JsonRpcId,
  res: ServerResponse,
): Promise<JsonRpcResponse> {
  const runId = stringParam(params, "runId");
  if (!runId) return errorResponse(id, ERR_INVALID_PARAMS, "runId is required");
  const rawIds = Array.isArray(params.worker_task_ids) ? params.worker_task_ids : null;
  if (!rawIds || rawIds.length === 0) {
    return errorResponse(id, ERR_INVALID_PARAMS, "worker_task_ids must be a non-empty array");
  }
  const workerTaskIds = rawIds.filter((x): x is string => typeof x === "string" && x.length > 0);
  if (workerTaskIds.length === 0) {
    return errorResponse(id, ERR_INVALID_PARAMS, "worker_task_ids contained no valid string ids");
  }
  const mode = params.mode === "any" ? "any" : "all";
  const requestedTimeout =
    typeof params.timeout_ms === "number" && Number.isFinite(params.timeout_ms) && params.timeout_ms > 0
      ? Math.min(params.timeout_ms, WAIT_FOR_WORKERS_MAX_TIMEOUT_MS)
      : WAIT_FOR_WORKERS_DEFAULT_TIMEOUT_MS;
  const runStore = await getRunStore();
  const deadline =
    Date.now() + Math.max(WAIT_FOR_WORKERS_POLL_MS, requestedTimeout - WAIT_FOR_WORKERS_RESPONSE_RESERVE_MS);
  const resolveLatestReplacement = (run: RunState, requestedTaskId: string) => {
    let current = run.workerTasks.find((task) => task.id === requestedTaskId) ?? null;
    const seen = new Set<string>();
    while (current && !seen.has(current.id)) {
      seen.add(current.id);
      const replacement = [...run.workerTasks]
        .reverse()
        .find((task) => task.supersedesTaskId === current?.id);
      if (!replacement) break;
      current = replacement;
    }
    return current;
  };
  const snapshotWorkers = async (run: RunState): Promise<{
    worker_task_id: string;
    requested_worker_task_id?: string;
    task_status: string | null;
    attempt_status: string | null;
    runtime: string | null;
    started_at: string | null;
    finished_at: string | null;
    final_report_path: string | null;
    final_report: unknown;
    error: string | null;
    failure_kind: string | null;
    activity: string | null;
    activity_at: string | null;
    is_terminal: boolean;
    is_requested: boolean;
  }[]> => {
    const requested = workerTaskIds.map((wtid) => ({
      wtid,
      task: resolveLatestReplacement(run, wtid),
    }));
    // Declared-at-spawn verification: a wait on an implementation task also
    // covers the verifier the harness auto-spawned for it, so the manager's
    // single wait returns with the verdict in hand.
    const requestedTaskIds = new Set(
      requested.map((entry) => entry.task?.id).filter((value): value is string => Boolean(value)),
    );
    const attachedVerifiers = run.workerTasks
      .filter(
        (candidate) =>
          candidate.autoVerifierForTaskId && requestedTaskIds.has(candidate.autoVerifierForTaskId),
      )
      .map((task) => ({ wtid: task.id, task }));
    const entries = [
      ...requested.map((entry) => ({ ...entry, isRequested: true })),
      ...attachedVerifiers.map((entry) => ({ ...entry, isRequested: false })),
    ];
    const taskIsTerminal = (task: WorkerTask): boolean =>
      TERMINAL_WORKER_TASK_STATUSES.has(task.status) ||
      (task.status === "needs_review" && task.runtimePreference === "manual");
    return Promise.all(entries.map(async ({ wtid, task, isRequested }) => {
      const lastAttempt = task
        ? [...run.workerAttempts].reverse().find((a) => a.workerTaskId === task.id)
        : null;
      const taskStatus = task ? task.status : null;
      const report = lastAttempt?.finalReportPath
        ? await runStore.readWorkerReport(lastAttempt.finalReportPath).catch(() => null)
        : null;
      return {
        worker_task_id: task?.id ?? wtid,
        ...(task && task.id !== wtid ? { requested_worker_task_id: wtid } : {}),
        task_status: taskStatus,
        attempt_status: lastAttempt?.status ?? null,
        runtime: lastAttempt?.runtime ?? task?.runtimePreference ?? null,
        started_at: lastAttempt?.startedAt ?? null,
        finished_at: lastAttempt?.finishedAt ?? null,
        final_report_path: lastAttempt?.finalReportPath ?? null,
        final_report: report
          ? {
              status: report.status,
              summary: report.summary,
              files_changed: report.filesChanged,
              proof: report.proof.slice(0, 8),
              risks: report.risks.slice(0, 6),
              followups: report.followups.slice(0, 6),
              // Reusable work this attempt left on disk. Codara already injects
              // it into the next worker's prompt; surfacing it here lets the
              // manager see WHY a follow-up will be cheap instead of assuming
              // it must re-plan from scratch.
              ...(report.handoff?.length ? { handoff: report.handoff } : {}),
              verifier: report.verifier
                ? {
                    status: report.verifier.status,
                    confidence: report.verifier.confidence,
                    failed_claims: report.verifier.atomicClaims
                      .filter((claim) => claim.verdict === "failed")
                      .slice(0, 8),
                    unsure_claims: report.verifier.atomicClaims
                      .filter((claim) => claim.verdict === "unsure")
                      .slice(0, 8),
                    corrective_prompt: report.verifier.correctivePrompt ?? null,
                    missing_oracle: report.verifier.missingOracle ?? null,
                  }
                : null,
            }
          : null,
        ...workerAttemptDiagnostics(lastAttempt),
        is_requested: isRequested,
        // A MANUAL task never advances past needs_review on its own: no
        // manager session reviews it, and its resolution comes from the
        // human-review escalation question (run-store's cycle completion). A
        // waiting coordinator must not hold to the timeout ceiling on a state
        // only the user can move; return with the report and the honest
        // needs_review status so the manager can read it and act.
        is_terminal:
          taskStatus !== null &&
          task != null &&
          taskIsTerminal(task) &&
          // An accepted implementation whose declared verifier has not been
          // minted yet is NOT settled: the auto-spawn is imminent, and
          // returning "all_terminal" in that gap would hand the manager a
          // wait result missing the verdict its brief paid for. The harness
          // spawns one only for a complete report that changed files; a
          // partial or blocked report accepted by the execute-mode cycle
          // never gets one, and holding for it froze the wait to its timeout.
          !(
            task != null &&
            task.taskClass !== "verifier" &&
            typeof task.verifierBrief === "string" &&
            task.status === "accepted" &&
            report?.status === "complete" &&
            (report?.filesChanged.length ?? 0) > 0 &&
            !run.workerTasks.some((candidate) => candidate.autoVerifierForTaskId === task.id)
          ) &&
          (!isRequested ||
            run.workerTasks
              .filter((candidate) => candidate.autoVerifierForTaskId === task.id)
              .every(taskIsTerminal)),
      };
    }));
  };
  const firstRun = await runStore.getRun(runId);
  if (!firstRun) return errorResponse(id, ERR_INVALID_PARAMS, `Run not found: ${runId}`);
  const blocked = rejectIfAutomationRun(firstRun, id, "codara_wait_for_workers");
  if (blocked) return blocked;
  const unknownIds = workerTaskIds.filter(
    (wtid) => !firstRun.workerTasks.some((wt) => wt.id === wtid),
  );
  if (unknownIds.length > 0) {
    return errorResponse(
      id,
      ERR_INVALID_PARAMS,
      `unknown worker_task_ids: ${unknownIds.join(", ")}`,
    );
  }
  // User messages typed during this wait are NEVER delivered into the live
  // turn: they stay queued and the next turn carries them. Send now aborts the
  // turn, which hangs this client up (clientGone below). The wait therefore
  // only reports worker state and the manager inbox.
  const waitResult = async (
    snapshot: Awaited<ReturnType<typeof snapshotWorkers>>,
    reason: string,
  ): Promise<JsonRpcResponse> =>
    successResponse(id, {
      workers: snapshot.map(({ is_terminal: _t, is_requested: _r, ...rest }) => rest),
      manager_messages: await peekManagerInbox(runStore, runId),
      reason,
    });
  while (Date.now() < deadline) {
    // Client hung up - stop polling rather than block the loop for ~20 min.
    // Queued user messages are untouched by this return: the follow-up
    // scheduler and the next turn start own their delivery.
    if (clientGone(res)) {
      return errorResponse(id, ERR_INTERNAL, "wait_for_workers aborted: client disconnected");
    }
    const run = await runStore.getRun(runId);
    if (!run) return errorResponse(id, ERR_INVALID_PARAMS, `Run vanished mid-wait: ${runId}`);
    const snapshot = await snapshotWorkers(run);
    const requested = snapshot.filter((worker) => worker.is_requested);
    const terminalCount = requested.filter((worker) => worker.is_terminal).length;
    if (mode === "any" && terminalCount > 0) {
      return await waitResult(snapshot, "any_terminal");
    }
    if (mode === "all" && terminalCount === requested.length) {
      return await waitResult(snapshot, "all_terminal");
    }
    await new Promise<void>((resolve) => setTimeout(resolve, WAIT_FOR_WORKERS_POLL_MS));
  }
  const finalRun = await runStore.getRun(runId);
  const finalSnapshot = await snapshotWorkers(finalRun ?? firstRun);
  return await waitResult(finalSnapshot, "timeout");
}

// Collect the manager's unread inbox (worker→manager messages and worker `all`
// broadcasts) at wait return time WITHOUT marking read: the wait response can
// be lost after this point (client socket drop, manager CLI turn timeout), and
// a destructive read there would silently swallow a blocked worker's question
// forever. Messages therefore re-surface on later waits until the manager
// acknowledges them via codara_check_messages (the only mark-read reader).
// Failures are swallowed - a mailbox hiccup must never fail the wait.
async function peekManagerInbox(
  runStore: Awaited<ReturnType<typeof getRunStore>>,
  runId: string,
): Promise<unknown[]> {
  try {
    return await runStore.readManagerInbox(runId, { markRead: false });
  } catch {
    return [];
  }
}

async function handleOrchestratorMessageWorkers(
  params: Record<string, unknown>,
  id: JsonRpcId,
): Promise<JsonRpcResponse> {
  const runId = stringParam(params, "runId");
  if (!runId) return errorResponse(id, ERR_INVALID_PARAMS, "runId is required");
  const to = stringParam(params, "to");
  if (!to) return errorResponse(id, ERR_INVALID_PARAMS, "to is required (a worker_task_id or \"all\")");
  const body = stringParam(params, "body");
  if (!body) return errorResponse(id, ERR_INVALID_PARAMS, "body is required");
  const subject = stringParam(params, "subject") ?? "";
  const runStore = await getRunStore();
  const run = await runStore.getRun(runId);
  if (!run) return errorResponse(id, ERR_INVALID_PARAMS, `Run not found: ${runId}`);
  const blocked = rejectIfAutomationRun(run, id, "codara_message_workers");
  if (blocked) return blocked;
  // Guard against addressing a worker that isn't in this run; "all" is always
  // valid (broadcast to the whole batch's mailbox).
  const recipient = to === "all" ? undefined : run.workerTasks.find((wt) => wt.id === to);
  if (to !== "all" && !recipient) {
    return errorResponse(id, ERR_INVALID_PARAMS, `unknown worker_task_id: ${to}`);
  }
  // Deliver regardless, but warn when the recipient will likely never read it:
  // solo-spawned workers were never briefed on the mailbox (no peer-comms
  // guidance in their prompt), and terminal workers are gone. Without the
  // warning the ok:true reads as "steering landed" - false confidence.
  let warning: string | undefined;
  if (recipient) {
    if (TERMINAL_WORKER_TASK_STATUSES.has(recipient.status)) {
      warning = `recipient ${to} is already terminal (${recipient.status}); the message will not be read`;
    } else if (!recipient.canRunParallel) {
      warning = `recipient ${to} was spawned solo and is not briefed on the mailbox; it is unlikely to read this (its prompt already contains its full task)`;
    }
  }
  try {
    const { id: messageId } = await runStore.sendManagerMessage(runId, to, subject, body);
    return successResponse(id, warning ? { ok: true, message_id: messageId, to, warning } : { ok: true, message_id: messageId, to });
  } catch (err) {
    return errorResponse(id, ERR_INTERNAL, (err as Error).message);
  }
}

async function handleOrchestratorCheckMessages(
  params: Record<string, unknown>,
  id: JsonRpcId,
): Promise<JsonRpcResponse> {
  const runId = stringParam(params, "runId");
  if (!runId) return errorResponse(id, ERR_INVALID_PARAMS, "runId is required");
  const runStore = await getRunStore();
  const run = await runStore.getRun(runId);
  if (!run) return errorResponse(id, ERR_INVALID_PARAMS, `Run not found: ${runId}`);
  const blocked = rejectIfAutomationRun(run, id, "codara_check_messages");
  if (blocked) return blocked;
  try {
    const messages = await runStore.readManagerInbox(runId, { markRead: true });
    return successResponse(id, { messages });
  } catch (err) {
    return errorResponse(id, ERR_INTERNAL, (err as Error).message);
  }
}

async function handleOrchestratorGetWorkerStatus(
  params: Record<string, unknown>,
  id: JsonRpcId,
): Promise<JsonRpcResponse> {
  const runId = stringParam(params, "runId");
  if (!runId) return errorResponse(id, ERR_INVALID_PARAMS, "runId is required");
  const workerTaskId = stringParam(params, "worker_task_id");
  if (!workerTaskId) return errorResponse(id, ERR_INVALID_PARAMS, "worker_task_id is required");
  const runStore = await getRunStore();
  const run = await runStore.getRun(runId);
  if (!run) {
    return errorResponse(id, ERR_INVALID_PARAMS, `Run not found: ${runId}`);
  }
  const blocked = rejectIfAutomationRun(run, id, "codara_get_worker_status");
  if (blocked) return blocked;
  try {
    const task = run.workerTasks.find((wt) => wt.id === workerTaskId);
    if (!task) {
      return errorResponse(id, ERR_INVALID_PARAMS, `unknown worker_task_id: ${workerTaskId}`);
    }
    const lastAttempt = [...run.workerAttempts]
      .reverse()
      .find((a) => a.workerTaskId === workerTaskId);
    const report = lastAttempt?.finalReportPath
      ? await runStore.readWorkerReport(lastAttempt.finalReportPath).catch(() => null)
      : null;
    return successResponse(id, {
      worker_task_id: workerTaskId,
      task_status: task.status,
      attempt_status: lastAttempt?.status ?? null,
      runtime: lastAttempt?.runtime ?? task.runtimePreference,
      started_at: lastAttempt?.startedAt ?? null,
      finished_at: lastAttempt?.finishedAt ?? null,
      final_report_path: lastAttempt?.finalReportPath ?? null,
      final_report_status: report?.status ?? null,
      final_report_summary: report?.summary ?? null,
      ...workerAttemptDiagnostics(lastAttempt),
    });
  } catch (err) {
    return errorResponse(id, ERR_INVALID_PARAMS, (err as Error).message);
  }
}

// Provider stderr can be long; the manager needs the gist to tell the user why,
// not the whole dump.
const WORKER_ERROR_SNIPPET_CHARS = 500;

/**
 * Why an attempt failed and what a live one is doing, for the manager's wait
 * and status calls. Without these a worker that died before writing a report
 * reads as a bare "failed", and a slow one as nothing but timestamps.
 * runtimeActivity only exists on the cached in-memory run, which is what
 * runStore.getRun returns.
 */
function workerAttemptDiagnostics(attempt: WorkerAttempt | null | undefined): {
  error: string | null;
  failure_kind: string | null;
  activity: string | null;
  activity_at: string | null;
} {
  const error = attempt?.error?.trim();
  return {
    error: error
      ? error.length > WORKER_ERROR_SNIPPET_CHARS
        ? `${error.slice(0, WORKER_ERROR_SNIPPET_CHARS)}...`
        : error
      : null,
    failure_kind: attempt?.failureKind ?? null,
    activity: attempt?.runtimeActivity ?? null,
    activity_at: attempt?.runtimeActivityAt ?? null,
  };
}

// ---------------------------------------------------------------------------
// Automation (loom) handlers. The MCP server proxies the codara_*_automation
// tools to these automation.* RPCs, and both the Automations Hub assist chat
// (SPARK_MCP_MODE=automation) and an ordinary auto/execute chat carry them, so
// the user can have Cora build and manage a loom in the conversation they are
// already in. What still fences them: the roster keeps them away from workers
// and studio sub-agents, every handler resolves the run by runId, loadJobForRun
// pins each loom to the calling chat's workspace, and requestUserConsent gates
// every mutation of an existing loom on an explicit in-chat approval.
// ---------------------------------------------------------------------------

const AUTOMATION_WAIT_POLL_MS = 2000;
const AUTOMATION_WAIT_DEFAULT_TIMEOUT_MS = 10 * 60 * 1000; // 10 min
// 19 min, deliberately UNDER the MCP server's 20-min transport timeout in
// postJsonRpc - so a max-length wait still returns a clean reason:"timeout"
// snapshot instead of the client tearing the socket down first.
const AUTOMATION_WAIT_MAX_TIMEOUT_MS = 19 * 60 * 1000;

/**
 * Whether an automation has reached a state worth returning to a waiting
 * architect. "stopped"/"blocked" are unambiguously terminal. "idle" is
 * overloaded - it is BOTH the pre-run resting state (iteration 0, never fired)
 * AND the between-iterations parking state of a cadence loop (nextFireAt
 * armed). We must only treat "idle" as "this run settled" when at least one
 * iteration has completed AND the loop is not waiting to fire again, otherwise
 * the waiter would report a not-yet-started automation, or a mid-cadence pause,
 * as a finished run.
 */
function isAutomationSettled(job: ScheduledJob): boolean {
  const status = job.state?.status ?? "idle";
  if (status === "stopped" || status === "blocked") return true;
  if (status === "idle") {
    const ranAtLeastOnce = (job.state?.iteration ?? 0) > 0;
    const waitingToFireAgain = Boolean(job.state?.nextFireAt);
    // currentRunId is cleared by finalize() but still set during the brief
    // resumeJob() paused→idle flip that precedes resumeLoop's re-decide, so
    // requiring it absent avoids reporting an about-to-relaunch loop as done.
    const hasLiveRun = Boolean(job.state?.currentRunId);
    return ranAtLeastOnce && !waitingToFireAgain && !hasLiveRun;
  }
  return false;
}

/**
 * Symmetric guard for the worker-orchestration RPCs (spawn/complete/wait/
 * get_status). Automation mode is sold as read-only on the workspace - it may
 * only manage automations - so a chat in that mode must not be able to spawn,
 * complete, or steer execute-mode workers. On the Codex backend the globally-
 * installed MCP has no per-run env, so a Codex automation chat still SEES the
 * execute roster; this is the enforcement boundary for it (Claude automation
 * chats never see these tools - their per-run MCP config is mode-scoped).
 * Returns an error response to short-circuit, or null when the run may proceed.
 */
function rejectIfAutomationRun(
  run: RunState,
  id: JsonRpcId,
  toolName: string,
): JsonRpcResponse | null {
  if (run.chatMode !== "automation") return null;
  return errorResponse(
    id,
    ERR_INVALID_PARAMS,
    `${toolName} is not available in Automation mode (this chat is read-only on the workspace and may only manage automations). Switch the chat to Execute mode to drive workers.`,
  );
}

/**
 * Shared guard for every automation.* handler. Resolves the calling run.
 *
 * There is deliberately NO chat-mode check here any more: Cora manages
 * automations from an ordinary auto/execute chat, which is the whole point of
 * shipping the automation roster outside Automation mode. The remaining fences
 * are the ones that still mean something:
 *   - the ROSTER: only the automation and execute MCP modes carry these tools,
 *     so a worker (SPARK_MCP_MODE=worker) and a plain studio sub-agent never see
 *     them. Same shape as board_update / whiteboard_update, and it is the only
 *     worker fence available: a structured worker inherits its loom run's
 *     SPARK_RUN_ID, so a worker call is indistinguishable from its manager's
 *     here.
 *   - loadJobForRun: a chat may only touch looms in its OWN workspace.
 *   - requestUserConsent: every mutation of an EXISTING loom needs the user's
 *     explicit in-chat approval.
 * Returns the loaded run on success, or a ready-to-return error response.
 */
async function resolveAutomationCallerRun(
  params: Record<string, unknown>,
  id: JsonRpcId,
): Promise<{ run: RunState } | { error: JsonRpcResponse }> {
  const runId = stringParam(params, "runId");
  if (!runId) return { error: errorResponse(id, ERR_INVALID_PARAMS, "runId is required") };
  const runStore = await getRunStore();
  const run = await runStore.getRun(runId);
  if (!run) return { error: errorResponse(id, ERR_INVALID_PARAMS, `Run not found: ${runId}`) };
  if (runProjectPolicyMode(run) === "untrusted-pull-request") {
    return {
      error: errorResponse(
        id,
        ERR_FORBIDDEN,
        "automations are unavailable for an imported pull-request run",
      ),
    };
  }
  return { run };
}

/**
 * Resolve an automation by id AND enforce that it belongs to the calling
 * chat's workspace. The Automations Hub only ever shows looms whose
 * `input.workspaceId` matches the active workspace (AutomationsHub filters on
 * exactly this field), so an architect chat must see and mutate the same set -
 * otherwise it "sees" (and could edit/delete) looms from other workspaces the
 * user can't even see in the panel, which produced the phantom-duplicate report.
 * Returns the loaded job on success, or a ready-to-return error response
 * (not-found, or a helpful "belongs to a different workspace" message).
 */
async function loadJobForRun(
  automationId: string,
  run: RunState,
  id: JsonRpcId,
): Promise<{ job: ScheduledJob } | { error: JsonRpcResponse }> {
  const { getJob } = await getScheduler();
  const job = await getJob(automationId);
  if (!job) {
    return { error: errorResponse(id, ERR_INVALID_PARAMS, `automation not found: ${automationId}`) };
  }
  if (job.input?.workspaceId !== run.workspaceId) {
    return {
      error: errorResponse(
        id,
        ERR_INVALID_PARAMS,
        `automation "${job.name}" (${automationId}) belongs to a different workspace and can't be accessed or changed from this chat. ` +
          `Only automations in this chat's workspace are available; call codara_list_automations to see them.`,
      ),
    };
  }
  return { job };
}

// ── Consent gate for destructive automation edits ───────────────────────────
// The architect model may freely CREATE looms, but it must not modify or delete
// an EXISTING loom without the user's explicit approval - enforced here on the
// server so the model cannot bypass it via prompt injection. Mechanism mirrors
// handleOrchestratorAskUser: post a blocking `question` message with quick-pick
// options, then long-poll the run's humanMessages for the user's answer, giving
// up if the MCP client disconnects (clientGone) or the deadline passes.
const CONSENT_POLL_MS = 500;
const CONSENT_TIMEOUT_MS = 15 * 60 * 1000; // 15 min - matches ask_user's AFK budget
// Explicit affirmatives only. Anything else (including "Deny", "Not now", a
// stray chat message, or free-form text) FAILS SAFE to a decline - a consent
// gate must never treat ambiguity as approval.
const CONSENT_ALLOW_ANSWERS: ReadonlySet<string> = new Set([
  "allow",
  "approve",
  "approved",
  "yes",
  "confirm",
  "ok",
]);

/**
 * Post a consent question and block until the user answers. Returns
 * `{ approved: true }` only on an explicit affirmative; otherwise returns
 * `{ approved: false, response }` with a ready-to-return response the caller
 * hands straight back to the model:
 *   - decline / timeout → an error-SHAPED SUCCESS `{ approved:false, message }`
 *     so the model can read it and narrate to the user instead of retrying.
 *   - client disconnected / run vanished → a JSON-RPC error (the socket is
 *     usually already dead, so this is a no-op write, same as ask_user).
 *
 * NOTE: the run-store's question normalizer discards option sets with fewer than
 * 3 entries and substitutes generic fallbacks, so we always supply three (one
 * allow + two decline variants) to guarantee the real Allow/Deny buttons render.
 */
// One consent gate per run at a time. Claude/Codex issue parallel tool_use
// blocks, and the MCP server services each tools/call as an independent HTTP
// request - without serialization, two gates could poll concurrently and a
// single Allow click would approve BOTH (the UI only surfaces the latest open
// question, so the user would never even see the second one).
const pendingConsentRuns = new Set<string>();

async function requestUserConsent(opts: {
  runStore: Awaited<ReturnType<typeof getRunStore>>;
  runId: string;
  res: ServerResponse;
  id: JsonRpcId;
  question: string;
  denyMessage: string;
  reason?: string;
}): Promise<{ approved: true } | { approved: false; response: JsonRpcResponse }> {
  const { runStore, runId, res, id, question, denyMessage } = opts;
  if (pendingConsentRuns.has(runId)) {
    return {
      approved: false,
      response: successResponse(id, {
        approved: false,
        message:
          "Another change is already awaiting the user's approval in this chat. " +
          "Wait for that answer before requesting a new one. Do not retry immediately.",
      }),
    };
  }
  pendingConsentRuns.add(runId);
  try {
    // Unique clientMessageId per ask: identifies the question message we just
    // posted (so answers can be matched to IT), and marks a re-ask with
    // identical diff text as a distinct question for the dedup swallow.
    const askClientId = `consent-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    let questionMessageId: string | undefined;
    try {
      const posted = await runStore.postRunQuestion({
        runId,
        clientMessageId: askClientId,
        message: question,
        questionOptions: [
          { id: "allow", label: "Allow", description: "Apply this change now", answer: "Allow", recommended: true },
          { id: "deny", label: "Deny", description: "Do not make this change", answer: "Deny" },
          { id: "not_now", label: "Not now", description: "Skip this change for now", answer: "Not now" },
        ],
        category: "destructive_irreversible",
        reason: opts.reason ?? "Changing an automation requires explicit user approval.",
        recommendedOptionId: "allow",
        source: "consent_gate",
        resumeStrategy: "active_rpc",
      });
      questionMessageId = posted.questionMessageId;
    } catch (err) {
      return { approved: false, response: errorResponse(id, ERR_INVALID_PARAMS, (err as Error).message) };
    }
    if (!questionMessageId) {
      // The ask was swallowed (shouldn't happen with a unique clientMessageId,
      // but a gate polling for an invisible question would hang 15 minutes).
      return {
        approved: false,
        response: errorResponse(id, ERR_INTERNAL, "consent question could not be posted"),
      };
    }

    const deadline = Date.now() + CONSENT_TIMEOUT_MS;
    while (Date.now() < deadline) {
      await new Promise<void>((resolve) => setTimeout(resolve, CONSENT_POLL_MS));
      if (clientGone(res)) {
        await runStore.releaseRunQuestion(runId, questionMessageId).catch(() => undefined);
        return {
          approved: false,
          response: errorResponse(id, ERR_INTERNAL, "consent request aborted: client disconnected"),
        };
      }
      const run = await runStore.getRun(runId);
      if (!run) {
        return {
          approved: false,
          response: errorResponse(id, ERR_INVALID_PARAMS, `Run vanished mid-consent: ${runId}`),
        };
      }
      // Cancellation or an explicit pause always wins over a linked Allow that
      // may have landed just before this poll tick. Never mutate automations from
      // a consent request whose run is no longer active.
      if (runQuestionWasAbandoned(run.status)) {
        return {
          approved: false,
          response: successResponse(id, {
            approved: false,
            message: "The run was paused or cancelled, so this change was NOT applied.",
          }),
        };
      }
      // ONLY answers explicitly linked to THIS question count. An unlinked
      // affirmative - the user answering some other question the model asked
      // in the same turn, or typing a casual "ok" into the chat - must never
      // approve a change. (Without the link, codara_ask_user("…yes/no?") fired
      // alongside the gated call could harvest the user's "yes" - a live
      // bypass found in adversarial review.)
      const answer = [...run.humanMessages]
        .reverse()
        .find(
          (m) =>
            m.author === "user" &&
            m.kind === "answer" &&
            m.answersMessageId === questionMessageId,
        );
      if (answer) {
        const normalized = answer.message.trim().toLowerCase();
        if (CONSENT_ALLOW_ANSWERS.has(normalized)) return { approved: true };
        // Linked but not an affirmative: Deny, Not now, or free-form typed
        // into this question's card - all fail safe to a decline.
        return { approved: false, response: successResponse(id, { approved: false, message: denyMessage }) };
      }
      if (
        run.status !== "blocked" ||
        run.blockedOn?.questionMessageId !== questionMessageId
      ) {
        return {
          approved: false,
          response: successResponse(id, {
            approved: false,
            message: "Question ownership ended before approval, so this change was NOT applied.",
          }),
        };
      }
    }
    await runStore.releaseRunQuestion(runId, questionMessageId).catch(() => undefined);
    return {
      approved: false,
      response: successResponse(id, {
        approved: false,
        message:
          "No response from the user before the request timed out, so the change was NOT applied. " +
          "Ask the user again if they still want it.",
      }),
    };
  } finally {
    pendingConsentRuns.delete(runId);
  }
}

// ── Workflows (workflow.*) ──────────────────────────────────────────────────
// Cora proposes a workflow script and runs it only after the user approves it
// in the chat: workflow.run and workflow.save post the same linked consent
// question the automation mutators use, with the dry-run estimate in it, so
// the model cannot start agents or write files on its own say-so.

let workflowDriverMod: typeof import("./orchestration/workflow-driver") | null = null;
async function getWorkflowDriver(): Promise<typeof import("./orchestration/workflow-driver")> {
  workflowDriverMod ??= await import("./orchestration/workflow-driver");
  return workflowDriverMod;
}

const WORKFLOW_WAIT_DEFAULT_TIMEOUT_MS = 10 * 60_000;
const WORKFLOW_WAIT_MAX_TIMEOUT_MS = 19 * 60_000;
const WORKFLOW_WAIT_POLL_MS = 1_000;
const WORKFLOW_RESULT_MAX_CHARS = 64_000;

async function resolveWorkflowCallerRun(
  params: Record<string, unknown>,
  id: JsonRpcId,
): Promise<{ run: RunState; cwd: string; workspaceName: string } | { error: JsonRpcResponse }> {
  const runId = stringParam(params, "runId");
  if (!runId) return { error: errorResponse(id, ERR_INVALID_PARAMS, "runId is required") };
  const runStore = await getRunStore();
  const run = await runStore.getRun(runId);
  if (!run) return { error: errorResponse(id, ERR_INVALID_PARAMS, `Run not found: ${runId}`) };
  if (runProjectPolicyMode(run) === "untrusted-pull-request") {
    return { error: errorResponse(id, ERR_FORBIDDEN, "workflows are unavailable for an imported pull-request run") };
  }
  if (run.workflow || run.automationId) {
    return { error: errorResponse(id, ERR_FORBIDDEN, "workflows can only be started from a Cora chat") };
  }
  const cwd =
    typeof run.settingsSnapshot?.workspaceCwd === "string" ? (run.settingsSnapshot.workspaceCwd as string) : null;
  if (!cwd) {
    return { error: errorResponse(id, ERR_INVALID_PARAMS, "Could not resolve this chat's workspace directory.") };
  }
  const snapshotName =
    typeof run.settingsSnapshot?.workspaceName === "string" ? (run.settingsSnapshot.workspaceName as string).trim() : "";
  return { run, cwd, workspaceName: snapshotName || "workspace" };
}

async function loadWorkflowRunForCaller(
  caller: RunState,
  params: Record<string, unknown>,
  id: JsonRpcId,
): Promise<{ run: RunState } | { error: JsonRpcResponse }> {
  const workflowRunId = stringParam(params, "workflow_run_id");
  if (!workflowRunId) return { error: errorResponse(id, ERR_INVALID_PARAMS, "workflow_run_id is required") };
  const runStore = await getRunStore();
  const run = await runStore.getRun(workflowRunId);
  if (!run?.workflow) return { error: errorResponse(id, ERR_INVALID_PARAMS, `Not a workflow run: ${workflowRunId}`) };
  if (run.workspaceId !== caller.workspaceId) {
    return { error: errorResponse(id, ERR_INVALID_PARAMS, "That workflow run belongs to a different workspace.") };
  }
  return { run };
}

function workflowCapsParam(params: Record<string, unknown>): Partial<WorkflowCaps> {
  const caps: Partial<WorkflowCaps> = {};
  const maxAgents = optionalNumberParam(params, "max_agents");
  const concurrency = optionalNumberParam(params, "concurrency");
  const tokenCeiling = optionalNumberParam(params, "token_ceiling");
  const usdCeiling = optionalNumberParam(params, "usd_ceiling");
  if (maxAgents !== null) caps.maxAgents = maxAgents;
  if (concurrency !== null) caps.concurrency = concurrency;
  if (tokenCeiling !== null) caps.tokenCeiling = tokenCeiling;
  if (usdCeiling !== null) caps.usdCeiling = usdCeiling;
  return caps;
}

function compactTokenCount(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${Math.round(n / 1_000)}k`;
  return String(n);
}

function summarizeWorkflowTree(info: WorkflowRunInfo): Record<string, unknown> {
  const phases = (info.tree?.phases ?? []).map((phase) => {
    const count = (status: string) => phase.calls.filter((call) => call.status === status).length;
    return {
      title: phase.title,
      agents: phase.calls.length,
      done: count("done"),
      running: count("running"),
      queued: count("queued"),
      nulls: count("null") + count("skipped") + count("error"),
      cached: phase.calls.filter((call) => call.cached).length,
    };
  });
  const problems = (info.tree?.phases ?? [])
    .flatMap((phase) => phase.calls)
    .filter((call) => (call.status === "null" || call.status === "error") && call.note)
    .slice(0, 10)
    .map((call) => ({ seq: call.seq, label: call.label, status: call.status, note: call.note }));
  return {
    phases,
    problems,
    latest_logs: (info.tree?.logs ?? []).slice(-5),
    ...(info.tree?.memoryWait ? { waiting_for_memory: info.tree.memoryWait } : {}),
  };
}

function workflowStatusPayload(status: WorkflowRunStatus): Record<string, unknown> {
  const info = status.workflow;
  let result: unknown;
  let resultTruncated = false;
  if (status.result !== undefined) {
    const text = JSON.stringify(status.result ?? null);
    if (text.length > WORKFLOW_RESULT_MAX_CHARS) {
      result = `${text.slice(0, WORKFLOW_RESULT_MAX_CHARS)}...`;
      resultTruncated = true;
    } else {
      result = status.result;
    }
  }
  return {
    workflow_run_id: status.runId,
    name: info.name,
    state: info.state,
    agents: info.counts,
    tokens: info.spent.inputTokens + info.spent.outputTokens,
    usd: Math.round(info.spent.usd * 100) / 100,
    ...(info.error ? { error: info.error } : {}),
    ...summarizeWorkflowTree(info),
    ...(result !== undefined ? { result, ...(resultTruncated ? { result_truncated: true } : {}) } : {}),
  };
}

async function handleWorkflowList(params: Record<string, unknown>, id: JsonRpcId): Promise<JsonRpcResponse> {
  const caller = await resolveWorkflowCallerRun(params, id);
  if ("error" in caller) return caller.error;
  const driver = await getWorkflowDriver();
  const list = await driver.listWorkflows(caller.cwd);
  return successResponse(id, {
    workflows: list.map((entry) => ({
      id: entry.id,
      name: entry.name,
      source: entry.source,
      ...(entry.meta
        ? {
            description: entry.meta.description,
            when_to_use: entry.meta.whenToUse,
            phases: entry.meta.phases?.map((phase) => phase.title),
            args: entry.meta.args,
          }
        : {}),
      ...(entry.error ? { error: entry.error } : {}),
      ...(entry.shadowed ? { shadowed: true } : {}),
    })),
  });
}

async function handleWorkflowGet(params: Record<string, unknown>, id: JsonRpcId): Promise<JsonRpcResponse> {
  const caller = await resolveWorkflowCallerRun(params, id);
  if ("error" in caller) return caller.error;
  const name = stringParam(params, "name");
  if (!name) return errorResponse(id, ERR_INVALID_PARAMS, "name is required");
  const driver = await getWorkflowDriver();
  const entry = await driver.getWorkflow(name, caller.cwd);
  if (!entry) return errorResponse(id, ERR_INVALID_PARAMS, `No saved workflow named ${name}`);
  return successResponse(id, {
    id: entry.id,
    name: entry.name,
    source: entry.source,
    meta: entry.meta ?? null,
    ...(entry.error ? { error: entry.error } : {}),
    source_text: entry.source_text,
  });
}

async function handleWorkflowCheck(params: Record<string, unknown>, id: JsonRpcId): Promise<JsonRpcResponse> {
  const caller = await resolveWorkflowCallerRun(params, id);
  if ("error" in caller) return caller.error;
  const name = stringParam(params, "name");
  const source = typeof params.source === "string" ? params.source : undefined;
  if (!name && !source) return errorResponse(id, ERR_INVALID_PARAMS, "name or source is required");
  const driver = await getWorkflowDriver();
  const checked = await driver.checkWorkflow({
    workflow: name ?? undefined,
    source,
    args: params.args,
    caps: workflowCapsParam(params),
    cwd: caller.cwd,
  });
  return successResponse(id, checked);
}

const WORKFLOW_CONSENT_ARGS_CHARS = 600;

function describeWorkflowForConsent(
  meta: WorkflowMeta,
  estimate: WorkflowEstimate | undefined,
  caps: WorkflowCaps,
  args: unknown,
): string {
  const lines = [`Cora wants to run the workflow "${meta.name}": ${meta.description}`];
  // The args steer every prompt the script builds, so the user approves them
  // too, not only the name and the description the script gives itself.
  if (args !== undefined && args !== null) {
    let text: string;
    try {
      text = JSON.stringify(args) ?? String(args);
    } catch {
      text = String(args);
    }
    lines.push(
      `Args: ${text.length > WORKFLOW_CONSENT_ARGS_CHARS ? `${text.slice(0, WORKFLOW_CONSENT_ARGS_CHARS)}...` : text}`,
    );
  }
  if (meta.phases?.length) {
    lines.push(
      `Phases: ${meta.phases.map((phase) => (phase.detail ? `${phase.title} (${phase.detail})` : phase.title)).join(", ")}`,
    );
  }
  if (estimate) {
    lines.push(
      `Agents: about ${estimate.agents}${estimate.unbounded ? " or more" : ""} (stops at ${caps.maxAgents}), ` +
        `${caps.concurrency} at a time`,
    );
    if (estimate.models.length > 0) {
      lines.push(
        `Models: ${estimate.models
          .map((entry) => `${entry.model} ${entry.effort} x${entry.agents}${entry.connected ? "" : " (not connected)"}`)
          .join(", ")}`,
      );
    }
    if (estimate.isolated > 0) lines.push(`Isolated agents: ${estimate.isolated}, each on its own codara/wf/ branch`);
    if (estimate.heavy > 0) lines.push(`Heavy agents (builds, full test runs): ${estimate.heavy}, one at a time`);
    lines.push(
      `Rough tokens: ${compactTokenCount(estimate.tokens.low)} to ${compactTokenCount(estimate.tokens.high)}` +
        (estimate.usd.high > 0 ? ` (about $${estimate.usd.low} to $${estimate.usd.high} at API prices)` : ""),
    );
    for (const warning of estimate.warnings.slice(0, 4)) lines.push(`Note: ${warning}`);
  }
  if (caps.tokenCeiling !== null) lines.push(`Token ceiling: ${compactTokenCount(caps.tokenCeiling)}`);
  if (caps.usdCeiling !== null) lines.push(`USD ceiling: $${caps.usdCeiling}`);
  lines.push("", "Run this workflow?");
  return lines.join("\n");
}

async function handleWorkflowRun(
  params: Record<string, unknown>,
  id: JsonRpcId,
  res: ServerResponse,
): Promise<JsonRpcResponse> {
  const caller = await resolveWorkflowCallerRun(params, id);
  if ("error" in caller) return caller.error;
  const name = stringParam(params, "name");
  const source = typeof params.source === "string" ? params.source : undefined;
  if (!name && !source) return errorResponse(id, ERR_INVALID_PARAMS, "name or source is required");
  const driver = await getWorkflowDriver();
  const caps = workflowCapsParam(params);
  const checked = await driver.checkWorkflow({ workflow: name ?? undefined, source, args: params.args, caps, cwd: caller.cwd });
  if (!checked.ok || !checked.meta) {
    return successResponse(id, {
      approved: false,
      started: false,
      message: "The workflow did not pass its check, so nothing was asked or started. Fix these errors first.",
      errors: checked.errors,
      warnings: checked.warnings,
    });
  }
  const effectiveCaps = clampWorkflowCaps(caps, {
    concurrency: checked.meta.caps?.concurrency ?? WORKFLOW_DEFAULTS.concurrency,
    maxAgents: checked.meta.caps?.maxAgents ?? WORKFLOW_DEFAULTS.maxAgents,
    tokenCeiling: null,
    usdCeiling: null,
  });
  const runStore = await getRunStore();
  const consent = await requestUserConsent({
    runStore,
    runId: caller.run.id,
    res,
    id,
    question: describeWorkflowForConsent(checked.meta, checked.estimate, effectiveCaps, params.args),
    denyMessage:
      `The user declined, so the workflow "${checked.meta.name}" was not started. ` +
      "Do not retry it; ask the user how they would like to proceed.",
    reason: "Running a workflow starts many agents and needs explicit user approval.",
  });
  if (!consent.approved) return consent.response;
  try {
    const run = await driver.startWorkflowRun({
      workspaceId: caller.run.workspaceId,
      workspaceName: caller.workspaceName,
      cwd: caller.cwd,
      workflow: name ?? undefined,
      source,
      args: params.args,
      caps: effectiveCaps,
      expectedSourceHash: checked.sourceHash,
      launchedFromRunId: caller.run.id,
    });
    return successResponse(id, {
      approved: true,
      started: true,
      workflow_run_id: run.id,
      message:
        "The user approved; the workflow is running as its own run. Wait for it with codara_workflow_wait, " +
        "or end your turn and check later with codara_workflow_status.",
    });
  } catch (err) {
    return errorResponse(id, ERR_INVALID_PARAMS, (err as Error).message);
  }
}

async function handleWorkflowStatus(params: Record<string, unknown>, id: JsonRpcId): Promise<JsonRpcResponse> {
  const caller = await resolveWorkflowCallerRun(params, id);
  if ("error" in caller) return caller.error;
  const target = await loadWorkflowRunForCaller(caller.run, params, id);
  if ("error" in target) return target.error;
  const driver = await getWorkflowDriver();
  return successResponse(id, workflowStatusPayload(await driver.workflowRunStatus(target.run.id, { includeResult: true })));
}

async function handleWorkflowWait(
  params: Record<string, unknown>,
  id: JsonRpcId,
  res: ServerResponse,
): Promise<JsonRpcResponse> {
  const caller = await resolveWorkflowCallerRun(params, id);
  if ("error" in caller) return caller.error;
  const target = await loadWorkflowRunForCaller(caller.run, params, id);
  if ("error" in target) return target.error;
  const requested = optionalNumberParam(params, "timeout_ms");
  const timeoutMs =
    requested && requested > 0 ? Math.min(requested, WORKFLOW_WAIT_MAX_TIMEOUT_MS) : WORKFLOW_WAIT_DEFAULT_TIMEOUT_MS;
  const driver = await getWorkflowDriver();
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (clientGone(res)) return errorResponse(id, ERR_INTERNAL, "workflow wait aborted: client disconnected");
    const status = await driver.workflowRunStatus(target.run.id, { includeResult: true });
    if (status.workflow.state !== "running") {
      return successResponse(id, { reason: "settled", ...workflowStatusPayload(status) });
    }
    if (Date.now() >= deadline) return successResponse(id, { reason: "timeout", ...workflowStatusPayload(status) });
    await new Promise<void>((resolve) => setTimeout(resolve, WORKFLOW_WAIT_POLL_MS));
  }
}

async function handleWorkflowStop(params: Record<string, unknown>, id: JsonRpcId): Promise<JsonRpcResponse> {
  const caller = await resolveWorkflowCallerRun(params, id);
  if ("error" in caller) return caller.error;
  const target = await loadWorkflowRunForCaller(caller.run, params, id);
  if ("error" in target) return target.error;
  const driver = await getWorkflowDriver();
  await driver.stopWorkflowRun(target.run.id, "Stopped by the manager");
  return successResponse(id, workflowStatusPayload(await driver.workflowRunStatus(target.run.id)));
}

async function handleWorkflowResume(
  params: Record<string, unknown>,
  id: JsonRpcId,
  res: ServerResponse,
): Promise<JsonRpcResponse> {
  const caller = await resolveWorkflowCallerRun(params, id);
  if ("error" in caller) return caller.error;
  const target = await loadWorkflowRunForCaller(caller.run, params, id);
  if ("error" in target) return target.error;
  const driver = await getWorkflowDriver();
  const useLatestScript = params.use_latest_script === true;
  let expectedSourceHash: string | undefined;
  if (useLatestScript) {
    // The user approved the script the run started with. A newer saved
    // version is code nobody approved yet (Cora can edit a project workflow
    // with its file tools), so switching to it asks first.
    let latest: Awaited<ReturnType<typeof driver.latestWorkflowScript>>;
    try {
      latest = await driver.latestWorkflowScript(target.run.id);
    } catch (err) {
      return errorResponse(id, ERR_INVALID_PARAMS, (err as Error).message);
    }
    if (latest?.changed) {
      const runStore = await getRunStore();
      const consent = await requestUserConsent({
        runStore,
        runId: caller.run.id,
        res,
        id,
        question:
          `Cora wants to resume the workflow run "${target.run.title}" with the newer saved version of ` +
          `"${latest.name}" and the workflows it calls: ${latest.description}\nAgents whose prompts are unchanged keep their results; ` +
          "the rest run again under the new script.\n\nResume with the new version?",
        denyMessage:
          `The user declined, so the workflow run was not resumed with the new version of "${latest.name}". ` +
          "Do not retry it; ask the user how they would like to proceed.",
        reason: "Resuming with an edited workflow runs code the user has not approved yet.",
      });
      if (!consent.approved) return consent.response;
    }
    expectedSourceHash = latest?.sourceHash;
  }
  try {
    await driver.resumeWorkflowRun(target.run.id, { useLatestScript, expectedSourceHash });
  } catch (err) {
    return errorResponse(id, ERR_INVALID_PARAMS, (err as Error).message);
  }
  return successResponse(id, workflowStatusPayload(await driver.workflowRunStatus(target.run.id)));
}

async function handleWorkflowSave(
  params: Record<string, unknown>,
  id: JsonRpcId,
  res: ServerResponse,
): Promise<JsonRpcResponse> {
  const caller = await resolveWorkflowCallerRun(params, id);
  if ("error" in caller) return caller.error;
  const source = typeof params.source === "string" ? params.source : "";
  const scope = params.scope === "project" ? "project" : "user";
  let meta: WorkflowMeta;
  try {
    meta = readWorkflowMeta(source);
  } catch (err) {
    return errorResponse(id, ERR_INVALID_PARAMS, (err as Error).message);
  }
  const where =
    scope === "project"
      ? `into this repository at .codara/workflows/${meta.name}.js (it will show up in git)`
      : "to your workflows in Codara";
  const runStore = await getRunStore();
  const consent = await requestUserConsent({
    runStore,
    runId: caller.run.id,
    res,
    id,
    question:
      `Cora wants to save the workflow "${meta.name}" ${where}` +
      `${params.overwrite === true ? ", replacing the existing one" : ""}.\n${meta.description}\n\nSave it?`,
    denyMessage: `The user declined, so the workflow "${meta.name}" was not saved.`,
    reason: "Saving a workflow writes a file and needs explicit user approval.",
  });
  if (!consent.approved) return consent.response;
  try {
    const driver = await getWorkflowDriver();
    const saved = await driver.saveWorkflow({
      sourceText: source,
      scope,
      cwd: caller.cwd,
      overwrite: params.overwrite === true,
    });
    return successResponse(id, { approved: true, saved: { id: saved.id, name: saved.name, source: saved.source } });
  } catch (err) {
    return errorResponse(id, ERR_INVALID_PARAMS, (err as Error).message);
  }
}

function summarizeTrigger(t: AutomationTrigger): string {
  switch (t.kind) {
    case "cron":
      return `cron(${t.expr}${t.tz ? ` ${t.tz}` : ""})`;
    case "interval":
      return `interval(${t.everyMs}ms)`;
    case "folder":
      return `folder(${t.path}${t.glob ? ` ${t.glob}` : ""} [${(t.events ?? []).join(",")}])`;
    case "manual":
      return "manual";
    case "continuous":
      return "continuous";
    case "onFinishOf":
      return `onFinishOf(${t.automationId})`;
    case "git":
      return `git([${(t.events ?? []).join(",")}]${t.branch ? ` ${t.branch}` : ""})`;
    case "onAutomationActivity":
      return `onAutomationActivity([${(t.events ?? []).join(",")}]${t.automationId ? ` ${t.automationId}` : " any"})`;
    case "github":
      return `github([${(t.events ?? []).join(",")}]${t.branch ? ` ${t.branch}` : ""})`;
    default:
      return "unknown";
  }
}

function summarizeLoop(l: AutomationLoop): string {
  const caps: string[] = [];
  const s = l.stop ?? {};
  if (typeof s.maxIterations === "number") caps.push(`max=${s.maxIterations}`);
  if (typeof s.budgetUsd === "number") caps.push(`budget=$${s.budgetUsd}`);
  if (s.untilTestsPass) caps.push("untilTestsPass");
  if (s.untilGitClean) caps.push("untilGitClean");
  if (s.untilPhrase) caps.push(`untilPhrase="${s.untilPhrase}"`);
  if (s.untilCommand) caps.push("untilCommand");
  const cadence = l.kind === "cadence" && typeof l.everyMs === "number" ? ` every ${l.everyMs}ms` : "";
  return `${l.kind}${cadence}${caps.length ? ` [${caps.join(", ")}]` : ""}`;
}

function summarizeJob(job: ScheduledJob): Record<string, unknown> {
  const history = Array.isArray(job.history) ? job.history : [];
  return {
    id: job.id,
    name: job.name,
    enabled: job.enabled,
    trigger: summarizeTrigger(job.trigger),
    loop: summarizeLoop(job.loop),
    worker: job.worker,
    nodeCount: job.graph?.nodes?.length ?? 0,
    edgeCount: job.graph?.edges?.length ?? 0,
    status: job.state?.status ?? "idle",
    iteration: job.state?.iteration ?? 0,
    lastRunAt: job.lastRunAt ?? null,
    history: history.slice(-3).map((h) => ({
      iteration: h.iteration,
      status: h.status,
      stopReason: h.stopReason ?? null,
      costUsd: h.costUsd ?? null,
      ...(h.catchUp ? { caughtUpMissedRunAt: h.catchUp.scheduledFor } : {}),
      ...(h.branchResult ? { branch: h.branchResult.branch, pullRequest: h.branchResult.prUrl ?? null } : {}),
    })),
    ...(precheckSummary(job.precheck) ? { precheck: precheckSummary(job.precheck) } : {}),
    ...(missedRunsSummary(job) ? { missedRuns: missedRunsSummary(job) } : {}),
    ...(job.ownBranch ? { ownBranch: job.ownBranch } : {}),
    ...(job.guard ? { guard: job.guard, spentThisMonthUsd: monthSpentUsd(job, Date.now()) } : {}),
    ...(job.autoPaused ? { pausedAfterFailures: job.autoPaused.failures } : {}),
    ...(job.skips?.length
      ? {
          skipped: job.skips
            .slice(-3)
            .map((s) => ({ at: s.at, reason: s.reason, detail: s.detail, ...(s.repeats ? { times: s.repeats } : {}) })),
        }
      : {}),
  };
}

/**
 * Structural validation of an architect-supplied graph BEFORE it reaches the
 * scheduler, so a malformed graph comes back as a fixable error message rather
 * than crashing the loop driver later. Returns null when valid, or an error
 * string the LLM can act on.
 */
function validateGraph(graph: LoomGraph): string | null {
  if (!graph || typeof graph !== "object") return "graph must be an object";
  if (!Array.isArray(graph.nodes) || graph.nodes.length === 0) {
    return "graph.nodes must be a non-empty array";
  }
  if (!Array.isArray(graph.edges)) return "graph.edges must be an array";
  if (!Array.isArray(graph.entryNodeIds) || graph.entryNodeIds.length === 0) {
    return "graph.entryNodeIds must be a non-empty array when a graph is provided";
  }
  const GUARD_PREDICATE_TYPES = new Set(["phrase", "tests", "gitClean", "command", "agentSignal"]);
  const ids = new Set<string>();
  const guardIds = new Set<string>();
  for (const rawNode of graph.nodes) {
    // The graph arrives from an untrusted LLM, so validate against a loose
    // shape rather than the LoomNodeDef union (which TS would treat as already
    // exhaustive and narrow `kind` to never after the checks below).
    const node = rawNode as {
      id?: unknown;
      kind?: unknown;
      predicate?: { type?: unknown; phrase?: unknown; command?: unknown; want?: unknown };
      prompt?: unknown;
      worker?: { engine?: unknown; model?: unknown; effort?: unknown };
      access?: unknown;
      blockedTools?: unknown;
      collab?: unknown;
      action?: { type?: unknown; command?: unknown; language?: unknown; code?: unknown; method?: unknown; url?: unknown; path?: unknown; content?: unknown; mode?: unknown; message?: unknown };
    };
    if (!node || typeof node.id !== "string" || node.id.trim().length === 0) {
      return "every graph node needs a non-empty string id";
    }
    if (ids.has(node.id)) return `duplicate node id: ${node.id}`;
    ids.add(node.id);
    if (node.kind !== "worker" && node.kind !== "guard" && node.kind !== "merge" && node.kind !== "step") {
      return `node ${node.id} has invalid kind '${String(node.kind)}' (expected worker|guard|merge|step)`;
    }
    if (node.kind === "step") {
      // Looms v3: a deterministic action. The engine dereferences these fields
      // directly, so require each action's payload here.
      const a = node.action;
      if (!a || typeof a !== "object") return `step node ${node.id} requires an action`;
      const nonEmpty = (v: unknown): v is string => typeof v === "string" && v.trim().length > 0;
      switch (a.type) {
        case "command":
          if (!nonEmpty(a.command)) return `step node ${node.id}: action 'command' requires a non-empty 'command'`;
          break;
        case "script":
          if (a.language !== "bash" && a.language !== "python" && a.language !== "node") {
            return `step node ${node.id}: action 'script' requires language bash|python|node`;
          }
          if (!nonEmpty(a.code)) return `step node ${node.id}: action 'script' requires non-empty 'code'`;
          break;
        case "http":
          if (!["GET", "POST", "PUT", "PATCH", "DELETE"].includes(String(a.method))) {
            return `step node ${node.id}: action 'http' requires method GET|POST|PUT|PATCH|DELETE`;
          }
          if (!nonEmpty(a.url)) return `step node ${node.id}: action 'http' requires a non-empty 'url'`;
          break;
        case "writeFile":
          if (!nonEmpty(a.path)) return `step node ${node.id}: action 'writeFile' requires a non-empty 'path'`;
          if (typeof a.content !== "string") return `step node ${node.id}: action 'writeFile' requires 'content'`;
          if (a.mode !== "overwrite" && a.mode !== "append") return `step node ${node.id}: action 'writeFile' requires mode overwrite|append`;
          break;
        case "notify":
          if (!nonEmpty(a.message)) return `step node ${node.id}: action 'notify' requires a non-empty 'message'`;
          break;
        default:
          return `step node ${node.id} has invalid action.type '${String(a.type)}' (expected command|script|http|writeFile|notify)`;
      }
    }
    if (node.kind === "guard") {
      guardIds.add(node.id);
      if (!node.predicate || typeof node.predicate !== "object") {
        return `guard node ${node.id} requires a predicate`;
      }
      const ptype = node.predicate.type;
      if (typeof ptype !== "string" || !GUARD_PREDICATE_TYPES.has(ptype)) {
        return `guard node ${node.id} has invalid predicate.type '${String(ptype)}' (expected phrase|tests|gitClean|command|agentSignal)`;
      }
      // Per-type required payload - the engine dereferences these directly, so a
      // missing field (e.g. a "phrase" predicate with no `phrase`) crashes guard
      // evaluation mid-pass. Catch it here as a fixable error instead.
      if (ptype === "phrase" && (typeof node.predicate.phrase !== "string" || node.predicate.phrase.length === 0)) {
        return `guard node ${node.id}: predicate type 'phrase' requires a non-empty 'phrase' string`;
      }
      if (ptype === "command" && (typeof node.predicate.command !== "string" || node.predicate.command.length === 0)) {
        return `guard node ${node.id}: predicate type 'command' requires a non-empty 'command' string`;
      }
      if (ptype === "agentSignal" && node.predicate.want !== "continue" && node.predicate.want !== "done") {
        return `guard node ${node.id}: predicate type 'agentSignal' requires want to be 'continue' or 'done'`;
      }
    }
    if (node.kind === "worker") {
      if (typeof node.prompt !== "string" || node.prompt.trim().length === 0) {
        // Graph worker nodes run node.prompt verbatim (the job's prompt_template
        // is NOT inherited per-node), so an empty prompt is a real defect.
        return `worker node ${node.id} requires a non-empty prompt`;
      }
      // node.worker is dereferenced (n.worker.model) by advance/relaunch waves;
      // a missing/garbage worker crashes the pass mid-flight. Require it - and
      // require it CONCRETE (explicit model + effort): the architect must pin
      // both per worker, a blank model/effort no longer exists.
      const werr = validateConcreteWorker(node.worker, `worker node ${node.id}`);
      if (werr) return werr;
      // Optional per-worker tool access + collaboration (Looms v2.5). All absent
      // = full access, no collaboration (the pre-feature default).
      const aerr = validateWorkerAccessFields(node, `worker node ${node.id}`);
      if (aerr) return aerr;
    }
  }
  for (const entry of graph.entryNodeIds) {
    if (!ids.has(entry)) return `entryNodeIds references unknown node: ${entry}`;
  }
  const edgeIds = new Set<string>();
  for (const edge of graph.edges) {
    if (!edge || typeof edge.id !== "string" || edge.id.trim().length === 0) {
      return "every graph edge needs a non-empty string id";
    }
    if (edgeIds.has(edge.id)) return `duplicate edge id: ${edge.id} (back-edge visit counters key off edge id)`;
    edgeIds.add(edge.id);
    if (!ids.has(edge.from)) return `edge ${edge.id} 'from' references unknown node: ${edge.from}`;
    if (!ids.has(edge.to)) return `edge ${edge.id} 'to' references unknown node: ${edge.to}`;
    if (edge.branch !== undefined) {
      if (edge.branch !== "pass" && edge.branch !== "fail") {
        return `edge ${edge.id} has invalid branch '${edge.branch}' (expected pass|fail)`;
      }
      // A pass/fail branch is only meaningful leaving a guard node.
      if (!guardIds.has(edge.from)) {
        return `edge ${edge.id} sets branch '${edge.branch}' but its source node ${edge.from} is not a guard`;
      }
    }
    if (edge.backEdge) {
      if (typeof edge.visitCap !== "number" || !Number.isInteger(edge.visitCap) || edge.visitCap < 1) {
        return `edge ${edge.id} is a backEdge and must declare a positive integer visitCap`;
      }
      // A back-edge leaving a guard can only ever arm on a pass/fail branch;
      // without one it is a dead loop edge that never fires.
      if (guardIds.has(edge.from) && edge.branch === undefined) {
        return `edge ${edge.id} is a backEdge from guard ${edge.from} and must set branch 'pass' or 'fail'`;
      }
    }
  }
  return null;
}

// The model/effort an architect-supplied worker MUST pin. Automations run on
// the bundled Pi runtime, so there is no engine choice: the model id alone
// selects the provider (claude-* → anthropic, gpt-* → openai-codex). (Runtime
// resolution still tolerates a legacy spec loaded from disk; this strictness
// is only on the create/update path so the architect corrects itself.)
const WORKER_EFFORTS = new Set(["minimal", "low", "medium", "high", "xhigh", "max"]);

/** Reject any worker that fails to pin a non-blank claude-* or gpt-* model and
 *  a valid effort, or that still tries to pick an engine. Returns an
 *  instructive error naming the offending worker (so the architect fixes it),
 *  or null when concrete. */
function validateConcreteWorker(
  worker: { engine?: unknown; model?: unknown; effort?: unknown } | undefined,
  label: string,
): string | null {
  if (!worker || typeof worker !== "object") {
    return `${label} requires a worker config with an explicit model and effort`;
  }
  if (worker.engine !== undefined) {
    return `${label} sets 'engine'. Use harness, model and effort.`;
  }
  if ("harness" in worker) return nativeWorkerProblem(worker as LoomWorkerConfig);
  if (typeof worker.model !== "string" || worker.model.trim().length === 0) {
    return `${label} must set an explicit model (${ALLOWED_WORKER_MODELS.join(", ")}), a blank/default model is not allowed`;
  }
  const trimmed = worker.model.trim();
  if (/^gpt-/i.test(trimmed)) {
    // Lowercase before validating AND persisting: OpenAI model ids are
    // lowercase, so "GPT-5.6-Sol" would otherwise be stored as-is and match no
    // picker row in NodeContextPanel. Also migrates legacy ids from a
    // long-lived architect session onto the current Codex catalog.
    const normalized = normalizeCodexModelId(trimmed).toLowerCase();
    // Shape check, not an allow-list: a typo that breaks the gpt-* shape is
    // caught while a genuinely new GPT model goes through.
    if (!/^gpt-[a-z0-9.\-]+$/.test(normalized)) {
      return `${label} has an invalid model '${worker.model}': expected a gpt-* id such as ${CODEX_MODEL_CATALOG.map((model) => model.id).join(", ")}`;
    }
    worker.model = normalized;
  } else {
    // Lowercase claude ids too: Pi's provider gate (validateProviderModel)
    // does a case-SENSITIVE startsWith("claude-"), so a persisted
    // "Claude-Opus-5" would throw at every launch and permanently brick the
    // loom. Anthropic ids are lowercase-only, so this loses nothing.
    const lowered = trimmed.toLowerCase();
    if (!/^claude-[a-z0-9.\-]+$/.test(lowered)) {
      return `${label} has an invalid model '${worker.model}': expected a claude-* or gpt-* model id (recommended: ${ALLOWED_WORKER_MODELS.join(", ")})`;
    }
    worker.model = lowered;
  }
  if (typeof worker.effort !== "string" || !WORKER_EFFORTS.has(worker.effort)) {
    return `${label} must set an explicit effort: one of minimal, low, medium, high, xhigh, max (a blank/default effort is not allowed)`;
  }
  return null;
}


// Floor the scheduler enforces on interval/cadence (setInterval is armed with
// Math.max(1000, ...)). We reject anything below it (or non-finite) up front so
// a NaN everyMs can't become setInterval(fn, NaN) ≈ a 1ms hot loop persisted
// across reboots (scheduler.ts arms `Math.max(1000, Math.floor(everyMs))`,
// and Math.floor(NaN) is NaN, which Math.max passes straight through).
const MIN_TRIGGER_EVERY_MS = 1000;

/**
 * Structural validation of an architect-supplied trigger/loop/worker. Shared by
 * create (where all three are required) and update (where each is optional, so
 * the caller only validates the fields actually present). Async because the
 * onFinishOf check and cron-expr parse touch the scheduler. Returns null when
 * valid (or absent), or a fixable error string.
 */
async function validateTriggerLoopWorker(opts: {
  trigger?: AutomationTrigger;
  loop?: AutomationLoop;
  worker?: LoomWorkerConfig;
}): Promise<string | null> {
  const TRIGGER_KINDS = new Set([
    "cron",
    "interval",
    "folder",
    "manual",
    "continuous",
    "onFinishOf",
    "git",
    "onAutomationActivity",
    "github",
  ]);
  const GITHUB_TRIGGER_EVENTS = new Set(["prOpened", "ciFailed"]);
  const GIT_TRIGGER_EVENTS = new Set(["remoteUpdated", "localBranchMoved"]);
  const ACTIVITY_TRIGGER_EVENTS = new Set(["finished", "failed"]);
  const LOOP_KINDS = new Set(["once", "count", "cadence", "until", "continuous", "agent"]);
  if (opts.trigger !== undefined) {
    const t = opts.trigger as AutomationTrigger & {
      kind?: unknown;
      expr?: unknown;
      everyMs?: unknown;
      path?: unknown;
      automationId?: unknown;
      events?: unknown;
      branch?: unknown;
      includeDrafts?: unknown;
    };
    if (typeof t.kind !== "string" || !TRIGGER_KINDS.has(t.kind)) {
      return `trigger.kind '${String(t.kind)}' is invalid (expected cron|interval|folder|manual|continuous|onFinishOf|git|onAutomationActivity|github)`;
    }
    // Per-kind required payload - the scheduler arms these directly, so a bad
    // payload becomes a hot loop / crash at arm time rather than a fixable error.
    if (t.kind === "interval") {
      if (typeof t.everyMs !== "number" || !Number.isFinite(t.everyMs) || t.everyMs < MIN_TRIGGER_EVERY_MS) {
        return `trigger kind 'interval' requires a finite numeric everyMs >= ${MIN_TRIGGER_EVERY_MS} (got ${String(t.everyMs)})`;
      }
    } else if (t.kind === "cron") {
      if (typeof t.expr !== "string" || t.expr.trim().length === 0) {
        return "trigger kind 'cron' requires a non-empty 'expr' (a cron expression)";
      }
      // Validate the expression actually parses with the same library the
      // scheduler arms with (croner). An unparseable expr would throw at arm
      // time inside scheduler.armJob's try/catch and silently never fire.
      try {
        const { Cron } = await import("croner");
        // paused:true so constructing it doesn't schedule anything; we only want
        // the parse/validation side effect.
        new Cron(t.expr, { paused: true });
      } catch (err) {
        return `trigger.expr is not a valid cron expression: ${(err as Error).message}`;
      }
    } else if (t.kind === "folder") {
      if (typeof t.path !== "string" || t.path.trim().length === 0) {
        return "trigger kind 'folder' requires a non-empty 'path' to watch";
      }
    } else if (t.kind === "onFinishOf") {
      if (typeof t.automationId !== "string" || t.automationId.trim().length === 0) {
        return "trigger kind 'onFinishOf' requires an 'automationId' to chain after";
      }
      const { listJobs } = await getScheduler();
      const jobs = await listJobs();
      if (!jobs.some((j) => j.id === t.automationId)) {
        return `trigger.automationId '${t.automationId}' does not match any existing automation (call codara_list_automations to find a valid id)`;
      }
    } else if (t.kind === "git") {
      if (
        !Array.isArray(t.events) ||
        t.events.length === 0 ||
        !t.events.every((e) => typeof e === "string" && GIT_TRIGGER_EVENTS.has(e))
      ) {
        return "trigger kind 'git' requires a non-empty 'events' array of remoteUpdated|localBranchMoved";
      }
      if (t.branch !== undefined && (typeof t.branch !== "string" || t.branch.trim().length === 0)) {
        return "trigger.branch must be a non-empty branch name when provided (omit it to fire for any branch)";
      }
    } else if (t.kind === "github") {
      if (
        !Array.isArray(t.events) ||
        t.events.length === 0 ||
        !t.events.every((e) => typeof e === "string" && GITHUB_TRIGGER_EVENTS.has(e))
      ) {
        return "trigger kind 'github' requires a non-empty 'events' array of prOpened|ciFailed";
      }
      if (t.branch !== undefined && (typeof t.branch !== "string" || t.branch.trim().length === 0)) {
        return "trigger.branch must be a non-empty branch name when provided (omit it for pull requests into any branch)";
      }
      if (t.includeDrafts !== undefined && typeof t.includeDrafts !== "boolean") {
        return "trigger.includeDrafts must be true or false when provided";
      }
    } else if (t.kind === "onAutomationActivity") {
      if (
        !Array.isArray(t.events) ||
        t.events.length === 0 ||
        !t.events.every((e) => typeof e === "string" && ACTIVITY_TRIGGER_EVENTS.has(e))
      ) {
        return "trigger kind 'onAutomationActivity' requires a non-empty 'events' array of finished|failed";
      }
      if (t.automationId !== undefined) {
        if (typeof t.automationId !== "string" || t.automationId.trim().length === 0) {
          return "trigger.automationId must be a non-empty automation id when provided (omit it to watch ALL automations)";
        }
        const { listJobs } = await getScheduler();
        const jobs = await listJobs();
        if (!jobs.some((j) => j.id === t.automationId)) {
          return `trigger.automationId '${t.automationId}' does not match any existing automation (call codara_list_automations to find a valid id)`;
        }
      }
    }
  }
  if (opts.loop !== undefined) {
    const l = opts.loop as AutomationLoop & { kind?: unknown; everyMs?: unknown };
    if (typeof l.kind !== "string" || !LOOP_KINDS.has(l.kind)) {
      return `loop.kind '${String(l.kind)}' is invalid (expected once|count|cadence|until|continuous|agent)`;
    }
    if (!l.stop || typeof l.stop !== "object") {
      return "loop.stop is required (use {} to rely on engine defaults)";
    }
    // cadence floors everyMs the same way the interval trigger does.
    if (l.kind === "cadence") {
      if (typeof l.everyMs !== "number" || !Number.isFinite(l.everyMs) || l.everyMs < MIN_TRIGGER_EVERY_MS) {
        return `loop kind 'cadence' requires a finite numeric everyMs >= ${MIN_TRIGGER_EVERY_MS} (got ${String(l.everyMs)})`;
      }
    }
    // A count loop's iteration target IS stop.maxIterations; without it the
    // engine's hardCap silently collapses the loop to a single pass - reject
    // instead so the architect fixes the config rather than shipping a
    // one-shot "loop".
    if (l.kind === "count") {
      const m = (l.stop as { maxIterations?: unknown }).maxIterations;
      if (typeof m !== "number" || !Number.isFinite(m) || m < 1) {
        return "loop kind 'count' requires stop.maxIterations >= 1 (that number IS the loop count; without it the loop would run exactly once)";
      }
    }
  }
  if (opts.worker !== undefined) {
    const err = validateConcreteWorker(opts.worker, "worker");
    if (err) return err;
  }
  return null;
}

/** Coerce the loosely-typed RPC params into a CreateScheduledJobInput field. */
function paramTrigger(params: Record<string, unknown>): AutomationTrigger | undefined {
  const t = params.trigger;
  return t && typeof t === "object" ? (t as AutomationTrigger) : undefined;
}
function paramLoop(params: Record<string, unknown>): AutomationLoop | undefined {
  const l = params.loop;
  return l && typeof l === "object" ? (l as AutomationLoop) : undefined;
}
function paramWorker(params: Record<string, unknown>): LoomWorkerConfig | undefined {
  const w = params.worker;
  return w && typeof w === "object" ? (w as LoomWorkerConfig) : undefined;
}
function paramGraph(params: Record<string, unknown>): LoomGraph | undefined {
  const g = params.graph;
  return g && typeof g === "object" ? (g as LoomGraph) : undefined;
}
/** precheck / missed_runs: undefined = not supplied, null = remove. An empty
 *  precheck command also removes it. Any other value that does not normalize
 *  is an error, so a typo is never saved as "no precheck". */
function paramGate(params: Record<string, unknown>):
  | { precheck?: AutomationPrecheck | null; missedRuns?: AutomationMissedRuns | null; ownBranch?: AutomationOwnBranch | null; guard?: AutomationGuard | null }
  | { error: string } {
  const out: { precheck?: AutomationPrecheck | null; missedRuns?: AutomationMissedRuns | null; ownBranch?: AutomationOwnBranch | null; guard?: AutomationGuard | null } = {};
  if (params.guard === null) out.guard = null;
  else if (params.guard !== undefined) {
    const raw = (params.guard ?? {}) as { monthly_cap_usd?: unknown; pause_after_failures?: unknown };
    const guard = normalizeAutomationGuard({ monthlyCapUsd: raw.monthly_cap_usd, pauseAfterFailures: raw.pause_after_failures });
    // A typo must not read as "no limit", and half of a pair must not silently drop.
    const wanted = (raw.monthly_cap_usd !== undefined ? 1 : 0) + (raw.pause_after_failures !== undefined ? 1 : 0);
    const kept = (guard?.monthlyCapUsd !== undefined ? 1 : 0) + (guard?.pauseAfterFailures !== undefined ? 1 : 0);
    if (!guard || kept !== wanted) {
      return { error: "guard must be { monthly_cap_usd: a number above 0, pause_after_failures: a whole number from 1 to 50 } (or null to remove them)" };
    }
    out.guard = guard;
  }
  if (params.own_branch === null) out.ownBranch = null;
  else if (params.own_branch !== undefined) {
    const draftPr = (params.own_branch as { draft_pr?: unknown } | undefined)?.draft_pr;
    if (typeof draftPr !== "boolean") return { error: "own_branch must be { draft_pr: true|false } (or null to work in the workspace folder)" };
    out.ownBranch = { draftPr };
  }
  const rawPrecheck = params.precheck;
  if (rawPrecheck === null) out.precheck = null;
  else if (rawPrecheck !== undefined) {
    const command = typeof rawPrecheck === "object" ? (rawPrecheck as { command?: unknown }).command : undefined;
    if (typeof rawPrecheck === "object" && (command === undefined || (typeof command === "string" && !command.trim()))) {
      out.precheck = null;
    } else {
      const p = normalizeAutomationPrecheck(rawPrecheck);
      if (!p) return { error: "precheck must be an object with a 'command' string" };
      if (p.command.length > MAX_PRECHECK_COMMAND_CHARS) {
        return { error: `precheck.command is longer than ${MAX_PRECHECK_COMMAND_CHARS} characters` };
      }
      out.precheck = p;
    }
  }
  if (params.missed_runs === null) out.missedRuns = null;
  else if (params.missed_runs !== undefined) {
    const m = normalizeMissedRuns(params.missed_runs);
    if (!m) return { error: "missed_runs.policy must be 'skip' or 'runOnce' (or null for the default)" };
    out.missedRuns = m;
  }
  return out;
}

async function handleAutomationList(
  params: Record<string, unknown>,
  id: JsonRpcId,
): Promise<JsonRpcResponse> {
  const guard = await resolveAutomationCallerRun(params, id);
  if ("error" in guard) return guard.error;
  const { run } = guard;
  try {
    const { listJobs } = await getScheduler();
    const jobs = await listJobs();
    // Scope to THIS chat's workspace so the architect sees exactly the looms the
    // Automations Hub shows (it filters on the same input.workspaceId). Returning
    // the unfiltered cross-workspace list is what made the architect "see" looms
    // the user had already deleted/hidden in other workspaces (phantom dupes).
    const scoped = jobs.filter((job) => job.input?.workspaceId === run.workspaceId);
    return successResponse(id, { automations: scoped.map(summarizeJob) });
  } catch (err) {
    return errorResponse(id, ERR_INTERNAL, (err as Error).message);
  }
}

async function handleAutomationGet(
  params: Record<string, unknown>,
  id: JsonRpcId,
): Promise<JsonRpcResponse> {
  const guard = await resolveAutomationCallerRun(params, id);
  if ("error" in guard) return guard.error;
  const automationId = stringParam(params, "automation_id");
  if (!automationId) return errorResponse(id, ERR_INVALID_PARAMS, "automation_id is required");
  try {
    const jobGuard = await loadJobForRun(automationId, guard.run, id);
    if ("error" in jobGuard) return jobGuard.error;
    const { job } = jobGuard;
    // Return the full job (trigger/loop/prompt/worker/graph/state) plus the
    // history tail so the architect can patch precisely.
    return successResponse(id, {
      ...job,
      history: (Array.isArray(job.history) ? job.history : []).slice(-5),
      ...(Array.isArray(job.skips) ? { skips: job.skips.slice(-5) } : {}),
    });
  } catch (err) {
    return errorResponse(id, ERR_INTERNAL, (err as Error).message);
  }
}

async function handleAutomationCreate(
  params: Record<string, unknown>,
  id: JsonRpcId,
): Promise<JsonRpcResponse> {
  const guard = await resolveAutomationCallerRun(params, id);
  if ("error" in guard) return guard.error;
  const { run } = guard;
  const name = stringParam(params, "name");
  if (!name) return errorResponse(id, ERR_INVALID_PARAMS, "name is required");
  const trigger = paramTrigger(params);
  if (!trigger) return errorResponse(id, ERR_INVALID_PARAMS, "trigger (with a 'kind') is required");
  const loop = paramLoop(params);
  if (!loop) return errorResponse(id, ERR_INVALID_PARAMS, "loop (with a 'kind' and 'stop') is required");
  if (!loop.stop || typeof loop.stop !== "object") {
    // Normalize a missing stop block to an empty cap set rather than rejecting -
    // the scheduler treats {} as "rely on engine defaults".
    loop.stop = {};
  }
  const worker = paramWorker(params);
  if (!worker) {
    return errorResponse(
      id,
      ERR_INVALID_PARAMS,
      "worker is required. Set harness, model and effort.",
    );
  }
  const tlwErr = await validateTriggerLoopWorker({ trigger, loop, worker });
  if (tlwErr) return errorResponse(id, ERR_INVALID_PARAMS, tlwErr);
  const graph = paramGraph(params);
  if (graph) {
    const graphErr = validateGraph(graph);
    if (graphErr) return errorResponse(id, ERR_INVALID_PARAMS, `invalid graph: ${graphErr}`);
  }
  // Looms v3: with a graph, every worker node carries its own prompt and a
  // steps-only graph has nothing to prompt at all; prompt_template is only
  // required for the single-worker (no graph) shape.
  const only = graph?.nodes.length === 1 ? graph.nodes[0] : undefined;
  const promptTemplate = only?.kind === "worker" ? only.prompt : stringParam(params, "prompt_template") ?? "";
  if (!promptTemplate && !graph) {
    return errorResponse(id, ERR_INVALID_PARAMS, "prompt_template is required when no graph is given");
  }
  const gate = paramGate(params);
  if ("error" in gate) return errorResponse(id, ERR_INVALID_PARAMS, gate.error);
  // Resolve workspace binding server-side from the calling run. The architect
  // never supplies paths - the automation runs in the same workspace as the
  // chat that created it. Unlike the one-shot spawn_workers analog we do NOT
  // fall back to process.cwd(): this cwd is persisted into a RECURRING job, and
  // a guessed path (process.cwd() is "/" in a packaged macOS app) would silently
  // bind the loom to the wrong directory. createRun always stamps
  // settingsSnapshot.workspaceCwd, so a missing value is a real anomaly - fail
  // loudly with a message the architect can relay.
  const cwd =
    typeof run.settingsSnapshot?.workspaceCwd === "string"
      ? (run.settingsSnapshot.workspaceCwd as string)
      : null;
  if (!cwd) {
    return errorResponse(
      id,
      ERR_INVALID_PARAMS,
      "Could not resolve this chat's workspace directory; cannot bind an automation. The chat may be missing its workspace context.",
    );
  }
  // Prefer an explicit snapshot name; otherwise strip the run-title prefix the
  // run-store adds ("Autopilot - <ws>" / "Run - <ws>").
  const snapshotName =
    typeof run.settingsSnapshot?.workspaceName === "string"
      ? (run.settingsSnapshot.workspaceName as string).trim()
      : "";
  const workspaceName =
    snapshotName || run.title.replace(/^(Autopilot|Run)\s*-\s*/i, "").trim() || "workspace";
  const createInput: CreateScheduledJobInput = {
    name,
    trigger,
    loop,
    prompt: { template: promptTemplate },
    worker,
    graph,
    ...(gate.precheck ? { precheck: gate.precheck } : {}),
    ...(gate.missedRuns ? { missedRuns: gate.missedRuns } : {}),
    ...(gate.ownBranch ? { ownBranch: gate.ownBranch } : {}),
    ...(gate.guard ? { guard: gate.guard } : {}),
    input: {
      workspaceId: run.workspaceId,
      workspaceName,
      cwd,
      initialUserNote: promptTemplate,
      ...(run.origin ? { origin: run.origin } : {}),
      projectPolicyMode: runProjectPolicyMode(run),
    },
    // Record the authoring conversation whenever a real chat authored the loom,
    // whether that was the Hub's assist chat or an ordinary auto/execute chat
    // (the Hub's "Open chat" button follows this pointer). run.automationId being
    // set means a loom-owned iteration run, which we don't back-link: that would
    // point the button at a machine run rather than a conversation.
    createdByRunId: run.automationId ? undefined : run.id,
  };
  try {
    const { createAutomation } = await getScheduler();
    const job = await createAutomation(createInput);
    return successResponse(id, { created: summarizeJob(job) });
  } catch (err) {
    return errorResponse(id, ERR_INVALID_PARAMS, (err as Error).message);
  }
}

/**
 * Human-readable one-liners describing what an update patch changes, relative to
 * the loom's current state - fed into the consent question so the user knows
 * exactly what they're approving. Only fields the patch actually carries are
 * listed; unchanged fields are omitted.
 */
function describeUpdate(existing: ScheduledJob, update: UpdateScheduledJobInput, workerChanges: string[]): string[] {
  const lines: string[] = [];
  if (update.name !== undefined && update.name !== existing.name) {
    lines.push(`name: "${existing.name}" → "${update.name}"`);
  }
  if (update.trigger !== undefined) {
    lines.push(`trigger: ${summarizeTrigger(existing.trigger)} → ${summarizeTrigger(update.trigger)}`);
  }
  if (update.loop !== undefined) {
    lines.push(`loop: ${summarizeLoop(existing.loop)} → ${summarizeLoop(update.loop)}`);
  }
  lines.push(...workerChanges);
  if (update.precheck !== undefined) {
    // The command runs on the user's machine before each pass: show it whole.
    lines.push(
      `precheck: ${precheckSummary(existing.precheck) ?? "(none)"} → ${precheckSummary(update.precheck ?? undefined) ?? "(none)"}`,
    );
  }
  if (update.missedRuns !== undefined) {
    const next = { trigger: update.trigger ?? existing.trigger, missedRuns: update.missedRuns ?? undefined };
    lines.push(`if a run is missed: ${missedRunsSummary(existing) ?? "skip"} → ${missedRunsSummary(next) ?? "skip"}`);
  }
  if (update.ownBranch !== undefined) {
    // It pushes and opens pull requests in the user's name, so it is shown.
    const where = (own: AutomationOwnBranch | null | undefined): string =>
      own ? (own.draftPr ? "own branch, opening a draft pull request" : "own branch") : "workspace folder";
    lines.push(`works in: ${where(existing.ownBranch)} → ${where(update.ownBranch)}`);
  }
  if (update.guard !== undefined) {
    // A limit on the user's money: raising or removing one is always spelled out.
    const limits = (g: AutomationGuard | null | undefined): string =>
      [
        g?.monthlyCapUsd !== undefined ? `$${g.monthlyCapUsd} a month` : "",
        g?.pauseAfterFailures !== undefined ? `pause after ${g.pauseAfterFailures} failed runs` : "",
      ]
        .filter(Boolean)
        .join(", ") || "none";
    lines.push(`spending limits: ${limits(existing.guard)} → ${limits(update.guard)}`);
  }
  if (update.graph !== undefined) {
    const n = update.graph.nodes?.length ?? 0;
    const e = update.graph.edges?.length ?? 0;
    lines.push(`graph updated (${n} node${n === 1 ? "" : "s"}, ${e} edge${e === 1 ? "" : "s"})`);
  }
  return lines;
}

async function handleAutomationUpdate(
  params: Record<string, unknown>,
  id: JsonRpcId,
  res: ServerResponse,
): Promise<JsonRpcResponse> {
  const guard = await resolveAutomationCallerRun(params, id);
  if ("error" in guard) return guard.error;
  const { run } = guard;
  const automationId = stringParam(params, "automation_id");
  if (!automationId) return errorResponse(id, ERR_INVALID_PARAMS, "automation_id is required");
  const graph = paramGraph(params);
  if (graph) {
    const graphErr = validateGraph(graph);
    if (graphErr) return errorResponse(id, ERR_INVALID_PARAMS, `invalid graph: ${graphErr}`);
  }
  // Validate ONLY the structural fields actually supplied - update is a patch,
  // so an omitted trigger/loop/worker keeps the existing one. This matches the
  // strictness create applies, so a bad patch is rejected, not persisted.
  const tlwErr = await validateTriggerLoopWorker({
    trigger: paramTrigger(params),
    loop: paramLoop(params),
    worker: paramWorker(params),
  });
  if (tlwErr) return errorResponse(id, ERR_INVALID_PARAMS, tlwErr);
  const name = stringParam(params, "name");
  const promptTemplate = stringParam(params, "prompt_template");
  const gate = paramGate(params);
  if ("error" in gate) return errorResponse(id, ERR_INVALID_PARAMS, gate.error);
  const patch: UpdateScheduledJobInput = {
    id: automationId,
    ...(gate.precheck !== undefined ? { precheck: gate.precheck } : {}),
    ...(gate.missedRuns !== undefined ? { missedRuns: gate.missedRuns } : {}),
    ...(gate.ownBranch !== undefined ? { ownBranch: gate.ownBranch } : {}),
    ...(gate.guard !== undefined ? { guard: gate.guard } : {}),
    ...(name ? { name } : {}),
    ...(paramTrigger(params) ? { trigger: paramTrigger(params) } : {}),
    ...(paramLoop(params) ? { loop: paramLoop(params) } : {}),
    ...(promptTemplate ? { prompt: { template: promptTemplate } } : {}),
    ...(paramWorker(params) ? { worker: paramWorker(params) } : {}),
    ...(graph ? { graph } : {}),
  };
  // Resolve + workspace-scope the target job. loadJobForRun also gives us the
  // pre-edit snapshot for the human-readable change summary.
  const jobGuard = await loadJobForRun(automationId, run, id);
  if ("error" in jobGuard) return jobGuard.error;
  const { job: existing } = jobGuard;

  // Consent gate: editing an EXISTING loom requires explicit user approval,
  // enforced here so the model cannot bypass it.
  const { prepareJobUpdate, describeWorkerChanges } = await getScheduler();
  let prepared: ReturnType<typeof prepareJobUpdate>;
  try {
    prepared = prepareJobUpdate(existing, patch);
  } catch (err) {
    return errorResponse(id, ERR_INVALID_PARAMS, (err as Error).message);
  }
  const changeLines = describeUpdate(existing, prepared.update, describeWorkerChanges(existing, prepared.update));
  // Prompts and node ids are untrusted Markdown. Show them literally, in full.
  const changeSummary = changeLines.length > 0 ? fence(changeLines.map((l) => `• ${l}`).join("\n")) : "(no field changes detected)";
  const runStore = await getRunStore();
  const consent = await requestUserConsent({
    runStore,
    runId: run.id,
    res,
    id,
    question: `Cora wants to edit automation "${existing.name}". Proposed changes:\n${changeSummary}\n\nAllow this edit?`,
    denyMessage:
      `The user declined the edit, so automation "${existing.name}" was left unchanged. ` +
      "Do not retry the update; ask the user how they'd like to proceed.",
  });
  if (!consent.approved) return consent.response;

  try {
    const job = await prepared.apply();
    return successResponse(id, {
      updated: summarizeJob(job),
      approved: true,
      message: "The user approved the edit; the changes were applied.",
    });
  } catch (err) {
    return errorResponse(id, ERR_INVALID_PARAMS, (err as Error).message);
  }
}

async function handleAutomationRunNow(
  params: Record<string, unknown>,
  id: JsonRpcId,
): Promise<JsonRpcResponse> {
  const guard = await resolveAutomationCallerRun(params, id);
  if ("error" in guard) return guard.error;
  const automationId = stringParam(params, "automation_id");
  if (!automationId) return errorResponse(id, ERR_INVALID_PARAMS, "automation_id is required");
  const jobGuard = await loadJobForRun(automationId, guard.run, id);
  if ("error" in jobGuard) return jobGuard.error;
  try {
    const { runJobNow } = await getScheduler();
    const runState = await runJobNow(automationId);
    return successResponse(id, { run_id: runState.id, status: runState.status });
  } catch (err) {
    return errorResponse(id, ERR_INVALID_PARAMS, (err as Error).message);
  }
}

async function handleAutomationWait(
  params: Record<string, unknown>,
  id: JsonRpcId,
  res: ServerResponse,
): Promise<JsonRpcResponse> {
  const guard = await resolveAutomationCallerRun(params, id);
  if ("error" in guard) return guard.error;
  const automationId = stringParam(params, "automation_id");
  if (!automationId) return errorResponse(id, ERR_INVALID_PARAMS, "automation_id is required");
  const requested = optionalNumberParam(params, "timeout_ms");
  const timeoutMs =
    requested && requested > 0
      ? Math.min(requested, AUTOMATION_WAIT_MAX_TIMEOUT_MS)
      : AUTOMATION_WAIT_DEFAULT_TIMEOUT_MS;
  const jobGuard = await loadJobForRun(automationId, guard.run, id);
  if ("error" in jobGuard) return jobGuard.error;
  const { getJob } = await getScheduler();
  const deadline = Date.now() + timeoutMs;
  const snapshot = (job: ScheduledJob, reason: string): JsonRpcResponse => {
    const history = Array.isArray(job.history) ? job.history : [];
    const last = history.length > 0 ? history[history.length - 1] : undefined;
    const summary = last?.summary ?? job.state?.pendingNextPrompt ?? null;
    return successResponse(id, {
      automation_id: job.id,
      reason,
      status: job.state?.status ?? "idle",
      stop_reason: last?.stopReason ?? job.state?.lastStopReason ?? null,
      iteration: job.state?.iteration ?? 0,
      cost_usd: last?.costUsd ?? job.state?.spentUsd ?? null,
      // next_fire_at distinguishes a still-armed cadence/cron loop (the loop
      // continues) from a fully-finalized run, and lastRunAt gives the model a
      // concrete "did it ever run" signal.
      next_fire_at: job.state?.nextFireAt ?? null,
      last_run_at: job.lastRunAt ?? null,
      last_output: typeof summary === "string" ? summary.slice(0, 2000) : null,
    });
  };
  while (Date.now() < deadline) {
    if (clientGone(res)) {
      return errorResponse(id, ERR_INTERNAL, "wait_for_automation aborted: client disconnected");
    }
    const job = await getJob(automationId);
    if (!job) return errorResponse(id, ERR_INVALID_PARAMS, `automation vanished mid-wait: ${automationId}`);
    if (isAutomationSettled(job)) {
      return snapshot(job, (job.state?.status ?? "idle") === "blocked" ? "blocked" : "terminal");
    }
    await new Promise<void>((resolve) => setTimeout(resolve, AUTOMATION_WAIT_POLL_MS));
  }
  const finalJob = await getJob(automationId);
  if (!finalJob) return errorResponse(id, ERR_INVALID_PARAMS, `automation vanished mid-wait: ${automationId}`);
  return snapshot(finalJob, "timeout");
}

async function handleAutomationSetEnabled(
  params: Record<string, unknown>,
  id: JsonRpcId,
  res: ServerResponse,
): Promise<JsonRpcResponse> {
  const guard = await resolveAutomationCallerRun(params, id);
  if ("error" in guard) return guard.error;
  const automationId = stringParam(params, "automation_id");
  if (!automationId) return errorResponse(id, ERR_INVALID_PARAMS, "automation_id is required");
  if (typeof params.enabled !== "boolean") {
    return errorResponse(id, ERR_INVALID_PARAMS, "enabled (boolean) is required");
  }
  const jobGuard = await loadJobForRun(automationId, guard.run, id);
  if ("error" in jobGuard) return jobGuard.error;
  // Enabling/disabling is a state change the user relies on (silently
  // disabling a loom they depend on - or re-arming one they deliberately
  // turned off - is a modification), so it takes the same consent gate as
  // update/delete. No-op toggles skip the ask.
  if (jobGuard.job.enabled !== params.enabled) {
    const runStore = await getRunStore();
    const verb = params.enabled ? "enable" : "disable";
    const consent = await requestUserConsent({
      runStore,
      runId: guard.run.id,
      res,
      id,
      question: `Cora wants to ${verb} automation "${jobGuard.job.name}". Allow?`,
      denyMessage: `The user declined to ${verb} "${jobGuard.job.name}". Do not retry; ask the user how they'd like to proceed.`,
    });
    if (!consent.approved) return consent.response;
  }
  try {
    const { setEnabled } = await getScheduler();
    const job = await setEnabled(automationId, params.enabled);
    return successResponse(id, { updated: summarizeJob(job), approved: true });
  } catch (err) {
    return errorResponse(id, ERR_INVALID_PARAMS, (err as Error).message);
  }
}

async function handleAutomationPause(
  params: Record<string, unknown>,
  id: JsonRpcId,
): Promise<JsonRpcResponse> {
  const guard = await resolveAutomationCallerRun(params, id);
  if ("error" in guard) return guard.error;
  const automationId = stringParam(params, "automation_id");
  if (!automationId) return errorResponse(id, ERR_INVALID_PARAMS, "automation_id is required");
  const jobGuard = await loadJobForRun(automationId, guard.run, id);
  if ("error" in jobGuard) return jobGuard.error;
  try {
    const { pauseJob } = await getScheduler();
    const job = await pauseJob(automationId);
    return successResponse(id, { updated: job ? summarizeJob(job) : null });
  } catch (err) {
    return errorResponse(id, ERR_INVALID_PARAMS, (err as Error).message);
  }
}

async function handleAutomationResume(
  params: Record<string, unknown>,
  id: JsonRpcId,
): Promise<JsonRpcResponse> {
  const guard = await resolveAutomationCallerRun(params, id);
  if ("error" in guard) return guard.error;
  const automationId = stringParam(params, "automation_id");
  if (!automationId) return errorResponse(id, ERR_INVALID_PARAMS, "automation_id is required");
  const jobGuard = await loadJobForRun(automationId, guard.run, id);
  if ("error" in jobGuard) return jobGuard.error;
  try {
    const { resumeJob } = await getScheduler();
    const job = await resumeJob(automationId);
    return successResponse(id, { updated: job ? summarizeJob(job) : null });
  } catch (err) {
    return errorResponse(id, ERR_INVALID_PARAMS, (err as Error).message);
  }
}

async function handleAutomationStop(
  params: Record<string, unknown>,
  id: JsonRpcId,
): Promise<JsonRpcResponse> {
  const guard = await resolveAutomationCallerRun(params, id);
  if ("error" in guard) return guard.error;
  const automationId = stringParam(params, "automation_id");
  if (!automationId) return errorResponse(id, ERR_INVALID_PARAMS, "automation_id is required");
  const jobGuard = await loadJobForRun(automationId, guard.run, id);
  if ("error" in jobGuard) return jobGuard.error;
  try {
    const { stopJob } = await getScheduler();
    const job = await stopJob(automationId);
    return successResponse(id, { updated: job ? summarizeJob(job) : null });
  } catch (err) {
    return errorResponse(id, ERR_INVALID_PARAMS, (err as Error).message);
  }
}

async function handleAutomationDelete(
  params: Record<string, unknown>,
  id: JsonRpcId,
  res: ServerResponse,
): Promise<JsonRpcResponse> {
  const guard = await resolveAutomationCallerRun(params, id);
  if ("error" in guard) return guard.error;
  const { run } = guard;
  const automationId = stringParam(params, "automation_id");
  if (!automationId) return errorResponse(id, ERR_INVALID_PARAMS, "automation_id is required");
  const jobGuard = await loadJobForRun(automationId, run, id);
  if ("error" in jobGuard) return jobGuard.error;
  const { job: existing } = jobGuard;

  // Consent gate: deleting an existing loom is destructive and requires explicit
  // user approval, enforced server-side so the model cannot bypass it.
  const runStore = await getRunStore();
  const consent = await requestUserConsent({
    runStore,
    runId: run.id,
    res,
    id,
    question:
      `Cora wants to permanently delete automation "${existing.name}" (${automationId}). ` +
      "This cannot be undone. Allow?",
    denyMessage:
      `The user declined the deletion, so automation "${existing.name}" was NOT deleted. ` +
      "Do not retry the delete; ask the user how they'd like to proceed.",
  });
  if (!consent.approved) return consent.response;

  try {
    const { deleteJob } = await getScheduler();
    await deleteJob(automationId);
    return successResponse(id, {
      deleted: true,
      id: automationId,
      name: existing.name,
      approved: true,
      message: "The user approved the deletion; the automation was removed.",
    });
  } catch (err) {
    return errorResponse(id, ERR_INVALID_PARAMS, (err as Error).message);
  }
}

// Cap on an AI-generated chat title. The architect is asked for a 3-6 word name;
// this is a hard backstop so a runaway title can't bloat the tab/header label.
const NAME_CHAT_MAX_CHARS = 60;

// Sanitize a proposed chat title from a *_name_chat tool call: strip newlines /
// control chars (they would break the single-line header and history rows) and
// truncate on CODE POINTS - a naive .slice() can bisect a surrogate pair,
// leaving a lone "�" in the UI. renameRun trims + rejects empty as a backstop.
// Shared by handleAutomationNameChat and handleOrchestratorNameChat so both
// name-chat surfaces sanitize identically.
function sanitizeChatTitle(rawTitle: string): string {
  const cleaned = rawTitle.replace(/[\r\n\t]+/g, " ").replace(/\p{C}/gu, "").trim();
  const codePoints = Array.from(cleaned);
  return codePoints.length > NAME_CHAT_MAX_CHARS
    ? codePoints.slice(0, NAME_CHAT_MAX_CHARS).join("").trim()
    : cleaned;
}

// automation.name_chat stays Automation-mode only, unlike the automation
// MANAGEMENT verbs above: it is the architect chat's half of the naming pair and
// orchestrator.name_chat is the auto/execute half, so an ordinary chat renaming
// itself must keep going through that one (it is also the only name_chat the
// execute MCP roster exposes).
async function handleAutomationNameChat(
  params: Record<string, unknown>,
  id: JsonRpcId,
): Promise<JsonRpcResponse> {
  const guard = await resolveAutomationCallerRun(params, id);
  if ("error" in guard) return guard.error;
  const { run } = guard;
  if (run.chatMode !== "automation") {
    return errorResponse(
      id,
      ERR_INVALID_PARAMS,
      `automation.name_chat is only available for automation chats (this run's chatMode is "${run.chatMode ?? "unset"}"). Auto and Execute chats use orchestrator.name_chat.`,
    );
  }
  const rawTitle = stringParam(params, "title");
  if (!rawTitle) {
    return errorResponse(id, ERR_INVALID_PARAMS, "title is required (a short 3-6 word chat name)");
  }
  const title = sanitizeChatTitle(rawTitle);
  try {
    const runStore = await getRunStore();
    // renameRun emits a `run.renamed` event stamped with the run's workspaceId,
    // so AssistChat's workspace-scoped orchestration-event subscription refreshes
    // and the new title/short-id render live.
    const updated = await runStore.renameRun({ runId: run.id, title });
    return successResponse(id, { ok: true, run_id: updated.id, title: updated.title });
  } catch (err) {
    return errorResponse(id, ERR_INVALID_PARAMS, (err as Error).message);
  }
}

// orchestrator.name_chat - the Execute/Auto manager's counterpart to
// automation.name_chat: give an ordinary chat an AI-authored title. Mirrors how
// the other orchestrator.* handlers load the run (getRun + not-found guard) and
// restricts to execute/auto chats: an automation chat must go through
// automation.name_chat (which enforces its own mode), and talk/plan chats have
// no orchestrator manager to call this.
async function handleOrchestratorNameChat(
  params: Record<string, unknown>,
  id: JsonRpcId,
): Promise<JsonRpcResponse> {
  const runId = stringParam(params, "runId");
  if (!runId) return errorResponse(id, ERR_INVALID_PARAMS, "runId is required");
  const rawTitle = stringParam(params, "title");
  if (!rawTitle) {
    return errorResponse(id, ERR_INVALID_PARAMS, "title is required (a short 3-6 word chat name)");
  }
  const runStore = await getRunStore();
  const run = await runStore.getRun(runId);
  if (!run) return errorResponse(id, ERR_INVALID_PARAMS, `Run not found: ${runId}`);
  if (runProjectPolicyMode(run) === "untrusted-pull-request") {
    return errorResponse(
      id,
      ERR_FORBIDDEN,
      "workspace and global memory are unavailable for an imported pull-request run",
    );
  }
  if (effectiveChatMode(run.chatMode) !== "auto") {
    return errorResponse(
      id,
      ERR_INVALID_PARAMS,
      `orchestrator.name_chat is only available for auto chats (this run's chatMode is "${run.chatMode ?? "unset"}"). Automation chats use automation.name_chat.`,
    );
  }
  const title = sanitizeChatTitle(rawTitle);
  try {
    // renameRun emits `run.renamed` stamped with the run's workspaceId, so App's
    // orchestration-event refresh re-lists runs and the new title renders live in
    // the chat history popover.
    const updated = await runStore.renameRun({ runId: run.id, title });
    return successResponse(id, { ok: true, run_id: updated.id, title: updated.title });
  } catch (err) {
    return errorResponse(id, ERR_INVALID_PARAMS, (err as Error).message);
  }
}

async function handleOrchestratorPlanUpdate(
  params: Record<string, unknown>,
  id: JsonRpcId,
): Promise<JsonRpcResponse> {
  const runId = stringParam(params, "runId");
  if (!runId) return errorResponse(id, ERR_INVALID_PARAMS, "runId is required");
  const runStore = await getRunStore();
  const run = await runStore.getRun(runId);
  if (!run) return errorResponse(id, ERR_INVALID_PARAMS, `Run not found: ${runId}`);
  const blocked = rejectIfAutomationRun(run, id, "codara_plan_update");
  if (blocked) return blocked;
  try {
    const updated = await runStore.updateManagerPlan(run.id, params);
    const plan = updated.managerPlan;
    const open = openPlanMilestones(plan);
    return successResponse(id, {
      ok: true,
      milestones: plan?.milestones.length ?? 0,
      open_milestones: open.map((milestone) => milestone.id),
      note: open.length > 0
        ? "Plan saved. codara_complete stays refused until every milestone is done or deferred with a note."
        : "Plan saved. Every milestone is done or deferred.",
    });
  } catch (err) {
    return errorResponse(id, ERR_INVALID_PARAMS, (err as Error).message);
  }
}

async function handleOrchestratorWhiteboardGet(
  params: Record<string, unknown>,
  id: JsonRpcId,
): Promise<JsonRpcResponse> {
  const runId = stringParam(params, "runId");
  if (!runId) return errorResponse(id, ERR_INVALID_PARAMS, "runId is required");
  const runStore = await getRunStore();
  const run = await runStore.getRun(runId);
  if (!run) return errorResponse(id, ERR_INVALID_PARAMS, `Run not found: ${runId}`);
  return successResponse(id, {
    run_id: run.id,
    whiteboard: run.whiteboard ?? null,
    issues: run.whiteboard ? whiteboardIssues(run.whiteboard) : [],
  });
}

// Write results echo what changed, not the whole canvas the caller just sent:
// a 40-card board is several thousand tokens per round trip. The revision and
// review fields keep the shape Cora's draft guard reads
// (resources/pi-cora/whiteboard-review-policy.ts).
function whiteboardWriteSummary(board: CoraWhiteboard | undefined): Record<string, unknown> | null {
  if (!board) return null;
  return {
    revision: board.revision ?? 0,
    title: board.title,
    nodeCount: board.nodes.length,
    edgeCount: board.edges.length,
    review: board.review ? { revision: board.review.revision } : null,
  };
}

async function handleOrchestratorWhiteboardUpdate(
  params: Record<string, unknown>,
  id: JsonRpcId,
): Promise<JsonRpcResponse> {
  const runId = stringParam(params, "runId");
  if (!runId) return errorResponse(id, ERR_INVALID_PARAMS, "runId is required");
  const rawAction = stringParam(params, "action") ?? "replace";
  if (rawAction !== "replace" && rawAction !== "merge" && rawAction !== "clear") {
    return errorResponse(id, ERR_INVALID_PARAMS, "action must be replace, merge, or clear");
  }
  const input: UpdateCoraWhiteboardInput = {
    runId,
    action: rawAction,
    editor: "cora",
    baseRevision:
      typeof params.baseRevision === "number" && Number.isFinite(params.baseRevision)
        ? Math.max(0, Math.floor(params.baseRevision))
        : undefined,
    title: stringParam(params, "title") ?? undefined,
    summary: stringParam(params, "summary") ?? undefined,
    nodes: Array.isArray(params.nodes)
      ? params.nodes as UpdateCoraWhiteboardInput["nodes"]
      : undefined,
    edges: Array.isArray(params.edges)
      ? params.edges as UpdateCoraWhiteboardInput["edges"]
      : undefined,
    removeNodeIds: Array.isArray(params.removeNodeIds)
      ? params.removeNodeIds.filter((value): value is string => typeof value === "string")
      : undefined,
    removeEdgeIds: Array.isArray(params.removeEdgeIds)
      ? params.removeEdgeIds.filter((value): value is string => typeof value === "string")
      : undefined,
  };
  try {
    const runStore = await getRunStore();
    const updated = await runStore.updateCoraWhiteboard(input);
    return successResponse(id, {
      ok: true,
      run_id: updated.id,
      whiteboard: whiteboardWriteSummary(updated.whiteboard),
      issues: updated.whiteboard ? whiteboardIssues(updated.whiteboard) : [],
      next: updated.whiteboard ? "Draft saved. Inspect the rendered board, fix issues, and review the final revision before finishing." : undefined,
    });
  } catch (err) {
    return errorResponse(id, ERR_INVALID_PARAMS, (err as Error).message);
  }
}

async function handleOrchestratorWhiteboardQuality(
  method: string, params: Record<string, unknown>, id: JsonRpcId,
): Promise<JsonRpcResponse> {
  try {
    const runId = stringParam(params, "runId");
    if (!runId) throw new Error("runId is required");
    const store = await getRunStore();
    const run = await store.getRun(runId);
    const board = run?.whiteboard;
    if (!run || !board) throw new Error("No whiteboard exists for this chat. Create a draft first.");
    const revision = board.revision ?? 0;
    if (params.baseRevision !== revision) throw new Error(`Whiteboard changed or baseRevision is missing. Read revision ${revision} first.`);
    if (method === "orchestrator.whiteboard_arrange") {
      const { arrangeWhiteboard } = await import("@shared/whiteboard-layout");
      const nodes = arrangeWhiteboard(board.nodes, board.edges);
      const updated = await store.updateCoraWhiteboard({ runId, action: "merge", editor: "cora", baseRevision: revision, nodes });
      return successResponse(id, { ok: true, whiteboard: whiteboardWriteSummary(updated.whiteboard), issues: whiteboardIssues(updated.whiteboard!), next: "Inspect the arranged revision before reviewing it." });
    }
    if (method === "orchestrator.whiteboard_review") {
      const issues = requireWhiteboardInspection(runId, board);
      const summary = stringParam(params, "summary");
      if (!summary?.trim()) throw new Error("Summarize the source and visual checks you actually performed.");
      const limitations = Array.isArray(params.limitations) ? params.limitations.filter((value): value is string => typeof value === "string" && Boolean(value.trim())) : [];
      if (issues.some((issue) => issue.severity === "warning") && !limitations.length) throw new Error("Record unresolved inspection warnings as limitations, or fix them and inspect again.");
      const updated = await store.reviewCoraWhiteboard({ runId, baseRevision: revision, summary, limitations });
      return successResponse(id, { ok: true, whiteboard: whiteboardWriteSummary(updated.whiteboard) });
    }
    const nodeIds = Array.isArray(params.nodeIds) ? params.nodeIds.filter((value): value is string => typeof value === "string").slice(0, 50) : [];
    const result = await requestPreviewOp<{
      dataUrl: string; issues: WhiteboardIssue[]; nodeIds: string[]; detailNeeded: boolean;
      [key: string]: unknown;
    }>("whiteboard_inspect", { board, nodeIds });
    if (!result.dataUrl?.startsWith("data:image/png;base64,")) throw new Error("Whiteboard inspection returned no image.");
    const sourceIssues = await whiteboardSourceIssues(board, run.settingsSnapshot?.workspaceCwd as string | undefined);
    result.issues.push(...sourceIssues);
    const current = await store.getRun(runId);
    if (current?.whiteboard?.revision !== board.revision || current?.whiteboard?.updatedAt !== board.updatedAt) throw new Error("Whiteboard changed while capturing. Read and inspect the current revision again.");
    rememberWhiteboardInspection(runId, board, result.issues, result.detailNeeded ? [] : result.nodeIds);
    return successResponse(id, { ...result, run_id: runId });
  } catch (error) {
    return errorResponse(id, ERR_INVALID_PARAMS, (error as Error).message);
  }
}

// orchestrator.board_get / board_update, the Cora Board RPCs. The board
// belongs to the RUN: both handlers resolve the calling run's own board, so a
// run can never reach another chat's board (cross-run access is structurally
// impossible, not just forbidden). Available in every chat mode - a Talk-mode
// conversation about what to do next is exactly when reading and adding cards
// is useful - so unlike the automation RPCs there is no mode gate here.
// board_get also triggers the one-time legacy workspace-board adoption (see
// run-store.getRunBoard).
async function handleOrchestratorBoardGet(
  params: Record<string, unknown>,
  id: JsonRpcId,
): Promise<JsonRpcResponse> {
  const runId = stringParam(params, "runId");
  if (!runId) return errorResponse(id, ERR_INVALID_PARAMS, "runId is required");
  const runStore = await getRunStore();
  const run = await runStore.getRun(runId);
  if (!run) return errorResponse(id, ERR_INVALID_PARAMS, `Run not found: ${runId}`);
  try {
    const board = await runStore.getRunBoard(run.id);
    return successResponse(id, {
      run_id: run.id,
      board,
    });
  } catch (err) {
    return errorResponse(id, ERR_INVALID_PARAMS, (err as Error).message);
  }
}

// What an AGENT may do to its own chat's board, enforced here rather than in
// the store - the renderer's board:update IPC is the user acting directly and
// keeps full control, while this path is a model whose input includes whatever
// it just read from the repo, the web, or a tool result.
//
// Under the per-chat model the run's manager WORKS the board, so it holds full
// card powers on its own board:
//   - It may CREATE cards in any lane and MOVE or EDIT any card (title,
//     description, order, status, error note) - moving the user's queued card
//     to "running" when its worker launches is the whole point.
//   - It may stamp workerTaskId, but only with a worker task that actually
//     belongs to this run (context.workerTaskIds) - the card→terminal link
//     must never point into another chat's workers.
//   - It may DELETE only cards it created itself (createdBy "agent"). A card
//     the user wrote is the user's: Cora asks instead of deleting.
//   - runId (the legacy link), createdBy, and imagePaths are never taken from
//     the payload; the stored values are preserved (the store enforces the
//     same carry-over, so this is belt and braces).
//
// Returns the sanitized card list to persist, or a message explaining the
// refusal in terms the model can act on.
type AgentBoardWriteResult = { cards: BoardCard[] } | { error: string };

export interface AgentBoardWriteContext {
  /** Worker-task ids belonging to the calling run - the only values a card's
   * workerTaskId may be set to. */
  workerTaskIds: ReadonlySet<string>;
}

const AGENT_BOARD_STATUSES: ReadonlySet<string> = new Set<BoardCardStatus>([
  "idea",
  "queued",
  "running",
  "blocked",
  "review",
  "done",
  "failed",
]);

// Exported for scripts/test-board-agent-writes.cjs - this is the boundary that
// keeps a prompt-injected model from deleting the user's cards or pointing a
// card at another run's worker, so it is worth testing directly rather than
// only through the socket.
export function authorizeAgentBoardWrite(
  currentCards: BoardCard[],
  incoming: unknown[],
  context: AgentBoardWriteContext,
): AgentBoardWriteResult {
  const currentById = new Map(currentCards.map((card) => [card.id, card]));
  const seen = new Set<string>();
  const cards: BoardCard[] = [];
  const now = new Date().toISOString();

  for (const entry of incoming) {
    if (!entry || typeof entry !== "object") {
      return { error: "Every item in cards must be a card object." };
    }
    const source = entry as Record<string, unknown>;
    const cardId = typeof source.id === "string" ? source.id.trim() : "";
    if (!cardId) return { error: "Every card needs a non-empty string id." };
    if (seen.has(cardId)) return { error: `Duplicate card id in the update: ${cardId}` };
    seen.add(cardId);

    const title = typeof source.title === "string" ? source.title.trim() : "";
    if (!title) return { error: `Card ${cardId} needs a non-empty title.` };
    const status = typeof source.status === "string" ? source.status : "";
    if (status && !AGENT_BOARD_STATUSES.has(status)) {
      return {
        error: `Card ${cardId} has unknown status "${status}". Valid lanes: idea, queued, running, blocked, review, done, failed.`,
      };
    }
    const description =
      typeof source.description === "string" ? source.description.trim() : undefined;
    const order =
      typeof source.order === "number" && Number.isFinite(source.order) ? source.order : undefined;
    const errorNote = typeof source.error === "string" ? source.error.trim() : undefined;

    const workerTaskIdRaw = source.workerTaskId;
    let workerTaskId: string | undefined;
    if (typeof workerTaskIdRaw === "string" && workerTaskIdRaw.trim()) {
      workerTaskId = workerTaskIdRaw.trim();
      const existing = currentById.get(cardId);
      if (workerTaskId !== existing?.workerTaskId && !context.workerTaskIds.has(workerTaskId)) {
        return {
          error: `Card ${cardId} names workerTaskId "${workerTaskId}", which is not a worker task of this run. Use an id returned by codara_spawn_workers.`,
        };
      }
    }

    const existing = currentById.get(cardId);
    if (!existing) {
      const created: BoardCard = {
        id: cardId,
        title,
        status: (status || "idea") as BoardCardStatus,
        createdBy: "agent",
        order: order ?? currentCards.length + cards.length,
        createdAt: now,
        updatedAt: now,
      };
      if (description) created.description = description;
      if (errorNote) created.error = errorNote;
      if (workerTaskId) created.workerTaskId = workerTaskId;
      cards.push(created);
      continue;
    }

    // Server-owned fields (runId, createdBy, imagePaths, createdAt) always
    // come from the stored card; the store's normalize re-enforces this.
    const next: BoardCard = { ...existing };
    next.title = title;
    // Omitted or empty description keeps the stored one: the schema only
    // requires id/title/status/order, so a minimally compliant round-trip
    // must never strip a card's body. Edits send new non-empty text.
    if (description) next.description = description;
    if (order !== undefined) next.order = order;
    const statusChanged = Boolean(status) && status !== existing.status;
    if (status) next.status = status as BoardCardStatus;
    // The error note follows the lane it described: a fresh note wins, an
    // omitted note survives while the lane is unchanged, and a lane change
    // without a fresh note clears the stale one.
    if (errorNote) next.error = errorNote;
    else if (statusChanged) delete next.error;
    if (workerTaskId) next.workerTaskId = workerTaskId;
    next.updatedAt = now;
    cards.push(next);
  }

  // Deletion by omission is allowed only for the agent's own cards. A card the
  // user authored (createdBy "user", or a legacy card with no provenance) can
  // only be removed by the user.
  const removedUserCards = currentCards.filter(
    (card) => !seen.has(card.id) && card.createdBy !== "agent",
  );
  if (removedUserCards.length > 0) {
    return {
      error: `You may not delete cards the user created (missing: ${removedUserCards
        .map((card) => card.title)
        .slice(0, 5)
        .join(", ")}). Send them back unchanged, or ask the user to delete them.`,
    };
  }

  return { cards };
}

async function handleOrchestratorBoardUpdate(
  params: Record<string, unknown>,
  id: JsonRpcId,
): Promise<JsonRpcResponse> {
  const runId = stringParam(params, "runId");
  if (!runId) return errorResponse(id, ERR_INVALID_PARAMS, "runId is required");
  if (!Array.isArray(params.cards)) {
    return errorResponse(id, ERR_INVALID_PARAMS, "cards must be an array of board cards");
  }
  if (typeof params.baseRevision !== "number" || !Number.isFinite(params.baseRevision)) {
    return errorResponse(
      id,
      ERR_INVALID_PARAMS,
      "baseRevision is required: call codara_board_get first and pass the revision it returned",
    );
  }
  const runStore = await getRunStore();
  const run = await runStore.getRun(runId);
  if (!run) return errorResponse(id, ERR_INVALID_PARAMS, `Run not found: ${runId}`);

  try {
    // getRunBoard (not run.board) so a first write on a legacy workspace
    // adopts the old cards before the authorization snapshot is taken.
    const current = await runStore.getRunBoard(run.id);
    const authorized = authorizeAgentBoardWrite(current.cards, params.cards, {
      workerTaskIds: new Set(run.workerTasks.map((task) => task.id)),
    });
    if ("error" in authorized) {
      return errorResponse(id, ERR_INVALID_PARAMS, authorized.error);
    }
    // A stale revision means a human drag landed first. updateRunBoardFromAgent
    // throws (mirroring the whiteboard's conflict) so the model re-reads
    // instead of treating a dropped write as success; the current revision
    // travels in the message so the retry can succeed.
    const board = await runStore.updateRunBoardFromAgent({
      runId: run.id,
      baseRevision: Math.max(0, Math.floor(params.baseRevision)),
      cards: authorized.cards,
    });
    // The caller sent the full list; echo only the new revision and which
    // cards it created, changed or deleted.
    const before = new Map(current.cards.map((card) => [card.id, JSON.stringify(card)]));
    const after = new Set(board.cards.map((card) => card.id));
    return successResponse(id, {
      ok: true,
      run_id: run.id,
      revision: board.revision,
      cardCount: board.cards.length,
      created: board.cards.filter((card) => !before.has(card.id)).map((card) => card.id),
      updated: board.cards
        .filter((card) => before.has(card.id) && before.get(card.id) !== JSON.stringify(card))
        .map((card) => card.id),
      deleted: current.cards.filter((card) => !after.has(card.id)).map((card) => card.id),
    });
  } catch (err) {
    return errorResponse(id, ERR_INVALID_PARAMS, (err as Error).message);
  }
}

// orchestrator.remember, the codara_remember tool's RPC (the MCP server maps
// the tool name onto this method). Only Cora, the Execute/Auto manager, holds
// this tool; workers never write memory. The heavy lifting (tag grammar,
// dedup, TTL, byte caps, the user-line preservation guardrail) lives in
// cora-memory.ts; this handler owns the per-turn write budget (keyed by
// rememberBudgetKey), an in-memory map that resets on app restart by design.
const rememberBudgetByRun = new Map<string, { calls: number; bulletsAdded: number }>();
const REMEMBER_BUDGET_RUN_LIMIT = 256;

function rememberBudgetFor(key: string): { calls: number; bulletsAdded: number } {
  let budget = rememberBudgetByRun.get(key);
  if (!budget) {
    budget = { calls: 0, bulletsAdded: 0 };
    rememberBudgetByRun.set(key, budget);
    while (rememberBudgetByRun.size > REMEMBER_BUDGET_RUN_LIMIT) {
      const oldest = rememberBudgetByRun.keys().next();
      if (oldest.done) break;
      rememberBudgetByRun.delete(oldest.value);
    }
  }
  return budget;
}

async function handleOrchestratorRemember(
  params: Record<string, unknown>,
  id: JsonRpcId,
): Promise<JsonRpcResponse> {
  const runId = stringParam(params, "runId");
  if (!runId) return errorResponse(id, ERR_INVALID_PARAMS, "runId is required");
  const scope = stringParam(params, "scope");
  if (scope !== "workspace" && scope !== "global") {
    return errorResponse(id, ERR_INVALID_PARAMS, 'scope must be "workspace" or "global"');
  }
  const action = stringParam(params, "action");
  if (action !== "add" && action !== "replace") {
    return errorResponse(id, ERR_INVALID_PARAMS, 'action must be "add" or "replace"');
  }
  const runStore = await getRunStore();
  const run = await runStore.getRun(runId);
  if (!run) return errorResponse(id, ERR_INVALID_PARAMS, `Run not found: ${runId}`);

  const budget = rememberBudgetFor(rememberBudgetKey(run));
  if (budget.calls >= MAX_REMEMBER_CALLS_PER_RUN) {
    return errorResponse(
      id,
      ERR_INVALID_PARAMS,
      `memory write limit reached for this turn (${MAX_REMEMBER_CALLS_PER_RUN} codara_remember calls): consolidate what you have, or ask the user to edit the file directly`,
    );
  }

  let bullets: string[] = [];
  if (action === "add") {
    const raw = Array.isArray(params.bullets) ? params.bullets : null;
    bullets = (raw ?? []).filter((value): value is string => typeof value === "string" && value.trim().length > 0);
    if (!raw || bullets.length === 0 || bullets.length > 5) {
      return errorResponse(
        id,
        ERR_INVALID_PARAMS,
        'action "add" requires bullets: 1-5 plain strings (no tags; the tag is stamped for you)',
      );
    }
    if (budget.bulletsAdded + bullets.length > MAX_BULLETS_ADDED_PER_RUN) {
      return errorResponse(
        id,
        ERR_INVALID_PARAMS,
        `memory bullet limit reached for this turn (${MAX_BULLETS_ADDED_PER_RUN} bullets): consolidate with action "replace" instead of adding more`,
      );
    }
  }
  const body = stringParam(params, "body");
  if (action === "replace" && body === null) {
    return errorResponse(id, ERR_INVALID_PARAMS, 'action "replace" requires body: the full new file content');
  }

  // The call consumes budget once it reaches the memory API, whether or not
  // the API accepts it: the budget exists to stop runaway write loops, and a
  // loop of rejected calls is still a loop.
  budget.calls += 1;
  try {
    const result =
      action === "add"
        ? await rememberAdd(
            scope as MemoryScope,
            run.workspaceId,
            bullets,
            runId,
            run.coraProfileId,
          )
        : await rememberReplace(
            scope as MemoryScope,
            run.workspaceId,
            body as string,
            params.confirm_drop_user_lines === true,
            runId,
            run.coraProfileId,
          );
    if (action === "add") budget.bulletsAdded += bullets.length;
    return successResponse(id, {
      ok: true,
      bytes_used: result.bytesUsed,
      bytes_cap: result.bytesCap,
      message: result.message,
    });
  } catch (err) {
    return errorResponse(id, ERR_INVALID_PARAMS, (err as Error).message);
  }
}

// orchestrator.recall, the codara_recall tool: a read-only search over the
// run's profile's learned items (memory-items.ts), scoped to the run's
// workspace. Honors the memory switches like injection does.
async function handleOrchestratorRecall(
  params: Record<string, unknown>,
  id: JsonRpcId,
): Promise<JsonRpcResponse> {
  const runId = stringParam(params, "runId");
  if (!runId) return errorResponse(id, ERR_INVALID_PARAMS, "runId is required");
  const query = stringParam(params, "query");
  if (!query) return errorResponse(id, ERR_INVALID_PARAMS, "query is required");
  const runStore = await getRunStore();
  const run = await runStore.getRun(runId);
  if (!run) return errorResponse(id, ERR_INVALID_PARAMS, `Run not found: ${runId}`);
  if (!isMemoryEnabled("global", run.workspaceId, run.coraProfileId)) {
    return successResponse(id, { memories: [], message: "Memory is switched off for this profile." });
  }
  const limit = Math.min(20, Math.max(1, Math.floor(optionalNumberParam(params, "limit") ?? 8)));
  const workspaceOn = isMemoryEnabled("workspace", run.workspaceId, run.coraProfileId);
  const profileId = run.coraProfileId ?? "default";
  const { markMemoryItemsUsed, searchMemoryItems } = await import("./orchestration/memory-items");
  // Suggestions stay out: they are tool output (a worker's lesson, a review
  // the user's words did not back) that the user has not approved, and the
  // model reads whatever this returns as guidance.
  const found = searchMemoryItems(profileId, run.workspaceId, query, limit * 3)
    .filter((item) => item.status === "active" && (workspaceOn || item.scope === "global"))
    .slice(0, limit);
  markMemoryItemsUsed(profileId, found.map((item) => item.id));
  return successResponse(id, {
    memories: found.map((item) => ({
      id: item.id,
      scope: item.scope,
      kind: item.kind,
      text: item.text,
      learned: item.createdAt.slice(0, 10),
    })),
    message: found.length === 0 ? "Nothing relevant remembered." : `${found.length} memories.`,
  });
}

function successResponse(id: JsonRpcId, result: unknown): JsonRpcResponse {
  return { jsonrpc: "2.0", id, result };
}

function errorResponse(
  id: JsonRpcId,
  code: number,
  message: string,
  data?: unknown,
): JsonRpcResponse {
  return { jsonrpc: "2.0", id, error: { code, message, ...(data === undefined ? {} : { data }) } };
}

const TAB_GROUP_PARAM_ERROR = "group must be a tab group name";

// The `group` argument of the terminal tools: a name, null when absent or
// blank, undefined when it is not a name at all. The CLI sends a numeric name
// as a number.
function tabGroupParam(params: Record<string, unknown>): string | null | undefined {
  const raw = params.group;
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "string" && typeof raw !== "number") return undefined;
  return normalizeTabGroupName(raw) || null;
}

function stringParam(params: Record<string, unknown>, key: string): string | null {
  const value = params[key];
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function optionalNumberParam(params: Record<string, unknown>, key: string): number | null {
  const value = params[key];
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  return value;
}

function writeJsonRpc(res: ServerResponse, payload: JsonRpcResponse): void {
  const body = JSON.stringify(payload);
  res.writeHead(200, {
    "Content-Type": "application/json",
    "Content-Length": Buffer.byteLength(body, "utf8"),
  });
  res.end(body);
}

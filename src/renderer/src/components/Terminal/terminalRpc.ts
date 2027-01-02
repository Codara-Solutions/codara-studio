// Renderer-side handler for terminal-bridge requests. Listens for
// "terminal-bridge:request" from main, dispatches the op against the terminal
// registry (which reaches useTabs via the adapter App.tsx registers), and sends
// back a "terminal-bridge:response" with the same reqId so main can match it.
//
// Mirrors previewRpc.ts. Tab creation/destruction and phone-owned xterm sizing
// route through here because that state is renderer-owned. terminal.write/read
// operate on the PTY session directly in main and never reach the renderer.

import {
  closeAgentTerminal,
  closeStudioTerminalPane,
  createAgentTerminal,
  forgetExternalTerminalSize,
  listDeliverablePanes,
  listShareableStudioTerminals,
  getWorkspaceAgentCounts,
  setExternalTerminalSize,
} from "./terminalRegistry";
import { savedAgentPermission } from "../../tabs/engineChatLeaf";
import { closePaneOverlay, openPaneOverlay } from "./paneOverlays";
import { assignPaneToGroup } from "../../tabs/tabGroupBridge";
import { tabLinkBridge } from "../../tabs/tabLinkBridge";
import { editorOpenBridge } from "../../tabs/editorOpenBridge";
import { SECRET_HELD, secretFieldHeld } from "../../lib/secretHold";
import { previewTabOpener } from "../Preview/registry";
import { sanitizeTerminalAgentOwner } from "@shared/agent-terminal-owner";
import type { ChatEngineRuntime } from "@shared/chat-engine";
import { isSafeSessionId } from "@shared/session-search";
import { parseTabLink } from "@shared/tab-links";
import type { TerminalLeafOrigin } from "../../tabs/types";
import type { ResumedSession } from "../../workers/session-resume";

interface BridgeRequest {
  reqId: string;
  op: string;
  params: Record<string, unknown>;
}

interface BridgeResponse {
  reqId: string;
  ok: boolean;
  result?: unknown;
  error?: string;
}

let registered = false;
let workspaceActionHandler: ((request: Record<string, unknown>) => unknown) | null = null;

export function setWorkspaceActionHandler(handler: typeof workspaceActionHandler): void {
  workspaceActionHandler = handler;
}

/** Starts a pane's resting agent out of sight. Resolves to why it did not start, or null. */
let agentWaker: ((paneId: string) => Promise<string | null>) | null = null;

export function setAgentWaker(waker: typeof agentWaker): void {
  agentWaker = waker;
}

export function registerTerminalRpcHandler(): void {
  if (registered) return;
  registered = true;
  const terminalBridge = window.spark?.terminalBridge;
  if (!terminalBridge) {
    console.warn("[terminalRpc] window.spark.terminalBridge is missing; terminal tools disabled");
    return;
  }
  terminalBridge.onRequest(async (raw) => {
    const req: BridgeRequest = {
      reqId: raw.reqId,
      op: raw.op,
      params: (raw.params as Record<string, unknown>) ?? {},
    };
    try {
      const result = await dispatch(req);
      terminalBridge.sendResponse({ reqId: req.reqId, ok: true, result } satisfies BridgeResponse);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      terminalBridge.sendResponse({ reqId: req.reqId, ok: false, error: message } satisfies BridgeResponse);
    }
  });
}

// App knows every workspace's tabs; until it says otherwise, every workspace is
// held, so a removal asked for before it is ready refuses.
type WorkspaceHeldProbe = (workspaceId: string, folders: readonly string[]) => boolean;
let workspaceHeldProbe: WorkspaceHeldProbe = () => true;

export function setWorkspaceHeldProbe(probe: WorkspaceHeldProbe): void {
  workspaceHeldProbe = probe;
}

// Every file a tab of any workspace shows; null until App can say.
let tabFilesProbe: () => string[] | null = () => null;

export function setTabFilesProbe(probe: () => string[] | null): void {
  tabFilesProbe = probe;
}

function heldFolders(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((entry): entry is string => typeof entry === "string" && entry.length > 0).slice(0, 8);
}

/** What would put something in front of the user, or the keyboard elsewhere. */
function movesTheScreen({ op, params }: BridgeRequest): boolean {
  return op === "tabAct" || op === "openFile" || op === "overlay" || (op === "create" && params.requestedFromPane === true);
}

async function dispatch(req: BridgeRequest): Promise<unknown> {
  if (secretFieldHeld() && movesTheScreen(req)) throw new Error(SECRET_HELD);
  switch (req.op) {
    case "workspaceHeld":
    {
      const params = req.params as { workspaceId?: unknown; paths?: unknown };
      return workspaceHeldProbe(String(params.workspaceId ?? ""), heldFolders(params.paths));
    }
    case "tabFiles":
      return tabFilesProbe();
    case "agentCounts":
      return getWorkspaceAgentCounts();
    case "list":
      return listShareableStudioTerminals();
    case "panes":
      return listDeliverablePanes();
    case "create":
      return create(req.params);
    case "destroy":
      return destroy(req.params);
    case "closePane":
      return closePane(req.params);
    case "phoneAgents":
      return (await import("../chat-engine/phoneAgents")).phoneAgents(req.params.runtimes as ChatEngineRuntime[]);
    case "resize":
      return resize(req.params);
    case "overlay":
      return overlay(req.params);
    case "closeOverlay":
      return closeOverlay(req.params);
    case "group":
      return group(req.params);
    case "tabs":
      return tabs(req.params);
    case "tabAct":
      return tabAct(req.params);
    case "workspaceAction":
      if (!workspaceActionHandler) throw new Error("Workspace layout is still loading.");
      return workspaceActionHandler(req.params);
    case "wakeAgent":
      if (!agentWaker) throw new Error("Studio is still loading.");
      return { refused: await agentWaker(readString(req.params, "paneId") ?? "") };
    case "openFile":
      return openFile(req.params);
    default:
      throw new Error(`unknown terminal op: ${req.op || "?"}`);
  }
}

async function create(params: Record<string, unknown>): Promise<unknown> {
  const cwd = readString(params, "cwd");
  const command = readString(params, "command");
  const title = readString(params, "title");
  const workspaceId = readString(params, "workspaceId");
  const workspaceCwd = readString(params, "workspaceCwd");
  const callerPaneId = readString(params, "callerPaneId");
  // Main pins the Claude account when it builds a phone-origin create
  // (createRemoteTerminal resolves the Active profile and validates any
  // --resume id against ITS state dir). Dropping the id here would let the
  // pane's spawn re-resolve a default that may have changed since that
  // validation, launching under a different account than main checked.
  const nativeClaudeProfileId = readString(params, "nativeClaudeProfileId");
  const origin = readPhoneOrigin(params.origin);
  const requestedFromPane = params.requestedFromPane === true;
  const groupName = readString(params, "group");
  const openedBy = readString(params, "openedBy");
  const agentOwner = sanitizeTerminalAgentOwner(params.agentOwner);
  const agentPermission = savedAgentPermission(params.agentPermission, undefined);
  const resume = readResume(params.resume);
  return createAgentTerminal({
    cwd: cwd ?? undefined,
    command: command ?? undefined,
    title: title ?? undefined,
    workspaceId: workspaceId ?? undefined,
    workspaceCwd: workspaceCwd ?? undefined,
    callerPaneId: callerPaneId ?? undefined,
    nativeClaudeProfileId: nativeClaudeProfileId ?? undefined,
    origin: origin ?? undefined,
    ...(requestedFromPane ? { requestedFromPane } : {}),
    ...(groupName ? { group: groupName } : {}),
    ...(openedBy ? { openedBy: openedBy.slice(0, 200) } : {}),
    ...(params.delegated === true ? { delegated: true } : {}),
    ...(agentOwner ? { agentOwner } : {}),
    ...(agentPermission ? { agentPermission } : {}),
    ...(resume ? { resume } : {}),
  });
}

// Moves the tab holding an existing pane into a named group of its workspace.
async function group(params: Record<string, unknown>): Promise<unknown> {
  const paneId = readString(params, "paneId");
  const name = readString(params, "group");
  if (!paneId || !name) throw new Error("group requires paneId and group");
  const joined = assignPaneToGroup(paneId, name);
  if (!joined) throw new Error(`No terminal pane '${paneId}' is open in Codara.`);
  return { paneId, group: joined };
}

// codara_tab: what a link names, and the workspace on screen. Main decides
// what the caller may do with it before asking for tabAct.
async function tabs(params: Record<string, unknown>): Promise<unknown> {
  const ref = parseTabLink(params.link);
  if (!ref) throw new Error("tabs requires a codara://tab or codara://group link");
  const bridge = tabLinkBridge();
  const target = bridge.resolve(ref);
  return {
    target: target && {
      ...target,
      tabs: target.tabs.map((tab) => (tab.kind === "preview" ? { ...tab, openedBy: previewTabOpener(tab.tabId) } : tab)),
    },
    activeWorkspaceId: bridge.activeWorkspaceId(),
  };
}

async function tabAct(params: Record<string, unknown>): Promise<unknown> {
  const bridge = tabLinkBridge();
  const action = readString(params, "action");
  if (action === "focus") {
    const ref = parseTabLink(params.link);
    if (!ref) throw new Error("focus requires a link");
    return { ok: bridge.focus(ref) };
  }
  if (action === "close") {
    const workspaceId = readString(params, "workspaceId");
    const tabIds = Array.isArray(params.tabIds) ? params.tabIds.filter((id): id is string => typeof id === "string") : [];
    if (!workspaceId || tabIds.length === 0) throw new Error("close requires workspaceId and tabIds");
    return { closed: bridge.close(workspaceId, tabIds) };
  }
  const tabId = readString(params, "tabId");
  if (!tabId) throw new Error(`${action ?? "?"} requires tabId`);
  if (action === "split") return bridge.split(tabId, params.direction === "down" ? "down" : "right");
  if (action === "unsplit") return bridge.unsplit(tabId);
  throw new Error(`unknown tab action: ${action ?? "?"}`);
}

// codara_open_file: main checked the file and the caller's workspace.
async function openFile(params: Record<string, unknown>): Promise<unknown> {
  const workspaceId = readString(params, "workspaceId");
  // Not trimmed: a file name may end in a space.
  const path = typeof params.path === "string" ? params.path : null;
  if (!workspaceId || !path) throw new Error("openFile requires workspaceId and path");
  const line = typeof params.line === "number" && Number.isInteger(params.line) && params.line > 0 ? params.line : undefined;
  return editorOpenBridge().open({
    workspaceId, path,
    ...(line !== undefined ? { line } : {}),
    ...(params.view === "preview" ? { view: "preview" } : {}),
  });
}

async function overlay(params: Record<string, unknown>): Promise<unknown> {
  const hostPaneId = readString(params, "hostPaneId");
  const command = readString(params, "command");
  if (!hostPaneId || !command) throw new Error("overlay requires hostPaneId and command");
  const cwd = readString(params, "cwd");
  const title = readString(params, "title");
  const opened = openPaneOverlay({
    hostPaneId,
    command,
    ...(cwd ? { cwd } : {}),
    ...(title ? { title } : {}),
  });
  return { paneId: opened.paneId, hostPaneId: opened.hostPaneId };
}

async function closeOverlay(params: Record<string, unknown>): Promise<unknown> {
  const paneId = readString(params, "paneId");
  if (!paneId) throw new Error("closeOverlay requires paneId");
  return { ok: true, closed: closePaneOverlay(paneId) };
}

async function destroy(params: Record<string, unknown>): Promise<unknown> {
  const tabId = readString(params, "tabId");
  if (!tabId) throw new Error("destroy requires 'tabId'");
  const paneId = readString(params, "paneId");
  if (paneId) forgetExternalTerminalSize(paneId);
  closeAgentTerminal(tabId);
  return { ok: true };
}

async function closePane(params: Record<string, unknown>): Promise<unknown> {
  const paneId = String(params.paneId);
  const result = closeStudioTerminalPane({ workspaceId: String(params.workspaceId), paneId, force: params.force === true });
  if (result.closed) forgetExternalTerminalSize(paneId);
  return result;
}

async function resize(params: Record<string, unknown>): Promise<unknown> {
  const paneId = readString(params, "paneId");
  const cols = readDimension(params.cols);
  const rows = readDimension(params.rows);
  if (!paneId || cols === null || rows === null) {
    throw new Error("resize requires paneId, cols and rows");
  }
  setExternalTerminalSize(paneId, cols, rows);
  return { ok: true };
}

function readString(params: Record<string, unknown>, key: string): string | null {
  const value = params[key];
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

const RESUMABLE_RUNTIMES: ReadonlySet<unknown> = new Set<ResumedSession["runtime"]>([
  "claude", "codex", "grok", "pi", "omp", "antigravity",
]);

// Throws on a malformed value: launching without it would skip the check that
// no pane has the session open.
function readResume(value: unknown): ResumedSession | null {
  if (value === undefined) return null;
  const { runtime, sessionId } = (value ?? {}) as Record<string, unknown>;
  if (!RESUMABLE_RUNTIMES.has(runtime) || typeof sessionId !== "string" || !isSafeSessionId(sessionId)) {
    throw new Error("create got an invalid session to resume");
  }
  return { runtime: runtime as ResumedSession["runtime"], sessionId };
}

function readPhoneOrigin(value: unknown): TerminalLeafOrigin | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const candidate = value as Record<string, unknown>;
  if (candidate.kind !== "phone") return null;
  const deviceName = readString(candidate, "deviceName");
  if (!deviceName) return null;
  const initialCols = readDimension(candidate.initialCols);
  const initialRows = readDimension(candidate.initialRows);
  return {
    kind: "phone",
    deviceName,
    ...(initialCols !== null ? { initialCols } : {}),
    ...(initialRows !== null ? { initialRows } : {}),
  };
}

function readDimension(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  const dimension = Math.trunc(value);
  return dimension >= 2 && dimension <= 500 ? dimension : null;
}

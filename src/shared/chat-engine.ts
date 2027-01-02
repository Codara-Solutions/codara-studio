import type { AgentSessionRuntime } from "./agent-sessions";
import type { ChatVisual } from "./chat-visuals";

/**
 * The contract between the chat engine (src/main/chat-engine), its drivers and
 * the Chat UI. A driver turns one agent's protocol into these items and
 * events; nothing agent-specific crosses this line.
 */

export type ChatEngineRuntime = AgentSessionRuntime;

/** Studio's id for one open chat. The agent's own id is `nativeSessionId`. */
export type ChatEngineId = string;

/** What the running agent can really do. The UI hides whatever is false. */
export interface ChatCapabilities {
  images: boolean;
  files: boolean;
  /** Add a message to the turn that is already running. */
  steer: boolean;
  fork: boolean;
  rewind: boolean;
  compact: boolean;
  fastMode: boolean;
  modelChange: boolean;
  effortChange: boolean;
  permissionModes: ChatPermissionMode[];
  mcpApps: boolean;
  /** End work left running, such as a dev server, without ending the chat. */
  stopBackground?: boolean;
}

export const NO_CHAT_CAPABILITIES: ChatCapabilities = {
  images: false, files: false, steer: false, fork: false, rewind: false, compact: false,
  fastMode: false, modelChange: false, effortChange: false, permissionModes: [], mcpApps: false,
};

export interface ChatPermissionMode {
  id: string;
  label: string;
  description?: string;
  /** The agent stops asking before it acts. The UI marks it plainly. */
  dangerous?: boolean;
  /** What this agent uses when nothing was chosen. */
  isDefault?: boolean;
}

export const effortLabel = (id: string): string => (id === "xhigh" ? "Extra high" : id.charAt(0).toUpperCase() + id.slice(1));

export interface ChatModel {
  id: string;
  label: string;
  description?: string;
  efforts: { id: string; label: string }[];
  defaultEffort?: string;
  fastMode?: boolean;
  images?: boolean;
  isDefault?: boolean;
  /** Claude only: whether this model can run in the Auto permission mode. */
  autoMode?: boolean;
}

export interface ChatCommand {
  /** Without the leading "/" or "$". */
  name: string;
  kind: "command" | "skill";
  description?: string;
  /** What the command takes, for example "[branch]". */
  hint?: string;
  scope?: "project" | "user" | "system";
  /** Copied to ChatInput.skill.path. */
  path?: string;
}

export interface ChatSettings {
  model?: string;
  effort?: string;
  fastMode?: boolean;
  permissionMode?: string;
}

export interface ChatImage {
  id: string;
  name: string;
  mime: string;
  /** Present when the picture can be shown. A resumed history may lack it. */
  url?: string;
}

/** What the composer sends. Bytes cross IPC once and are never logged. */
export interface ChatInput {
  text: string;
  images?: { name: string; mime: string; bytes: Uint8Array }[];
  /** Absolute paths the user attached or mentioned. */
  files?: string[];
  skill?: { name: string; path?: string };
  /** Notes open MCP Apps leave for the agent. Only main fills this in; IPC drops it. */
  appContext?: { key: string; text: string }[];
}

/** `uncertain`: the agent may or may not have it. Never resent by itself. */
export type ChatDelivery = "sending" | "accepted" | "uncertain" | "failed";

export type ChatStatus = "running" | "done" | "error" | "declined" | "stopped";

export interface ChatFileChange {
  path: string;
  kind: "add" | "update" | "delete" | "move";
  movedTo?: string;
  /** Unified diff. */
  diff?: string;
  added?: number;
  removed?: number;
}

export interface ChatLimit {
  /** For example "5-hour limit". */
  label: string;
  resetsAt?: number;
}

interface ItemBase {
  id: string;
  turnId: string | null;
  at: number;
  /** Set for work done by a subagent; names that subagent's item. */
  parentId?: string;
  /** From before this chat changed agents: the agent it was with. The one it has now cannot rewind or fork it. */
  past?: ChatEngineRuntime;
}

export type ChatItem = ItemBase & (
  | { type: "user"; text: string; images?: ChatImage[]; files?: string[]; delivery: ChatDelivery; clientId?: string; steered?: boolean;
      /** The agent keeps no time for it: `at` is when the history was read. */
      timeUnknown?: boolean }
  | { type: "assistant"; text: string; streaming: boolean }
  | { type: "reasoning"; text: string; streaming: boolean }
  | {
      type: "tool";
      kind: "command" | "read" | "edit" | "search" | "web" | "mcp" | "subagent" | "tool";
      title: string;
      detail?: string;
      output?: string;
      status: ChatStatus;
      exitCode?: number;
      endedAt?: number;
      changes?: ChatFileChange[];
      /** For `mcp`: which server and tool, so an MCP App can be matched. */
      mcp?: { server: string; tool: string; arguments?: unknown; result?: unknown; resourceUri?: string };
      background?: boolean;
      /** The agent's own name for background work, as codara_wait gives it back. */
      taskId?: string;
      /** For `subagent`: when it was last told to go on after it had ended. */
      resumedAt?: number;
      /** For `subagent`: who does the work, when the agent says so. */
      agent?: { runtime?: ChatEngineRuntime; model?: string; /** Only what the agent reported or was told to use, never the chat's own. */ effort?: string; /** What it was told to do, when `detail` is something else. */ task?: string };
      /** `output` is not all the tool printed. */
      outputTruncated?: boolean;
    }
  | { type: "todo"; steps: { text: string; status: "pending" | "running" | "done" }[] }
  | { type: "plan"; text: string; streaming: boolean; state: "proposed" | "accepted" | "rejected" }
  /** `draft`: the page so far, while the agent still writes it. */
  | { type: "visual"; visual: ChatVisual; draft?: string }
  | { type: "compact"; status: "running" | "done" | "error"; tokensBefore?: number; tokensAfter?: number }
  /** The user went on with another agent here. */
  | { type: "agent-switch"; from: ChatEngineRuntime; to: ChatEngineRuntime }
  | { type: "notice"; level: "info" | "warning" | "error"; text: string; limit?: ChatLimit; canRetry?: boolean }
);

export type ChatItemType = ChatItem["type"];

export interface ChatQuestion {
  id: string;
  header?: string;
  text: string;
  options: { id: string; label: string; description?: string }[];
  multiple: boolean;
  allowOther: boolean;
  secret?: boolean;
}

/** Something the agent waits for. Always answerable, always declinable. */
export type ChatRequest = {
  id: string;
  turnId: string | null;
  itemId?: string;
  at: number;
} & (
  | {
      type: "approval";
      kind: "command" | "edit" | "permission" | "tool";
      title: string;
      detail?: string;
      reason?: string;
      cwd?: string;
      changes?: ChatFileChange[];
      /** Exactly the choices this agent offered, in its order. */
      options: { id: string; label: string; role: "allow" | "allow-always" | "deny" | "stop" }[];
    }
  /**
   * `fromAgent`: the agent's own tool for asking the user. Without it an
   * extension or a tool server can be the one that asks, and its question can
   * be a permission ("Run rm -rf?").
   */
  | { type: "question"; questions: ChatQuestion[]; fromAgent?: true }
  | { type: "plan"; text: string; options: { id: string; label: string; role: "allow" | "deny" }[] }
  /** An MCP server's form or link. `schema` is its JSON Schema, unmodified. */
  | { type: "elicitation"; server: string; message: string; schema?: unknown; url?: string }
);

export type ChatResponse =
  | { type: "approval"; optionId: string; message?: string }
  /** An answer is an option id, or the typed text itself. Empty answers also decline. */
  | { type: "question"; answers: Record<string, string[]>; declined?: boolean }
  | { type: "plan"; optionId: string; message?: string }
  | { type: "elicitation"; action: "accept" | "decline" | "cancel"; content?: unknown };

/**
 * starting: process launching. idle: takes a message. working: turn running.
 * waiting: blocked on a ChatRequest. closing: letting go of the session.
 * closed: the process has exited and another owner may open the session.
 */
export type ChatEngineState = "starting" | "idle" | "working" | "waiting" | "closing" | "closed" | "failed";

export interface ChatUsage {
  contextTokens?: number;
  contextWindow?: number;
  inputTokens?: number;
  outputTokens?: number;
  limits?: { label: string; usedPercent: number; resetsAt?: number }[];
}

export interface ChatQueued {
  id: string;
  text: string;
  imageCount: number;
  at: number;
  images?: ChatImage[];
  files?: string[];
  skill?: ChatInput["skill"];
}

export interface ChatTurn { startedAt: number; endedAt?: number; status: "running" | "done" | "error" | "stopped" }

export interface ChatSnapshot {
  id: ChatEngineId;
  runtime: ChatEngineRuntime;
  paneId: string | null;
  cwd: string;
  nativeSessionId: string | null;
  title: string | null;
  state: ChatEngineState;
  /** Why the state is `failed`, in words the user can act on. */
  error?: string;
  turnId: string | null;
  turnStartedAt?: number;
  capabilities: ChatCapabilities;
  settings: ChatSettings;
  models: ChatModel[];
  /** The agent's own commands and skills. Absent until it lists them. */
  commands?: ChatCommand[];
  usage: ChatUsage;
  items: ChatItem[];
  requests: ChatRequest[];
  queue: ChatQueued[];
  /** The queue waits for the user: after a stop, a failed turn or a restart. */
  queueHeld?: boolean;
  /** When the chat goes on by itself after a usage limit, as the user asked. */
  continuesAt?: number | null;
  /** The newest turns this chat saw, by id. History the agent replays has none. */
  turns?: Record<string, ChatTurn>;
  /** What was said before this chat changed agents; opens it with `ChatOpenRequest.continues`. */
  continues?: string;
  /** The agent does not know yet what was said with the other one: the next message brings it. */
  untold?: boolean;
  /** True when older items exist before items[0]. */
  earlier: boolean;
  /** Increases by one per event. A gap means: fetch the snapshot again. */
  seq: number;
}

export type ChatEvent =
  /** `known`: not new, so a view that no longer holds the item leaves it out. Only the engine sets it. */
  | { type: "item"; item: ChatItem; known?: boolean }
  /** Append to `text` (assistant, reasoning, plan), `output` (tool) or `draft` (visual). */
  | { type: "delta"; itemId: string; text: string }
  /** From a driver to the engine only: the next piece of the JSON a page is sent in (drawing.ts). */
  | { type: "drawing"; itemId: string; json: string }
  | { type: "remove-items"; ids: string[] }
  | { type: "request"; request: ChatRequest }
  | { type: "request-closed"; id: string }
  | { type: "turn-started"; turnId: string; at: number }
  /** The engine fills in `at` when the driver leaves it out. */
  | { type: "turn-ended"; turnId: string; status: "done" | "error" | "stopped"; at?: number }
  | { type: "patch"; patch: Partial<Pick<ChatSnapshot,
      "state" | "error" | "nativeSessionId" | "title" | "capabilities" | "settings" | "models" | "commands" | "usage" | "queue" | "queueHeld" | "continuesAt" | "untold" | "earlier">> };

export interface ChatEventEnvelope { id: ChatEngineId; seq: number; event: ChatEvent }

export interface ChatOpenRequest {
  runtime: ChatEngineRuntime;
  cwd: string;
  paneId: string | null;
  workspaceId?: string;
  /** Resume this agent session. Omit for a new one. */
  nativeSessionId?: string;
  settings?: ChatSettings;
  /** The Studio account the pane belongs to; the existing profile ids. */
  accountProfileId?: string;
  /** From `ChatSnapshot.continues`, for a chat whose session does not exist yet. */
  continues?: string;
}

/** Every call resolves; `error` is text for the user. */
export type ChatResult<T = undefined> = { ok: true; value: T } | {
  ok: false; error: string;
  /** Only the user's word is missing: trustFolder(cwd), then open again. */
  needsTrust?: true;
};

/** The chat of the new agent, and the Studio account it runs on. */
export type ChatContinued = ChatSnapshot & { accountProfileId?: string };

/** The form of `ChatSnapshot.continues`. It names a file. */
export const isPastId = (id: unknown): id is string => typeof id === "string" && /^past-[a-f0-9-]{36}$/.test(id);

/** What the resumed CLI needs, once the chat process is confirmed gone. */
export interface ChatHandoff {
  runtime: ChatEngineRuntime;
  nativeSessionId: string | null;
  cwd: string;
  settings: ChatSettings;
  accountProfileId?: string;
}

/** window.spark.chatEngine */
export interface ChatEngineApi {
  open(request: ChatOpenRequest): Promise<ChatResult<ChatSnapshot>>;
  /** The user's answer to "Do you trust this folder?", remembered for this folder. */
  trustFolder(cwd: string): Promise<ChatResult>;
  snapshot(id: ChatEngineId): Promise<ChatSnapshot | null>;
  /** The open chat of a pane, after a renderer reload. */
  forPane(paneId: string): Promise<ChatSnapshot | null>;
  earlier(id: ChatEngineId, beforeItemId: string): Promise<ChatResult<{ items: ChatItem[]; earlier: boolean }>>;
  /** While working: steers when `steer` is set and supported, else queues. */
  send(id: ChatEngineId, input: ChatInput, options?: { clientId?: string; steer?: boolean }): Promise<ChatResult<{ delivery: "accepted" | "queued" | "uncertain" }>>;
  /** Takes an `uncertain` or `failed` message off the timeline for good. It is not sent again. */
  dismiss(id: ChatEngineId, itemId: string): Promise<ChatResult>;
  /** Removes a queued message and returns it to the composer. */
  unqueue(id: ChatEngineId, queuedId: string): Promise<ChatResult<ChatInput>>;
  /** Replaces a queued message where it stands, files and skill included. Its pictures stay when `images` is absent. */
  editQueued(id: ChatEngineId, queuedId: string, input: ChatInput): Promise<ChatResult>;
  /** Every queued id, in the new order. */
  reorderQueue(id: ChatEngineId, queuedIds: string[]): Promise<ChatResult>;
  stop(id: ChatEngineId): Promise<ChatResult>;
  /** Goes on once the limit in this notice is over (chat-limit.ts), also after a restart. */
  continueAtReset(id: ChatEngineId, itemId: string): Promise<ChatResult>;
  /** By pane: its chat may be asleep. */
  cancelContinue(paneId: string): Promise<ChatResult>;
  /** Ends work left running: these items, or all of it. */
  stopBackground(id: ChatEngineId, itemIds?: string[]): Promise<ChatResult>;
  respond(id: ChatEngineId, requestId: string, response: ChatResponse): Promise<ChatResult>;
  configure(id: ChatEngineId, settings: ChatSettings): Promise<ChatResult>;
  compact(id: ChatEngineId): Promise<ChatResult>;
  /** Drops this user message and everything after it. */
  rewind(id: ChatEngineId, itemId: string): Promise<ChatResult<ChatInput>>;
  fork(id: ChatEngineId, itemId?: string): Promise<ChatResult<{ nativeSessionId: string }>>;
  /** The agents a chat can go on with: installed, and signed in as far as Studio can tell. */
  continueTargets(): Promise<ChatEngineRuntime[]>;
  /**
   * Goes on with another agent in the same pane. The chat keeps its agent
   * until the other one has started; its session stays saved.
   */
  continueWith(id: ChatEngineId, runtime: ChatEngineRuntime, settings?: ChatSettings): Promise<ChatResult<ChatContinued>>;
  /** Refuses with an error while a turn runs unless `force`. */
  close(id: ChatEngineId, options?: { force?: boolean }): Promise<ChatResult<ChatHandoff>>;
  onEvent(listener: (envelope: ChatEventEnvelope) => void): () => void;
}

const DELTA_FIELD = { assistant: "text", reasoning: "text", plan: "text", tool: "output", visual: "draft" } as const;

// From the end: nearly every event names one of the newest items.
export function indexOfItem(items: ChatItem[], id: string): number {
  let index = items.length - 1;
  while (index >= 0 && items[index].id !== id) index--;
  return index;
}

/** A user's message begins a turn, unless it joined the one that ran. So does another agent. */
export function beginsTurn(item: ChatItem): boolean {
  return item.type === "agent-switch" || item.type === "user" && !item.steered && !item.parentId;
}

/**
 * The newest part of a chat. Its size counts what the agent itself said and
 * did: one busy subagent has more steps than the whole conversation, and would
 * push out the messages around it, and its own row with them. Of the steps the
 * newest stay. Returns `items` when all of it does.
 */
export function newestItems(items: ChatItem[], limit: {
  own: number; steps: number; slack?: number;
  /** Goes back to the oldest of these, unless that makes it longer than `most`. */
  keep(item: ChatItem): boolean; most: number;
  starts?(item: ChatItem): boolean;
}): ChatItem[] {
  const { slack = 0, starts } = limit;
  const own = items.flatMap((item, index) => item.parentId ? [] : [index]);
  let cut = 0;
  if (own.length > limit.own + slack) {
    const end = own.length - limit.own;
    const kept = own.findIndex(index => limit.keep(items[index]));
    let at = kept < 0 ? end : Math.min(end, kept);
    while (at > 0 && starts && !starts(items[own[at]])) at--;
    cut = own[own.length - at > limit.most ? end : at];
  }
  const isStep = (item: ChatItem) => !!item.parentId && !(item.type === "tool" && item.kind === "subagent");
  const steps = items.reduce((sum, item, index) => sum + (index >= cut && isStep(item) ? 1 : 0), 0);
  let surplus = steps > limit.steps + slack ? steps - limit.steps : 0;
  if (!cut && !surplus) return items;
  return items.filter((item, index) => index >= cut && !(isStep(item) && surplus-- > 0));
}

function replaceItem(items: ChatItem[], index: number, item: ChatItem): ChatItem[] {
  const next = items.slice();
  next[index] = item;
  return next;
}

const KEPT_TURNS = 200;

function withTurn(turns: Record<string, ChatTurn> = {}, id: string, turn: ChatTurn): Record<string, ChatTurn> {
  const next = { ...turns, [id]: turn };
  const ids = Object.keys(next);
  for (const old of ids.slice(0, -KEPT_TURNS)) delete next[old];
  return next;
}

/** Shared by main and the renderer, so both hold the same state. */
export function applyChatEvent(snapshot: ChatSnapshot, envelope: ChatEventEnvelope): ChatSnapshot {
  const { event, seq } = envelope;
  const next = { ...snapshot, seq };
  switch (event.type) {
    case "item": {
      const index = indexOfItem(snapshot.items, event.item.id);
      if (index < 0 && event.known) return next;
      next.items = index < 0 ? [...snapshot.items, event.item] : replaceItem(snapshot.items, index, event.item);
      return next;
    }
    case "delta": {
      const index = indexOfItem(snapshot.items, event.itemId);
      const item = snapshot.items[index];
      const field = item && DELTA_FIELD[item.type as keyof typeof DELTA_FIELD];
      if (!item || !field) return next;
      const prior = (item as unknown as Record<string, string | undefined>)[field] ?? "";
      next.items = replaceItem(snapshot.items, index, { ...item, [field]: prior + event.text } as ChatItem);
      return next;
    }
    case "remove-items": {
      const gone = new Set(event.ids);
      next.items = snapshot.items.filter(item => !gone.has(item.id));
      return next;
    }
    case "request":
      next.requests = [...snapshot.requests.filter(request => request.id !== event.request.id), event.request];
      return next;
    case "request-closed":
      next.requests = snapshot.requests.filter(request => request.id !== event.id);
      return next;
    case "turn-started":
      next.turns = withTurn(snapshot.turns, event.turnId, { startedAt: event.at, status: "running" });
      return { ...next, turnId: event.turnId, turnStartedAt: event.at };
    case "turn-ended":
      if (snapshot.turns?.[event.turnId]) {
        next.turns = withTurn(snapshot.turns, event.turnId, {
          ...snapshot.turns[event.turnId], status: event.status, ...(event.at === undefined ? {} : { endedAt: event.at }),
        });
      }
      return event.turnId === snapshot.turnId ? { ...next, turnId: null, turnStartedAt: undefined } : next;
    case "patch":
      return { ...next, ...event.patch };
    case "drawing":
      return next;
  }
}

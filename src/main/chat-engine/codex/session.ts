// Turn, steer, subagent and terminal lifecycle rules ported from T3 Code
// (apps/server/src/orchestration-v2/Adapters/CodexAdapter.ts and
// CodexSteerReceipts.ts), MIT, (c) T3 Tools Inc.
import { randomUUID } from "node:crypto";
import type {
  ChatCapabilities, ChatCommand, ChatInput, ChatItem, ChatResponse, ChatSettings, ChatStatus,
} from "@shared/chat-engine";
import { DeliveryUncertainError, type ChatDriverContext, type ChatDriverSession, type ChatMcpHost } from "../driver";
import {
  agentEntries, agentItem, agentItemId, errorItemId, errorText, fileChanges, historyItems, IMPLEMENT_PLAN,
  MAX_OUTPUT_CHARS, settled, toChatInput, toChatItem, toUserInput, userItem, type AgentEntry, type ItemContext, type ToolItem,
} from "./items";
import { canRetry, isUsageLimit, mergeLimits, reachedLimit, usageLimits } from "./limits";
import type {
  CodexItem, CodexModel, CodexSkill, CodexThread, CodexTurn, CommandApproval, ElicitationRequest, FileChangeApproval,
  PermissionsApproval, RateLimitSnapshot, RateLimitsRead, RequestId, ThreadOpened, ThreadSettings, TokenUsage,
  TurnError, TurnsPage, UserInput, UserInputRequest,
} from "./protocol";
import {
  ACCEPT_MCP_TOOL, commandApproval, elicitation, fileChangeApproval, isAskedMcpCall, isMcpToolApproval, permissionsApproval, userQuestions,
  type PendingRequest,
} from "./requests";
import { CodexRequestError, CodexRpc, CodexUnansweredError } from "./rpc";
import { chatModels, chatSettings, CUSTOM_MODE, PERMISSION_MODES, permissionsFor, serviceTierFor, type Permissions } from "./settings";

const INITIALIZE_TIMEOUT_MS = 30_000;
const STOP_TIMEOUT_MS = 10_000;
const HISTORY_TURNS = 30;
const MAX_AGENT_DEPTH = 8;
const AGENT_HISTORY_TURNS = 20;
const MAX_STRAY_EVENTS = 500;

const THREAD_CONFIG = {
  // Newer models leave the checklist tool out unless a client asks for it.
  "tools.update_plan.enabled": true,
  // Codex waits 1 s for optional MCP servers, too short for a cold npx start.
  mcp_optional_startup_grace_ms: 10_000,
};

interface Outstanding extends PendingRequest {
  /** Absent for what the driver asks by itself: plans and async questions. */
  rpcId?: RequestId;
  handle?(response: ChatResponse): Promise<void>;
}

interface Notification { method: string; params: Record<string, unknown> }

function friendly(error: unknown): Error {
  if (!(error instanceof CodexRequestError)) return error instanceof Error ? error : new Error("Codex could not do this.");
  if (error.message.includes("already has an active writer")) {
    // Codex's shared daemon keeps a conversation for a minute after its window is gone.
    return new Error("This conversation is open in another Codex window. Close it there, then try again. Codex can take a minute to let go of it.");
  }
  if (/no rollout found|thread not found/i.test(error.message)) return new Error("Codex no longer has this conversation.");
  if (error.code === -32001) return new Error("Codex is busy. Try again in a moment.");
  return new Error(error.message);
}

export class CodexSession implements ChatDriverSession {
  capabilities!: ChatCapabilities;
  readonly mcp: ChatMcpHost;

  private readonly rpc: CodexRpc;
  private threadId = "";
  private thread!: CodexThread;
  /** Codex writes a thread to disk with its first message; before that nothing can resume it. */
  private saved = false;
  private settings!: ThreadSettings;
  private initial!: Permissions;
  private modeBeforePlan = "auto";
  private models: CodexModel[] = [];
  private skills: CodexSkill[] = [];
  private limits: RateLimitSnapshot | null = null;
  private summary: string | undefined;

  /** Rows that can still change, and those of the newest turn. The engine keeps the rest. */
  private readonly items = new Map<string, ChatItem>();
  /** Every row the chat was given, in `order`. */
  private readonly rows = new Map<string, Pick<ChatItem, "type" | "turnId" | "at">>();
  private order: string[] = [];
  /** The user's messages as Codex has them. Null: it holds pictures, so a rewind asks Codex for it. */
  private readonly inputs = new Map<string, UserInput[] | null>();
  private readonly pages = new Map<string, string>();

  private backlog: (() => void)[] | null = [];
  private readonly strays = new Map<string, Notification[]>();
  /** Running turns by id, with the thread each belongs to. */
  private readonly turns = new Map<string, string>();
  private readonly endedTurns = new Set<string>();
  private rootTurn: string | null = null;
  private starting: Promise<unknown> | null = null;
  /** Turns the user stopped or is stopping, and when. Zero: Codex ended the turn as interrupted by itself. */
  private readonly interrupted = new Map<string, number>();
  private readonly turnWaiters = new Map<string, () => void>();
  /** Sent, but not yet seen in the conversation. */
  private readonly unrecorded = new Map<string, { input: ChatInput; turnId: string; steered: boolean }>();
  private readonly sentNotes = new Map<string, string>();
  private readonly processIds = new Map<string, { threadId: string; processId: string }>();
  /** Commands the user stopped. Codex reports their end as a failure, before or after its answer. */
  private readonly ended = new Set<string>();
  private readonly reasoningPart = new Map<string, string>();
  private readonly denials = new Map<string, string>();
  private readonly failures = new Map<string, TurnError>();
  private readonly failedServers = new Set<string>();
  private readonly closedThreads = new Map<string, () => void>();
  private readonly requests = new Map<string, Outstanding>();
  /** MCP calls that full access already approved. */
  private readonly vouched = new Set<string>();
  private followUp: string | null = null;
  private closing: Promise<{ nativeSessionId: string | null; settings: ChatSettings }> | null = null;

  get pid(): number | undefined { return this.rpc.pid; }

  private constructor(private readonly context: ChatDriverContext) {
    this.rpc = new CodexRpc({
      binary: context.binary, args: ["app-server", ...context.launchArgs], cwd: context.request.cwd, env: context.env, machine: context.machine,
    }, {
      notification: (method, params) => this.whenReady(() => this.notified({ method, params: (params ?? {}) as Notification["params"] })),
      request: (id, method, params) => this.whenReady(() => this.requested(id, method, params)),
      exit: info => this.exited(info),
      log: context.log,
    });
    this.mcp = {
      listTools: async server => {
        const { data } = await this.call<{ data: { name: string; tools: Record<string, { name: string } | undefined> }[] }>("mcpServerStatus/list", {
          threadId: this.threadId, serverName: server, detail: "toolsAndAuthOnly",
        });
        return Object.values(data.find(entry => entry.name === server)?.tools ?? {}).filter(tool => tool !== undefined);
      },
      callTool: async (server, tool, args) => {
        const result = await this.call<Awaited<ReturnType<ChatMcpHost["callTool"]>>>("mcpServer/tool/call", { threadId: this.threadId, server, tool, arguments: args });
        return {
          content: result.content,
          ...(result.structuredContent != null ? { structuredContent: result.structuredContent } : {}),
          ...(result.isError ? { isError: true } : {}),
          ...(result._meta != null ? { _meta: result._meta } : {}),
        };
      },
      readResource: async (server, uri) => {
        const { contents } = await this.call<{ contents: unknown[] }>("mcpServer/resource/read", { threadId: this.threadId, server, uri });
        return { contents };
      },
    };
  }

  static async open(context: ChatDriverContext): Promise<CodexSession> {
    const { signal } = context;
    signal?.throwIfAborted();
    const session = new CodexSession(context);
    let abort: (() => void) | undefined;
    try {
      const setup = session.setUp();
      setup.catch(() => undefined);
      await Promise.race([setup, new Promise((_, reject) => {
        abort = () => reject(new Error("The chat was closed while Codex was starting."));
        signal?.addEventListener("abort", abort, { once: true });
      })]);
      return session;
    } catch (error) {
      const died = error instanceof CodexUnansweredError ? session.rpc.startupError() : "";
      session.closing ??= Promise.resolve({ nativeSessionId: null, settings: {} });
      await session.rpc.close();
      throw died ? new Error(`Codex could not start. ${died}`) : friendly(error);
    } finally {
      if (abort) signal?.removeEventListener("abort", abort);
    }
  }

  private async setUp(): Promise<void> {
    const { request } = this.context;
    await this.rpc.request("initialize", {
      clientInfo: { name: "codara_studio", title: "Codara Studio", version: "1" },
      capabilities: {
        experimentalApi: true, requestAttestation: false, optOutNotificationMethods: ["turn/diff/updated"],
        extensions: { "io.modelcontextprotocol/ui": { mimeTypes: ["text/html;profile=mcp-app"] } },
      },
    }, INITIALIZE_TIMEOUT_MS);
    this.rpc.notify("initialized");
    const [models, config, opened] = await Promise.all([
      this.listModels(),
      this.rpc.request<{ config?: { model_reasoning_summary?: string | null } }>("config/read", { cwd: request.cwd, includeLayers: false }).catch(() => null),
      request.nativeSessionId ? this.resume(request.nativeSessionId) : this.rpc.request<ThreadOpened>("thread/start", { cwd: request.cwd, config: THREAD_CONFIG }),
    ]);
    this.models = models;
    // Codex shows no thinking unless a summary is asked for.
    this.summary = config?.config?.model_reasoning_summary ? undefined : "auto";
    this.adopt(opened);
    const turns = request.nativeSessionId ? await this.firstPage(opened) : [];
    if (request.settings) {
      await this.applySettings(request.settings).catch(error => {
        this.whenReady(() => this.notice("open-settings", "warning", `Codex kept its own settings: ${friendly(error).message}`));
      });
    }
    this.saved = !!request.nativeSessionId;
    this.context.emit({ type: "patch", patch: {
      capabilities: this.capabilities, models: chatModels(this.models, this.settings.model), settings: this.current(),
      title: this.thread.name ?? null, earlier: this.pages.size > 0,
      ...(this.saved ? { nativeSessionId: this.threadId } : {}),
    } });
    for (const item of await this.history(turns)) this.put(item);
    this.reopenPlan(turns.at(-1));
    this.forget();
    const waiting = this.backlog ?? [];
    this.backlog = null;
    for (const event of waiting) event();
    void this.listSkills();
    void this.readLimits();
  }

  private async resume(threadId: string): Promise<ThreadOpened> {
    const resume = () => this.rpc.request<ThreadOpened>("thread/resume", {
      threadId, cwd: this.context.request.cwd, config: THREAD_CONFIG, excludeTurns: true,
      initialTurnsPage: { limit: HISTORY_TURNS, sortDirection: "desc", itemsView: "full" },
    });
    return resume().catch(async error => {
      if (!(error instanceof CodexRequestError) || !/is archived|codex unarchive/i.test(error.message)) throw error;
      await this.rpc.request("thread/unarchive", { threadId });
      return resume();
    });
  }

  private adopt(opened: ThreadOpened): void {
    this.thread = opened.thread;
    this.threadId = opened.thread.id;
    this.settings = {
      approvalPolicy: opened.approvalPolicy, approvalsReviewer: opened.approvalsReviewer, sandboxPolicy: opened.sandbox,
      model: opened.model, serviceTier: opened.serviceTier, effort: opened.reasoningEffort, collaborationMode: opened.collaborationMode ?? null,
    };
    this.initial = { approvalPolicy: opened.approvalPolicy, approvalsReviewer: opened.approvalsReviewer, sandboxPolicy: opened.sandbox };
    const opening = chatSettings({ ...this.settings, collaborationMode: null }, this.models).permissionMode;
    const custom = opening === CUSTOM_MODE.id;
    // A resumed thread keeps what was last chosen in it, which need not be the default.
    const usual = this.context.request.nativeSessionId ? undefined : opening;
    this.capabilities = {
      images: true, files: true, steer: true, fork: true, compact: true, modelChange: true, effortChange: true, mcpApps: true,
      // Codex can only cut back a thread stored in its paginated format.
      rewind: opened.thread.historyMode === "paginated",
      fastMode: chatModels(this.models, opened.model).some(model => model.fastMode),
      permissionModes: (custom ? [CUSTOM_MODE, ...PERMISSION_MODES] : PERMISSION_MODES).map(mode => (mode.id === usual ? { ...mode, isDefault: true } : mode)),
      stopBackground: true,
    };
  }

  // ---------------------------------------------------------------- history

  private listTurns(threadId: string, cursor: string | null, limit: number): Promise<TurnsPage> {
    return this.rpc.request<TurnsPage>("thread/turns/list", { threadId, cursor, limit, sortDirection: "desc", itemsView: "full" });
  }

  private async firstPage(opened: ThreadOpened): Promise<CodexTurn[]> {
    return this.takePage(opened.initialTurnsPage ?? await this.listTurns(this.threadId, null, HISTORY_TURNS));
  }

  /** A page of turns oldest first. Remembers where the page before it starts. */
  private takePage(page: TurnsPage): CodexTurn[] {
    const turns = [...page.data].reverse();
    for (const turn of turns) {
      this.endedTurns.add(turn.id);
      for (const item of turn.items) if (item.type === "userMessage") this.keepInput(item);
    }
    this.pages.clear();
    const first = historyItems(turns, { cwd: this.context.request.cwd })[0];
    if (page.nextCursor && first) this.pages.set(first.id, page.nextCursor);
    return turns;
  }

  private async history(turns: CodexTurn[]): Promise<ChatItem[]> {
    return this.withAgents(historyItems(turns, { cwd: this.context.request.cwd }), 0, new Set([agentItemId(this.threadId)]));
  }

  /**
   * Codex keeps each subagent's work in a thread of its own, and so the work of theirs.
   * One that writes to the main agent or to another subagent names it like one it
   * started: `placed` holds who has a row, so nobody's work moves under the writer.
   */
  private async withAgents(all: ChatItem[], depth: number, placed: Set<string>): Promise<ChatItem[]> {
    const { cwd } = this.context.request;
    const items = all.filter(item => !item.id.startsWith("agent:") || !placed.has(item.id));
    for (const item of items) if (item.id.startsWith("agent:")) placed.add(item.id);
    const whole = await Promise.all(items.map(async (item): Promise<ChatItem[]> => {
      if (item.type !== "tool" || !item.id.startsWith("agent:") || depth >= MAX_AGENT_DEPTH) return [item];
      const page = await this.listTurns(item.id.slice("agent:".length), null, AGENT_HISTORY_TURNS).catch(() => null);
      if (!page) return [item];
      const turns = [...page.data].reverse();
      const asked = turns[0]?.items.find(entry => entry.type === "userMessage");
      const prompt = asked?.type === "userMessage" ? toChatInput(asked.content).text.trim() : "";
      const row = !item.detail && prompt && prompt !== item.title ? { ...item, detail: prompt } : item;
      return [row, ...await this.withAgents(historyItems(turns, { cwd, parentId: item.id }), depth + 1, placed)];
    }));
    return whole.flat();
  }

  async earlier(beforeItemId: string): Promise<{ items: ChatItem[]; earlier: boolean }> {
    const cursor = this.pages.get(beforeItemId);
    if (!cursor) return { items: [], earlier: false };
    try {
      const items = await this.history(this.takePage(await this.listTurns(this.threadId, cursor, HISTORY_TURNS)));
      for (const item of items) {
        this.rows.set(item.id, { type: item.type, turnId: item.turnId, at: item.at });
        if (item.id.startsWith("agent:")) this.items.set(item.id, item);
      }
      this.order = [...items.map(item => item.id), ...this.order];
      return { items, earlier: this.pages.size > 0 };
    } catch (error) {
      this.pages.set(beforeItemId, cursor);
      throw friendly(error);
    }
  }

  // --------------------------------------------------------------- messages

  async send(input: ChatInput, clientId: string): Promise<void> {
    if (this.rootTurn || this.starting) throw new Error("Codex is still working on the last message.");
    const params = {
      threadId: this.threadId, clientUserMessageId: clientId, input: this.userInput(input),
      ...(this.summary ? { summary: this.summary } : {}),
      // Written by an app, so Codex must read it as quoted data.
      ...(input.appContext?.length ? { additionalContext: Object.fromEntries(input.appContext.map(note => [note.key, { kind: "untrusted", value: note.text }])) } : {}),
    };
    const entry = { input, turnId: "", steered: false };
    this.unrecorded.set(clientId, entry);
    const start = this.deliver<{ turn: CodexTurn }>("turn/start", params, clientId);
    this.starting = start.catch(() => undefined);
    try {
      const { turn } = await start;
      entry.turnId = turn.id;
      this.rejectPlan();
      this.noteSent(input);
      this.beginTurn(this.threadId, turn.id);
      if (this.endedTurns.has(turn.id)) this.dropUnrecorded(turn.id);
    } finally {
      this.starting = null;
    }
  }

  async steer(input: ChatInput, clientId: string): Promise<void> {
    await this.starting;
    const turnId = this.rootTurn;
    if (!turnId) throw new Error("Codex has finished. Send this as a new message.");
    // Codex loads a skill only when a turn starts, and would silently ignore it here.
    if (input.skill) throw new Error("Codex can only use a skill in a new message. Send it when this turn ends.");
    const notes = (input.appContext ?? []).filter(note => this.sentNotes.get(note.key) !== note.text)
      .map(note => ({ type: "text", text: `<external_${note.key}>${note.text}</external_${note.key}>`, text_elements: [] }));
    this.unrecorded.set(clientId, { input, turnId, steered: true });
    await this.deliver("turn/steer", {
      threadId: this.threadId, expectedTurnId: turnId, clientUserMessageId: clientId, input: [...notes, ...this.userInput(input)],
    }, clientId);
    this.noteSent(input);
    if (this.endedTurns.has(turnId)) this.dropUnrecorded(turnId);
  }

  private userInput(input: ChatInput): UserInput[] {
    if (input.images?.length && this.models.find(model => model.model === this.settings.model)?.inputModalities.includes("image") === false) {
      throw new Error("This model cannot read images. Choose another model or remove the image.");
    }
    const { skill } = input;
    const path = skill && (skill.path ?? this.skills.find(entry => entry.name === skill.name)?.path);
    const parts = toUserInput(input, path);
    if (parts.length === 0) throw new Error("Write a message first.");
    return parts;
  }

  private async deliver<T>(method: string, params: unknown, clientId: string): Promise<T> {
    try {
      return await this.rpc.request<T>(method, params);
    } catch (error) {
      if (error instanceof CodexUnansweredError) throw new DeliveryUncertainError("Codex stopped responding before it confirmed this message.");
      this.unrecorded.delete(clientId);
      throw friendly(error);
    }
  }

  private noteSent(input: ChatInput): void {
    for (const note of input.appContext ?? []) this.sentNotes.set(note.key, note.text);
  }

  /** Stop can drop a message Codex had acknowledged. Only its recorded copy proves delivery. */
  private dropUnrecorded(turnId: string): void {
    for (const [clientId, { input, turnId: owner, steered }] of this.unrecorded) {
      if (owner !== turnId) continue;
      this.unrecorded.delete(clientId);
      this.put({ id: clientId, clientId, turnId, at: Date.now(), type: "user", text: input.text, delivery: "failed", ...(steered ? { steered } : {}), ...(input.files?.length ? { files: input.files } : {}) });
    }
  }

  async stop(): Promise<void> {
    await this.starting;
    const root = this.rootTurn;
    const targets = [...this.turns];
    if (targets.length === 0) return;
    const ended = root ? new Promise<void>(resolve => this.turnWaiters.set(root, resolve)) : Promise.resolve();
    for (const [turnId] of targets) this.interrupted.set(turnId, Date.now());
    const results = await Promise.allSettled(targets.map(([turnId, threadId]) => this.rpc.request("turn/interrupt", { threadId, turnId }, STOP_TIMEOUT_MS)));
    let timer: NodeJS.Timeout | undefined;
    const confirmed = await Promise.race([ended.then(() => true), new Promise<boolean>(resolve => { timer = setTimeout(() => resolve(false), STOP_TIMEOUT_MS); })]);
    clearTimeout(timer);
    if (confirmed) return;
    if (root) this.turnWaiters.delete(root);
    const refused = results.find(result => result.status === "rejected");
    throw refused?.status === "rejected" ? friendly(refused.reason) : new Error("Codex has not confirmed the stop.");
  }

  async compact(): Promise<void> {
    if (!this.saved) throw new Error("There is nothing to compact yet.");
    await this.call("thread/compact/start", { threadId: this.threadId });
  }

  async rewind(itemId: string): Promise<ChatInput> {
    if (this.rootTurn || this.starting) throw new Error("Stop Codex before you go back.");
    const item = this.rows.get(itemId);
    const kept = this.inputs.get(itemId);
    if (item?.type !== "user" || !item.turnId || kept === undefined) throw new Error("Codex can only go back to one of your messages.");
    const first = this.order.find(id => { const entry = this.rows.get(id); return entry?.type === "user" && entry.turnId === item.turnId; });
    if (first !== itemId) throw new Error("This message joined a turn that was already running. Go back to the message that started it.");
    const input = kept ?? await this.savedInput(item.turnId, itemId);
    if (this.rootTurn || this.starting) throw new Error("Stop Codex before you go back.");
    await this.call("thread/revert", { threadId: this.threadId, beforeTurnId: item.turnId });
    const from = this.order.indexOf(itemId);
    const ids = this.order.slice(from);
    this.order = this.order.slice(0, from);
    for (const id of ids) {
      this.items.delete(id);
      this.rows.delete(id);
      this.inputs.delete(id);
    }
    this.closeRequests(() => true);
    this.context.emit({ type: "remove-items", ids });
    return toChatInput(input);
  }

  private keepInput(item: Extract<CodexItem, { type: "userMessage" }>): void {
    this.inputs.set(item.clientId ?? item.id, item.content.some(part => part.type === "image") ? null : item.content);
  }

  private async savedInput(turnId: string, itemId: string): Promise<UserInput[]> {
    let cursor: string | null = null;
    do {
      const page: TurnsPage = await this.listTurns(this.threadId, cursor, HISTORY_TURNS).catch(error => { throw friendly(error); });
      for (const item of page.data.find(turn => turn.id === turnId)?.items ?? []) {
        if (item.type === "userMessage" && (item.clientId ?? item.id) === itemId) return item.content;
      }
      cursor = page.nextCursor;
    } while (cursor);
    throw new Error("Codex no longer has this message.");
  }

  async fork(itemId?: string): Promise<{ nativeSessionId: string }> {
    if (!this.saved) throw new Error("There is no conversation to copy yet.");
    const turnId = itemId ? this.rows.get(itemId)?.turnId : undefined;
    if (itemId && !turnId) throw new Error("Codex cannot copy the conversation from here.");
    if (this.rootTurn && (!turnId || turnId === this.rootTurn)) throw new Error("Wait for Codex to finish, then copy the conversation.");
    const { thread } = await this.call<ThreadOpened>("thread/fork", {
      threadId: this.threadId, cwd: this.context.request.cwd, excludeTurns: true,
      ...(turnId ? { lastTurnId: turnId } : {}),
      // While it is loaded here, no other process may open the copy.
      config: { thread_unload_delay_secs: 0 },
    });
    let timer: NodeJS.Timeout | undefined;
    const unloaded = new Promise<void>((resolve, reject) => {
      this.closedThreads.set(thread.id, resolve);
      timer = setTimeout(() => reject(new Error("Codex made the copy but has not released it. Close this chat, then open the copy.")), STOP_TIMEOUT_MS);
    });
    try {
      await Promise.all([this.call("thread/unsubscribe", { threadId: thread.id }), unloaded]);
    } finally {
      clearTimeout(timer);
      this.closedThreads.delete(thread.id);
    }
    return { nativeSessionId: thread.id };
  }

  // --------------------------------------------------------------- settings

  async configure(settings: ChatSettings): Promise<void> {
    await this.applySettings(settings).catch(error => { throw friendly(error); });
    this.publishSettings();
  }

  private async applySettings(next: ChatSettings): Promise<void> {
    const before = this.current();
    const model = next.model ?? this.settings.model;
    const known = this.models.find(entry => entry.model === model);
    const offered = known?.supportedReasoningEfforts.map(entry => entry.reasoningEffort);
    let effort = next.effort ?? this.settings.effort;
    if (effort && offered?.length && !offered.includes(effort)) effort = known?.defaultReasoningEffort ?? null;
    const serviceTier = serviceTierFor(known, next.fastMode ?? before.fastMode ?? false);
    const mode = next.permissionMode ?? before.permissionMode ?? "auto";
    const permissions = next.permissionMode === undefined ? null : permissionsFor(mode, this.initial);
    if (next.permissionMode !== undefined && !permissions) throw new Error("Codex does not have this permission mode.");
    if (mode === "plan" && before.permissionMode && before.permissionMode !== "plan") this.modeBeforePlan = before.permissionMode;
    const collaborationMode = {
      mode: mode === "plan" ? "plan" : "default",
      // Null instructions mean Codex's own for the mode.
      settings: { model, reasoning_effort: effort, developer_instructions: null },
    };
    await this.rpc.request("thread/settings/update", {
      threadId: this.threadId, model, serviceTier, collaborationMode,
      ...(effort ? { effort } : {}), ...permissions,
    });
    this.settings = { ...this.settings, model, serviceTier, effort, collaborationMode, ...permissions };
  }

  private current(): ChatSettings {
    return chatSettings(this.settings, this.models);
  }

  private publishSettings(): void {
    this.context.emit({ type: "patch", patch: { settings: this.current() } });
  }

  private async listModels(): Promise<CodexModel[]> {
    const models: CodexModel[] = [];
    let cursor: string | null = null;
    do {
      const page: { data: CodexModel[]; nextCursor: string | null } = await this.rpc.request("model/list", { cursor, includeHidden: true });
      models.push(...page.data);
      cursor = page.nextCursor;
    } while (cursor && models.length < 1_000);
    return models;
  }

  private async listSkills(): Promise<void> {
    const { cwd } = this.context.request;
    const listed = await this.rpc.request<{ data: { skills: CodexSkill[] }[] }>("skills/list", { cwds: [cwd] }).catch(() => null);
    if (!listed || this.closing) return;
    this.skills = listed.data.flatMap(entry => entry.skills).filter(skill => skill.enabled);
    const commands = this.skills.map((skill): ChatCommand => ({
      name: skill.name, kind: "skill", path: skill.path,
      description: skill.interface?.shortDescription || skill.shortDescription || skill.description,
      scope: skill.scope === "repo" ? "project" : skill.scope === "user" ? "user" : "system",
    }));
    this.context.emit({ type: "patch", patch: { commands } });
  }

  private async readLimits(): Promise<void> {
    const before = this.limits;
    const read = await this.rpc.request<RateLimitsRead>("account/rateLimits/read", null).catch(() => null);
    // An update that landed meanwhile is newer than this answer.
    if (!read || this.closing || this.limits !== before) return;
    this.limits = mergeLimits(before, read.rateLimitsByLimitId?.codex ?? read.rateLimits);
    this.context.emit({ type: "patch", patch: { usage: this.usage() } });
  }

  private tokens: TokenUsage | null = null;

  private usage() {
    const limits = usageLimits(this.limits);
    const { tokens } = this;
    return {
      ...(tokens ? {
        contextTokens: tokens.last.totalTokens, inputTokens: tokens.total.inputTokens, outputTokens: tokens.total.outputTokens,
        ...(tokens.modelContextWindow ? { contextWindow: tokens.modelContextWindow } : {}),
      } : {}),
      ...(limits.length ? { limits } : {}),
    };
  }

  // ---------------------------------------------------------------- items

  private put(item: ChatItem): void {
    const prior = this.rows.get(item.id);
    if (!prior) this.order.push(item.id);
    const next = prior ? { ...item, at: prior.at } : item;
    this.items.set(item.id, next);
    this.rows.set(item.id, { type: next.type, turnId: next.turnId, at: next.at });
    this.context.emit({ type: "item", item: next });
  }

  /** Lets go of finished rows. Not before the next turn: a turn's last words can come after its end. */
  private forget(): void {
    const asked = new Set([...this.requests.values()].map(({ request }) => request.itemId));
    for (const [id, item] of this.items) {
      const open = (item.turnId && this.turns.has(item.turnId)) || (item.type === "tool" && item.status === "running");
      // A subagent's row places the work in its thread, and a stopped command still reports its end.
      if (!open && !id.startsWith("agent:") && !this.ended.has(id) && !asked.has(id)) this.items.delete(id);
    }
  }

  private remove(id: string): void {
    this.items.delete(id);
    if (!this.rows.delete(id)) return;
    this.order = this.order.filter(entry => entry !== id);
    this.context.emit({ type: "remove-items", ids: [id] });
  }

  private append(id: string, text: string): void {
    const item = this.items.get(id);
    if (!item || !text) return;
    if (item.type === "tool") {
      if ((item.output?.length ?? 0) > MAX_OUTPUT_CHARS) return;
      const output = (item.output ?? "") + text;
      if (output.length > MAX_OUTPUT_CHARS) return this.put({ ...item, output, outputTruncated: true });
      this.items.set(id, { ...item, output });
    } else if ("text" in item) {
      this.items.set(id, { ...item, text: item.text + text });
    } else return;
    this.context.emit({ type: "delta", itemId: id, text });
  }

  private notice(id: string, level: "info" | "warning" | "error", text: string): void {
    this.put({ id: `notice:${id}`, turnId: this.rootTurn, at: Date.now(), type: "notice", level, text });
  }

  private itemContext(threadId: string, turnId: string): ItemContext {
    return { turnId, at: Date.now(), cwd: this.context.request.cwd, ...(threadId === this.threadId ? {} : { parentId: agentItemId(threadId) }) };
  }

  private streamed(params: Record<string, unknown>, type: "assistant" | "reasoning" | "plan", delta: string): void {
    const { threadId, turnId, itemId } = params as { threadId: string; turnId: string; itemId: string };
    this.recovered(turnId);
    if (!this.items.has(itemId)) {
      if (this.rows.has(itemId)) return;
      // Codex opens every stream with an empty item; a row appears with its first words.
      if (!delta.trim()) return;
      const { cwd: _cwd, ...shared } = this.itemContext(threadId, turnId);
      this.put({ ...shared, id: itemId, text: "", streaming: true, ...(type === "plan" ? { type, state: "proposed" } : { type }) });
    }
    this.append(itemId, delta);
  }

  private reasoned(params: Record<string, unknown>, source: "summary" | "content", index: unknown): void {
    const itemId = params.itemId as string;
    const part = `${source}:${String(index)}`;
    const prior = this.reasoningPart.get(itemId);
    if (source === "content" && prior?.startsWith("summary")) return;
    this.reasoningPart.set(itemId, part);
    this.streamed(params, "reasoning", (prior && prior !== part && this.items.has(itemId) ? "\n\n" : "") + String(params.delta ?? ""));
  }

  private itemChanged(params: { item: CodexItem; threadId: string; turnId: string }, live: boolean): void {
    const { item, threadId, turnId } = params;
    const context = this.itemContext(threadId, turnId);
    if (item.type === "userMessage") return this.userRecorded(item, context);
    this.recovered(turnId);
    const agents = agentEntries(item);
    if (agents) {
      for (const agent of agents) this.agentChanged(agent, context);
      return;
    }
    if (item.type === "commandExecution") {
      if (live) this.rpc.watchChildren();
      if (live && item.processId) this.processIds.set(item.id, { threadId, processId: item.processId });
      if (!live) this.processIds.delete(item.id);
    }
    if (item.type === "agentMessage" && !live && item.delivery === "async" && item.questions?.length) this.askLater(item.id, turnId, item.questions);
    const mapped = toChatItem(item, context, live);
    if (!live) this.reasoningPart.delete(item.id);
    if (!mapped) {
      // Text that ends empty replaces what streamed; an empty start says nothing yet.
      if (!live) this.remove(item.id);
      return;
    }
    if (mapped.type === "tool") {
      const prior = this.items.get(item.id) as ToolItem | undefined;
      if (mapped.output === undefined && prior?.output) {
        mapped.output = prior.output;
        if (prior.outputTruncated) mapped.outputTruncated = true;
      }
      if (!live && (this.ended.delete(item.id) || this.stoppedWith(turnId, item.completedAtMs)) && mapped.status === "error") mapped.status = "stopped";
      const denial = this.denials.get(item.id);
      if (denial && mapped.status === "declined") mapped.detail = denial;
      // A command that outlived its turn stays marked until it ends.
      if (mapped.status === "running" && prior?.background) mapped.background = true;
    }
    if (mapped.type === "compact") {
      if (live) this.compactedFrom = this.tokens;
      // Codex counts what is left just before it says it is done.
      const [before, after] = [this.compactedFrom?.last.totalTokens, this.tokens?.last.totalTokens];
      if (before) mapped.tokensBefore = before;
      if (!live && after && this.tokens !== this.compactedFrom) mapped.tokensAfter = after;
      if (!live) this.compactedFrom = null;
    }
    this.put(mapped);
  }
  private compactedFrom: TokenUsage | null = null;

  /** Codex calls what a stop ended failed. What had failed before it stays failed. */
  private stoppedWith(turnId: string, completedAt: number | null | undefined): boolean {
    const at = this.interrupted.get(turnId);
    return at !== undefined && !(completedAt && completedAt < at);
  }

  private userRecorded(item: Extract<CodexItem, { type: "userMessage" }>, context: ItemContext): void {
    if (context.parentId) return this.agentPrompted(context.parentId, toChatInput(item.content).text);
    if (!this.saved) {
      this.saved = true;
      this.context.emit({ type: "patch", patch: { nativeSessionId: this.threadId } });
    }
    const sent = item.clientId ? this.unrecorded.get(item.clientId) : undefined;
    if (item.clientId) this.unrecorded.delete(item.clientId);
    const id = item.clientId ?? item.id;
    // Codex reports the message twice, started and completed.
    if (this.inputs.has(id)) return;
    this.keepInput(item);
    this.put(userItem(item, context, sent?.steered ?? false));
  }

  private agentChanged(agent: AgentEntry, context: ItemContext): void {
    if (agent.threadId === this.threadId) return;
    const prior = this.items.get(agentItemId(agent.threadId)) as ToolItem | undefined;
    if (!prior && !agent.title) return;
    this.put(agentItem(agent, context, prior));
    const waiting = this.strays.get(agent.threadId);
    this.strays.delete(agent.threadId);
    for (const event of waiting ?? []) this.notified(event);
  }

  /** What a subagent was told to do, when its start did not say so. */
  private agentPrompted(itemId: string, prompt: string): void {
    const row = this.items.get(itemId);
    if (row?.type === "tool" && prompt.trim() && !row.detail && row.title !== prompt) this.put({ ...row, detail: prompt });
  }

  private agentStatus(threadId: string, status: ChatStatus, output?: string): void {
    const prior = this.items.get(agentItemId(threadId)) as ToolItem | undefined;
    if (!prior || (prior.status === status && !output)) return;
    const { endedAt: _endedAt, background, ...rest } = prior;
    this.put({ ...rest, status, ...(status === "running" ? (background ? { background } : {}) : { endedAt: Date.now() }), ...(output ? { output } : {}) });
  }

  // ---------------------------------------------------------------- turns

  private beginTurn(threadId: string, turnId: string): void {
    if (this.turns.has(turnId) || this.endedTurns.has(turnId)) return;
    this.turns.set(turnId, threadId);
    if (threadId !== this.threadId) return this.agentStatus(threadId, "running");
    this.rootTurn = turnId;
    this.forget();
    this.context.emit({ type: "turn-started", turnId, at: Date.now() });
  }

  private endTurn(threadId: string, turnId: string, status: "done" | "error" | "stopped", error: TurnError | null): void {
    if (this.endedTurns.has(turnId)) return;
    this.beginTurn(threadId, turnId);
    this.endedTurns.add(turnId);
    this.turns.delete(turnId);
    if (status !== "stopped") this.interrupted.delete(turnId);
    else if (!this.interrupted.has(turnId)) this.interrupted.set(turnId, 0);
    this.recovered(turnId);
    this.closeRequests(entry => entry.rpcId !== undefined && entry.request.turnId === turnId);
    this.settleTurn(threadId, turnId, status);
    const failure = error ?? this.failures.get(turnId) ?? null;
    this.failures.delete(turnId);
    if (threadId !== this.threadId) {
      const answer = this.order.map(id => this.items.get(id)).filter(item => item?.type === "assistant" && item.turnId === turnId).at(-1);
      this.agentStatus(threadId, status, status === "error" && failure ? errorText(failure) : answer?.type === "assistant" ? answer.text : undefined);
      return;
    }
    this.rootTurn = null;
    this.dropUnrecorded(turnId);
    if (status === "error") this.reportFailure(turnId, failure ?? { message: "Codex stopped with an error.", codexErrorInfo: null, additionalDetails: null });
    this.context.emit({ type: "turn-ended", turnId, status });
    this.turnWaiters.get(turnId)?.();
    this.turnWaiters.delete(turnId);
    if (status === "done") this.proposePlan(turnId);
    const next = this.followUp;
    this.followUp = null;
    if (next && !this.closing) void this.send({ text: next }, randomUUID()).catch(() => this.notice(`follow-up:${turnId}`, "warning", `Codex did not get your note: ${next}`));
  }

  private settleTurn(threadId: string, turnId: string, status: "done" | "error" | "stopped"): void {
    const commands: string[] = [];
    for (const id of this.order) {
      const item = this.items.get(id);
      if (item?.turnId !== turnId) continue;
      if (item.id.startsWith("agent:")) {
        // It has turns of its own, and goes on when this one is over.
        if (item.type === "tool" && item.status === "running" && status !== "stopped") this.put({ ...item, background: true });
        continue;
      }
      if (item.type === "tool" && item.status === "running" && this.processIds.has(id)) {
        commands.push(id);
        this.put(status === "stopped" ? settled(item, "stopped") : { ...item, background: true });
        continue;
      }
      const next = settled(item, status === "done" ? "done" : "stopped");
      if (next !== item) this.put(next);
    }
    if (commands.length === 0 || this.closing) return;
    // Codex leaves a stopped turn's commands running; Stop means those too.
    if (status === "stopped") {
      for (const id of commands) {
        const terminal = this.processIds.get(id);
        this.processIds.delete(id);
        this.ended.add(id);
        void this.rpc.request("thread/backgroundTerminals/terminate", terminal).catch(() => this.context.log("codex could not end a stopped command"));
      }
    } else void this.settleExited(threadId, commands);
  }

  /** Codex can end a turn without a word about a command that has already exited. */
  private async settleExited(threadId: string, commands: string[]): Promise<void> {
    const live = new Set<string>();
    let cursor: string | null = null;
    try {
      do {
        const page: { data: { processId: string }[]; nextCursor: string | null } = await this.rpc.request("thread/backgroundTerminals/list", { threadId, cursor });
        for (const terminal of page.data) live.add(terminal.processId);
        cursor = page.nextCursor;
      } while (cursor);
    } catch {
      return;
    }
    for (const id of commands) {
      const item = this.items.get(id);
      const terminal = this.processIds.get(id);
      if (item?.type !== "tool" || item.status !== "running" || !terminal || live.has(terminal.processId)) continue;
      this.processIds.delete(id);
      const { background: _background, ...rest } = item;
      this.put(settled(rest, "stopped"));
    }
  }

  /** Ending a subagent's turn, or its process for a command, is what Codex then reports itself. */
  background(): { id: string; title: string }[] {
    return this.order.flatMap(id => {
      const item = this.items.get(id);
      return item?.type === "tool" && item.background && item.status === "running" ? [{ id, title: item.title }] : [];
    });
  }

  async stopBackground(itemIds?: string[]): Promise<void> {
    const wanted = (id: string) => !itemIds || itemIds.includes(id);
    const commands = this.background().filter(({ id }) => wanted(id)).flatMap(({ id }) => {
      const terminal = this.processIds.get(id);
      return terminal ? [{ id, terminal }] : [];
    });
    const agents = [...this.turns].filter(([, threadId]) => threadId !== this.threadId && wanted(agentItemId(threadId)));
    // Between two turns there is nothing to interrupt, and nothing of it runs.
    const resting = this.background().flatMap(({ id }) => {
      const threadId = id.startsWith("agent:") && wanted(id) ? id.slice("agent:".length) : null;
      return threadId && ![...this.turns.values()].includes(threadId) ? [threadId] : [];
    });
    for (const threadId of resting) this.agentStatus(threadId, "stopped");
    if (!commands.length && !agents.length && !resting.length && itemIds?.length) throw new Error("That is no longer running.");
    await Promise.all([
      ...commands.map(async ({ id, terminal }) => {
        this.ended.add(id);
        await this.call("thread/backgroundTerminals/terminate", terminal).catch((error: unknown) => {
          this.ended.delete(id);
          throw error;
        });
        this.processIds.delete(id);
        const item = this.items.get(id);
        if (item?.type !== "tool" || item.status !== "running") return;
        const { background: _background, ...rest } = item;
        this.put(settled(rest, "stopped"));
      }),
      ...agents.map(([turnId, threadId]) => {
        this.interrupted.set(turnId, Date.now());
        return this.call("turn/interrupt", { threadId, turnId });
      }),
    ]);
  }

  private retried(turnId: string, error: TurnError): void {
    this.put({ id: `retry:${turnId}`, turnId, at: Date.now(), type: "notice", level: "warning", text: errorText(error) });
  }

  private recovered(turnId: string): void {
    if (this.items.has(`retry:${turnId}`)) this.remove(`retry:${turnId}`);
  }

  private reportFailure(turnId: string, error: TurnError): void {
    const limited = isUsageLimit(error.codexErrorInfo);
    const report = () => {
      const limit = limited ? reachedLimit(this.limits, Date.now()) : undefined;
      this.put({
        id: errorItemId(turnId), turnId, at: Date.now(), type: "notice", level: "error", text: errorText(error),
        ...(limit ? { limit } : {}), ...(canRetry(error.codexErrorInfo) ? { canRetry: true } : {}),
      });
      return limit;
    };
    // A first request can hit the limit before Codex has reported any.
    if (report() || !limited) return;
    void this.readLimits().then(() => { if (this.rows.has(errorItemId(turnId)) && reachedLimit(this.limits, Date.now())) report(); });
  }

  // ---------------------------------------------------------------- plans

  private proposePlan(turnId: string): void {
    const plan = this.order.map(id => this.items.get(id)).filter(item => item?.type === "plan" && item.turnId === turnId && !item.parentId).at(-1);
    if (plan?.type !== "plan" || this.settings.collaborationMode?.mode !== "plan") return;
    const id = `plan:${plan.id}`;
    const decide = (state: "accepted" | "rejected") => {
      if (this.rows.has(plan.id)) this.put({ ...plan, state });
    };
    this.ask({
      request: {
        id, turnId: null, itemId: plan.id, at: Date.now(), type: "plan", text: plan.text,
        options: [{ id: "implement", label: "Implement the plan", role: "allow" }, { id: "revise", label: "Keep planning", role: "deny" }],
      },
      answer: () => undefined,
      handle: async response => {
        if (response.type !== "plan" || !["implement", "revise"].includes(response.optionId)) throw new Error("Codex did not offer this choice.");
        const { optionId, message } = response;
        if (optionId === "revise") {
          decide("rejected");
          if (message?.trim()) await this.send({ text: message }, randomUUID());
          return;
        }
        await this.configure({ permissionMode: this.modeBeforePlan });
        await this.send({ text: message?.trim() ? `${IMPLEMENT_PLAN}\n\n${message}` : IMPLEMENT_PLAN }, randomUUID());
        decide("accepted");
      },
    });
  }

  private reopenPlan(last: CodexTurn | undefined): void {
    if (last?.status === "completed") this.proposePlan(last.id);
  }

  /** A message of the user's own answers an open plan with "not like this". */
  private rejectPlan(): void {
    this.closeRequests(entry => {
      if (entry.request.type !== "plan") return false;
      const plan = this.items.get(entry.request.itemId ?? "");
      if (plan?.type === "plan") this.put({ ...plan, state: "rejected" });
      return true;
    });
  }

  /** Questions Codex asks without waiting; the answer goes back as a message. */
  private askLater(itemId: string, turnId: string, questions: { title: string; options: string[] | null }[]): void {
    this.ask({
      request: {
        id: `async:${itemId}`, turnId, itemId, at: Date.now(), type: "question", fromAgent: true,
        questions: questions.map((question, index) => ({
          id: String(index), text: question.title, multiple: false, allowOther: true,
          options: (question.options ?? []).map(label => ({ id: label, label })),
        })),
      },
      answer: () => undefined,
      handle: async response => {
        if (response.type !== "question") throw new Error("Codex asked a question.");
        const lines = questions.flatMap(({ title }, index) => {
          const answers = response.answers[String(index)];
          return answers?.length ? [`${title}\n${answers.join(", ")}`] : [];
        });
        if (response.declined || lines.length === 0) return;
        const input = { text: lines.join("\n\n") };
        await (this.rootTurn ? this.steer(input, randomUUID()) : this.send(input, randomUUID()));
      },
    });
  }

  // -------------------------------------------------------------- requests

  private ask(entry: Outstanding): void {
    this.requests.set(entry.request.id, entry);
    this.context.emit({ type: "request", request: entry.request });
  }

  private closeRequests(matches: (entry: Outstanding) => boolean): void {
    for (const [id, entry] of this.requests) {
      if (!matches(entry)) continue;
      this.requests.delete(id);
      this.context.emit({ type: "request-closed", id });
    }
  }

  async respond(requestId: string, response: ChatResponse): Promise<void> {
    const entry = this.requests.get(requestId);
    if (!entry) throw new Error("Codex is no longer waiting for this answer.");
    const { request, rpcId } = entry;
    if (entry.handle) {
      this.requests.delete(requestId);
      try {
        await entry.handle(response);
      } catch (error) {
        this.requests.set(requestId, entry);
        throw error;
      }
      this.context.emit({ type: "request-closed", id: requestId });
      return;
    }
    const result = entry.answer(response);
    if (rpcId !== undefined) this.rpc.respond(rpcId, result);
    this.closeRequests(other => other === entry);
    if (request.type !== "approval" || response.type !== "approval" || !response.message?.trim()) return;
    // Codex takes no words with a decision, so they follow as a message.
    const role = request.options.find(option => option.id === response.optionId)?.role;
    if (role === "stop") this.followUp = response.message;
    else await this.steer({ text: response.message }, randomUUID());
  }

  private requested(rpcId: RequestId, method: string, raw: unknown): void {
    const params = raw as { threadId: string; turnId: string | null; itemId?: string };
    const header = () => ({ id: `request:${rpcId}`, turnId: params.turnId ?? this.rootTurn, at: Date.now(), ...(params.itemId ? { itemId: params.itemId } : {}) });
    const full = this.current().permissionMode === "full-access";
    let pending: PendingRequest | null = null;
    switch (method) {
      case "item/commandExecution/requestApproval": {
        const approval = raw as CommandApproval;
        // Full access still asks about commands Codex finds risky. A network
        // request there enforces the user's own allowlist, so that one is shown.
        if (full && !approval.networkApprovalContext && approval.kind !== "humanCommand") return this.rpc.respond(rpcId, { decision: "accept" });
        pending = commandApproval(approval, header());
        break;
      }
      case "item/fileChange/requestApproval": {
        const item = this.toolsOf(params.threadId).find(({ id }) => id === params.itemId);
        pending = fileChangeApproval(raw as FileChangeApproval, header(), item?.changes ?? []);
        break;
      }
      case "item/permissions/requestApproval":
        pending = permissionsApproval(raw as PermissionsApproval, header());
        break;
      case "item/tool/requestUserInput":
        pending = userQuestions(raw as UserInputRequest, header());
        break;
      case "mcpServer/elicitation/request": {
        const asked = raw as ElicitationRequest;
        const parentId = params.threadId === this.threadId ? undefined : agentItemId(params.threadId);
        // Two calls of one tool can wait at once, so the arguments must be the same too.
        const calls = isMcpToolApproval(asked) ? this.toolsOf(params.threadId).filter((item) =>
          item.status === "running" && item.parentId === parentId && isAskedMcpCall(asked, item.mcp)) : [];
        const call = calls.find(({ id }) => !this.vouched.has(id)) ?? calls[0];
        // Codex asks once, before the call. Later ones are the server's own.
        if (full && call && !this.vouched.has(call.id)) {
          this.vouched.add(call.id);
          return this.rpc.respond(rpcId, ACCEPT_MCP_TOOL);
        }
        pending = elicitation(asked, header(), call?.mcp);
        if (!pending) return this.rpc.respond(rpcId, { action: "cancel", content: null, _meta: null });
        break;
      }
      case "item/tool/call":
        return this.rpc.respond(rpcId, { contentItems: [{ type: "inputText", text: "Codara Studio does not provide this tool." }], success: false });
      default:
        this.context.log(`codex asked for ${method}, which Studio does not support`);
        return this.rpc.refuse(rpcId, "Codara Studio does not support this request.");
    }
    this.ask({ ...pending, rpcId });
  }

  /** The tools of a thread as Codex told of them, also while its events wait for a row (see `notified`). */
  private toolsOf(threadId: string): ToolItem[] {
    const tools = new Map<string, ToolItem>();
    const add = (item: ChatItem | null | undefined) => { if (item?.type === "tool") tools.set(item.id, item); };
    this.items.forEach(add);
    for (const { method, params } of this.strays.get(threadId) ?? []) {
      if (method === "item/started" || method === "item/completed") {
        const { item, turnId } = params as { item: CodexItem; turnId: string };
        add(toChatItem(item, this.itemContext(threadId, turnId), method === "item/started"));
      } else if (method === "item/fileChange/patchUpdated") {
        const item = tools.get(params.itemId as string);
        if (item) add({ ...item, changes: fileChanges(params.changes as Parameters<typeof fileChanges>[0], this.context.request.cwd) });
      }
    }
    return [...tools.values()];
  }

  // --------------------------------------------------------- notifications

  private whenReady(event: () => void): void {
    if (this.backlog) this.backlog.push(event);
    else event();
  }

  private notified(event: Notification): void {
    const { method, params } = event;
    const threadId = typeof params.threadId === "string" ? params.threadId : null;
    if (method === "thread/closed" && threadId) return this.closedThreads.get(threadId)?.();
    // Work in a thread nobody announced yet waits until its subagent has a row.
    if (threadId && threadId !== this.threadId && !this.items.has(agentItemId(threadId))) {
      if (!/^(item|turn)\/|^error$/.test(method)) return;
      const waiting = this.strays.get(threadId) ?? [];
      if (waiting.length < MAX_STRAY_EVENTS) waiting.push(event);
      this.strays.set(threadId, waiting);
      return;
    }
    const own = threadId === this.threadId;
    const turnId = params.turnId as string;
    switch (method) {
      case "turn/started":
        return this.beginTurn(threadId!, (params.turn as CodexTurn).id);
      case "turn/completed": {
        const turn = params.turn as CodexTurn;
        const status = turn.status === "failed" ? "error" : turn.status === "interrupted" || this.interrupted.has(turn.id) ? "stopped" : "done";
        return this.endTurn(threadId!, turn.id, status, turn.error);
      }
      case "item/started":
        return this.itemChanged(params as Parameters<CodexSession["itemChanged"]>[0], true);
      case "item/completed":
        return this.itemChanged(params as Parameters<CodexSession["itemChanged"]>[0], false);
      case "item/agentMessage/delta":
        return this.streamed(params, "assistant", String(params.delta ?? ""));
      case "item/plan/delta":
        return this.streamed(params, "plan", String(params.delta ?? ""));
      case "item/reasoning/summaryTextDelta":
        return this.reasoned(params, "summary", params.summaryIndex);
      case "item/reasoning/textDelta":
        return this.reasoned(params, "content", params.contentIndex);
      case "item/commandExecution/outputDelta":
        return this.append(params.itemId as string, String(params.delta ?? ""));
      case "item/fileChange/patchUpdated": {
        const item = this.items.get(params.itemId as string);
        if (item?.type === "tool") this.put({ ...item, changes: fileChanges(params.changes as Parameters<typeof fileChanges>[0], this.context.request.cwd) });
        return;
      }
      case "turn/plan/updated": {
        const plan = params.plan as { step: string; status: string }[];
        const { cwd: _cwd, ...shared } = this.itemContext(threadId!, turnId);
        if (plan.length) this.put({
          ...shared, id: `todo:${turnId}`, type: "todo",
          steps: plan.map(({ step, status }) => ({ text: step, status: status === "completed" ? "done" : status === "inProgress" ? "running" : "pending" })),
        });
        return;
      }
      case "error": {
        const error = params.error as TurnError;
        if (params.willRetry && own) this.retried(turnId, error);
        else if (!params.willRetry) this.failures.set(turnId, error);
        return;
      }
      case "item/autoApprovalReview/completed": {
        const { status, rationale } = params.review as { status: string; rationale: string | null };
        if (status === "denied" && rationale && typeof params.targetItemId === "string") this.denials.set(params.targetItemId, `Codex declined this itself: ${rationale}`);
        return;
      }
      case "serverRequest/resolved":
        return this.closeRequests(entry => entry.rpcId === params.requestId);
      case "thread/tokenUsage/updated":
        if (!own) return;
        this.tokens = params.tokenUsage as TokenUsage;
        this.context.emit({ type: "patch", patch: { usage: this.usage() } });
        return;
      case "account/rateLimits/updated":
        this.limits = mergeLimits(this.limits, params.rateLimits as RateLimitSnapshot);
        if (usageLimits(this.limits).length) this.context.emit({ type: "patch", patch: { usage: this.usage() } });
        return;
      case "thread/settings/updated":
        if (!own) return;
        this.settings = params.threadSettings as ThreadSettings;
        return this.publishSettings();
      case "thread/name/updated":
        if (own) this.context.emit({ type: "patch", patch: { title: (params.threadName as string | null | undefined) ?? null } });
        return;
      case "model/rerouted": {
        if (!own) return;
        const label = (id: unknown) => this.models.find(model => model.model === id)?.displayName ?? String(id);
        return this.notice(`reroute:${turnId}`, "warning", `Codex answered with ${label(params.toModel)} instead of ${label(params.fromModel)}.`);
      }
      case "skills/changed":
        void this.listSkills();
        return;
      case "mcpServer/startupStatus/updated": {
        const name = String(params.name);
        if (params.status !== "failed" || this.failedServers.has(name)) return;
        this.failedServers.add(name);
        return this.notice(`mcp:${name}`, "warning", `The MCP server ${name} did not start.${params.error ? ` ${String(params.error)}` : ""}`);
      }
      case "hook/completed": {
        const run = params.run as { id: string; eventName: string; status: string; entries: { kind: string; text: string }[] };
        const text = run.entries.filter(entry => entry.kind === "warning" || (entry.kind === "stop" && run.status === "stopped")).map(entry => entry.text.trim()).filter(Boolean).join("\n");
        if (text) this.notice(`hook:${turnId}:${run.id}:${this.order.length}`, "warning", `${run.eventName} hook: ${text}`);
        return;
      }
      case "warning":
      case "guardianWarning":
        // Codex warns about its own unfinished features on every thread.
        if (typeof params.message === "string" && !params.message.startsWith("Under-development features")) this.notice(`warning:${params.message}`, "warning", params.message);
        return;
      case "configWarning":
        return this.notice(`config:${String(params.summary)}`, "warning", [params.summary, params.details].filter(Boolean).join("\n"));
    }
  }

  // ------------------------------------------------------------- lifecycle

  private call<T>(method: string, params: unknown): Promise<T> {
    return this.rpc.request<T>(method, params).catch(error => { throw friendly(error); });
  }

  close(): Promise<{ nativeSessionId: string | null; settings: ChatSettings }> {
    return this.closing ??= this.end();
  }

  private async end() {
    if (this.rootTurn || this.starting) {
      // An ended turn is saved as stopped; a cut one leaves its last step open.
      await Promise.race([this.stop().catch(() => undefined), new Promise(resolve => setTimeout(resolve, 3_000))]);
    }
    await this.rpc.close();
    return { nativeSessionId: this.saved ? this.threadId : null, settings: this.current() };
  }

  private exited({ code, signal }: { code: number | null; signal: NodeJS.Signals | null }): void {
    if (this.backlog) return;
    const expected = this.closing !== null;
    const { rootTurn } = this;
    for (const id of [...this.order]) {
      const item = this.items.get(id);
      const next = item && settled(item, "stopped");
      if (next && next !== item) this.put(next);
    }
    for (const [turnId, threadId] of [...this.turns]) if (turnId !== rootTurn) this.endTurn(threadId, turnId, "stopped", null);
    this.closeRequests(() => true);
    const message = `Codex stopped unexpectedly${signal ? ` (${signal})` : code ? ` (code ${code})` : ""}.`;
    if (rootTurn) this.endTurn(this.threadId, rootTurn, expected ? "stopped" : "error", expected ? null : { message, codexErrorInfo: null, additionalDetails: null });
    this.context.exited({ expected, ...(expected ? {} : { message }) });
  }
}

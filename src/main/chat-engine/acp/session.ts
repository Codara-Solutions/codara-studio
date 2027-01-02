// Turn ownership, tool merging and setup order follow T3 Code's provider-acp
// package (packages/provider-acp/src/server/AcpSessionRuntime.ts and
// runtimeModel.ts), MIT, (c) T3 Tools Inc.
import { randomUUID } from "node:crypto";
import { basename } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  NO_CHAT_CAPABILITIES, type ChatCapabilities, type ChatCommand, type ChatInput, type ChatItem, type ChatModel,
  type ChatPermissionMode, type ChatRequest, type ChatResponse, type ChatSettings, type ChatUsage,
} from "@shared/chat-engine";
import { DeliveryUncertainError, type ChatDriverContext, type ChatDriverSession } from "../driver";
import type { AgentCommand } from "./agent-process";
import { argumentText, completeApproval, lines, mcpCallText, otherArguments, REPLACES_FILE } from "../approval";
import { limitFromText } from "../limit-text";
import { AcpClient, AcpRequestError, AcpUnansweredError, type AcpRequestId } from "./client";
import { answered, questionForm } from "./forms";
import { contentText, EDIT_ARGUMENTS, editFromInput, toolView, type AcpTool, type ToolView } from "./tools";
import { filled, number, record, records, text, type Json } from "./values";

type ToolItem = Extract<ChatItem, { type: "tool" }>;
/** The input of a call whose arguments the agent never sent, which is not the same as none. */
const NOT_TOLD: Json = {};

type NewRequest = ChatRequest extends infer R ? R extends ChatRequest ? Omit<R, "id" | "turnId" | "at"> : never : never;

export interface UserEntry {
  itemId: string;
  clientId?: string;
  text: string;
  files?: string[];
  images?: ChatInput["images"];
  /** Added to a running turn, so it does not begin one of its own. */
  steered: boolean;
  /** The agent's name for the last reply below this message. */
  replyId?: string;
}

interface Turn {
  id: string;
  /** Prompts the agent has not answered yet. Zero: the agent woke by itself. */
  prompts: number;
  stopping: boolean;
  compacting?: string;
  error?: string;
  quiet?: NodeJS.Timeout;
}

/** What a stopped turn may still say: its reply, and until when unnamed text counts as part of it. */
interface Stopped { turnId: string; reply?: string; block: Block | null; until: number }
export interface ToolState { scope: Scope; itemId: string; tool: AcpTool; item: ToolItem | null; status: ToolItem["status"]; declined: boolean }
/** What is told about work when it ends after its call. */
interface LeftResult { exitCode?: number; output?: string }
interface Ask { scope: Scope; respond(response: ChatResponse): void; cancel(): void }

/** Where updates land: the chat itself, or below the row of one subagent. */
export interface Scope {
  /** The agent's name for the subagent; empty for the chat. */
  key: string;
  /** The row of the call that started it. */
  parentId?: string;
  turnId?: string | null;
  block: Block | null;
  blocks: number;
  tools: Map<string, ToolState>;
}
interface Block { id: string; type: "assistant" | "reasoning"; messageId?: string; text: string; at: number }
interface Option { id: string; category: string; current: string; values: { id: string; label: string; description?: string }[] }

// ACP does not acknowledge a prompt. The agent's first word about it counts,
// or this much silence from a live agent that would refuse at once.
const ACCEPT_MS = 3_000;
const START_TIMEOUT_MS = 30_000;
const STOP_TIMEOUT_MS = 20_000;
const CLOSE_STOP_MS = 2_000;
// An agent that woke by itself ends no prompt, so quiet ends its turn.
const WAKE_QUIET_MS = 4_000;
const MAX_PROMPT_BYTES = 30 * 1024 * 1024;
const KEPT_IMAGE_MESSAGES = 5;
const AUTH_REQUIRED = -32000;
const NOT_FOUND = -32002;
// Refused before the agent looked at the message.
const REFUSED = new Set([AUTH_REQUIRED, NOT_FOUND, -32600, -32601, -32602, -32700]);
const CONTEXT_NOTE = /\n*<app-context key="[^"]*">\n[\s\S]*?\n<\/app-context>/g;

function sameJson(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

function localPath(uri: string): string | null {
  if (!uri.startsWith("file:")) return null;
  try { return fileURLToPath(uri); } catch { return null; }
}

/** One ACP agent process bound to one session. Each agent adds what is its own. */
export abstract class AcpSession implements ChatDriverSession {
  capabilities: ChatCapabilities = NO_CHAT_CAPABILITIES;
  protected client!: AcpClient;
  protected sessionId = "";
  protected initialized: Json = {};
  protected settings: ChatSettings = {};
  protected users: UserEntry[] = [];
  protected options: Option[] = [];
  protected modes: { current: string; available: ChatPermissionMode[] } = { current: "", available: [] };
  private models: ChatModel[] = [];
  private usage: ChatUsage = {};
  private turn: Turn | null = null;
  private stopped: Stopped | null = null;
  /** The agent's name for the reply it writes, when it has one. */
  private reply: string | undefined;
  /** What the user wrote with a decision, for when the turn could not take it. */
  private followUp: string | null = null;
  private handover: { accept(): void } | null = null;
  protected readonly main: Scope = { key: "", block: null, blocks: 0, tools: new Map() };
  private readonly children = new Map<string, Scope>();
  private userSerial = 0;
  protected replaying = false;
  private historyTurn: string | null = null;
  private replayedUser: { entry: UserEntry; key: string } | null = null;
  private readonly asks = new Map<string, Ask>();
  private turnWaiters: (() => void)[] = [];
  private todoTurn: string | null = null;
  private saved = false;
  private ending = false;

  constructor(protected readonly context: ChatDriverContext) {}

  get pid(): number | undefined { return this.client?.process.pid; }

  /** The agent's name as its users know it. */
  protected abstract readonly name: string;
  /** What to do when the agent has no usable sign-in. */
  protected abstract readonly signIn: string;
  protected get refusal(): string { return `${this.name} declined to answer this message.`; }
  protected abstract command(): Promise<AgentCommand>;
  abstract steer(input: ChatInput, clientId: string): Promise<void>;
  /** The turn goes on after a refusal, so what the user wrote with it can join. */
  protected readonly goesOnWhenRefused: boolean = true;
  /** Read after setup, and again when the session's options change. */
  protected abstract features(): ChatCapabilities;

  protected clientCapabilities(): Json {
    return { fs: { readTextFile: false, writeTextFile: false }, terminal: false, elicitation: { form: {} } };
  }
  protected sessionMeta(): Json | undefined { return undefined; }
  protected mcpServers(): Json[] { return []; }
  protected describe(tool: AcpTool): ToolView | null { return toolView(tool); }
  /** The message as the user wrote it. The agent stores it with notes of its own. */
  protected userText(value: string): { text: string; steered: boolean } { return { text: value, steered: false }; }
  /** Whether a stored message is one the agent wrote to itself, such as the end of background work. */
  protected agentNote(_value: string): boolean { return false; }
  protected setupAnswered(_result: Json): void { /* nothing more to read */ }
  protected agentNotification(_method: string, _params: Json, _scope: Scope): void { /* not known here, and safe to skip */ }
  protected agentRequest(_id: AcpRequestId, _method: string, _params: Json): boolean { return false; }
  /** An error the agent reports as if the model had said it. */
  protected saidError(_said: string): string | null { return null; }
  protected isSkill(_command: Json): boolean { return false; }
  protected promptAnswered(_result: Json): void { /* nothing more to read */ }

  // ---- Opening -----------------------------------------------------------

  async start(): Promise<this> {
    const { signal, request } = this.context;
    const abort = () => { void this.end(); };
    try {
      signal?.throwIfAborted();
      const command = await this.command();
      signal?.throwIfAborted();
      this.client = new AcpClient(command, { cwd: request.cwd, env: this.context.env, machine: this.context.machine }, {
        notification: (method, params) => this.notification(method, params),
        request: (id, method, params) => this.agentAsks(id, method, params),
        exit: (info) => this.processExited(info.code),
        log: (message) => this.context.log(message),
      });
      signal?.addEventListener("abort", abort, { once: true });
      this.initialized = await this.client.request("initialize", {
        protocolVersion: 1, clientCapabilities: this.clientCapabilities(), clientInfo: { name: "codara-studio", title: "Codara Studio", version: "1" },
      }, START_TIMEOUT_MS);
      if (this.initialized.protocolVersion !== 1) throw new Error(`This version of ${this.name} speaks a protocol Studio does not know.`);
      this.settings = { ...(request.settings?.permissionMode ? { permissionMode: request.settings.permissionMode } : {}) };
      const setup = request.nativeSessionId ? await this.load(request.nativeSessionId) : await this.create();
      this.readSetup(setup);
      if (request.settings) await this.applyStored(request.settings);
      signal?.throwIfAborted();
      this.context.emit({ type: "patch", patch: {
        nativeSessionId: this.sessionId, capabilities: this.capabilities, models: this.models, settings: this.settings,
      } });
      return this;
    } catch (error) {
      // Read before the process goes: its last words explain a failed start.
      const reason = signal?.aborted ? new Error("The chat was closed before it had started.") : this.explain(error, true);
      await this.end();
      throw reason;
    } finally {
      signal?.removeEventListener("abort", abort);
    }
  }

  private async create(): Promise<Json> {
    const result = await this.client.request("session/new", this.sessionParams());
    const id = filled(result.sessionId);
    if (!id) throw new Error(`${this.name} did not start a session.`);
    this.sessionId = id;
    return result;
  }

  private load(id: string): Promise<Json> {
    this.sessionId = id;
    this.replaying = true;
    this.saved = true;
    return new Promise((resolve, reject) => {
      this.client.call("session/load", { ...this.sessionParams(), sessionId: id }, (error, result) => {
        this.endReplay();
        if (error) reject(error);
        else resolve(record(result));
      }, 120_000);
    });
  }

  protected sessionParams(): Json {
    const meta = this.sessionMeta();
    return { cwd: this.context.request.cwd, mcpServers: this.mcpServers(), ...(meta ? { _meta: meta } : {}) };
  }

  private endReplay(): void {
    this.closeBlock();
    this.replaying = false;
    this.replayedUser = null;
    // Whatever ran when the last process ended is not running now.
    for (const state of this.main.tools.values()) if (state.status === "running") this.finishTool(state, "stopped");
    for (const key of [...this.leftRunning.keys()]) this.leftRunningEnded(key, "stopped");
    this.main.tools.clear();
    this.historyTurn = null;
  }

  protected readSetup(setup: Json): void {
    this.readModes(setup.modes);
    this.readOptions(setup.configOptions);
    // A saved session may come back in the mode it was left in, which need not be the default.
    if (!this.context.request.nativeSessionId) {
      const { current, available } = this.modes;
      this.modes = { current, available: available.map((mode) => (mode.id === current ? { ...mode, isDefault: true } : mode)) };
    }
    this.setupAnswered(setup);
    this.refresh(false);
  }

  private async applyStored(settings: ChatSettings): Promise<void> {
    const wanted: ChatSettings = {};
    if (settings.model && this.capabilities.modelChange) wanted.model = settings.model;
    if (settings.effort && this.capabilities.effortChange) wanted.effort = settings.effort;
    if (settings.permissionMode && this.capabilities.permissionModes.some((mode) => mode.id === settings.permissionMode)) wanted.permissionMode = settings.permissionMode;
    for (const [key, value] of Object.entries(wanted) as [keyof ChatSettings, string][]) {
      try {
        await this.configure({ [key]: value });
      } catch (error) {
        if (error instanceof AcpUnansweredError) throw error;
        // A model can be retired between two sessions; the chat still opens.
        const what = key === "permissionMode" ? "permission mode" : key;
        this.notice("warning", `${this.name} did not accept the saved ${what}, so it uses its own.`);
      }
    }
  }

  // ---- Models, modes and settings ----------------------------------------

  private readModes(value: unknown): void {
    const modes = record(value);
    if (!Array.isArray(modes.availableModes)) return;
    this.modes = {
      current: text(modes.currentModeId) ?? "",
      available: records(modes.availableModes).flatMap((mode) => {
        const id = filled(mode.id);
        return id ? [{ id, label: filled(mode.name) ?? id, ...(filled(mode.description) ? { description: mode.description as string } : {}) }] : [];
      }),
    };
  }

  protected readOptions(value: unknown): void {
    if (!Array.isArray(value)) return;
    this.options = records(value).flatMap((option) => {
      const id = filled(option.id);
      if (!id || !Array.isArray(option.options)) return [];
      // Choices may come in named groups.
      const values = records(option.options).flatMap((entry) => Array.isArray(entry.options) ? records(entry.options) : [entry]);
      return [{
        id, category: text(option.category) ?? id, current: text(option.currentValue) ?? "",
        values: values.flatMap((entry) => {
          const value = text(entry.value);
          return value === undefined ? [] : [{ id: value, label: filled(entry.name) ?? value, ...(filled(entry.description) ? { description: entry.description as string } : {}) }];
        }),
      }];
    });
    const mode = this.option("mode");
    if (mode) this.modes = { ...this.modes, current: mode.current };
  }

  protected option(category: string): Option | undefined {
    return this.options.find((option) => option.category === category);
  }

  protected listModels(): ChatModel[] {
    const model = this.option("model");
    // An agent lists thinking levels for the model in use only.
    const efforts = this.option("thought_level")?.values.map(({ id, label }) => ({ id, label })) ?? [];
    return (model?.values ?? []).map((entry) => ({
      id: entry.id, label: entry.label, ...(entry.description && entry.description !== entry.id ? { description: entry.description } : {}),
      efforts: entry.id === model!.current ? efforts : [], images: this.capabilities.images,
    }));
  }

  protected currentSettings(): ChatSettings {
    const model = this.option("model")?.current;
    const effort = this.option("thought_level")?.current;
    return { ...(model ? { model } : {}), ...(effort ? { effort } : {}), ...(this.modes.current ? { permissionMode: this.modes.current } : {}) };
  }

  protected refresh(announce = true): void {
    const capabilities = this.features();
    const changed = !sameJson(capabilities, this.capabilities);
    this.capabilities = capabilities;
    const models = this.listModels();
    const settings = this.currentSettings();
    const patch = {
      ...(changed ? { capabilities } : {}),
      ...(sameJson(models, this.models) ? {} : { models }),
      ...(sameJson(settings, this.settings) ? {} : { settings }),
    };
    this.models = models;
    this.settings = settings;
    if (announce && Object.keys(patch).length) this.context.emit({ type: "patch", patch });
  }

  async configure(settings: ChatSettings): Promise<void> {
    // The levels on offer belong to the model, so the model goes first.
    if (settings.model !== undefined && settings.model !== this.settings.model) await this.setModel(settings.model);
    if (settings.effort !== undefined && settings.effort !== this.settings.effort) await this.setEffort(settings.effort);
    if (settings.permissionMode !== undefined && settings.permissionMode !== this.settings.permissionMode) await this.setPermissionMode(settings.permissionMode);
    this.refresh();
  }

  protected setModel(model: string): Promise<void> { return this.setOption("model", model); }
  protected setEffort(effort: string): Promise<void> { return this.setOption("thought_level", effort); }

  protected async setPermissionMode(mode: string): Promise<void> {
    await this.client.request("session/set_mode", { sessionId: this.sessionId, modeId: mode });
    this.modes = { ...this.modes, current: mode };
  }

  protected async setOption(category: string, value: string): Promise<void> {
    const option = this.option(category);
    if (!option?.values.some((entry) => entry.id === value)) throw new Error(`${this.name} does not offer "${value}" now.`);
    const result = await this.client.request("session/set_config_option", { sessionId: this.sessionId, configId: option.id, value });
    if (Array.isArray(result.configOptions)) this.readOptions(result.configOptions);
    else this.options = this.options.map((entry) => entry === option ? { ...entry, current: value } : entry);
  }

  // ---- Sending -----------------------------------------------------------

  async send(input: ChatInput, clientId: string): Promise<void> {
    if (this.turn || this.handover) throw new Error(`${this.name} is still working.`);
    await this.prompt(this.promptBlocks(input), { input, clientId });
  }

  protected promptBlocks(input: ChatInput): Json[] {
    const command = input.skill ? `/${input.skill.name}` : "";
    const written = command && !input.text.trimStart().startsWith(command) ? `${command} ${input.text}`.trim() : input.text;
    const notes = (input.appContext ?? []).map(({ key, text: note }) =>
      `\n\n<app-context key="${key.replace(/["<>\n]/g, " ")}">\n${note}\n</app-context>`).join("");
    const blocks: Json[] = written || notes ? [{ type: "text", text: written + notes }] : [];
    let bytes = 0;
    for (const image of input.images ?? []) {
      bytes += image.bytes.byteLength;
      blocks.push({
        type: "image", mimeType: image.mime,
        data: Buffer.from(image.bytes.buffer, image.bytes.byteOffset, image.bytes.byteLength).toString("base64"),
      });
    }
    if (bytes > MAX_PROMPT_BYTES) throw new Error("These pictures are too large to send together. Send fewer or smaller ones.");
    for (const file of input.files ?? []) blocks.push({ type: "resource_link", uri: this.context.machine ? `file://${encodeURI(file)}` : pathToFileURL(file).href, name: basename(file) });
    if (blocks.length === 0) throw new Error("There is nothing to send.");
    return blocks;
  }

  /** Resolves once the agent took the prompt; the turn it starts ends on its own. */
  protected prompt(blocks: Json[], user: { input: ChatInput; clientId: string } | null, compact = false): Promise<void> {
    const steering = this.turn;
    if (steering) steering.prompts++;
    return new Promise((resolve, reject) => {
      let accepted = false;
      const handover = {
        accept: () => {
          if (accepted) return;
          accepted = true;
          clearTimeout(timer);
          if (this.handover === handover) this.handover = null;
          this.saved = true;
          const turn = this.turn ?? { id: randomUUID(), prompts: 1, stopping: false };
          if (user) this.sentUser(user, turn.id, !!steering);
          if (!this.turn) this.beginTurn(turn);
          if (compact) this.compactItem("running");
          resolve();
        },
      };
      const timer = setTimeout(handover.accept, ACCEPT_MS);
      this.handover = handover;
      this.client.call("session/prompt", { sessionId: this.sessionId, prompt: blocks }, (error, result) => {
        const refused = error && (!(error instanceof AcpRequestError) || REFUSED.has(error.code));
        if (refused && !accepted) {
          clearTimeout(timer);
          if (this.handover === handover) this.handover = null;
          reject(error instanceof AcpUnansweredError ? new DeliveryUncertainError(error.message) : this.explain(error));
          if (steering && this.turn === steering) this.promptEnded(null, {});
          return;
        }
        handover.accept();
        this.promptEnded(error, record(result));
      });
    });
  }

  protected sentUser({ input, clientId }: { input: ChatInput; clientId: string }, turnId: string, steered: boolean): void {
    this.closeBlock();
    const entry: UserEntry = {
      itemId: this.nextUserId(), clientId, text: input.text, steered,
      ...(input.files?.length ? { files: input.files } : {}), ...(input.images?.length ? { images: input.images } : {}),
    };
    this.users.push(entry);
    this.main.blocks = 0;
    const withImages = this.users.filter((user) => user.images);
    for (const old of withImages.slice(0, -KEPT_IMAGE_MESSAGES)) delete old.images;
    this.emitItem({
      id: entry.itemId, type: "user", turnId, at: Date.now(), text: input.text, clientId, delivery: "accepted",
      ...(steered ? { steered } : {}), ...(input.files?.length ? { files: input.files } : {}),
    });
  }

  private beginTurn(turn: Turn): Turn {
    this.closeBlock();
    this.turn = turn;
    this.stopped = null;
    this.reply = undefined;
    this.main.tools.clear();
    this.earlyEnds.clear();
    this.context.emit({ type: "turn-started", turnId: turn.id, at: Date.now() });
    return turn;
  }

  private promptEnded(error: Error | null, result: Json): void {
    const turn = this.turn;
    if (!turn) return;
    turn.prompts--;
    this.readUsage(record(result.usage));
    this.promptAnswered(result);
    // The agent moved on to the message that was added, so it has that one.
    this.handover?.accept();
    if (turn.prompts > 0) return;
    if (error) {
      if (!turn.stopping && !(error instanceof AcpUnansweredError)) this.notice("error", this.explain(error).message, true);
      return this.endTurn("error");
    }
    const reason = text(result.stopReason);
    if (reason === "cancelled") return this.endTurn("stopped");
    if (turn.error) {
      if (!turn.stopping) this.notice("error", turn.error, true);
      return this.endTurn("error");
    }
    if (reason === "refusal") {
      this.notice("error", this.refusal);
      return this.endTurn("error");
    }
    if (reason === "max_tokens") this.notice("warning", "The answer was cut off at the model's length limit.");
    if (reason === "max_turn_requests") this.notice("warning", `${this.name} reached its limit of steps for one message.`, true);
    this.endTurn("done");
  }

  protected endTurn(outcome: "done" | "error" | "stopped"): void {
    const turn = this.turn;
    if (!turn) return;
    clearTimeout(turn.quiet);
    const status = turn.stopping ? "stopped" : outcome;
    if (status === "stopped") this.stopped = { turnId: turn.id, reply: this.reply, block: this.main.block, until: Date.now() + WAKE_QUIET_MS };
    this.closeBlock();
    this.cancelAsks((ask) => !this.outlivesTurn(ask.scope));
    for (const [id, state] of this.main.tools) {
      if (state.status !== "running") continue;
      if (state.item?.background && status === "done") this.leaveRunning(id, state.item);
      else this.finishTool(state, status === "done" ? "done" : "stopped");
    }
    for (const scope of [...this.children.values()]) if (!this.outlivesTurn(scope)) this.closeChild(scope.key, status === "done" ? "done" : "stopped");
    if (turn.compacting) this.compactItem(status === "done" ? "done" : "error");
    this.turn = null;
    this.context.emit({ type: "turn-ended", turnId: turn.id, status });
    for (const done of this.turnWaiters.splice(0)) done();
    const note = this.followUp;
    this.followUp = null;
    if (note) this.sendNote(note, turn.stopping);
  }

  /** For work the agent began by itself, such as after a background command ended. */
  protected wokenTurnEnded(): void {
    if (this.turn?.prompts === 0) this.endTurn("done");
  }

  private wake(): void {
    if (this.replaying || this.handover || (this.turn && this.turn.prompts > 0)) return;
    const turn = this.turn ?? this.beginTurn({ id: randomUUID(), prompts: 0, stopping: false });
    clearTimeout(turn.quiet);
    turn.quiet = setTimeout(() => {
      if (this.turn !== turn || turn.prompts > 0) return;
      if (this.asks.size || [...this.main.tools.values()].some((state) => state.status === "running" && !state.item?.background)) this.wake();
      else this.endTurn("done");
    }, WAKE_QUIET_MS);
  }

  async stop(): Promise<void> {
    if (!(await this.interrupt(STOP_TIMEOUT_MS))) throw new Error(`${this.name} did not stop. Close the chat to end it.`);
  }

  private async interrupt(timeoutMs: number): Promise<boolean> {
    this.handover?.accept();
    const turn = this.turn;
    if (!turn) return true;
    turn.stopping = true;
    this.client.notify("session/cancel", { sessionId: this.sessionId });
    this.cancelAsks((ask) => !this.outlivesTurn(ask.scope));
    if (turn.prompts === 0) {
      this.endTurn("stopped");
      return true;
    }
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      new Promise<void>((resolve) => this.turnWaiters.push(resolve)),
      new Promise<void>((resolve) => { timer = setTimeout(resolve, timeoutMs); }),
    ]);
    clearTimeout(timer);
    return this.turn !== turn;
  }

  protected compactItem(status: "running" | "done" | "error", tokensBefore?: number, tokensAfter?: number): void {
    if (status === "running" && this.turn?.compacting) return;
    const id = this.turn?.compacting ?? `compact:${randomUUID()}`;
    if (this.turn) this.turn.compacting = status === "running" ? id : undefined;
    this.closeBlock();
    this.emitItem({
      id, type: "compact", turnId: this.turnId, at: Date.now(), status,
      ...(tokensBefore === undefined ? {} : { tokensBefore }), ...(tokensAfter === undefined ? {} : { tokensAfter }),
    });
  }

  /** Runs work that has no prompt of its own as a turn, so the chat shows as busy. */
  protected async asTurn(work: () => Promise<void>): Promise<void> {
    const turn = this.beginTurn({ id: randomUUID(), prompts: 1, stopping: false });
    try {
      await work();
      if (this.turn === turn) this.endTurn("done");
    } catch (error) {
      if (this.turn === turn) this.endTurn("error");
      throw this.explain(error);
    }
  }

  // ---- What the agent says -----------------------------------------------

  protected get turnId(): string | null { return this.turn?.id ?? this.historyTurn; }
  protected get working(): boolean { return this.turn !== null; }
  /** The turn answers a prompt, so the agent will say when it ends. */
  protected get prompted(): boolean { return (this.turn?.prompts ?? 0) > 0; }
  protected emitItem(item: ChatItem): void { this.context.emit({ type: "item", item }); }

  protected notice(level: "info" | "warning" | "error", message: string, canRetry = false): void {
    const limit = level === "error" ? limitFromText(message) : null;
    const item: ChatItem = {
      id: `notice:${randomUUID()}`, type: "notice", turnId: this.turnId, at: Date.now(), level, text: message, ...(canRetry ? { canRetry } : {}), ...(limit ? { limit } : {}),
    };
    this.emitItem(item);
    if (limit && !limit.resetsAt) {
      void this.limitReset().then((resetsAt) => { if (resetsAt && !this.ending) this.emitItem({ ...item, limit: { ...limit, resetsAt } }); }, () => undefined);
    }
  }
  /** When the account's limit resets, for an agent whose error does not say. */
  protected async limitReset(): Promise<number | null> { return null; }

  private notification(method: string, params: Json): void {
    // A subagent may report under a session of its own. One nobody announced stays out.
    const own = !this.sessionId || params.sessionId === undefined || params.sessionId === this.sessionId;
    const scope = own ? this.main : this.children.get(text(params.sessionId) ?? "");
    if (!scope) return;
    if (method !== "session/update") this.agentNotification(method, params, scope);
    else if (scope === this.main) this.update(record(params.update), record(params._meta));
    else this.childUpdate(record(params.update), record(params._meta), scope);
  }

  /** Only what a subagent does: its plan, its usage and its prompt are not the chat's. */
  private childUpdate(update: Json, meta: Json, scope: Scope): void {
    const at = number(meta.agentTimestampMs) ?? Date.now();
    if (update.sessionUpdate === "agent_message_chunk") this.say("assistant", update, at, scope);
    else if (update.sessionUpdate === "agent_thought_chunk") this.say("reasoning", update, at, scope);
    else if (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") this.toolUpdate(update, at, scope);
  }

  private update(update: Json, meta: Json): void {
    const at = number(meta.agentTimestampMs) ?? Date.now();
    switch (update.sessionUpdate) {
      case "user_message_chunk":
        if (this.replaying) this.replayUser(update, at, number(meta.agentTimestampMs) === undefined);
        return;
      case "agent_message_chunk":
        return this.say("assistant", update, at, this.main, filled(meta.promptId));
      case "agent_thought_chunk":
        return this.say("reasoning", update, at, this.main, filled(meta.promptId));
      case "tool_call":
      case "tool_call_update":
        return this.toolUpdate(update, at);
      case "plan":
        this.handover?.accept();
        return this.todo(records(update.entries).flatMap((entry) => {
          const step = filled(entry.content);
          return step ? [{ text: step, status: entry.status === "completed" ? "done" as const : entry.status === "in_progress" ? "running" as const : "pending" as const }] : [];
        }), at);
      case "usage_update":
        return this.readUsage({ size: update.size, used: update.used });
      case "session_info_update": {
        const title = filled(update.title);
        if (title) this.context.emit({ type: "patch", patch: { title } });
        return;
      }
      case "available_commands_update":
        return this.readCommands(update.availableCommands);
      case "current_mode_update": {
        const mode = filled(update.currentModeId);
        if (!mode) return;
        this.modes = { ...this.modes, current: mode };
        return this.refresh(!!this.models.length);
      }
      case "config_option_update":
        this.readOptions(update.configOptions);
        return this.refresh(!!this.models.length);
      default:
        // A newer agent's update this build does not know.
        return;
    }
  }

  private readUsage(value: Json): void {
    const usage: ChatUsage = {
      ...this.usage,
      ...(number(value.used) === undefined ? {} : { contextTokens: number(value.used) }),
      ...(number(value.size) === undefined ? {} : { contextWindow: number(value.size) }),
      ...(number(value.inputTokens) === undefined ? {} : { inputTokens: number(value.inputTokens) }),
      ...(number(value.outputTokens) === undefined ? {} : { outputTokens: number(value.outputTokens) }),
    };
    if (sameJson(usage, this.usage)) return;
    this.usage = usage;
    this.context.emit({ type: "patch", patch: { usage } });
  }

  protected reportUsage(usage: { contextTokens?: number; contextWindow?: number; inputTokens?: number; outputTokens?: number }): void {
    this.readUsage({ used: usage.contextTokens, size: usage.contextWindow, inputTokens: usage.inputTokens, outputTokens: usage.outputTokens });
  }

  private readCommands(value: unknown): void {
    if (!Array.isArray(value)) return;
    const commands = records(value).flatMap((entry): ChatCommand[] => {
      const name = filled(entry.name)?.replace(/^\//, "");
      if (!name) return [];
      const hint = filled(record(entry.input).hint);
      return [{
        name, kind: this.isSkill(entry) ? "skill" : "command",
        ...(filled(entry.description) ? { description: entry.description as string } : {}), ...(hint ? { hint } : {}),
      }];
    });
    this.context.emit({ type: "patch", patch: { commands } });
  }

  private replayUser(update: Json, at: number, timeUnknown: boolean): void {
    const content = record(update.content);
    if (typeof content.text === "string" && content.text.trim() && this.agentNote(content.text)) {
      this.closeBlock();
      this.replayedUser = null;
      return;
    }
    const key = String(record(update._meta).promptIndex ?? update.messageId ?? "");
    let current = this.replayedUser;
    // Without ids, a second text is a second message: a prompt has one text and what is attached to it.
    if (!current || current.key !== key || (!key && content.type === "text" && current.entry.text)) {
      this.closeBlock();
      if (text(content.text)?.trim() === "/compact") {
        this.replayedUser = null;
        this.emitItem({ id: `compact:${this.nextBlockId()}`, type: "compact", turnId: this.historyTurn, at, status: "done" });
        return;
      }
      current = { entry: { itemId: this.nextUserId(), text: "", steered: false }, key };
      this.replayedUser = current;
      this.users.push(current.entry);
      this.main.blocks = 0;
      this.historyTurn = `history:${current.entry.itemId}`;
    }
    const { entry } = current;
    if (content.type === "text" && typeof content.text === "string") {
      const cleaned = this.userText(entry.text + content.text);
      entry.text = cleaned.text.replace(CONTEXT_NOTE, "");
      entry.steered ||= cleaned.steered;
      // A note from the agent to itself, such as the end of a background command.
      if (content.text.trim() && !entry.text.trim() && !entry.files) return;
    } else if (content.type === "resource_link") {
      const file = localPath(text(content.uri) ?? "");
      if (file) entry.files = [...(entry.files ?? []), file];
    } else return;
    this.emitItem({
      id: entry.itemId, type: "user", turnId: this.historyTurn, at, text: entry.text, delivery: "accepted",
      ...(entry.steered ? { steered: true } : {}), ...(entry.files ? { files: entry.files } : {}), ...(timeUnknown ? { timeUnknown } : {}),
    });
  }

  /** Counted, so a reopened session gives its items the same ids. Never reused after a rewind. */
  private nextUserId(): string { return `u${this.userSerial++}`; }
  private nextBlockId(): string { return `${this.users.at(-1)?.itemId ?? "u"}.${this.main.blocks++}`; }

  /** The message whose turn holds this item, as an index into `users`. */
  protected userOf(itemId: string): number {
    return this.users.findIndex((user) => user.itemId === itemId || itemId.startsWith(`${user.itemId}.`));
  }

  /** The message that begins the turn after this item's, or -1 when its turn is the last. */
  protected nextTurnUser(itemId: string): number {
    const own = this.userOf(itemId);
    if (own < 0) throw new Error("Studio cannot branch from this place in the conversation.");
    return this.users.findIndex((user, index) => index > own && !user.steered);
  }

  /** Agents name the prompt or the message a piece of text belongs to, or neither. */
  private isLate({ reply, until }: Stopped, named: string | undefined): boolean {
    return named && reply ? named === reply : !this.handover && Date.now() < until;
  }

  /** The rest of a stopped reply goes where the reply is, and begins nothing. */
  private sayLate(stopped: Stopped, type: Block["type"], said: string, at: number): void {
    if (stopped.block?.type !== type) stopped.block = { id: this.nextBlockId(), type, text: "", at };
    const { block } = stopped;
    block.text += said;
    this.emitItem({ id: block.id, type, turnId: stopped.turnId, at: block.at, text: block.text, streaming: false });
  }

  private say(type: Block["type"], update: Json, at: number, scope = this.main, promptId?: string): void {
    const content = record(update.content);
    const said = text(content.text) ?? (content.type === "resource_link" && filled(content.uri) ? `[${filled(content.name) ?? content.uri}](${content.uri})` : "");
    if (!said) return;
    if (scope !== this.main) return this.write(type, said, filled(update.messageId), at, scope);
    const messageId = filled(update.messageId);
    const problem = type === "assistant" ? this.saidError(said) : null;
    if (this.stopped && this.isLate(this.stopped, promptId ?? messageId)) return problem ? undefined : this.sayLate(this.stopped, type, said, at);
    this.handover?.accept();
    this.wake();
    this.reply = promptId ?? messageId;
    this.replayedUser = null;
    if (problem) {
      this.closeBlock();
      // Known to be the end only when the prompt is answered: the agent may retry.
      if (this.turn) this.turn.error = problem;
      else this.notice("error", problem);
      return;
    }
    if (this.turn) this.turn.error = undefined;
    if (messageId && this.users.length) this.users[this.users.length - 1].replyId = messageId;
    this.write(type, said, messageId, at, this.main);
  }

  private write(type: Block["type"], said: string, messageId: string | undefined, at: number, scope: Scope): void {
    const { block } = scope;
    if (block && (block.type !== type || (messageId && block.messageId && block.messageId !== messageId))) this.closeBlock(scope);
    if (scope.block) {
      scope.block.text += said;
      this.context.emit({ type: "delta", itemId: scope.block.id, text: said });
      return;
    }
    const id = scope === this.main ? this.nextBlockId() : `say:${scope.key}.${scope.blocks++}`;
    scope.block = { id, type, messageId, text: said, at };
    this.emitItem({ id, type, ...this.place(scope), at, text: said, streaming: true });
  }

  private place(scope: Scope): { turnId: string | null; parentId?: string } {
    return scope.parentId ? { turnId: scope.turnId ?? null, parentId: scope.parentId } : { turnId: this.turnId };
  }

  private closeBlock(scope = this.main): void {
    const { block } = scope;
    if (!block) return;
    scope.block = null;
    this.emitItem({ id: block.id, type: block.type, ...this.place(scope), at: block.at, text: block.text, streaming: false });
  }

  // ---- Subagents ---------------------------------------------------------

  /** From here on, what the agent reports under this name goes below that call's row. */
  protected openChild(key: string, call: ToolState): void {
    if (!this.children.has(key)) this.children.set(key, { key, parentId: call.itemId, turnId: call.item?.turnId ?? this.turnId, block: null, blocks: 0, tools: new Map() });
  }

  protected childScope(key: string | undefined): Scope | undefined { return key ? this.children.get(key) : undefined; }

  protected closeChild(key: string, status: "done" | "error" | "stopped"): void {
    const scope = this.children.get(key);
    if (!scope) return;
    this.closeBlock(scope);
    this.cancelAsks((ask) => ask.scope === scope);
    for (const state of scope.tools.values()) if (state.status === "running") this.finishTool(state, status === "done" ? "done" : "stopped");
    this.children.delete(key);
    for (const inner of [...this.children.values()]) if (this.ownerOf(inner) === scope) this.closeChild(inner.key, status);
  }

  private ownerOf(scope: Scope): Scope | undefined {
    return [this.main, ...this.children.values()].find((outer) => [...outer.tools.values()].some((state) => state.itemId === scope.parentId));
  }

  /** Whether this subagent goes on when the turn that started it is over. */
  private outlivesTurn(scope: Scope): boolean {
    return [...this.leftRunning.values()].some((item) => item.id === scope.parentId || item.id === this.rootOf(scope));
  }

  private rootOf(scope: Scope): string | undefined {
    let at: Scope | undefined = scope;
    for (let depth = 0; at?.parentId && depth < 16; depth++) {
      const outer = this.ownerOf(at);
      if (!outer || outer === this.main) break;
      at = outer;
    }
    return at?.parentId;
  }

  /** Whose call this is, for requests that only name the main session. */
  protected callScope(_call: Json): Scope { return this.main; }

  /** A subagent reported as part of its call instead of as a call of its own. */
  protected agentRow(id: string, status: ToolItem["status"], view: ToolView): void {
    const key = `agent:${id}`;
    const previous = this.rows.get(id);
    const item: ToolItem = {
      ...view, id: key, type: "tool", turnId: previous?.turnId ?? this.turnId, at: previous?.at ?? Date.now(), status,
      ...(status === "running" ? { background: true } : { background: undefined, endedAt: previous?.endedAt ?? Date.now() }),
    };
    if (previous && sameJson(item, previous)) return;
    if (!previous) this.closeBlock();
    this.rows.set(id, item);
    if (status === "running") this.leftRunning.set(key, item);
    else this.leftRunning.delete(key);
    this.emitItem(item);
  }
  private readonly rows = new Map<string, ToolItem>();

  protected agentRowStatus(id: string): ToolItem["status"] | undefined { return this.rows.get(id)?.status; }

  /** For an end that is told apart from the call: the running row whose id ends this way. */
  protected agentRowEnded(suffix: string, status: "done" | "error" | "stopped"): void {
    const row = [...this.rows].find(([id, item]) => item.status === "running" && id.endsWith(suffix));
    if (row) this.agentRow(row[0], status, row[1]);
  }

  protected todo(steps: Extract<ChatItem, { type: "todo" }>["steps"], at = Date.now()): void {
    if (!steps.length && this.todoTurn !== this.turnId) return;
    this.todoTurn = this.turnId;
    this.closeBlock();
    this.emitItem({ id: `todo:${this.turnId ?? "session"}`, type: "todo", turnId: this.turnId, at, steps });
  }

  // ---- Tools -------------------------------------------------------------

  protected toolUpdate(update: Json, at: number, scope = this.callScope(update)): void {
    const id = filled(update.toolCallId);
    if (!id) return;
    const own = scope === this.main;
    if (own) {
      // Before the lookup: a turn that begins here starts with no tools.
      this.handover?.accept();
      if (update.sessionUpdate === "tool_call" || scope.tools.get(id)?.status === "running") this.wake();
    }
    let state = scope.tools.get(id);
    // Some model servers number their calls from zero again on every request.
    const again = !!state && update.sessionUpdate === "tool_call" && state.status !== "running";
    if (!state || again) {
      if (own && this.leftRunning.has(id) && (update.status === "completed" || update.status === "failed")) {
        return this.leftRunningEnded(id, update.status === "completed" ? "done" : "error");
      }
      // Its row says how it ended; the agent's own report can come a turn later.
      if (this.settledCalls.delete(id) && (update.status === "completed" || update.status === "failed")) return;
      // The rest of a call whose turn is over: it was already shown as ended.
      if (!state && own && update.sessionUpdate === "tool_call_update" && !this.replaying && !this.turn) return;
      const name = own ? id : `${scope.key}/${id}`;
      state = {
        scope, itemId: again ? `tool:${name}:${randomUUID()}` : `tool:${name}`, status: "running", declined: false, item: null,
        tool: { id, name: "", title: "", kind: "", input: NOT_TOLD, output: undefined, content: [], locations: [] },
      };
      scope.tools.set(id, state);
    }
    if (own) this.replayedUser = null;
    const { tool } = state;
    tool.name = filled(update.name) ?? filled(record(record(update._meta)["x.ai/tool"]).name) ?? tool.name;
    tool.title = filled(update.title) ?? tool.title;
    tool.kind = filled(update.kind) ?? tool.kind;
    if (update.rawInput !== undefined) tool.input = record(update.rawInput);
    if (update.rawOutput !== undefined) tool.output = update.rawOutput;
    if (Array.isArray(update.content)) tool.content = records(update.content);
    if (Array.isArray(update.locations)) tool.locations = records(update.locations);
    const status = update.status === "completed" ? "done" as const
      : update.status === "failed" ? (state.declined ? "declined" as const : this.turn?.stopping || state.status === "stopped" ? "stopped" as const : "error" as const) : null;
    if (status) return this.finishTool(state, status, at);
    this.showTool(state, at);
  }

  private view(tool: AcpTool): ToolView | null {
    const view = this.describe(tool);
    if (view?.kind !== "subagent") return view;
    const model = filled(tool.input.model);
    return { ...view, agent: { runtime: this.context.request.runtime, ...(model ? { model } : {}), ...view.agent } };
  }

  protected showTool(state: ToolState, at = Date.now()): void {
    const view = this.view(state.tool);
    if (!view) return;
    const previous = state.item;
    const place = this.place(state.scope);
    const item: ToolItem = { id: state.itemId, type: "tool", ...place, turnId: previous?.turnId ?? place.turnId, at: previous?.at ?? at, status: state.status, ...view };
    if (previous && sameJson(item, previous)) return;
    if (!previous) this.closeBlock(state.scope);
    state.item = item;
    const { output = "", ...rest } = item;
    const { output: before = "", ...priorRest } = previous ?? {};
    if (previous && output.startsWith(before) && sameJson(rest, priorRest)) {
      this.context.emit({ type: "delta", itemId: item.id, text: output.slice(before.length) });
    } else this.emitItem(item);
  }

  protected finishTool(state: ToolState, status: ToolItem["status"], at = Date.now()): void {
    state.status = status;
    const view = this.view(state.tool);
    // Bookkeeping tools stay out of sight unless they failed.
    if (!view && status !== "error") return;
    const shown = view ?? toolView(state.tool);
    // What comes back then is a note to the model about the refusal.
    if (status === "declined") delete shown.output;
    // The call returned, but what it started goes on.
    // A replay tells of a subagent's end later, but never of a command's.
    const background = !!shown.background && status === "done" && (!this.replaying || shown.kind === "subagent");
    const key = this.callKey(state);
    if (!background) this.leftRunning.delete(key);
    if (!state.item) this.closeBlock(state.scope);
    const place = this.place(state.scope);
    state.item = {
      id: state.itemId, type: "tool", ...place, turnId: state.item?.turnId ?? place.turnId, at: state.item?.at ?? at,
      ...shown, ...(background ? { status: "running" } : { status, background: undefined, endedAt: at }),
    };
    this.emitItem(state.item);
    if (background) this.leaveRunning(key, state.item);
    state.tool.content = [];
    state.tool.output = undefined;
  }

  /** The name work goes by once its call is over. */
  protected callKey({ scope, tool }: ToolState): string { return scope === this.main ? tool.id : `${scope.key}/${tool.id}`; }

  /** Ends that were told before the call itself had returned. */
  private readonly earlyEnds = new Map<string, { status: "done" | "error" | "stopped"; result: LeftResult }>();

  private leaveRunning(call: string, item: ToolItem): void {
    this.leftRunning.set(call, item);
    const early = this.earlyEnds.get(call);
    this.earlyEnds.delete(call);
    if (early) this.leftRunningEnded(call, early.status, early.result);
  }

  private readonly settledCalls = new Set<string>();
  /** Commands and subagents that outlive their tool call, by that call's key. */
  private readonly leftRunning = new Map<string, ToolItem>();
  protected leftRunningCalls(): { call: string; title: string }[] {
    return [...this.leftRunning].map(([call, { title }]) => ({ call, title }));
  }

  protected leftRunningEnded(key: string, status: "done" | "error" | "stopped", result: LeftResult = {}, at = Date.now()): void {
    const item = this.leftRunning.get(key);
    if (!item) {
      const early = [this.main, ...this.children.values()].some((scope) => [...scope.tools.values()].some((state) => state.status === "running" && this.callKey(state) === key));
      if (early) this.earlyEnds.set(key, { status, result });
      return;
    }
    // The agent may go on because of this, so what it says next is new.
    if (this.stopped) this.stopped.until = 0;
    this.leftRunning.delete(key);
    this.settledCalls.add(key);
    const { exitCode, output } = result;
    this.emitItem({ ...item, status, background: undefined, endedAt: at, ...(exitCode === undefined ? {} : { exitCode }), ...(output === undefined ? {} : { output }) });
  }

  /** Asks the agent to end one piece of work it left running. Its own report then ends the row. */
  protected endLeftRunning(_key: string, _item: ToolItem): Promise<void> {
    return Promise.reject(new Error(`${this.name} cannot stop this by itself.`));
  }

  async stopBackground(itemIds?: string[]): Promise<void> {
    const wanted = [...this.leftRunning].filter(([, item]) => !itemIds || itemIds.includes(item.id));
    if (!wanted.length && itemIds?.length) throw new Error("That is no longer running.");
    const failed = (await Promise.allSettled(wanted.map(([key, item]) => this.endLeftRunning(key, item)))).find((result) => result.status === "rejected");
    if (failed) throw failed.reason;
  }

  background(): { id: string; title: string }[] {
    return [...this.leftRunning.values()].map(({ id, title }) => ({ id, title }));
  }

  // ---- Questions to the user ---------------------------------------------

  private agentAsks(id: AcpRequestId, method: string, params: Json): void {
    if (method !== "session/request_permission" || !this.outlivesTurn(this.callScope(record(params.toolCall)))) this.handover?.accept();
    if (method === "session/request_permission") return this.permission(id, params);
    if (method === "elicitation/create") return this.elicitation(id, params);
    if (!this.agentRequest(id, method, params)) this.client.refuseUnknown(id);
  }

  /** `answer` turns the user's response into the agent's own reply. */
  protected ask(id: AcpRequestId, request: NewRequest, answer: (response: ChatResponse) => unknown, cancelled: unknown, scope = this.main): void {
    // The question of a subagent the chat does not wait for belongs to no turn.
    const apart = this.outlivesTurn(scope);
    if (!apart) this.wake();
    this.closeBlock(scope);
    const requestId = `request:${randomUUID()}`;
    const reply = (result: unknown) => {
      this.client.reply(id, result);
      this.asks.delete(requestId);
      this.context.emit({ type: "request-closed", id: requestId });
    };
    this.asks.set(requestId, {
      scope,
      respond: (response) => {
        if (response.type !== request.type) throw new Error("This answer does not fit the question.");
        reply(answer(response));
      },
      cancel: () => reply(cancelled),
    });
    this.context.emit({ type: "request", request: { ...request, id: requestId, turnId: apart ? null : this.turnId, at: Date.now() } as ChatRequest });
  }

  async respond(requestId: string, response: ChatResponse): Promise<void> {
    const ask = this.asks.get(requestId);
    if (!ask) throw new Error("This was already answered.");
    ask.respond(response);
    const note = response.type === "approval" ? response.message?.trim() : "";
    // ACP takes no words with a decision, so they follow as a message. The decision itself is made.
    if (note) void this.passOn(note);
  }

  private async passOn(note: string): Promise<void> {
    const later = () => { this.followUp = this.followUp ? `${this.followUp}\n\n${note}` : note; };
    if (!this.turn) return this.sendNote(note);
    if (!this.goesOnWhenRefused) return later();
    try {
      await this.steer({ text: note }, randomUUID());
    } catch (error) {
      if (error instanceof AcpUnansweredError || error instanceof DeliveryUncertainError) this.noteLost(note);
      else if (this.turn) later();
      else this.sendNote(note);
    }
  }

  private sendNote(note: string, stopped = false): void {
    if (stopped || !this.client.process.running) return this.noteLost(note);
    void this.send({ text: note }, randomUUID()).catch(() => this.noteLost(note));
  }

  private noteLost(note: string): void {
    this.notice("warning", `${this.name} did not get your note: ${note}`);
  }

  private cancelAsks(which: (ask: Ask) => boolean): void {
    for (const [id, ask] of [...this.asks]) {
      if (!which(ask)) continue;
      try { ask.cancel(); } catch { /* the process is gone, and the question with it */ }
      this.asks.delete(id);
    }
  }

  /** Whether the chat's mode allows this call without asking the user. */
  protected allowsUnasked(_tool: AcpTool | undefined): boolean { return false; }

  private permission(id: AcpRequestId, params: Json): void {
    const call = record(params.toolCall);
    const cancelled = { outcome: { outcome: "cancelled" } };
    const options = records(params.options).flatMap((option) => {
      const optionId = filled(option.optionId);
      const kind = text(option.kind) ?? "";
      const role = kind === "allow_always" ? "allow-always" as const : kind.startsWith("allow") ? "allow" as const : "deny" as const;
      return optionId ? [{ id: optionId, label: filled(option.name) ?? optionId, role }] : [];
    });
    const scope = this.callScope(call);
    if (options.length === 0 || (this.turn?.stopping && !this.outlivesTurn(scope))) return this.client.reply(id, cancelled);
    this.toolUpdate({ ...call, sessionUpdate: "tool_call_update", status: undefined }, Date.now(), scope);
    const state = scope.tools.get(text(call.toolCallId) ?? "");
    // Never "always": the agent would keep that after the mode is off.
    const once = options.find((option) => option.role === "allow");
    if (once && this.allowsUnasked(state?.tool)) return this.client.reply(id, { outcome: { outcome: "selected", optionId: once.id } });
    const view = state ? this.describe(state.tool) ?? toolView(state.tool) : null;
    const raw = call.rawInput ?? state?.tool.input ?? NOT_TOLD;
    const input = record(raw);
    const commandKey = view?.kind === "command" ? ["command", "CommandLine"].find((key) => filled(input[key])) : undefined;
    const edit: ReturnType<typeof editFromInput> = view?.kind !== "edit" ? null : view.changes ? { changes: view.changes, shown: EDIT_ARGUMENTS } : editFromInput(input);
    const reason = lines(
      filled(record(params._meta).reason), commandKey && filled(input.description), edit?.whole && REPLACES_FILE,
      commandKey ? otherArguments(input, [commandKey, "description"]) : edit ? otherArguments(input, edit.shown)
        : view?.mcp && view.mcp.arguments !== input && otherArguments(input, ["ServerName", "ToolName", "Arguments"]),
    );
    const detail = commandKey ? input[commandKey] as string
      : edit ? "" : raw === NOT_TOLD ? contentText(state?.tool.content ?? records(call.content))
      : view?.mcp && raw === input ? mcpCallText(view.mcp.server, view.mcp.tool, view.mcp.arguments) : argumentText(raw);
    this.ask(id, completeApproval({
      type: "approval", kind: commandKey ? "command" : view?.kind === "edit" ? "edit" : "tool",
      title: commandKey ? "Run this command?" : view?.title ?? filled(call.title) ?? "Use a tool", options, cwd: this.context.request.cwd,
      ...(state?.item ? { itemId: state.itemId } : {}), ...(detail ? { detail } : {}),
      ...(reason ? { reason } : {}), ...(edit ? { changes: edit.changes } : {}),
    }, detail || edit ? [] : [`${this.name} did not say what it would do.`]), (response) => {
      const picked = response.type === "approval" ? options.find((option) => option.id === response.optionId) : undefined;
      if (!picked) throw new Error("That is not one of the choices.");
      if (picked.role === "deny" && state) state.declined = true;
      return { outcome: { outcome: "selected", optionId: picked.id } };
    }, cancelled, scope);
  }

  private elicitation(id: AcpRequestId, params: Json): void {
    const cancelled = { action: "cancel" };
    const message = text(params.message) ?? "";
    if (params.mode !== undefined && params.mode !== "form") return this.client.reply(id, { action: "decline" });
    if (this.turn?.stopping) return this.client.reply(id, cancelled);
    const state = this.main.tools.get(text(params.toolCallId) ?? "");
    const itemId = state?.item ? { itemId: state.itemId } : {};
    const form = questionForm(message, params.requestedSchema);
    if (form) {
      return this.ask(id, { type: "question", questions: form.questions, ...itemId }, (response) => {
        if (response.type !== "question" || response.declined || !answered(response.answers)) return { action: "decline" };
        return { action: "accept", content: form.content(response.answers) };
      }, cancelled);
    }
    this.ask(id, { type: "elicitation", server: filled(record(params._meta).serverName) ?? this.name, message, schema: params.requestedSchema, ...itemId },
      (response) => response.type === "elicitation" && response.action === "accept"
        ? { action: "accept", content: response.content ?? {} } : { action: response.type === "elicitation" ? response.action : "cancel" }, cancelled);
  }

  // ---- Ending ------------------------------------------------------------

  protected explain(error: unknown, starting = false): Error {
    if (error instanceof AcpRequestError) {
      if (error.code === AUTH_REQUIRED || /authentication required|not (?:logged|signed) in/i.test(error.message)) return new Error(this.signIn);
      const { code, message, details } = record(error.data);
      const detail = filled(message) ?? filled(details);
      if (starting && this.saved && (error.code === NOT_FOUND || code === "FS_NOT_FOUND" || /not found/i.test(detail ?? error.message))) {
        return new Error(`${this.name} no longer has this conversation in this folder.`);
      }
      return new Error(`${this.name}: ${detail && !error.message.includes(detail) ? detail : error.message}`);
    }
    if (starting && error instanceof AcpUnansweredError) {
      const said = this.client.process.startupError();
      return new Error(said ? `${this.name} could not start: ${said}` : `${this.name} stopped before it was ready.`);
    }
    return error instanceof Error ? error : new Error(`${this.name} reported a problem.`);
  }

  private processExited(code: number | null): void {
    this.handover = null;
    this.asks.clear();
    this.endTurn("error");
    this.context.exited(this.ending ? { expected: true } : {
      expected: false, message: `${this.name} stopped unexpectedly${code ? ` (exit code ${code})` : ""}. Reopen the chat to continue.`,
    });
  }

  private async end(): Promise<void> {
    this.ending = true;
    await this.client?.process.close();
  }

  async close(): Promise<{ nativeSessionId: string | null; settings: ChatSettings }> {
    // The agent stops its own commands on a cancel, and saves what it has.
    if (this.client.process.running) await this.interrupt(CLOSE_STOP_MS).catch(() => false);
    await this.end();
    return { nativeSessionId: this.saved ? this.sessionId : null, settings: this.settings };
  }
}

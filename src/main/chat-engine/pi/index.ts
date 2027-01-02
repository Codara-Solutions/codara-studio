// Turn ends, queue handling on stop and the permission extension follow T3
// Code's provider-pi package (packages/provider-pi/src/server/adapter.ts and
// mcpExtension.ts), MIT, (c) T3 Tools Inc.
import { PI_PERMISSION_MODES as PERMISSION_MODES } from "@shared/chat-permission-modes";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import {
  effortLabel, NO_CHAT_CAPABILITIES, type ChatCapabilities, type ChatInput, type ChatItem, type ChatModel,
  type ChatQuestion, type ChatRequest, type ChatResponse, type ChatSettings,
} from "@shared/chat-engine";
import { argumentText, completeApproval, lines, mcpCallText, otherArguments, REPLACES_FILE } from "../approval";
import { DeliveryUncertainError, type ChatDriver, type ChatDriverContext, type ChatDriverSession } from "../driver";
import { drawsPage } from "../drawing";
import { limitFromText } from "../limit-text";
import { agentCommand, agentOutput, AgentProcess, versionAtLeast } from "../acp/agent-process";
import { answered } from "../acp/forms";
import { filled, number, record, records, text, type Json } from "../acp/values";
import { machineHas } from "../machine";
import { ALLOW, APPROVAL_TITLE, writeGate, type Gate } from "./gate";
import { activeBranch, compactTokens, messageText, piAgents, piTool } from "./items";

type ToolItem = Extract<ChatItem, { type: "tool" }>;
type TextItem = Extract<ChatItem, { type: "assistant" | "reasoning" }>;

interface Pending { settle(error: Error | null, data: Json): void; timer?: NodeJS.Timeout }
/** `steers` are the messages Pi took during the turn; `settling` is true from Pi's end until a new run. */
interface Turn { id: string; stopping: boolean; error: string | null; compacting?: string; steers: Json[]; settling: boolean }
interface UserEntry { itemId: string; text: string; steered: boolean; images?: ChatInput["images"]; files?: string[] }
interface Ask { type: ChatRequest["type"]; piId: string; answer(response: ChatResponse): Json; timer?: NodeJS.Timeout }

const MINIMUM_VERSION = "1.1.0";
const PROGRAM = "@earendil-works/pi-coding-agent/dist/cli.js";
const REQUEST_TIMEOUT_MS = 60_000;
const COMPACT_TIMEOUT_MS = 10 * 60_000;
const STOP_TIMEOUT_MS = 20_000;
const CLOSE_STOP_MS = 2_000;
const MAX_IMAGE_BYTES = 30 * 1024 * 1024;
const KEPT_IMAGE_MESSAGES = 5;
const READ_ONLY_TOOLS = new Set(["read", "grep", "find", "ls"]);
const EDIT_TOOLS = new Set(["edit", "write"]);
const CONTEXT_NOTE = /\n*<app-context key="[^"]*">\n[\s\S]*?\n<\/app-context>/g;

const listed = (value: unknown): number => (Array.isArray(value) ? value.length : 0);
const unreadNotice = (count: number) => `Pi was stopped before it read your last ${count === 1 ? "message" : `${count} messages`}.`;

class PiRefusedError extends Error {}
class PiUnansweredError extends Error {}

class PiSession implements ChatDriverSession {
  capabilities: ChatCapabilities = NO_CHAT_CAPABILITIES;
  private process: AgentProcess | null = null;
  get pid(): number | undefined { return this.process?.pid; }
  private gate: Gate | null = null;
  private readonly pending = new Map<string, Pending>();
  private nextId = 1;
  private sessionId = "";
  private sessionFile = "";
  private settings: ChatSettings = {};
  private models: ChatModel[] = [];
  private users: UserEntry[] = [];
  private userSerial = 0;
  private blocks = 0;
  private turn: Turn | null = null;
  private historyTurn: string | null = null;
  /** The reply being written, by the index of each part in the message. */
  private readonly writing = new Map<number, TextItem>();
  private readonly tools = new Map<string, { item: ToolItem; name: string; input: Json; declined: boolean; agents?: ToolItem[] }>();
  private readonly asks = new Map<string, Ask>();
  private readonly allowed = new Set<string>();
  private turnWaiters: (() => void)[] = [];
  private ending = false;

  constructor(private readonly context: ChatDriverContext) {}

  // ---- Opening -----------------------------------------------------------

  async start(): Promise<this> {
    const { binary, env, launchArgs, request, signal, machine } = this.context;
    const abort = () => { void this.end(); };
    try {
      signal?.throwIfAborted();
      this.gate = await writeGate(machine);
      const command = await agentCommand(binary, [
        "--mode", "rpc", ...launchArgs, "--extension", this.gate.file,
        ...(request.nativeSessionId ? ["--session", request.nativeSessionId] : []),
      ], PROGRAM);
      signal?.throwIfAborted();
      this.process = new AgentProcess(command, { cwd: request.cwd, env, machine }, {
        message: (message) => this.receive(message),
        exit: ({ code }) => this.processExited(code),
        log: (message) => this.context.log(message),
      });
      signal?.addEventListener("abort", abort, { once: true });
      const mode = request.settings?.permissionMode;
      this.settings = { permissionMode: mode === undefined ? "full" : PERMISSION_MODES.some((entry) => entry.id === mode) ? mode : "ask" };
      await this.readState();
      if (request.nativeSessionId && this.sessionId !== request.nativeSessionId) throw new Error("Pi opened another conversation than the one asked for.");
      if (request.nativeSessionId) this.replay(activeBranch(await this.request({ type: "get_entries" })));
      await this.readModels();
      await this.applyStored(request.settings ?? {});
      await this.readCommands();
      signal?.throwIfAborted();
      this.context.emit({ type: "patch", patch: {
        nativeSessionId: this.sessionId, capabilities: this.capabilities, models: this.models, settings: this.settings,
      } });
      return this;
    } catch (error) {
      const said = error instanceof PiUnansweredError ? this.process?.startupError() : "";
      await this.end();
      if (signal?.aborted) throw new Error("The chat was closed before it had started.");
      throw error instanceof PiUnansweredError ? new Error(said ? `Pi could not start: ${said}` : "Pi stopped before it was ready.") : error;
    } finally {
      signal?.removeEventListener("abort", abort);
    }
  }

  private async readState(): Promise<void> {
    const state = await this.request({ type: "get_state" });
    const id = filled(state.sessionId);
    if (!id) throw new Error("Pi did not start a session.");
    this.sessionId = id;
    this.sessionFile = text(state.sessionFile) ?? "";
    const model = this.modelId(record(state.model));
    this.settings = { ...this.settings, model, effort: text(state.thinkingLevel) };
    const title = filled(state.sessionName);
    if (title) this.context.emit({ type: "patch", patch: { title } });
  }

  private modelId(model: Json): string | undefined {
    const provider = filled(model.provider);
    const id = filled(model.id);
    return provider && id ? `${provider}/${id}` : undefined;
  }

  private async readModels(): Promise<void> {
    const [available, thinking] = await Promise.all([
      this.request({ type: "get_available_models" }), this.request({ type: "get_available_thinking_levels" }),
    ]);
    const levels = (Array.isArray(thinking.levels) ? thinking.levels : []).filter((level): level is string => typeof level === "string");
    const efforts = levels.length > 1 ? levels.map((id) => ({ id, label: effortLabel(id) })) : [];
    this.models = records(available.models).flatMap((model) => {
      const id = this.modelId(model);
      return id ? [{
        id, label: filled(model.name) ?? id, description: filled(model.provider),
        // Pi lists thinking levels for the model in use only.
        efforts: id === this.settings.model ? efforts : [],
        images: Array.isArray(model.input) && model.input.includes("image"),
      }] : [];
    });
    if (this.models.length === 0) throw new Error("Pi has no model it can use. Run `pi` in a terminal and use /login, then try again.");
    this.capabilities = {
      images: true, files: true, steer: true, fork: true, rewind: true, compact: true, fastMode: false,
      modelChange: true, effortChange: efforts.length > 0, permissionModes: PERMISSION_MODES, mcpApps: false,
    };
  }

  private async applyStored(settings: ChatSettings): Promise<void> {
    for (const key of ["model", "effort"] as const) {
      if (settings[key] === undefined) continue;
      try {
        await this.configure({ [key]: settings[key] });
      } catch (error) {
        if (error instanceof PiUnansweredError) throw error;
        this.notice("warning", `Pi did not accept the saved ${key}, so it uses its own.`);
      }
    }
  }

  private async readCommands(): Promise<void> {
    const { commands } = await this.request({ type: "get_commands" });
    const scopes: Record<string, "project" | "user"> = { project: "project", user: "user" };
    this.context.emit({ type: "patch", patch: { commands: records(commands).flatMap((command) => {
      const name = filled(command.name);
      if (!name) return [];
      const source = record(command.sourceInfo);
      const scope = scopes[text(source.scope) ?? ""];
      return [{
        name, kind: command.source === "skill" ? "skill" as const : "command" as const,
        ...(filled(command.description) ? { description: command.description as string } : {}),
        ...(scope ? { scope } : {}), ...(command.source === "skill" && filled(source.path) ? { path: source.path as string } : {}),
      }];
    }) } });
  }

  private replay(entries: Json[]): void {
    for (const entry of entries) {
      const at = Date.parse(text(entry.timestamp) ?? "") || Date.now();
      if (entry.type === "compaction") {
        this.emitItem({ id: `compact:${text(entry.id)}`, type: "compact", turnId: this.historyTurn, at, status: "done", ...compactTokens(entry) });
        continue;
      }
      const message = record(entry.message);
      if (entry.type !== "message") continue;
      if (message.role === "user") {
        const user = this.addUser(messageText(message.content).replace(CONTEXT_NOTE, ""));
        this.historyTurn = `history:${user.itemId}`;
        this.emitItem({ id: user.itemId, type: "user", turnId: this.historyTurn, at, text: user.text, delivery: "accepted" });
      } else if (message.role === "assistant") {
        for (const part of records(message.content)) {
          const said = part.type === "text" ? text(part.text) : part.type === "thinking" ? text(part.thinking) : undefined;
          if (said) this.emitItem({ id: this.nextBlockId(), type: part.type === "text" ? "assistant" : "reasoning", turnId: this.historyTurn, at, text: said, streaming: false });
          else if (part.type === "toolCall") this.startTool(text(part.id), text(part.name), record(part.arguments), at);
        }
      } else if (message.role === "toolResult") this.endTool(text(message.toolCallId), message, message.isError === true, at);
    }
    // Nothing saved says when a cut-off step ended.
    for (const { item } of this.tools.values()) if (item.status === "running") this.emitItem({ ...item, status: "stopped" });
    this.tools.clear();
    this.historyTurn = null;
  }

  // ---- Requests ----------------------------------------------------------

  /** `settled` runs before the next line is read, so an answer keeps its place among the events. */
  private call(command: Json, settled: Pending["settle"], timeoutMs?: number): void {
    const id = `studio-${this.nextId++}`;
    const pending: Pending = { settle: settled };
    if (timeoutMs) pending.timer = setTimeout(() => this.settle(id, new PiUnansweredError(`Pi did not answer ${command.type} in time.`)), timeoutMs);
    this.pending.set(id, pending);
    try {
      if (!this.process) throw new Error("Pi is not running.");
      this.process.write({ ...command, id });
    } catch (error) {
      this.settle(id, error as Error);
    }
  }

  private request(command: Json, timeoutMs = REQUEST_TIMEOUT_MS): Promise<Json> {
    return new Promise((resolve, reject) => {
      this.call(command, (error, data) => error ? reject(error) : resolve(data), timeoutMs);
    });
  }

  private settle(id: string, error: Error | null, data: Json = {}): void {
    const pending = this.pending.get(id);
    if (!pending) return;
    this.pending.delete(id);
    clearTimeout(pending.timer);
    pending.settle(error, data);
  }

  // ---- Settings ----------------------------------------------------------

  async configure(settings: ChatSettings): Promise<void> {
    // The levels on offer belong to the model, so the model goes first.
    if (settings.model !== undefined && settings.model !== this.settings.model) {
      const slash = settings.model.indexOf("/");
      if (slash < 1) throw new Error("Pi does not have this model.");
      await this.request({ type: "set_model", provider: settings.model.slice(0, slash), modelId: settings.model.slice(slash + 1) });
      await this.readState();
      await this.readModels();
    }
    if (settings.effort !== undefined && settings.effort !== this.settings.effort) {
      await this.request({ type: "set_thinking_level", level: settings.effort });
      await this.readState();
      if (this.settings.effort !== settings.effort) throw new Error("This model does not offer that effort.");
    }
    if (settings.permissionMode !== undefined) {
      if (!PERMISSION_MODES.some((mode) => mode.id === settings.permissionMode)) throw new Error("Pi does not offer that permission mode.");
      this.settings = { ...this.settings, permissionMode: settings.permissionMode };
    }
    this.context.emit({ type: "patch", patch: { settings: this.settings, models: this.models, capabilities: this.capabilities } });
  }

  // ---- Sending -----------------------------------------------------------

  private message(input: ChatInput): Json {
    const command = input.skill ? `/${input.skill.name}` : "";
    const written = command && !input.text.trimStart().startsWith(command) ? `${command} ${input.text}`.trim() : input.text;
    const files = (input.files ?? []).map((file) => `\nAttached: ${file}`).join("");
    const notes = (input.appContext ?? []).map(({ key, text: note }) =>
      `\n\n<app-context key="${key.replace(/["<>\n]/g, " ")}">\n${note}\n</app-context>`).join("");
    const images = (input.images ?? []).map((image) => ({
      type: "image", mimeType: image.mime, data: Buffer.from(image.bytes.buffer, image.bytes.byteOffset, image.bytes.byteLength).toString("base64"),
    }));
    if ((input.images ?? []).reduce((sum, image) => sum + image.bytes.byteLength, 0) > MAX_IMAGE_BYTES) {
      throw new Error("These pictures are too large to send together. Send fewer or smaller ones.");
    }
    if (!written && !files && !images.length) throw new Error("There is nothing to send.");
    return { message: written + files + notes, ...(images.length ? { images } : {}) };
  }

  /** The user item goes out inside the answer, ahead of the events that follow it. */
  private hand(command: Json, input: ChatInput, clientId: string, steered: boolean): Promise<void> {
    return new Promise((resolve, reject) => {
      this.call(command, (error, data) => {
        if (error) return reject(error instanceof PiUnansweredError ? new DeliveryUncertainError(error.message) : error);
        const handled = data.disposition === "handled";
        if (steered && !handled && !this.turn) return this.takeBack().then((read) => {
          if (!read) return reject(new Error("Pi has already finished."));
          this.showUser(input, clientId, true, this.turn?.id ?? null);
          resolve();
        }, reject);
        if (steered && !handled) this.turn?.steers.push(command);
        const turnId = this.turn?.id ?? (handled ? null : randomUUID());
        this.showUser(input, clientId, steered, turnId);
        if (!this.turn && turnId) this.beginTurn(turnId);
        // An extension's own command answers at once and starts no turn.
        if (handled && !this.turn) this.context.emit({ type: "patch", patch: { state: "idle" } });
        resolve();
      });
    });
  }

  private showUser(input: ChatInput, clientId: string, steered: boolean, turnId: string | null): void {
    const user = this.addUser(input.text, input, steered);
    this.emitItem({
      id: user.itemId, type: "user", turnId, at: Date.now(), text: input.text, clientId, delivery: "accepted",
      ...(steered ? { steered } : {}), ...(input.files?.length ? { files: input.files } : {}),
    });
  }

  /** Steers an idle Pi has queued, oldest first, waiting to hear whether it read them after all. */
  private stranded: Array<{ resolve(read: boolean): void; reject(error: Error): void }> = [];

  /**
   * An idle Pi queues a steer without starting a run, so it would wait there
   * for good. True when a run that has begun since took it off the queue.
   */
  private takeBack(): Promise<boolean> {
    return new Promise((resolve, reject) => {
      this.stranded.push({ resolve, reject });
      if (this.stranded.length > 1) return;
      this.call({ type: "clear_queue" }, (error, data) => {
        const waiting = this.stranded.splice(0);
        // Pi reads its queue from the front, so what came back are the last ones.
        const read = waiting.length - listed(data.steering);
        waiting.forEach((one, index) => error ? one.reject(new DeliveryUncertainError(error.message)) : one.resolve(index < read));
      }, REQUEST_TIMEOUT_MS);
    });
  }

  /**
   * Pi counts as idle a moment before it says so, and a steer it queued in
   * between was already accepted. The turn goes on with what was not read.
   */
  private settleSteers(turn: Turn, outcome: "done" | "error" | "stopped"): void {
    turn.settling = true;
    this.call({ type: "clear_queue" }, (error, data) => {
      if (this.turn !== turn) return;
      const unread = listed(data.steering);
      const left = unread ? turn.steers.slice(-unread) : [];
      if (left.length && !turn.stopping) return this.resend(turn, left);
      if (left.length) this.notice("warning", unreadNotice(left.length));
      if (turn.settling) this.endTurn(error ? "error" : outcome);
    }, REQUEST_TIMEOUT_MS);
  }

  private resend(turn: Turn, [first, ...rest]: Json[]): void {
    if (!first) return this.endTurn("done");
    turn.error = null;
    turn.steers = rest;
    const failed = (error: Error | null) => { if (error) this.notice("error", error.message, true); };
    // A run that began meanwhile takes them as before.
    if (!turn.settling) return [first, ...rest].forEach((command) => this.call(command, failed));
    this.call({ ...first, type: "prompt" }, (error, { disposition }) => {
      if (this.turn !== turn) return;
      failed(error);
      if (error) return this.endTurn("error");
      if (disposition === "handled" && turn.settling) return this.resend(turn, rest);
      for (const command of rest) this.call(command, failed);
    });
  }

  async send(input: ChatInput, clientId: string): Promise<void> {
    if (this.turn) throw new Error("Pi is still working.");
    await this.hand({ type: "prompt", ...this.message(input) }, input, clientId, false);
  }

  async steer(input: ChatInput, clientId: string): Promise<void> {
    if (!this.turn) throw new Error("Pi has already finished.");
    await this.hand({ type: "steer", ...this.message(input) }, input, clientId, true);
  }

  private addUser(said: string, input?: ChatInput, steered = false): UserEntry {
    this.closeWriting();
    const user: UserEntry = {
      itemId: `u${this.userSerial++}`, text: said, steered,
      ...(input?.images?.length ? { images: input.images } : {}), ...(input?.files?.length ? { files: input.files } : {}),
    };
    this.users.push(user);
    this.blocks = 0;
    for (const old of this.users.filter((entry) => entry.images).slice(0, -KEPT_IMAGE_MESSAGES)) delete old.images;
    return user;
  }

  private beginTurn(id: string): void {
    this.turn = { id, stopping: false, error: null, steers: [], settling: false };
    this.tools.clear();
    this.context.emit({ type: "turn-started", turnId: id, at: Date.now() });
  }

  private endTurn(outcome: "done" | "error" | "stopped"): void {
    const { turn } = this;
    if (!turn) return;
    const status = turn.stopping ? "stopped" : outcome;
    this.closeWriting();
    this.cancelAsks();
    for (const state of this.tools.values()) if (state.item.status === "running") this.closeTool(state, "stopped");
    if (turn.compacting) this.compactItem("error");
    this.turn = null;
    this.context.emit({ type: "turn-ended", turnId: turn.id, status });
    for (const done of this.turnWaiters.splice(0)) done();
  }

  async stop(): Promise<void> {
    if (!(await this.interrupt(STOP_TIMEOUT_MS))) throw new Error("Pi did not stop. Close the chat to end it.");
  }

  private async interrupt(timeoutMs: number): Promise<boolean> {
    const { turn } = this;
    if (!turn) return true;
    turn.stopping = true;
    this.cancelAsks();
    let timer: NodeJS.Timeout | undefined;
    const ended = new Promise<void>((resolve) => this.turnWaiters.push(resolve));
    const work = async () => {
      // Pi would start a new run with whatever is still queued after the abort.
      const queued = await this.request({ type: "clear_queue" });
      const unread = listed(queued.steering) + listed(queued.followUp);
      if (unread) this.notice("warning", unreadNotice(unread));
      await this.request({ type: "abort" });
      await ended;
    };
    await Promise.race([work(), new Promise<void>((resolve) => { timer = setTimeout(resolve, timeoutMs); })]).finally(() => clearTimeout(timer));
    return this.turn !== turn;
  }

  async compact(): Promise<void> {
    const id = randomUUID();
    this.beginTurn(id);
    try {
      this.compactItem("running");
      this.compactItem("done", record(await this.request({ type: "compact" }, COMPACT_TIMEOUT_MS)));
      if (this.turn?.id === id) this.endTurn("done");
    } catch (error) {
      if (this.turn?.id === id) this.endTurn("error");
      throw error;
    }
  }

  private compactItem(status: "running" | "done" | "error", result: Json = {}): void {
    const { turn } = this;
    if (!turn || (status === "running") === !!turn.compacting) return;
    const id = turn.compacting ?? `compact:${randomUUID()}`;
    turn.compacting = status === "running" ? id : undefined;
    this.closeWriting();
    this.emitItem({ id, type: "compact", turnId: turn.id, at: Date.now(), status, ...compactTokens(result) });
  }

  // ---- What Pi says ------------------------------------------------------

  private receive(message: Json): void {
    switch (message.type) {
      case "response": {
        const id = text(message.id);
        if (id) this.settle(id, message.success === true ? null : new PiRefusedError(`Pi: ${filled(message.error) ?? "it refused."}`), record(message.data));
        return;
      }
      case "agent_start":
        // Pi can also start by itself, when an extension sends it a message.
        if (this.turn) this.turn.settling = false;
        if (!this.turn) this.beginTurn(randomUUID());
        // An abort that reached Pi before this run began did nothing.
        else if (this.turn.stopping) void this.request({ type: "abort" }).catch(() => undefined);
        return;
      case "message_update":
        return this.write(record(message.assistantMessageEvent));
      case "message_end":
        return this.messageEnd(record(message.message));
      case "tool_execution_start":
        return this.startTool(text(message.toolCallId), text(message.toolName), record(message.args));
      case "tool_execution_update":
        return this.updateTool(text(message.toolCallId), record(message.partialResult));
      case "tool_execution_end":
        return this.endTool(text(message.toolCallId), record(message.result), message.isError === true);
      case "agent_settled": {
        const { turn } = this;
        if (!turn) return;
        if (turn.error && !turn.stopping) this.notice("error", `Pi: ${turn.error}`, true);
        const outcome = message.aborted === true ? "stopped" : turn.error ? "error" : "done";
        return turn.steers.length && !turn.stopping ? this.settleSteers(turn, outcome) : this.endTurn(outcome);
      }
      case "compaction_start":
        return this.compactItem("running");
      case "compaction_end":
        return this.compactItem(message.aborted === true || filled(message.errorMessage) ? "error" : "done", record(message.result));
      case "session_info_changed": {
        const title = filled(message.name);
        if (title) this.context.emit({ type: "patch", patch: { title } });
        return;
      }
      case "extension_ui_request":
        return this.extensionAsks(message);
      default:
        // A newer Pi's event this build does not know.
        return;
    }
  }

  private emitItem(item: ChatItem): void { this.context.emit({ type: "item", item }); }
  private nextBlockId(): string { return `${this.users.at(-1)?.itemId ?? "u"}.${this.blocks++}`; }

  private notice(level: "info" | "warning" | "error", said: string, canRetry = false): void {
    const limit = level === "error" ? limitFromText(said) : null;
    this.emitItem({ id: `notice:${randomUUID()}`, type: "notice", turnId: this.turn?.id ?? null, at: Date.now(), level, text: said, ...(canRetry ? { canRetry } : {}), ...(limit ? { limit } : {}) });
  }

  private write(event: Json): void {
    if (event.type === "toolcall_start") this.drawing = drawsPage(event.toolName) ? `tool:${text(event.id)}` : null;
    if (event.type === "toolcall_delta" && this.drawing) this.context.emit({ type: "drawing", itemId: this.drawing, json: text(event.delta) ?? "" });
    const type = event.type === "text_delta" ? "assistant" as const : event.type === "thinking_delta" ? "reasoning" as const : null;
    const said = text(event.delta);
    const index = number(event.contentIndex) ?? 0;
    if (!type || !said || !this.turn) return;
    const current = this.writing.get(index);
    if (current) {
      current.text += said;
      this.context.emit({ type: "delta", itemId: current.id, text: said });
      return;
    }
    const item: TextItem = { id: this.nextBlockId(), type, turnId: this.turn.id, at: Date.now(), text: said, streaming: true };
    this.writing.set(index, item);
    // A copy: this one keeps growing with the deltas.
    this.emitItem({ ...item });
  }

  /** The call whose page is being written. */
  private drawing: string | null = null;

  private closeWriting(): void {
    for (const item of this.writing.values()) this.emitItem({ ...item, streaming: false });
    this.writing.clear();
  }

  private messageEnd(message: Json): void {
    if (message.role !== "assistant") return;
    this.closeWriting();
    if (!this.turn) return;
    // Pi retries by itself, so only the last answer of the turn decides.
    this.turn.error = message.stopReason === "error" ? filled(message.errorMessage) ?? "The model did not answer." : null;
    const usage = record(message.usage);
    const total = number(usage.totalTokens);
    if (!total) return;
    this.context.emit({ type: "patch", patch: { usage: { contextTokens: total, inputTokens: number(usage.input), outputTokens: number(usage.output) } } });
    void this.request({ type: "get_session_stats" }).then((stats) => {
      const context = record(stats.contextUsage);
      const contextTokens = number(context.tokens) ?? total;
      this.context.emit({ type: "patch", patch: { usage: {
        contextTokens, contextWindow: number(context.contextWindow), inputTokens: number(usage.input), outputTokens: number(usage.output),
      } } });
    }, () => { /* the numbers above stand */ });
  }

  private startTool(id: string | undefined, name: string | undefined, input: Json, at = Date.now()): void {
    if (!id || !name) return;
    this.closeWriting();
    const again = this.tools.has(id);
    const item: ToolItem = { id: again ? `tool:${id}:${randomUUID()}` : `tool:${id}`, type: "tool", turnId: this.turn?.id ?? this.historyTurn, at, status: "running", ...piTool(name, input, null) };
    this.tools.set(id, { item, name, input, declined: false });
    this.emitItem(item);
  }

  private updateTool(id: string | undefined, result: Json): void {
    const state = this.tools.get(id ?? "");
    if (!state || state.item.status !== "running") return;
    const before = state.item.output ?? "";
    const item: ToolItem = { ...state.item, ...piTool(state.name, state.input, result) };
    this.showAgents(state, result);
    const now = item.output ?? "";
    if (now === before) return;
    state.item = item;
    if (now.startsWith(before)) this.context.emit({ type: "delta", itemId: item.id, text: now.slice(before.length) });
    else this.emitItem(item);
  }

  private endTool(id: string | undefined, result: Json, failed: boolean, at = Date.now()): void {
    const state = this.tools.get(id ?? "");
    if (!state) return;
    state.item = { ...state.item, ...piTool(state.name, state.input, result) };
    this.showAgents(state, result);
    // What comes back then is a note to the model about the refusal.
    if (state.declined) delete state.item.output;
    this.closeTool(state, state.declined ? "declined" : !failed ? "done" : this.turn?.stopping ? "stopped" : "error", at);
  }

  /** Several subagents of one call get a row each below it. A single one is the call's own row. */
  private showAgents(state: { item: ToolItem; name: string; agents?: ToolItem[] }, result: Json): void {
    const told = piAgents(state.name, result);
    if (told.length < 2) return;
    const before = state.agents ?? [];
    state.agents = told.map(({ model, ...agent }, index) => ({
      id: `${state.item.id}/${index}`, type: "tool", kind: "subagent", parentId: state.item.id, turnId: state.item.turnId, at: before[index]?.at ?? Date.now(),
      agent: { runtime: "pi", ...(model ? { model } : {}) }, ...agent,
      ...(agent.status === "running" ? {} : { endedAt: before[index]?.endedAt ?? Date.now() }),
    }));
    for (const [index, item] of state.agents.entries()) if (JSON.stringify(item) !== JSON.stringify(before[index])) this.emitItem(item);
  }

  private closeTool(state: { item: ToolItem; agents?: ToolItem[] }, status: ToolItem["status"], at = Date.now()): void {
    if (state.item.status !== "running") return;
    for (const item of state.agents ?? []) if (item.status === "running") this.emitItem({ ...item, status: status === "done" ? "done" : "stopped", endedAt: at });
    state.item = { ...state.item, status, endedAt: at };
    this.emitItem(state.item);
  }

  // ---- Questions to the user ---------------------------------------------

  private replyUi(id: string, answer: Json): void {
    this.process?.write({ type: "extension_ui_response", id, ...answer });
  }

  private extensionAsks(message: Json): void {
    const piId = text(message.id);
    if (!piId) return;
    const title = text(message.title) ?? "";
    if (message.method === "select" && title.startsWith(APPROVAL_TITLE)) return this.approve(piId, title.slice(APPROVAL_TITLE.length));
    const shape = { id: "answer", multiple: false };
    let question: ChatQuestion;
    let answer: (given: string) => Json = (given) => ({ value: given });
    if (message.method === "select") {
      const options = (Array.isArray(message.options) ? message.options : []).filter((option): option is string => typeof option === "string");
      question = { ...shape, text: title, options: options.map((option) => ({ id: option, label: option })), allowOther: false };
    } else if (message.method === "confirm") {
      question = { ...shape, header: filled(title), text: filled(message.message) ?? title, options: [{ id: "yes", label: "Yes" }, { id: "no", label: "No" }], allowOther: false };
      answer = (given) => ({ confirmed: given === "yes" });
    } else if (message.method === "input" || message.method === "editor") {
      question = { ...shape, text: filled(title) ?? "Pi asks for text.", options: [], allowOther: true };
    } else {
      if (message.method === "notify" && filled(message.message)) {
        this.notice(message.notifyType === "error" || message.notifyType === "warning" ? message.notifyType : "info", message.message as string);
      }
      return;
    }
    this.ask(piId, { type: "question", questions: [question] }, (response) => {
      if (response.type !== "question" || response.declined || !answered(response.answers)) return { cancelled: true };
      return answer((response.answers.answer ?? []).join(", "));
    }, number(message.timeout));
  }

  private ask(piId: string, request: Pick<ChatRequest, "type"> & Json, answer: Ask["answer"], timeoutMs?: number): void {
    if (this.turn?.stopping) return this.replyUi(piId, { cancelled: true });
    const id = `request:${randomUUID()}`;
    const ask: Ask = { type: request.type, piId, answer };
    // Pi stops waiting on its own then, so an answer would go nowhere.
    if (timeoutMs) ask.timer = setTimeout(() => this.closeAsk(id), timeoutMs);
    this.asks.set(id, ask);
    this.context.emit({ type: "request", request: { ...request, id, turnId: this.turn?.id ?? null, at: Date.now() } as unknown as ChatRequest });
  }

  private closeAsk(id: string): void {
    const ask = this.asks.get(id);
    if (!ask) return;
    clearTimeout(ask.timer);
    this.asks.delete(id);
    this.context.emit({ type: "request-closed", id });
  }

  private approve(piId: string, details: string): void {
    let call: Json;
    try { call = record(JSON.parse(details)); } catch { return this.replyUi(piId, { cancelled: true }); }
    const tool = text(call.tool) ?? "";
    const input = record(call.input);
    const mode = this.settings.permissionMode;
    // "Always" for a command means that very command, never every command.
    const key = tool === "bash" ? `bash:${text(input.command)}` : tool;
    if (mode === "full" || READ_ONLY_TOOLS.has(tool) || (mode === "edits" && EDIT_TOOLS.has(tool)) || this.allowed.has(key)) {
      return this.replyUi(piId, { value: ALLOW });
    }
    const view = piTool(tool, input, null);
    const state = this.tools.get(text(call.toolCallId) ?? "");
    const command = view.kind === "command" ? filled(input.command) : undefined;
    // Arguments Pi could not use as edits are shown as they are.
    const changes = tool === "edit" && view.changes?.length !== (Array.isArray(input.edits) ? input.edits.length : -1) ? undefined : view.changes;
    const reason = lines(
      changes && tool === "write" && REPLACES_FILE,
      command ? otherArguments(input, ["command"]) : changes && otherArguments(input, tool === "write" ? ["path", "content"] : ["path", "edits"]),
    );
    this.ask(piId, completeApproval({
      type: "approval", kind: command ? "command" : view.kind === "edit" ? "edit" : "tool", cwd: this.context.request.cwd,
      title: command ? "Run this command?" : view.title,
      ...(changes ? { changes } : { detail: command ?? (view.mcp ? mcpCallText(view.mcp.server, view.mcp.tool, input) : argumentText(input)) }),
      ...(reason ? { reason } : {}), ...(state ? { itemId: state.item.id } : {}),
      options: [
        { id: "allow", label: "Allow once", role: "allow" },
        { id: "always", label: tool === "bash" ? "Allow this command in this chat" : `Allow ${tool} in this chat`, role: "allow-always" },
        { id: "deny", label: "Deny", role: "deny" },
      ],
    }), (response) => {
      const picked = response.type === "approval" ? response.optionId : "";
      if (!["allow", "always", "deny"].includes(picked)) throw new Error("That is not one of the choices.");
      if (picked === "always") this.allowed.add(key);
      if (picked !== "deny") return { value: ALLOW };
      if (state) state.declined = true;
      const why = response.type === "approval" ? response.message?.trim() : "";
      return { value: why ? `deny:The user did not allow this: ${why}` : "deny" };
    });
  }

  async respond(requestId: string, response: ChatResponse): Promise<void> {
    const ask = this.asks.get(requestId);
    if (!ask) throw new Error("This was already answered.");
    if (response.type !== ask.type) throw new Error("This answer does not fit the question.");
    this.replyUi(ask.piId, ask.answer(response));
    this.closeAsk(requestId);
  }

  private cancelAsks(): void {
    for (const [id, ask] of [...this.asks]) {
      try { this.replyUi(ask.piId, { cancelled: true }); } catch { /* the process is gone, and the question with it */ }
      this.closeAsk(id);
    }
  }

  // ---- Going back and branching ------------------------------------------

  /** Pi names messages by entry. Both lists hold the same messages, so they are matched from the newest back. */
  private async entryOf(userIndex: number): Promise<string> {
    const saved = activeBranch(await this.request({ type: "get_entries" })).filter((entry) => entry.type === "message" && record(entry.message).role === "user");
    const clean = (said: string) => said.replace(CONTEXT_NOTE, "").trim();
    let next = saved.length - 1;
    for (let index = this.users.length - 1; index >= userIndex; index--) {
      const wanted = clean(this.users[index].text);
      let at = next;
      while (at >= 0 && !clean(messageText(record(saved[at].message).content)).startsWith(wanted)) at--;
      if (index === userIndex && at >= 0) return text(saved[at].id) ?? "";
      if (at >= 0) next = at - 1;
    }
    throw new Error("Pi no longer has this message.");
  }

  private userOf(itemId: string): number {
    const index = this.users.findIndex((user) => user.itemId === itemId || itemId.startsWith(`${user.itemId}.`));
    if (index < 0) throw new Error("Pi cannot do this from here in the conversation.");
    return index;
  }

  /** Pi keeps the old conversation and goes on in a new one that ends before the message. */
  async rewind(itemId: string): Promise<ChatInput> {
    const index = this.userOf(itemId);
    const answer = await this.request({ type: "fork", entryId: await this.entryOf(index) });
    if (answer.cancelled === true) throw new Error("A Pi extension did not allow this.");
    await this.readState();
    const [user] = this.users.splice(index);
    this.context.emit({ type: "patch", patch: { nativeSessionId: this.sessionId } });
    return { text: user.text, ...(user.images ? { images: user.images } : {}), ...(user.files ? { files: user.files } : {}) };
  }

  async fork(itemId?: string): Promise<{ nativeSessionId: string }> {
    const own = this.sessionFile;
    if (!own || !(await this.isSaved())) throw new Error("There is nothing to branch from yet.");
    const from = itemId === undefined ? -1 : this.userOf(itemId);
    const next = from < 0 ? -1 : this.users.findIndex((user, index) => index > from && !user.steered);
    const answer = await this.request(next < 0 ? { type: "clone" } : { type: "fork", entryId: await this.entryOf(next) });
    if (answer.cancelled === true) throw new Error("A Pi extension did not allow this.");
    const { sessionId } = await this.request({ type: "get_state" });
    // Pi moved to the branch; this chat stays with its own conversation.
    const back = await this.request({ type: "switch_session", sessionPath: own });
    await this.readState();
    if (back.cancelled === true || !filled(sessionId)) throw new Error("Pi did not return to this conversation. Reopen the chat.");
    return { nativeSessionId: sessionId as string };
  }

  // ---- Ending ------------------------------------------------------------

  private processExited(code: number | null): void {
    for (const id of [...this.pending.keys()]) this.settle(id, new PiUnansweredError("Pi stopped before it answered."));
    for (const id of [...this.asks.keys()]) this.closeAsk(id);
    this.endTurn("error");
    this.context.exited(this.ending ? { expected: true } : {
      expected: false, message: `Pi stopped unexpectedly${code ? ` (exit code ${code})` : ""}. Reopen the chat to continue.`,
    });
    void this.gate?.remove().catch(() => undefined);
  }

  private async end(): Promise<void> {
    this.ending = true;
    await this.process?.close();
    await this.gate?.remove().catch(() => undefined);
  }

  private async isSaved(): Promise<boolean> {
    const { sessionFile, context: { machine } } = this;
    return sessionFile !== "" && (machine ? await machineHas(machine, sessionFile) : existsSync(sessionFile));
  }

  async close(): Promise<{ nativeSessionId: string | null; settings: ChatSettings }> {
    if (this.process?.running) await this.interrupt(CLOSE_STOP_MS).catch(() => false);
    await this.end();
    // Pi writes the file with its first answer; before that there is nothing to resume.
    // A machine that is gone keeps the conversation: it opens again once it is back.
    return { nativeSessionId: await this.isSaved().catch(() => true) ? this.sessionId : null, settings: this.settings };
  }
}

export const piDriver: ChatDriver = {
  runtime: "pi",
  async unsupported(binary, env, machine) {
    const version = await agentOutput(await agentCommand(binary, ["--version"], PROGRAM), env, machine);
    if (version === null) return "Studio could not start Pi.";
    return versionAtLeast(version, MINIMUM_VERSION) ? null : "This version of Pi is too old for Chat. Update Pi, then try again.";
  },
  open(context: ChatDriverContext): Promise<ChatDriverSession> {
    return new PiSession(context).start();
  },
};

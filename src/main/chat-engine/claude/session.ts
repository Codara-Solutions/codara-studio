// The way the Agent SDK is driven (streaming input, control requests, notes for
// open MCP Apps) follows T3 Code
// (apps/server/src/orchestration-v2/Adapters/ClaudeAdapter.ts), MIT, (c) T3 Tools Inc.
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import type {
  CanUseTool, ElicitationResult, ModelInfo, OnElicitation, Options, PermissionMode, PermissionResult, Query, SDKMessage,
  SDKRateLimitInfo, SDKUserMessage, SlashCommand,
} from "@anthropic-ai/claude-agent-sdk";
import { claudeStartMode } from "@shared/chat-permission-modes";
import type { ChatCapabilities, ChatInput, ChatItem, ChatResponse, ChatSettings, ChatUsage } from "@shared/chat-engine";
import { imageParts } from "@shared/image-marks";
import { cronFiresSoon, nextCronFire } from "../../agent-scheduled-work";
import { DeliveryUncertainError, type ChatDriverContext, type ChatDriverSession, type ChatMcpHost } from "../driver";
import { mcpHost, mcpServers, supportsMcpApps } from "./mcp";
import { ClaudeProcess, claudeExecutable, type SpawnClaude } from "./process";
import { approval, elicitation, plan, question, type Pending } from "./requests";
import { isPermissionMode, limitUsage, modelId, permissionModes, planLimits, reachedLimit, toCommands, toModels, type Limits } from "./settings";
import { Timeline, readHistory, toChatInput, withFiles, withSubagents } from "./timeline";
import { MAX_DIFFED_FILE, contentText, isRecord, text } from "./tools";
import { branchTranscript, readSubagent, readTranscript, subagentEffort, subagentTranscripts, transcriptPath, type Transcript } from "./transcript";
import { machineText } from "../machine";
import { MachineTranscripts } from "./machine-transcripts";

type Content = SDKUserMessage["message"]["content"];
type Frame = SDKMessage & Record<string, unknown>;

const HISTORY_WINDOW = 300;
const HISTORY_PAGE = 100;
const ACCEPT_MS = 30_000;
const STOP_MS = 10_000;
/** The plan's numbers come from the network, so they are not asked for after every turn. */
const LIMITS_EVERY_MS = 5 * 60_000;
// Right after a switch Claude still repeats the last account's numbers for a moment.
const NEW_ACCOUNT_LIMITS_MS = 3_000;
const IMAGE_TYPES = ["image/png", "image/jpeg", "image/gif", "image/webp"];
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
/** What stop, steer and delivery rest on. Claude Code names them when it starts a turn. */
const NEEDED = ["msg_lifecycle_v1", "interrupt_cancel_queued_v1"];

const OLD = "This version of Claude Code is too old for Chat. Update it, then try again.";

interface Sent { content: Content; clientId: string; steered: boolean; hidden: boolean; started: boolean; accepted(): void; refused(error: Error): void }
interface Start { resume?: string; at?: string }
interface Asked { pending: Pending<unknown>; settle(result: unknown): void }

/** Messages for Claude, handed over as soon as its process reads them. */
class Outbox implements AsyncIterable<SDKUserMessage> {
  private readonly waiting: SDKUserMessage[] = [];
  private wake: (() => void) | null = null;
  private closed = false;

  push(message: SDKUserMessage): void {
    this.waiting.push(message);
    this.wake?.();
  }

  close(): void {
    this.closed = true;
    this.wake?.();
  }

  async *[Symbol.asyncIterator](): AsyncGenerator<SDKUserMessage> {
    for (;;) {
      while (this.waiting.length) yield this.waiting.shift()!;
      if (this.closed) return;
      await new Promise<void>((resolve) => { this.wake = resolve; });
      this.wake = null;
    }
  }
}

/** `--append-system-prompt` is overwritten by the SDK's own start message, so it travels in that. */
function splitLaunchArgs(launchArgs: string[]): { args: string[]; append: string } {
  const args: string[] = [];
  const append: string[] = [];
  const flag = "--append-system-prompt";
  for (let index = 0; index < launchArgs.length; index++) {
    const value = launchArgs[index];
    if (value === flag) append.push(launchArgs[++index] ?? "");
    else if (value.startsWith(`${flag}=`)) append.push(value.slice(flag.length + 1));
    else args.push(value);
  }
  return { args, append: append.filter(Boolean).join("\n\n") };
}

/** What the SDK tells Claude itself. This computer's other variables mean nothing on another one. */
const claudeOwn = (env: Record<string, string | undefined>) =>
  Object.fromEntries(Object.entries(env).filter(([name]) => /^CLAUDE_(CODE|AGENT)_/.test(name)));

export class ClaudeSession implements ChatDriverSession {
  private process!: ClaudeProcess;
  private query!: Query;
  private outbox!: Outbox;
  private readonly timeline: Timeline;
  private sessionId: string;
  /** Claude has a message of this session, so its id is worth telling. */
  private told = false;
  private settings: ChatSettings;
  private models: ModelInfo[] = [];
  private slashCommands: SlashCommand[] = [];
  private skills = new Set<string>();
  private terminalOnly = new Set<string>();
  private supports = new Set<string>();
  private usage: ChatUsage = {};
  private title: string | null = null;

  private turnMessage: string | null = null;
  private turnFailed = false;
  private readonly sent = new Map<string, Sent>();
  private readonly asked = new Map<string, Asked>();
  private readonly tasks = new Map<string, string>();
  /** The tool call that started a task, by the task's id, which is how Claude names it when it asks or is asked to stop. */
  private readonly taskCalls = new Map<string, string>();
  private usualMode: string | undefined;
  private wakeups: { id: string; title: string; recurring: boolean; fireAt: number | null; expression: string }[] = [];
  private turnWaiters: (() => void)[] = [];
  private compactError: string | null = null;
  private compactId: string | null = null;
  private planning: PermissionMode | null = null;
  private blockedBy: SDKRateLimitInfo | undefined;
  private limitsAt = 0;
  private accountTimer: NodeJS.Timeout | undefined;
  private listing: Promise<void> | null = null;
  private readonly notes = new Map<string, string>();
  /** Where the conversation was cut back to, while nothing was said since. */
  private rewound: { at: string | null } | null = null;

  /** Started and answering; before that, start() reports what goes wrong. */
  private running = false;
  private ending = false;
  private failed = false;
  private closing: Promise<{ nativeSessionId: string | null; settings: ChatSettings }> | null = null;
  private rewinding: Promise<unknown> | null = null;

  private readonly elsewhere: MachineTranscripts | null;

  constructor(private readonly context: ChatDriverContext, private readonly spawn: SpawnClaude) {
    this.sessionId = context.request.nativeSessionId ?? randomUUID();
    this.settings = { ...context.request.settings };
    this.timeline = new Timeline(context.request.cwd, (event) => context.emit(event), true);
    this.elsewhere = context.machine ? new MachineTranscripts(context.machine) : null;
  }

  // ---- Opening -----------------------------------------------------------

  async open(): Promise<void> {
    const { signal, request } = this.context;
    const abort = () => { void this.endProcess().catch(() => undefined); };
    signal?.addEventListener("abort", abort, { once: true });
    try {
      if (request.nativeSessionId) {
        await this.showHistory(request.nativeSessionId);
        this.tellSession();
      }
      signal?.throwIfAborted();
      await this.start(request.nativeSessionId ? { resume: request.nativeSessionId } : {});
      signal?.throwIfAborted();
      this.publishCatalog();
      if (request.nativeSessionId) void this.refreshContext();
    } catch (error) {
      if (this.process) await this.endProcess();
      await this.elsewhere?.remove();
      throw signal?.aborted ? new Error("The chat was closed.") : error;
    } finally {
      signal?.removeEventListener("abort", abort);
    }
  }

  private async showHistory(sessionId: string): Promise<void> {
    const path = await this.transcript(sessionId);
    if (!path) throw new Error("Claude Code no longer has this conversation. It may have been deleted.");
    const { entries, title } = await readTranscript(path);
    const history = readHistory(entries, this.context.request.cwd);
    const items = await this.withSteps(path, history.items.slice(-HISTORY_WINDOW));
    for (const item of items) this.context.emit({ type: "item", item });
    this.timeline.shown(items);
    this.timeline.continueFrom(history.timeline);
    this.title = title ?? null;
    this.context.emit({ type: "patch", patch: { earlier: history.items.length > HISTORY_WINDOW, ...(title ? { title } : {}) } });
    this.context.historyRead?.();
  }

  private async withSteps(path: string, items: ChatItem[]): Promise<ChatItem[]> {
    const files = await subagentTranscripts(path);
    if (!files.size) return items;
    return withSubagents(items, this.context.request.cwd, async (id) => (files.has(id) ? readSubagent(files.get(id)!) : []));
  }

  private transcript(sessionId = this.sessionId): Promise<string | null> {
    if (this.elsewhere) return this.elsewhere.fetch(sessionId);
    return transcriptPath(this.context.env, this.context.request.cwd, sessionId);
  }

  private async start({ resume, at }: Start): Promise<void> {
    const { query } = await import("@anthropic-ai/claude-agent-sdk");
    this.stillOpen();
    const { machine, request: { cwd } } = this.context;
    const { args, append } = splitLaunchArgs(this.context.launchArgs);
    const executable = claudeExecutable(this.context.binary);
    if (!executable) throw new Error("Chat could not find the Claude Code program behind its npm command. Install Claude Code with its own installer, then try again.");
    const { model, effort, permissionMode, fastMode } = this.settings;
    this.outbox = new Outbox();
    const options: Options = {
      cwd,
      env: this.context.env,
      pathToClaudeCodeExecutable: executable,
      ...(resume ? { resume, ...(at ? { resumeSessionAt: at } : {}) } : { sessionId: this.sessionId }),
      // Anything else replaces the prompt people know from the terminal.
      systemPrompt: { type: "preset", preset: "claude_code", ...(append ? { append } : {}) },
      includePartialMessages: true,
      forwardSubagentText: true,
      ...(model ? { model } : {}),
      ...(effort ? { effort: effort as Options["effort"] } : {}),
      ...(permissionMode && isPermissionMode(permissionMode) ? { permissionMode } : {}),
      // Only makes the mode available; it stays off until the user picks it.
      allowDangerouslySkipPermissions: true,
      extraArgs: { "replay-user-messages": null, "thinking-display": "summarized" },
      canUseTool: this.canUseTool,
      onElicitation: this.onElicitation,
      hooks: { Stop: [{ hooks: [async (input) => {
        const crons = "session_crons" in input ? input.session_crons ?? [] : [];
        this.wakeups = crons.map(({ id, prompt, schedule, recurring }) => ({
          id, title: `Scheduled: ${prompt.slice(0, 80)}`, recurring, expression: schedule,
          // Read once: a one-shot's time that has passed matches again a year later.
          fireAt: recurring ? null : nextCronFire(schedule, Date.now()),
        }));
        return {};
      }] }] },
      spawnClaudeCodeProcess: ({ command, args: given, env }) => {
        const all = [...given, ...args];
        this.process = new ClaudeProcess(machine ? machine.spawn({ file: command, args: all }, { cwd, env: claudeOwn(env) })
          : this.spawn(command, all, { cwd, env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true }));
        return this.process.child as ReturnType<NonNullable<Options["spawnClaudeCodeProcess"]>>;
      },
    };
    this.query = query({ prompt: this.outbox, options });
    const running = this.process;
    const reading = this.read(this.query);
    void running.exited.then(async ({ code }) => {
      // The last frames may still be in the pipe.
      await Promise.race([reading, new Promise((resolve) => setTimeout(resolve, 1_000))]);
      if (running === this.process) this.processGone(code);
    });
    let initial: Awaited<ReturnType<Query["initializationResult"]>> & Record<string, unknown>;
    try {
      initial = await this.query.initializationResult() as typeof initial;
    } catch (error) {
      throw this.startError(error);
    }
    this.models = initial.models;
    this.slashCommands = initial.commands;
    this.addCapabilities(initial.capabilities);
    if (typeof initial.current_permission_mode === "string") {
      this.settings.permissionMode = initial.current_permission_mode;
      if (!permissionMode && !resume) this.usualMode = initial.current_permission_mode;
    }
    if (fastMode) await this.query.applyFlagSettings({ fastMode: true });
    const own = await this.readSettings();
    if (own !== null && !resume && !permissionMode && !args.includes("--permission-mode")) await this.startInAuto(own);
    if (running.gone) throw this.startError(null);
    this.running = true;
  }

  /** Only while nothing else chose a mode. A refusal, such as an administrator's, leaves Claude's own default. */
  private async startInAuto(own: string | undefined): Promise<void> {
    if (this.settings.permissionMode !== "default" || claudeStartMode(this.model?.supportsAutoMode === true, own) !== "auto") return;
    if (!await this.query.setPermissionMode("auto").then(() => true, () => false)) return;
    this.settings.permissionMode = this.usualMode = "auto";
  }

  /** close() ends the process there is; one started after that would keep writing to the session. */
  private stillOpen(): void {
    if (this.closing) throw new Error("The chat was closed.");
  }

  private startError(error: unknown): Error {
    const reason = isRecord(error) || error instanceof Error ? (error as { startupFailureReason?: unknown }).startupFailureReason : undefined;
    if (reason === "resume_target_not_found") return new Error("Claude Code no longer has this conversation. It may have been deleted.");
    const said = this.process.lastError() ?? (error instanceof Error ? error.message.replace(/^Claude Code returned an error result: /, "").slice(0, 300) : "");
    return new Error(`Claude Code could not start.${said ? ` ${said}` : ""}`);
  }

  private addCapabilities(names: unknown): void {
    if (Array.isArray(names)) for (const name of names) if (typeof name === "string") this.supports.add(name);
  }

  // ---- What the chat can do ----------------------------------------------

  get pid(): number | undefined { return this.process.child.pid; }

  get capabilities(): ChatCapabilities {
    return {
      images: true, files: true, steer: true, fork: true, rewind: true, compact: true, modelChange: true,
      fastMode: this.models.some((model) => model.supportsFastMode),
      effortChange: this.models.some((model) => model.supportsEffort),
      permissionModes: permissionModes(this.model, this.usualMode),
      mcpApps: supportsMcpApps(this.supports), stopBackground: true,
    };
  }

  get mcp(): ChatMcpHost | undefined {
    return supportsMcpApps(this.supports) ? this.host : undefined;
  }

  private readonly host = mcpHost((request) => this.control(request));

  private get model(): ModelInfo | undefined { return this.models.find((model) => model.value === this.settings.model); }

  /** Requests the SDK carries but gives no method for. */
  private async control(request: { subtype: string; [key: string]: unknown }): Promise<unknown> {
    if (this.ending || this.failed) throw new Error("Claude Code is not running.");
    const send = Reflect.get(this.query, "request") as (request: unknown) => Promise<{ response?: unknown }>;
    return (await send.call(this.query, request)).response;
  }

  private publishCatalog(): void {
    this.context.emit({ type: "patch", patch: {
      models: toModels(this.models), settings: { ...this.settings }, capabilities: this.capabilities,
      commands: toCommands(this.slashCommands, this.skills, this.terminalOnly), usage: { ...this.usage },
    } });
  }

  private publishUsage(): void {
    this.context.emit({ type: "patch", patch: { usage: { ...this.usage } } });
  }

  private tellSession(): void {
    this.told = true;
    this.context.emit({ type: "patch", patch: { nativeSessionId: this.sessionId } });
  }

  // ---- Settings ----------------------------------------------------------

  /** Resolves to the permission mode the user's own settings start with, if they name one, or null when they could not be read. */
  private async readSettings(): Promise<string | undefined | null> {
    const answer = await this.control({ subtype: "get_settings" }).catch(() => null);
    const applied = isRecord(answer) && isRecord(answer.applied) ? answer.applied : {};
    if (typeof applied.model === "string") this.settings.model = modelId(this.models, applied.model, this.settings.model);
    if (typeof applied.effort === "string") this.settings.effort = applied.effort;
    else if (applied.effort === null) delete this.settings.effort;
    const effective = isRecord(answer) && isRecord(answer.effective) ? answer.effective : {};
    const mode = isRecord(effective.permissions) ? effective.permissions.defaultMode : undefined;
    if (typeof mode === "string") return mode;
    return isRecord(answer) ? undefined : null;
  }

  async configure(wanted: ChatSettings): Promise<void> {
    const { model, effort, fastMode, permissionMode } = wanted;
    try {
      if (model !== undefined && model !== this.settings.model) {
        await this.query.setModel(model);
        this.settings.model = model;
        if (permissionMode === undefined && this.settings.permissionMode === "auto" && this.model?.supportsAutoMode !== true) {
          await this.query.setPermissionMode("default");
          this.modeChanged("default");
        }
      }
      if (effort !== undefined || fastMode !== undefined) {
        await this.query.applyFlagSettings({
          ...(effort === undefined ? {} : { effortLevel: effort as "high" }), ...(fastMode === undefined ? {} : { fastMode }),
        });
        if (fastMode !== undefined) this.settings.fastMode = fastMode;
      }
      if (permissionMode !== undefined) {
        if (!isPermissionMode(permissionMode)) throw new Error("Claude Code has no such permission mode.");
        await this.query.setPermissionMode(permissionMode);
        this.modeChanged(permissionMode);
      }
    } finally {
      await this.readSettings();
      this.context.emit({ type: "patch", patch: { settings: { ...this.settings }, capabilities: this.capabilities } });
    }
  }

  private modeChanged(mode: string): void {
    if (mode === "plan" && this.settings.permissionMode !== "plan" && isPermissionMode(this.settings.permissionMode ?? "")) {
      this.planning = this.settings.permissionMode as PermissionMode;
    }
    this.settings.permissionMode = mode;
  }

  // ---- Sending -----------------------------------------------------------

  send(input: ChatInput, clientId: string): Promise<void> {
    return this.deliver(input, clientId, false);
  }

  async steer(input: ChatInput, clientId: string): Promise<void> {
    if (!this.timeline.turnId) throw new Error("Claude Code has already finished.");
    await this.deliver(input, clientId, true);
  }

  private async deliver(input: ChatInput, clientId: string, steered: boolean): Promise<void> {
    const { content, notes } = this.toContent(input);
    await this.hand(content, { clientId, steered });
    for (const { key, text: note } of notes) this.notes.set(key, note);
  }

  private toContent(input: ChatInput): { content: Content; notes: NonNullable<ChatInput["appContext"]> } {
    const bad = input.images?.find(({ mime }) => !IMAGE_TYPES.includes(mime));
    if (bad) throw new Error(`Claude cannot read ${bad.name}. It takes PNG, JPEG, GIF and WebP pictures.`);
    let words = input.text;
    if (input.skill) {
      const name = `/${input.skill.name}`;
      // Claude runs a skill only when its name opens the message.
      if (words.trim() !== name && !words.startsWith(`${name} `)) words = `${name} ${words.replace(name, "").trim()}`.trim();
    }
    const isCommand = words.startsWith("/");
    words = withFiles(words, input.files);
    // A command's text is read by the command, so the notes wait for the next message.
    const notes = isCommand ? [] : (input.appContext ?? []).filter(({ key, text: note }) => this.notes.get(key) !== note);
    if (!notes.length && !input.images?.length) return { content: words, notes };
    const images = input.images ?? [];
    // Claude Code looks for a command in the last text only, so a command stays in one piece.
    const parts = (isCommand ? null : imageParts(words, images.length)) ?? [...images.keys(), ...(words ? [words] : [])];
    return { notes, content: [
      ...notes.map(({ key, text: note }) => {
        const tag = `external_${key.replace(/[^a-zA-Z0-9_-]/g, "_")}`;
        return { type: "text" as const, text: `<${tag}>${note}</${tag}>` };
      }),
      ...parts.map((part) => {
        if (typeof part === "string") return { type: "text" as const, text: part };
        const { mime, bytes } = images[part];
        return {
          type: "image" as const,
          source: { type: "base64" as const, media_type: mime as "image/png", data: Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64") },
        };
      }),
    ] };
  }

  /** Resolves when Claude confirms that it has the message. */
  private async hand(content: Content, how: { clientId: string; steered?: boolean; hidden?: boolean }): Promise<string> {
    if (this.ending || this.failed) throw new Error("Claude Code is not running.");
    // Claude saves the message under this id, so a reopened chat knows it again.
    const uuid = (UUID.test(how.clientId) && !this.sent.has(how.clientId) ? how.clientId : randomUUID()) as SDKUserMessage["uuid"] & string;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const accepted = new Promise<void>((resolve, reject) => {
      this.sent.set(uuid, { content, clientId: how.clientId, steered: how.steered === true, hidden: how.hidden === true, started: false, accepted: resolve, refused: reject });
      timer = setTimeout(() => reject(new DeliveryUncertainError("Claude Code did not confirm the message.")), ACCEPT_MS);
    });
    this.outbox.push({ type: "user", message: { role: "user", content }, parent_tool_use_id: null, uuid, ...(how.steered ? { priority: "next" } : {}) });
    try {
      await accepted;
    } finally {
      clearTimeout(timer);
    }
    return uuid;
  }

  private messageAccepted(uuid: string, started: boolean): void {
    const sent = this.sent.get(uuid);
    if (!sent) return;
    if (started) sent.started = true;
    if (!this.timeline.turnId) this.startTurn(uuid);
    if (!this.shown.has(uuid)) {
      this.shown.add(uuid);
      this.rewound = null;
      if (!this.told) this.tellSession();
      if (!sent.hidden) this.timeline.user(uuid, sent.content, Date.now(), { clientId: sent.clientId, ...(sent.steered ? { steered: true } : {}) });
    }
    sent.accepted();
  }
  private readonly shown = new Set<string>();

  private messageCancelled(uuid: string): void {
    const sent = this.sent.get(uuid);
    if (!sent || sent.started) return;
    this.sent.delete(uuid);
    sent.refused(new Error("Claude Code did not take the message."));
    if (this.shown.has(uuid) && !sent.hidden) {
      const shown = this.timeline.item(uuid);
      if (shown?.type === "user") this.timeline.put({ ...shown, delivery: "failed" });
      else this.timeline.user(uuid, sent.content, Date.now(), { clientId: sent.clientId, delivery: "failed", ...(sent.steered ? { steered: true } : {}) });
    }
    // Claude never began this turn, so it will not report its end either.
    if (this.turnMessage === uuid) this.endTurn("stopped");
  }

  async stop(): Promise<void> {
    if (!this.timeline.turnId) return;
    this.timeline.stopping = true;
    const ended = this.turnEnd(STOP_MS);
    await this.control({ subtype: "interrupt", cancel_queued: true });
    if (!(await ended)) {
      this.timeline.stopping = false;
      throw new Error("Claude Code has not stopped yet.");
    }
  }

  private turnEnd(ms?: number): Promise<boolean> {
    return new Promise((resolve) => {
      const timer = ms ? setTimeout(() => resolve(false), ms) : undefined;
      this.turnWaiters.push(() => {
        clearTimeout(timer);
        resolve(true);
      });
    });
  }

  async compact(): Promise<void> {
    this.compactError = null;
    const ended = this.turnEnd();
    await this.hand("/compact", { clientId: randomUUID(), hidden: true });
    await ended;
    if (this.compactError) throw new Error(this.compactError);
  }

  // ---- Questions for the user --------------------------------------------

  private readonly canUseTool: CanUseTool = async (name, input, asked) => {
    const at = Date.now();
    const id = asked.requestId ?? randomUUID();
    // A subagent can ask before its call is shown. Its own row then says who asks.
    const asker = this.timeline.item(asked.toolUseID) ? asked.toolUseID : asked.agentID && this.taskCalls.get(asked.agentID);
    const itemId = asker ? { itemId: asker } : {};
    // A background agent asks on its own time; its question outlives the turn.
    const header = { id, at, turnId: asked.agentID ? null : this.timeline.turnId, ...itemId };
    const gone: PermissionResult = { behavior: "deny", message: "The request was withdrawn." };
    if (name === "AskUserQuestion") return this.ask(question(input, header), asked.signal, gone);
    if (name === "ExitPlanMode") {
      const words = text(input.plan) || (await this.textOf(text(input.planFilePath)) ?? "");
      if (words) this.timeline.plan(asked.toolUseID, words, "proposed");
      return this.ask(plan(words || "Claude is ready to start but did not write the plan down.", input, { ...header, itemId: `plan:${asked.toolUseID}` }, this.modesAfterPlan()), asked.signal, gone);
    }
    const edited = text(input.file_path) || text(input.notebook_path);
    const before = this.context.machine && edited ? { text: await this.textOf(edited) } : undefined;
    return this.ask(approval(name, input, asked, header, this.context.request.cwd, this.timeline.servers, before), asked.signal, gone);
  };

  /** Undefined when there is no such file, null when it is too large to show. */
  private async textOf(path: string): Promise<string | null | undefined> {
    const { machine } = this.context;
    if (!path) return undefined;
    return machine ? machineText(machine, path, MAX_DIFFED_FILE) : readFile(path, "utf8").catch(() => undefined);
  }

  private modesAfterPlan(): { id: PermissionMode; label: string }[] {
    const usual = [{ id: "acceptEdits" as const, label: "Approve and accept edits" }, { id: "default" as const, label: "Approve and ask before edits" }];
    if (this.planning === "bypassPermissions") return [{ id: this.planning, label: "Approve and bypass permissions" }, ...usual];
    if (this.planning === "auto") return [{ id: this.planning, label: "Approve and continue in Auto" }, ...usual];
    return this.planning === "default" ? usual.reverse() : usual;
  }

  private readonly onElicitation: OnElicitation = (asked, { signal }) =>
    this.ask<ElicitationResult>(elicitation(asked, { id: randomUUID(), at: Date.now(), turnId: this.timeline.turnId }), signal, { action: "cancel" });

  private ask<Result>(pending: Pending<Result>, signal: AbortSignal, withdrawn: Result): Promise<Result> {
    const { id } = pending.request;
    return new Promise<Result>((resolve) => {
      const settle = (result: Result) => {
        this.asked.delete(id);
        signal.removeEventListener("abort", withdraw);
        resolve(result);
      };
      const withdraw = () => {
        settle(withdrawn);
        this.context.emit({ type: "request-closed", id });
      };
      if (signal.aborted) return resolve(withdrawn);
      signal.addEventListener("abort", withdraw, { once: true });
      this.asked.set(id, { pending, settle: settle as (result: unknown) => void });
      this.context.emit({ type: "request", request: pending.request });
    });
  }

  async respond(requestId: string, response: ChatResponse): Promise<void> {
    const asked = this.asked.get(requestId);
    if (!asked) throw new Error("Claude Code is no longer waiting for this.");
    asked.settle(asked.pending.answer(response));
  }

  // ---- Frames ------------------------------------------------------------

  private async read(query: Query): Promise<void> {
    try {
      for await (const message of query) {
        try {
          this.receive(message as Frame);
        } catch (error) {
          // By kind only: frames carry the conversation.
          this.context.log(`could not show a "${String(message.type)}" message (${error instanceof Error ? error.name : "error"})`);
        }
      }
    } catch {
      // The process ended; processGone() says so.
    }
  }

  private receive(frame: Frame): void {
    const parent = typeof frame.parent_tool_use_id === "string" ? frame.parent_tool_use_id : null;
    switch (frame.type as string) {
      case "command_lifecycle": {
        const uuid = text(frame.command_uuid);
        if (frame.state === "cancelled") this.messageCancelled(uuid);
        else if (frame.state !== "completed") this.messageAccepted(uuid, frame.state === "started");
        return;
      }
      case "stream_event":
        if (!parent) this.ensureTurn();
        if (isRecord(frame.event)) {
          if (!parent && frame.event.type === "message_start") this.retried();
          this.timeline.stream(frame.event, parent);
        }
        return;
      case "assistant": return this.assistant(frame, parent);
      case "user": return this.user(frame, parent);
      case "result": return this.result(frame);
      case "system": return this.system(frame);
      case "rate_limit_event": return this.rateLimit(frame.rate_limit_info as SDKRateLimitInfo);
      case "conversation_reset":
        this.timeline.clear();
        this.told = false;
        this.usage = { ...(this.usage.limits ? { limits: this.usage.limits } : {}) };
        return this.publishUsage();
      default: return;
    }
  }

  private startTurn(message: string | null): void {
    this.turnMessage = message;
    this.turnFailed = false;
    const turnId = `turn:${message ?? randomUUID()}`;
    this.timeline.turnId = turnId;
    this.context.emit({ type: "turn-started", turnId, at: Date.now() });
  }

  /** Claude also starts by itself, when work it left in the background ends. */
  private ensureTurn(): void {
    if (!this.timeline.turnId) this.startTurn(null);
  }

  private assistant(frame: Frame, parent: string | null): void {
    if (!parent) this.ensureTurn();
    const message = frame.message as Parameters<Timeline["assistant"]>[0];
    if (frame.error) return this.apiError(text(frame.error), message, frame, parent);
    this.timeline.assistant(message, Date.now(), parent);
    if (parent) void this.learnEffort(parent, text(frame.agent_id));
    const blocks = Array.isArray(message.content) ? message.content : [];
    if (blocks.some((block) => isRecord(block) && text(block.name).startsWith("mcp__")) && !this.timeline.servers.some((server) => server.tools)) void this.listServers();
  }

  /** Read once for each subagent, as soon as its transcript has an answer. */
  private async learnEffort(callId: string, agentId: string): Promise<void> {
    const id = agentId || [...this.taskCalls].find(([, call]) => call === callId)?.[0];
    if (!id) return;
    if (this.effortsRead.has(callId)) return void this.effortsAgain.add(callId);
    this.effortsRead.add(callId);
    this.effortsAgain.delete(callId);
    // Not worth a copy of the whole conversation for each subagent.
    const path = this.elsewhere ? null : await this.transcript().catch(() => null);
    const effort = path ? await subagentEffort(path, id) : undefined;
    if (effort !== undefined) return this.timeline.workerEffort(callId, effort);
    this.effortsRead.delete(callId);
    // Its last message may have come while the transcript was read.
    if (this.effortsAgain.has(callId)) await this.learnEffort(callId, id);
  }
  private readonly effortsRead = new Set<string>();
  private readonly effortsAgain = new Set<string>();

  private apiError(kind: string, message: { id?: string; content?: unknown }, frame: Frame, parent: string | null): void {
    // Its agent hears of it and goes on: the turn did not fail, and there is nothing to retry.
    if (parent) {
      this.timeline.notice(text(frame.uuid) || message.id || randomUUID(), "error", contentText(message.content) || "Claude could not answer.", Date.now(), { parentId: parent });
      return;
    }
    this.turnFailed = true;
    const params = isRecord(frame.api_error_params) && isRecord(frame.api_error_params.rate_limit_info) ? frame.api_error_params.rate_limit_info : undefined;
    const limit = kind === "rate_limit" ? reachedLimit(params ?? this.blockedBy) : null;
    // The same request would be refused again; only these pass with time.
    const status = Number(frame.api_error_status) || 0;
    const canRetry = kind === "rate_limit" || kind === "overloaded" || kind === "server_error" || (kind === "unknown" && (status < 400 || status >= 500));
    this.timeline.notice(text(frame.uuid) || message.id || randomUUID(), "error", contentText(message.content) || "Claude could not answer.", Date.now(), {
      ...(limit ? { limit } : {}), ...(canRetry ? { canRetry } : {}),
    });
  }

  private user(frame: Frame, parent: string | null): void {
    const uuid = text(frame.uuid);
    const content = (frame.message as { content?: unknown } | undefined)?.content;
    if (frame.isReplay === true) {
      if (this.sent.has(uuid)) return this.messageAccepted(uuid, true);
      return this.timeline.commandOutput(uuid, contentText(content), Date.now());
    }
    if (!Array.isArray(content)) return;
    const results = content.filter((block) => isRecord(block) && block.type === "tool_result");
    for (const block of results) this.timeline.toolResult(block, results.length === 1 ? frame.tool_use_result : undefined, Date.now());
    if (parent) return;
    if (results.length) this.ensureTurn();
  }

  private result(frame: Frame): void {
    this.movedTo(text(frame.session_id));
    const woken = isRecord(frame.origin) && frame.origin.kind === "task-notification";
    // A note about background work that needed no answer.
    if (woken && frame.num_turns === 0 && !frame.result) return;
    if (!this.timeline.turnId) return;
    // Claude finished what it had begun by itself; the user's message comes next.
    if (woken && this.turnMessage && !this.sent.get(this.turnMessage)?.started) return;
    const stopped = this.timeline.stopping || /^aborted/.test(text(frame.terminal_reason));
    const failed = !stopped && (frame.is_error === true || this.turnFailed);
    if (failed && !this.turnFailed) {
      const errors = Array.isArray(frame.errors) ? frame.errors.filter((error): error is string => typeof error === "string" && !error.startsWith("[ede_diagnostic]")) : [];
      this.timeline.notice(text(frame.uuid) || randomUUID(), "error", errors.join("\n") || text(frame.result) || "Claude stopped because of an error.", Date.now(), { canRetry: true });
    }
    this.countUsage(frame.modelUsage);
    this.endTurn(stopped ? "stopped" : failed ? "error" : "done");
    void this.refreshLimits();
  }

  private endTurn(status: "done" | "error" | "stopped"): void {
    const turnId = this.timeline.turnId;
    if (!turnId) return;
    this.retried();
    this.timeline.settle(status === "done" ? "done" : "stopped");
    this.timeline.turnId = null;
    this.timeline.stopping = false;
    this.turnMessage = null;
    this.compactId = null;
    for (const [uuid, sent] of this.sent) if (sent.started) this.sent.delete(uuid);
    this.context.emit({ type: "turn-ended", turnId, status });
    for (const done of this.turnWaiters.splice(0)) done();
  }

  private system(frame: Frame): void {
    switch (frame.subtype as string) {
      case "init": return this.turnInit(frame);
      case "status": {
        if (typeof frame.permissionMode === "string" && frame.permissionMode !== this.settings.permissionMode) {
          this.modeChanged(frame.permissionMode);
          this.context.emit({ type: "patch", patch: { settings: { ...this.settings } } });
        }
        if (frame.status === "compacting") {
          this.ensureTurn();
          this.timeline.compact(this.compactId ??= `compact:${randomUUID()}`, "running", Date.now());
        } else if (frame.compact_result === "failed") {
          this.compactError = text(frame.compact_error) || "Claude Code could not compact the conversation.";
          if (this.compactId) this.timeline.compact(this.compactId, "error", Date.now());
          this.compactId = null;
        }
        return;
      }
      case "compact_boundary": {
        const { pre_tokens: before, post_tokens: after } = isRecord(frame.compact_metadata) ? frame.compact_metadata : {};
        this.timeline.compact(this.compactId ?? text(frame.uuid), "done", Date.now(), before, after);
        this.compactId = null;
        if (typeof after === "number") this.timeline.contextTokens = after;
        return;
      }
      case "api_retry": {
        // It does not say whose request it was. Between turns only a subagent makes any.
        if (!this.timeline.turnId) return;
        const [attempt, most] = [Number(frame.attempt), Number(frame.max_retries)];
        this.timeline.notice(this.retryId ??= `retry:${randomUUID()}`, "warning",
          `Claude did not answer. Trying again${attempt && most ? ` (${attempt} of ${most})` : ""}.`, Date.now());
        return;
      }
      case "background_tasks_changed": {
        const list = Array.isArray(frame.tasks) ? frame.tasks.filter(isRecord) : [];
        this.tasks.clear();
        for (const task of list) if (task.ambient !== true) this.tasks.set(text(task.task_id), text(task.description) || "Background task");
        return;
      }
      case "task_started":
        if (text(frame.task_id) && text(frame.tool_use_id)) {
          this.taskCalls.set(text(frame.task_id), this.timeline.taskStarted(text(frame.task_id), text(frame.tool_use_id), Date.now()));
        }
        return;
      case "task_notification":
        // A subagent with one short answer can end before that answer is saved.
        void this.learnEffort(this.taskCalls.get(text(frame.task_id)) ?? text(frame.tool_use_id), text(frame.task_id));
        this.taskCalls.delete(text(frame.task_id));
        return this.timeline.taskEnded(text(frame.task_id), text(frame.tool_use_id), text(frame.status), text(frame.summary), Date.now());
      case "local_command_output":
        return this.timeline.commandOutput(text(frame.uuid), `<local-command-stdout>${text(frame.content)}</local-command-stdout>`, Date.now());
      case "session_title_changed":
        if (typeof frame.title === "string" && frame.title !== this.title) {
          this.title = frame.title;
          this.context.emit({ type: "patch", patch: { title: frame.title } });
        }
        return;
      case "commands_changed":
        if (Array.isArray(frame.commands)) this.slashCommands = frame.commands as SlashCommand[];
        return this.context.emit({ type: "patch", patch: { commands: toCommands(this.slashCommands, this.skills, this.terminalOnly) } });
      default: return;
    }
  }
  private retryId: string | null = null;

  private retried(): void {
    if (this.retryId) this.timeline.remove([this.retryId]);
    this.retryId = null;
  }

  private turnInit(frame: Frame): void {
    this.movedTo(text(frame.session_id));
    const known = this.supports.size;
    const names = (value: unknown) => new Set(Array.isArray(value) ? value.filter((name): name is string => typeof name === "string") : []);
    this.addCapabilities(frame.capabilities);
    const before = `${[...this.skills]}|${[...this.terminalOnly]}`;
    this.skills = names(frame.skills);
    this.terminalOnly = names(frame.terminal_slash_commands);
    if (typeof frame.fast_mode_state === "string") this.settings.fastMode = frame.fast_mode_state !== "off";
    if (typeof frame.permissionMode === "string") this.modeChanged(frame.permissionMode);
    if (typeof frame.model === "string") this.settings.model = modelId(this.models, frame.model, this.settings.model);
    this.context.emit({ type: "patch", patch: {
      settings: { ...this.settings },
      ...(this.supports.size === known ? {} : { capabilities: this.capabilities }),
      ...(`${[...this.skills]}|${[...this.terminalOnly]}` === before ? {} : { commands: toCommands(this.slashCommands, this.skills, this.terminalOnly) }),
    } });
    if (NEEDED.some((name) => !this.supports.has(name))) this.context.emit({ type: "patch", patch: { state: "failed", error: OLD } });
    if (Array.isArray(frame.mcp_servers) && frame.mcp_servers.length) void this.listServers();
  }

  /** `/clear` continues in a session of its own. */
  private movedTo(sessionId: string): void {
    if (!sessionId || sessionId === this.sessionId) return;
    this.sessionId = sessionId;
    this.tellSession();
  }

  private listServers(): Promise<void> {
    return this.listing ??= mcpServers((request) => this.control(request))
      .then((servers) => this.timeline.setServers(servers), () => undefined)
      .finally(() => { this.listing = null; });
  }

  // ---- Usage -------------------------------------------------------------

  private countUsage(models: unknown): void {
    const all = isRecord(models) ? Object.values(models).filter(isRecord) : [];
    const sum = (name: string) => all.reduce((total, model) => total + (Number(model[name]) || 0), 0);
    if (all.length) {
      this.usage.inputTokens = sum("inputTokens") + sum("cacheReadInputTokens") + sum("cacheCreationInputTokens");
      this.usage.outputTokens = sum("outputTokens");
      const running = this.model?.resolvedModel ?? this.settings.model;
      const main = all.find((model) => model.canonicalModel === running) ?? (all.length === 1 ? all[0] : undefined);
      if (typeof main?.contextWindow === "number") this.usage.contextWindow = main.contextWindow;
    }
    if (this.timeline.contextTokens !== undefined) this.usage.contextTokens = this.timeline.contextTokens;
    this.publishUsage();
  }

  private async refreshContext(): Promise<void> {
    try {
      const { totalTokens, maxTokens } = await this.query.getContextUsage({ detail: "summary" });
      this.usage.contextWindow = maxTokens;
      this.usage.contextTokens = this.timeline.contextTokens ?? totalTokens;
      this.publishUsage();
    } catch {
      // The first answer brings the numbers.
    }
  }

  private rateLimit(info: SDKRateLimitInfo | undefined): void {
    if (!info) return;
    this.blockedBy = info.status === "rejected" ? info : undefined;
    const limit = limitUsage(info);
    if (limit) this.setLimits([limit]);
  }

  private setLimits(limits: Limits): void {
    const labels = new Set(limits.map(({ label }) => label));
    this.usage.limits = [...limits, ...(this.usage.limits ?? []).filter(({ label }) => !labels.has(label))];
    this.publishUsage();
  }

  /** Claude takes the new login with its next request by itself. Only the numbers shown are the old account's. */
  accountsChanged(): void {
    clearTimeout(this.accountTimer);
    this.accountTimer = setTimeout(() => void this.refreshLimits(true), NEW_ACCOUNT_LIMITS_MS);
    this.accountTimer.unref();
  }

  /** Claude asks with the user's own login; Studio only reads the percentages. */
  private async refreshLimits(newAccount = false): Promise<void> {
    if (!newAccount && Date.now() - this.limitsAt < LIMITS_EVERY_MS) return;
    this.limitsAt = Date.now();
    try {
      const { rate_limits: limits } = await this.query.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET({ skipBehaviors: true });
      const shown = planLimits(limits);
      // What the last account had says nothing about this one, a limit it no longer lists included.
      if (newAccount) this.usage.limits = [];
      if (shown.length || newAccount) this.setLimits(shown);
    } catch {
      // An older Claude Code, or no network. The chat works without it.
      if (newAccount) this.limitsAt = 0;
    }
  }

  // ---- Other points of the conversation ----------------------------------

  private async saved(): Promise<{ path: string; transcript: Transcript }> {
    const path = await this.transcript();
    const transcript = path ? await readTranscript(path) : null;
    if (!path || !transcript?.entries.length) throw new Error("Claude Code has not saved this conversation yet.");
    return { path, transcript };
  }

  async earlier(beforeItemId: string): Promise<{ items: ChatItem[]; earlier: boolean }> {
    const { path, transcript } = await this.saved();
    const { items } = readHistory(transcript.entries, this.context.request.cwd);
    const index = items.findIndex((item) => item.id === beforeItemId);
    if (index < 0) throw new Error("Earlier messages could not be found.");
    const from = Math.max(0, index - HISTORY_PAGE);
    const page = await this.withSteps(path, items.slice(from, index));
    this.timeline.shown(page);
    return { items: page, earlier: from > 0 };
  }

  /**
   * Claude continues from an earlier row when it starts, so a rewind is a
   * restart. Files stay as they are: only the conversation goes back.
   */
  rewind(itemId: string): Promise<ChatInput> {
    const work = this.goBack(itemId);
    this.rewinding = work.catch(() => undefined);
    return work;
  }

  private async goBack(itemId: string): Promise<ChatInput> {
    const { path, transcript } = await this.saved();
    const { entries } = transcript;
    const index = entries.findIndex((entry) => entry.uuid === itemId || entry.attachment?.source_uuid === itemId);
    const entry = entries[index];
    if (!entry) throw new Error("Claude Code no longer has that message.");
    if (this.tasks.size) throw new Error(`Still running: ${[...this.tasks.values()].join(", ")}. Going back would stop it.`);
    const before = entries.slice(0, index);
    const at = before.some((row) => row.type === "assistant") ? entry.parentUuid ?? entry.logicalParentUuid ?? null : null;
    // Claude reads a long conversation from its last summary on, and refuses to
    // continue from a row before it. A copy that ends at that row has no such summary.
    const copied = at && entries.slice(index).some((row) => row.subtype === "compact_boundary") ? await this.branch(path, transcript, at, true) : null;
    await this.endProcess();
    this.stillOpen();
    const previous = this.sessionId;
    this.sessionId = copied ?? (at ? previous : randomUUID());
    this.ending = false;
    try {
      await this.start(copied ? { resume: copied } : at ? { resume: previous, at } : {});
    } catch (error) {
      this.sessionId = previous;
      await this.startAgain();
      throw error;
    }
    const history = readHistory(before, this.context.request.cwd);
    this.timeline.continueFrom(history.timeline);
    this.notes.clear();
    this.rewound = copied ? null : { at };
    if (copied) this.tellSession();
    else if (!at) this.told = false;
    this.usage = { ...(this.usage.contextWindow ? { contextWindow: this.usage.contextWindow } : {}), ...(this.usage.limits ? { limits: this.usage.limits } : {}) };
    if (history.timeline.contextTokens !== undefined) this.usage.contextTokens = history.timeline.contextTokens;
    this.publishCatalog();
    return toChatInput(entry.message?.content ?? entry.attachment?.prompt);
  }

  /** The conversation as it was, after going back in it failed. */
  private async startAgain(): Promise<void> {
    if (this.closing) return;
    try {
      await this.endProcess();
      this.stillOpen();
      this.ending = false;
      await this.start({ resume: this.sessionId, ...(this.rewound?.at ? { at: this.rewound.at } : {}) });
    } catch (error) {
      if (!this.closing) this.fail(error instanceof Error ? error.message : "Claude Code could not start again.");
    }
  }

  async fork(itemId?: string): Promise<{ nativeSessionId: string }> {
    const { path, transcript } = await this.saved();
    let last = this.rewound?.at ?? undefined;
    if (itemId) {
      const { items, turnEnds } = readHistory(transcript.entries, this.context.request.cwd);
      const turnId = items.find((item) => item.id === itemId)?.turnId;
      last = turnId ? turnEnds.get(turnId) : undefined;
      if (!last) throw new Error("Claude Code cannot copy the conversation from here.");
    }
    return { nativeSessionId: await this.branch(path, transcript, last) };
  }

  private async branch(path: string, { entries }: Transcript, last?: string, sameIds = false): Promise<string> {
    // The copy has to end on a message; a rewind may point at a note after it.
    const upTo = last ? entries.slice(0, entries.findIndex((entry) => entry.uuid === last) + 1).reverse().find((entry) => entry.message)?.uuid : undefined;
    const id = await branchTranscript(path, this.sessionId, upTo, sameIds);
    await this.elsewhere?.store(path, id);
    return id;
  }

  // ---- Ending ------------------------------------------------------------

  /** Claude reports the end of each task itself, and with it the state of its row. */
  background(): { id: string; title: string }[] {
    return [...[...this.tasks].map(([id, title]) => ({ id, title })), ...this.wakeups.map(({ id, title }) => ({ id, title }))];
  }

  wakesSoon(now: number): boolean {
    return this.wakeups.some((wakeup) => cronFiresSoon(wakeup, now));
  }

  /** Scheduled wake-ups are not work that runs, and Claude offers no way to cancel one from outside. */
  async stopBackground(itemIds?: string[]): Promise<void> {
    const wanted = [...this.tasks.keys()].filter((task) => !itemIds || itemIds.includes(this.taskCalls.get(task) ?? ""));
    if (!wanted.length && itemIds?.length) throw new Error("That is no longer running.");
    await Promise.all(wanted.map((task) => this.query.stopTask(task)));
  }

  private async endProcess(): Promise<void> {
    this.ending = true;
    this.running = false;
    await this.process.end(() => {
      this.outbox.close();
      this.query.close();
    });
    this.release(new DeliveryUncertainError("Claude Code closed before it confirmed the message."));
    this.tasks.clear();
    this.taskCalls.clear();
    this.wakeups = [];
  }

  /** Nobody will answer these any more. */
  private release(error: Error): void {
    for (const sent of this.sent.values()) sent.refused(error);
    this.sent.clear();
    for (const [id] of this.asked) this.context.emit({ type: "request-closed", id });
    this.asked.clear();
    for (const done of this.turnWaiters.splice(0)) done();
  }

  private processGone(code: number | null): void {
    if (!this.running || this.ending || this.failed) return;
    const said = this.process.lastError();
    this.fail(`Claude Code stopped unexpectedly${code ? ` (exit code ${code})` : ""}.${said ? ` ${said}` : ""} Reopen the chat to continue.`);
  }

  private fail(message: string): void {
    this.failed = true;
    this.compactError ??= message;
    this.timeline.settle("stopped", true);
    this.release(new DeliveryUncertainError(message));
    void this.elsewhere?.remove();
    this.context.exited({ expected: false, message });
  }

  close(): Promise<{ nativeSessionId: string | null; settings: ChatSettings }> {
    this.closing ??= this.finish().catch((error) => {
      // Something is still alive, so the session is not free. It can be tried again.
      this.closing = null;
      throw error;
    });
    return this.closing;
  }

  private async finish(): Promise<{ nativeSessionId: string | null; settings: ChatSettings }> {
    await this.endProcess();
    await this.rewinding;
    // A machine that is gone keeps the conversation: it opens again once it is back.
    const nativeSessionId = await this.resumable().catch((error) => {
      if (!this.context.machine) throw error;
      return this.sessionId;
    });
    await this.elsewhere?.remove();
    if (!this.failed) this.context.exited({ expected: true });
    return { nativeSessionId, settings: { ...this.settings } };
  }

  /** The session `claude --resume` can open, or null when nothing was said. */
  private async resumable(): Promise<string | null> {
    const path = await this.transcript();
    if (!path) return null;
    const transcript = await readTranscript(path);
    if (!transcript.entries.some((entry) => entry.message && !entry.isMeta)) return null;
    if (!this.rewound?.at) return this.sessionId;
    // Claude would open the newest message, which the user took back.
    return this.branch(path, transcript, this.rewound.at).catch(() => {
      this.context.log("could not save the rewound conversation");
      return this.sessionId;
    });
  }
}

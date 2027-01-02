import type { ChatDelivery, ChatEvent, ChatImage, ChatInput, ChatItem, ChatStatus } from "@shared/chat-engine";
import { joinImagePart } from "@shared/image-marks";
import { drawsPage } from "../drawing";
import { reachedLimit } from "./settings";
import {
  contentText, describeTool, failureStatus, isRecord, isSubagentTool, isTodoTool, text, toolOutcome, type McpServer, type ToolItem,
} from "./tools";
import { effortOf, isAnswer, isModel, type TranscriptEntry } from "./transcript";

type TodoItem = Extract<ChatItem, { type: "todo" }>;
type TodoStep = TodoItem["steps"][number];
type Message = NonNullable<TranscriptEntry["message"]>;
type Block = Record<string, unknown> & { type?: string };

const NOTE = /^<external_[^>]+>[\s\S]*<\/external_[^>]+>$/;
const FILE_LINE = /^@(?:"([^"]+)"|(\S+))$/;
const FILES_AT_END = /(?:^|\n\n)((?:@(?:"[^"\n]+"|\S+)(?:\n|$))+)$/;

/** The composer's text and paths as one prompt. Claude reads `@path` itself. */
export function withFiles(words: string, files: string[] | undefined): string {
  if (!files?.length) return words;
  const list = files.map((path) => (/\s/.test(path) ? `@"${path}"` : `@${path}`)).join("\n");
  return words ? `${words}\n\n${list}` : list;
}

/** A saved user message as the composer had it, or null for what the user did not write. */
export function writtenByUser(content: unknown): { text: string; files: string[]; images: { name: string; mime: string; data: string }[] } | null {
  const blocks: Block[] = typeof content === "string" ? [{ type: "text", text: content }] : Array.isArray(content) ? content : [];
  let words = "";
  let afterImage = false;
  const images: { name: string; mime: string; data: string }[] = [];
  for (const block of blocks) {
    if (block?.type === "text" && !NOTE.test(text(block.text))) words = joinImagePart(words, text(block.text), afterImage, images.length);
    afterImage = block?.type === "image";
    if (block?.type === "image" && isRecord(block.source)) {
      images.push({ name: `Image ${images.length + 1}`, mime: text(block.source.media_type) || "image/png", data: text(block.source.data) });
    }
  }
  let written = words.trim();
  const command = /^<command-(?:name|message)>/.test(written) ? /<command-name>([\s\S]*?)<\/command-name>/.exec(written)?.[1].trim() : undefined;
  if (command) written = `${command.startsWith("/") ? "" : "/"}${command} ${/<command-args>([\s\S]*?)<\/command-args>/.exec(written)?.[1] ?? ""}`.trim();
  else if (/^(<(task-notification|local-command-|system-reminder|bash-)|\[Request interrupted by user)/.test(written)) return null;
  const files: string[] = [];
  const listed = FILES_AT_END.exec(written);
  if (listed) {
    for (const line of listed[1].trim().split("\n")) {
      const match = FILE_LINE.exec(line);
      if (match) files.push(match[1] ?? match[2]);
    }
    written = written.slice(0, listed.index).trim();
  }
  return written || images.length || files.length ? { text: written, files, images } : null;
}

export function toChatInput(content: unknown): ChatInput {
  const written = writtenByUser(content);
  const images = written?.images.filter((image) => image.data) ?? [];
  return {
    text: written?.text ?? "",
    ...(images.length ? { images: images.map(({ name, mime, data }) => ({ name, mime, bytes: new Uint8Array(Buffer.from(data, "base64")) })) } : {}),
    ...(written?.files.length ? { files: written.files } : {}),
  };
}

const tag = (words: string, name: string) => new RegExp(`<${name}>([\\s\\S]*?)</${name}>`).exec(words)?.[1].trim();

/** Claude Code's own messages carry a name in angle brackets instead of a model. */
interface Call { name: string; input: Record<string, unknown>; background: boolean }

/** Streamed blocks get the id the finished message, and later the transcript, will give them. */
interface Draft { messageId: string; started: Map<string, number>; finished: Map<string, number>; open: Map<number, string> }

/**
 * Turns Claude's messages into items. Live frames and saved rows go through
 * the same methods and get the same ids, so a resumed chat matches itself.
 */
export class Timeline {
  turnId: string | null = null;
  servers: McpServer[] = [];
  /** Usage of the newest main-thread answer: what the context holds now. */
  contextTokens: number | undefined;
  private readonly items = new Map<string, ChatItem>();
  /** Every row the chat was given, for the day the conversation is cleared. */
  private readonly given = new Set<string>();
  private readonly calls = new Map<string, Call>();
  private readonly drafts = new Map<string, Draft>();
  /** The call whose page is being written, and its block in the message. */
  private drawing: { index: number; id: string } | null = null;
  /** Ends of background work that came before the result saying it was in the background. */
  private readonly early = new Map<string, { status: string; report: string; at: number }>();
  private tasks: (TodoStep & { id: string })[] = [];
  /** The row of each subagent, also once it ended: a message from the agent sets it to work again. */
  private readonly agents = new Map<string, ToolItem>();
  /** The call that first started an agent, by the agent's id. Its steps always name that call. */
  private readonly agentCalls = new Map<string, string>();
  /** The user pressed stop, so what Claude calls rejected was not declined. */
  stopping = false;

  constructor(private readonly cwd: string, private readonly emit: (event: ChatEvent) => void, private readonly live: boolean) {}

  item(id: string): ChatItem | undefined { return this.items.get(id); }

  /** Saved rows the chat shows. */
  shown(items: ChatItem[]): void {
    for (const item of items) this.given.add(item.id);
  }

  /** Goes on from where the saved rows end. */
  continueFrom(history: Timeline): void {
    this.tasks = history.tasks;
    for (const [id, item] of history.agents) this.agents.set(id, item);
    for (const [id, callId] of history.agentCalls) this.agentCalls.set(id, callId);
    this.contextTokens = history.contextTokens;
  }

  put(item: ChatItem): void {
    this.items.set(item.id, item);
    this.given.add(item.id);
    if (item.type === "tool" && item.kind === "subagent") this.agents.set(item.id, item);
    this.emit({ type: "item", item });
  }

  remove(ids: string[]): void {
    for (const id of ids) {
      this.items.delete(id);
      this.given.delete(id);
      this.agents.delete(id);
    }
    if (ids.length) this.emit({ type: "remove-items", ids });
  }

  clear(): void {
    this.remove([...this.given]);
    this.calls.clear();
    this.early.clear();
    this.drafts.clear();
    this.agentCalls.clear();
    this.tasks = [];
    this.contextTokens = undefined;
  }

  private base(id: string, at: number, parentId?: string | null) {
    return { id, turnId: this.turnId, at, ...(parentId ? { parentId } : {}) };
  }

  // ---- User --------------------------------------------------------------

  user(id: string, content: unknown, at: number, extra: { clientId?: string; steered?: boolean; delivery?: ChatDelivery } = {}): boolean {
    const written = writtenByUser(content);
    if (!written) return false;
    const images: ChatImage[] = written.images.map(({ name, mime, data }, index) => ({
      id: `${id}:${index}`, name, mime, ...(data ? { url: `data:${mime};base64,${data}` } : {}),
    }));
    this.put({
      ...this.base(id, at), type: "user", text: written.text, delivery: "accepted", ...extra,
      ...(images.length ? { images } : {}), ...(written.files.length ? { files: written.files } : {}),
    });
    return true;
  }

  // ---- Assistant ---------------------------------------------------------

  private draft(parentId: string, messageId: string): Draft {
    let draft = this.drafts.get(parentId);
    if (draft?.messageId !== messageId) {
      // A retried request starts over with a new message; the first try never finished.
      if (draft) this.remove([...draft.open.values()].filter((id) => this.items.has(id)));
      draft = { messageId, started: new Map(), finished: new Map(), open: new Map() };
      this.drafts.set(parentId, draft);
    }
    return draft;
  }

  private nextId(draft: Draft, count: Map<string, number>, type: string): string {
    const index = count.get(type) ?? 0;
    count.set(type, index + 1);
    return `${draft.messageId}:${type}${index}`;
  }

  stream(event: Record<string, unknown>, parentId: string | null): void {
    const key = parentId ?? "";
    if (event.type === "message_start") {
      const message = event.message as Message;
      if (message?.id) this.draft(key, message.id);
      return;
    }
    const draft = this.drafts.get(key);
    const index = event.index as number;
    if (!draft) return;
    if (event.type === "content_block_start" && isRecord(event.content_block)) {
      const block = event.content_block;
      if (block.type === "text" || block.type === "thinking") draft.open.set(index, this.nextId(draft, draft.started, block.type));
      else if (block.type === "tool_use") {
        this.toolCall(block, Date.now(), parentId);
        if (!parentId) this.drawing = drawsPage(block.name) ? { index, id: text(block.id) } : null;
      }
      return;
    }
    if (event.type === "message_delta" && !parentId) this.countContext(event.usage);
    if (event.type !== "content_block_delta" || !isRecord(event.delta)) return;
    if (!parentId && this.drawing?.index === index && text(event.delta.partial_json)) {
      this.emit({ type: "drawing", itemId: this.drawing.id, json: text(event.delta.partial_json) });
      return;
    }
    const added = text(event.delta.text) || text(event.delta.thinking);
    const id = draft.open.get(index);
    if (!added || !id) return;
    const item = this.items.get(id);
    if (!item) {
      this.put({ ...this.base(id, Date.now(), parentId), type: id.includes(":thinking") ? "reasoning" : "assistant", text: added, streaming: true });
      return;
    }
    if (item.type !== "assistant" && item.type !== "reasoning") return;
    this.items.set(id, { ...item, text: item.text + added });
    this.emit({ type: "delta", itemId: id, text: added });
  }

  assistant(message: Message, at: number, parentId: string | null): void {
    const draft = this.draft(parentId ?? "", message.id ?? "");
    const blocks: Block[] = Array.isArray(message.content) ? message.content : [];
    for (const block of blocks) {
      if (block.type === "tool_use") this.toolCall(block, at, parentId);
      if (block.type !== "text" && block.type !== "thinking") continue;
      const id = this.nextId(draft, draft.finished, block.type);
      for (const [index, open] of draft.open) if (open === id) draft.open.delete(index);
      const words = text(block.text) || text(block.thinking);
      const shown = this.items.get(id);
      if (words.trim()) {
        this.put({ ...this.base(id, shown?.at ?? at, parentId), type: block.type === "text" ? "assistant" : "reasoning", text: words, streaming: false });
      } else if (shown?.type === "reasoning" && shown.streaming) this.put({ ...shown, streaming: false });
      else if (shown) this.remove([id]);
    }
    if (!parentId) this.countContext(message.usage);
    else this.workerModel(parentId, message.model);
  }

  /** The call may name no model, or only an alias; the subagent's own answers name the real one. */
  private workerModel(callId: string, model: unknown): void {
    const item = this.items.get(callId);
    if (item?.type !== "tool" || item.kind !== "subagent" || !isModel(model) || item.agent?.model === model) return;
    this.put({ ...item, agent: { runtime: "claude", ...item.agent, model } });
  }

  /** Its transcript names the effort; live messages do not. */
  workerEffort(callId: string, effort: string | null): void {
    // It may have ended by the time its transcript is read.
    const item = this.agents.get(callId);
    if (!item || (item.agent?.effort ?? null) === effort) return;
    this.put({ ...item, agent: withEffort(item.agent, effort) });
  }

  /** A live message says at its start what it read, and only at its end what it wrote. */
  private countContext(usage: unknown): void {
    if (!isRecord(usage)) return;
    const read = ["input_tokens", "cache_read_input_tokens", "cache_creation_input_tokens"].reduce((sum, name) => sum + (Number(usage[name]) || 0), 0);
    if (read) this.contextRead = read;
    if (this.contextRead) this.contextTokens = this.contextRead + (Number(usage.output_tokens) || 0);
  }
  private contextRead = 0;

  // ---- Tools -------------------------------------------------------------

  private toolCall(block: Block, at: number, parentId: string | null): void {
    const id = text(block.id);
    const name = text(block.name);
    if (!id || !name) return;
    const input = isRecord(block.input) ? block.input : {};
    this.calls.set(id, { name, input, background: false });
    // Claude looking up its own tools is not work on the task.
    if (isTodoTool(name) || name === "ToolSearch") return;
    if (name === "ExitPlanMode") {
      if (text(input.plan)) this.plan(id, text(input.plan), "proposed", at);
      return;
    }
    const shown = this.items.get(id);
    if (shown?.type === "tool" && shown.status !== "running") return;
    this.put({ ...this.base(id, shown?.at ?? at, parentId), type: "tool", ...describeTool(name, input, this.servers), status: "running" });
  }

  plan(callId: string, words: string, state: "proposed" | "accepted" | "rejected", at = Date.now()): void {
    const id = `plan:${callId}`;
    const shown = this.items.get(id);
    this.put({ ...this.base(id, shown?.at ?? at), type: "plan", text: words, streaming: false, state });
  }

  toolResult(block: Block, structured: unknown, at: number): void {
    const id = text(block.tool_use_id);
    const call = this.calls.get(id);
    if (!call) return;
    const isError = block.is_error === true;
    // Live, Claude says itself when an agent starts, and by now it may have ended.
    if (!this.live && isRecord(structured)) {
      const agent = text(structured.resumedAgentId) || (isSubagentTool(call.name) ? text(structured.agentId) : "");
      if (agent) this.taskStarted(agent, id, at);
    }
    if (isTodoTool(call.name)) {
      if (!isError) this.todo(call, structured, at);
      return;
    }
    if (call.name === "ExitPlanMode") {
      const plan = this.items.get(`plan:${id}`);
      if (plan?.type === "plan") this.plan(id, plan.text, isError ? "rejected" : "accepted");
      return;
    }
    const item = this.items.get(id);
    if (item?.type !== "tool") return;
    const { result, background, ...outcome } = toolOutcome(call.name, call.input, block.content, structured, isError, this.cwd);
    if (outcome.agent) outcome.agent = { ...item.agent, ...outcome.agent };
    if (background) {
      call.background = true;
      this.put({ ...item, ...outcome, background: true });
      const early = this.early.get(id);
      this.early.delete(id);
      if (early) this.callEnded(id, early.status, early.report, early.at);
      return;
    }
    const failed = isError ? (this.stopping ? "stopped" : failureStatus(block.content)) : null;
    // What Claude is told about a refusal is not something the tool said.
    if (failed === "stopped" || failed === "declined") delete outcome.output;
    this.put({
      ...item, ...outcome, status: failed ?? "done", endedAt: at,
      ...(item.mcp && result !== undefined ? { mcp: { ...item.mcp, result } } : {}),
    });
  }

  /** The server list arrives after a call was shown. */
  setServers(servers: McpServer[]): void {
    this.servers = servers;
    for (const [id, call] of this.calls) {
      const item = this.items.get(id);
      if (item?.type !== "tool" || !item.mcp || item.mcp.resourceUri) continue;
      const { title, detail, mcp } = describeTool(call.name, call.input, servers);
      if (!mcp || (!mcp.resourceUri && mcp.server === item.mcp.server && mcp.tool === item.mcp.tool)) continue;
      this.put({ ...item, title, detail, mcp: { ...item.mcp, ...mcp } });
    }
  }

  /** Returns the call whose row shows the task. A subagent that is told to go on names the call that told it, but its row is the one it began with. */
  taskStarted(taskId: string, callId: string, at: number): string {
    const first = this.agentCalls.get(taskId);
    if (!first) this.agentCalls.set(taskId, callId);
    const row = first && first !== callId ? this.agents.get(first) : undefined;
    if (!row || row.status === "running") return first ?? callId;
    const { output: _output, endedAt: _endedAt, ...rest } = row;
    this.calls.set(row.id, { name: "Agent", input: {}, background: true });
    this.put({ ...rest, status: "running", background: true, resumedAt: at });
    return row.id;
  }

  /** The end of work that outlived its call: a background command or subagent. */
  taskEnded(taskId: string, startedBy: string, status: string, report: string, at: number): void {
    this.callEnded(this.agentCalls.get(taskId) ?? startedBy, status, report, at);
  }

  private callEnded(callId: string, status: string, report: string, at: number): void {
    const item = this.items.get(callId);
    const call = this.calls.get(callId);
    if (item?.type !== "tool" || !call || item.status !== "running") return;
    if (!call.background) {
      this.early.set(callId, { status, report, at });
      return;
    }
    const ended: ChatStatus = status === "completed" ? "done" : status === "stopped" || status === "killed" ? "stopped" : "error";
    const exit = isSubagentTool(call.name) ? null : /\(exit code (\d+)\)/.exec(report);
    call.background = false;
    this.put({ ...item, status: ended, endedAt: at, ...(report ? { output: report } : {}), ...(exit ? { exitCode: Number(exit[1]) } : {}) });
  }

  private todo(call: Call, structured: unknown, at: number): void {
    const { input } = call;
    const status = (value: unknown): TodoStep["status"] => (value === "completed" ? "done" : value === "in_progress" ? "running" : "pending");
    if (call.name === "TodoWrite") {
      const todos = Array.isArray(input.todos) ? input.todos.filter(isRecord) : [];
      this.tasks = todos.map((todo, index) => ({ id: String(index), text: text(todo.content), status: status(todo.status) }));
    } else if (call.name === "TaskCreate") {
      const task = isRecord(structured) && isRecord(structured.task) ? structured.task : {};
      // A finished list makes way for the next one.
      if (this.tasks.every((entry) => entry.status === "done")) this.tasks = [];
      this.tasks.push({ id: String(task.id ?? this.tasks.length + 1), text: text(input.subject), status: "pending" });
    } else if (call.name === "TaskUpdate") {
      const id = String(input.taskId);
      this.tasks = input.status === "deleted" ? this.tasks.filter((task) => task.id !== id) : this.tasks.map((task) => (task.id !== id ? task : {
        id, text: text(input.subject) || task.text, status: input.status === undefined ? task.status : status(input.status),
      }));
    } else return;
    const id = `todo:${this.turnId ?? "start"}`;
    this.put({ ...this.base(id, this.items.get(id)?.at ?? at), type: "todo", steps: this.tasks.map(({ text: words, status: state }) => ({ text: words, status: state })) });
  }

  // ---- Ends --------------------------------------------------------------

  notice(id: string, level: "info" | "warning" | "error", words: string, at: number, extra: { parentId?: string; canRetry?: boolean; limit?: { label: string; resetsAt?: number } } = {}): void {
    this.put({ ...this.base(id, at), type: "notice", level, text: words, ...extra });
  }

  compact(id: string, status: "running" | "done" | "error", at: number, before?: unknown, after?: unknown): void {
    this.put({
      ...this.base(id, this.items.get(id)?.at ?? at), type: "compact", status,
      ...(typeof before === "number" ? { tokensBefore: before } : {}), ...(typeof after === "number" ? { tokensAfter: after } : {}),
    });
  }

  /** Nothing may keep spinning once its turn, or its process, is over. */
  settle(status: "done" | "stopped", background = false): void {
    for (const item of [...this.items.values()]) {
      if ("streaming" in item && item.streaming) this.put({ ...item, streaming: false });
      else if (item.type === "tool" && item.status === "running" && (background || !this.inBackground(item))) {
        // Nothing saved says when a cut-off step ended.
        this.put({ ...item, status, ...(this.live ? { endedAt: Date.now() } : {}) });
      } else if (item.type === "compact" && item.status === "running") this.put({ ...item, status: status === "done" ? "done" : "error" });
    }
    if (!this.live) return this.drafts.clear();
    // Finished rows are the engine's now; only work that can still change is kept.
    for (const [id, item] of this.items) if (item.type !== "tool" || item.status !== "running") this.items.delete(id);
    for (const id of this.calls.keys()) if (!this.items.has(id)) this.calls.delete(id);
    // A subagent that goes on may be in the middle of a message.
    for (const id of this.drafts.keys()) if (!this.items.has(id)) this.drafts.delete(id);
    for (const id of this.early.keys()) if (!this.items.has(id)) this.early.delete(id);
  }

  private inBackground(item: ToolItem): boolean {
    if (this.calls.get(item.id)?.background) return true;
    const parent = item.parentId ? this.items.get(item.parentId) : undefined;
    return parent?.type === "tool" && parent.status === "running" && this.inBackground(parent);
  }

  // ---- Saved rows --------------------------------------------------------

  entry(entry: TranscriptEntry, parentId: string | null = null): void {
    const at = Date.parse(entry.timestamp ?? "") || 0;
    const content = entry.message?.content;
    if (entry.type === "attachment") {
      const { type, prompt, source_uuid: id, commandMode } = entry.attachment ?? {};
      if (type === "queued_command" && commandMode === "prompt" && !parentId) this.user(id ?? entry.uuid, prompt, at, { clientId: id, steered: true });
      else if (type === "queued_command") this.taskNote(contentText(prompt), at);
      return;
    }
    if (entry.type === "system") {
      if (entry.subtype === "compact_boundary") this.compact(entry.uuid, "done", at, entry.compactMetadata?.preTokens, entry.compactMetadata?.postTokens);
      if (entry.subtype === "local_command") this.commandOutput(entry.uuid, text(entry.content), at);
      return;
    }
    if (entry.type === "assistant") {
      if (entry.isApiErrorMessage) {
        const limit = !parentId && entry.error === "rate_limit" ? reachedLimit(entry.apiErrorParams?.rate_limit_info) : null;
        this.notice(entry.uuid, "error", contentText(content), at, { ...(parentId ? { parentId } : {}), ...(limit ? { limit } : {}) });
      }
      else if (entry.message) this.assistant(entry.message, at, parentId);
      return;
    }
    if (entry.type !== "user" || entry.isMeta || entry.isCompactSummary || entry.isVisibleInTranscriptOnly) return;
    if (Array.isArray(content) && content.some((block: Block) => block?.type === "tool_result")) {
      for (const block of content as Block[]) if (block.type === "tool_result") this.toolResult(block, entry.toolUseResult, at);
      return;
    }
    if (parentId) return;
    const words = contentText(content);
    if (words.startsWith("<task-notification>")) {
      this.turnId = `turn:${entry.uuid}`;
      this.taskNote(words, at);
      return;
    }
    if (words.startsWith("[Request interrupted by user")) return this.interrupted();
    if (words.startsWith("<local-command-std")) return this.commandOutput(entry.uuid, words, at);
    const previous = this.turnId;
    this.turnId = `turn:${entry.uuid}`;
    if (/<command-name>\/compact<\/command-name>/.test(words) || !this.user(entry.uuid, content, at, { clientId: entry.uuid })) this.turnId = previous;
  }

  /** What a command that needs no model printed. */
  commandOutput(id: string, words: string, at: number): void {
    // The colours are for a terminal.
    const output = (tag(words, "local-command-stdout") || tag(words, "local-command-stderr") || "").replace(/\u001b\[[0-9;]*m/g, "").trim();
    // The compaction has a row of its own.
    if (output && !output.startsWith("Compacted")) this.put({ ...this.base(id, at), type: "assistant", text: output, streaming: false });
  }

  private taskNote(words: string, at: number): void {
    const id = tag(words, "tool-use-id");
    if (id) this.taskEnded(tag(words, "task-id") ?? "", id, tag(words, "status") ?? "completed", tag(words, "result") ?? tag(words, "summary") ?? "", at);
  }

  // Saved the same way as a tool the user declined; only this note tells them apart.
  private interrupted(): void {
    for (const item of [...this.items.values()].reverse()) {
      if (item.turnId !== this.turnId) break;
      if (item.type === "tool" && item.status === "declined") this.put({ ...item, status: "stopped" });
    }
  }
}

function withEffort(agent: ToolItem["agent"], effort: string | null): ToolItem["agent"] {
  const { effort: _asked, ...rest } = agent ?? {};
  return { runtime: "claude", ...rest, ...(effort ? { effort } : {}) };
}

/** The steps of one subagent, for the row of the call that started it. */
function subagentItems(parent: ToolItem, steps: TranscriptEntry[], cwd: string): ChatItem[] {
  const items = new Map<string, ChatItem>();
  const timeline = new Timeline(cwd, (event) => { if (event.type === "item") items.set(event.item.id, event.item); }, false);
  timeline.turnId = parent.turnId;
  for (const step of steps) timeline.entry(step, parent.id);
  timeline.settle("stopped", true);
  return [...items.values()];
}

const MAX_AGENT_DEPTH = 8;

/** Adds the subagents' own steps, and those of theirs, read only for the rows that are about to be shown. */
export async function withSubagents(items: ChatItem[], cwd: string, steps: (callId: string) => Promise<TranscriptEntry[]>, depth = 0): Promise<ChatItem[]> {
  const all: ChatItem[] = [];
  for (const item of items) {
    if (item.type !== "tool" || item.kind !== "subagent" || depth >= MAX_AGENT_DEPTH) {
      all.push(item);
      continue;
    }
    const entries = await steps(item.id);
    const answer = entries.find(isAnswer);
    all.push(answer ? { ...item, agent: { ...withEffort(item.agent, effortOf(answer)), model: answer.message?.model } } : item);
    all.push(...await withSubagents(subagentItems(item, entries, cwd), cwd, steps, depth + 1));
  }
  return all;
}

export interface History {
  items: ChatItem[];
  /** The last row of each turn, where a copy of the conversation may end. */
  turnEnds: Map<string, string>;
  timeline: Timeline;
}

export function readHistory(entries: TranscriptEntry[], cwd: string): History {
  const items = new Map<string, ChatItem>();
  const turnEnds = new Map<string, string>();
  const timeline = new Timeline(cwd, (event) => {
    if (event.type === "item") items.set(event.item.id, event.item);
    else if (event.type === "remove-items") for (const id of event.ids) items.delete(id);
  }, false);
  for (const entry of entries) {
    timeline.entry(entry);
    if (timeline.turnId && (entry.type === "user" || entry.type === "assistant")) turnEnds.set(timeline.turnId, entry.uuid);
  }
  timeline.settle("stopped", true);
  return { items: [...items.values()], turnEnds, timeline };
}

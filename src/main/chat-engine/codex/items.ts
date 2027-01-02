// Diff, web search, MCP result and history rules ported from T3 Code
// (apps/server/src/orchestration-v2/Adapters/CodexAdapter.ts), MIT, (c) T3 Tools Inc.
import { basename, isAbsolute, relative, sep } from "node:path";
import type { ChatFileChange, ChatImage, ChatInput, ChatItem, ChatStatus } from "@shared/chat-engine";
import { imageParts, joinImagePart } from "@shared/image-marks";
import type { CodexItem, CodexItemOf, CodexTurn, CommandAction, FileUpdateChange, ItemStatus, UserInput } from "./protocol";

export type ToolItem = Extract<ChatItem, { type: "tool" }>;

/** What the driver sends to carry out a plan; a resumed plan is matched by it. */
export const IMPLEMENT_PLAN = "Implement the plan.";

export const MAX_OUTPUT_CHARS = 256 * 1024;

const FILES_HEADER = "Files attached by the user:\n";
const IMAGE_DATA_URL = /^data:(image\/[a-z0-9.+-]+);base64,([A-Za-z0-9+/=]*)$/i;
// Notes an MCP App left, quoted into a steered message (see CodexSession.steer).
const APP_NOTE = /^<external_[^>]+>[\s\S]*<\/external_[^>]+>$/;

export const agentItemId = (threadId: string) => `agent:${threadId}`;
export const errorItemId = (turnId: string) => `error:${turnId}`;

export interface ItemContext {
  turnId: string;
  /** Milliseconds; used when Codex recorded no time for the item. */
  at: number;
  cwd: string;
  parentId?: string;
}

export function chatStatus(status: ItemStatus | string): ChatStatus {
  switch (status) {
    case "inProgress": return "running";
    case "completed": return "done";
    case "declined": return "declined";
    case "interrupted": return "stopped";
    default: return "error";
  }
}

// UTF-8 cannot hold half of a surrogate pair, so the round trip replaces it.
const wellFormed = (text: string) => Buffer.from(text).toString();

export function toUserInput(input: ChatInput, skillPath?: string): UserInput[] {
  // Codex never answers a turn that carries half of a surrogate pair.
  const text = wellFormed(input.text);
  const name = input.skill?.name;
  const mention = name && !text.includes(`$${name}`) ? `$${name}${text ? ` ${text}` : ""}` : text;
  const parts: UserInput[] = [];
  const addText = (value: string) => parts.push({ type: "text", text: value, text_elements: [] });
  const images = (input.images ?? []).map((image): UserInput => ({ type: "image", url: `data:${image.mime};base64,${Buffer.from(image.bytes).toString("base64")}` }));
  const placed = imageParts(mention, images.length);
  if (placed) for (const part of placed) typeof part === "string" ? addText(part) : parts.push(images[part]);
  else if (mention) addText(mention);
  if (input.files?.length) addText(FILES_HEADER + input.files.map(wellFormed).join("\n"));
  if (name && skillPath) parts.push({ type: "skill", name, path: skillPath });
  if (!placed) parts.push(...images);
  return parts;
}

function userParts(content: UserInput[]) {
  let text = "";
  let afterImage = false;
  const files: string[] = [];
  const images: { mime: string; name: string; url?: string }[] = [];
  for (const part of content) {
    if (part.type === "text") {
      if (part.text.startsWith(FILES_HEADER)) files.push(...part.text.slice(FILES_HEADER.length).split("\n").filter(Boolean));
      else if (!APP_NOTE.test(part.text)) text = joinImagePart(text, part.text, afterImage, images.length);
    } else if (part.type === "image") {
      const mime = IMAGE_DATA_URL.exec(part.url ?? "")?.[1];
      images.push({ name: `Image ${images.length + 1}`, mime: mime ?? "image/png", ...(mime ? { url: part.url } : {}) });
    } else if (part.type === "localImage") {
      images.push({ name: basename(part.path), mime: "image/png" });
    }
    afterImage = part.type === "image" || part.type === "localImage";
  }
  return { text: text.trim(), files, images };
}

/** The message as the composer had it, for a rewind. */
export function toChatInput(content: UserInput[]): ChatInput {
  const { text, files, images } = userParts(content);
  const bytes = images.flatMap(({ name, mime, url }) => {
    const data = IMAGE_DATA_URL.exec(url ?? "")?.[2];
    return data ? [{ name, mime, bytes: new Uint8Array(Buffer.from(data, "base64")) }] : [];
  });
  const skill = content.find(part => part.type === "skill");
  return {
    text,
    ...(bytes.length ? { images: bytes } : {}),
    ...(files.length ? { files } : {}),
    ...(skill ? { skill: { name: skill.name, path: skill.path } } : {}),
  };
}

export function userItem(item: CodexItemOf<"userMessage">, context: ItemContext, steered: boolean): ChatItem {
  const { text, files, images } = userParts(item.content);
  const chatImages: ChatImage[] = images.map((image, index) => ({ id: `${item.id}:${index}`, ...image }));
  return {
    ...base(item, context), id: item.clientId ?? item.id, type: "user", text, delivery: "accepted",
    ...(chatImages.length ? { images: chatImages } : {}),
    ...(files.length ? { files } : {}),
    ...(item.clientId ? { clientId: item.clientId } : {}),
    ...(steered ? { steered } : {}),
  };
}

function base(item: CodexItem, context: ItemContext) {
  return {
    id: item.id, turnId: context.turnId, at: item.startedAtMs ?? context.at,
    ...(context.parentId ? { parentId: context.parentId } : {}),
  };
}

// Only a system shell with one quoted script: another program that ends in "sh"
// is not one, and what stands after the script belongs to the command.
const SHELL_SCRIPT = /^(?:\/usr(?:\/local)?|\/opt\/homebrew)?\/bin\/(?:ba|z|da)?sh\s+-l?c\s+('(?:[^']|'\\''|'"'"')*'|"(?:[^"\\]|\\[\s\S])*"|[^\s'"\\;&|<>()$`]+)$/;

/** `/bin/zsh -lc 'npm test'` reads as `npm test`. */
function innerCommand(command: string): string {
  const script = SHELL_SCRIPT.exec(command)?.[1];
  if (!script) return command;
  if (script.startsWith("'") && script.endsWith("'") && script.length > 1) return script.slice(1, -1).replaceAll(`'\\''`, "'").replaceAll(`'"'"'`, "'");
  if (script.startsWith('"') && script.endsWith('"') && script.length > 1) return script.slice(1, -1).replace(/\\(["\\$`])/g, "$1");
  return script;
}

export function commandText(command: string, actions?: CommandAction[] | null): string {
  return actions?.length === 1 ? actions[0].command : innerCommand(command);
}

function commandPresentation(item: CodexItemOf<"commandExecution">): Pick<ToolItem, "kind" | "title" | "detail"> {
  const command = commandText(item.command, item.commandActions);
  const actions = item.commandActions ?? [];
  if (actions.length > 0 && actions.every(action => action.type === "read")) {
    return { kind: "read", title: actions.map(action => action.name).join(", "), detail: command };
  }
  if (actions.length > 0 && actions.every(action => action.type === "search" || action.type === "listFiles")) {
    const titles = actions.map(action => (action.type === "search" && action.query) || ("path" in action && action.path) || action.command);
    return { kind: "search", title: titles.join(", "), detail: command };
  }
  return { kind: "command", title: command, detail: item.cwd };
}

/** The end of a long output is what explains it. */
function clipOutput(output: string): Pick<ToolItem, "output" | "outputTruncated"> {
  if (output.length <= MAX_OUTPUT_CHARS) return { output };
  return { output: `[Earlier output is not shown]\n${output.slice(-MAX_OUTPUT_CHARS)}`, outputTruncated: true };
}

function diffPath(path: string, cwd: string): string {
  const inside = isAbsolute(path) ? relative(cwd, path) : path;
  return (inside && !inside.startsWith("..") && !isAbsolute(inside) ? inside : path.replace(/^[/\\]/, "")).split(sep).join("/");
}

export function fileChanges(changes: FileUpdateChange[], cwd: string): ChatFileChange[] {
  return changes.map(({ path, kind, diff }) => {
    const movedTo = kind.type === "update" ? kind.move_path ?? undefined : undefined;
    // Codex appends the new name to a moved file's hunks as prose.
    let hunks = movedTo ? diff.replace(/\n*Moved to: [^\n]*\s*$/, "\n") : diff;
    // An added or deleted file arrives as its raw contents.
    if (kind.type !== "update") {
      const lines = diff.split("\n");
      const complete = lines.at(-1) === "";
      if (complete) lines.pop();
      const mark = kind.type === "add" ? "+" : "-";
      const range = `1,${lines.length}`;
      hunks = lines.length === 0 ? "" : `@@ -${kind.type === "add" ? "0,0" : range} +${kind.type === "add" ? range : "0,0"} @@\n` +
        `${lines.map(line => mark + line).join("\n")}\n${complete ? "" : "\\ No newline at end of file\n"}`;
    }
    const body = hunks.slice(Math.max(0, hunks.search(/^@@/m))).split("\n");
    const headed = /^(?:diff --git|--- )/.test(hunks);
    const header = `--- ${kind.type === "add" ? "/dev/null" : `a/${diffPath(path, cwd)}`}\n+++ ${kind.type === "delete" ? "/dev/null" : `b/${diffPath(movedTo ?? path, cwd)}`}\n`;
    return {
      path, kind: movedTo ? "move" : kind.type, diff: headed ? hunks : header + hunks,
      added: body.filter(line => line.startsWith("+")).length,
      removed: body.filter(line => line.startsWith("-")).length,
      ...(movedTo ? { movedTo } : {}),
    };
  });
}

function editTitle(changes: ChatFileChange[]): string {
  if (changes.length !== 1) return `${changes.length} files`;
  const [{ path, movedTo }] = changes;
  return movedTo ? `${basename(path)} to ${basename(movedTo)}` : basename(path);
}

function contentText(content: unknown[] | null | undefined): string {
  return (content ?? []).flatMap(part => {
    const text = (part as { text?: unknown } | null)?.text;
    return typeof text === "string" ? [text] : [];
  }).join("\n");
}

function webTitle(item: CodexItemOf<"webSearch">): { title: string; detail?: string } {
  const { action, query } = item;
  if (action?.type === "openPage") return { title: action.url || query || "Web page" };
  if (action?.type === "findInPage") return { title: action.pattern || query || "Web page", ...(action.url ? { detail: action.url } : {}) };
  const queries = [...new Set([...(action?.type === "search" ? [action.query, ...(action.queries ?? [])] : []), query].map(value => value?.trim()).filter(Boolean) as string[])];
  return { title: queries[0] ?? "Web search", ...(queries.length > 1 ? { detail: queries.slice(1).join("\n") } : {}) };
}

export function reasoningText(item: CodexItemOf<"reasoning">): string {
  const summary = (item.summary ?? []).filter(Boolean);
  return (summary.length ? summary : (item.content ?? []).filter(Boolean)).join("\n\n");
}

/**
 * One Codex item as Chat shows it, or null for what has no row of its own.
 * User messages and subagents need session state and are mapped by the caller.
 */
export function toChatItem(item: CodexItem, context: ItemContext, live: boolean): ChatItem | null {
  const shared = base(item, context);
  const tool = (fields: Omit<ToolItem, keyof typeof shared | "type">): ChatItem => ({
    ...shared, type: "tool", ...fields,
    ...(fields.status !== "running" && item.completedAtMs ? { endedAt: item.completedAtMs } : {}),
  });
  switch (item.type) {
    case "agentMessage":
      return item.text.trim() ? { ...shared, type: "assistant", text: item.text, streaming: live } : null;
    case "plan":
      return item.text.trim() ? { ...shared, type: "plan", text: item.text, streaming: live, state: "proposed" } : null;
    case "reasoning": {
      const text = reasoningText(item);
      return text ? { ...shared, type: "reasoning", text, streaming: live } : null;
    }
    case "commandExecution":
      // A poll of a running terminal; its output belongs to the first command.
      if (item.source === "unifiedExecInteraction") return null;
      return tool({
        ...commandPresentation(item), status: chatStatus(item.status),
        ...(item.aggregatedOutput ? clipOutput(item.aggregatedOutput) : {}),
        ...(typeof item.exitCode === "number" ? { exitCode: item.exitCode } : {}),
      });
    case "fileChange": {
      const changes = fileChanges(item.changes, context.cwd);
      return tool({ kind: "edit", title: editTitle(changes), status: chatStatus(item.status), changes });
    }
    case "mcpToolCall": {
      const uri = item.mcpAppUi?.resourceUri ?? item.mcpAppResourceUri ?? item.appContext?.resourceUri;
      const output = [item.error?.message, contentText(item.result?.content)].filter(Boolean).join("\n");
      return tool({
        kind: "mcp", title: item.tool, detail: item.server, status: chatStatus(item.status),
        ...(output ? clipOutput(output) : {}),
        mcp: {
          server: item.server, tool: item.tool, arguments: item.arguments,
          ...(item.result ? { result: item.result } : {}),
          ...(uri?.startsWith("ui://") ? { resourceUri: uri } : {}),
        },
      });
    }
    case "dynamicToolCall": {
      const output = contentText(item.contentItems);
      return tool({ kind: "tool", title: [item.namespace, item.tool].filter(Boolean).join("."), status: chatStatus(item.status), ...(output ? clipOutput(output) : {}) });
    }
    case "webSearch":
      return tool({ kind: "web", ...webTitle(item), status: live ? "running" : "done" });
    case "imageView":
      return tool({ kind: "read", title: basename(item.path), detail: item.path, status: "done" });
    case "imageGeneration":
      return tool({
        kind: "tool", title: "Generate image", status: live ? "running" : item.failure ? "error" : "done",
        ...(item.revisedPrompt ? { detail: item.revisedPrompt } : {}),
        ...(item.savedPath ? { output: item.savedPath } : {}),
      });
    case "sleep":
      return tool({ kind: "tool", title: `Wait ${Math.round(item.durationMs / 1000)} s`, status: live ? "running" : "done" });
    case "enteredReviewMode":
      return { ...shared, type: "notice", level: "info", text: "Review started." };
    case "exitedReviewMode":
      return { ...shared, type: "notice", level: "info", text: "Review finished." };
    case "contextCompaction":
      return { ...shared, type: "compact", status: live ? "running" : "done" };
    default:
      return null;
  }
}

/** Nothing in a finished turn may keep spinning. `endedAt` is null when nobody recorded it. */
export function settled(item: ChatItem, status: ChatStatus, endedAt: number | null = Date.now()): ChatItem {
  switch (item.type) {
    case "assistant":
    case "reasoning":
    case "plan":
      return item.streaming ? { ...item, streaming: false } : item;
    case "tool":
      return item.status === "running" ? { ...item, status, ...ended(item.at, endedAt) } : item;
    case "compact":
      return item.status === "running" ? { ...item, status: status === "done" ? "done" : "error" } : item;
    default:
      return item;
  }
}

// Codex records a turn's end in whole seconds, which can fall before a step's start.
const ended = (at: number, endedAt: number | null) => (endedAt === null ? {} : { endedAt: Math.max(at, endedAt) });

export interface AgentEntry { threadId: string; title: string; status: ChatStatus; model?: string; effort?: string; detail?: string; output?: string }

/** The subagents a Codex item reports on, or null when it is about none. */
export function agentEntries(item: CodexItem): AgentEntry[] | null {
  if (item.type === "subAgentActivity") {
    const status = item.kind === "completed" ? "done" : item.kind === "interrupted" ? "stopped" : "running";
    return [{ threadId: item.agentThreadId, title: item.agentPath.split("/").filter(Boolean).at(-1) ?? "Subagent", status, ...(item.model ? { model: item.model } : {}), ...(item.reasoningEffort ? { effort: item.reasoningEffort } : {}) }];
  }
  if (item.type !== "collabAgentToolCall") return null;
  return item.receiverThreadIds.flatMap(threadId => {
    const state = item.agentsStates?.[threadId];
    const status: ChatStatus = !state || state.status === "running" || state.status === "pendingInit" ? "running"
      : state.status === "completed" || state.status === "shutdown" ? "done"
      : state.status === "interrupted" ? "stopped" : "error";
    if (item.tool !== "spawnAgent" && !state) return [];
    return [{ threadId, title: item.tool === "spawnAgent" ? item.prompt?.split("\n")[0].slice(0, 120) || "Subagent" : "", status,
      ...(item.model ? { model: item.model } : {}), ...(item.reasoningEffort ? { effort: item.reasoningEffort } : {}), ...(item.tool === "spawnAgent" && item.prompt ? { detail: item.prompt } : {}), ...(state?.message ? { output: state.message } : {}) }];
  });
}

/** Stored turns, oldest first, as timeline items. */
export function historyItems(turns: CodexTurn[], context: { cwd: string; parentId?: string }): ChatItem[] {
  const items: ChatItem[] = [];
  const index = new Map<string, number>();
  const put = (item: ChatItem) => {
    const at = index.get(item.id);
    if (at === undefined) index.set(item.id, items.push(item) - 1);
    else items[at] = item;
  };
  for (const turn of turns) {
    const at = (turn.startedAt ?? 0) * 1000;
    const endedAt = turn.completedAt ? turn.completedAt * 1000 : null;
    const itemContext: ItemContext = { turnId: turn.id, at, ...context };
    let asked = false;
    for (const item of turn.items) {
      if (item.type === "userMessage") {
        // A subagent's prompt is its parent's text, not the user's. Its row shows it.
        if (!context.parentId) put(userItem(item, itemContext, asked));
        asked = true;
        continue;
      }
      const agents = agentEntries(item);
      if (agents) {
        for (const agent of agents) {
          const prior = items[index.get(agentItemId(agent.threadId)) ?? -1] as ToolItem | undefined;
          put(agentItem(agent, itemContext, prior, item.startedAtMs, item.completedAtMs ?? endedAt));
        }
        continue;
      }
      const mapped = toChatItem(item, itemContext, false);
      // Codex saves a command that Stop ended as failed, without an exit code of its own.
      if (turn.status === "interrupted" && mapped?.type === "tool" && mapped.status === "error" && mapped.exitCode === -1) mapped.status = "stopped";
      // A process that died left the item as it was; it is not running now.
      if (mapped) put(settled(mapped, "stopped", endedAt));
    }
    if (turn.status === "failed" && turn.error) {
      put({ id: errorItemId(turn.id), turnId: turn.id, at: (turn.completedAt ?? turn.startedAt ?? 0) * 1000, type: "notice", level: "error", text: errorText(turn.error), ...(context.parentId ? { parentId: context.parentId } : {}) });
    }
  }
  for (const [position, item] of items.entries()) {
    if (item.type === "tool" && item.status === "running") items[position] = settled(item, "stopped", null);
    if (item.type !== "plan") continue;
    const answer = items.slice(position + 1).find(later => later.type === "user" && !later.parentId);
    if (answer?.type === "user") items[position] = { ...item, state: answer.text.startsWith(IMPLEMENT_PLAN) ? "accepted" : "rejected" };
  }
  return items;
}

export function agentItem(agent: AgentEntry, context: ItemContext, prior: ToolItem | undefined, startedAt?: number | null, endedAt: number | null = Date.now()): ToolItem {
  const title = prior?.title && prior.title !== "Subagent" ? prior.title : agent.title || "Subagent";
  const detail = agent.detail ?? prior?.detail;
  const model = agent.model ?? prior?.agent?.model;
  const effort = agent.effort ?? prior?.agent?.effort;
  const at = prior?.at ?? startedAt ?? context.at;
  // A message from another subagent does not make it that one's.
  const parentId = prior ? prior.parentId : context.parentId;
  return {
    id: agentItemId(agent.threadId), turnId: prior?.turnId ?? context.turnId, at,
    ...(parentId ? { parentId } : {}),
    type: "tool", kind: "subagent", title, status: agent.status, agent: { runtime: "codex", ...(model ? { model } : {}), ...(effort ? { effort } : {}) },
    ...(detail && detail !== title ? { detail } : {}),
    ...(agent.status === "running" && prior?.background ? { background: true } : {}),
    ...(agent.output ?? prior?.output ? { output: agent.output ?? prior?.output } : {}),
    ...(agent.status === "running" ? {} : ended(at, prior?.endedAt ?? endedAt)),
  };
}

export function errorText(error: { message: string; additionalDetails: string | null }): string {
  const details = error.additionalDetails?.trim();
  return details && !error.message.includes(details) ? `${error.message}\n${details}` : error.message;
}

import { backgroundWaitOf, isAwaited, saidAwaited, type BackgroundWait } from "@shared/background-wait";
import type { ChatChild } from "@shared/agent-sessions";
import { beginsTurn, type ChatFileChange, type ChatItem, type ChatSnapshot, type ChatTurn } from "@shared/chat-engine";
import type { RecordedFile } from "@shared/recorded-file";
import { canContinue } from "./continueAgents";
import { keptReplies } from "./keptReplies";

// What one turn shows and what it folds. The grouping, the summaries and the
// "Worked for" fold follow T3 Code (github.com/pingdotgg/t3code, MIT, (c) T3
// Tools Inc.: MessagesTimeline.logic and work-log/presentation).

type Of<T extends ChatItem["type"]> = Extract<ChatItem, { type: T }>;
/** `session` is set for a child that runs in a Studio tab of its own (sessions.ts). */
export type ToolItem = Of<"tool"> & { session?: ChatChild };
export type WorkItem = ToolItem | Of<"reasoning">;
export type UserItem = Of<"user">;

export type Block =
  | { key: string; type: "item"; item: Exclude<ChatItem, WorkItem> }
  | { key: string; type: "work"; items: WorkItem[]; live: boolean }
  | { key: string; type: "agents"; agents: { item: ToolItem; children: ChatItem[] }[] };

export interface Turn {
  key: string;
  user: UserItem | null;
  active: boolean;
  /** Only a turn that ended well folds. A failed or stopped one stays open. */
  outcome: "done" | "error" | "stopped" | null;
  blocks: Block[];
  /** Blocks left on screen while the fold is closed. Null: nothing to fold. */
  kept: Block[] | null;
  startedAt: number;
  endedAt: number;
  failures: number;
  changes: RecordedFile[];
  source: ChatItem[];
}

export interface TimelineInput {
  items: ChatItem[];
  active: boolean;
  /** Absent for history the agent replayed. */
  turns?: ChatSnapshot["turns"];
}

function sameItems(a: readonly unknown[], b: readonly unknown[]): boolean {
  return a.length === b.length && a.every((item, index) => item === b[index]);
}

function sameBlock(a: Block, b: Block): boolean {
  if (a.type === "item") return b.type === "item" && a.item === b.item;
  if (a.type === "work") return b.type === "work" && a.live === b.live && sameItems(a.items, b.items);
  return b.type === "agents" && a.agents.length === b.agents.length && a.agents.every((agent, index) =>
    agent.item === b.agents[index].item && sameItems(agent.children, b.agents[index].children));
}

/** Keeps each block object that did not change, so its memoized row does not render. */
export function reuseBlocks(previous: Block[] | undefined, next: Block[]): Block[] {
  if (!previous) return next;
  const known = new Map(previous.map(block => [block.key, block]));
  const reused = next.map(block => {
    const old = known.get(block.key);
    return old && sameBlock(old, block) ? old : block;
  });
  return sameItems(previous, reused) ? previous : reused;
}

/** `root` is the subagent whose steps these are; without it they are the chat's own, and a step whose subagent is not loaded shows nowhere. */
export function deriveBlocks(items: ChatItem[], active: boolean, root?: string): Block[] {
  const children = new Map<string, ChatItem[]>();
  const top: ChatItem[] = [];
  let lastTodo: string | null = null;
  for (const item of items) {
    if (item.parentId && item.parentId !== root) {
      const list = children.get(item.parentId);
      if (list) list.push(item);
      else children.set(item.parentId, [item]);
    } else {
      top.push(item);
      if (item.type === "todo") lastTodo = item.id;
    }
  }
  const blocks: Block[] = [];
  for (const item of top) {
    const last = blocks[blocks.length - 1];
    if (item.type === "tool" && item.kind === "subagent") {
      const agent = { item, children: children.get(item.id) ?? [] };
      if (last?.type === "agents") last.agents.push(agent);
      else blocks.push({ key: "agents:" + item.id, type: "agents", agents: [agent] });
    } else if (item.type === "reasoning" || item.type === "tool") {
      if (item.type === "reasoning" && !item.text.trim() && !item.streaming) continue;
      if (last?.type === "work") last.items.push(item);
      else blocks.push({ key: "work:" + item.id, type: "work", items: [item], live: false });
    } else if (item.type === "todo") {
      // Each update repeats the whole list. A running turn docks it at the composer.
      if (!active && item.id === lastTodo) blocks.push({ key: item.id, type: "item", item });
    } else if (item.type !== "assistant" || item.text.trim()) {
      blocks.push({ key: item.id, type: "item", item });
    }
  }
  const tail = blocks[blocks.length - 1];
  if (active && tail?.type === "work") tail.live = true;
  return blocks;
}

function foldedView(blocks: Block[], endedAt: number): Block[] | null {
  if (!blocks.some(block => block.type !== "item")) return null;
  const replies = keptReplies(blocks);
  return blocks.filter((block, index) => {
    // Agents that go on after the turn are not finished work.
    // What a child in its own tab said later is in no reply of this turn.
    // A stopped one is not finished either: its row offers to continue.
    if (block.type === "agents") return block.agents.some(({ item }) => item.status === "running" || canContinue(item) || item.session && (item.endedAt ?? 0) > endedAt);
    if (block.type !== "item") return false;
    const { item } = block;
    if (item.type === "assistant") return replies.has(index);
    if (item.type === "notice") return item.level !== "info";
    if (item.type === "todo") return item.steps.some(step => step.status !== "done");
    return true;
  });
}

/** RecordedDiff reads hunks only: Git's file headers would show as edits. */
export function recordedPatch(diff: string | undefined): string | undefined {
  if (!diff) return undefined;
  const lines = diff.split("\n");
  const hunk = lines.findIndex(line => line.startsWith("@@"));
  const headed = /^(?:diff --git |index |--- |\+\+\+ |new file mode|deleted file mode|similarity |rename )/;
  if (hunk > 0 && lines.slice(0, hunk).every(line => !line || headed.test(line))) return lines.slice(hunk).join("\n");
  return diff;
}

export function countPatch(patch: string | undefined): { added?: number; removed?: number } {
  if (!patch) return {};
  let added = 0;
  let removed = 0;
  for (const line of patch.split("\n")) {
    if (line[0] === "+") added++;
    else if (line[0] === "-") removed++;
  }
  return { added, removed };
}

export function recordedFiles(changes: ChatFileChange[]): RecordedFile[] {
  const files = new Map<string, RecordedFile>();
  for (const change of changes) {
    const path = change.movedTo ?? change.path;
    const patch = recordedPatch(change.diff);
    const counted = countPatch(patch);
    const file: RecordedFile = {
      path, patch,
      added: change.added ?? counted.added,
      removed: change.removed ?? counted.removed,
      ...(change.movedTo && change.movedTo !== change.path ? { previousPath: change.path } : {}),
    };
    const known = files.get(change.path) ?? files.get(path);
    if (!known) {
      files.set(path, file);
      continue;
    }
    files.delete(change.path);
    files.set(path, {
      ...known, ...file,
      previousPath: known.previousPath ?? file.previousPath,
      patch: [known.patch, patch].filter(Boolean).join("\n") || undefined,
      added: known.added == null || file.added == null ? undefined : known.added + file.added,
      removed: known.removed == null || file.removed == null ? undefined : known.removed + file.removed,
    });
  }
  return [...files.values()];
}

function recordOf(items: ChatItem[], turns: TimelineInput["turns"]): ChatTurn | null {
  for (let index = items.length - 1; index >= 0; index--) {
    const id = items[index].turnId;
    if (id && turns?.[id]) return turns[id];
  }
  return null;
}

function outcomeOf(items: ChatItem[], record: ChatTurn | null): Turn["outcome"] {
  if (record && record.status !== "running") return record.status;
  // A resumed history has no turn-ended events; its last item still tells.
  const last = items[items.length - 1];
  if (last?.type === "notice" && last.level === "error") return "error";
  if (last?.type === "tool" && last.status === "stopped") return "stopped";
  return "done";
}

function deriveTurn(key: string, source: ChatItem[], active: boolean, turns: TimelineInput["turns"], previous?: Turn): Turn {
  const user = source[0]?.type === "user" ? source[0] : null;
  const body = user ? source.slice(1) : source;
  const blocks = reuseBlocks(previous?.blocks, deriveBlocks(body, active));
  // What a subagent did, and when, says nothing about this reply.
  const own = body.filter(item => !item.parentId);
  const known = recordOf(own, turns);
  const record = active ? null : known;
  const outcome = active ? null : outcomeOf(own, record);
  const changes: ChatFileChange[] = [];
  let failures = 0;
  let endedAt = Math.max(source[0]?.at ?? 0, record?.endedAt ?? 0);
  for (const item of own) {
    // Work left running can end long after its turn did.
    if (!record?.endedAt) endedAt = Math.max(endedAt, item.at, item.type === "tool" && !item.background && !(item as ToolItem).session ? item.endedAt ?? 0 : 0);
    if (item.type === "tool" && item.status === "error") failures++;
  }
  for (const item of body) {
    if (item.type !== "tool") continue;
    if (!active && item.changes && item.status === "done") changes.push(...item.changes);
  }
  return {
    key, user, active, outcome, blocks,
    kept: outcome === "done" ? foldedView(blocks, endedAt) : null,
    // Without its message, the first item is only the oldest one still held.
    startedAt: user?.at ?? known?.startedAt ?? source[0]?.at ?? 0, endedAt, failures,
    changes: active ? [] : recordedFiles(changes),
    source,
  };
}

/**
 * Returns a function that turns items into turns and hands back the same Turn
 * object for every turn whose items did not change.
 */
export function createTimeline(): (input: TimelineInput) => Turn[] {
  let known = new Map<string, Turn>();
  let last: Turn[] = [];
  let seenTurns: TimelineInput["turns"];
  return ({ items, active, turns }) => {
    const groups: ChatItem[][] = [];
    const home = new Map<string, ChatItem[]>();
    for (const item of items) {
      if (item.parentId) {
        // A background subagent can report after the next message went out.
        // One that is not loaded has no place here: its steps are not this agent's.
        const owner = home.get(item.parentId);
        if (!owner) continue;
        owner.push(item);
        home.set(item.id, owner);
        continue;
      }
      let group = groups[groups.length - 1];
      if (!group || beginsTurn(item)) {
        group = [];
        groups.push(group);
      }
      group.push(item);
      home.set(item.id, group);
    }
    const next = groups.map((source, index) => {
      const key = source[0].id;
      const live = active && index === groups.length - 1;
      const old = known.get(key);
      if (old && old.active === live && seenTurns === turns && sameItems(old.source, source)) return old;
      const turn = deriveTurn(key, source, live, turns, old);
      const unchanged = old && old.active === live && old.outcome === turn.outcome && old.endedAt === turn.endedAt && sameItems(old.source, source);
      return unchanged ? old : turn;
    });
    known = new Map(next.map(turn => [turn.key, turn]));
    seenTurns = turns;
    if (!sameItems(last, next)) last = next;
    return last;
  };
}

const count = (n: number, one: string, many = one + "s") => n + " " + (n === 1 ? one : many);

function groupLabel(kind: ToolItem["kind"], items: ToolItem[]): string {
  if (kind === "read" || kind === "edit") {
    const happened = kind === "read" ? items : items.filter(item => item.status !== "error" && item.status !== "declined");
    const files = new Set((happened.length ? happened : items).flatMap(item =>
      item.changes?.length ? item.changes.map(change => change.path) : [item.detail || item.title || item.id]));
    if (kind === "read") return "Read " + count(files.size, "file");
    return (happened.length ? "Changed " : "Tried to change ") + count(files.size, "file");
  }
  if (kind === "command") {
    const ran = items.filter(item => item.status !== "declined");
    return ran.length ? "Ran " + count(ran.length, "command") : "Tried to run " + count(items.length, "command");
  }
  if (kind === "search") return "Searched code" + (items.length > 1 ? " " + items.length + " times" : "");
  if (kind === "web") return "Searched the web" + (items.length > 1 ? " " + items.length + " times" : "");
  if (kind === "mcp") {
    const servers = [...new Set(items.map(item => item.mcp?.server).filter(Boolean))];
    if (servers.length && servers.length < 3) return "Used " + servers.join(" and ");
  }
  return "Used " + count(items.length, "tool");
}

export function summarizeWork(items: WorkItem[]): string {
  const groups = new Map<ToolItem["kind"], ToolItem[]>();
  for (const item of items) {
    if (item.type !== "tool") continue;
    const group = groups.get(item.kind);
    if (group) group.push(item);
    else groups.set(item.kind, [item]);
  }
  if (!groups.size) return items.length > 1 ? "Thought " + items.length + " times" : "Thought";
  const entries = [...groups];
  const labels = entries.slice(0, 3).map(([kind, list]) => groupLabel(kind, list));
  const rest = entries.slice(3).reduce((sum, [, list]) => sum + list.length, 0);
  if (rest) labels.push("performed " + count(rest, "other action"));
  return labels.map((label, index) => index ? label[0].toLowerCase() + label.slice(1) : label).join(", ");
}

export function duration(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  if (seconds < 60) return seconds + "s";
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return minutes + "m " + (seconds % 60) + "s";
  return Math.floor(minutes / 60) + "h " + (minutes % 60) + "m";
}

/** Since when a subagent works, or worked last. */
export const agentSince = (item: ToolItem): number =>
  item.session && item.session.promptAt > item.session.startedAt ? item.session.promptAt : item.resumedAt ?? item.at;

export const compactNumber = new Intl.NumberFormat("en", { notation: "compact", maximumFractionDigits: 1 });

/**
 * The subagents a chat waits on: nothing else runs, at most a finished reply
 * came after them. `active` is false once the turn ended: then it is all the
 * work that goes on alone, such as a dev server.
 */
export function waitingOn(turns: Turn[], active: boolean): ToolItem[] {
  const running = (turn: Turn) => turn.source.filter((item): item is ToolItem =>
    item.type === "tool" && item.status === "running" && !item.parentId && (item.kind === "subagent" || !active && !!item.background));
  if (!active) return turns.flatMap(running);
  const turn = turns[turns.length - 1];
  if (!turn) return [];
  for (let index = turn.blocks.length - 1; index >= 0; index--) {
    const block = turn.blocks[index];
    if (block.type === "agents") return block.agents.some(agent => agent.item.status === "running") ? running(turn) : [];
    if (block.type !== "item" || block.item.type !== "assistant" || block.item.streaming) return [];
  }
  return [];
}

/**
 * What an agent that ended its turn goes on after by itself, and its own words
 * for it. Null when it is done, or was stopped: a dev server may still run.
 */
export function goesOnAfter(turns: Turn[], now: number): { items: ToolItem[]; label: string } | null {
  const newest = turns[turns.length - 1];
  if (!newest || newest.active || newest.outcome !== "done") return null;
  let wait: BackgroundWait | null = null;
  for (const turn of turns) for (const item of turn.source) wait = backgroundWaitOf(item) ?? wait;
  const items = waitingOn(turns, false).filter(item => !item.session && isAwaited(item, wait, now));
  if (!items.length) return null;
  const named = wait !== null && items.some(item => saidAwaited(item, wait) === true);
  return { items, label: named && wait?.label ? "Waiting for " + wait.label : waitingLabel(items, 0, true) };
}

export function waitingLabel(items: ToolItem[], needing = 0, waiting = false): string {
  if (needing) return needing === 1 ? "A subagent needs you" : needing + " subagents need you";
  const agents = items.filter(item => item.kind === "subagent").length;
  const commands = items.filter(item => item.kind === "command").length;
  const rest = items.length - agents - commands;
  const some = (n: number, one: string) => n === 1 ? "a " + one : n + " " + one + "s";
  const groups = [agents && some(agents, "subagent"), commands && some(commands, "command"), rest && some(rest, "background task")].filter(Boolean);
  // Nobody waits for a dev server to end.
  return (waiting || agents === items.length ? "Waiting on " : "Running ") + (groups.length > 1 ? groups.slice(0, -1).join(", ") + " and " : "") + groups[groups.length - 1];
}

/** Whether the last row already shows what the agent is doing. */
export function showsActivity(turn: Turn): boolean {
  const last = turn.blocks[turn.blocks.length - 1];
  if (!last) return false;
  if (last.type === "agents") return last.agents.some(agent => agent.item.status === "running");
  if (last.type === "work") return last.items.some(item => item.type === "tool" ? item.status === "running" : item.streaming);
  const { item } = last;
  return item.type === "compact" ? item.status === "running" : (item.type === "assistant" || item.type === "plan") && item.streaming;
}

export interface OutputSpan { text: string; color?: string; bold?: boolean; dim?: boolean }

const ANSI = ["black", "red", "green", "yellow", "blue", "magenta", "cyan", "white"];

/** Command output with its colours. 256 and true colours read as plain text. */
export function outputSpans(text: string): OutputSpan[] {
  // eslint-disable-next-line no-control-regex
  const marked = plainOutput(text.replace(/\u001b\[([\d;]*)m/g, "\ue000$1\ue001"));
  const spans: OutputSpan[] = [];
  let style: Omit<OutputSpan, "text"> = {};
  marked.split(/\ue000([\d;]*)\ue001/).forEach((part, index) => {
    if (index % 2 === 0) {
      if (part) spans.push({ text: part, ...style });
      return;
    }
    const codes = part.split(";").map(Number);
    for (let at = 0; at < codes.length; at++) {
      const code = codes[at];
      if (code === 0) style = {};
      else if (code === 1) style = { ...style, bold: true };
      else if (code === 2) style = { ...style, dim: true };
      else if (code === 22) style = { ...style, bold: undefined, dim: undefined };
      else if (code === 38 || code === 48) {
        if (code === 38) style = { ...style, color: undefined };
        at += codes[at + 1] === 5 ? 2 : 4;
      } else if (code === 39) style = { ...style, color: undefined };
      else if (code >= 30 && code <= 37) style = { ...style, color: ANSI[code - 30] };
      else if (code >= 90 && code <= 97) style = { ...style, color: ANSI[code - 90] };
    }
  });
  return spans;
}

/** Colour and cursor codes out, and only the last state of a redrawn line. */
export function plainOutput(text: string): string {
  return text
    // eslint-disable-next-line no-control-regex
    .replace(/\u001b(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007\u001b]*(?:\u0007|\u001b\\)?|[@-Z\\-_])/g, "")
    .replace(/\r\n/g, "\n")
    .replace(/^.*\r(?=[^\n])/gm, "")
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, "");
}

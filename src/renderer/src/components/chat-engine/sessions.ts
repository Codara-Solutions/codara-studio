import { useCallback, useEffect, useRef, useState } from "react";
import type { ChatChild, ChatParent, AgentSessionStatus } from "@shared/agent-sessions";
import type { ChatItem } from "@shared/chat-engine";
import type { PaneAgentChild } from "@shared/pane-agent";
import { sessionRow } from "@shared/pane-agent";
import type { ToolItem } from "./turns";

// Sessions this chat started with other agents (codara_session_start and
// codara_session_run). The agent only sees a tool call, so its row is joined
// here with what Studio knows of the child, and reads as a subagent.

const CALL = /codara_session_(start|run|wait|status|message|interrupt|close)$/;
const SESSION_ID = /\bas-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\b/g;
const NAMED = { wait: "Wait for", status: "Check on", message: "Message", interrupt: "Interrupt", close: "Close" } as const;
/** A tool call can reach the chat after the child it started. */
const EARLY_MS = 5_000;
const TITLE_MAX = 60;

type Json = Record<string, unknown>;
const record = (value: unknown): Json => value && typeof value === "object" && !Array.isArray(value) ? value as Json : {};
const text = (value: unknown): string => typeof value === "string" ? value : "";

function parsed(value: unknown): Json {
  if (typeof value !== "string") return record(value);
  try { return record(JSON.parse(value)); } catch { return {}; }
}

function callOf(item: ChatItem): { item: ToolItem; name: string; input: Json } | null {
  if (item.type !== "tool" || item.kind === "command" || item.kind === "subagent") return null;
  const name = CALL.exec(item.mcp?.tool ?? item.title)?.[1];
  return name ? { item, name, input: parsed(item.mcp?.arguments) } : null;
}

const answerOf = (item: ToolItem): string => item.output || (item.mcp?.result === undefined ? "" : JSON.stringify(item.mcp.result));

/** What the call itself said, for a session whose record is gone. */
function saidIn(item: ToolItem): Json {
  const result = record(item.mcp?.result);
  const [first] = Array.isArray(result.content) ? result.content : [];
  return [parsed(item.output), record(result.structuredContent), parsed(record(first).text)].find(found => text(found.id)) ?? {};
}

const STATUS: Record<AgentSessionStatus, ToolItem["status"]> = {
  starting: "running", working: "running", needs_you: "running", finished: "done", failed: "error", closed: "stopped",
};

function childRow(base: Omit<ToolItem, "kind" | "title" | "status" | "session">, child: ChatChild): ToolItem {
  const status = child.stopped ? "stopped" : STATUS[child.status];
  const detail = child.status === "working" ? child.activity : child.answer || child.stopped ? undefined : child.detail;
  const { output: _output, exitCode: _exitCode, detail: _detail, endedAt: _endedAt, ...rest } = base;
  return {
    ...rest, kind: "subagent", title: child.title, status, background: true, session: child,
    agent: { runtime: child.runtime, ...(child.model ? { model: child.model } : {}), ...(child.effort ? { effort: child.effort } : {}) },
    ...(detail ? { detail } : {}), ...(child.answer ? { output: child.answer } : {}),
    ...(status !== "running" && child.endedAt ? { endedAt: child.endedAt } : {}),
  };
}

/** The row of a start that has no child: still opening its tab, refused, or long forgotten. */
function plainRow({ item, input }: { item: ToolItem; input: Json }): ToolItem {
  const said = saidIn(item);
  const { output: _output, detail: _detail, ...rest } = item;
  const runtime = (text(said.runtime) || text(input.runtime)) as ChatChild["runtime"];
  const model = text(said.model) || text(input.model);
  const effort = text(said.effort) || text(input.effort);
  const known = text(said.id) ? STATUS[said.status as AgentSessionStatus] : undefined;
  const output = text(said.id) ? text(said.finalMessage) : item.output;
  return {
    ...rest, kind: "subagent",
    title: text(said.title) || text(input.title) || text(input.brief).trim().split("\n")[0].slice(0, TITLE_MAX) || "Subagent",
    // Nothing is left that could still work.
    status: item.status !== "done" ? item.status : known === "done" || known === "error" ? known : "stopped",
    ...(runtime || model ? { agent: { ...(runtime ? { runtime } : {}), ...(model ? { model } : {}), ...(effort ? { effort } : {}) } } : {}),
    ...(output ? { output } : {}),
  };
}

/**
 * Returns a function that joins items with children and hands back the same
 * objects while neither changed, so only the rows of a child that moved render.
 * `children` is null until Studio answered once.
 */
export function createSessionRows(): (items: ChatItem[], children: readonly ChatChild[] | null) => ChatItem[] {
  let made = new Map<string, { item: ChatItem | null; child: ChatChild | null; row: ChatItem }>();
  return (items, children) => {
    const next: typeof made = new Map();
    const keep = (id: string, item: ChatItem | null, child: ChatChild | null, make: () => ChatItem): ChatItem => {
      const old = made.get(id);
      const entry = old && old.item === item && old.child === child ? old : { item, child, row: make() };
      next.set(id, entry);
      return entry.row;
    };
    const known = new Map(children?.map(child => [child.id, child]));
    const calls = items.flatMap(item => callOf(item) ?? []);
    const claimed = new Set<string>();
    const started = new Map<string, ChatChild | null>();
    const starts = calls.filter(({ name }) => name === "start" || name === "run");
    for (const { item } of starts) {
      const id = text(saidIn(item).id) || answerOf(item).match(SESSION_ID)?.[0];
      if (!id) continue;
      claimed.add(id);
      started.set(item.id, known.get(id) ?? null);
    }
    // A running call has not named its child yet.
    for (const { item, input } of starts) {
      if (started.has(item.id) || item.status !== "running") continue;
      const near = (children ?? []).filter(child => !claimed.has(child.id) && child.startedAt >= item.at - EARLY_MS &&
        (!text(input.runtime) || child.runtime === input.runtime));
      const wanted = (text(input.title) || text(input.brief)).trim();
      const child = near.find(({ title }) => wanted.startsWith(title.slice(0, 40))) ?? (near.length === 1 ? near[0] : undefined);
      if (child) claimed.add(child.id);
      started.set(item.id, child ?? null);
    }
    const rows = !calls.length ? [...items] : items.map(item => {
      const call = callOf(item);
      if (!call) return item;
      if (call.name === "start" || call.name === "run") {
        const child = started.get(item.id) ?? null;
        // Until Studio answers, a finished start says nothing about its child.
        if (!child && !children && item.type === "tool" && item.status === "done") return item;
        return keep(item.id, item, child, () => child ? childRow(call.item, child) : plainRow(call));
      }
      const ids = [call.input.id, ...(Array.isArray(call.input.ids) ? call.input.ids : [])];
      const names = ids.flatMap(id => known.get(text(id))?.title ?? []);
      if (!names.length) return item;
      const title = `${NAMED[call.name as keyof typeof NAMED]} ${names.join(", ")}`;
      const old = made.get(item.id);
      if (old?.item === item && old.row.type === "tool" && old.row.title === title) {
        next.set(item.id, old);
        return old.row;
      }
      const { detail: _detail, ...rest } = call.item;
      const row: ToolItem = { ...rest, title };
      next.set(item.id, { item, child: null, row });
      return row;
    });
    // Started by a command line. One older
    // than what is loaded shows once its place in the history is.
    const first = items.find(item => item.at > 0)?.at ?? 0;
    for (const child of children ?? []) {
      if (claimed.has(child.id) || child.startedAt < first - EARLY_MS) continue;
      const row = keep("session:" + child.id, null, child, () =>
        childRow({ id: "session:" + child.id, type: "tool", turnId: null, at: child.startedAt }, child));
      let index = rows.length;
      while (index > 0 && rows[index - 1].at > child.startedAt) index--;
      rows.splice(index, 0, row);
    }
    made = next;
    return calls.length || rows.length !== items.length ? rows : items;
  };
}

export const CHILD_LABEL: Record<AgentSessionStatus, string> = {
  starting: "Starting", working: "Working", needs_you: "Needs you", finished: "Finished", failed: "Failed", closed: "Closed",
};

export const isLive = (child: ChatChild): boolean => STATUS[child.status] === "running";

const OWN_STATUS: Record<ToolItem["status"], AgentSessionStatus> = {
  running: "working", done: "finished", error: "failed", stopped: "finished", declined: "closed",
};

const DOING: Partial<Record<ToolItem["kind"], string>> = { read: "Reading ", edit: "Editing ", search: "Searching ", web: "Looking up " };

function activityOf(step: ToolItem): string {
  const words = step.kind === "command" && step.detail || (DOING[step.kind] ?? "") + step.title;
  return words.trim().split("\n")[0];
}

/** The chat's subagents for its list, newest first: its agent's own, as far as the conversation is loaded, and the sessions it started. */
export function chatAgentRows(items: readonly ChatItem[], children: readonly ChatChild[] | null, chat: {
  runtime: ChatChild["runtime"]; asking: ReadonlySet<string>; canStopBackground: boolean;
}): PaneAgentChild[] {
  const doing = new Map<string, ToolItem>();
  for (const item of items) if (item.parentId && item.type === "tool") doing.set(item.parentId, item);
  const own = items.flatMap((item): PaneAgentChild[] => item.type !== "tool" || item.kind !== "subagent" || item.parentId || item.mcp ? [] : [{
    id: "native-" + item.id, runtime: item.agent?.runtime ?? chat.runtime, title: item.title, summary: "", panel: true,
    status: item.status === "running" && chat.asking.has(item.id) ? "needs_you" : OWN_STATUS[item.status],
    ...(item.at ? { startedAt: item.resumedAt ?? item.at } : {}), ...(item.status === "running" && doing.has(item.id) ? { activity: activityOf(doing.get(item.id)!) } : {}), ...(item.endedAt ? { endedAt: item.endedAt } : {}), ...(item.agent?.model ? { model: item.agent.model } : {}), ...(item.agent?.effort ? { effort: item.agent.effort } : {}),
    ...(item.status === "running" && item.background && chat.canStopBackground ? { canStop: true } : {}), ...(item.status === "stopped" ? { stopped: true } : {}),
  }]);
  return [...own, ...(children ?? []).map(sessionRow)].sort((a, b) => (b.startedAt ?? 0) - (a.startedAt ?? 0));
}

const LIVE_MS = 1_200;
const REST_MS = 4_000;

/**
 * This chat's children, read while the pane is in view. Their state lives in
 * their own chats and reaches no event of this one.
 */
export function useChatChildren(parent: ChatParent | null, visible: boolean, starting: boolean): { children: ChatChild[] | null; refresh(): void } {
  const [children, setChildren] = useState<ChatChild[] | null>(null);
  const [round, setRound] = useState(0);
  const { paneId, runtime, sessionId } = parent ?? {};
  const busy = useRef(starting);
  busy.current = starting;
  useEffect(() => {
    if (!visible || !paneId || !runtime) return;
    let over = false;
    let timer: ReturnType<typeof setTimeout>;
    const read = async () => {
      const found = await window.spark.chatStudio.children({ paneId, runtime, sessionId: sessionId ?? null }).catch(() => null);
      if (over) return;
      if (found) setChildren(before => {
        const same = new Map(before?.map(child => [child.id, child]));
        const next = found.map(child => {
          const old = same.get(child.id);
          return old && JSON.stringify(old) === JSON.stringify(child) ? old : child;
        });
        return before && next.length === before.length && next.every((child, index) => child === before[index]) ? before : next;
      });
      timer = setTimeout(read, busy.current || found?.some(isLive) ? LIVE_MS : REST_MS);
    };
    void read();
    return () => {
      over = true;
      clearTimeout(timer);
    };
  }, [paneId, runtime, sessionId, visible, starting, round]);
  const refresh = useCallback(() => setRound(now => now + 1), []);
  return { children, refresh };
}

import { promises as fs } from "node:fs";
import type { BackgroundTaskHint } from "./agent-background-work";

// Turn boundaries Codex writes to its session file (rollout-*.jsonl). The
// session file is Codex's own record of every turn, so it is an exact signal
// that needs no config change: `task_complete` carries the turn id and the
// final agent message, and `turn_aborted` marks a turn the user interrupted.
// codex-session-tracker.ts finds which file a pane's Codex process holds.

export type CodexRolloutEvent =
  | { type: "user_message"; turnId: string | null; at: number; message: string }
  | { type: "task_started"; turnId: string | null; at: number }
  | { type: "task_complete"; turnId: string | null; at: number; lastAgentMessage: string | null }
  | { type: "turn_aborted"; turnId: string | null; at: number };

const EVENT_TYPES = new Set(["task_started", "task_complete", "turn_aborted", "user_message"]);

// One rollout line can hold a whole tool output. Only lines that can be one of
// the events above are parsed; everything else is skipped by a substring test.
export function parseCodexRolloutLine(line: string): CodexRolloutEvent | null {
  if (!line.includes("\"event_msg\"")) return null;
  if (!/"(?:task_started|task_complete|turn_aborted|user_message)"/.test(line)) return null;
  let entry: unknown;
  try {
    entry = JSON.parse(line);
  } catch {
    return null;
  }
  if (!entry || typeof entry !== "object") return null;
  const record = entry as { type?: unknown; timestamp?: unknown; payload?: unknown };
  if (record.type !== "event_msg" || !record.payload || typeof record.payload !== "object") return null;
  const payload = record.payload as Record<string, unknown>;
  const type = payload.type;
  if (typeof type !== "string" || !EVENT_TYPES.has(type)) return null;
  const turnId = typeof payload.turn_id === "string" ? payload.turn_id : null;
  const parsed = typeof record.timestamp === "string" ? Date.parse(record.timestamp) : NaN;
  const at = Number.isFinite(parsed) ? parsed : Date.now();
  if (type === "user_message") {
    return typeof payload.message === "string" ? { type, turnId, at, message: payload.message.slice(0, 2048) } : null;
  }
  if (type === "task_complete") {
    const message = payload.last_agent_message;
    return {
      type,
      turnId,
      at,
      lastAgentMessage: typeof message === "string" && message.trim() ? message : null,
    };
  }
  return { type: type as "task_started" | "turn_aborted", turnId, at };
}

// How far back the first read looks. A turn can finish between Codex opening
// its session file and the tracker reporting it; events in this window that
// predate the caller's cutoff are dropped by the caller.
const INITIAL_LOOKBACK_BYTES = 64 * 1024;
const MAX_READ_BYTES = 1024 * 1024;

// Only retain a recognizable command name. Arguments can carry secrets.
function commandLabel(args: unknown): string | null {
  if (typeof args !== "string") return null;
  const command = JSON.parse(args)?.cmd;
  if (typeof command !== "string") return null;
  if (/^\s*(?:python3?\s+-m\s+)?flask\s+run(?=\s|$)/.test(command)) return "Start Flask dev server";
  const name = /^\s*((?:npm|yarn|bun|pnpm)\s+(?:run\s+)?(?:dev|start|serve|build|watch|test)|vite|uvicorn|pytest|cargo\s+(?:build|test|run))(?=\s|$)/.exec(command);
  return name ? "Run " + name[1].replace(/\s+/g, " ") : null;
}

function remember(calls: Map<string, BackgroundTaskHint>, call: BackgroundTaskHint): void {
  if (calls.size >= 64) calls.delete(calls.keys().next().value!);
  calls.set(call.id, call);
}

export class CodexRolloutTail {
  private offset: number | null = null;
  private partial: Buffer = Buffer.alloc(0);
  private reading = false;
  private readonly pending = new Map<string, BackgroundTaskHint>();
  private readonly background = new Map<string, BackgroundTaskHint>();

  private readonly agents = new Map<string, BackgroundTaskHint>();
  private readonly closedAgents = new Set<string>();
  agentRevision = 0;

  constructor(readonly path: string, private readonly openedAt = Date.now() - 2_000) {}

  chatTasks(): BackgroundTaskHint[] {
    return [...this.background.values(), ...this.agents.values()];
  }

  // A file can still be open after Codex closes its thread. Completion
  // alone leaves the thread available for follow-ups.
  agentClosed(id: string): boolean {
    return this.closedAgents.has(id);
  }

  // Codex reports these separately from tool results. The thread id survives
  // follow-ups, while a task name can be reused by an unrelated agent.
  private noteAgent(line: string): void {
    if (!line.includes('"SubAgentActivity"') && !line.includes('"thread_rolled_back"')) return;
    try {
      const { timestamp, type, payload } = JSON.parse(line);
      if (type !== "event_msg") return;
      if (payload?.type === "thread_rolled_back") {
        this.agents.clear();
        this.closedAgents.clear();
        return;
      }
      const item = payload?.item;
      if (payload?.type !== "item_completed" || item?.type !== "SubAgentActivity") return;
      const id = item.agent_thread_id;
      if (typeof id !== "string" || !/^[\w-]{1,128}$/.test(id)) return;
      if (item.kind === "interacted") return;
      this.agentRevision++;
      if (["completed", "closed", "failed", "cancelled", "interrupted"].includes(item.kind)) {
        this.agents.delete(id);
        if (item.kind === "closed") {
          this.closedAgents.add(id);
          if (this.closedAgents.size > 64) this.closedAgents.delete(this.closedAgents.values().next().value!);
        }
        return;
      }
      const since = Date.parse(timestamp);
      if (item.kind !== "started" || !Number.isFinite(since)) return;
      this.closedAgents.delete(id);
      if (since < this.openedAt) return;
      const name = item.agent_path;
      const label = typeof name === "string" && /^\/root\/[\w./-]{1,128}$/.test(name) ? name.slice(6) : "Codex agent";
      const word = (v: unknown) => typeof v === "string" && /^[\w.-]{1,80}$/.test(v) ? v : "";
      // "model effort": without a model the effort would be read as one.
      const model = word(item.model) && [item.model, word(item.reasoning_effort)].filter(Boolean).join(" ");
      remember(this.agents, { id, kind: "agent", label, since, model });
    } catch { /* malformed or partial rollout item */ }
  }

  // The tool's own result header says the command outlived its call. A
  // line printed by the command after "Output:" cannot make it a task.
  private noteTerminal(line: string): void {
    if (!line.includes('"response_item"') || !line.includes('"call_id"') ||
        (!line.includes('"exec_command"') && !line.includes("Process running with session ID "))) return;
    try {
      const { timestamp, type, payload } = JSON.parse(line);
      const id = payload?.call_id;
      if (type !== "response_item" || typeof id !== "string" || !/^[\w-]{1,128}$/.test(id)) return;
      if (payload.type === "function_call" && payload.name === "exec_command") {
        const since = Date.parse(timestamp);
        if (Number.isFinite(since)) remember(this.pending, { id, kind: "shell", since, label: commandLabel(payload.arguments) });
      } else if (payload.type === "function_call_output" && typeof payload.output === "string") {
        const call = this.pending.get(id);
        if (!call) return;
        this.pending.delete(id);
        const terminal = /^(?:Chunk ID: [\w-]+\n)?Wall time: [\d.]+ seconds\nProcess running with session ID (\d{1,12})\n/.exec(payload.output)?.[1];
        if (terminal) remember(this.background, { ...call, terminal });
      }
    } catch { /* malformed or partial rollout item */ }
  }

  async poll(): Promise<CodexRolloutEvent[]> {
    if (this.reading) return [];
    this.reading = true;
    let handle: Awaited<ReturnType<typeof fs.open>> | undefined;
    try {
      handle = await fs.open(this.path, "r");
      const { size } = await handle.stat();
      let skipFirstLine = false;
      if (this.offset === null) {
        this.offset = Math.max(0, size - INITIAL_LOOKBACK_BYTES);
        skipFirstLine = this.offset > 0;
      }
      if (size < this.offset) {
        this.pending.clear();
        this.background.clear();
        this.agents.clear();
        this.closedAgents.clear();
        // Replaced or truncated: start over at the new end.
        this.offset = size;
        this.partial = Buffer.alloc(0);
        return [];
      }
      if (size === this.offset) return [];
      const length = Math.min(size - this.offset, MAX_READ_BYTES);
      const buffer = Buffer.alloc(length);
      const { bytesRead } = await handle.read(buffer, 0, length, this.offset);
      this.offset += bytesRead;
      let data = Buffer.concat([this.partial, buffer.subarray(0, bytesRead)]);
      if (skipFirstLine) {
        const newline = data.indexOf(0x0a);
        data = newline < 0 ? Buffer.alloc(0) : data.subarray(newline + 1);
      }
      const lastNewline = data.lastIndexOf(0x0a);
      if (lastNewline < 0) {
        this.partial = data.length > MAX_READ_BYTES ? Buffer.alloc(0) : data;
        return [];
      }
      const complete = data.subarray(0, lastNewline).toString("utf8");
      const rest = data.subarray(lastNewline + 1);
      // A line longer than the read cap is a tool output, never an event.
      this.partial = rest.length > MAX_READ_BYTES ? Buffer.alloc(0) : Buffer.from(rest);
      const events: CodexRolloutEvent[] = [];
      for (const line of complete.split("\n")) {
        this.noteTerminal(line);
        this.noteAgent(line);
        const event = parseCodexRolloutLine(line);
        if (event) events.push(event);
      }
      return events;
    } catch {
      return [];
    } finally {
      await handle?.close().catch(() => undefined);
      this.reading = false;
    }
  }
}

import type { PublicAgentRuntime } from "@shared/agent-patterns";
import { redactCredentials } from "./diagnostics/redact";

// The files an agent's edit tools reported changing in a turn, for session
// results. Paths only: raw arguments, tool output and contents are not kept.

const INPUT_LIMIT = 128_000;
const FILE_LIMIT = 64;

type Row = Record<string, unknown>;
interface ChangedFile { path: string; previousPath?: string }
export type EditEvent =
  | { kind: "call" | "applied"; id: string; files: ChangedFile[] }
  | { kind: "result"; id: string; ok: boolean; path?: string };

interface EditEntry { editEvents?: EditEvent[] }

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function displayPath(raw: unknown): string | undefined {
  if (typeof raw !== "string" || raw.length > 512 || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(raw)) return;
  const path = raw.replace(/\\/g, "/").replace(/^\.\//, "");
  if (path.trim() && redactCredentials(path) === path) return path;
}

function validId(id: unknown): id is string {
  return typeof id === "string" && id.length > 0 && id.length <= 256;
}

function decode(value: unknown): unknown {
  if (typeof value !== "string" || value.length > INPUT_LIMIT) return value;
  try { return JSON.parse(value); } catch { return value; }
}

function applyPatchFiles(text: string): ChangedFile[] {
  if (text.length > INPUT_LIMIT) return [];
  const lines = text.trim().split(/\r?\n/);
  if (lines.shift() !== "*** Begin Patch" || lines.pop() !== "*** End Patch") return [];
  const files: ChangedFile[] = [];
  let i = 0;
  while (i < lines.length && files.length < FILE_LIMIT) {
    const header = /^\*\*\* (Add|Delete|Update) File: (.+)$/.exec(lines[i++]);
    if (!header) return [];
    const source = displayPath(header[2]);
    const move = lines[i]?.startsWith("*** Move to: ") ? displayPath(lines[i++].slice(13)) : undefined;
    while (i < lines.length && !lines[i].startsWith("*** ")) {
      const line = lines[i++];
      if (line && !/^(?:@@|[-+ ])/.test(line)) return [];
    }
    if (lines[i] === "*** End of File") i++;
    if (source) files.push(move ? { path: move, previousPath: source } : { path: source });
  }
  return files;
}

function patchCall(id: string, value: unknown): EditEvent | undefined {
  const text = record(value) ? value.patch ?? value.input : value;
  if (typeof text !== "string") return;
  const files = applyPatchFiles(text);
  if (files.length) return { id, kind: "call", files };
}

function codexEvent(row: Row): EditEvent | undefined {
  const payload = row.payload;
  if (!record(payload)) return;
  if (row.type === "event_msg") {
    // Paginated rollouts use FileChange items, older ones use patch_apply_end.
    const item = payload.type === "item_completed" && record(payload.item) &&
      payload.item.type === "FileChange" ? payload.item : undefined;
    if (!item && payload.type !== "patch_apply_end") return;
    const event = item ?? payload;
    const id = item ? item.id : payload.call_id;
    if (!validId(id)) return;
    const completed = event.status === undefined ? event.success === true : event.status === "completed";
    if (!completed || event.success === false) {
      return { id, kind: "result", ok: false };
    }
    const files: ChangedFile[] = [];
    if (record(event.changes)) {
      for (const [raw, change] of Object.entries(event.changes)) {
        if (files.length === FILE_LIMIT) break;
        const source = displayPath(raw);
        if (!source || !record(change)) continue;
        const move = displayPath(change.move_path);
        if (change.type !== "update" && change.type !== "add" && change.type !== "delete") continue;
        files.push(move ? { path: move, previousPath: source } : { path: source });
      }
    }
    return files.length ? { id, kind: "applied", files } : { id, kind: "result", ok: true };
  }
  const id = payload.call_id;
  if (row.type !== "response_item" || !validId(id)) return;
  if (payload.type === "custom_tool_call" || payload.type === "function_call") {
    if (payload.name === "apply_patch") return patchCall(id, payload.input ?? decode(payload.arguments));
  } else if (payload.type === "custom_tool_call_output" || payload.type === "function_call_output") {
    const output = typeof payload.output === "string" && payload.output.startsWith("{")
      ? decode(payload.output) : payload.output;
    const summary = record(output) ? output.output : output;
    if (typeof summary !== "string" || !/^Success\. Updated the following files:/.test(summary)) return;
    const metadata = record(output) && record(output.metadata) ? output.metadata : undefined;
    return { id, kind: "result", ok: payload.success !== false && (!metadata || metadata.exit_code === 0) };
  }
}

function editCall(id: string, name: unknown, input: unknown): EditEvent | undefined {
  if (name === "apply_patch") return patchCall(id, input);
  if (typeof name !== "string" || !record(input)) return;
  const path = displayPath(input.file_path ?? input.path ?? input.filePath ?? input.notebook_path);
  if (!path) return;
  if (!/^(?:edit|multiedit|multi_edit|search_replace|write|write_file|notebookedit|hashline_edit)$/i.test(name)) return;
  return { id, kind: "call", files: [{ path }] };
}

function claudeResult(id: string, part: Row, result: unknown): EditEvent {
  const info = record(result) ? result : undefined;
  const confirmed = typeof part.content === "string" &&
    /^(?:File created successfully|The file .+ has been (?:updated|created)(?: successfully)?\.)/.test(part.content);
  const ok = !part.is_error && !info?.error && info?.success !== false &&
    (!!info || part.is_error === false || confirmed);
  const event: EditEvent = { id, kind: "result", ok };
  if (!info || !ok) return event;
  const path = displayPath(info.filePath);
  if (path) event.path = path;
  return event;
}

function messageEvents(runtime: PublicAgentRuntime, row: Row): EditEvent[] {
  if (runtime === "grok") {
    if (row.type === "tool_result" && validId(row.tool_call_id)) {
      // Grok's chat history can lack a success flag. A result alone also
      // accompanies declined edits, so require a native confirmation.
      const ok = !row.is_error && row.success !== false && (row.success === true ||
        typeof row.content === "string" && /^(?:The file .+ has been (?:updated|created)(?: successfully)?\.|Success\. Updated the following files:)/.test(row.content));
      return [{ id: row.tool_call_id, kind: "result", ok }];
    }
    if (row.type !== "assistant" || !Array.isArray(row.tool_calls)) return [];
    const calls: EditEvent[] = [];
    for (const call of row.tool_calls.slice(0, FILE_LIMIT)) {
      if (!record(call) || !validId(call.id)) continue;
      const event = editCall(call.id, call.name, decode(call.arguments));
      if (event) calls.push(event);
    }
    return calls;
  }
  const message = row.message;
  if (!record(message)) return [];
  const pi = (runtime === "pi" || runtime === "omp") && row.type === "message";
  if (pi && message.role === "toolResult" && validId(message.toolCallId)) {
    const ok = message.isError === false;
    return [{ id: message.toolCallId, kind: "result", ok }];
  }
  if (!Array.isArray(message.content)) return [];
  const events: EditEvent[] = [];
  for (const part of message.content.slice(0, FILE_LIMIT)) {
    if (!record(part)) continue;
    if (runtime === "claude" && row.type === "user" && part.type === "tool_result" && validId(part.tool_use_id)) {
      events.push(claudeResult(part.tool_use_id, part, message.content.length === 1 ? row.toolUseResult : undefined));
    } else if (validId(part.id)) {
      const claudeCall = runtime === "claude" && row.type === "assistant" && part.type === "tool_use";
      if (!claudeCall && !(pi && message.role === "assistant" && part.type === "toolCall")) continue;
      const call = editCall(part.id, part.name, claudeCall ? part.input : part.arguments);
      if (call) events.push(call);
    }
  }
  return events;
}

export function parseEditEvents(runtime: PublicAgentRuntime, row: Row): EditEvent[] | undefined {
  if (row.isSidechain || row.isMeta || row.isCompactSummary || row.isVisibleInTranscriptOnly) return;
  if (runtime === "codex") {
    const event = codexEvent(row);
    return event && [event];
  }
  const events = messageEvents(runtime, row);
  return events.length ? events : undefined;
}

/** Appends share entry objects with the last successful read, so replace, never mutate. */
export function boundEditHistory<T extends EditEntry>(entries: T[]): void {
  let metadata = 180_000;
  for (let i = entries.length - 1; i >= 0; i--) {
    const events = entries[i].editEvents;
    if (!events) continue;
    for (const event of events) {
      metadata -= event.id.length + 32;
      if (event.kind === "result") metadata -= event.path?.length ?? 0;
      else for (const file of event.files) metadata -= file.path.length + (file.previousPath?.length ?? 0) + 32;
    }
    if (metadata < 0) entries[i] = { ...entries[i], editEvents: undefined };
  }
}

/** Entries belong to one active user turn in chronological order. Codex
 * records the same edit as a tool pair and as a native applied event. */
export function turnFiles(entries: readonly EditEntry[]): string[] {
  const calls = new Map<string, ChangedFile[]>();
  const applied = new Map<string, ChangedFile[]>();
  const failed = new Set<string>();
  for (const { editEvents } of entries) {
    for (const event of editEvents ?? []) {
      if (event.kind === "call") calls.set(event.id, event.files);
      else if (event.kind === "applied") applied.set(event.id, event.files);
      else if (event.kind === "result") {
        if (!event.ok) { failed.add(event.id); continue; }
        const files = calls.get(event.id);
        if (!files || applied.has(event.id)) continue;
        const { path } = files[0];
        if (event.path && event.path !== path && !event.path.endsWith("/" + path)) continue;
        applied.set(event.id, event.path && files.length === 1 ? [{ path: event.path }] : files);
      }
    }
  }
  const paths = new Set<string>();
  for (const [id, changes] of applied) {
    if (failed.has(id)) continue;
    for (const { path, previousPath = path } of changes) {
      const known = paths.has(previousPath);
      if (known && previousPath !== path) paths.delete(previousPath);
      if (known || paths.size < FILE_LIMIT) paths.add(path);
    }
  }
  return [...paths];
}

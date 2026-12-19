import type { PublicAgentRuntime } from "@shared/agent-patterns";
import type { PaneChatFile } from "@shared/pane-chat-files";
import {
  applyPatchFiles, claudePatch, displayPath, FILE_LIMIT, INPUT_LIMIT, PATCH_LIMIT, piPatch,
  protectedPath, record, replacements, unifiedPatch, wholeFile, type EditDetails,
} from "./pane-chat-patches";

type Row = Record<string, unknown>;
export type PaneEditEvent =
  | { kind: "call" | "applied"; id: string; files: PaneChatFile[] }
  | { kind: "result"; id: string; ok: boolean; details?: EditDetails; path?: string };

interface EditEntry { editEvents?: PaneEditEvent[] }

function validId(id: unknown): id is string {
  return typeof id === "string" && id.length > 0 && id.length <= 256;
}

function decode(value: unknown): unknown {
  if (typeof value !== "string" || value.length > INPUT_LIMIT) return value;
  try { return JSON.parse(value); } catch { return value; }
}

function patchCall(id: string, value: unknown): PaneEditEvent | undefined {
  const text = record(value) ? value.patch ?? value.input : value;
  if (typeof text !== "string") return;
  const files = applyPatchFiles(text);
  if (files.length) return { id, kind: "call", files };
}

function codexEvent(row: Row): PaneEditEvent | undefined {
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
    const files: PaneChatFile[] = [];
    if (record(event.changes)) {
      for (const [raw, change] of Object.entries(event.changes)) {
        if (files.length === FILE_LIMIT) break;
        const source = displayPath(raw);
        if (!source || !record(change)) continue;
        const move = displayPath(change.move_path);
        const file: PaneChatFile = move ? { path: move, previousPath: source } : { path: source };
        if (change.type !== "update" && change.type !== "add" && change.type !== "delete") continue;
        if (!protectedPath(source) && !protectedPath(file.path)) {
          if (change.type !== "update") Object.assign(file, wholeFile(change.content, change.type === "delete"));
          else if (typeof change.unified_diff === "string") Object.assign(file, unifiedPatch(change.unified_diff));
        }
        files.push(file);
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

function editCall(id: string, name: unknown, input: unknown): PaneEditEvent | undefined {
  if (name === "apply_patch") return patchCall(id, input);
  if (typeof name !== "string" || !record(input)) return;
  const path = displayPath(input.file_path ?? input.path ?? input.filePath ?? input.notebook_path);
  if (!path) return;
  const edit = /^(?:edit|multiedit|multi_edit|search_replace)$/i.test(name);
  if (!edit && !/^(?:write|write_file|notebookedit|hashline_edit)$/i.test(name)) return;
  const file: PaneChatFile = { path };
  if (edit && !protectedPath(path)) {
    const edits = decode(input.edits);
    Object.assign(file, replacements(Array.isArray(edits) ? edits : [input]));
  }
  return { id, kind: "call", files: [file] };
}

function claudeResult(id: string, part: Row, result: unknown): PaneEditEvent {
  const info = record(result) ? result : undefined;
  const confirmed = typeof part.content === "string" &&
    /^(?:File created successfully|The file .+ has been (?:updated|created)(?: successfully)?\.)/.test(part.content);
  const ok = !part.is_error && !info?.error && info?.success !== false &&
    (!!info || part.is_error === false || confirmed);
  const event: PaneEditEvent = { id, kind: "result", ok };
  if (!info || !ok) return event;
  const path = displayPath(info.filePath);
  if (path) event.path = path;
  if (path && protectedPath(path)) return event;
  if (Array.isArray(info.structuredPatch) && info.structuredPatch.length) {
    event.details = claudePatch(info.structuredPatch);
  } else if (info.type === "create") {
    event.details = wholeFile(info.content);
  } else if (info.userModified || info.replaceAll) {
    event.details = {};
  }
  return event;
}

function messageEvents(runtime: PublicAgentRuntime, row: Row): PaneEditEvent[] {
  if (runtime === "grok") {
    if (row.type === "tool_result" && validId(row.tool_call_id)) {
      // Grok's chat history can lack a success flag. A result alone also
      // accompanies declined edits, so require a native confirmation.
      const ok = !row.is_error && row.success !== false && (row.success === true ||
        typeof row.content === "string" && /^(?:The file .+ has been (?:updated|created)(?: successfully)?\.|Success\. Updated the following files:)/.test(row.content));
      return [{ id: row.tool_call_id, kind: "result", ok }];
    }
    if (row.type !== "assistant" || !Array.isArray(row.tool_calls)) return [];
    const calls: PaneEditEvent[] = [];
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
    const event: PaneEditEvent = { id: message.toolCallId, kind: "result", ok };
    if (ok && record(message.details)) {
      const { patch, diff } = message.details;
      if (typeof patch === "string") event.details = unifiedPatch(patch);
      else if (typeof diff === "string") event.details = piPatch(diff);
    }
    return [event];
  }
  if (!Array.isArray(message.content)) return [];
  const events: PaneEditEvent[] = [];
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

/** Project only edit metadata. Never keep raw arguments, tool output or file snapshots. */
export function parsePaneEditEvents(runtime: PublicAgentRuntime, row: Row): PaneEditEvent[] | undefined {
  if (row.isSidechain || row.isMeta || row.isCompactSummary || row.isVisibleInTranscriptOnly) return;
  if (runtime === "codex") {
    const event = codexEvent(row);
    return event && [event];
  }
  const events = messageEvents(runtime, row);
  return events.length ? events : undefined;
}

/** Keep older counts when previews no longer fit in the cached tail. Appends
 * share entry objects with the last successful read, so replace, never mutate. */
export function boundPaneEditHistory<T extends EditEntry>(entries: T[]): void {
  let previews = 240_000;
  let metadata = 180_000;
  for (let i = entries.length - 1; i >= 0; i--) {
    const events = entries[i].editEvents;
    if (!events) continue;
    const bounded = events.map(event => {
      metadata -= event.id.length + 32;
      if (event.kind === "result") {
        metadata -= event.path?.length ?? 0;
        return event.details ? { ...event, details: fit(event.details) } : event;
      }
      return { ...event, files: event.files.map(file => {
        metadata -= file.path.length + (file.previousPath?.length ?? 0) + 32;
        return fit(file);
      }) };
    });
    entries[i] = { ...entries[i], editEvents: metadata < 0 ? undefined : bounded };
  }

  function fit<T extends EditDetails>(file: T): T {
    if (!file.patch || (previews -= file.patch.length) >= 0) return file;
    return { ...file, patch: undefined, truncated: true };
  }
}

function combine(prior: PaneChatFile, file: PaneChatFile): PaneChatFile {
  const merged: PaneChatFile = { path: file.path };
  const previous = prior.previousPath ?? file.previousPath;
  if (previous && previous !== file.path) merged.previousPath = previous;
  if (prior.added !== undefined && file.added !== undefined) merged.added = prior.added + file.added;
  if (prior.removed !== undefined && file.removed !== undefined) merged.removed = prior.removed + file.removed;
  const patch = [prior.patch, file.patch].filter(Boolean).join("\n");
  if (patch) merged.patch = patch.slice(0, PATCH_LIMIT);
  if (prior.truncated || file.truncated || patch.length > PATCH_LIMIT ||
      patch && (!prior.patch || !file.patch)) merged.truncated = true;
  return merged;
}

/** Entries belong to one active user turn in chronological order. Codex
 * records the same edit as a tool pair and as a native applied event. */
export function paneTurnFiles(entries: readonly EditEntry[]): PaneChatFile[] | undefined {
  const calls = new Map<string, PaneChatFile[]>();
  const applied = new Map<string, PaneChatFile[]>();
  const failed = new Set<string>();
  for (const { editEvents } of entries) {
    for (const event of editEvents ?? []) {
      if (event.kind === "call") calls.set(event.id, event.files);
      else if (event.kind === "applied") applied.set(event.id, event.files);
      else if (event.kind === "result") {
        if (!event.ok) { failed.add(event.id); continue; }
        const files = calls.get(event.id);
        if (!files || applied.has(event.id)) continue;
        const file = files[0];
        if (event.path && event.path !== file.path && !event.path.endsWith("/" + file.path)) continue;
        const path = event.path ?? file.path;
        if (files.length === 1 && protectedPath(path)) applied.set(event.id, [{ path }]);
        else if (files.length === 1 && event.details) applied.set(event.id, [{ path, ...event.details }]);
        else applied.set(event.id, files);
      }
    }
  }
  const files = new Map<string, PaneChatFile>();
  for (const [id, changes] of applied) {
    if (failed.has(id)) continue;
    for (const file of changes) {
      const key = file.previousPath ?? file.path;
      const prior = files.get(key);
      if (prior && key !== file.path) files.delete(key);
      if (prior || files.size < FILE_LIMIT) files.set(file.path, prior ? combine(prior, file) : file);
    }
  }
  if (!files.size) return;
  let remaining = 48_000;
  return Array.from(files.values(), file => {
    if (file.patch && (protectedPath(file.path) || file.previousPath && protectedPath(file.previousPath))) {
      return { path: file.path, previousPath: file.previousPath };
    }
    if (!file.patch || (remaining -= file.patch.length) >= 0) return file;
    return { ...file, patch: undefined, truncated: true };
  });
}

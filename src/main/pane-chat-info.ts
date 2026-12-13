// Only loaded when Chat requests details. Keep counters, never transcript
// rows, in the cache. Reading a truncated tail cannot prove a session sum.
import type { Stats } from "node:fs";
import { open, realpath, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { PaneChatInfo } from "@shared/pane-chat-info";
import { livePath, unchanged } from "./pane-chat-messages";
import { boundHistory, projectHistory, transcriptEntry, type FileRuntime, type TranscriptEntry } from "./pane-transcript";
import { endsWithNewlineAt, readJsonlLines } from "./session-search/jsonl-reader";
import { initialTranscriptState } from "./session-search/transcript-parsers";

type Row = Record<string, unknown>;
type Observation = TranscriptEntry & { info: PaneChatInfo };
type Source = FileRuntime | "grok-updates" | "grok-summary";
const READ_LIMIT = 1024 * 1024;
// Turn settings can be many tool outputs behind the latest token report.
const CODEX_EVENTS = /"(?:session_meta|turn_context|task_started|token_count|compacted|context_compacted|thread_rolled_back)"/;
const cache = new Map<string, { file: Stats; info: PaneChatInfo | null }>();

function object(value: unknown): Row | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Row : undefined;
}

function label(value: unknown): value is string {
  return typeof value === "string" && /^[a-zA-Z0-9][a-zA-Z0-9_./:+@\[\]-]{0,127}$/.test(value);
}

function count(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function usage(
  input: unknown, output: unknown, cached: unknown, scope: NonNullable<PaneChatInfo["usageScope"]>,
) {
  if (!count(input) || !count(output) || !count(input + output) || !input && !output) return null;
  return {
    usageScope: scope, inputTokens: input, outputTokens: output,
    ...(count(cached) && cached <= input ? { cachedTokens: cached } : {}),
  };
}

function request(input: unknown, output: unknown, read: unknown, write: unknown): PaneChatInfo | null {
  // Claude and Pi report uncached input separately. Each assistant content
  // block can repeat the same counters, so keep only the latest observation.
  if (!count(input) || !count(output) || read !== undefined && !count(read) ||
      write !== undefined && !count(write)) return null;
  const total = input + (read ?? 0) + (write ?? 0);
  const tokens = usage(total, output, read, "request");
  return tokens && { ...tokens, contextTokens: total + output };
}

function codex(info: PaneChatInfo, row: Row): void {
  const event = object(row.payload);
  if (!event) return;
  if (row.type === "turn_context") {
    if (label(event.model)) info.model = event.model;
    if (label(event.effort)) info.effort = event.effort;
    else delete info.effort;
    return;
  }
  if (row.type !== "event_msg") return;
  if (event.type === "task_started" && count(event.model_context_window) && event.model_context_window) {
    info.contextWindow = event.model_context_window;
  }
  if (event.type !== "token_count") return;
  const report = object(event.info);
  if (!report) return;
  if (count(report.model_context_window) && report.model_context_window) info.contextWindow = report.model_context_window;
  const last = object(report.last_token_usage);
  const total = object(report.total_token_usage);
  // Codex input already includes cache. Reasoning is a subset of output.
  const latest = usage(last?.input_tokens, last?.output_tokens, last?.cached_input_tokens, "request");
  const session = usage(total?.input_tokens, total?.output_tokens, total?.cached_input_tokens, "session");
  if (count(last?.total_tokens) && last.total_tokens) info.contextTokens = last.total_tokens;
  else if (latest) info.contextTokens = latest.inputTokens + latest.outputTokens;
  if (session || latest) {
    delete info.cachedTokens;
    Object.assign(info, session ?? latest);
  }
}

function assistant(runtime: "pi" | "claude", row: Row): PaneChatInfo {
  const info: PaneChatInfo = {};
  const message = object(row.message);
  if (runtime === "pi") {
    if (row.type === "model_change" && label(row.modelId)) info.model = row.modelId;
    if (row.type === "thinking_level_change" && label(row.thinkingLevel)) info.effort = row.thinkingLevel;
    if (row.type !== "message" || message?.role !== "assistant") return info;
  } else if (row.type !== "assistant" || !message || message.model === "<synthetic>") return info;
  if (label(message.model)) info.model = message.model;
  const effort = runtime === "pi" ? message.thinkingLevel : row.perTurnEffort ?? row.effort;
  if (label(effort)) info.effort = effort;
  const tokens = object(message.usage);
  if (!tokens) return info;
  const counts = runtime === "pi"
    ? request(tokens.input, tokens.output, tokens.cacheRead, tokens.cacheWrite)
    : request(tokens.input_tokens, tokens.output_tokens, tokens.cache_read_input_tokens, tokens.cache_creation_input_tokens);
  return { ...info, ...counts };
}

function grokModel(model: unknown, effort: unknown): PaneChatInfo {
  const info: PaneChatInfo = {};
  if (label(model)) info.model = model;
  if (label(effort)) info.effort = effort;
  return info;
}

// Before the first answer only the summary records the selected model.
async function grokSummary(path: string, sessionId: string, size: number): Promise<PaneChatInfo | null> {
  if (size > 64 * 1024) return null;
  const handle = await open(path, "r");
  try {
    const data = Buffer.alloc(size);
    if ((await handle.read(data, 0, size, 0)).bytesRead !== size) return null;
    const row = object(JSON.parse(data.toString("utf8")));
    if (!row || object(row.info)?.id !== sessionId) return null;
    const info = grokModel(row.current_model_id, row.reasoning_effort);
    return Object.keys(info).length ? info : null;
  } finally {
    await handle.close();
  }
}

async function readInfo(path: string, runtime: Source, sessionId: string, size: number): Promise<PaneChatInfo | null> {
  if (runtime === "grok-summary") return grokSummary(path, sessionId, size);
  const state = initialTranscriptState();
  const entries: Observation[] = [];
  let info: PaneChatInfo = {};
  const start = Math.max(0, size - (runtime === "codex" ? 4 : 1) * READ_LIMIT);
  // A tail seek can skip the session ID or a Codex subagent marker. Check
  // the header independently without scanning the intervening history.
  if (start && (runtime === "codex" || runtime === "pi")) {
    await readJsonlLines(path, 0, {
      end: READ_LIMIT,
      onLine(line) {
        transcriptEntry(line, runtime, state);
        return false;
      },
    });
    if (state.rejected || state.sessionId !== sessionId) return null;
  }
  await readJsonlLines(path, start, {
    end: size, skipInitialFragment: start > 0 && !await endsWithNewlineAt(path, start),
    onLine(line) {
      if (runtime === "codex" && !CODEX_EVENTS.test(line)) return;
      if (runtime === "grok-updates" && !line.includes('"_x.ai/session/update"')) return;
      const row = object(JSON.parse(line));
      if (!row) return;
      if (runtime === "grok-updates") {
        const params = object(row.params);
        const update = object(params?.update);
        if (row.method !== "_x.ai/session/update" || params?.sessionId !== sessionId || !update) return;
        if (update.sessionUpdate === "rewind_marker") info = {};
        if (update.sessionUpdate !== "turn_completed") return;
        const tokens = object(update.usage);
        info = usage(tokens?.inputTokens, tokens?.outputTokens, tokens?.cachedReadTokens, "turn") ?? {};
        if (tokens?.modelCalls === 1 && count(tokens.totalTokens) && tokens.totalTokens) info.contextTokens = tokens.totalTokens;
        return;
      }
      if (runtime === "grok") {
        if (row.type === "assistant") info = grokModel(row.model_id, row.reasoning_effort);
        return;
      }
      if (runtime === "claude" && row.isSidechain === true) return;
      if (runtime === "claude" && row.sessionId !== undefined && row.sessionId !== sessionId) {
        // A fork can copy the source session's records into the new file.
        entries.length = 0;
        return;
      }
      const entry = transcriptEntry(line, runtime, state, row);
      if (state.rejected || state.sessionId && state.sessionId !== sessionId) return false;
      if (runtime === "codex") {
        if (entry?.rollback) info = {};
        if (row.type === "compacted" || object(row.payload)?.type === "context_compacted") delete info.contextTokens;
        codex(info, row);
        return;
      }
      if (row.type === "compaction" || row.subtype === "compact_boundary") entries.length = 0;
      const observation = assistant(runtime, row);
      if (entry || Object.keys(observation).length) entries.push({ ...entry, info: observation });
    },
  });
  if (state.rejected || state.sessionId && state.sessionId !== sessionId) return null;
  // Pi and Claude can fork or rewind in place. Follow the same active
  // branch as Chat, newest first, including entries without visible prose.
  if (entries.length) {
    boundHistory(entries);
    projectHistory(entries, false, ({ info: observation }) => {
      if (observation.model) info.model ??= observation.model;
      if (observation.effort) info.effort ??= observation.effort;
      if (!info.usageScope && observation.usageScope) info = { ...observation, ...info };
    });
  }
  return Object.keys(info).length ? info : null;
}

async function cachedInfo(path: string, runtime: Source, sessionId: string) {
  const file = await stat(path);
  if (!file.isFile() || !file.size) return null;
  const key = JSON.stringify([runtime, sessionId, path]);
  const prior = cache.get(key);
  if (prior && unchanged(prior.file, file)) return prior.info;
  const info = await readInfo(path, runtime, sessionId, file.size);
  if (!unchanged(file, await stat(path))) return null;
  cache.delete(key);
  if (cache.size >= 24) cache.delete(cache.keys().next().value!);
  cache.set(key, { file, info });
  return info;
}

export async function transcriptInfo(paneId: string, runtime: FileRuntime, sessionId: string): Promise<PaneChatInfo | null> {
  const path = await livePath(paneId, runtime, sessionId);
  if (!path) return null;
  const info = await cachedInfo(path, runtime, sessionId);
  if (runtime !== "grok") return info;
  const sibling = async (name: string, source: Source) => {
    const file = join(dirname(path), name);
    if (await realpath(file).catch(() => null) !== file) return null;
    return cachedInfo(file, source, sessionId).catch(() => null);
  };
  const selected = await sibling("summary.json", "grok-summary");
  const model = selected ? { ...info, ...selected } : info;
  const counts = await sibling("updates.jsonl", "grok-updates");
  return counts ? { ...model, ...counts } : model;
}

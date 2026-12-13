// Only loaded when Chat requests details. Keep counters, never transcript
// rows, in the cache. Reading a truncated tail cannot prove a session sum.
import type { Stats } from "node:fs";
import { realpath, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { PaneChatInfo } from "@shared/pane-chat-info";
import { livePath, unchanged } from "./pane-chat-messages";
import { boundHistory, projectHistory, transcriptEntry, type FileRuntime, type TranscriptEntry } from "./pane-transcript";
import { endsWithNewlineAt, readJsonlLines } from "./session-search/jsonl-reader";
import { initialTranscriptState } from "./session-search/transcript-parsers";

type Row = Record<string, unknown>;
type Observation = TranscriptEntry & { info?: PaneChatInfo };
const READ_LIMIT = 1024 * 1024;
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
  input: unknown, output: unknown, cached: unknown, scope: PaneChatInfo["usageScope"],
): PaneChatInfo | null {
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
  else if (latest) info.contextTokens = latest.inputTokens! + latest.outputTokens!;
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

async function readInfo(
  path: string, runtime: FileRuntime | "grok-updates", sessionId: string, size: number,
): Promise<PaneChatInfo | null> {
  const state = initialTranscriptState();
  const entries: Observation[] = [];
  let info: PaneChatInfo = {};
  const start = Math.max(0, size - READ_LIMIT);
  await readJsonlLines(path, start, {
    end: size, skipInitialFragment: start > 0 && !await endsWithNewlineAt(path, start),
    onLine(line) {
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
        if (row.type !== "assistant") return;
        info = {};
        if (label(row.model_id)) info.model = row.model_id;
        if (label(row.reasoning_effort)) info.effort = row.reasoning_effort;
        return;
      }
      if (runtime === "claude" && row.isSidechain === true) return;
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
  boundHistory(entries);
  projectHistory(entries, false, (entry) => {
    if (!entry.info) return;
    info.model ??= entry.info.model;
    info.effort ??= entry.info.effort;
    if (!info.usageScope && entry.info.usageScope) {
      info = { ...entry.info, ...info };
    }
  });
  return Object.values(info).some(value => value !== undefined) ? info : null;
}

async function cachedInfo(path: string, runtime: FileRuntime | "grok-updates", sessionId: string) {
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
  const updates = join(dirname(path), "updates.jsonl");
  if (await realpath(updates).catch(() => null) !== updates) return info;
  const counts = await cachedInfo(updates, "grok-updates", sessionId).catch(() => null);
  return counts ? { ...info, ...counts } : info;
}

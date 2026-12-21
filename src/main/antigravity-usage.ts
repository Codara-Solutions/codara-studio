import { lstatSync, realpathSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import type { PaneChatInfo } from "@shared/pane-chat-info";
import type { UsageRecord } from "@shared/usage-analytics";
import { isSafeSessionId } from "@shared/session-search";
import {
  ANTIGRAVITY_SUMMARY_DB, antigravityCliDir, openCurrentSummaryDatabase, summaryWorkspaceFolder,
} from "./session-search/antigravity-summaries";

// agy stores CortexStepGeneratorMetadata in gen_metadata. Skip variable-length
// fields in place: the model request can contain the entire prompt and tool output.
function fields(bytes: Uint8Array, select: number[]): Map<number, number | Uint8Array> {
  const values = new Map<number, number | Uint8Array>();
  let pos = 0;
  function integer() {
    let n = 0;
    for (let i = 0; i < 10 && pos < bytes.length; i++) {
      const b = bytes[pos++];
      n += (b & 127) * 2 ** (7 * i);
      if (b < 128) return n;
    }
    throw new Error("Missing varint");
  }
  while (pos < bytes.length) {
    const tag = integer();
    if (tag < 8 || tag > 0xffffffff) throw new Error("Invalid tag");
    const id = tag >>> 3;
    const wire = tag & 7;
    const wanted = select.includes(id);
    if (wire === 0) {
      const n = integer();
      if (wanted) values.set(id, n);
    } else if (wire === 2) {
      const length = integer();
      const end = pos + length;
      if (wanted) values.set(id, bytes.subarray(pos, end));
      pos = end;
    } else if (wire === 1 || wire === 5) pos += wire === 1 ? 8 : 4;
    else throw new Error("Unknown wire type");
    if (pos > bytes.length) throw new Error("Truncated metadata");
  }
  return values;
}

function request(data: Uint8Array): PaneChatInfo | null {
  const chat = fields(data, [1]).get(1);
  if (!(chat instanceof Uint8Array)) return null;
  const usage = fields(chat, [4]).get(4);
  if (!(usage instanceof Uint8Array)) return null;
  // ModelUsageStats stores cache reads and writes separately from fresh input.
  // Thinking tokens are already part of output.
  const stats = fields(usage, [2, 3, 4, 5]);
  const numbers = [2, 3, 4, 5].map(id => stats.get(id) ?? 0);
  if (!numbers.every((n): n is number => typeof n === "number" && Number.isSafeInteger(n))) return null;
  const [fresh, outputTokens, writes, cachedTokens] = numbers;
  const inputTokens = fresh + writes + cachedTokens;
  if (!inputTokens || !outputTokens || !Number.isSafeInteger(inputTokens + outputTokens)) return null;
  return { usageScope: "request", inputTokens, cachedTokens, outputTokens };
}

/** Project metadata is optional and can change independently of the conversation. */
export function antigravityProjects(conversations: string): Map<string, string> {
  const projects = new Map<string, string>();
  const file = join(dirname(conversations), ANTIGRAVITY_SUMMARY_DB);
  try {
    if (!lstatSync(file).isFile()) return projects;
    const db = openCurrentSummaryDatabase(file);
    try {
      const rows = db.prepare("SELECT conversation_id, workspace_uris FROM conversation_summaries");
      for (const row of rows.iterate()) {
        const cwd = summaryWorkspaceFolder(row.workspace_uris);
        if (cwd && typeof row.conversation_id === "string") projects.set(row.conversation_id, cwd);
      }
    } finally {
      db.close();
    }
  } catch { /* Missing or busy. Never infer a workspace from the conversation title. */ }
  return projects;
}

function requestId(value: unknown): string | null {
  return value instanceof Uint8Array && value.length > 0 && value.length <= 256
    ? Buffer.from(value).toString("base64") : null;
}

/**
 * Both tables carry ModelUsageStats. Only steps have a timestamp, and only
 * gen_metadata has the model name. Join on the request id, never on row
 * order: tools and other steps can occur between any two model requests.
 */
export function antigravityHistory(file: string): UsageRecord[] | null {
  const sessionId = basename(file, ".db");
  if (!isSafeSessionId(sessionId) || sessionId === "continue") return null;
  const records: UsageRecord[] = [];
  try {
    if (!lstatSync(file).isFile()) return null;
    const db = openCurrentSummaryDatabase(file);
    try {
      const parents = db.prepare("SELECT cascade_id FROM trajectory_meta LIMIT 2").all();
      if (parents.length !== 1 || parents[0].cascade_id !== sessionId) return null;
      const models = new Map<string, string>();
      // Iterate one blob at a time. An unusually large model request can
      // still contribute timed counts, even when its model is unavailable.
      const generations = db.prepare("SELECT data FROM gen_metadata WHERE length(data) <= 8388608");
      for (const { data } of generations.iterate()) {
        if (!(data instanceof Uint8Array)) continue;
        const chat = fields(data, [1]).get(1);
        if (!(chat instanceof Uint8Array)) continue;
        const generation = fields(chat, [4, 19]);
        const usage = generation.get(4);
        const name = generation.get(19);
        if (!(usage instanceof Uint8Array) || !(name instanceof Uint8Array) || name.length > 256) continue;
        const id = requestId(fields(usage, [7]).get(7));
        const model = Buffer.from(name).toString("utf8");
        if (id && /^[\w./:@+-]+$/.test(model)) models.set(id, model);
      }
      const steps = db.prepare("SELECT metadata FROM steps WHERE length(metadata) <= 8388608");
      for (const { metadata } of steps.iterate()) {
        if (!(metadata instanceof Uint8Array)) continue;
        const step = fields(metadata, [1, 9]);
        const time = step.get(1);
        const usage = step.get(9);
        if (!(time instanceof Uint8Array) || !(usage instanceof Uint8Array)) continue;
        const clock = fields(time, [1, 2]);
        const seconds = clock.get(1);
        const nanos = clock.get(2) ?? 0;
        if (typeof seconds !== "number" || typeof nanos !== "number" || nanos >= 1e9) continue;
        const timestampMs = seconds * 1000 + Math.floor(nanos / 1e6);
        if (!Number.isFinite(new Date(timestampMs).getTime())) continue;
        const stats = fields(usage, [2, 3, 4, 5, 7, 9]);
        const id = requestId(stats.get(7));
        const counts = [2, 3, 4, 5, 9].map(key => stats.get(key) ?? 0);
        if (!counts.every((n): n is number => typeof n === "number" && Number.isSafeInteger(n))) continue;
        const [fresh, output, writes, reads, thinking] = counts;
        if (!fresh && !output && !writes && !reads) continue;
        records.push({
          provider: "antigravity", sessionId, timestampMs, project: null,
          model: (id && models.get(id)) || "Unknown model",
          totals: {
            uncachedInputTokens: fresh, outputTokens: output, cacheCreationTokens: writes,
            cachedInputTokens: reads, reasoningTokens: Math.min(output, thinking),
          },
          reportedCostUsd: null,
          dedupeKey: id ? "antigravity:" + id : null,
        });
      }
    } finally {
      db.close();
    }
    return records;
  } catch {
    // Unknown formats and busy databases must be retried on the next scan.
    return null;
  }
}

export function antigravityUsage(id: string, dir = antigravityCliDir()): PaneChatInfo | null {
  if (!isSafeSessionId(id) || id === "continue") return null;
  try {
    const file = join(realpathSync(dir), "conversations", id + ".db");
    if (!lstatSync(file).isFile() || realpathSync(file) !== file) return null;
    const db = openCurrentSummaryDatabase(file);
    try {
      const parents = db.prepare("SELECT cascade_id FROM trajectory_meta LIMIT 2").all();
      if (parents.length !== 1 || parents[0].cascade_id !== id) return null;
      const recent = db.prepare("SELECT idx, length(data) AS bytes FROM gen_metadata ORDER BY idx DESC LIMIT 20").all();
      const entry = db.prepare("SELECT data FROM gen_metadata WHERE idx = ? AND length(data) = ?");
      let remaining = 4 * 1024 * 1024;
      for (const { idx, bytes } of recent) {
        if (typeof idx !== "number" || typeof bytes !== "number" || bytes > remaining) return null;
        remaining -= bytes;
        const data = entry.all(idx, bytes)[0]?.data;
        if (!(data instanceof Uint8Array)) return null;
        const found = request(data);
        if (found) return found;
      }
    } finally {
      db.close();
    }
  } catch { /* Missing, busy or unfamiliar databases provide no verified counts. */ }
  return null;
}

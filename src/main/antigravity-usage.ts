import { lstatSync, realpathSync } from "node:fs";
import { join } from "node:path";
import type { PaneChatInfo } from "@shared/pane-chat-info";
import { isSafeSessionId } from "@shared/session-search";
import { antigravityCliDir, openCurrentSummaryDatabase } from "./session-search/antigravity-summaries";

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

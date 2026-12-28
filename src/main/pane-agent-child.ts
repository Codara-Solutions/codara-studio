import { realpath, stat } from "node:fs/promises";
import { join } from "node:path";
import type { PaneAgentTarget } from "@shared/pane-agent";
import { openCodexChildren } from "./codex-session-tracker";
import { redactCredentials } from "./diagnostics/redact";
import { readPaneChildren } from "./pane-agent";
import { livePath } from "./pane-transcript-reader";
import { readJsonlLines } from "./session-search/jsonl-reader";
import { cleanIndexText } from "./session-search/transcript-parsers";

async function source(target: PaneAgentTarget, id: string) {
  const { runtime, paneId, sessionId } = target;
  if (!sessionId || (runtime !== "codex" && runtime !== "claude") || typeof id !== "string" ||
      !/^[\w-]{1,128}$/.test(id)) return null;
  if (!(await readPaneChildren(target)).some(child => child.id === "native-" + id)) return null;
  const parent = await livePath(paneId, runtime, sessionId);
  if (!parent) return null;
  const path = runtime === "claude"
    ? join(parent.slice(0, -6), "subagents", "agent-" + id + ".jsonl")
    : openCodexChildren(paneId, sessionId, parent).find(child => child.id === id)?.transcriptPath;
  return path && await realpath(path) === path ? path : null;
}

// Native agents share the parent's terminal. Inspect only the latest
// assistant text, on request, without resuming or sending anything.
export async function inspectNativeChild(target: PaneAgentTarget, id: string): Promise<string[]> {
  const path = await source(target, id);
  if (!path) return [];
  const file = await stat(path);
  if (!file.isFile()) return [];
  const start = Math.max(0, file.size - 192 * 1024);
  const replies: string[] = [];
  await readJsonlLines(path, start, {
    end: file.size, skipInitialFragment: start > 0,
    onLine(line) {
      if (!line.includes('"assistant"')) return;
      try {
        const row = JSON.parse(line);
        const message = target.runtime === "claude"
          ? row.type === "assistant" && row.message
          : row.type === "response_item" && row.payload?.type === "message" && row.payload;
        if (message?.role !== "assistant" || !Array.isArray(message.content)) return;
        for (const part of message.content) {
          if (!["text", "output_text"].includes(part?.type) || typeof part.text !== "string") continue;
          const text = cleanIndexText(part.text, true);
          if (text) replies.push(redactCredentials(text.slice(0, 2000)));
        }
      } catch { /* An incomplete entry has no text to show. */ }
    },
  });
  return await source(target, id) === path ? replies.slice(-4) : [];
}

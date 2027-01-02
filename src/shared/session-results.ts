import { catchUpAskedHeadline, catchUpIsOwnPrompt } from "./catch-up-asked";
import { catchUpSubjectState } from "./catch-up-summary";
import { previewKindForPath } from "./preview-kind";
import { CREDENTIAL_HOME_PATHS, isSecretFilePath } from "./secret-files";
import type { SessionTranscriptMessage } from "./session-search";

export interface SessionResult {
  kind: "image" | "report" | "file" | "pull-request" | "workflow-run" | "deployment" | "failed" | "blocker" | "decision";
  text: string;
}

export interface SessionResultGroup {
  index: number;
  request: string;
  requestAt?: number | null;
  at: number | null;
  items: SessionResult[];
}

export interface TranscriptCommand { title: string; failed: boolean }

export interface TranscriptTurn {
  /** Index of the user message that opened the turn. */
  index: number;
  commands: TranscriptCommand[];
  /** Paths the edit tools reported changing. */
  files: string[];
}

export interface ResultFile {
  path: string;
  image?: string;
  excerpt?: string;
}

// A transcript can suggest a file. Only main can decide whether it belongs
// to this checkout, whether it exists and what the preview may read.
export function resultPath(value: string): boolean {
  const path = value.replace(/\\/g, "/");
  if (!path || path.length > 512 || path.trim() !== path || /^[~]|^\/\//.test(path) ||
      /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}*?"<>|#%]/u.test(path) || path.replace(/^[a-z]:\//i, "").includes(":")) return false;
  const lower = "/" + path.toLowerCase() + "/";
  return !isSecretFilePath(path) && !/\/(?:\.\.|\.git|\.env|secrets?|credentials)(?:\.|\/)/.test(lower) &&
    !CREDENTIAL_HOME_PATHS.some(name => lower.includes("/" + name + "/"));
}

export function isResultLink(item: SessionResult): boolean {
  return item.kind === "deployment" || item.kind === "pull-request" || item.kind === "workflow-run";
}

function resultLink(value: string, line: string): SessionResult | null {
  if (!/^https:\/\//i.test(value) || /[\s\\?#\p{Cc}\p{Cf}]/u.test(value) || value.length > 512) return null;
  try {
    const url = new URL(value);
    if (url.username || url.password) return null;
    if (url.host === "github.com" || url.host === "www.github.com") {
      if (/^\/[\w.-]+\/[\w.-]+\/pull\/\d+(?:\/|$)/i.test(url.pathname)) return { kind: "pull-request", text: url.href };
      if (/^\/[\w.-]+\/[\w.-]+\/actions\/runs\/\d+(?:\/|$)/i.test(url.pathname)) return { kind: "workflow-run", text: url.href };
    }
    return /\b(?:deploy(?:ed|ment)?|live|preview|staging|production|release)\b/i.test(line.replace(/https?:\/\/\S+/gi, ""))
      ? { kind: "deployment", text: url.href } : null;
  } catch {
    return null;
  }
}

function isCheckCommand(title: string): boolean {
  const cmd = title.trim().replace(/^(?:[\w]+=\S+\s+|capped\s+|sandboxed\s+)+/, "");
  return /^(?:npm|pnpm|yarn|bun)(?:\s+run)?\s+(?:test|check|typecheck|lint|build)(?:[:\s]|$)/.test(cmd) ||
    /^(?:(?:npx|pnpm exec|bunx)\s+)?(?:playwright test|vitest|jest|tsc|eslint|pytest|python3? -m pytest|node --test|go test|cargo (?:test|check|build))(\s|$)/.test(cmd);
}

function replyResults(text: string, turn?: TranscriptTurn): SessionResult[] {
  const items = new Map<string, SessionResult>();
  const add = (kind: SessionResult["kind"], value: string) => {
    if (!value || items.has(value)) return;
    if (items.size >= 24) {
      // A long list of changed source files can precede the actual report.
      if (kind === "file") return;
      const source = [...items.values()].find(item => item.kind === "file");
      if (!source) return;
      items.delete(source.text);
    }
    items.set(value, { kind, text: value });
  };
  const file = (raw: string, recorded = false) => {
    const value = raw.replace(/^\.\//, "");
    if (!resultPath(value)) return;
    const preview = previewKindForPath(value);
    if (preview === "image") add("image", value);
    else if (/\.(?:mdx?|txt|html?|log|csv|pdf|docx|xlsx|pptx|json)$/i.test(value)) add("report", value);
    else if (recorded || preview || /\.(?:[cm]?[jt]sx?|css|py|go|rs|ya?ml|toml|sql|sh|vue|java|swift)$/i.test(value)) add("file", value);
  };
  const lines = text.replace(/```[\s\S]*?(?:```|$)|~~~[\s\S]*?(?:~~~|$)/g, " ").split(/\r?\n/);
  for (const line of lines) {
    const plain = line.replace(/\*\*|__|`/g, "").replace(/^\s*(?:[-+#]+\s+)?/, "");
    const note = /^(decision|blocker|blocked)\s*[:·-]\s*(.+)/i.exec(plain) ??
      /^\s*\*\*(decision|blocker|blocked)\*\*\s+(.+)/i.exec(line);
    if (note && !/^(?:none|nothing)\b/i.test(note[2])) {
      add(note[1].toLowerCase() === "decision" ? "decision" : "blocker", note[2].slice(0, 240));
    } else if (/\b(?:checks?|build|lint|ci|tests?|typecheck|verified)\b/i.test(plain) && catchUpSubjectState(plain) === "failed") {
      add("failed", plain.slice(0, 240));
    }
    // Consume a whole reference, including its scheme or parent segments.
    // An unsafe prefix must never leave a valid-looking relative suffix.
    for (const match of line.matchAll(/!?\[[^\]\n]{0,240}\]\(([^)\n]+)\)|`([^`\n]+)`|(?<!\S)([^\s`]+)/g)) {
      let value = match[1] ?? match[2] ?? match[3].replace(/[.,;!*)]+$/, "");
      const link = resultLink(value, line);
      if (link) { add(link.kind, link.text); continue; }
      if (match[1]) {
        try { value = decodeURIComponent(value); } catch { continue; }
      }
      file(value.replace(/(?:#L|:)\d+(?::\d+)?$/, ""));
    }
  }
  const checks = new Map<string, boolean>();
  for (const { title, failed } of turn?.commands ?? []) {
    // An argument like scripts/test-layout.cjs is not evidence that a check ran.
    if (isCheckCommand(title)) checks.set(title, failed);
  }
  for (const [title, failed] of checks) if (failed) add("failed", title);
  for (const path of turn?.files ?? []) file(path, true);
  return [...items.values()];
}

/** Rebuild from the active branch. A rollback must remove its files and
 * checks even when the new prompt uses exactly the same words. */
export function sessionResults(messages: SessionTranscriptMessage[], turns?: TranscriptTurn[]): SessionResultGroup[] {
  const groups: SessionResultGroup[] = [];
  const byIndex = new Map(turns?.map(turn => [turn.index, turn]));
  for (let index = 0; index < messages.length;) {
    const start = index;
    const prompt = messages[index].role === "user" ? messages[index++].text : "";
    while (messages[index]?.role === "assistant") index++;
    const last = messages[index - 1];
    const answers = messages.slice(start, index).filter(row => row.role === "assistant");
    const items = replyResults(answers.map(row => row.text).join("\n").slice(-12000), byIndex.get(start));
    if (items.length) groups.push({ index: start, at: last.at, items, requestAt: prompt ? messages[start].at : null,
      request: catchUpIsOwnPrompt(prompt) ? catchUpAskedHeadline(prompt) : "" });
  }
  return groups;
}

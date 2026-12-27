import type { ChatFileChange, ChatItem } from "@shared/chat-engine";
import { fileChange, patchChange } from "../acp/diff";
import { clip } from "../acp/tools";
import { filled, number, record, records, text, type Json } from "../acp/values";

type ToolItem = Extract<ChatItem, { type: "tool" }>;

const KINDS: Record<string, ToolItem["kind"]> = {
  bash: "command", read: "read", edit: "edit", write: "edit", grep: "search", find: "search", ls: "read",
  web_search: "web", web_fetch: "web", fetch: "web", subagent: "subagent", task: "subagent", agent: "subagent",
};

export const messageText = (content: unknown): string =>
  typeof content === "string" ? content : records(content).flatMap((part) => part.type === "text" ? text(part.text) ?? [] : []).join("");

function changes(name: string, input: Json, result: Json | null): ChatFileChange[] {
  const path = filled(input.path);
  if (!path) return [];
  const patch = filled(record(result?.details).patch);
  if (patch) return [patchChange(path, patch)];
  if (name === "write") {
    // Pi does not say what a written file held before.
    const after = text(input.content);
    return after === undefined ? [] : [{ ...fileChange(path, null, after), kind: "update" }];
  }
  if (name !== "edit") return [];
  return records(input.edits).slice(0, 1).flatMap((edit) => {
    const before = text(edit.oldText);
    const after = text(edit.newText);
    return before === undefined || after === undefined ? [] : [fileChange(path, before, after)];
  });
}

/** What a Pi tool shows, from its arguments and the result so far. */
export function piTool(name: string, input: Json, result: Json | null): Pick<ToolItem, "kind" | "title" | "output" | "outputTruncated" | "exitCode" | "changes" | "mcp" | "agent"> {
  const server = /^mcp__(.+?)__(.+)$/.exec(name);
  const kind = server ? "mcp" : KINDS[name] ?? "tool";
  const edited = kind === "edit" ? changes(name, input, result) : [];
  const said = result ? messageText(result.content) : "";
  const exitCode = number(record(result?.structuredContent).exit_code);
  const about = filled(input.command) ?? filled(input.path) ?? filled(input.pattern) ?? filled(input.query) ?? filled(input.url);
  return {
    kind,
    title: server ? `${server[1]}: ${server[2]}` : kind === "command" && about ? about : about ? `${name} ${about}` : name,
    ...(said && !edited.length ? clip(said) : {}),
    // Pi says so when it kept only a part of a long output for itself.
    ...(record(record(result?.details).truncation).truncated === true && said && !edited.length ? { outputTruncated: true } : {}),
    ...(kind === "subagent" ? { agent: { runtime: "pi" as const, ...(filled(input.model) ? { model: filled(input.model) } : {}) } } : {}),
    ...(exitCode === undefined ? {} : { exitCode }),
    ...(edited.length ? { changes: edited } : {}),
    ...(server ? { mcp: { server: server[1], tool: server[2], arguments: input } } : {}),
  };
}

/** What Pi counted before and after, from a result or a saved entry. */
export function compactTokens(result: Json): { tokensBefore?: number; tokensAfter?: number } {
  const [tokensBefore, tokensAfter] = [number(result.tokensBefore), number(result.estimatedTokensAfter)];
  return { ...(tokensBefore === undefined ? {} : { tokensBefore }), ...(tokensAfter === undefined ? {} : { tokensAfter }) };
}

/** The entries from the first to the leaf: a session file also holds abandoned branches. */
export function activeBranch(answer: Json): Json[] {
  const byId = new Map(records(answer.entries).map((entry) => [text(entry.id) ?? "", entry]));
  const branch: Json[] = [];
  for (let id = text(answer.leafId); id !== undefined && byId.has(id);) {
    const entry = byId.get(id)!;
    byId.delete(id);
    branch.push(entry);
    id = text(entry.parentId);
  }
  return branch.reverse();
}

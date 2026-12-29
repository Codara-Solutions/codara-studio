import type { ChatFileChange, ChatItem } from "@shared/chat-engine";
import { fileChange } from "./diff";
import { filled, number, record, records, text, type Json } from "./values";

type ToolItem = Extract<ChatItem, { type: "tool" }>;
export type ToolKind = ToolItem["kind"];

/** A tool call as the updates have told it so far. */
export interface AcpTool {
  id: string;
  name: string;
  title: string;
  kind: string;
  input: Json;
  output: unknown;
  content: Json[];
  locations: Json[];
}

export type ToolView = Pick<ToolItem, "kind" | "title" | "detail" | "output" | "outputTruncated" | "exitCode" | "changes" | "mcp" | "background" | "agent">;

const KINDS: Record<string, ToolKind> = {
  execute: "command", read: "read", edit: "edit", delete: "edit", move: "edit", search: "search", fetch: "web",
};
const SUBAGENT = /^(task|agent|spawn_subagent|invoke_subagent|start_subagent)$/i;
const MAX_OUTPUT_CHARS = 200_000;

export function clip(value: string): Pick<ToolItem, "output" | "outputTruncated"> {
  if (value.length <= MAX_OUTPUT_CHARS) return { output: value };
  return { output: `${value.slice(0, MAX_OUTPUT_CHARS)}\n(The rest of the output is not shown.)`, outputTruncated: true };
}

/** Text blocks of a tool's content, without diffs and terminals. */
export function contentText(content: Json[]): string {
  return content.flatMap((entry) => text(record(entry.content).text) ?? text(entry.text) ?? []).join("\n");
}

function changes(tool: AcpTool): ChatFileChange[] {
  const found = tool.content.filter((entry) => entry.type === "diff").flatMap((entry) => {
    const path = filled(entry.path);
    const after = text(entry.newText);
    if (!path || after === undefined) return [];
    const meta = record(entry._meta);
    const parts = records(meta.details);
    // Part of a file: the agent says at which line it starts.
    const line = number(meta.old_line) ?? number(parts[0]?.old_line);
    const before = text(entry.oldText) ?? null;
    return [fileChange(path, before, after, line && line > 0 ? line : 1)];
  });
  if (found.length || tool.kind !== "delete") return found;
  const path = filled(tool.locations[0]?.path);
  return path ? [{ path, kind: "delete" }] : [];
}

/** Where agents name an edit's file, what goes and what comes. */
const EDIT_FIELDS = [["file_path", "path", "Path"], ["old_string", "Target"], ["new_string", "Replacement"], ["content", "Content"]];
export const EDIT_ARGUMENTS = EDIT_FIELDS.flat();

/** The edit that the arguments describe, for an agent that sends its diff only once the edit is made. */
export function editFromInput(input: Json): { changes: ChatFileChange[]; shown: string[]; whole?: boolean } | null {
  const find = (names: string[]) => names.find((name) => text(input[name]) !== undefined);
  const [path, before, after, content] = EDIT_FIELDS.map(find);
  if (!path) return null;
  const file = input[path] as string;
  if (before && after) return { changes: [fileChange(file, input[before] as string, input[after] as string)], shown: [path, before, after] };
  return content ? { changes: [{ ...fileChange(file, null, input[content] as string), kind: "update" }], shown: [path, content], whole: true } : null;
}

function output(tool: AcpTool): string {
  const raw = tool.output;
  if (typeof raw === "string") return raw;
  const { output: direct, content } = record(raw);
  return text(direct) ?? (Array.isArray(content) ? contentText(records(content)) : "") ?? "";
}

/** `mcp__server__tool`, which ACP agents use for tools of an MCP server. */
function mcp(tool: AcpTool): ToolItem["mcp"] {
  const match = /^mcp__(.+?)__(.+)$/.exec(tool.name);
  return match ? { server: match[1], tool: match[2], arguments: tool.input } : undefined;
}

export function toolView(tool: AcpTool): ToolView {
  const { input } = tool;
  const server = mcp(tool);
  const edited = changes(tool);
  const kind: ToolKind = server ? "mcp" : SUBAGENT.test(tool.name) ? "subagent" : KINDS[tool.kind] ?? (edited.length ? "edit" : "tool");
  const command = kind === "command" ? filled(input.command) ?? filled(input.CommandLine) : undefined;
  const shown = output(tool) || (edited.length ? "" : contentText(tool.content));
  const exitCode = number(record(tool.output).exit_code);
  const detail = command ? filled(input.description) : undefined;
  return {
    kind,
    title: server ? `${server.server}: ${server.tool}` : command ?? (filled(tool.title) || filled(tool.name) || "Tool"),
    ...(detail ? { detail } : {}),
    ...(shown ? clip(shown) : {}),
    ...(exitCode === undefined ? {} : { exitCode }),
    ...(edited.length ? { changes: edited } : {}),
    ...(server ? { mcp: server } : {}),
  };
}

// MCP tool matching and result normalisation ported from T3 Code
// (apps/server/src/orchestration-v2/Adapters/ClaudeAdapter.ts), MIT, (c) T3 Tools Inc.
import { readFileSync, statSync } from "node:fs";
import { basename, isAbsolute, relative, sep } from "node:path";
import type { ChatFileChange, ChatItem, ChatStatus } from "@shared/chat-engine";

export type ToolItem = Extract<ChatItem, { type: "tool" }>;
type Input = Record<string, unknown>;

const MAX_OUTPUT_CHARS = 256 * 1024;
export const MAX_DIFFED_FILE = 16 * 1024 * 1024;
const CONTEXT_LINES = 3;

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
export const text = (value: unknown): string => (typeof value === "string" ? value : "");
const oneLine = (value: string, max = 200) => value.replace(/\s+/g, " ").trim().slice(0, max);

/** The end of a long output is what explains it. */
function clip(output: string): Pick<ToolItem, "output" | "outputTruncated"> {
  if (output.length <= MAX_OUTPUT_CHARS) return { output };
  return { output: `[Earlier output is not shown]\n${output.slice(-MAX_OUTPUT_CHARS)}`, outputTruncated: true };
}

/** The words of a message or a tool result, whichever way Claude wrote them. */
export function contentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.flatMap((block) => (isRecord(block) && typeof block.text === "string" ? [block.text] : [])).join("\n");
}

// ---- MCP names -------------------------------------------------------------

export interface McpServer {
  name: string;
  status: string;
  tools?: { name: string; description?: string; annotations?: Record<string, unknown>; _meta?: Record<string, unknown> }[];
}

const namePart = (name: string) => name.replace(/[^a-zA-Z0-9_-]/g, "_");
export const mcpToolName = (server: string, tool: string) => `mcp__${namePart(server)}__${namePart(tool)}`;

/** Claude's tool names lose the server's own spelling; its server list has it. */
export function mcpTool(name: string, servers: McpServer[]): { server: string; tool: string; resourceUri?: string } | null {
  if (!name.startsWith("mcp__")) return null;
  const matches = servers.flatMap((server) => (server.tools ?? [])
    .filter((tool) => mcpToolName(server.name, tool.name) === name).map((tool) => ({ server: server.name, tool })));
  if (matches.length === 1) {
    const [{ server, tool }] = matches;
    const ui = tool._meta?.ui;
    const uri = isRecord(ui) ? ui.resourceUri : tool._meta?.["ui/resourceUri"];
    return { server, tool: tool.name, ...(typeof uri === "string" && uri.startsWith("ui://") ? { resourceUri: uri } : {}) };
  }
  const [server, ...tool] = name.slice("mcp__".length).split("__");
  return { server, tool: tool.join("__") };
}

function mcpResult(content: unknown, structured: unknown, isError: boolean): Record<string, unknown> {
  const record = isRecord(structured) ? structured : { content: structured ?? content };
  const blocks = typeof record.content === "string" ? [{ type: "text", text: record.content }] : Array.isArray(record.content) ? record.content : [];
  return {
    content: blocks.map((block: unknown) => {
      // Claude keeps pictures as API sources; MCP Apps read MCP's own shape.
      const source = isRecord(block) && block.type === "image" && isRecord(block.source) ? block.source : null;
      return source && typeof source.data === "string" ? { type: "image", data: source.data, mimeType: source.media_type } : block;
    }),
    ...(record.structuredContent === undefined ? {} : { structuredContent: record.structuredContent }),
    ...(record._meta === undefined ? {} : { _meta: record._meta }),
    ...(isError ? { isError: true } : {}),
  };
}

// ---- Diffs -----------------------------------------------------------------

function shownPath(path: string, cwd: string): string {
  const inside = isAbsolute(path) ? relative(cwd, path) : path;
  return (inside && !inside.startsWith("..") && !isAbsolute(inside) ? inside : path.replace(/^[/\\]/, "")).split(sep).join("/");
}

function change(path: string, cwd: string, kind: "add" | "update", hunks: string[]): ChatFileChange {
  const lines = hunks.flatMap((hunk) => hunk.split("\n"));
  const name = shownPath(path, cwd);
  return {
    path, kind, diff: `--- ${kind === "add" ? "/dev/null" : `a/${name}`}\n+++ b/${name}\n${hunks.join("\n")}\n`,
    added: lines.filter((line) => line.startsWith("+")).length,
    removed: lines.filter((line) => line.startsWith("-")).length,
  };
}

function toLines(content: string): string[] {
  const lines = content.split("\n");
  if (lines.at(-1) === "") lines.pop();
  return lines;
}

/** One hunk around everything that differs: enough to decide on an edit. */
function hunk(before: string[], after: string[]): string[] {
  let start = 0;
  while (start < before.length && start < after.length && before[start] === after[start]) start++;
  let end = 0;
  while (end < before.length - start && end < after.length - start && before.at(-1 - end) === after.at(-1 - end)) end++;
  if (start === before.length && start === after.length) return [];
  const from = Math.max(0, start - CONTEXT_LINES);
  const tail = before.slice(before.length - end, before.length - end + CONTEXT_LINES);
  const removed = before.slice(start, before.length - end);
  const added = after.slice(start, after.length - end);
  const lead = before.slice(from, start);
  const range = (count: number) => `${count === 0 ? from : from + 1},${count}`;
  const kept = lead.length + tail.length;
  return [[
    `@@ -${range(kept + removed.length)} +${range(kept + added.length)} @@`,
    ...lead.map((line) => ` ${line}`), ...removed.map((line) => `-${line}`), ...added.map((line) => `+${line}`), ...tail.map((line) => ` ${line}`),
  ].join("\n")];
}

const sourceLines = (source: unknown): string[] => toLines(Array.isArray(source) ? source.map(text).join("") : text(source));

/** The file as the agent has it, already read: on another machine it is not on this disk. */
export interface FileBefore { text: string | null | undefined }

function notebookChange(input: Input, cwd: string, file?: FileBefore): ChatFileChange[] | undefined {
  const path = text(input.notebook_path);
  if (!path) return undefined;
  const after = input.edit_mode === "delete" ? [] : sourceLines(input.new_source);
  let before: string[] = [];
  if (input.edit_mode !== "insert") {
    try {
      const { cells } = JSON.parse(file ? file.text ?? "" : readFileSync(path, "utf8")) as { cells: Record<string, unknown>[] };
      const id = text(input.cell_id);
      // Older notebooks name no cells; Claude counts those.
      const cell = cells.find((entry) => entry.id === id) ?? cells[Number(/^cell-(\d+)$/.exec(id)?.[1])];
      if (!cell) return undefined;
      before = sourceLines(cell.source);
    } catch {
      return undefined;
    }
  }
  return [change(path, cwd, "update", hunk(before, after))];
}

/** What an edit that has not run yet would do to the file on disk. Undefined: only its arguments can tell. */
export function proposedChanges(name: string, input: Input, cwd: string, file?: FileBefore): ChatFileChange[] | undefined {
  if (name === "NotebookEdit") return notebookChange(input, cwd, file);
  const path = text(input.file_path);
  if (!path || (name !== "Edit" && name !== "Write")) return undefined;
  let before: string | null = null;
  let isNew = false;
  if (file) {
    before = file.text ?? null;
    isNew = file.text === undefined;
  } else try {
    if (statSync(path).size <= MAX_DIFFED_FILE) before = readFileSync(path, "utf8");
  } catch (error) {
    isNew = (error as NodeJS.ErrnoException).code === "ENOENT";
  }
  // What a write would replace is not known then.
  if (name === "Write" && before === null && !isNew) return [{ path, kind: "update" }];
  if (name === "Write") return [change(path, cwd, isNew ? "add" : "update", hunk(toLines(before ?? ""), toLines(text(input.content))))];
  const from = text(input.old_string);
  const to = () => text(input.new_string);
  const whole = before !== null && from && before.includes(from) ? before : null;
  if (whole === null) return [change(path, cwd, isNew ? "add" : "update", hunk(toLines(from), toLines(to())))];
  // Functions as replacements, so `$&` in the new text stays as written.
  const after = input.replace_all === true ? whole.replaceAll(from, to) : whole.replace(from, to);
  return [change(path, cwd, "update", hunk(toLines(whole), toLines(after)))];
}

function madeChanges(input: Input, structured: unknown, cwd: string): ChatFileChange[] | undefined {
  if (!isRecord(structured)) return undefined;
  const path = text(structured.filePath) || text(input.file_path) || text(input.notebook_path);
  if (!path) return undefined;
  const patch = Array.isArray(structured.structuredPatch) ? structured.structuredPatch : [];
  const added = structured.type === "create" || (structured.originalFile === null && typeof structured.content === "string");
  const hunks = patch.flatMap((part: unknown) => (isRecord(part) && Array.isArray(part.lines)
    ? [`@@ -${part.oldStart},${part.oldLines} +${part.newStart},${part.newLines} @@\n${part.lines.join("\n")}`] : []));
  if (!hunks.length && added) hunks.push(...hunk([], toLines(text(structured.content))));
  return hunks.length ? [change(path, cwd, added ? "add" : "update", hunks)] : [{ path, kind: added ? "add" : "update" }];
}

// ---- One tool call ---------------------------------------------------------

type Shown = Pick<ToolItem, "kind" | "title" | "detail" | "changes" | "mcp" | "agent">;

/** Tools whose calls appear as something other than a tool row. */
export const isTodoTool = (name: string) => name === "TodoWrite" || /^Task(Create|Update|List|Get)$/.test(name);
const TASK_MAX = 32_000;

export const isSubagentTool = (name: string) => name === "Task" || name === "Agent";

export function describeTool(name: string, input: Input, servers: McpServer[]): Shown {
  const detail = (value: unknown) => (typeof value === "string" && value ? { detail: value } : {});
  const path = text(input.file_path) || text(input.notebook_path) || text(input.path);
  const mcp = mcpTool(name, servers);
  if (mcp) {
    return {
      kind: "mcp", title: mcp.tool, detail: mcp.server,
      mcp: { server: mcp.server, tool: mcp.tool, arguments: input, ...(mcp.resourceUri ? { resourceUri: mcp.resourceUri } : {}) },
    };
  }
  if (isSubagentTool(name)) {
    return {
      kind: "subagent", title: oneLine(text(input.description)) || "Subagent", ...detail(input.subagent_type),
      agent: {
        runtime: "claude", ...(text(input.model) ? { model: text(input.model) } : {}),
        // A fork runs at its parent's effort, whatever the call says.
        ...(text(input.effort) && input.subagent_type !== "fork" ? { effort: text(input.effort) } : {}),
        ...(text(input.prompt) ? { task: text(input.prompt).slice(0, TASK_MAX) } : {}),
      },
    };
  }
  switch (name) {
    case "Bash":
    case "PowerShell":
      return { kind: "command", title: text(input.command) || name, ...detail(input.description) };
    case "Read":
      return { kind: "read", title: path ? basename(path) : name, ...detail(path) };
    case "Edit":
    case "MultiEdit":
    case "Write":
    case "NotebookEdit":
      return { kind: "edit", title: path ? basename(path) : name, ...(path ? { changes: [{ path, kind: "update" as const }] } : {}) };
    case "Grep":
    case "Glob":
      return { kind: "search", title: text(input.pattern) || name, ...detail(path) };
    case "WebFetch":
      return { kind: "web", title: text(input.url) || "Web page", ...detail(input.prompt) };
    case "WebSearch":
      return { kind: "web", title: text(input.query) || "Web search" };
    case "Skill":
      return { kind: "tool", title: `Skill: ${text(input.skill) || text(input.command) || "unknown"}`, ...detail(input.args) };
    case "AskUserQuestion": {
      const questions = Array.isArray(input.questions) ? input.questions : [];
      return { kind: "tool", title: questions.map((entry: unknown) => (isRecord(entry) ? text(entry.question) : "")).filter(Boolean).join(" ") || "Question" };
    }
    default:
      return { kind: "tool", title: name, ...(Object.keys(input).length ? { detail: oneLine(JSON.stringify(input), 500) } : {}) };
  }
}

export interface ToolOutcome extends Pick<ToolItem, "output" | "outputTruncated" | "exitCode" | "changes" | "agent" | "taskId"> { result?: unknown; background?: boolean }

/** What a finished call adds to its row. `structured` is Claude's own record of the result, when it kept one. */
export function toolOutcome(name: string, input: Input, content: unknown, structured: unknown, isError: boolean, cwd: string): ToolOutcome {
  const plain = contentText(content).replace(/^<tool_use_error>([\s\S]*)<\/tool_use_error>$/, "$1");
  const output = plain && plain !== `(${name} completed with no output)` ? clip(plain) : {};
  if (name.startsWith("mcp__")) return { ...output, result: mcpResult(content, structured, isError) };
  const record = isRecord(structured) ? structured : {};
  if (name === "Bash" || name === "PowerShell") {
    if (typeof record.backgroundTaskId === "string") return { background: true, taskId: record.backgroundTaskId };
    const code = isError ? /^Exit code (\d+)\n?/.exec(plain) : null;
    if (code) return { exitCode: Number(code[1]), ...(plain.length > code[0].length ? clip(plain.slice(code[0].length)) : {}) };
    const streams = [text(record.stdout), text(record.stderr)].filter(Boolean).join("\n");
    return {
      ...(streams ? clip(streams) : output), ...(isError ? {} : { exitCode: 0 }),
      // Claude keeps the whole of a very long output in a file, and only its start here.
      ...(text(record.persistedOutputPath) ? { outputTruncated: true } : {}),
    };
  }
  // The launch note is for Claude; the report comes with the task's end.
  if (isSubagentTool(name)) {
    const model = text(record.resolvedModel);
    const agent = model ? { agent: { runtime: "claude" as const, model } } : {};
    return record.isAsync === true ? { background: true, ...agent } : { ...clip(contentText(record.content) || plain), ...agent };
  }
  if (name === "AskUserQuestion" && isRecord(record.answers)) {
    return { output: Object.values(record.answers).map((answer) => (Array.isArray(answer) ? answer.join(", ") : text(answer))).join("\n") };
  }
  if (!isError && /^(Edit|MultiEdit|Write|NotebookEdit)$/.test(name)) {
    const changes = madeChanges(input, structured, cwd);
    return changes ? { changes } : output;
  }
  return output;
}

export const DECLINED = "The user declined this.";

export function failureStatus(content: unknown): ChatStatus {
  const words = contentText(content);
  // Claude's own wording when the user says no in the terminal.
  return words.startsWith(DECLINED) || words.startsWith("The user doesn't want to proceed with this tool use") ? "declined" : "error";
}

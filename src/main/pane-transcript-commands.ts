import { looksLikeSecretsFile, plainLogText } from "@shared/git-fix";
import { isSecretFilePath } from "@shared/secret-files";
import type { TranscriptCommand } from "@shared/session-results";
import { redactCredentials } from "./diagnostics/redact";
import type { FileRuntime, TranscriptEntry } from "./pane-transcript";

// The shell commands an agent ran in a turn and whether they failed. Session
// results read them to report a failed check. Output never leaves this file.

type Fields = Record<string, unknown>;
type Call = {
  type: "call"; id: string;
  /** Missing when the command may show a credential or a prompt. */
  title?: string;
  /** Polls the command that left this terminal session running. */
  session?: number;
  source?: "wrapper" | "item";
};
type Result = { type: "result"; id: string; status: "running" | "done" | "error"; session?: number };
export type CommandEvent = Call | Result;

const MAX_EVENTS = 512;

function object(value: unknown): Fields | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Fields : undefined;
}

function fields(value: unknown): Fields | undefined {
  if (typeof value !== "string") return object(value);
  if (value.length > 128_000 || !/^\s*\{/.test(value)) return;
  try { return object(JSON.parse(value)); } catch { return; }
}

function identifier(value: unknown): string | undefined {
  return typeof value === "string" && /^[\w.:|/-]{1,256}$/.test(value) ? value : undefined;
}

/** One line safe to show: control codes and credentials out, length bounded. */
export function cleanText(value: unknown, limit = 240): string | undefined {
  if (typeof value !== "string") return;
  // Keep a margin so a cut through a key doesn't defeat the recognizer.
  const raw = plainLogText(value.slice(0, limit + 1024));
  const text = redactCredentials(raw)
    .replace(/((?:token|password|api[-_]?key|secret|authorization|cookie)["']?\s*[:= ]\s*)(["'])[^\n]*?\2/gi, "$1[redacted]")
    .replace(/((?:authorization|set-cookie|cookie)\s*:)[^\n]*/gi, "$1 [redacted]")
    .replace(/[\u202a-\u202e\u2066-\u2069]/g, "").trim();
  if (!text) return;
  // Sliced strings can retain the backing store of a huge input.
  const clipped = text.length > limit || value.length > limit + 1024 ? text.slice(0, limit - 1) + "…" : text;
  return value.length > limit ? Buffer.from(clipped).toString() : clipped;
}

function commandText(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  if (Array.isArray(value) && value.length <= 64 && value.every(arg => typeof arg === "string")) {
    return value.length === 3 && /^-[li]*c$/.test(value[1]) ? value[2] : value.join(" ");
  }
}

function shell(raw?: string): string | undefined {
  const line = raw?.split(/[\r\n]/, 1)[0].trim();
  // Do not turn a command into a script, a prompt or a credential dump.
  const hide = !line || line.length > 2_000 ||
    /(?:^|[\s/;|&])(?:printenv|env|secret-tool|security|pass|keyring|claude|codex|grok|pi|omp|agy)(?:[\s;|&]|$)|\bgh\s+auth\b|--prompt\b|<<|(?:^|\s)-(?:e|[li]*c)\s/.test(line) ||
    line.split(/[\s"'=;|&]+/).some(path => looksLikeSecretsFile(path) || isSecretFilePath(path));
  return hide ? undefined : cleanText(line);
}

function describe(name: string, input: unknown): Pick<Call, "title" | "session"> {
  const args = fields(input) ?? {};
  switch (name.toLowerCase()) {
    case "exec_command": case "local_shell_call": case "shell_command": case "shell":
    case "bash": case "powershell": case "run_command": case "run_terminal_cmd":
      return { title: shell(commandText(args.cmd ?? args.command)) };
    case "write_stdin":
      return { session: typeof args.session_id === "number" && !args.chars ? args.session_id : undefined };
    case "exec": case "functions.exec": {
      // Some rollouts record one tool inside a JavaScript wrapper. Only
      // recognize literal arguments. Never run or keep the wrapper.
      if (typeof input !== "string" || input.length > 12_000 || input.match(/\btools\.\w+/g)?.length !== 1) return {};
      const literal = /\btools\.exec_command\(\s*\{\s*"?cmd"?\s*:\s*("(?:\\.|[^"\\])*")\s*[,}]/.exec(input);
      if (!literal) return {};
      try { return { title: shell(JSON.parse(literal[1])) }; } catch { return {}; }
    }
  }
  return {};
}

function resultText(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  if (!Array.isArray(value)) return;
  // The exit code is in the header, so one block is enough.
  const part = value.slice(0, 8).map(object).find(part => typeof part?.text === "string" &&
    (part.type === "text" || part.type === "input_text" || part.type === "output_text"));
  return part?.text as string | undefined;
}

function result(id: string, row: Fields, output: unknown): Result {
  const text = resultText(output);
  const envelope = fields(text ?? output);
  const data = envelope && typeof envelope.output === "string" &&
    ("metadata" in envelope || "exit_code" in envelope || "wall_time_seconds" in envelope) ? envelope : undefined;
  const header = (typeof data?.output === "string" ? data.output : text)?.slice(0, 512)
    .match(/^(?:(?:Chunk ID: [^\n]*|Script completed)\n)?Wall time: [\d.]+ *(?:seconds|s)\n((?:[^\n]*\n)*?)Output: *\n/)?.[1];
  const exit = row.exit_code ?? data?.exit_code ?? object(data?.metadata)?.exit_code ??
    header?.match(/Process exited with code (-?\d+)/)?.[1];
  const running = data?.session_id ?? header?.match(/Process running with session ID (\d+)/)?.[1];
  const numeric = (value: unknown) => typeof value === "number" || typeof value === "string" ? Number(value) : NaN;
  const session = Number.isSafeInteger(numeric(running)) ? numeric(running) : undefined;
  const failed = row.is_error === true || row.isError === true || row.success === false || row.status === "failed" ||
    exit != null && numeric(exit) !== 0;
  return { type: "result", id, session, status: failed ? "error" : session !== undefined && exit == null ? "running" : "done" };
}

/** `onCall` hears every tool the agent called, not only its commands. */
export function parseCommandEvents(
  runtime: FileRuntime, row: Fields, onCall?: (name: string, input: unknown) => void,
): CommandEvent[] | undefined {
  const events: CommandEvent[] = [];
  const message = object(row.message);
  const call = (key: unknown, name: unknown, input: unknown, source?: Call["source"]) => {
    if (typeof name !== "string") return;
    onCall?.(name, input);
    const id = identifier(key);
    if (!id) return;
    const described = describe(name, input);
    if (described.title || described.session !== undefined) events.push({ type: "call", id, source, ...described });
  };
  const finish = (key: unknown, value: Fields, output: unknown) => {
    const id = identifier(key);
    if (id) events.push(result(id, value, output));
  };
  if (runtime === "codex") {
    const item = object(row.payload);
    if (!item || row.type !== "response_item" && row.type !== "event_msg") return;
    const id = item.call_id ?? item.id;
    switch (item.type) {
      case "item_completed": {
        // Code mode records the commands inside an opaque JavaScript call
        // as separate items.
        const native = object(item.item);
        if (native?.type !== "CommandExecution") break;
        call(native.id, "exec_command", native, "item");
        finish(native.id, native, undefined);
        break;
      }
      case "function_call": case "custom_tool_call":
        call(id, item.name, item.arguments ?? item.input,
          typeof item.name === "string" && /^(?:functions\.)?exec$/.test(item.name) ? "wrapper" : undefined);
        break;
      case "function_call_output": case "custom_tool_call_output":
        finish(id, item, item.output);
        break;
      case "local_shell_call": case "exec_command_begin": case "exec_command_end":
        call(id, "exec_command", item.action ?? item);
        if (item.type === "exec_command_end") finish(id, item, undefined);
        break;
    }
  } else if ((runtime === "pi" || runtime === "omp") && row.type === "message" && message) {
    if (message.role === "toolResult") finish(message.toolCallId, message, message.content);
    if (message.role === "assistant" && Array.isArray(message.content)) for (const part of message.content.slice(0, 64)) {
      if (part?.type === "toolCall") call(part.id, part.name, part.arguments);
    }
  } else if (runtime === "claude" && !row.isSidechain && !row.isMeta && !row.isCompactSummary && !row.isVisibleInTranscriptOnly) {
    if (Array.isArray(message?.content)) for (const part of message.content.slice(0, 64)) {
      if (row.type === "assistant" && part?.type === "tool_use") call(part.id, part.name, part.input);
      if (row.type === "user" && part?.type === "tool_result") finish(part.tool_use_id, part, part.content);
    }
  } else if (runtime === "grok") {
    if (row.type === "assistant" && Array.isArray(row.tool_calls)) for (const part of row.tool_calls.slice(0, 64)) {
      const tool = object(part?.function) ?? object(part);
      if (tool) call(part.id, tool.name, tool.arguments);
    }
    if (row.type === "tool_result" || row.type === "tool") finish(row.tool_call_id, row, row.content);
  }
  return events.length ? events : undefined;
}

// Keep links, messages and rollback markers even when a burst of commands
// exceeds the budget. Appends share earlier entries with the cache.
export function boundCommandHistory(entries: TranscriptEntry[]): void {
  let events = 0;
  let start = entries.length;
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i];
    events += entry.commandEvents?.length ?? 0;
    if (!entry.commandEvents || events <= MAX_EVENTS) {
      entries[--start] = entry;
      continue;
    }
    // Discard tool-only records so a long command history cannot push
    // its own prompt out of the window reserved for text and links.
    const { commandEvents: _events, ...rest } = entry;
    if (Object.values(rest).some(value => value !== undefined)) entries[--start] = rest;
  }
  entries.splice(0, start);
}

export function turnCommands(entries: TranscriptEntry[]): TranscriptCommand[] {
  type Command = TranscriptCommand & { settled?: boolean };
  const commands = new Set<Command>();
  const calls = new Map<string, Command>();
  const sessions = new Map<number, Command>();
  let wrapper: Command | undefined;
  for (const entry of entries) for (const event of entry.commandEvents ?? []) {
    if (event.type === "call") {
      // Codex can echo the same call in both an event and a response item.
      if (calls.has(event.id)) continue;
      const resumed = event.session === undefined ? undefined : sessions.get(event.session);
      if (resumed) calls.set(event.id, resumed);
      if (!event.title) continue;
      const command: Command = { title: event.title, failed: false };
      if (event.source === "wrapper") wrapper = command;
      // The item says how the command inside the wrapper ended.
      if (event.source === "item" && wrapper) commands.delete(wrapper);
      commands.add(command);
      calls.set(event.id, command);
    } else {
      const command = calls.get(event.id);
      if (!command || command.settled) continue;
      if (command === wrapper) wrapper = undefined;
      if (event.status === "running") {
        if (event.session !== undefined) sessions.set(event.session, command);
        continue;
      }
      command.settled = true;
      command.failed = event.status === "error";
    }
  }
  return Array.from(commands, ({ title, failed }) => ({ title, failed }));
}

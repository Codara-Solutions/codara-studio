import { looksLikeSecretsFile, plainLogText } from "@shared/git-fix";
import { COMPACTING_CONTEXT, type PaneChatStep } from "@shared/pane-chat";
import { isSecretFilePath } from "@shared/secret-files";
import { redactCredentials } from "./diagnostics/redact";
import type { FileRuntime, TranscriptEntry } from "./pane-transcript";
import { timestampOf } from "./session-search/transcript-parsers";

type Fields = Record<string, unknown>;
type Summary = Pick<PaneChatStep, "kind" | "title" | "detail">;
type Call = {
  type: "call"; id?: string; at?: number; summary: Summary; hideOutput?: boolean; session?: number;
  status?: PaneChatStep["status"];
  source?: "wrapper" | "item";
};
type Result = {
  type: "result"; id: string; at?: number; status: PaneChatStep["status"];
  output?: string; durationMs?: number; session?: number;
};
export type PaneActivity = Call | Result | { type: "end" } | { type: "compact"; at?: number; started: boolean };

const OUTPUT_CHARS = 4_000;
const MAX_EVENTS = 512;
const MAX_OUTPUT = 64_000;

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

export function clean(value: unknown, limit = 240): string | undefined {
  if (typeof value !== "string") return;
  // Keep a margin so a cut through a key doesn't defeat the recognizer.
  const raw = plainLogText(value.slice(0, limit + 1024));
  const text = redactCredentials(raw)
    .replace(/((?:token|password|api[-_]?key|secret|authorization|cookie)["']?\s*[:= ]\s*)(["'])[^\n]*?\2/gi, "$1[redacted]")
    .replace(/((?:authorization|set-cookie|cookie)\s*:)[^\n]*/gi, "$1 [redacted]")
    .replace(/[\u202a-\u202e\u2066-\u2069]/g, "").trim();
  if (!text) return;
  // Sliced strings can retain the backing store of a multi-MB result.
  const clipped = text.length > limit || value.length > limit + 1024 ? text.slice(0, limit - 1) + "…" : text;
  return value.length > limit ? Buffer.from(clipped).toString() : clipped;
}

function commandText(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  if (Array.isArray(value) && value.length <= 64 && value.every(arg => typeof arg === "string")) {
    return value.length === 3 && /^-[li]*c$/.test(value[1]) ? value[2] : value.join(" ");
  }
}

// A hidden command can contain credentials even in its program name or
// description. Only fixed phrases selected from the invocation may leave main.
function commandPurpose(line: string): string {
  const words = line.slice(0, 2048).trim().replace(/^cd\s+[^;&|]+(?:&&|;)\s*/, "").split(/\s+/);
  let i = 0;
  while (i < words.length) {
    const word = words[i];
    if (word === "-u" || word === "--unset") i += 2;
    else if (/^(?:env|capped|sandboxed|xvfb-run|sudo|command|--|-a|[A-Za-z_]\w*=.*)$/.test(word)) i++;
    else break;
  }
  const program = words[i]?.split("/").at(-1)?.toLowerCase() ?? "";
  const action = words[i + 1];
  if (program === "git") {
    if (action === "diff") return "Review changes";
    if (action === "status") return "Check Git status";
    if (action === "log" || action === "show") return "Inspect Git history";
    return "Run Git command";
  }
  if (program === "gh") return action === "pr" ? "Check pull requests" : "Run GitHub CLI";
  if (/^(npm|npx|pnpm|yarn|bun|deno)$/.test(program)) {
    const task = action === "run" ? words[i + 2] : action;
    if (/^(test|vitest|jest|playwright)(?:$|:)/.test(task)) return "Run tests";
    if (/^(typecheck|tsc)(?:$|:)/.test(task)) return "Check types";
    if (/^build(?:$|:)/.test(task)) return "Build project";
    if (/^(lint|eslint)(?:$|:)/.test(task)) return "Check code style";
    return "Run project task";
  }
  switch (program) {
    case "node": return "Run Node.js script";
    case "python": case "python3": return "Run Python script";
    case "rg": case "grep": case "find": case "fd": return "Search files";
    case "cat": case "head": case "tail": case "less": return "Read file";
    case "ls": case "stat": case "wc": return "Inspect files";
    case "curl": case "wget": return "Make network request";
    case "claude": case "codex": case "grok": case "pi": case "omp": case "agy": return "Run agent CLI";
    case "printenv": case "export": case "set": return "Check environment";
    case "bash": case "sh": case "zsh": case "pwsh": return "Run shell script";
    default: return i && !program ? "Check environment" : "Run terminal command";
  }
}

export function paneToolActivity(tool: string | null): string | null {
  // Claude's hook carries only the start of the command. A truncated
  // invocation cannot be checked for a sensitive suffix.
  const shell = /^(?:bash|shell|powershell|exec_command):\s*(.+)$/i.exec(tool ?? "");
  return shell ? commandPurpose(shell[1]) : tool;
}

function shell(raw?: string): Pick<Call, "summary" | "hideOutput"> {
  const line = raw?.split(/[\r\n]/, 1)[0].trim();
  // Do not turn a command preview into a script, a prompt or a credential dump.
  const hide = !line || line.length > 2_000 ||
    /(?:^|[\s/;|&])(?:printenv|env|secret-tool|security|pass|keyring|claude|codex|grok|pi|omp|agy)(?:[\s;|&]|$)|\bgh\s+auth\b|--prompt\b|<<|(?:^|\s)-(?:e|[li]*c)\s/.test(line) ||
    line.split(/[\s"'=;|&]+/).some(path => looksLikeSecretsFile(path) || isSecretFilePath(path));
  const title = hide ? commandPurpose(line ?? "") : clean(line) ?? "Run terminal command";
  return { summary: { kind: "command", title }, hideOutput: hide || line !== raw?.trim() };
}

function describe(name: string, input: unknown): Pick<Call, "summary" | "hideOutput" | "session"> {
  const args = fields(input) ?? {};
  const target = args.file_path ?? args.path ?? args.target_file ?? args.target_directory ?? args.file;
  switch (name.toLowerCase()) {
    case "exec_command": case "local_shell_call": case "shell_command": case "shell":
    case "bash": case "powershell": case "run_command": case "run_terminal_cmd":
      return shell(commandText(args.cmd ?? args.command));
    case "write_stdin":
      return { summary: { kind: "tool", title: "Check command" },
        session: typeof args.session_id === "number" && !args.chars ? args.session_id : undefined };
    case "read": case "read_file": case "list_dir": case "ls":
      return { summary: { kind: "read", title: "Read", detail: clean(target) } };
    case "apply_patch": case "edit": case "write": case "edit_file": case "write_file":
    case "search_replace": case "multiedit": case "notebookedit": {
      const patch = typeof input === "string" && name === "apply_patch" ?
        /^\*\*\* (?:Update|Add|Delete) File: (.+)$/m.exec(input)?.[1] : undefined;
      return { summary: { kind: "edit", title: "Edit", detail: clean(target ?? patch) } };
    }
    case "grep": case "glob": case "find": case "search": case "web_search": case "websearch":
      return { summary: { kind: "search", title: "Search", detail: clean(args.pattern ?? args.query ?? args.glob) } };
    case "wait": case "functions.wait": return { summary: { kind: "tool", title: "Wait for tools" } };
    case "spawn_agent": return { summary: { kind: "tool", title: "Start agent" } };
    case "send_message": return { summary: { kind: "tool", title: "Send agent update" } };
    case "list_agents": return { summary: { kind: "tool", title: "Check agents" } };
    case "exec": case "functions.exec": {
      // Some rollouts record one tool inside a JavaScript wrapper. Only
      // recognize literal arguments. Never run or display the wrapper.
      if (typeof input !== "string" || input.length > 12_000) break;
      const calls = input.match(/\btools\.\w+/g);
      if (calls?.length !== 1) break;
      if (calls[0] === "tools.apply_patch") return { summary: { kind: "edit", title: "Edit" } };
      if (calls[0] === "tools.web__run") return { summary: { kind: "search", title: "Search" } };
      const literal = /\btools\.exec_command\(\s*\{\s*"?cmd"?\s*:\s*("(?:\\.|[^"\\])*")\s*[,}]/.exec(input);
      if (literal) {
        try { return shell(JSON.parse(literal[1])); } catch { break; }
      }
      break;
    }
  }
  return { summary: { kind: "tool", title: /^(?:functions\.)?exec$/.test(name) ? "Run tool" : clean(name, 100) || "Tool" } };
}

function resultText(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) {
    return value.slice(0, 8).map(object).flatMap(part => part && typeof part.text === "string" &&
      (part.type === "text" || part.type === "input_text" || part.type === "output_text") ?
      [part.text.slice(0, OUTPUT_CHARS + 1024)] : []).join("\n");
  }
}

function result(id: string, at: number | undefined, row: Fields, output: unknown): Result {
  let text = resultText(output);
  const envelope = fields(text ?? output);
  const data = envelope && typeof envelope.output === "string" &&
    ("metadata" in envelope || "exit_code" in envelope || "wall_time_seconds" in envelope) ? envelope : undefined;
  const meta = object(data?.metadata);
  const duration = object(row.duration);
  if (typeof data?.output === "string") text = data.output;
  const header = text?.slice(0, 512).match(/^(?:(?:Chunk ID: [^\n]*|Script completed)\n)?Wall time: ([\d.]+) *(?:seconds|s)\n((?:[^\n]*\n)*?)Output: *\n/);
  const exit = row.exit_code ?? data?.exit_code ?? meta?.exit_code ?? header?.[2].match(/Process exited with code (-?\d+)/)?.[1];
  const session = data?.session_id ?? header?.[2].match(/Process running with session ID (\d+)/)?.[1];
  const seconds = data?.wall_time_seconds ?? meta?.duration_seconds ?? header?.[1];
  const numeric = (value: unknown) => typeof value === "number" || typeof value === "string" ? Number(value) : NaN;
  const ms = row.duration_ms ?? (duration && typeof duration.secs === "number" ?
    duration.secs * 1000 + numeric(duration.nanos ?? 0) / 1e6 : numeric(seconds) * 1000);
  const failed = row.is_error === true || row.isError === true || row.success === false || row.status === "failed" ||
    exit != null && numeric(exit) !== 0;
  return {
    type: "result", id, at,
    status: failed ? "error" : Number.isSafeInteger(numeric(session)) && exit == null ? "running" : "done",
    durationMs: typeof ms === "number" && Number.isFinite(ms) && ms >= 0 ? Math.round(ms) : undefined,
    session: Number.isSafeInteger(numeric(session)) ? numeric(session) : undefined,
    output: clean(header && text ? text.slice(header[0].length) : text, OUTPUT_CHARS),
  };
}

export function parsePaneActivity(
  runtime: FileRuntime, row: Fields, onCall?: (name: string, input: unknown) => void,
): PaneActivity[] | undefined {
  const events: PaneActivity[] = [];
  const message = object(row.message);
  const at = timestampOf(row.timestamp ?? row.created_at ?? message?.timestamp) ?? undefined;
  if ((runtime === "pi" || runtime === "omp") && row.type === "compaction" ||
      runtime === "claude" && !row.isSidechain && row.type === "system" && row.subtype === "compact_boundary" ||
      runtime === "codex" && row.type === "compacted") {
    return [{ type: "compact", at, started: false }];
  }
  const call = (id: unknown, name: unknown, input: unknown, status?: PaneChatStep["status"]) => {
    if (typeof name !== "string" || !/^[\w.:-]{1,256}$/.test(name)) return;
    onCall?.(name, input);
    events.push({ type: "call", id: identifier(id), at, status, ...describe(name, input) });
  };
  const finish = (key: unknown, value: Fields, output: unknown) => {
    const id = identifier(key);
    if (id) events.push(result(id, at, value, output));
  };
  if (runtime === "codex") {
    const item = object(row.payload);
    if (!item || row.type !== "response_item" && row.type !== "event_msg") return;
    const id = item.call_id ?? item.id;
    if (item.type === "context_compacted" ||
        (item.type === "item_started" || item.type === "item_completed") && object(item.item)?.type === "ContextCompaction") {
      return [{ type: "compact", at, started: item.type === "item_started" }];
    }
    switch (item.type) {
      case "item_completed": {
        // Code mode records the tools inside an opaque JavaScript call as
        // separate items. Only project public activity, never the script.
        const native = object(item.item);
        const key = identifier(native?.id);
        if (!native || !key) break;
        let action: Pick<Call, "summary" | "hideOutput"> | undefined;
        switch (native.type) {
          case "CommandExecution": action = shell(commandText(native.command)); break;
          case "FileChange": action = describe("apply_patch", { path: Object.keys(object(native.changes) ?? {})[0] }); break;
          case "McpToolCall": action = { summary: { kind: "tool", title: clean(native.tool, 100)?.replaceAll("_", " ") || "MCP tool" } }; break;
          case "ImageView": action = { summary: { kind: "read", title: "View image", detail: clean(native.path) } }; break;
          case "SubAgentActivity": {
            const title = native.kind === "completed" ? "Agent finished" : native.kind === "started" ? "Started agent" : "Agent update";
            action = { summary: { kind: "tool", title, detail: clean(native.agent_path, 100) } };
            break;
          }
          default: break;
        }
        if (!action) break;
        events.push({ type: "call", id: key, at, source: "item", ...action });
        finish(key, native, native.type === "CommandExecution" && !action.hideOutput ? native.aggregated_output : undefined);
        break;
      }
      case "function_call": case "custom_tool_call":
        call(id, item.name, item.arguments ?? item.input);
        if (events[0]?.type === "call" && typeof item.name === "string" && /^(?:functions\.)?(?:exec|wait)$/.test(item.name)) {
          events[0].source = "wrapper";
        }
        break;
      case "function_call_output": case "custom_tool_call_output":
        finish(id, item, item.output);
        break;
      case "web_search_call":
        call(id, "web_search", item.action, item.status === "completed" ? "done" : item.status === "failed" ? "error" : undefined);
        break;
      case "local_shell_call": case "exec_command_begin": case "exec_command_end":
        call(id, "exec_command", item.action ?? item);
        if (item.type === "exec_command_end") finish(id, item, item.aggregated_output || item.stdout || item.stderr);
        break;
      case "patch_apply_begin": case "patch_apply_end":
        call(id, "apply_patch", { path: Object.keys(object(item.changes) ?? {})[0] });
        if (item.type === "patch_apply_end") finish(id, item, undefined);
        break;
      case "turn_aborted": case "task_complete": case "turn_complete":
        events.push({ type: "end" });
        break;
    }
  } else if ((runtime === "pi" || runtime === "omp") && row.type === "message" && message) {
    if (message.role === "toolResult") finish(message.toolCallId, message, message.content);
    if (message.role === "assistant") {
      if (Array.isArray(message.content)) for (const part of message.content) {
        if (part?.type === "toolCall") call(part.id, part.name, part.arguments);
        if (events.length >= 16) break;
      }
      if (typeof message.stopReason === "string" && ["stop", "aborted", "error", "length"].includes(message.stopReason)) {
        events.push({ type: "end" });
      }
    }
  } else if (runtime === "claude" && !row.isSidechain && !row.isMeta && !row.isCompactSummary && !row.isVisibleInTranscriptOnly) {
    if (Array.isArray(message?.content)) for (const part of message.content) {
      if (row.type === "assistant" && part?.type === "tool_use") call(part.id, part.name, part.input);
      if (row.type === "user" && part?.type === "tool_result") finish(part.tool_use_id, part, part.content);
      if (events.length >= 16) break;
    }
    if (message?.stop_reason === "end_turn") events.push({ type: "end" });
  } else if (runtime === "grok") {
    if (row.type === "assistant" && Array.isArray(row.tool_calls)) for (const part of row.tool_calls) {
      const tool = object(part?.function) ?? object(part);
      if (tool) call(part.id, tool.name, tool.arguments);
      if (events.length >= 16) break;
    }
    if (row.type === "tool_result" || row.type === "tool") finish(row.tool_call_id, row, row.content);
  }
  return events.length ? events : undefined;
}

// Keep links, messages and rollback markers even when a burst of results
// exceeds the output budget. Appends share earlier entries with the cache.
export function boundPaneActivity(entries: TranscriptEntry[]): void {
  let events = 0;
  let chars = 0;
  let start = entries.length;
  const commands = new Set<string>();
  for (const entry of entries) {
    for (const event of entry.activity ?? []) {
      if (event.type === "call" && event.id && !event.hideOutput &&
          (event.summary.kind === "command" || event.session !== undefined)) commands.add(event.id);
    }
  }
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i];
    if (!entry.activity) {
      entries[--start] = entry;
      continue;
    }
    events += entry.activity.length;
    if (events > MAX_EVENTS) {
      // Discard tool-only records so a long command history cannot push
      // its own prompt out of the window reserved for text and links.
      const { activity: _activity, ...rest } = entry;
      if (Object.values(rest).some(value => value !== undefined)) entries[--start] = rest;
      continue;
    }
    const activity = entry.activity.map(event => {
      if (event.type !== "result" || !event.output) return event;
      if (!commands.has(event.id)) return { ...event, output: undefined };
      chars += event.output.length;
      return chars <= MAX_OUTPUT ? event : { ...event, output: undefined };
    });
    entries[--start] = { ...entry, activity };
  }
  entries.splice(0, start);
}

export function paneTurnSteps(entries: TranscriptEntry[], index: number, latest: boolean): PaneChatStep[] {
  const steps: PaneChatStep[] = [];
  const calls = new Map<string, PaneChatStep>();
  const sessions = new Map<number, PaneChatStep>();
  const hidden = new Set<PaneChatStep>();
  const replaced = new Set<PaneChatStep>();
  let wrapper: PaneChatStep | undefined;
  let after = index;
  let settled = 0;
  for (const entry of entries) {
    if (entry.message?.role === "assistant") {
      after++;
      settled = steps.length;
    }
    for (const event of entry.activity ?? []) {
      if (event.type === "end") {
        settled = steps.length;
      } else if (event.type === "compact") {
        // Codex can record a native item, a replacement history and a
        // context_compacted event for one compaction. Never copy the summary.
        const last = steps.at(-1);
        if (last?.kind === "compact" && last.after === after && (!event.started || last.status === "running")) {
          if (!event.started && last.status === "running") {
            last.status = "done";
            last.title = "Context compacted";
            if (event.at && last.at && event.at > last.at) last.durationMs = event.at - last.at;
          }
        } else {
          steps.push({ kind: "compact", id: "compact-" + steps.length, after, at: event.at,
            title: event.started ? COMPACTING_CONTEXT : "Context compacted", status: event.started ? "running" : "done" });
        }
      } else if (event.type === "call") {
        // Codex can echo the same call in both an event and a response item.
        if (event.id && calls.has(event.id)) continue;
        const resumed = event.session !== undefined && sessions.get(event.session);
        const step: PaneChatStep = resumed || {
          ...event.summary, id: event.id && redactCredentials(event.id) === event.id ? event.id : "step-" + steps.length,
          after, at: event.at, status: event.status ?? "running",
        };
        if (event.source === "wrapper") wrapper = step;
        if (event.source === "item" && wrapper) replaced.add(wrapper);
        if (!resumed) steps.push(step);
        if (event.id) calls.set(event.id, step);
        if (event.hideOutput) hidden.add(step);
      } else {
        const step = calls.get(event.id);
        if (!step || step.status !== "running") continue;
        if (step === wrapper) wrapper = undefined;
        step.status = event.status;
        if (event.session !== undefined && event.status === "running") sessions.set(event.session, step);
        if (event.output && step.kind === "command" && !hidden.has(step)) {
          step.output = step.output ? (step.output + "\n" + event.output).slice(0, OUTPUT_CHARS) : event.output;
        }
        if (event.durationMs !== undefined) step.durationMs = (step.durationMs ?? 0) + event.durationMs;
        else if (event.at !== undefined && step.at !== undefined && event.at >= step.at) step.durationMs = event.at - step.at;
      }
    }
  }
  for (const [i, step] of steps.entries()) {
    if (step.status === "running" && (!latest || i < settled || step.kind === "compact" && i < steps.length - 1)) {
      step.status = "unknown";
      if (step.kind === "compact") step.title = "Context compaction";
    }
  }
  return replaced.size ? steps.filter(step => !replaced.has(step)) : steps;
}

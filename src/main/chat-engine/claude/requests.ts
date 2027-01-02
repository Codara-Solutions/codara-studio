// Approval results and question answers follow T3 Code
// (apps/server/src/orchestration-v2/Adapters/ClaudeAdapter.ts), MIT, (c) T3 Tools Inc.
import type {
  CanUseTool, ElicitationRequest, ElicitationResult, PermissionMode, PermissionResult, PermissionUpdate,
} from "@anthropic-ai/claude-agent-sdk";
import type { ChatQuestion, ChatRequest, ChatResponse } from "@shared/chat-engine";
import { argumentText, completeApproval, lines, mcpCallText, otherArguments, type Approval } from "../approval";
import { describeTool, DECLINED, isRecord, proposedChanges, text, type FileBefore, type McpServer } from "./tools";

type AskOptions = Parameters<CanUseTool>[2];
type Option = Approval["options"][number];
type Header = Pick<Approval, "id" | "at" | "turnId" | "itemId">;

export interface Pending<Result> {
  request: ChatRequest;
  /** What Claude gets for the user's answer. Throws on an answer that fits nothing. */
  answer(response: ChatResponse): Result;
}

const unfit = () => new Error("Claude Code did not offer this choice.");

const declined = (message?: string, interrupt = false): PermissionResult => ({
  behavior: "deny",
  message: message?.trim() ? `${DECLINED} They said: ${message.trim()}` : `${DECLINED} Do not try it another way unless they ask.`,
  ...(interrupt ? { interrupt } : {}),
});

const PLACES: Record<string, string> = {
  session: "for this session", localSettings: "in this project", projectSettings: "for everyone in this project", userSettings: "in every project",
};

function suggestionLabel(update: PermissionUpdate): string | null {
  const place = PLACES[update.destination] ?? "from now on";
  switch (update.type) {
    case "addRules": {
      if (update.behavior !== "allow" || !update.rules.length) return null;
      const rules = update.rules.map(({ toolName, ruleContent }) => (ruleContent ? `${toolName}(${ruleContent})` : toolName));
      return `Always allow ${rules.join(", ")} ${place}`;
    }
    case "addDirectories": return `Allow access to ${update.directories.join(", ")} ${place}`;
    case "setMode": return update.mode === "acceptEdits" ? "Allow all edits for this session" : null;
    default: return null;
  }
}

function approvalKind(name: string): Approval["kind"] {
  if (name === "Bash" || name === "PowerShell") return "command";
  return /^(Edit|MultiEdit|Write|NotebookEdit)$/.test(name) ? "edit" : "tool";
}

export function approval(name: string, input: Record<string, unknown>, asked: AskOptions, header: Header, cwd: string, servers: McpServer[], before?: FileBefore): Pending<PermissionResult> {
  const kind = approvalKind(name);
  const shown = describeTool(name, input, servers);
  const changes = kind === "edit" ? proposedChanges(name, input, cwd, before) : undefined;
  const always = asked.suppressAlwaysAllowRule ? [] : (asked.suggestions ?? []).flatMap((update, index) => {
    const label = suggestionLabel(update);
    return label ? [{ option: { id: `always:${index}`, label, role: "allow-always" } satisfies Option, update }] : [];
  });
  const options: Option[] = [
    { id: "allow", label: "Allow once", role: "allow" },
    ...always.map(({ option }) => option),
    { id: "deny", label: "Decline", role: "deny" },
    { id: "stop", label: "Decline and stop", role: "stop" },
  ];
  const title = asked.title ?? { command: "Run this command?", edit: "Change this file?", tool: `Use ${asked.displayName ?? shown.title}?`, permission: "Allow this?" }[kind];
  const command = kind === "command" ? text(input.command) : "";
  const detail = command || (changes ? "" : shown.mcp ? mcpCallText(shown.mcp.server, shown.mcp.tool, input) : argumentText(input));
  const reason = lines(
    lines(asked.decisionReason, asked.blockedPath && `Outside the project: ${asked.blockedPath}`) || (command && text(input.description)),
    command ? otherArguments(input, ["command", "description"])
      : changes && otherArguments(input, ["file_path", "notebook_path", "old_string", "new_string", "content", "new_source", ...(input.replace_all === true ? [] : ["replace_all"])]),
  );
  return {
    request: completeApproval({
      ...header, type: "approval", kind, title, cwd, options, detail, ...(reason ? { reason } : {}), ...(changes ? { changes } : {}),
    }),
    answer(response) {
      if (response.type !== "approval") throw unfit();
      const { optionId, message } = response;
      if (optionId === "allow") return { behavior: "allow", updatedInput: input, decisionClassification: "user_temporary" };
      if (optionId === "deny") return declined(message);
      if (optionId === "stop") return declined(message, true);
      const chosen = always.find(({ option }) => option.id === optionId);
      if (!chosen) throw unfit();
      return {
        behavior: "allow", updatedInput: input, updatedPermissions: [chosen.update],
        decisionClassification: chosen.update.destination === "session" ? "user_temporary" : "user_permanent",
      };
    },
  };
}

export function question(input: Record<string, unknown>, header: Header): Pending<PermissionResult> {
  const asked = Array.isArray(input.questions) ? input.questions.filter(isRecord) : [];
  const questions: ChatQuestion[] = asked.map((entry, index) => ({
    id: String(index), text: text(entry.question), multiple: entry.multiSelect === true, allowOther: true,
    ...(text(entry.header) ? { header: text(entry.header) } : {}),
    options: (Array.isArray(entry.options) ? entry.options.filter(isRecord) : []).map((option, at) => ({
      id: `option:${at}`, label: text(option.label), ...(text(option.description) ? { description: text(option.description) } : {}),
    })),
  }));
  return {
    request: { ...header, type: "question", questions, fromAgent: true },
    answer(response) {
      if (response.type !== "question") throw unfit();
      const answers: Record<string, string> = {};
      for (const { id, text: words, options } of questions) {
        const given = (response.answers[id] ?? []).map((answer) => options.find((option) => option.id === answer)?.label ?? answer.trim()).filter(Boolean);
        if (given.length) answers[words] = given.join(", ");
      }
      if (response.declined || !Object.keys(answers).length) {
        return { behavior: "deny", message: `${DECLINED} They did not answer the question. Continue without it, or stop if you cannot.` };
      }
      return { behavior: "allow", updatedInput: { ...input, answers } };
    },
  };
}

/** `modes` are the permission modes the approved plan may run in, the likeliest first. */
export function plan(words: string, input: Record<string, unknown>, header: Header, modes: { id: PermissionMode; label: string }[]): Pending<PermissionResult> {
  const granted = Array.isArray(input.allowedPrompts) && input.allowedPrompts.length > 0
    ? `\n\nWith this plan, Claude may also do this without asking:\n\n${JSON.stringify(input.allowedPrompts, null, 2).replace(/^/gm, "    ")}` : "";
  return {
    request: {
      ...header, type: "plan", text: words + granted,
      options: [...modes.map(({ id, label }) => ({ id, label, role: "allow" as const })), { id: "deny", label: "Keep planning", role: "deny" as const }],
    },
    answer(response) {
      if (response.type !== "plan") throw unfit();
      if (response.optionId === "deny") {
        return { behavior: "deny", message: response.message?.trim() ? `${DECLINED} Change the plan: ${response.message.trim()}` : `${DECLINED} They want to keep planning. Wait for what they say next.` };
      }
      const mode = modes.find(({ id }) => id === response.optionId);
      if (!mode) throw unfit();
      return { behavior: "allow", updatedInput: input, updatedPermissions: [{ type: "setMode", mode: mode.id, destination: "session" }] };
    },
  };
}

export function elicitation(asked: ElicitationRequest, header: Header): Pending<ElicitationResult> {
  return {
    request: {
      ...header, type: "elicitation", server: asked.serverName, message: asked.message,
      ...(asked.requestedSchema ? { schema: asked.requestedSchema } : {}), ...(asked.url ? { url: asked.url } : {}),
    },
    answer(response) {
      if (response.type !== "elicitation") throw unfit();
      return {
        action: response.action,
        ...(response.action === "accept" && isRecord(response.content) ? { content: response.content as ElicitationResult["content"] } : {}),
      };
    },
  };
}

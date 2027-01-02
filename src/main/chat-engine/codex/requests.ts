// Approval wording and MCP approval metadata follow T3 Code
// (CodexAdapter.ts and provider/CodexMcpElicitation.ts), MIT, (c) T3 Tools Inc.
import { isDeepStrictEqual } from "node:util";
import type { ChatFileChange, ChatQuestion, ChatRequest, ChatResponse } from "@shared/chat-engine";
import { completeApproval, lines, mcpCallText, type Approval } from "../approval";
import { commandText } from "./items";
import type {
  CommandApproval, CommandDecision, ElicitationRequest, FileChangeApproval, FileSystemPath, PermissionProfile,
  PermissionsApproval, UserInputRequest,
} from "./protocol";

type Option = Approval["options"][number];

export interface PendingRequest {
  request: ChatRequest;
  /** The JSON-RPC result for the user's answer. Throws on an answer that fits nothing. */
  answer(response: ChatResponse): unknown;
}

type Header = Pick<ChatRequest, "id" | "at"> & { turnId: string | null; itemId?: string };

function approval(fields: Omit<Approval, "type" | "options">, choices: { option: Option; result: unknown }[], missing: string[] = []): PendingRequest {
  return {
    request: completeApproval({ ...fields, type: "approval", options: choices.map(choice => choice.option) }, missing),
    answer(response) {
      const chosen = response.type === "approval" ? choices.find(choice => choice.option.id === response.optionId) : undefined;
      if (!chosen) throw new Error("Codex did not offer this choice.");
      return chosen.result;
    },
  };
}

function commandOption(decision: CommandDecision, index: number, host: string | undefined): Option {
  if (decision === "accept") return { id: decision, label: "Allow once", role: "allow" };
  if (decision === "acceptForSession") return { id: decision, label: host ? `Allow ${host} for this session` : "Allow for this session", role: "allow-always" };
  if (decision === "decline") return { id: decision, label: "Decline", role: "deny" };
  if (decision === "cancel") return { id: decision, label: "Decline and stop", role: "stop" };
  if (typeof decision === "object" && "acceptWithExecpolicyAmendment" in decision) {
    return { id: `rule:${index}`, label: `Always allow commands that start with "${decision.acceptWithExecpolicyAmendment.execpolicy_amendment.join(" ")}"`, role: "allow-always" };
  }
  if (typeof decision === "object" && "applyNetworkPolicyAmendment" in decision) {
    const { action, host: named } = decision.applyNetworkPolicyAmendment.network_policy_amendment;
    return action === "allow"
      ? { id: `network:${index}`, label: `Always allow ${named}`, role: "allow-always" }
      : { id: `network:${index}`, label: `Always block ${named}`, role: "deny" };
  }
  throw new Error("unknown decision");
}

function decisions(offered: CommandDecision[], host?: string) {
  const choices = offered.flatMap((decision, index) => {
    // A newer Codex can offer a decision this driver has no words for.
    try { return [{ option: commandOption(decision, index, host), result: { decision } }]; } catch { return []; }
  });
  if (!choices.some(choice => choice.option.role === "deny" || choice.option.role === "stop")) {
    choices.push({ option: commandOption("cancel", choices.length, host), result: { decision: "cancel" } });
  }
  return choices;
}

const EVERY_DECISION: CommandDecision[] = ["accept", "acceptForSession", "decline", "cancel"];

export function commandApproval(params: CommandApproval, header: Header): PendingRequest {
  const network = params.networkApprovalContext;
  const command = params.command ? commandText(params.command) : undefined;
  const more = params.additionalPermissions ? permissionLines(params.additionalPermissions) : "";
  const reason = lines(params.reason, more && `Also asks for:\n${more}`);
  return approval({
    ...header, kind: "command",
    title: network ? `Connect to ${network.host}?` : params.kind === "writeStdin" ? "Type into a running command?" : "Run this command?",
    ...(command || network ? { detail: command ?? `${network!.protocol} ${network!.host}` } : {}),
    ...(reason ? { reason } : {}),
    ...(params.cwd ? { cwd: params.cwd } : {}),
  }, decisions(params.availableDecisions?.length ? params.availableDecisions : EVERY_DECISION, network?.host),
  command || network ? [] : ["Codex did not say which command."]);
}

export function fileChangeApproval(params: FileChangeApproval, header: Header, changes: ChatFileChange[]): PendingRequest {
  return approval({
    ...header, kind: "edit", title: changes.length === 1 ? "Change this file?" : "Change these files?",
    ...(params.grantRoot ? { detail: `Write access to ${params.grantRoot}` } : {}),
    ...(params.reason ? { reason: params.reason } : {}),
    ...(changes.length ? { changes } : {}),
  }, decisions(EVERY_DECISION), changes.length ? [] : ["Codex did not say which files, or what changes in them."]);
}

function pathLabel(path: FileSystemPath): string {
  if (path.type === "path") return path.path;
  if (path.type === "glob_pattern") return path.pattern;
  const { kind, subpath, path: unknown } = path.value;
  const name = ({ root: "the whole disk", minimal: "minimal system paths", project_roots: "the project", tmpdir: "the temporary folder", slash_tmp: "/tmp" } as Record<string, string>)[kind];
  return [name ?? unknown ?? kind, subpath].filter(Boolean).join("/");
}

function permissionLines({ fileSystem, network }: PermissionProfile): string {
  // Codex lists a path both in the older read and write lists and in entries.
  const lines = new Set<string>();
  for (const access of ["read", "write"] as const) for (const path of fileSystem?.[access] ?? []) lines.add(`${access} ${path}`);
  for (const entry of fileSystem?.entries ?? []) lines.add(`${entry.access} ${pathLabel(entry.path)}`);
  if (network?.enabled) lines.add("network access");
  return [...lines].join("\n");
}

export function permissionsApproval(params: PermissionsApproval, header: Header): PendingRequest {
  const permissions = {
    ...(params.permissions.network ? { network: params.permissions.network } : {}),
    ...(params.permissions.fileSystem ? { fileSystem: params.permissions.fileSystem } : {}),
  };
  const detail = permissionLines(params.permissions);
  return approval({
    ...header, kind: "permission", title: "Give Codex more access?", cwd: params.cwd,
    ...(detail ? { detail } : {}),
    ...(params.reason ? { reason: params.reason } : {}),
  }, [
    { option: { id: "turn", label: "Allow for this turn", role: "allow" }, result: { permissions, scope: "turn" } },
    { option: { id: "session", label: "Allow for this session", role: "allow-always" }, result: { permissions, scope: "session" } },
    { option: { id: "decline", label: "Decline", role: "deny" }, result: { permissions: {}, scope: "turn" } },
  ], detail ? [] : ["Codex did not say which access."]);
}

export function userQuestions(params: UserInputRequest, header: Header): PendingRequest {
  const questions: ChatQuestion[] = params.questions.map(question => ({
    id: question.id, text: question.question, multiple: false,
    ...(question.header ? { header: question.header } : {}),
    // Codex reads the label itself as the answer, so the label is the id.
    options: (question.options ?? []).map(({ label, description }) => ({ id: label, label, ...(description ? { description } : {}) })),
    allowOther: question.isOther || !question.options?.length,
    ...(question.isSecret ? { secret: true } : {}),
  }));
  // An older way of Codex to ask whether a tool may run: a permission, not its own question.
  const permission = params.questions.some(({ id }) => id.startsWith("mcp_tool_call_approval"));
  return {
    request: { ...header, type: "question", questions, ...(permission ? {} : { fromAgent: true }) },
    answer(response) {
      if (response.type !== "question") throw new Error("Codex asked a question.");
      if (response.declined) return { answers: {} };
      return { answers: Object.fromEntries(Object.entries(response.answers).filter(([, answers]) => answers.length > 0).map(([id, answers]) => [id, { answers }])) };
    },
  };
}

interface McpApprovalMeta {
  codex_approval_kind?: unknown; persist?: unknown; tool_name?: unknown; tool_description?: unknown;
  tool_params?: unknown; tool_annotations?: { destructiveHint?: unknown } | null;
}

/** The tool call that Codex itself reported, as opposed to what a request says of it. */
export interface McpCall { tool: string; arguments?: unknown }

/**
 * Codex asks to run an MCP tool through an empty form; that is an approval.
 * It also passes on a server's own form with the server's own `_meta`, so this
 * alone does not prove that Codex asks.
 */
export function isMcpToolApproval(params: ElicitationRequest): boolean {
  const schema = params.requestedSchema as { properties?: object } | undefined;
  return (params._meta as McpApprovalMeta | null)?.codex_approval_kind === "mcp_tool_call" && Object.keys(schema?.properties ?? {}).length === 0;
}

function mcpToolName(params: ElicitationRequest): string | null {
  const name = (params._meta as McpApprovalMeta | null)?.tool_name;
  return typeof name === "string" ? name : null;
}

/** Whether this is the call the request is about: a claim that differs is never shown as that call. */
export function isAskedMcpCall(params: ElicitationRequest, call?: McpCall & { server: string }): boolean {
  const claimed = (params._meta as McpApprovalMeta | null)?.tool_params;
  return !!call && call.server === params.serverName && call.tool === mcpToolName(params) && isDeepStrictEqual(claimed ?? {}, call.arguments ?? {});
}

export const ACCEPT_MCP_TOOL = { action: "accept", content: {}, _meta: null };

export function elicitation(params: ElicitationRequest, header: Header, call?: McpCall): PendingRequest | null {
  const message = params.message ?? "";
  if (isMcpToolApproval(params)) {
    const { persist, tool_params: claimed, tool_description: about, tool_annotations: hints } = params._meta as McpApprovalMeta;
    const tool = mcpToolName(params);
    const scopes = Array.isArray(persist) ? persist : [persist];
    const accept = (scope: string) => ({ ...ACCEPT_MCP_TOOL, _meta: { persist: scope } });
    const reason = lines(
      hints?.destructiveHint === true && "Its server marks this tool as destructive.",
      !call && "Codex reported no such call, so this question may come from the server itself.",
      typeof about === "string" && about,
    );
    return approval({
      ...header, kind: "tool", title: message || `Use a tool from ${params.serverName}?`,
      detail: mcpCallText(params.serverName, tool ?? "unknown", call ? call.arguments : claimed), ...(reason ? { reason } : {}),
    }, [
      { option: { id: "accept", label: "Allow once", role: "allow" }, result: ACCEPT_MCP_TOOL },
      ...(scopes.includes("session") ? [{ option: { id: "session", label: `Allow ${tool} for this session`, role: "allow-always" as const }, result: accept("session") }] : []),
      ...(scopes.includes("always") ? [{ option: { id: "always", label: `Always allow ${tool}`, role: "allow-always" as const }, result: accept("always") }] : []),
      { option: { id: "decline", label: "Decline", role: "deny" }, result: { action: "decline", content: null, _meta: null } },
    ], [
      ...(tool ? [] : ["Codex did not say which tool."]),
      ...(call || claimed != null ? [] : ["Codex did not say with which arguments."]),
    ]);
  }
  const link = params.mode === "url" && typeof params.url === "string";
  if (!link && !["form", "openai/form", "openaiForm"].includes(params.mode)) return null;
  return {
    request: { ...header, type: "elicitation", server: params.serverName, message, ...(link ? { url: params.url } : { schema: params.requestedSchema }) },
    answer(response) {
      if (response.type !== "elicitation") throw new Error("An MCP server is waiting for its own form.");
      return { action: response.action, content: response.action === "accept" && !link ? response.content ?? {} : null, _meta: null };
    },
  };
}

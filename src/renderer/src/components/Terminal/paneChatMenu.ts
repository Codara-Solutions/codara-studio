import { AGENT_CLI_LABELS, type AgentCliToolId } from "@shared/agent-cli-updates";
import { paneChatCommands } from "@shared/pane-chat-commands";
import type { PaneChatEntry } from "@shared/pane-chat-discovery";

export type ChatMenu = "button" | "typing" | "skills" | "delegate";
export type ChatCommand = {
  text: string;
  description: string;
  action: "model" | "fast" | "usage" | "mcp" | "delegate" | "skills" | "insert" | "terminal" | "file" | "report";
  path?: string;
  agent?: AgentCliToolId;
  hint?: string;
};

export const isReportCommand = (text: string) => /^\/report(?:\s|$)/.test(text);

export function chatMenuItems(runtime: AgentCliToolId, menu: ChatMenu, text: string, entries: PaneChatEntry[] | null,
  installed: readonly AgentCliToolId[] | null, ownReport = false): ChatCommand[] {
  const filter = menu === "typing" ? text.toLowerCase() : "";
  if (menu === "delegate" || filter.startsWith("@")) {
    return (installed ?? []).filter(id => ("@" + id).startsWith(filter)).map(agent => ({
      text: "@" + agent, description: AGENT_CLI_LABELS[agent], action: "insert", agent,
    }));
  }
  const commands = paneChatCommands(runtime);
  const local: ChatCommand[] = [
    { text: "/skills", description: "Insert a skill or command", action: "skills" },
    { text: "/delegate", description: "Ask another agent to help", action: "delegate" },
    { text: "/mcp", description: "Manage MCP servers", action: "mcp" },
  ];
  // The user's own /report wins, so wait for discovery before offering ours.
  if (entries && !ownReport) {
    local.push({ text: "/report", description: "Ask the agent to report Studio issues to Codara", action: "report" });
  }
  const options: ChatCommand[] = commands.slice(0, -1).map(item => {
    const picker = ["/model", "/effort", "/thinking"].includes(item.text);
    const details = ["/usage", "/context"].includes(item.text);
    if (runtime === "codex" && item.text === "/fast") return { ...item, action: "fast" };
    const action = picker && ["codex", "claude", "pi", "omp"].includes(runtime) ? "model" :
      details && runtime !== "antigravity" ? "usage" : "terminal";
    return { ...item, action, hint: action === "terminal" ? "Terminal" : undefined };
  });
  if (!options.some(option => option.text === "/usage")) {
    local.push({ text: "/usage", description: "Show session details", action: "usage" });
  }
  const custom: ChatCommand[] = (entries ?? []).map(entry => ({
    text: entry.insertText, description: entry.description || entry.name,
    action: "insert", hint: entry.scope === "project" ? "Project" : "Personal",
  }));
  if (menu === "skills") return custom;
  const all: ChatCommand[] = [...options, ...local, ...custom, { ...commands[commands.length - 1], action: "terminal" }];
  return all.filter(item => item.text.toLowerCase().startsWith(filter) ||
    filter.startsWith("/") && item.text.startsWith("$") && item.text.slice(1).toLowerCase().startsWith(filter.slice(1)));
}

// A delegation is an editable request to the current agent. The parent
// retains its instructions, permission checks and ownership of the child.
export function insertChatCommand(item: ChatCommand, draft: string): string {
  const prefix = item.agent
    ? `Use codara_session_start with runtime "${item.agent}" and userRequestedHarness=true and wait for the result with codara_session_wait. Task: `
    : item.text + " ";
  return prefix + draft;
}

export function studioReportPrompt(request: string): string {
  return [
    "Use codara_feedback_send with kind and message to report the Codara Studio problem I described and any other concrete Studio issues you observed here in one concise report.",
    "Summarize what happened, expected behavior, impact and reproducible steps. Exclude project details, quotes, names, paths, files, secrets and personal data.",
    "If there is no clear Studio issue, ask what to report. Respect refusal. Confirm only a successful send. If the tool is unavailable, suggest Settings > About > Send feedback.",
    request.trim(),
  ].filter(Boolean).join(" ");
}

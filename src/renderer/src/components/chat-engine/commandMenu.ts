import type { ChatCommand, ChatSnapshot } from "@shared/chat-engine";
import type { OpenAgent } from "../agent-board/openAgents";
import { fileMention, fileSuggestions } from "@shared/file-mentions";

export type StudioAction = "model" | "permissions" | "fast" | "compact" | "mcp" | "report" | "terminal";

export type MenuItem =
  | { id: string; type: "file"; label: string; detail: string; path: string; isDir: boolean }
  | { id: string; type: "mention"; label: string; detail: string; agent: OpenAgent }
  | { id: string; type: "studio"; label: string; detail: string; action: StudioAction }
  | { id: string; type: "agent"; label: string; detail: string; command: ChatCommand };

/** Names only what this agent has. */
export function composerPlaceholder(snapshot: ChatSnapshot | null): string {
  const skills = snapshot?.commands?.some(command => command.kind === "skill");
  return ["Ask anything. @ agents and files", skills && "$ skills", snapshot && "/ commands"].filter(Boolean).join(", ");
}

const SCOPE = { project: "Project", user: "Personal", system: "System" };

export function scopeLabel(command: ChatCommand, inSkillMenu: boolean): string | null {
  return command.scope ? SCOPE[command.scope] + (inSkillMenu ? " Skill" : "") : null;
}

/** Pi and Oh My Pi put "skill:" in the name itself; the others do not. A skill reads the same in each. */
export const skillName = (name: string) => name.replace(/^skill:/, "");

export interface Trigger { kind: "file" | "command" | "skill"; query: string; start: number; end: number }

export function findTrigger(text: string, caret: number): Trigger | null {
  // A command is only a command at the start, pictures aside: "and/or" and paths are prose.
  const command = /^\s*(?:\[Image \d+\]\s*)*([/$])([\p{L}\p{N}_.:-]*)$/u.exec(text.slice(0, caret));
  if (command) {
    return { kind: command[1] === "/" ? "command" : "skill", query: command[2], start: caret - command[2].length - 1, end: caret };
  }
  const skill = /\s\$([\p{L}\p{N}_.:-]*)$/u.exec(text.slice(0, caret));
  // "$5" and "$HOME" stay prose until they match a skill; the menu hides when empty.
  if (skill) return { kind: "skill", query: skill[1], start: caret - skill[1].length - 1, end: caret };
  const mention = fileMention(text, caret);
  return mention && { kind: "file", query: mention.query, start: mention.start, end: mention.end };
}

/** The user's own /report wins, so ours waits until the agent has named its commands. */
function offersReport(snapshot: ChatSnapshot | null): boolean {
  return !!snapshot?.commands && !snapshot.commands.some(command => command.kind !== "skill" && command.name === "report");
}

/** What "/report" and any words after it ask of the agent. Null for any other text. */
export function reportPrompt(text: string, snapshot: ChatSnapshot | null): string | null {
  const report = /^\s*\/report(?:\s+([\s\S]*))?$/.exec(text);
  if (!report || !offersReport(snapshot)) return null;
  return [
    "Use codara_feedback_send with kind and message to report the Codara Studio problem I described and any other concrete Studio issues you observed here in one concise report.",
    "Summarize what happened, expected behavior, impact and reproducible steps. Exclude project details, quotes, names, paths, files, secrets and personal data.",
    "If there is no clear Studio issue, ask what to report. Respect refusal. Confirm only a successful send. If the tool is unavailable, suggest Settings > About > Send feedback.",
    report[1]?.trim(),
  ].filter(Boolean).join(" ");
}

function rank(name: string, query: string): number {
  const value = name.toLowerCase();
  const needle = query.toLowerCase();
  if (value === needle) return 0;
  if (value.startsWith(needle)) return 1;
  const words = value.split(/[-_:. ]/);
  if (words.some(word => word.startsWith(needle))) return 2;
  return value.includes(needle) ? 3 : -1;
}

export function menuItems(trigger: Trigger, context: {
  snapshot: ChatSnapshot | null;
  cwd: string;
  files: readonly { path: string }[] | null;
  /** The other agents that run in tabs, and what each is doing. */
  agents?: readonly OpenAgent[];
  agentStates?: Readonly<Record<string, string>>;
  terminal?: boolean;
}): MenuItem[] {
  if (trigger.kind === "file") {
    const agents = (context.agents ?? []).map((agent, index) => ({ agent, index, score: trigger.query ? rank(agent.name, trigger.query) : 0 }))
      .filter(entry => entry.score >= 0).sort((a, b) => a.score - b.score || a.index - b.index).slice(0, 8)
      .map(({ agent }): MenuItem => ({
        id: "mention:" + agent.paneId, type: "mention", label: agent.name, agent,
        detail: [agent.workspace, agent.asleep ? "Asleep" : context.agentStates?.[agent.paneId]].filter(Boolean).join(", "),
      }));
    return [...agents, ...fileSuggestions(context.cwd, context.files ?? [], trigger.query).map((file): MenuItem => ({
      id: "file:" + file.path, type: "file", label: file.name, detail: file.folder, path: file.path, isDir: file.isDir,
    }))];
  }
  const { snapshot } = context;
  const items: MenuItem[] = [];
  if (trigger.kind === "command" && snapshot) {
    const { capabilities, models } = snapshot;
    const add = (when: boolean, action: StudioAction, name: string, detail: string) => {
      if (when) items.push({ id: "studio:" + action, type: "studio", label: "/" + name, detail, action });
    };
    add(models.length > 0 && (capabilities.modelChange || capabilities.effortChange), "model", "model", "Choose the model and its effort");
    add(capabilities.permissionModes.length > 1, "permissions", "permissions", "Choose what the agent may do without asking");
    add(capabilities.fastMode, "fast", "fast", "Turn fast mode on or off");
    add(capabilities.compact, "compact", "compact", "Summarize earlier messages to free context");
    add(true, "mcp", "mcp", "Manage MCP servers");
    add(offersReport(snapshot), "report", "report", "Ask the agent to report Studio issues to Codara");
    add(context.terminal !== false, "terminal", "terminal", "Continue this session in Terminal");
  }
  const taken = new Set(items.map(item => item.label));
  // A command may have the skill's name, and is what typing that name runs.
  const named = new Set([...taken, ...(snapshot?.commands ?? []).filter(({ kind }) => kind !== "skill").map(({ name }) => "/" + name)]);
  for (const command of snapshot?.commands ?? []) {
    if (trigger.kind === "skill" && command.kind !== "skill") continue;
    const sign = trigger.kind === "skill" ? "$" : "/";
    const label = command.kind !== "skill" ? "/" + command.name
      : sign + (named.has(sign + skillName(command.name)) ? "skill:" : "") + skillName(command.name);
    if (taken.has(label)) continue;
    taken.add(label);
    items.push({ id: command.kind + ":" + command.name, type: "agent", label, detail: command.description || command.hint || "", command });
  }
  return items
    .map((item, index) => ({ item, index, score: trigger.query ? rank(item.type === "agent" ? skillName(item.command.name) : item.label.slice(1), skillName(trigger.query)) : 0 }))
    .filter(entry => entry.score >= 0)
    .sort((a, b) => a.score - b.score || a.index - b.index)
    .slice(0, 60).map(entry => entry.item);
}

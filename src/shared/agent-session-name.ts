// Which session a row of the rail's Agents list is, and what it asks or does
// (DESIGN.md, "Session names in the Agents list (2026-12)"). Pure, so
// scripts/test-agent-session-names.cjs loads it without the app.
//
// The name comes from the best source that has one: the user's name for a
// tab that holds this agent alone, the user's rename inside the agent program
// (Claude Code's /rename, Pi's session name), the title the program gave the
// conversation, the agent's own rail note, then what the row showed before
// (the latest prompt, a tab shared with other agents). A tab's default name
// ("terminals") and the agent's name come last. The user's rename of the row
// itself wins over all of these (agent-inbox.ts).

import { plainMentions } from "./tab-links";

export type AgentNameSource =
  | "tab"
  | "program-rename"
  | "program"
  | "note"
  | "prompt"
  | "tab-shared"
  | "default";

const RANK: Record<AgentNameSource, number> = {
  tab: 6,
  "program-rename": 5,
  program: 4,
  note: 3,
  prompt: 2,
  "tab-shared": 1,
  default: 0,
};

export function agentNameRank(source: AgentNameSource): number {
  return RANK[source] ?? 0;
}

/** The title an agent program gave its conversation, as main reads it. */
export interface AgentProgramTitle {
  text: string;
  /** Set by the user inside the program (Claude Code's /rename, Pi's name). */
  renamed: boolean;
}

// Names Codara or a shell gives a tab on its own: they say nothing about
// the session ("terminals", "split", "terminals 2", "zsh", "claude").
const DEFAULT_TAB_TITLE_RE =
  /^(?:terminals?|split|shell|pwsh|powershell|bash|zsh|fish|sh|cmd|claude(?: code)?|codex|grok|pi|omp|oh my pi|antigravity|agy)(?:\s*\d+)?$/i;

export function isDefaultTabTitle(title: string | null | undefined): boolean {
  const text = title?.trim();
  return !text || DEFAULT_TAB_TITLE_RE.test(text);
}

export const AGENT_NAME_MAX = 120;
export const AGENT_SAYS_MAX = 200;

/**
 * One plain line of at most `max` characters. A longer text is cut at the
 * last word boundary before the limit and ends with an ellipsis; its start is
 * never cut, so it always begins where the text begins.
 */
export function clipAgentLine(text: unknown, max: number): string | null {
  if (typeof text !== "string") return null;
  const plain = plainMentions(text).replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim();
  if (!plain) return null;
  if (plain.length <= max) return plain;
  const room = plain.slice(0, max - 1);
  const space = room.lastIndexOf(" ");
  // A single word longer than the line has no boundary to keep: cut it.
  let cut = space >= Math.floor(max / 2) ? room.slice(0, space) : room;
  // Never half of a character outside the basic plane (an emoji).
  if (/[\ud800-\udbff]$/.test(cut)) cut = cut.slice(0, -1);
  return `${cut.replace(/[\s.,;:!?-]+$/, "")}…`;
}

export interface AgentNameInput {
  /** The tab's title, as the layout holds it. */
  tabTitle: string | null;
  /** No other agent runs in the same tab, so the tab's name is this agent's. */
  aloneInTab: boolean;
  programTitle?: AgentProgramTitle | null;
  /** The agent's own note on the rail (codara_workspace_status). */
  note?: string | null;
  /** The user's latest prompt, when the agent's hooks report it. */
  prompt?: string | null;
  /** The agent's name ("Claude Code"): the last resort. */
  agentLabel: string;
}

export interface AgentName {
  name: string;
  source: AgentNameSource;
}

/** The best name a session has now. */
export function agentSessionName(input: AgentNameInput): AgentName {
  const tab = isDefaultTabTitle(input.tabTitle) ? null : clipAgentLine(input.tabTitle, AGENT_NAME_MAX);
  const program = clipAgentLine(input.programTitle?.text, AGENT_NAME_MAX);
  const candidates: Array<[string | null, AgentNameSource]> = [
    [input.aloneInTab ? tab : null, "tab"],
    [input.programTitle?.renamed ? program : null, "program-rename"],
    [input.programTitle?.renamed ? null : program, "program"],
    [clipAgentLine(input.note, AGENT_NAME_MAX), "note"],
    [clipAgentLine(input.prompt, AGENT_NAME_MAX), "prompt"],
    [input.aloneInTab ? null : tab, "tab-shared"],
  ];
  for (const [name, source] of candidates) if (name) return { name, source };
  return { name: clipAgentLine(input.tabTitle, AGENT_NAME_MAX) || input.agentLabel, source: "default" };
}

/** A name held for one session: a session that starts over in the pane forgets it. */
export interface HeldAgentName {
  session: string;
  name: string;
  source: AgentNameSource;
}

/**
 * The name a row shows, so it never flickers back to a worse source: a
 * source as good or better replaces the held name (a newer note replaces an
 * older one), a worse one does not (a note that is cleared leaves its text,
 * a prompt never replaces the program's title). Updates `memory`.
 */
export function holdAgentName(
  memory: Map<string, HeldAgentName>,
  key: string,
  session: string,
  next: AgentName,
): AgentName {
  const held = memory.get(key);
  if (held && held.session === session && agentNameRank(held.source) > agentNameRank(next.source)) {
    return { name: held.name, source: held.source };
  }
  memory.set(key, { session, name: next.name, source: next.source });
  return next;
}

/** What the line under a name says: a question, the work going on, or the last report. */
export type AgentSaysKind = "asks" | "working" | "said";

export interface AgentSays {
  kind: AgentSaysKind;
  text: string;
}

export const AGENT_SAYS_LABEL: Record<AgentSaysKind, string | null> = {
  asks: "Asks:",
  working: "Working:",
  said: null,
};

/** The first of `texts` that says something, as a line of the given kind; null when none does. */
export function agentSays(kind: AgentSaysKind, ...texts: Array<string | null | undefined>): AgentSays | null {
  for (const text of texts) {
    const line = clipAgentLine(text, AGENT_SAYS_MAX);
    if (line) return { kind, text: line };
  }
  return null;
}

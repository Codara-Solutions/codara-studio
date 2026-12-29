// Links to a tab or a tab group, which the user copies from the strip and
// agents return from their list tools: codara://tab/<workspace>/<tab> and
// codara://group/<workspace>/<group>. A tab split between several agents names
// one with its pane at the end: codara://tab/<workspace>/<tab>/<pane>.
// Clicking one in a terminal or a chat brings that tab on screen; an agent
// passes one to codara_tab to act on it, or to codara_session_inbox to talk
// to the agent there.
// The ids are the ones the layout already persists, so a link lives as long
// as its tab, across restarts too.

export const TAB_LINK_SCHEME = "codara:";

export type TabLinkKind = "tab" | "group";

export interface TabLinkRef {
  kind: TabLinkKind;
  workspaceId: string;
  id: string;
  /** The one pane meant, in a tab that holds several agents. */
  paneId?: string;
}

// Workspace, tab and group ids are made of these (ids.ts, tabGroups.ts).
const ID_PATTERN = /^[A-Za-z0-9_.:-]{1,120}$/;

// A link as it appears in running text: a terminal line, a chat answer. The
// trailing class leaves out sentence punctuation, as URL detectors do.
export const TAB_LINK_TEXT_PATTERN = /codara:\/\/(?:tab|group)\/[A-Za-z0-9_.:%-]+\/[A-Za-z0-9_.:%-]*[A-Za-z0-9_%-](?:\/[A-Za-z0-9_.:%-]*[A-Za-z0-9_%-])?/g;

export function tabLink(workspaceId: string, tabId: string, paneId?: string): string {
  return `codara://tab/${encodeURIComponent(workspaceId)}/${encodeURIComponent(tabId)}${paneId ? `/${encodeURIComponent(paneId)}` : ""}`;
}

export function groupLink(workspaceId: string, groupId: string): string {
  return `codara://group/${encodeURIComponent(workspaceId)}/${encodeURIComponent(groupId)}`;
}

export function isTabLink(value: unknown): boolean {
  return parseTabLink(value) !== null;
}

export function parseTabLink(value: unknown): TabLinkRef | null {
  if (typeof value !== "string") return null;
  const match = /^codara:\/\/(tab|group)\/([^/?#\s]+)\/([^/?#\s]+)(?:\/([^/?#\s]+))?\/?$/i.exec(value.trim());
  if (!match) return null;
  let workspaceId: string;
  let id: string;
  let paneId: string | undefined;
  try {
    workspaceId = decodeURIComponent(match[2]);
    id = decodeURIComponent(match[3]);
    paneId = match[4] && decodeURIComponent(match[4]);
  } catch {
    return null;
  }
  if (!ID_PATTERN.test(workspaceId) || !ID_PATTERN.test(id)) return null;
  const kind = match[1].toLowerCase() as TabLinkKind;
  if (paneId === undefined) return { kind, workspaceId, id };
  return kind === "tab" && ID_PATTERN.test(paneId) ? { kind, workspaceId, id, paneId } : null;
}

/**
 * The link a tool argument means: the link itself, or the one inside text the
 * agent passed on whole, such as a mention. Undefined for none or several.
 */
export function tabLinkIn(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  if (isTabLink(value)) return value.trim();
  const found = value.match(TAB_LINK_TEXT_PATTERN) ?? [];
  return found.length === 1 && isTabLink(found[0]) ? found[0] : undefined;
}

// A mention is a link with the tab's name: [@Claude Code: fix the importer](codara://tab/...).
// One form for the message an agent receives and for the text "Copy for
// another agent" puts on the clipboard, so both read back the same way.

export interface TabMention {
  name: string;
  link: string;
}

export const MENTION_NAME_MAX = 60;

const WRITTEN_PATTERN = new RegExp(String.raw`\[@([^\[\]\n]{1,120})\]\((${TAB_LINK_TEXT_PATTERN.source})\)|${TAB_LINK_TEXT_PATTERN.source}`, "g");

/** A title as a mention can hold it: one line, without what Markdown would read. */
export function mentionName(title: string): string {
  const line = title.replace(/[\u0000-\u001f\u007f[\]`*<>\\@]+/g, " ").replace(/\s+/g, " ").trim();
  return line.length > MENTION_NAME_MAX ? `${line.slice(0, MENTION_NAME_MAX - 1).trimEnd()}…` : line || "Tab";
}

export function mentionText({ name, link }: TabMention): string {
  return `[@${name}](${link})`;
}

export interface WrittenLink {
  start: number;
  end: number;
  link: string;
  /** Null for a bare link. */
  name: string | null;
}

/** Every mention and bare link in `text`, in order. */
export function writtenLinks(text: string): WrittenLink[] {
  if (!text.includes("codara://")) return [];
  return [...text.matchAll(WRITTEN_PATTERN)].flatMap(({ 0: whole, 1: name, 2: link = whole, index }) =>
    isTabLink(link) ? [{ start: index!, end: index! + whole.length, link, name: name ?? null }] : []);
}

/** Text for a title or a one-line preview, where the address says nothing. */
export function plainMentions(text: string): string {
  let out = "";
  let from = 0;
  for (const { start, end, name } of writtenLinks(text)) {
    if (name === null) continue;
    out += `${text.slice(from, start)}@${name}`;
    from = end;
  }
  return out + text.slice(from);
}

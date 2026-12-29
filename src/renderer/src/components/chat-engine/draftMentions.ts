import { mentionName, mentionText, writtenLinks, type TabMention } from "@shared/tab-links";
import type { TextEdit } from "./imageMarks";

// The composer shows an agent as "@Claude Code: fix the importer" and keeps
// its address beside the text. The message the agent gets, the clipboard and
// a sent message hold the one written form of shared/tab-links.ts.

export interface MentionRange { start: number; end: number; mention: TabMention }

/** Every "@name" in the text that stands for one of `agents`, in order. */
export function findMentions(text: string, agents: readonly TabMention[] = []): MentionRange[] {
  if (!agents.length || !text.includes("@")) return [];
  // "@Claude Code: tests" is not "@Claude Code" with a remark after it.
  const longest = [...agents].sort((a, b) => b.name.length - a.name.length);
  const found: MentionRange[] = [];
  for (let at = text.indexOf("@"); at >= 0; at = text.indexOf("@", at + 1)) {
    if (at && !/[\s([{\]"'“‘,;:/-]/.test(text[at - 1])) continue;
    const mention = longest.find(({ name }) => text.startsWith(name, at + 1) && !/^[\p{L}\p{N}_]/u.test(text.slice(at + 1 + name.length)));
    if (!mention) continue;
    found.push({ start: at, end: at + 1 + mention.name.length, mention });
    at += mention.name.length;
  }
  return found;
}

/** The mention under the caret, its end included: typing there edits a name, not a search. */
export function mentionAt(ranges: readonly MentionRange[], caret: number): MentionRange | undefined {
  return ranges.find(range => range.start < caret && caret <= range.end);
}

/** The text an agent receives: each name together with its link. */
export function expandMentions(text: string, agents: readonly TabMention[] | undefined): string {
  return replaced(text, expandEdits(text, agents));
}

export function expandEdits(text: string, agents: readonly TabMention[] | undefined): TextEdit[] {
  return findMentions(text, agents).map(({ start, end, mention }) => ({ start, end, words: mentionText(mention) }));
}

export function replaced(text: string, edits: readonly TextEdit[]): string {
  let out = "";
  let from = 0;
  for (const { start, end, words } of edits) {
    out += text.slice(from, start) + words;
    from = end;
  }
  return out + text.slice(from);
}

/** Adds an agent under a name no other agent in the draft has. */
export function addMention(agents: readonly TabMention[], mention: TabMention): { agents: TabMention[]; name: string } {
  const base = mentionName(mention.name);
  let name = base;
  for (let count = 2; agents.some(other => other.name === name && other.link !== mention.link); count++) name = `${base} ${count}`;
  const known = agents.some(other => other.name === name && other.link === mention.link);
  return { agents: known ? [...agents] : [...agents, { name, link: mention.link }], name };
}

/**
 * The other way: written mentions become names, and so does a bare link
 * `nameOf` knows. A bare one it does not know stays the link it was.
 */
export function collapseMentions(text: string, agents?: readonly TabMention[], nameOf?: (link: string) => string | null): { text: string; agents: TabMention[] } {
  const found = collapseEdits(text, agents, nameOf);
  return { text: replaced(text, found.edits), agents: found.agents };
}

export function collapseEdits(text: string, agents: readonly TabMention[] = [], nameOf?: (link: string) => string | null): { edits: TextEdit[]; agents: TabMention[] } {
  let known = [...agents];
  const edits = writtenLinks(text).flatMap(({ start, end, link, name }) => {
    const title = nameOf?.(link) ?? name;
    if (!title) return [];
    const added = addMention(known, { name: title, link });
    known = added.agents;
    return [{ start, end, words: "@" + added.name }];
  });
  return { edits, agents: known };
}

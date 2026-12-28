import {
  isTabLink, mentionName, mentionText, replaceMentions, TAB_LINK_TEXT_PATTERN, type TabMention,
} from "@shared/tab-links";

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
    if (at && !/[\s([{"'“‘,;:/-]/.test(text[at - 1])) continue;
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
  let out = "";
  let last = 0;
  for (const { start, end, mention } of findMentions(text, agents)) {
    out += text.slice(last, start) + mentionText(mention);
    last = end;
  }
  return out + text.slice(last);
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
export function collapseMentions(text: string, agents: readonly TabMention[] = [], nameOf?: (link: string) => string | null):
  { text: string; agents: TabMention[] } {
  let known = [...agents];
  const name = (mention: TabMention) => {
    const added = addMention(known, mention);
    known = added.agents;
    return "@" + added.name;
  };
  let next = replaceMentions(text, mention => name({ name: nameOf?.(mention.link) ?? mention.name, link: mention.link }));
  if (nameOf && next.includes("codara://")) {
    next = next.replace(TAB_LINK_TEXT_PATTERN, link => {
      const title = isTabLink(link) ? nameOf(link) : null;
      return title ? name({ name: title, link }) : link;
    });
  }
  return { text: next, agents: known };
}

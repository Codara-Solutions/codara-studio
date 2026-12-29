// Which agents the user pointed another agent at, by an @ mention or a pasted
// tab link in what they sent it. Agents write to their own workspace only;
// this is the user's word that one of them may write further. Fed from the
// window's own sends alone, never from what an agent types or prints.

import { parseTabLink, TAB_LINK_TEXT_PATTERN } from "@shared/tab-links";

const KEPT_LINKS = 32;
const pointed = new Map<string, string[]>();

const keyOf = (workspaceId: string, tabId: string): string => `${workspaceId}\0${tabId}`;

export function notePointedAgents(paneId: string | null | undefined, text: string): void {
  if (!paneId || !text.includes("codara://tab/")) return;
  const found = [...text.matchAll(TAB_LINK_TEXT_PATTERN)].flatMap(([link]) => {
    const ref = parseTabLink(link);
    return ref?.kind === "tab" ? [keyOf(ref.workspaceId, ref.id)] : [];
  });
  if (found.length) pointed.set(paneId, [...new Set([...found, ...(pointed.get(paneId) ?? [])])].slice(0, KEPT_LINKS));
}

export function pointedAt(paneId: string, workspaceId: string, tabId: string): boolean {
  return pointed.get(paneId)?.includes(keyOf(workspaceId, tabId)) ?? false;
}

export function forgetPointedAgents(paneId: string): void {
  pointed.delete(paneId);
}

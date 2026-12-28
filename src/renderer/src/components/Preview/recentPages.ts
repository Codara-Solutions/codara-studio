// The last pages the user looked at in a browser tab, for the empty tab's
// list. Kept on this computer only, per workspace. A logged-out tab is never
// noted, nor an address that may carry a sign-in secret.

import { useSyncExternalStore } from "react";

export interface RecentPage {
  url: string;
  title: string;
  workspaceId: string | null;
}

const KEY = "codara.browser.recentPages";
const LIMIT = 60;
const SECRET = /[?&#;](?:[\w.-]*(?:token|key|secret|password|session|signature|auth|credential)[\w.-]*|code|state|sig|otp|jwt)=/i;

const listeners = new Set<() => void>();
let pages: RecentPage[] | null = null;

function load(): RecentPage[] {
  if (pages) return pages;
  try {
    const stored: unknown = JSON.parse(window.localStorage.getItem(KEY) ?? "[]");
    pages = (Array.isArray(stored) ? stored : [])
      .filter((page): page is RecentPage => typeof page?.url === "string" && typeof page.title === "string")
      .slice(0, LIMIT);
  } catch {
    pages = [];
  }
  return pages;
}

function save(next: RecentPage[]): void {
  pages = next;
  try {
    window.localStorage.setItem(KEY, JSON.stringify(next));
  } catch {
    /* the list holds for this session only */
  }
  for (const listener of listeners) listener();
}

export function mayRemember(url: string): boolean {
  try {
    const { protocol, username, password } = new URL(url);
    return /^(https?|file):$/.test(protocol) && !username && !password && !SECRET.test(url);
  } catch {
    return false;
  }
}

export function noteRecentPage(page: RecentPage): void {
  if (!mayRemember(page.url)) return;
  const same = (other: RecentPage) => other.url === page.url && other.workspaceId === page.workspaceId;
  const known = load();
  if (known[0] && same(known[0]) && known[0].title === page.title) return;
  save([{ ...page, title: page.title.slice(0, 200) }, ...known.filter((other) => !same(other))].slice(0, LIMIT));
}

export function clearRecentPages(workspaceId: string | null): void {
  save(load().filter((page) => page.workspaceId !== workspaceId));
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useRecentPages(workspaceId: string | null, limit: number): RecentPage[] {
  return useSyncExternalStore(subscribe, load).filter((page) => page.workspaceId === workspaceId).slice(0, limit);
}

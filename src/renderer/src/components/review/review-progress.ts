import { useMemo, useSyncExternalStore } from "react";
import type { ReviewDiff, ReviewDiffFile } from "@shared/review-notes";

export type ReviewFilter = "all" | "remaining" | "changed";
export type ReviewState = "new" | "reviewed" | "changed" | "pending";

// Keep recent marks across workspaces without retaining any source or patch text.
const KEY = "codara.review.progress.v1";
const CHANGE = "spark:review-progress";
const MAX_FILES = 4000;
const MAX_SCOPES = 64;

export function reviewScope(diff: ReviewDiff | null): string | null {
  if (!diff?.root || !diff.reviewRef) return null;
  return JSON.stringify([diff.root, diff.reviewRef, diff.mode, diff.base]);
}

function snapshot(): string | null {
  try {
    return localStorage.getItem(KEY);
  } catch {
    return null;
  }
}

function subscribe(refresh: () => void): () => void {
  const storageChanged = (event: StorageEvent) => {
    if (event.key === KEY || event.key === null) refresh();
  };
  window.addEventListener("storage", storageChanged);
  window.addEventListener(CHANGE, refresh);
  return () => {
    window.removeEventListener("storage", storageChanged);
    window.removeEventListener(CHANGE, refresh);
  };
}

type Marks = Map<string, string>;

function history(raw: string | null): Map<string, Marks> {
  const scopes = new Map<string, Marks>();
  if (!raw) return scopes;
  try {
    for (const [scope, entries] of JSON.parse(raw)) {
      if (typeof scope !== "string" || !Array.isArray(entries)) continue;
      const marks = new Map<string, string>();
      for (const [path, fingerprint] of entries) {
        if (typeof path === "string" && typeof fingerprint === "string") marks.set(path, fingerprint);
      }
      scopes.set(scope, marks);
    }
  } catch {
    // Missing or malformed local data never counts as reviewed.
    scopes.clear();
  }
  return scopes;
}

export function saveReviewMark(scope: string, file: ReviewDiffFile, reviewed: boolean): boolean {
  if (!file.fingerprint) return false;
  const scopes = history(snapshot());
  const marks = scopes.get(scope) ?? new Map<string, string>();
  marks.delete(file.path);
  if (reviewed) marks.set(file.path, file.fingerprint);
  scopes.delete(scope);
  if (marks.size) scopes.set(scope, marks);

  // Most recently used scopes and paths come last.
  let remaining = MAX_FILES;
  const keep = [];
  for (const [key, files] of [...scopes].reverse()) {
    const entries = [...files].slice(-remaining);
    keep.push([key, entries]);
    remaining -= entries.length;
    if (!remaining || keep.length === MAX_SCOPES) break;
  }
  try {
    localStorage.setItem(KEY, JSON.stringify(keep.reverse()));
  } catch {
    return false;
  }
  window.dispatchEvent(new Event(CHANGE));
  return true;
}

export function reviewProgress(files: readonly ReviewDiffFile[], marks?: ReadonlyMap<string, string>) {
  const states = new Map<string, ReviewState>();
  const changed: ReviewDiffFile[] = [];
  const remaining: ReviewDiffFile[] = [];
  let pending = 0;
  for (const file of files) {
    const mark = marks?.get(file.path);
    const state = !mark ? "new" : !file.fingerprint ? "pending" : file.fingerprint === mark ? "reviewed" : "changed";
    states.set(file.path, state);
    if (state !== "reviewed") remaining.push(file);
    if (state === "changed") changed.push(file);
    if (state === "pending") pending++;
  }
  return { states, all: files, remaining, changed, reviewed: files.length - remaining.length, pending };
}

export function useReviewProgress(scope: string | null, files: readonly ReviewDiffFile[]) {
  const raw = useSyncExternalStore(subscribe, snapshot);
  const marks = useMemo(() => (scope ? history(raw).get(scope) : undefined), [scope, raw]);
  return useMemo(() => reviewProgress(files, marks), [files, marks]);
}

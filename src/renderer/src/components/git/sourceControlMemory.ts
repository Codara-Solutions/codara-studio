import type { SourceControlView } from "./SourceControlTabs";

// What Source Control keeps per repository, keyed by the folder its actions
// run in. The half-typed commit message and the chosen view outlive a restart,
// so they sit in localStorage beside the repository pick (useSourceRepo). The
// folded sections and the list's scroll only have to outlive a workspace
// switch, so they stay in memory for the window's life.

export interface SourceControlSections {
  staged: boolean;
  changes: boolean;
}

export const OPEN_SECTIONS: SourceControlSections = { staged: false, changes: false };

const VIEWS: readonly SourceControlView[] = ["tree", "pull-requests", "issues", "stashes"];
// What earlier versions stored; the other old views are the tree now.
const RENAMED: Readonly<Record<string, SourceControlView>> = { "pull-request": "pull-requests" };
const draftKey = (repo: string) => `codara.scm.draft:${repo}`;
const viewKey = (repo: string) => `codara.scm.view:${repo}`;

function read(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

// Only what differs from the default is stored, so a repository left as it
// opens leaves no entry behind.
function write(key: string, value: string | null): void {
  try {
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
  } catch {
    // Unwritable storage: the value holds until the window closes.
  }
}

export function readDraft(repo: string): string {
  return read(draftKey(repo)) ?? "";
}

export function writeDraft(repo: string, text: string): void {
  write(draftKey(repo), text === "" ? null : text);
}

export function readView(repo: string): SourceControlView {
  const stored = read(viewKey(repo)) ?? "";
  return VIEWS.find((view) => view === stored) ?? RENAMED[stored] ?? "tree";
}

export function writeView(repo: string, view: SourceControlView): void {
  write(viewKey(repo), view === "tree" ? null : view);
}

interface Kept {
  sections?: SourceControlSections;
  scrollTop?: number;
  /** The tree row left unfolded. */
  openRow?: string | null;
  changesOpen?: boolean;
}

// The repositories last shown, oldest first. A long day visits more than this
// many only rarely; the oldest one then opens as new.
const MEMORY_LIMIT = 32;
const memory = new Map<string, Kept>();

export function recallRepo(repo: string): Kept {
  return memory.get(repo) ?? {};
}

export function rememberRepo(repo: string, patch: Kept): void {
  const next = { ...memory.get(repo), ...patch };
  memory.delete(repo);
  if (memory.size >= MEMORY_LIMIT) memory.delete(memory.keys().next().value as string);
  memory.set(repo, next);
}

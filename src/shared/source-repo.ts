// Which repository Source Control shows (DESIGN.md, "Source Control",
// "Parent folders and agents elsewhere"). Main finds the repositories; this
// decides between them, so the rules are one pure function.

/** What main found for one workspace: git:sourceRepos. */
export interface SourceRepoScan {
  /** Root of the repository holding the workspace folder, null when it is in none. */
  workspaceRepo: string | null;
  /** Repository roots inside the workspace folder (a bounded scan). */
  found: string[];
  /** The repository root each pane folder sits in, null for none. */
  panes: Record<string, string | null>;
  /** The scan stopped at its cap or time limit: the list may miss some. */
  truncated?: boolean;
  /** The user's pick, when it is still a repository root (listed by the scan or not). */
  picked?: string | null;
  /** The workspace folder with links resolved, when that spelling differs. */
  workspaceReal?: string | null;
}

/**
 * `target` in the spelling of `spelled` when it sits in `real`, the same folder
 * with links resolved. A pane's folder read from the system comes resolved; a
 * workspace opened through a link must still count it as inside.
 */
export function respell(target: string, real: string | null | undefined, spelled: string): string {
  if (!real || real === spelled || !isInside(real, target)) return target;
  return spelled.replace(/[\\/]+$/, "") + target.slice(real.replace(/[\\/]+$/, "").length);
}

export interface SourceRepoFacts {
  workspaceCwd: string;
  scan: SourceRepoScan;
  /** Where each pane of this workspace works now, most recently used first. */
  panes: readonly { paneId: string; cwd: string | null }[];
  activePaneId: string | null;
  /** The repository the user picked for this workspace, null for none. */
  picked: string | null;
}

export type SourceRepoKind = "workspace" | "pane" | "found";

export interface SourceRepoChoice {
  /** The folder git runs in: the workspace folder itself, else a repository root. */
  path: string;
  kind: SourceRepoKind;
}

export interface SourceRepoView {
  /** The folder Source Control reads, null when there is nothing to show. */
  shown: string | null;
  /** True when the user's pick decided it. */
  picked: boolean;
  choices: SourceRepoChoice[];
  /** The active pane's repository when Source Control shows another one. */
  elsewhere: string | null;
  /** The scan inside the workspace folder stopped early: the choices may miss some. */
  truncated: boolean;
}

function trim(path: string): string {
  return path.length > 1 ? path.replace(/[\\/]+$/, "") : path;
}

/** True when `target` is `root` or below it, on either separator. */
export function isInside(root: string, target: string): boolean {
  const base = trim(root).replace(/\\/g, "/");
  const path = trim(target).replace(/\\/g, "/");
  return path === base || path.startsWith(base.endsWith("/") ? base : `${base}/`);
}

/**
 * Whether the header line shows. In a workspace that is a repository,
 * repositories found inside it (submodules, nested clones) do not count, so
 * one repository with its panes inside looks as before.
 */
export function repoLineVisible(view: SourceRepoView, workspaceCwd: string | null): boolean {
  const hasWorkspace = view.choices.some((choice) => choice.kind === "workspace");
  const counted = hasWorkspace ? view.choices.filter((choice) => choice.kind !== "found") : view.choices;
  if (counted.length > 1 || view.elsewhere) return true;
  return Boolean(view.shown && workspaceCwd && trim(view.shown) !== trim(workspaceCwd) && view.choices.length > 0);
}

export function chooseSourceRepo(facts: SourceRepoFacts): SourceRepoView {
  const { scan } = facts;
  const workspaceRepo = scan.workspaceRepo ? trim(scan.workspaceRepo) : null;
  const choices: SourceRepoChoice[] = [];
  const seen = new Set<string>();
  const add = (path: string, kind: SourceRepoKind, key = trim(path)) => {
    if (seen.has(key)) return;
    seen.add(key);
    choices.push({ path, kind });
  };
  // The workspace folder stands for its whole repository, even when it sits
  // below the root: git keeps running where the workspace was opened.
  if (workspaceRepo) add(facts.workspaceCwd, "workspace", workspaceRepo);
  const repoOf = (cwd: string | null) => (cwd ? (scan.panes[cwd] ?? null) : null);
  for (const pane of facts.panes) {
    const repo = repoOf(pane.cwd);
    if (repo) add(trim(repo), "pane");
  }
  for (const repo of scan.found) add(trim(repo), "found");
  // A pick nothing else lists counts only inside the workspace folder: one
  // outside it holds while a pane of this workspace is in it (listed above).
  const insideWorkspace = (repo: string) =>
    isInside(facts.workspaceCwd, repo) || Boolean(scan.workspaceReal && isInside(scan.workspaceReal, repo));
  if (scan.picked && facts.picked && trim(scan.picked) === trim(facts.picked) && insideWorkspace(scan.picked)) {
    add(trim(scan.picked), "found");
  }

  const keyOf = (path: string) => (workspaceRepo && trim(path) === trim(facts.workspaceCwd) ? workspaceRepo : trim(path));
  const active = facts.panes.find((pane) => pane.paneId === facts.activePaneId);
  const activeRepo = active ? repoOf(active.cwd) : null;
  const pick = facts.picked ? choices.find((choice) => keyOf(choice.path) === trim(facts.picked ?? "")) : undefined;
  // Followed by itself only inside the workspace folder, which the user
  // opened: a repository elsewhere (a clone in /tmp, a worktree on another
  // disk, a test fixture a command passed through) is offered, never read
  // unasked.
  const followable = (repo: string) => isInside(facts.workspaceCwd, repo);

  let shown: string | null = null;
  if (pick) shown = pick.path;
  else if (workspaceRepo) shown = facts.workspaceCwd;
  else if (activeRepo && followable(activeRepo)) shown = trim(activeRepo);
  else shown = choices.find((choice) => choice.kind === "pane" && followable(choice.path))?.path ?? null;

  const elsewhere = activeRepo && (!shown || keyOf(shown) !== trim(activeRepo)) ? trim(activeRepo) : null;
  return { shown, picked: Boolean(pick), choices, elsewhere, truncated: Boolean(scan.truncated) };
}

/** The pick to remember when the user chooses `path`: null when the rules would show it anyway. */
export function pickToRemember(facts: Omit<SourceRepoFacts, "picked">, path: string | null): string | null {
  if (path === null) return null;
  const automatic = chooseSourceRepo({ ...facts, picked: null });
  // A workspace that is a repository shows itself by default, so picking it
  // is the default. In a folder that is not one, a pick holds even when the
  // active pane chose the same: it stops following the pane.
  if (facts.scan.workspaceRepo && automatic.shown && trim(automatic.shown) === trim(path)) return null;
  return trim(path);
}

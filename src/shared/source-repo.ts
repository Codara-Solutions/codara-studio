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
}

function trim(path: string): string {
  return path.length > 1 ? path.replace(/[\\/]+$/, "") : path;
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

  const keyOf = (path: string) => (workspaceRepo && trim(path) === trim(facts.workspaceCwd) ? workspaceRepo : trim(path));
  const active = facts.panes.find((pane) => pane.paneId === facts.activePaneId);
  const activeRepo = active ? repoOf(active.cwd) : null;
  const pick = facts.picked ? choices.find((choice) => keyOf(choice.path) === trim(facts.picked ?? "")) : undefined;

  let shown: string | null = null;
  if (pick) shown = pick.path;
  else if (workspaceRepo) shown = facts.workspaceCwd;
  else if (activeRepo) shown = trim(activeRepo);
  else shown = choices.find((choice) => choice.kind === "pane")?.path ?? null;

  const elsewhere = activeRepo && (!shown || keyOf(shown) !== trim(activeRepo)) ? trim(activeRepo) : null;
  return { shown, picked: Boolean(pick), choices, elsewhere };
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

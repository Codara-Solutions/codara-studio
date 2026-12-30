// How the workspace rail names a project's worktrees (DESIGN.md, "Worktrees
// in the rail"): short branch names, a long name's cut and the merged group's
// words. Pure, so scripts/test-worktree-names.cjs loads it without the app.

// What a branch is for, or which agent made it: the same few words on every
// row. Any other prefix ("release/", a person's name) may be the point of the
// name and stays.
const DROPPED_PREFIX = /^(?:feat|feature|fix|bugfix|hotfix|chore|docs|refactor|perf|test|tests|style|build|ci|agent|claude|codex|cursor|grok)\/(?=.)/i;

/**
 * Each branch without its "feat/", "fix/" and similar prefix, in the order
 * given. Two that would read the same keep their full names.
 */
export function shortWorktreeNames(branches: readonly string[]): string[] {
  const short = branches.map((branch) => branch.replace(DROPPED_PREFIX, ""));
  const seen = new Map<string, number>();
  for (const name of short) seen.set(name, (seen.get(name) ?? 0) + 1);
  return short.map((name, index) => (seen.get(name)! > 1 ? branches[index] : name));
}

const TAIL_LENGTH = 9;

/**
 * A name in two parts for a cut in the middle: the first shrinks with an
 * ellipsis, the second always shows, so "export-calendar" and
 * "export-contacts" stay apart in a narrow rail. A short name has no tail.
 */
export function splitWorktreeName(name: string): [head: string, tail: string] {
  const letters = Array.from(name);
  if (letters.length < TAIL_LENGTH * 2) return [name, ""];
  return [letters.slice(0, -TAIL_LENGTH).join(""), letters.slice(-TAIL_LENGTH).join("")];
}

/**
 * The merged group's line: "3 already in main" when git proved every one in
 * the same base, "3 merged" when a base is unknown or they differ.
 */
export function mergedGroupLabel(count: number, targets: readonly (string | null | undefined)[]): string {
  const bases = new Set(targets.map((target) => target?.replace(/^origin\//, "") || null));
  const [base] = bases;
  return bases.size === 1 && base ? `${count} already in ${base}` : `${count} merged`;
}

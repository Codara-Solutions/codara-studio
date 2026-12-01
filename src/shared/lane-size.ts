// How much of a lane's diff is code (DESIGN.md, "Source Control", "Branch size
// split"). A file's kind comes from its path alone, so the split costs nothing
// beyond the numstat the lane already reads: no file contents, no parser, no
// model. Pure, so scripts/test-lane-size.cjs loads it without the app.

export type LaneFileKind = "code" | "tests" | "docs" | "generated";

export interface LineCount {
  additions: number;
  deletions: number;
}

/** A lane's diff by kind. The four parts always add up to the lane's total. */
export type LaneSize = Record<LaneFileKind, LineCount>;

const TEST_DIRS = new Set([
  "test",
  "tests",
  "__tests__",
  "spec",
  "specs",
  "e2e",
  "fixtures",
  "__fixtures__",
  "__mocks__",
  "__snapshots__",
  "testdata",
]);
// Not "build": a committed build/ folder is usually hand-written packaging (installer
// scripts, entitlements), and real build output is ignored, so it never reaches a diff.
const GENERATED_DIRS = new Set(["dist", "__generated__"]);
const DOC_DIRS = new Set(["docs", "doc", "documentation"]);
const LOCKFILES = new Set([
  "package-lock.json",
  "npm-shrinkwrap.json",
  "pnpm-lock.yaml",
  "go.sum",
  "packages.lock.json",
]);
const LOCK_NAME = /\.(lock|lockb)$/;
const GENERATED_NAME = /\.min\.(js|mjs|cjs|css)$|\.(js|css)\.map$|\.generated\.[a-z0-9]+$|\.pb\.go$|_pb2\.py$/;
const DOC_NAME = /\.(md|mdx|markdown|rst|adoc)$/;
const BARE_DOC_NAME = /^(readme|changelog|license|licence|notice|authors|contributing|copying)(\.txt)?$/;
// A docs folder can hold a site's own code (app/docs/page.tsx): that stays code.
const CODE_NAME = /\.(c|cc|cjs|cpp|cs|css|go|h|hpp|java|js|jsx|kt|mjs|php|py|rb|rs|sass|scss|sh|svelte|swift|ts|tsx|vue)$/;
// foo.test.ts, foo_test.go, foo-spec.js, test_foo.py, test-foo.cjs, conftest.py, x.snap
const TEST_NAME = /(^|[._-])(test|tests|spec|specs)\.[a-z0-9]+$|^tests?[_-]|^conftest\.py$|\.snap$/;
// FooTest.java, FooTests.cs, FooSpec.scala: case decides, so it reads the original name.
const CLASS_TEST_NAME = /[a-z0-9](Test|Tests|Spec)\.(java|kt|kts|cs|swift|scala|groovy|php)$/;

/**
 * First match wins: a test folder, then generated output, then markdown, then a
 * test file name, then a file in a docs folder that is not code; anything else
 * is code. A test folder wins over generated so a lockfile kept as a fixture
 * counts as a test, and markdown wins over a test name so "test-plan.md" is a
 * document.
 */
export function laneFileKind(path: string): LaneFileKind {
  const parts = path.replace(/\\/g, "/").split("/").filter(Boolean);
  const original = parts.pop() ?? "";
  const name = original.toLowerCase();
  const dirs = parts.map((part) => part.toLowerCase());
  if (dirs.some((dir) => TEST_DIRS.has(dir))) return "tests";
  if (dirs.some((dir) => GENERATED_DIRS.has(dir)) || LOCKFILES.has(name) || LOCK_NAME.test(name) || GENERATED_NAME.test(name)) {
    return "generated";
  }
  if (DOC_NAME.test(name)) return "docs";
  if (TEST_NAME.test(name) || CLASS_TEST_NAME.test(original)) return "tests";
  if (BARE_DOC_NAME.test(name) || (dirs.some((dir) => DOC_DIRS.has(dir)) && !CODE_NAME.test(name))) return "docs";
  return "code";
}

export function emptyLaneSize(): LaneSize {
  return {
    code: { additions: 0, deletions: 0 },
    tests: { additions: 0, deletions: 0 },
    docs: { additions: 0, deletions: 0 },
    generated: { additions: 0, deletions: 0 },
  };
}

/**
 * Untracked files have no numstat, so the lane reads their lines itself, and
 * only these (git-lanes.ts): reading every large file would make the panel
 * slow on a big repository.
 */
export const UNTRACKED_COUNTED = { files: 100, kilobytes: 256 } as const;

/**
 * Untracked files listed with no line count, by kind (past UNTRACKED_COUNTED),
 * so a part with any is "at least" its number.
 */
export type LaneUncounted = Partial<Record<LaneFileKind, number>>;

export function uncountedIn(uncounted: LaneUncounted | undefined, kinds: readonly LaneFileKind[]): number {
  return kinds.reduce((total, kind) => total + (uncounted?.[kind] ?? 0), 0);
}

/** What the lane's number counts, for its box and its spoken label. */
export function laneSizeNote(base: string | null, uncounted: number): string {
  const what = base
    ? `Lines changed on this branch since it left ${base}, plus uncommitted changes.`
    : "Lines in uncommitted changes.";
  if (uncounted === 0) return what;
  const files = uncounted === 1 ? "1 untracked file is" : `${uncounted.toLocaleString("en-US")} untracked files are`;
  return `${what} ${files} not counted: over ${UNTRACKED_COUNTED.kilobytes} KB or past the first ${UNTRACKED_COUNTED.files}.`;
}

/** A binary file's numstat counts are zero, so it adds nothing to any part. */
export function laneSize(files: Iterable<{ path: string; additions: number; deletions: number }>): LaneSize {
  const size = emptyLaneSize();
  for (const file of files) {
    const part = size[laneFileKind(file.path)];
    part.additions += file.additions;
    part.deletions += file.deletions;
  }
  return size;
}

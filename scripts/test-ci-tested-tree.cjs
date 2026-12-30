#!/usr/bin/env node
// ci.yml skips the macOS suites on a main commit only when its pull request
// passed "test" on the same tree, and on a pull request only when it changes
// nothing but documentation. Every doubt must run them in full.
//
//   node scripts/test-ci-tested-tree.cjs
"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const yaml = require("js-yaml");
const { testedPullRequest } = require("./ci-tested-tree.cjs");
const { isDocsOnly, changedFiles } = require("./ci-docs-only.cjs");

const SHA = "a".repeat(40);
const HEAD = "b".repeat(40);
const passed = { name: "test", status: "completed", conclusion: "success", app: { slug: "github-actions" }, html_url: "url" };

function api({ pull = {}, headTree = "tree", checks = [passed], comparison = "ahead" } = {}) {
  const merged = { number: 7, merged_at: "2026-12-27", merge_commit_sha: SHA, base: { ref: "main" }, head: { sha: HEAD }, ...pull };
  return async (route) => {
    if (route === `commits/${SHA}/pulls`) return [merged];
    if (route === `git/commits/${SHA}`) return { tree: { sha: "tree" }, parents: [{ sha: "base" }] };
    if (route === `compare/base...${HEAD}?per_page=1`) return comparison && { status: comparison };
    if (route === `git/commits/${HEAD}`) return headTree && { tree: { sha: headTree } };
    if (route.startsWith(`commits/${HEAD}/check-runs?check_name=test&`)) return { check_runs: checks };
    throw new Error(`unexpected ${route}`);
  };
}

test("the same tree that passed in its pull request is reused", async () => {
  assert.equal((await testedPullRequest(api(), SHA)).reused, true);
});

test("a pull request GitHub links late is still found", async () => {
  const client = api();
  let asked = 0;
  const late = async (route) => (route.endsWith("/pulls") && ++asked < 3 ? [] : client(route));
  assert.equal((await testedPullRequest(late, SHA, async () => {})).reused, true);
  assert.equal(asked, 3);
});

test("every doubt runs the suites", async () => {
  const cases = {
    "direct push": async () => [],
    "unknown commit": async () => null,
    "commit inside a pull request, not its merge": api({ pull: { merge_commit_sha: HEAD } }),
    "not merged": api({ pull: { merged_at: null } }),
    "merged elsewhere": api({ pull: { base: { ref: "other" } } }),
    "stale branch": api({ headTree: "older" }),
    "same files after a revert but stale branch": api({ comparison: "diverged" }),
    "missing comparison": api({ comparison: null }),
    "head gone": api({ headTree: null }),
    "never tested": api({ checks: [] }),
    "failed": api({ checks: [{ ...passed, conclusion: "failure" }] }),
    "skipped": api({ checks: [{ ...passed, conclusion: "skipped" }] }),
    "still running": api({ checks: [{ ...passed, status: "in_progress", conclusion: null }] }),
    "one of two failed": api({ checks: [passed, { ...passed, conclusion: "failure" }] }),
    "another app's check": api({ checks: [{ ...passed, app: { slug: "other" } }] }),
  };
  for (const [name, client] of Object.entries(cases)) {
    assert.equal((await testedPullRequest(client, SHA, async () => {})).reused, false, name);
  }
  await assert.rejects(testedPullRequest(api(), "main"), /full commit SHA/);
});

const { jobs } = yaml.load(fs.readFileSync(path.join(__dirname, "../.github/workflows/ci.yml"), "utf8"));

test("only a push asks, and a failed lookup runs the suites", () => {
  const { scope } = jobs;
  // Release calls this workflow from schedule or dispatch: the job runs, so
  // nothing after it is skipped, but it never answers "reused" or "docs".
  assert.equal(scope.if, "${{ !github.event.pull_request.draft }}");
  const step = (id) => scope.steps.find((s) => s.id === id);
  assert.equal(step("lookup").if, "github.event_name == 'push'");
  assert.equal(step("docs").if, "github.event_name == 'pull_request'");
  assert.equal(scope.outputs.reused, "${{ steps.lookup.outputs.reused }}");
  assert.equal(scope.outputs.docs, "${{ steps.docs.outputs.docs }}");
  assert.equal(scope.permissions, undefined);
  const guard = "!cancelled() && !github.event.pull_request.draft && needs.scope.outputs.reused != 'true'";
  assert.equal(jobs["test-any"].if, `\${{ ${guard} }}`);
  assert.equal(jobs["test-mac"].if, `\${{ ${guard} && needs.scope.outputs.docs != 'true' }}`);
  for (const id of ["test-any", "test-mac"]) assert.equal(jobs[id].needs, "scope");
});

const passes = (step, env) => spawnSync("bash", ["-e", "-c", step.run], { env: { PATH: process.env.PATH, ...env } }).status === 0;

test("the gate passes on success, on a reuse with nothing run, or on documentation with its checks", { skip: process.platform === "win32" }, () => {
  const step = jobs.test.steps[0];
  assert.equal(step.env.REUSED, "${{ needs.scope.outputs.reused }}");
  assert.equal(step.env.DOCS, "${{ needs.scope.outputs.docs }}");
  for (const [REUSED, DOCS, ANY, MAC, expected] of [
    ["", "", "success", "success", true],
    ["true", "", "skipped", "skipped", true],
    ["", "true", "success", "skipped", true],
    ["", "", "skipped", "skipped", false],
    ["", "", "success", "skipped", false],
    ["", "", "failure", "success", false],
    ["", "", "success", "cancelled", false],
    ["true", "", "failure", "skipped", false],
    ["true", "", "skipped", "cancelled", false],
    ["", "true", "failure", "skipped", false],
    ["", "true", "skipped", "skipped", false],
    ["", "true", "success", "failure", false],
  ]) {
    assert.equal(passes(step, { REUSED, DOCS, ANY, MAC }), expected, JSON.stringify({ REUSED, DOCS, ANY, MAC }));
  }
  const linux = yaml.load(fs.readFileSync(path.join(__dirname, "../.github/workflows/ci-linux.yml"), "utf8")).jobs;
  assert.equal(linux.linux.if, "${{ !cancelled() && !github.event.pull_request.draft && needs.scope.outputs.docs != 'true' }}");
  for (const [DOCS, RESULT, expected] of [["", "success", true], ["", "skipped", false], ["", "failure", false], ["true", "skipped", true], ["true", "cancelled", false]]) {
    assert.equal(passes(linux["test-linux"].steps[0], { DOCS, RESULT }), expected, `${DOCS} ${RESULT}`);
  }
});

test("only documentation outside the app skips its suites", (t) => {
  for (const files of [["README.md"], ["docs/a.md", "docs/img/b.webp", ".github/pull_request_template.md"]]) assert.equal(isDocsOnly(files), true, files.join());
  for (const files of [[], ["docs/a.md", "src/main/ipc.ts"], ["resources/skills/x/SKILL.md"], ["src/renderer/a.md"], ["docs/tool.cjs"], ["docs/data.json"], ["package.json"], [".github/workflows/ci.yml"]]) {
    assert.equal(isDocsOnly(files), false, files.join());
  }
  // A real merge: a source file moved into docs/ still counts as a source change.
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "ci-docs-"));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  const git = (...args) => spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd: repo });
  git("init", "-q", "-b", "main");
  fs.mkdirSync(path.join(repo, "docs"));
  fs.writeFileSync(path.join(repo, "code.ts"), "one\ntwo\nthree\n");
  git("add", ".");
  git("commit", "-qm", "base");
  assert.deepEqual(changedFiles(repo), [], "not a merge commit");
  git("checkout", "-qb", "topic");
  git("mv", "code.ts", "docs/code.md");
  git("commit", "-qm", "move");
  git("checkout", "-q", "main");
  git("merge", "-q", "--no-ff", "-m", "merge", "topic");
  assert.deepEqual(changedFiles(repo).sort(), ["code.ts", "docs/code.md"]);
});

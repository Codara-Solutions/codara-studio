#!/usr/bin/env node
// ci.yml skips the macOS suites on a main commit only when its pull request
// passed "test" on the same tree. Every doubt must run them in full.
//
//   node scripts/test-ci-tested-tree.cjs
"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const yaml = require("js-yaml");
const { testedPullRequest } = require("./ci-tested-tree.cjs");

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

test("only a push asks, and a failed or skipped lookup runs the suites", () => {
  const lookup = jobs["tested-tree"];
  // Release calls this workflow from schedule or dispatch: the job runs, so
  // nothing after it is skipped, but it never answers "reused".
  assert.equal(lookup.if, "${{ github.event_name != 'pull_request' && !github.event.pull_request.draft }}");
  const step = lookup.steps.find((s) => s.id === "lookup");
  assert.equal(step.if, "github.event_name == 'push'");
  assert.equal(lookup.outputs.reused, "${{ steps.lookup.outputs.reused }}");
  assert.equal(lookup.permissions, undefined);
  for (const id of ["test-pool", "test-serial"]) {
    assert.equal(jobs[id].needs, "tested-tree");
    assert.equal(jobs[id].if, "${{ !cancelled() && !github.event.pull_request.draft && needs.tested-tree.outputs.reused != 'true' }}");
  }
});

test("the gate passes on success, or on a reuse with nothing run", { skip: process.platform === "win32" }, () => {
  const step = jobs.test.steps[0];
  assert.equal(step.env.REUSED, "${{ needs.tested-tree.outputs.reused }}");
  const gate = (REUSED, POOL, SERIAL) =>
    spawnSync("bash", ["-e", "-c", step.run], { env: { PATH: process.env.PATH, REUSED, POOL, SERIAL } }).status === 0;
  assert.equal(gate("", "success", "success"), true);
  assert.equal(gate("true", "skipped", "skipped"), true);
  for (const [reused, pool, serial] of [
    ["", "skipped", "skipped"],
    ["", "failure", "success"],
    ["", "success", "cancelled"],
    ["true", "failure", "skipped"],
    ["true", "skipped", "cancelled"],
  ]) {
    assert.equal(gate(reused, pool, serial), false, `${reused || "no reuse"} ${pool} ${serial}`);
  }
});

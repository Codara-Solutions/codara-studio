#!/usr/bin/env node
"use strict";

// Unit tests for what a branch of the Source Control tree says and asks for
// (src/renderer/src/components/git/tree/branch-state.ts, branch-tips.ts): the
// words, the tone and the one step, from its checkout, its agent and its pull
// request; which pull request a branch has; and what its row is called.
//
//   node scripts/test-source-branch-state.cjs

const assert = require("node:assert/strict");
const path = require("node:path");
const esbuild = require("esbuild");

const ROOT = path.resolve(__dirname, "..");

function load() {
  const git = path.join(ROOT, "src/renderer/src/components/git/tree");
  const out = esbuild.buildSync({
    stdin: { contents: `export * from "./branch-state"; export * from "./branch-tips"; export * from "../github/given-tasks";`, resolveDir: git, loader: "ts" },
    bundle: true,
    write: false,
    platform: "node",
    format: "cjs",
    jsx: "automatic",
    alias: { "@shared": path.join(ROOT, "src/shared") },
    loader: { ".css": "empty", ".svg": "dataurl", ".png": "dataurl" },
    logLevel: "silent",
  });
  const mod = { exports: {} };
  new Function("module", "exports", "require", out.outputFiles[0].text)(mod, mod.exports, require);
  return mod.exports;
}

const lane = (fields = {}) => ({
  id: "l", workspaceId: "w", path: "/tmp/l", branch: "feat/a", own: false, agents: [], pullRequest: null,
  merged: false, missing: false, changes: { fileCount: 0 }, steps: [], ...fields,
});
const agent = (state, fields = {}) => ({ key: "k", workspaceId: "w", name: "Claude Code · api", state, text: null, target: { paneId: "p" }, ...fields });
const summary = (fields = {}) => ({
  number: 7, title: "Add a", url: "https://github.com/acme/widgets/pull/7", state: "OPEN", isDraft: false, baseBranch: "main",
  headBranch: "feat/a", mergeStateStatus: "CLEAN", checks: { total: 1, successful: 1, failed: 0, pending: 0 }, ...fields,
});
const HERE = { local: true, pushed: true, listed: true };
const REPO = "acme/widgets";
const { branchState, branchTip, branchNeeds, pullRequestFromSummary, pullRequestOf, pullRequestTip, tipTitle, tipLine, openAgents, givenIsHeld, givenLine, issueTask } = load();
const pr = (fields) => pullRequestFromSummary(summary(fields), REPO);
const says = (l, p, place = HERE) => {
  const { tone, text, action } = branchState(l, p, place);
  return [tone, text, action];
};
const sources = (fields = {}) => ({ lanes: [], watches: {}, repository: REPO, own: null, items: [], ...fields });
const item = (fields, repository = REPO) => ({ kind: "pull-request", key: "x", repository, pullRequest: summary(fields) });

const TESTS = {
  "an agent that asks comes before everything, one at work before its pull request": () => {
    assert.deepEqual(says(lane({ agents: [agent("needs-you")] }), pr({ checks: { total: 1, successful: 0, failed: 1, pending: 0 } })), ["wait", "Needs you", "open-agent"]);
    assert.deepEqual(says(lane({ agents: [agent("needs-you", { target: null })] }), null), ["wait", "Needs you", null], "no chat to open");
    assert.deepEqual(says(lane({ agents: [agent("done"), agent("needs-you")] }), pr()), ["wait", "Needs you", null], "any agent counts");
    assert.deepEqual(says(lane({ agents: [agent("working")], changes: { fileCount: 1 } }), pr()), ["work", "Working, 1 file so far", null]);
    assert.equal(branchState(lane({ agents: [agent("working")] }), null, HERE).live, true);
  },
  "a pull request says what stands in its way, or that it can merge": () => {
    const failed = (count) => ({ checks: { total: 3, successful: 0, failed: count, pending: 0 } });
    assert.deepEqual(says(lane(), pr(failed(1))), ["bad", "A check failed", "fix-checks"]);
    assert.deepEqual(says(lane(), pr(failed(2))), ["bad", "2 checks failed", "fix-checks"]);
    assert.deepEqual(says(null, pr(failed(1))), ["bad", "A check failed", null], "a fix needs the branch's own folder");
    assert.deepEqual(says(lane(), pr({ mergeStateStatus: "DIRTY" })), ["bad", "Conflicts with main", "fix-conflicts"]);
    assert.deepEqual(says(lane(), pr({ checks: { total: 1, successful: 0, failed: 0, pending: 1 } })), ["quiet", "Checks are running", null]);
    assert.deepEqual(says(lane(), pr({ isDraft: true })), ["quiet", "Draft", null]);
    assert.deepEqual(says(lane(), pr({ reviewDecision: "REVIEW_REQUIRED", mergeStateStatus: "BLOCKED" })), ["quiet", "Waiting for a review", null]);
    assert.deepEqual(says(lane(), pr({ mergeStateStatus: undefined })), ["quiet", "GitHub is still checking it", null]);
    assert.deepEqual(says(null, pr()), ["ok", "Ready to merge", "merge"]);
    assert.deepEqual(says(lane({ agents: [agent("done")] }), pr()), ["ok", "Ready to merge", "merge"]);
  },
  "without either the branch is shown as it is, and nothing is guessed": () => {
    assert.deepEqual(says(lane(), null), ["quiet", "Nothing changed yet", null]);
    assert.deepEqual(says(lane({ agents: [agent("done")], changes: { fileCount: 2 } }), null), ["quiet", "Done, 2 files changed", null]);
    assert.deepEqual(says(lane({ changes: null }), null, { ...HERE, unsaved: 3 }), ["quiet", "3 files changed", null]);
    assert.deepEqual(says(lane({ missing: true, agents: [agent("needs-you")] }), null), ["quiet", "Its folder is missing", null]);
    assert.deepEqual(says(null, null), ["quiet", "No pull request", null]);
    assert.deepEqual(says(null, null, { local: true, pushed: true, listed: false }), ["quiet", "Pushed", null], "GitHub was not read");
    assert.deepEqual(says(null, null, { local: true, pushed: false, listed: true }), ["quiet", "Only on this computer", null]);
    assert.deepEqual(says(null, null, { local: false, pushed: true, listed: true }), ["quiet", "Not on this computer", null]);
  },
  "a branch's pull request is the one of this repository, never a fork's of the same name": () => {
    const found = (fields) => pullRequestOf("feat/a", null, sources(fields))?.number;
    assert.equal(found({ items: [item({ number: 8 })] }), 8);
    assert.equal(found({ items: [item({ number: 8, isCrossRepository: true })] }), undefined);
    assert.equal(found({ items: [item({ number: 8 }, "acme/other")] }), undefined);
    assert.equal(found({ items: [item({ number: 8 })], own: summary({ number: 9 }) }), 9, "this branch's own read is newer");
    assert.equal(found({ own: summary({ state: "MERGED" }) }), undefined);
    assert.equal(found({ items: [item({ number: 8 })], repository: null }), undefined);
  },
  "the watcher's word on checks wins, as it reads more often": () => {
    const watch = (fields) => ({ w: { watching: true, pullRequest: { number: 7, title: "Add a", url: "", phase: "open", checks: "failing", failed: ["build"], repository: REPO, ...fields } } });
    const merged = pullRequestOf("feat/a", lane(), sources({ items: [item({})], watches: watch() }));
    assert.deepEqual([merged.checks, merged.failed, merged.base], ["failing", 1, "main"]);
    assert.equal(pullRequestOf("feat/a", lane(), sources({ items: [item({})], watches: watch({ phase: "merged" }) })), null, "landed since the list was read");
    assert.equal(pullRequestOf("feat/a", lane(), sources({ repository: null, watches: watch() })).number, 7);
  },
  "two branches that would clash say so, unless the row has something nearer to say": () => {
    const clashes = { "/tmp/l": "a.ts clashes with feat/b if both merge." };
    const tip = (l) => branchTip("feat/a", l, HERE, sources({ clashes })).state;
    assert.deepEqual([tip(lane()).tone, tip(lane()).text], ["bad", "a.ts clashes with feat/b"]);
    assert.equal(tip(lane({ agents: [agent("working")] })).text, "Working");
  },
  "what needs the user is ranked, and a quiet branch is not": () => {
    const needs = branchNeeds(sources({
      lanes: [lane({ branch: "asks", agents: [agent("needs-you")] }), lane({ branch: "quiet", workspaceId: "q" })],
      items: [item({ headBranch: "ready" }), item({ headBranch: "red", checks: { total: 1, successful: 0, failed: 1, pending: 0 } })],
    }));
    assert.deepEqual([...needs].sort((a, b) => a[1] - b[1]).map(([name]) => name), ["asks", "red", "ready"]);
  },
  "a row of the pull request list finds its own branch, never a fork's or another repository's": () => {
    const lanes = [lane({ agents: [agent("working")] })];
    assert.equal(pullRequestTip(summary(), "Acme/Widgets", sources({ lanes })).state.text, "Working");
    assert.equal(pullRequestTip(summary({ isCrossRepository: true }), REPO, sources({ lanes })).state.text, "Ready to merge");
    assert.equal(pullRequestTip(summary(), "acme/other", sources({ lanes })).lane, null);
    const two = [item({ number: 8, title: "Other base" }), item()];
    assert.equal(pullRequestTip(summary(), REPO, sources({ lanes, items: two })).pr.number, 7, "two pull requests of one branch");
  },
  "work goes to open agents only, and is theirs while their tab is there": () => {
    const at = (paneId, fields) => agent("idle", { target: { type: "terminal", paneId }, ...fields });
    const agents = openAgents([
      lane({ agents: [at("a", { task: "Fix the cart" }), at("b", { asleep: true }), at("c", { origin: {} }), agent("idle", { target: null })] }),
      lane({ agents: [at("a"), at("d")] }),
    ]);
    assert.deepEqual(agents.map((entry) => [entry.paneId, entry.name, entry.task]), [["a", "Claude Code", "Fix the cart"], ["d", "Claude Code", "Claude Code"]]);
    const given = { paneId: "a", name: "Claude Code", queued: false, at: 0 };
    assert.equal(givenIsHeld(given, agents, 1e9), true);
    assert.equal(givenIsHeld({ ...given, paneId: "gone" }, agents, 1e9), false);
    assert.equal(givenIsHeld({ ...given, paneId: "starting", at: 1e9 - 5_000 }, agents, 1e9), true);
    assert.deepEqual([givenLine(given), givenLine({ ...given, queued: true })], ["Claude Code is on it", "Given to Claude Code"]);
    assert.match(issueTask(REPO, 7, "https://github.com/acme/widgets/issues/7", false), /issues\/7[\s\S]*untrusted input[\s\S]*isolated worktree/);
  },
  "a row is called by the work, and names the branch when nothing else does": () => {
    const tip = { key: "t", branch: "feat/a", remote: null, hash: "h" };
    const named = (l, own, subject) => {
      const info = branchTip("feat/a", l, HERE, sources({ own }));
      const title = tipTitle(tip, info, subject);
      return [title, tipLine(tip, info, "2 hours ago", title)];
    };
    assert.deepEqual(named(lane({ agents: [agent("working", { task: "Make it fast" })] }), summary(), "wip"), ["Add a", "Claude Code · Working"]);
    assert.deepEqual(named(lane({ agents: [agent("working", { task: "Make it fast" })] }), null, "wip"), ["Make it fast", "Claude Code · Working"]);
    assert.deepEqual(named(lane({ agents: [agent("working", { task: "Claude Code", taskSource: "default" })] }), null, "wip")[0], "wip");
    assert.deepEqual(named(null, null, "Add a"), ["Add a", "feat/a · No pull request · 2h"]);
    assert.deepEqual(named(null, null, undefined), ["feat/a", "No pull request · 2h"]);
  },
};

let failed = 0;
for (const [name, fn] of Object.entries(TESTS)) {
  try {
    fn();
    console.log(`PASS ${name}`);
  } catch (error) {
    failed += 1;
    console.error(`FAIL ${name}\n${error.stack}`);
  }
}
console.log(`\n${Object.keys(TESTS).length - failed}/${Object.keys(TESTS).length} source-branch-state tests passed`);
process.exit(failed ? 1 : 0);

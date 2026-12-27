#!/usr/bin/env node
"use strict";

// Has the macOS CI already passed on exactly the files of this main commit?
//
//   GH_TOKEN=... GITHUB_REPOSITORY=owner/repo node scripts/ci-tested-tree.cjs <sha>
//
// Branch protection makes a pull request pass "test" on an up-to-date branch,
// so a squash merge normally has the same git tree as the head that passed.
// Running the suites on it again held four of the organisation's five macOS
// runners while the next pull request waited. ci.yml skips them when this
// writes reused=true to GITHUB_OUTPUT.
//
// Anything else (a direct push, a bypassed check, a stale branch, an API
// error) leaves the output unset, and ci.yml then runs everything.

const fs = require("node:fs");
const { githubClient } = require("./release-github.cjs");

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function testedPullRequest(api, sha, wait = sleep) {
  if (!/^[0-9a-f]{40}$/.test(sha ?? "")) throw new Error("A full commit SHA is required");
  let pull;
  // The push event can arrive before GitHub links the commit to its pull request.
  for (let attempt = 0; attempt < 3 && !pull; attempt++) {
    if (attempt > 0) await wait(10_000);
    const pulls = (await api(`commits/${sha}/pulls`)) ?? [];
    pull = pulls.find((p) => p.merged_at && p.merge_commit_sha === sha && p.base.ref === "main");
  }
  if (!pull) return { reused: false, reason: "no pull request merged as this commit" };
  const name = `#${pull.number}`;
  const [merged, head] = await Promise.all([api(`git/commits/${sha}`), api(`git/commits/${pull.head.sha}`)]);
  if (!merged?.tree?.sha || merged.tree.sha !== head?.tree?.sha) {
    return { reused: false, reason: `${name} was merged with other files than its head has` };
  }
  // PR jobs run on GitHub's merge with main. The tree alone cannot prove
  // the tested branch included the previous main, for example after a revert.
  const base = merged.parents?.[0]?.sha;
  if (!base || (await api(`compare/${base}...${pull.head.sha}?per_page=1`))?.status !== "ahead") {
    return { reused: false, reason: `${name} was not proven current with main` };
  }
  const result = await api(`commits/${pull.head.sha}/check-runs?check_name=test&filter=latest&per_page=100`);
  const checks = (result?.check_runs ?? []).filter((c) => c.name === "test" && c.app?.slug === "github-actions");
  if (checks.length === 0 || !checks.every((c) => c.status === "completed" && c.conclusion === "success")) {
    return { reused: false, reason: `"test" did not pass on the head of ${name}` };
  }
  return { reused: true, reason: `"test" passed on the same tree in ${name}: ${checks[0].html_url}` };
}

module.exports = { testedPullRequest };

if (require.main === module) {
  (async () => {
    const api = githubClient(process.env.GH_TOKEN, process.env.GITHUB_REPOSITORY ?? "");
    const { reused, reason } = await testedPullRequest(api, process.argv[2]);
    const line = reused ? `macOS suites not repeated: ${reason}` : `macOS suites run in full: ${reason}`;
    console.log(line);
    if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${line}\n`);
    if (reused && process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, "reused=true\n");
  })().catch((error) => {
    // Not a failure of the commit: without the output the suites run.
    console.log(`::warning::macOS suites run in full: ${error.message}`);
  });
}

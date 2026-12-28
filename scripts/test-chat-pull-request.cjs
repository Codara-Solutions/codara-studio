// A recorded reply can outlive a checkout. Only a matching pull request
// can offer review actions, and a shared path says nothing about the edits.
const assert = require("node:assert/strict");
const path = require("node:path");
const esbuild = require("esbuild");
const { createElement } = require("react");
const { renderToStaticMarkup } = require("react-dom/server");

const { outputFiles } = esbuild.buildSync({
  entryPoints: [path.join(__dirname, "../src/renderer/src/components/Terminal/ChatPullRequest.tsx")],
  tsconfig: path.join(__dirname, "../tsconfig.web.json"),
  write: false, platform: "node", format: "cjs", bundle: true, jsx: "automatic",
  external: ["react"], loader: { ".css": "empty" },
});
const compiled = { exports: {} };
new Function("module", "require", outputFiles[0].text)(compiled, require);
const { readChatPullRequest, PullRequestOverview } = compiled.exports;

const cwd = "/tmp/fake-home/demo";
const repository = { url: "https://github.com/Test/demo", nameWithOwner: "test/demo" };
const pr = {
  number: 12, title: "Handle <tags>", url: repository.url + "/pull/12", state: "OPEN",
  headBranch: "topic", baseBranch: "main", headCommitOid: "c".repeat(40), isCrossRepository: false,
  reviewDecision: "CHANGES_REQUESTED", checks: { total: 6, successful: 3, failed: 1, pending: 2 },
};
const files = [
  { path: "renamed.ts", previousPath: "src/old.ts" }, { path: cwd + "/src/here.ts" },
  { path: cwd + "-other/src/other.ts" }, { path: "Here.ts" },
];

function read({ current = pr, next = {}, branch = "topic", end = branch, unavailable } = {}) {
  const branches = [branch, end];
  return readChatPullRequest(cwd, {
    git: { currentBranch: () => branches.shift() },
    github: {
      status: (dir, { refresh }) => {
        assert.equal(dir, cwd);
        assert.equal(refresh, true);
        return unavailable ?? { kind: "ready", repository, pullRequest: current };
      },
      pullRequestDetails: (dir, number) => {
        assert.equal(dir, cwd);
        assert.equal(number, 12);
        return {
          pullRequest: { ...pr, ...next }, additions: 90, deletions: 7, changedFiles: 120, filesTruncated: true,
          files: ["src/old.ts", "src/here.ts", "src/other.ts", "here.ts"].map(path => ({ path, additions: 4, deletions: 1 })),
        };
      },
    },
  });
}

function render(snapshot, onDraft) {
  return renderToStaticMarkup(createElement(PullRequestOverview, { cwd, snapshot, files, onDraft, refresh() {} }));
}

async function main() {
  const loaded = await read();
  const html = render(loaded, () => {});
  for (const text of ["Handle &lt;tags&gt;", "Changes requested", "1 failed", "2 pending", "3 passed",
    "+90", "−7", "Showing 4 of 120", "Open on GitHub", "View checks", "Copy link", "Draft review request"]) {
    assert.ok(html.includes(text), text);
  }
  assert.equal(html.match(/>In this reply</g).length, 2);
  assert.doesNotMatch(render(loaded), /Draft review request/);
  assert.match(render(await read({ current: null })), /No pull request found for topic/);
  assert.match(render(await read({ unavailable: { kind: "not-authenticated", message: "gh auth login" } })), /gh auth login/);
  console.log("PASS branch details, mixed checks, exact path matches, truncated files, draft and unavailable states");

  for (const mismatch of [{ branch: "other" }, { end: "other" }, { current: { ...pr, isCrossRepository: true } },
    { current: { ...pr, url: "https://github.com/other/demo/pull/12" } }, { next: { number: 13 } },
    { next: { url: "https://other.invalid/Test/demo/pull/12" } }, { next: { baseBranch: "release" } },
    { next: { headBranch: "other" } }, { next: { headCommitOid: "d".repeat(40) } }, { next: { isCrossRepository: true } }]) {
    const stale = render(await read(mismatch), () => {});
    assert.doesNotMatch(stale, /Open on GitHub|Copy link|Draft review request|In this reply/);
    assert.match(stale, /Refresh/);
  }
  console.log("PASS rejects mismatched repository, branch, revision, fork, PR and mid-load checkout");
}

main().catch(error => { console.error(error); process.exitCode = 1; });

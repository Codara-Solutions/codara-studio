#!/usr/bin/env node
// test-runner: heavy (launches Chromium through Playwright)
"use strict";

// Source Control (GitPanel.tsx) when the panel moves to another repository
// while a git call is still running, in a browser with the real component:
//   - a commit that fails after the move shows nothing in the new repository;
//     back in the first one, its error and its message are there again;
//   - a commit that succeeds after the move does not clear the message typed
//     in the new repository;
//   - a generated commit message lands only in the repository it was asked for;
//   - drafts stay with the selected workspace and queue revision when Source
//     Control shows a different repository, and cancellation keeps the review;
//   - Amend on a clean tree enables the commit button (a reword), and the Amend
//     tick clears when HEAD moves, so a commit an agent just made is not
//     reworded by mistake;
//   - what the panel says and offers is true: conflicts block a commit, a git
//     error is not "Not a Git repository", counts, ages and stashes follow
//     changes made outside Studio, and the commit menu offers what git can do.
//
//   node scripts/test-git-panel-repo-switch.cjs

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const esbuild = require("esbuild");
const { chromium } = require("@playwright/test");

const ROOT = path.resolve(__dirname, "..");

async function launchBrowser() {
  try {
    return await chromium.launch();
  } catch (error) {
    const cache = path.join(os.homedir(), process.platform === "darwin" ? "Library/Caches/ms-playwright" : ".cache/ms-playwright");
    const candidates = [];
    for (const directory of fs.existsSync(cache) ? fs.readdirSync(cache) : []) {
      for (const binary of ["chrome-headless-shell-mac-arm64/chrome-headless-shell", "chrome-headless-shell-mac-x64/chrome-headless-shell", "chrome-headless-shell-linux64/chrome-headless-shell", "chrome-linux/headless_shell"]) {
        const candidate = path.join(cache, directory, binary);
        if (fs.existsSync(candidate)) candidates.push(candidate);
      }
    }
    if (!candidates.length) throw error;
    return chromium.launch({ executablePath: candidates.sort().pop() });
  }
}

// The panel reads its status and log from props. The harness owns them per
// repository and lets the test switch repository, move HEAD and type.
const HARNESS = `
import React from "react";
import { createRoot } from "react-dom/client";
import GitPanel from "./src/renderer/src/components/git/GitPanel";
import { useSharedGitStatus } from "./src/renderer/src/git/useSharedGitStatus";
import { useAgentDraft } from "./src/renderer/src/routing/useAgentDraft";

const change = { path: "a.txt", status: "modified", staged: false, untracked: false };
function statusFor(clean) {
  return { isRepo: true, branch: "main", detached: false, ahead: 0, behind: 0, staged: [], unstaged: clean ? [] : [change], hasConflicts: false };
}
function logFor(head) {
  return { isRepo: true, rows: [{ graph: "", hash: head, shortHash: head.slice(0, 7), subject: "s", isHead: true, refs: ["main"], parentHashes: [] }] };
}

function Ages() {
  const shared = useSharedGitStatus("/ages");
  window.__refreshAges = shared.refresh;
  return <div data-testid="ages">{shared.log?.rows[0]?.relativeDate}</div>;
}

function Harness() {
  const [row, setRow] = React.useState({});
  const [noStatus, setNoStatus] = React.useState(false);
  const [readError, setReadError] = React.useState(null);
  const [ages, setAges] = React.useState(false);
  Object.assign(window, { __setRow: setRow, __setNoStatus: setNoStatus, __setReadError: setReadError, __setAges: setAges });
  const [cwd, setCwd] = React.useState("/repo-a");
  const [clean, setClean] = React.useState(false);
  const [head, setHead] = React.useState("aaaaaaaaaa");
  const [updates, setUpdates] = React.useState({});
  window.__setUpdates = setUpdates;
  window.__setCwd = setCwd;
  window.__setClean = setClean;
  window.__setHead = setHead;
  const [workspace, setWorkspace] = React.useState({ id: "w", name: "w", cwd: "/repo-a", color: "#000", workers: [] });
  window.__setWorkspace = setWorkspace;
  const { choice, openDraft } = useAgentDraft(workspace, workspace.id, (_, draft) => { window.__draft = draft; });
  window.__choose = choice?.finish;
  const git = React.useMemo(() => ({
    status: noStatus ? null : { ...statusFor(clean), ...updates },
    log: { isRepo: true, rows: [{ ...logFor(head).rows[0], ...row }] },
    loading: false,
    readError,
    gitVersion: 0,
    refresh: async () => {},
    bumpVersion: () => {},
    notifyChanged: () => {},
  }), [clean, head, updates, row, noStatus, readError]);
  if (ages) return <Ages />;
  return (
    <GitPanel
      cwd={cwd}
      workspace={workspace}
      collapsed={false}
      onToggleCollapse={() => {}}
      onOpenGitHubQueueItem={(item) => openDraft(workspace, item.pullRequest.url + " " + item.pullRequest.headCommitOid)}
      git={git}
      onOpenDiffTab={(file) => { window.__diff = file; }}
      onOpenCommitDiffTab={() => {}}
      activeDiffTarget={null}
      workspaces={[workspace]}
      branchByWorkspaceId={{}}
      worktreeByWorkspaceId={{}}
      worktreeStatesLoaded={true}
      externalWorktrees={[{ projectId: "w", path: "/other", branch: "fix/shared" }]}
      onActivateWorkspace={() => {}}
    />
  );
}
createRoot(document.getElementById("root")).render(<Harness />);
`;

// window.spark: every call is recorded; the ones a test drives are held until
// the test settles them, everything else never answers (the panel only
// decorates with it).
function sparkStub() {
  window.__calls = [];
  window.__pending = [];
  window.__answers = {};
  window.__listeners = {};
  const held = new Set(["git.commit", "git.stageAll", "git.generateCommitMessage", "git.laneChanges", "github.status", "github.workQueue", "github.pullRequestDetails"]);
  const make = (name) =>
    new Proxy(function () {}, {
      get(_target, prop) {
        if (prop === "then" || typeof prop === "symbol") return undefined;
        return make(name ? `${name}.${prop}` : prop);
      },
      apply(_target, _this, args) {
        window.__calls.push([name, ...args]);
        const last = name.split(".").pop();
        if (name === "fs.onChanged") {
          const listeners = (window.__listeners[name] ??= new Set());
          listeners.add(args[0]);
          return () => listeners.delete(args[0]);
        }
        if (name in window.__answers) return Promise.resolve(window.__answers[name]);
        if (/^on[A-Z]/.test(last) || /^subscribe/.test(last)) return () => {};
        if (held.has(name)) return new Promise((resolve) => window.__pending.push({ name, args, resolve }));
        return new Promise(() => {});
      },
    });
  window.spark = make("");
}

async function main() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "codara-git-panel-switch-"));
  let browser;
  try {
    await esbuild.build({
      stdin: { contents: HARNESS, resolveDir: ROOT, sourcefile: "harness.tsx", loader: "tsx" },
      bundle: true,
      platform: "browser",
      format: "iife",
      outfile: path.join(directory, "harness.js"),
      jsx: "automatic",
      alias: { "@shared": path.join(ROOT, "src", "shared") },
      loader: { ".svg": "dataurl", ".png": "dataurl" },
      logLevel: "silent",
      define: { "process.env.NODE_ENV": '"production"' },
    });
    fs.writeFileSync(
      path.join(directory, "harness.html"),
      `<!doctype html><html><head><link rel="stylesheet" href="harness.css"></head><body><div id="root"></div><script src="harness.js"></script></body></html>`,
    );
    browser = await launchBrowser();

    const open = async () => {
      const page = await browser.newPage();
      const errors = [];
      page.on("pageerror", (err) => errors.push(err.message));
      await page.addInitScript(sparkStub);
      await page.goto("file://" + path.join(directory, "harness.html"));
      await openBox(page);
      return { page, errors };
    };
    // Unfolds the files not saved yet and the commit box under them.
    const openBox = async (page) => {
      const row = page.getByTestId("source-changes").getByRole("button");
      await row.waitFor({ timeout: 10_000 });
      if ((await row.getAttribute("aria-expanded")) !== "true") await row.click();
      const byHand = page.getByTestId("commit-by-hand");
      if (await byHand.count()) await byHand.click();
      await page.getByLabel("Commit message").waitFor({ timeout: 5_000 });
    };
    const message = (page) => page.getByLabel("Commit message");
    const commitButton = (page) => page.locator("button.scm-split-part").first();
    const settle = (page, name, value) =>
      page.evaluate(
        ({ name, value }) => {
          const index = window.__pending.findIndex((entry) => entry.name === name);
          if (index < 0) throw new Error(`no pending ${name}`);
          const [entry] = window.__pending.splice(index, 1);
          entry.resolve(value);
        },
        { name, value },
      );
    const waitPending = (page, name) =>
      page.waitForFunction((name) => window.__pending.some((entry) => entry.name === name), name);
    let failed = 0;
    const scenario = async (name, fn) => {
      const { page, errors } = await open();
      try {
        await fn(page);
        assert.deepEqual(errors, [], "no page errors");
        console.log(`PASS ${name}`);
      } catch (err) {
        failed += 1;
        console.error(`FAIL ${name}`);
        console.error(err && err.stack ? err.stack : err);
      } finally {
        await page.close();
      }
    };
    const startCommit = async (page, text) => {
      await message(page).fill(text);
      await commitButton(page).click();
      await waitPending(page, "git.stageAll");
      await settle(page, "git.stageAll", { ok: true });
      await waitPending(page, "git.commit");
    };
    const moveTo = async (page, cwd) => {
      await page.evaluate((cwd) => window.__setCwd(cwd), cwd);
      // A repository seen for the first time opens with its changes folded.
      await page.locator('[data-testid="source-changes"] [aria-expanded="false"]').waitFor({ timeout: 5_000 });
      await openBox(page);
    };
    const bodyText = (page) => page.evaluate(() => document.body.innerText);

    const showReview = async (page, repo) => {
      const url = "https://github.com/owner/repo-a";
      const pullRequest = {
        number: 7, title: "Queued review", url: url + "/pull/7", state: "OPEN",
        headCommitOid: "a".repeat(40), checks: { total: 0 }, mergeStateStatus: "CLEAN",
      };
      await waitPending(page, "github.status");
      await settle(page, "github.status", { kind: "ready", repository: { nameWithOwner: "owner/" + repo, url: "https://github.com/owner/" + repo } });
      await page.locator("#source-control-tab-pull-requests").click({ timeout: 3000 });
      await waitPending(page, "github.workQueue");
      await settle(page, "github.workQueue", {
        kind: "ready", errors: [], truncated: {}, items: [{
          kind: "pull-request", key: "pr7", repository: "owner/repo-a", repositoryUrl: url,
          sourceWorkspaceId: "w", pullRequest,
        }],
      });
      await page.getByText("Queued review").click({ timeout: 3000 });
      await page.getByRole("button", { name: "See the changes" }).click({ timeout: 3000 });
      await waitPending(page, "github.pullRequestDetails");
      assert.deepEqual(await page.evaluate(() => window.__calls.find(([name]) => name === "github.pullRequestDetails").slice(1)), ["/" + repo, 7]);
      await settle(page, "github.pullRequestDetails", {
        pullRequest: { ...pullRequest, url: "https://github.com/owner/" + repo + "/pull/7", headCommitOid: "b".repeat(40) },
        body: "Updated review", labels: [], files: [], changedFiles: 0, additions: 0, deletions: 0,
      });
      const dialog = page.getByRole("dialog");
      await dialog.getByText(/Updated review|queue summary/i).waitFor({ timeout: 3000 });
      return dialog;
    };

    await scenario("GitHub follows the branch, shows named checks and reuses the panel read", async (page) => {
      await waitPending(page, "github.status");
      await settle(page, "github.status", {
        kind: "ready", repository: { nameWithOwner: "owner/repo-a", url: "https://github.com/owner/repo-a" },
        pullRequest: { number: 42, headBranch: "main", baseBranch: "stable", state: "OPEN", title: "Check changes",
          checks: { total: 1, successful: 0, failed: 1, pending: 0, rows: [{ name: "Chat smoke test", state: "failed" }] } },
      });
      await page.locator("#source-control-tab-pull-requests").click({ timeout: 3000 });
      const row = page.getByTestId("pull-request-row").getByRole("button");
      assert.match(await row.innerText(), /A check failed/, "a failed check is seen without opening the row");
      await row.click({ timeout: 3000 });
      assert.match(await bodyText(page), /#42/);
      assert.match(await bodyText(page), /Chat smoke test/);
      assert.equal(await page.evaluate(() => window.__calls.filter(([name]) => name === "github.status").length), 1);
      await page.evaluate(() => window.__setUpdates({ branch: "other" }));
      await waitPending(page, "github.status");
      assert.doesNotMatch(await bodyText(page), /#42|Chat smoke test/);
      await page.locator("#source-control-tab-tree").click();
      assert.doesNotMatch(await bodyText(page), /#42/);
    });

    await scenario("a shared rename leads to the right staged diff, without switching checkout", async (page) => {
      await page.evaluate(() => window.__setUpdates({ staged: [{ path: "new.txt", oldPath: "old.txt", staged: true, status: "renamed" }] }));
      await waitPending(page, "git.laneChanges");
      await settle(page, "git.laneChanges", { "/other": {
        fileCount: 2, files: [{ path: "old.txt", status: "modified" }, { path: "sub/a.txt", status: "modified" }],
      } });
      await page.locator('[data-lane-branch="fix/shared"]').getByRole("button").click({ timeout: 3000 });
      const detail = page.getByTestId("source-lane-detail");
      await detail.getByText(/^old\.txt also changed on main/).waitFor({ timeout: 3000 });
      await detail.getByRole("button", { name: "See my copy" }).click({ timeout: 3000 });
      assert.equal(await page.evaluate(() => window.__diff.path), "new.txt");
      assert.equal(await page.evaluate(() => window.__diff.staged), true);
      const staged = page.getByRole("list", { name: "Staged changes" }).getByTestId("change-row");
      assert.equal(await staged.count(), 1);
      assert.equal(await staged.getAttribute("data-path"), "new.txt");
    });

    await scenario("a same-number PR from another repository cannot replace the queue revision", async (page) => {
      await moveTo(page, "/repo-b");
      await settle(page, "github.status", null);
      const dialog = await showReview(page, "repo-b");
      assert.doesNotMatch(await dialog.innerText(), /Updated review/);
      assert.equal(await dialog.getByText("Review merge").count(), 0);
      await dialog.getByText("Draft review in Chat…").click();
      await page.evaluate(() => window.__choose("codex"));
      await dialog.waitFor({ state: "hidden", timeout: 3000 });
      assert.equal(await page.evaluate(() => window.__draft), "https://github.com/owner/repo-a/pull/7 " + "a".repeat(40));
    });

    await scenario("cancelling a draft keeps the PR open and neither choice reloads GitHub", async (page) => {
      const dialog = await showReview(page, "repo-a");
      const draft = dialog.getByText("Draft review in Chat…");
      assert.equal(await dialog.getByText("Review merge").count(), 1);
      await draft.click();
      assert.match(await dialog.innerText(), /Drafting…/);
      await page.evaluate(() => window.__choose(null));
      await draft.waitFor({ timeout: 3000 });
      await draft.click();
      await page.evaluate(() => window.__choose("codex"));
      await dialog.waitFor({ state: "hidden", timeout: 3000 });
      assert.equal(await page.evaluate(() => window.__draft), "https://github.com/owner/repo-a/pull/7 " + "b".repeat(40));
      assert.equal(await page.evaluate(() => window.__calls.filter(([name]) => name === "github.workQueue").length), 1);
    });

    await scenario("switching workspaces while choosing an agent cancels the draft", async (page) => {
      const dialog = await showReview(page, "repo-a");
      await dialog.getByText("Draft review in Chat…").click();
      await page.evaluate(() => window.__setWorkspace((w) => ({ ...w, id: "another", cwd: "/another" })));
      await page.waitForFunction(() => !window.__choose, null, { timeout: 3000 });
      assert.equal(await page.evaluate(() => window.__draft), undefined);
    });

    await scenario("imported PRs guide native drafts back to the parent workspace", async (page) => {
      await page.evaluate(() => window.__setWorkspace((w) => ({
        ...w, copyBranch: { repoCwd: "/parent", branch: "review", city: "copy", origin: { kind: "github-pull-request" } },
      })));
      const dialog = await showReview(page, "repo-a");
      await dialog.getByText("Draft review in Chat…").click();
      await dialog.getByRole("alert").getByText(/parent workspace/i).waitFor({ timeout: 3000 });
      assert.equal(await page.evaluate(() => Boolean(window.__choose)), false);
    });

    await scenario("a commit that fails after the move waits for its own repository", async (page) => {
      await startCommit(page, "fix the parser");
      await moveTo(page, "/repo-b");
      await message(page).fill("message typed in b");
      await settle(page, "git.commit", { ok: false, error: "hook said no: lint failed" });
      await page.waitForTimeout(100);
      assert.ok(!(await bodyText(page)).includes("hook said no"), "repository b shows nothing of a's failure");
      assert.equal(await message(page).inputValue(), "message typed in b");
      await page.evaluate(() => window.__setCwd("/repo-a"));
      await page.waitForFunction(() => document.body.innerText.includes("hook said no: lint failed"), null, { timeout: 5_000 });
      assert.equal(await message(page).inputValue(), "fix the parser", "the failed commit's message is back");
    });

    await scenario("a commit that succeeds after the move leaves the new message alone", async (page) => {
      await startCommit(page, "first");
      await moveTo(page, "/repo-b");
      await message(page).fill("second, in b");
      await settle(page, "git.commit", { ok: true });
      await page.waitForTimeout(100);
      assert.equal(await message(page).inputValue(), "second, in b");
    });

    await scenario("a generated message lands only where it was asked for", async (page) => {
      await page.locator('[title="Draft a commit message with your configured model"]').click();
      await waitPending(page, "git.generateCommitMessage");
      await moveTo(page, "/repo-b");
      await settle(page, "git.generateCommitMessage", { ok: true, message: "generated for a" });
      await page.waitForTimeout(100);
      assert.equal(await message(page).inputValue(), "", "b's box stays empty");
    });

    await scenario("Amend rewords on a clean tree, and its tick clears when HEAD moves", async (page) => {
      await page.evaluate(() => window.__setClean(true));
      await page.getByText("Everything is saved").waitFor({ timeout: 5_000 });
      await message(page).fill("better wording");
      assert.equal(await commitButton(page).isDisabled(), true, "nothing to commit without Amend");
      await page.getByLabel("More commit options").click();
      await page.getByRole("menuitemcheckbox", { name: "Amend last commit" }).click();
      await page.waitForFunction(() => document.body.innerText.includes("Amend Last Commit"));
      assert.equal(await commitButton(page).isDisabled(), false, "Amend rewords the last commit");
      await page.evaluate(() => window.__setHead("bbbbbbbbbb"));
      await page.waitForFunction(() => !document.body.innerText.includes("Amend Last Commit"), null, { timeout: 5_000 });
      assert.equal(await commitButton(page).isDisabled(), true, "the tick is gone, and with it the reword");
    });

    const callsTo = (page, name) => page.evaluate((name) => window.__calls.filter(([called]) => called === name).map((call) => call.slice(1)), name);
    const answer = (page, answers) => page.evaluate((answers) => Object.assign(window.__answers, answers), answers);
    const row = (page) => page.getByTestId("commit-row").first();
    const menuFor = async (page, commit) => {
      await page.evaluate((commit) => window.__setRow(commit), commit);
      await row(page).click({ button: "right" });
      await page.getByText("Copy Commit Hash").waitFor({ timeout: 3000 });
    };

    await scenario("a conflict keeps Commit off, from the button and the keyboard", async (page) => {
      await message(page).fill("merge");
      assert.equal(await commitButton(page).isDisabled(), false);
      await page.evaluate(() => window.__setUpdates({ hasConflicts: true, unstaged: [{ path: "a.txt", status: "conflicted", staged: false, untracked: false }] }));
      await page.getByText("1 file has conflicts.").waitFor({ timeout: 3000 });
      assert.equal(await commitButton(page).isDisabled(), true);
      await message(page).press("Control+Enter");
      assert.deepEqual(await callsTo(page, "git.stageAll"), []);
    });

    await scenario("unstaging a rename names both files", async (page) => {
      const renamed = { path: "new.txt", oldPath: "old.txt", staged: true, status: "renamed" };
      await page.evaluate((renamed) => window.__setUpdates({ unstaged: [], staged: [renamed] }), renamed);
      await page.locator('[data-path="new.txt"]').hover();
      await page.locator('[data-path="new.txt"] button[title^="Unstage"]').click({ timeout: 3000 });
      assert.deepEqual((await callsTo(page, "git.unstage"))[0], ["/repo-a", ["new.txt", "old.txt"]]);
    });

    await scenario("unstaging a copy leaves its source staged", async (page) => {
      await page.evaluate(() => window.__setUpdates({ unstaged: [], staged: [
        { path: "new.txt", oldPath: "old.txt", staged: true, status: "renamed" },
        { path: "old.txt", staged: true, status: "modified" },
      ] }));
      await page.locator('[data-path="new.txt"]').hover();
      await page.locator('[data-path="new.txt"] button[title^="Unstage"]').click({ timeout: 3000 });
      assert.deepEqual((await callsTo(page, "git.unstage"))[0], ["/repo-a", ["new.txt"]]);
    });

    await scenario("a git error is shown, and never as a folder to initialize", async (page) => {
      await page.evaluate(() => window.__setUpdates({ isRepo: false, error: "ssh: connection lost" }));
      await page.getByText("ssh: connection lost").waitFor({ timeout: 3000 });
      assert.doesNotMatch(await bodyText(page), /Not a Git repository|Initialize/);
      await page.getByRole("button", { name: "Try again" }).waitFor({ timeout: 3000 });
      await page.evaluate(() => window.__setUpdates({ isRepo: false }));
      await page.getByText("Initialize Repository").waitFor({ timeout: 3000 });
      await page.evaluate(() => { window.__setNoStatus(true); window.__setReadError("status call failed"); });
      await page.getByText("status call failed").waitFor({ timeout: 3000 });
    });

    await scenario("a read error can be dismissed, and a new one shows", async (page) => {
      await page.evaluate(() => window.__setUpdates({ error: "index is locked" }));
      await page.getByText("index is locked").waitFor({ timeout: 3000 });
      await page.getByTitle("Dismiss").click();
      await page.getByText("index is locked").waitFor({ state: "detached", timeout: 3000 });
      await page.evaluate(() => window.__setUpdates({ error: "disk is full" }));
      await page.getByText("disk is full").waitFor({ timeout: 3000 });
      await page.getByTitle("Dismiss").click();
      await page.evaluate(() => window.__setUpdates({}));
      await page.waitForTimeout(50);
      await page.evaluate(() => window.__setUpdates({ error: "disk is full" }));
      await page.getByText("disk is full").waitFor({ timeout: 3000 });
    });

    await scenario("a repository with no GitHub remote says so", async (page) => {
      await waitPending(page, "github.status");
      await settle(page, "github.status", { kind: "not-repository", message: "Not on GitHub" });
      await page.locator("#source-control-tab-pull-requests").click();
      await page.getByText("Not on GitHub").waitFor({ timeout: 3000 });
    });

    await scenario("line counts follow edits to a file that is already listed", async (page) => {
      await answer(page, { "git.diffStats": { staged: {}, unstaged: { "a.txt": { additions: 3, deletions: 0 } } } });
      await page.evaluate(() => window.__setUpdates({ ahead: 0 }));
      await page.getByText("+3", { exact: true }).waitFor({ timeout: 3000 });
      const before = (await callsTo(page, "git.diffStats")).length;
      await answer(page, { "git.diffStats": { staged: {}, unstaged: { "a.txt": { additions: 41, deletions: 0 } } } });
      await page.evaluate(() => { for (let i = 0; i < 20; i++) for (const fn of window.__listeners["fs.onChanged"]) fn({ root: "/repo-a" }); });
      await page.getByText("+41", { exact: true }).waitFor({ timeout: 5000 });
      assert.equal((await callsTo(page, "git.diffStats")).length, before + 1, "a burst of edits is one read");
    });

    await scenario("a stash made in a terminal is counted", async (page) => {
      await answer(page, { "git.stashes": { isRepo: true, entries: [{ index: 0, ref: "stash@{0}", message: "WIP" }] }, "git.signatures": { "/repo-a": "moved" } });
      await page.evaluate(() => window.dispatchEvent(new Event("focus")));
      await page.waitForFunction(() => window.__calls.some(([name]) => name === "git.stashes"), null, { timeout: 8000 });
      await page.getByRole("button", { name: "More", exact: true }).click();
      await page.getByRole("menuitem", { name: /Stashes\s*1/ }).waitFor({ timeout: 8000 });
    });

    await scenario("a commit's age moves while the history does not", async (page) => {
      const log = (relativeDate) => ({ "git.log": { isRepo: true, rows: [{ graph: "", hash: "a", refs: [], relativeDate }] } });
      await answer(page, { "git.status": { isRepo: true, staged: [], unstaged: [] }, ...log("9 hours ago") });
      await page.evaluate(() => window.__setAges(true));
      await page.getByText("9 hours ago").waitFor({ timeout: 3000 });
      await answer(page, log("10 hours ago"));
      await page.evaluate(() => window.__refreshAges(true));
      await page.getByText("10 hours ago").waitFor({ timeout: 3000 });
    });

    await scenario("a local branch keeps its whole name", async (page) => {
      await page.evaluate(() => window.__setRow({ refs: ["feat/search", "origin/fix/cart"], refKinds: { "origin/fix/cart": "remote" } }));
      await row(page).click();
      const facts = page.locator(".tree-detail");
      await facts.getByText("feat/search", { exact: true }).waitFor({ timeout: 3000 });
      await facts.getByText("origin/fix/cart", { exact: true }).waitFor({ timeout: 3000 });
    });

    await scenario("the commit menu leaves out what git refuses", async (page) => {
      await menuFor(page, { parentHashes: ["b", "c"] });
      assert.equal(await page.getByText("Revert Commit").count(), 0, "a merge has no Revert");
      assert.equal(await page.getByText("Undo Last Commit").count(), 1);
      await page.keyboard.press("Escape");
      await menuFor(page, { parentHashes: [] });
      assert.equal(await page.getByText("Revert Commit").count(), 1);
      assert.equal(await page.getByText("Undo Last Commit").count(), 0, "the first commit has no Undo");
    });

    await scenario("a tag asks before it detaches, a branch does not", async (page) => {
      const refKinds = { "origin/feat/x": "remote", "origin/other/feat/x": "remote", v1: "tag" };
      await menuFor(page, { parentHashes: ["b"], refs: ["feat/x", "origin/feat/x", "origin/other/feat/x", "v1"], refKinds });
      assert.equal(await page.getByText("Checkout origin/feat/x", { exact: true }).count(), 0, "its local branch is offered");
      assert.equal(await page.getByText("Checkout origin/other/feat/x", { exact: true }).count(), 1);
      await page.getByText("Checkout v1", { exact: true }).click();
      assert.deepEqual(await callsTo(page, "git.checkout"), []);
      await page.getByText("Detach HEAD here?").click();
      assert.deepEqual(await callsTo(page, "git.checkout"), [["/repo-a", "v1"]]);
    });

    if (failed) throw new Error(`${failed} Source Control scenario(s) failed`);

    console.log("PASS: Source Control keeps each git result in its own repository");
  } finally {
    if (browser) await browser.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

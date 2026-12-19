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
//     reworded by mistake.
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
import { useAgentDraft } from "./src/renderer/src/routing/useAgentDraft";

const change = { path: "a.txt", status: "modified", staged: false, untracked: false };
function statusFor(clean) {
  return { isRepo: true, branch: "main", detached: false, ahead: 0, behind: 0, staged: [], unstaged: clean ? [] : [change], hasConflicts: false };
}
function logFor(head) {
  return { isRepo: true, rows: [{ graph: "", hash: head, shortHash: head.slice(0, 7), subject: "s", isHead: true, parentHashes: [] }] };
}

function Harness() {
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
    status: { ...statusFor(clean), ...updates },
    log: logFor(head),
    loading: false,
    readError: null,
    gitVersion: 0,
    refresh: async () => {},
    bumpVersion: () => {},
    notifyChanged: () => {},
  }), [clean, head, updates]);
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
      loader: { ".css": "empty", ".svg": "dataurl", ".png": "dataurl" },
      logLevel: "silent",
      define: { "process.env.NODE_ENV": '"production"' },
    });
    fs.writeFileSync(
      path.join(directory, "harness.html"),
      `<!doctype html><html><body><div id="root"></div><script src="harness.js"></script></body></html>`,
    );
    browser = await launchBrowser();

    const open = async () => {
      const page = await browser.newPage();
      const errors = [];
      page.on("pageerror", (err) => errors.push(err.message));
      await page.addInitScript(sparkStub);
      await page.goto("file://" + path.join(directory, "harness.html"));
      await page.getByLabel("Commit message").waitFor({ timeout: 10_000 });
      return { page, errors };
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
      await page.waitForFunction(() => document.querySelector('[aria-label="Commit message"]').value === "");
    };
    const bodyText = (page) => page.evaluate(() => document.body.innerText);

    const showReview = async (page, repo) => {
      const url = "https://github.com/owner/repo-a";
      const pullRequest = {
        number: 7, title: "Queued review", url: url + "/pull/7", state: "OPEN",
        headCommitOid: "a".repeat(40), checks: { total: 0 }, mergeStateStatus: "CLEAN",
      };
      await waitPending(page, "github.status");
      await settle(page, "github.status", { kind: "ready", repository: { url: "https://github.com/owner/" + repo } });
      await page.locator("#source-control-tab-github").click({ timeout: 3000 });
      await page.getByRole("button", { name: /^Issues & PRs/ }).click({ timeout: 3000 });
      await waitPending(page, "github.workQueue");
      await settle(page, "github.workQueue", {
        kind: "ready", errors: [], truncated: {}, items: [{
          kind: "pull-request", key: "pr7", repository: "owner/repo-a", repositoryUrl: url,
          sourceWorkspaceId: "w", pullRequest,
        }],
      });
      await page.getByText("Queued review").click({ timeout: 3000 });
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
        kind: "ready", repository: { url: "https://github.com/owner/repo-a" },
        pullRequest: { number: 42, headBranch: "main", baseBranch: "stable", state: "OPEN", title: "Check changes",
          checks: { total: 1, failed: 1, rows: [{ name: "Chat smoke test", state: "failed" }] } },
      });
      await page.getByRole("button", { name: /#42.*stable.*1 failed/ }).click({ timeout: 3000 });
      assert.match(await bodyText(page), /Chat smoke test/);
      assert.equal(await page.evaluate(() => window.__calls.filter(([name]) => name === "github.status").length), 1);
      await page.evaluate(() => window.__setUpdates({ branch: "other" }));
      await waitPending(page, "github.status");
      assert.doesNotMatch(await bodyText(page), /#42|Chat smoke test/);
      await page.locator("#source-control-tab-changes").click();
      assert.doesNotMatch(await bodyText(page), /#42/);
    });

    await scenario("a shared rename leads to the right staged diff, without switching checkout", async (page) => {
      await page.evaluate(() => window.__setUpdates({ staged: [{ path: "new.txt", oldPath: "old.txt", staged: true, status: "renamed" }] }));
      await waitPending(page, "git.laneChanges");
      await settle(page, "git.laneChanges", { "/other": {
        fileCount: 2, files: [{ path: "old.txt", status: "modified" }, { path: "sub/a.txt", status: "modified" }],
      } });
      await page.locator(".scm-overlap").click({ timeout: 3000 });
      await page.getByRole("button", { name: "Review my copy of new.txt" }).click({ timeout: 3000 });
      assert.equal(await page.evaluate(() => window.__diff.path), "new.txt");
      assert.equal(await page.evaluate(() => window.__diff.staged), true);
      await page.getByRole("button", { name: /Review staged/ }).click({ timeout: 3000 });
      assert.equal(await page.getByTestId("change-row").count(), 1);
      assert.equal(await page.getByTestId("change-row").getAttribute("data-path"), "new.txt");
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
      await page.evaluate(() => window.__setCwd("/repo-b"));
      await page.waitForTimeout(50);
      await settle(page, "git.generateCommitMessage", { ok: true, message: "generated for a" });
      await page.waitForTimeout(100);
      assert.equal(await message(page).inputValue(), "", "b's box stays empty");
    });

    await scenario("Amend rewords on a clean tree, and its tick clears when HEAD moves", async (page) => {
      await page.evaluate(() => window.__setClean(true));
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

#!/usr/bin/env node
"use strict";

// Source Control's git actions in the states where plain git refuses or does
// something the user did not ask for, run by the real module against real git
// in throwaway repositories: a commit over a conflict, a renamed file, a
// branch whose remote copy is gone, a push from a branch that tracks main, a
// pull with new commits on both sides, the first commit, and a checkout of a
// remote branch.

const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const esbuild = require("esbuild");

const ROOT = path.resolve(__dirname, "..");
const SCRATCH = fs.mkdtempSync(path.join(os.tmpdir(), "codara-source-control-git-"));
const EMPTY_CONFIG = path.join(SCRATCH, "gitconfig");
fs.writeFileSync(EMPTY_CONFIG, "");
Object.assign(process.env, {
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: EMPTY_CONFIG,
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@example.invalid",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@example.invalid",
});


async function load() {
  const out = await esbuild.build({
    entryPoints: [path.join(ROOT, "src", "main", "git-ops.ts")],
    bundle: true,
    platform: "node",
    format: "cjs",
    write: false,
    external: ["electron", "cpu-features", "ssh2"],
    alias: { "@shared": path.join(ROOT, "src", "shared") },
    logLevel: "silent",
  });
  const mod = { exports: {} };
  new Function("module", "exports", "require", out.outputFiles[0].text)(mod, mod.exports, require);
  return mod.exports;
}

const git = (cwd, ...args) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: "pipe" }).trim();
const write = (cwd, name, text) => fs.writeFileSync(path.join(cwd, name), text);
let made = 0;

/** A repository with one commit; with `remote`, a bare one it has pushed main to. */
function repo({ commit = true, remote = false } = {}) {
  const cwd = path.join(SCRATCH, `repo-${++made}`);
  git(SCRATCH, "init", "-q", "-b", "main", cwd);
  if (commit) {
    write(cwd, "a.txt", "one\n");
    git(cwd, "add", "-A");
    git(cwd, "commit", "-qm", "first");
  }
  if (remote) {
    git(SCRATCH, "init", "-q", "--bare", "-b", "main", `${cwd}.git`);
    git(cwd, "remote", "add", "origin", `${cwd}.git`);
    git(cwd, "push", "-qu", "origin", "main");
  }
  return cwd;
}

function conflict() {
  const cwd = repo();
  git(cwd, "checkout", "-qb", "side");
  write(cwd, "a.txt", "side\n");
  git(cwd, "commit", "-qam", "side");
  git(cwd, "checkout", "-q", "main");
  write(cwd, "a.txt", "main\n");
  git(cwd, "commit", "-qam", "main");
  assert.throws(() => git(cwd, "merge", "side"));
  return cwd;
}

/** Another clone pushes a commit to main. */
function pushFromElsewhere(cwd) {
  const other = `${cwd}-other`;
  git(SCRATCH, "clone", "-q", `${cwd}.git`, other);
  git(other, "commit", "-q", "--allow-empty", "-m", "elsewhere");
  git(other, "push", "-q");
}

const tests = {
  async "a conflict is never staged with its markers nor committed"(ops) {
    const cwd = conflict();
    const head = git(cwd, "rev-parse", "HEAD");
    const staged = await ops.stageAll(cwd);
    assert.equal(staged.ok, false);
    assert.match(staged.error, /still in conflict/);
    const committed = await ops.commitChanges(cwd, "merge");
    assert.equal(committed.ok, false);
    assert.match(committed.error, /^Some files are in conflict\./);
    assert.equal(git(cwd, "rev-parse", "HEAD"), head);

    write(cwd, "a.txt", "both\n");
    assert.deepEqual(await ops.stageAll(cwd), { ok: true }, "a file without markers is solved");
    assert.deepEqual(await ops.commitChanges(cwd, "merge"), { ok: true });
    assert.equal(git(cwd, "show", "HEAD:a.txt"), "both");
  },

  async "Stage all leaves a conflict only the user can decide"(ops) {
    const picture = (side) => Buffer.from([0, 1, 2, side]);
    const cases = {
      binary: [(cwd) => fs.writeFileSync(path.join(cwd, "i.png"), picture(3)), (cwd) => fs.writeFileSync(path.join(cwd, "i.png"), picture(4))],
      deleted: [(cwd) => write(cwd, "i.png", "changed\n"), (cwd) => fs.rmSync(path.join(cwd, "i.png"))],
      "longer markers": [(cwd) => write(cwd, "i.png", "side\n"), (cwd) => write(cwd, "i.png", "main\n")],
    };
    for (const [name, [side, main]] of Object.entries(cases)) {
      const cwd = repo();
      if (name === "longer markers") write(cwd, ".gitattributes", "* conflict-marker-size=10\n");
      write(cwd, "i.png", "old\n");
      git(cwd, "add", "-A");
      git(cwd, "commit", "-qm", "base");
      git(cwd, "checkout", "-qb", "side");
      side(cwd);
      git(cwd, "commit", "-qam", "side");
      git(cwd, "checkout", "-q", "main");
      main(cwd);
      git(cwd, "commit", "-qam", "main");
      assert.throws(() => git(cwd, "merge", "side"));
      assert.equal((await ops.stageAll(cwd)).ok, false, name);
      assert.deepEqual(await ops.stageFiles(cwd, ["i.png"]), { ok: true }, `${name}: its own + decides`);
      assert.deepEqual(await ops.stageAll(cwd), { ok: true }, name);
    }
  },

  async "Unstage all does not forget a merge"(ops) {
    const cwd = conflict();
    assert.equal((await ops.unstageAll(cwd)).ok, false);
    write(cwd, "a.txt", "both\n");
    git(cwd, "add", "a.txt");
    assert.equal((await ops.unstageAll(cwd)).ok, false);
    assert.deepEqual(await ops.commitChanges(cwd, "merge"), { ok: true });
    assert.equal(git(cwd, "rev-list", "--parents", "-1", "HEAD").split(" ").length, 3, "both parents");
  },

  async "Push does not guess between remotes"(ops) {
    const fork = repo({ remote: true });
    git(SCRATCH, "clone", "-q", "--bare", `${fork}.git`, `${fork}-fork.git`);
    // As gh pr checkout leaves a pull request from the main of somebody's fork.
    git(fork, "checkout", "-qb", "contrib/main");
    git(fork, "config", "branch.contrib/main.remote", `${fork}-fork.git`);
    git(fork, "config", "branch.contrib/main.merge", "refs/heads/main");
    git(fork, "commit", "-q", "--allow-empty", "-m", "work");
    assert.equal((await ops.push(fork)).ok, false);
    assert.equal(git(`${fork}.git`, "branch", "--list", "contrib/main"), "");

    git(fork, "remote", "add", "upstream", `${fork}-fork.git`);
    git(fork, "fetch", "-q", "upstream");
    git(fork, "checkout", "-q", "-b", "feat", "upstream/main");
    const pushed = await ops.push(fork);
    assert.equal(pushed.ok, false);
    assert.match(pushed.error, /origin, upstream/);
    assert.equal(git(`${fork}-fork.git`, "branch", "--list", "feat"), "");
  },

  async "both names of a rename leave the index"(ops) {
    const cwd = repo();
    git(cwd, "mv", "a.txt", "b.txt");
    const [file] = (await ops.computeGitStatus(cwd)).staged;
    assert.deepEqual(await ops.unstageFiles(cwd, [file.path, file.oldPath]), { ok: true });
    assert.equal(git(cwd, "diff", "--cached", "--name-only"), "");
  },

  async "a branch deleted on the remote has no upstream"(ops) {
    const cwd = repo({ remote: true });
    git(cwd, "checkout", "-qb", "feat/x");
    git(cwd, "push", "-qu", "origin", "feat/x");
    assert.equal((await ops.computeGitStatus(cwd)).upstream, "origin/feat/x");
    git(`${cwd}.git`, "branch", "-D", "feat/x");
    git(cwd, "fetch", "-q", "--prune");
    assert.equal((await ops.computeGitStatus(cwd)).upstream, undefined);
    assert.deepEqual(await ops.push(cwd), { ok: true }, "Push publishes it again");
    assert.equal((await ops.computeGitStatus(cwd)).upstream, "origin/feat/x");
  },

  async "history says which names are remote branches and tags"(ops) {
    const cwd = repo({ remote: true });
    git(cwd, "branch", "feat/x");
    git(cwd, "tag", "v/1");
    const { rows } = await ops.getGitLog(cwd);
    assert.equal(rows[0].isHead, true);
    assert.deepEqual([...rows[0].refs].sort(), ["feat/x", "main", "origin/main", "v/1"]);
    assert.deepEqual(rows[0].refKinds, { "origin/main": "remote", "v/1": "tag" });
  },

  async "Push never lands on main from a branch that tracks it"(ops) {
    for (const mode of [null, "upstream"]) {
      const cwd = repo({ remote: true });
      if (mode) git(cwd, "config", "push.default", mode);
      git(cwd, "checkout", "-q", "-b", "feat/x", "origin/main");
      git(cwd, "commit", "-q", "--allow-empty", "-m", "work");
      const main = git(`${cwd}.git`, "rev-parse", "main");
      assert.deepEqual(await ops.push(cwd), { ok: true });
      assert.equal(git(`${cwd}.git`, "rev-parse", "main"), main, "main did not move");
      assert.equal(git(`${cwd}.git`, "rev-parse", "feat/x"), git(cwd, "rev-parse", "HEAD"));
      assert.equal(git(cwd, "rev-parse", "--abbrev-ref", "@{upstream}"), "origin/feat/x");
    }
    const alone = await ops.push(repo());
    assert.deepEqual(alone, { ok: false, error: "This repository has no remote to push to yet." });
  },

  async "Pull joins nothing on its own when both sides have commits"(ops) {
    const cwd = repo({ remote: true });
    pushFromElsewhere(cwd);
    assert.deepEqual(await ops.pull(cwd), { ok: true }, "nothing of our own: it moves forward");
    const cwd2 = repo({ remote: true });
    pushFromElsewhere(cwd2);
    git(cwd2, "commit", "-q", "--allow-empty", "-m", "here");
    const head = git(cwd2, "rev-parse", "HEAD");
    const pulled = await ops.pull(cwd2);
    assert.equal(pulled.ok, false);
    assert.match(pulled.error, /^You and the remote both have new commits/);
    assert.equal(git(cwd2, "rev-parse", "HEAD"), head);
    git(cwd2, "config", "pull.rebase", "true");
    assert.deepEqual(await ops.pull(cwd2), { ok: true }, "the user's own choice is followed");
    assert.equal(git(cwd2, "log", "-1", "--format=%s"), "here");
  },

  async "before and at the first commit"(ops) {
    const cwd = repo({ commit: false });
    write(cwd, "a.txt", "one\n");
    git(cwd, "add", "-A");
    assert.deepEqual(await ops.unstageAll(cwd), { ok: true });
    assert.equal(git(cwd, "status", "--porcelain"), "?? a.txt");
    const first = repo();
    const undone = await ops.undoLastCommit(first);
    assert.equal(undone.ok, false);
    assert.match(undone.error, /^This is the first commit/);
    git(first, "commit", "-q", "--allow-empty", "-m", "second");
    assert.deepEqual(await ops.undoLastCommit(first), { ok: true });
    assert.equal(git(first, "log", "-1", "--format=%s"), "first");
  },

  async "a remote branch opens as its local branch"(ops) {
    const cwd = repo({ remote: true });
    git(cwd, "push", "-q", "origin", "main:feat/x");
    git(cwd, "fetch", "-q");
    assert.deepEqual(await ops.checkoutRef(cwd, "origin/feat/x"), { ok: true });
    assert.equal(git(cwd, "branch", "--show-current"), "feat/x");
    assert.equal(git(cwd, "rev-parse", "--abbrev-ref", "@{upstream}"), "origin/feat/x");
    assert.deepEqual(await ops.checkoutRef(cwd, "origin/main"), { ok: true });
    assert.equal(git(cwd, "branch", "--show-current"), "main", "the existing one is used");
    assert.deepEqual(await ops.checkoutRef(cwd, git(cwd, "rev-parse", "HEAD")), { ok: true });
    assert.equal(git(cwd, "branch", "--show-current"), "", "a commit still detaches");
  },

  async "a branch of another remote, or one fetched by hand, opens the right work"(ops) {
    const cwd = repo({ remote: true });
    git(cwd, "push", "-q", "origin", "main:patch", "main:by-hand");
    git(cwd, "remote", "add", "team/fork", `${cwd}.git`);
    git(cwd, "fetch", "-q", "--all");
    assert.deepEqual(await ops.checkoutRef(cwd, "origin/patch"), { ok: true });
    const other = await ops.checkoutRef(cwd, "team/fork/patch");
    assert.equal(other.ok, false);
    assert.match(other.error, /belongs to origin, not to team\/fork/);
    git(cwd, "config", "remote.origin.fetch", "+refs/heads/main:refs/remotes/origin/main");
    assert.deepEqual(await ops.checkoutRef(cwd, "origin/by-hand"), { ok: true });
    assert.equal(git(cwd, "branch", "--show-current"), "by-hand");
  },

  async "git's messages stay in the language Studio matches"(ops) {
    const plain = path.join(SCRATCH, "plain");
    fs.mkdirSync(plain);
    const before = process.env.LANGUAGE;
    process.env.LANGUAGE = "fr:de";
    try {
      const status = await ops.computeGitStatus(plain);
      assert.equal(status.isRepo, false);
      assert.equal(status.error, undefined);
    } finally {
      if (before === undefined) delete process.env.LANGUAGE;
      else process.env.LANGUAGE = before;
    }
    const gone = await ops.computeGitStatus(path.join(SCRATCH, "missing"));
    assert.equal(gone.isRepo, false);
    assert.ok(gone.error, "a folder git cannot read is an error, not a folder without a repository");
  },
};

(async () => {
  let failed = 0;
  try {
    const ops = await load();
    for (const [name, test] of Object.entries(tests)) {
      try {
        await test(ops);
        console.log(`PASS ${name}`);
      } catch (err) {
        failed += 1;
        console.error(`FAIL ${name}\n${err?.stack ?? err}`);
      }
    }
  } finally {
    fs.rmSync(SCRATCH, { recursive: true, force: true });
  }
  if (failed) process.exit(1);
})();

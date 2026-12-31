// Integration test for putting old worktrees away and bringing them back
// (src/main/worktree-cleanup/put-away.ts), against throwaway git repositories,
// an in-memory AppState and fake terminals. A fake home and git config:
// nothing reads or writes the user's own.
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const ROOT = path.join(__dirname, "..");
const DAY = 24 * 60 * 60_000;
const git = (cwd, args) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

async function bundle(entry) {
  const cacheDir = path.join(ROOT, "node_modules", ".cache");
  fs.mkdirSync(cacheDir, { recursive: true });
  const outfile = path.join(cacheDir, `worktree-put-away-${path.basename(entry, ".ts")}-${process.pid}.cjs`);
  await require("esbuild").build({
    entryPoints: [path.join(ROOT, entry)],
    bundle: true,
    platform: "node",
    format: "cjs",
    outfile,
    alias: { "@shared": path.join(ROOT, "src", "shared") },
    external: ["electron", "ssh2", "cpu-features"],
    logLevel: "silent",
  });
  try {
    return require(outfile);
  } finally {
    fs.rmSync(outfile, { force: true });
  }
}

async function check(name, fn) {
  await fn();
  console.log(`ok - ${name}`);
}

async function main() {
  const [away, trees] = await Promise.all([bundle("src/main/worktree-cleanup/put-away.ts"), bundle("src/main/git-worktrees.ts")]);
  const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "codara-wt-away-")));
  const home = path.join(scratch, "home");
  fs.mkdirSync(home);
  const gitConfig = path.join(scratch, "gitconfig");
  fs.writeFileSync(gitConfig, "[user]\n\tname = Test\n\temail = test@example.com\n[init]\n\tdefaultBranch = main\n");
  Object.assign(process.env, { GIT_CONFIG_GLOBAL: gitConfig, GIT_CONFIG_NOSYSTEM: "1", HOME: home });
  try {
    const repo = path.join(scratch, "repo");
    execFileSync("git", ["init", "-q", "-b", "main", repo]);
    fs.writeFileSync(path.join(repo, ".gitignore"), "node_modules/\n.env.local\n");
    fs.writeFileSync(path.join(repo, "a.txt"), "a\n");
    fs.writeFileSync(path.join(repo, "gone.txt"), "gone\n");
    git(repo, ["add", "."]);
    git(repo, ["commit", "-qm", "init"]);

    const h = {
      state: { workspaces: [{ id: "ws-repo", name: "Repo", cwd: repo, color: "#123456", workers: [] }], activeWorkspaceId: "ws-repo" },
      held: {},
      processes: {},
      // Everything made here is a month old by this clock.
      now: Date.now() + 30 * DAY,
    };
    const deps = {
      codaraHome: () => home,
      loadState: async () => structuredClone(h.state),
      updateState: async (edit) => (h.state = await edit(structuredClone(h.state))),
      publishState: () => undefined,
      invalidateGitCache: () => undefined,
      listRuns: async () => [],
      sessionCwd: () => null,
      sessionsUnderCwd: () => [],
      listRendererTerminals: async () => [],
      workspaceHeld: async (id) => h.held[id] ?? false,
      processesUnderCwds: async (dirs) => new Map(dirs.map((dir) => [dir, h.processes[dir] ?? []])),
      runningServers: () => 0,
      pullRequests: async () => ({ open: [], merged: [] }),
      regenerableIgnored: async () => [],
      appPaths: () => [path.join(scratch, "app-not-here")],
      isProtectedPath: () => false,
      audit: async () => undefined,
      now: () => new Date(h.now),
      sizeOf: () => ({ bytes: 5_000_000 }),
    };
    const row = (id) => h.state.workspaces.find((workspace) => workspace.id === id);
    const worktree = (id, createdBy = { kind: "agent" }) => {
      const dir = path.join(trees.managedWorktreesRoot(home, repo), id);
      fs.mkdirSync(path.dirname(dir), { recursive: true });
      git(repo, ["worktree", "add", "-q", dir, "-b", `feature/${id}`]);
      h.state.workspaces.push({
        id, name: `Work ${id}`, cwd: dir, color: "#123456", workers: [],
        copyBranch: { repoCwd: repo, branch: `feature/${id}`, baseBranch: "main", city: id, mode: "fork", createdAt: new Date().toISOString(), createdBy },
      });
      return dir;
    };
    const pass = (enabled = true) => away.putAwayOldWorktrees(deps, async () => enabled);
    const stays = async (id, dir, options) => {
      assert.deepEqual(await pass(options), [], `${id} is not put away`);
      assert.ok(fs.existsSync(dir) && row(id), `${id} keeps its folder and row`);
    };
    const drop = (id) => {
      git(repo, ["worktree", "remove", "--force", row(id).cwd]);
      h.state.workspaces = h.state.workspaces.filter((workspace) => workspace.id !== id);
    };

    await check("an old unmerged worktree goes, and comes back with its commits, changes and private files", async () => {
      const dir = worktree("full");
      fs.writeFileSync(path.join(dir, "work.txt"), "work\n");
      git(dir, ["add", "."]);
      git(dir, ["commit", "-qm", "work"]);
      const head = git(dir, ["rev-parse", "HEAD"]);
      fs.writeFileSync(path.join(dir, "a.txt"), "edited\n");
      fs.writeFileSync(path.join(dir, "new.txt"), "new\n");
      fs.rmSync(path.join(dir, "gone.txt"));
      fs.writeFileSync(path.join(dir, ".env.local"), "FAKE_KEY=1\n");
      fs.mkdirSync(path.join(dir, "node_modules", "x"), { recursive: true });
      fs.writeFileSync(path.join(dir, "node_modules", "x", "i.js"), "1\n");
      const status = git(dir, ["status", "--porcelain"]);

      const [done, ...more] = await pass();
      assert.deepEqual([done?.status, done?.workspaceName, more.length], ["put-away", "Work full", 0]);
      assert.ok(!fs.existsSync(dir) && !row("full"), "the folder and the row are gone");
      assert.equal(git(repo, ["rev-parse", "feature/full"]), head, "the branch stays");
      const [listed] = await away.listPutAway(deps);
      assert.deepEqual([listed.id, listed.branch, listed.uncommitted, listed.freedBytes], ["full", "feature/full", true, 5_000_000]);

      // Longer than any archive or recovery ref is kept, and with the branch deleted.
      h.now += 90 * DAY;
      git(repo, ["branch", "-D", "feature/full"]);
      git(repo, ["reflog", "expire", "--expire=now", "--all"]);
      git(repo, ["for-each-ref", "--format=%(refname)", "refs/codara/removed-worktrees"]).split("\n").filter(Boolean)
        .forEach((ref) => git(repo, ["update-ref", "-d", ref]));
      git(repo, ["gc", "-q", "--prune=now"]);

      const back = await away.bringBackWorktree(deps, "full");
      assert.deepEqual(back, { ok: true, workspaceId: "full" });
      const again = row("full").cwd;
      assert.equal(git(again, ["rev-parse", "HEAD"]), head);
      assert.equal(git(again, ["branch", "--show-current"]), "feature/full");
      assert.equal(git(again, ["status", "--porcelain"]), status, "the same changes, still uncommitted");
      assert.equal(fs.readFileSync(path.join(again, "a.txt"), "utf8"), "edited\n");
      assert.equal(fs.readFileSync(path.join(again, ".env.local"), "utf8"), "FAKE_KEY=1\n");
      assert.ok(!fs.existsSync(path.join(again, "node_modules")), "installed packages are not kept");
      assert.deepEqual(await away.listPutAway(deps), []);
      await stays("full", again);
      drop("full");
    });

    await check("a worktree that is used, recent, or not an agent's stays, and so does every one with the setting off", async () => {
      const dir = worktree("busy");
      await stays("busy", dir, false);
      h.held.busy = true;
      await stays("busy", dir);
      h.held.busy = false;
      h.processes[dir] = [{ pid: 4242, name: "node" }];
      await stays("busy", dir);
      h.processes = {};
      h.state.activeWorkspaceId = "busy";
      await stays("busy", dir);
      h.state.activeWorkspaceId = "ws-repo";
      const later = h.now;
      h.now = Date.now() + 6 * DAY;
      await stays("busy", dir);
      h.now = later;
      drop("busy");
      await stays("mine", worktree("mine", { kind: "user" }));
      drop("mine");
    });

    await check("work that cannot be saved keeps its worktree, with nothing listed", async () => {
      const dir = worktree("large");
      fs.writeFileSync(path.join(dir, "large.bin"), Buffer.alloc(51 * 1024 * 1024));
      await stays("large", dir);
      fs.rmSync(path.join(dir, "large.bin"));
      // A list that cannot be read is never written over.
      fs.writeFileSync(path.join(home, "put-away-worktrees.json"), "{broken");
      await stays("large", dir);
      assert.equal(fs.readFileSync(path.join(home, "put-away-worktrees.json"), "utf8"), "{broken");
      fs.rmSync(path.join(home, "put-away-worktrees.json"));
      drop("large");
    });

    await check("changes are not put over newer commits on the branch, and stay saved", async () => {
      const dir = worktree("moved");
      fs.writeFileSync(path.join(dir, "a.txt"), "draft\n");
      assert.equal((await pass()).length, 1);
      const saved = git(repo, ["rev-parse", "refs/codara/put-away/moved"]);
      const newer = git(repo, ["commit-tree", "main^{tree}", "-p", "feature/moved", "-m", "newer"]);
      git(repo, ["update-ref", "refs/heads/feature/moved", newer]);
      const back = await away.bringBackWorktree(deps, "moved");
      assert.ok(back.ok && back.message.includes("refs/codara/put-away/moved"));
      assert.equal(git(row("moved").cwd, ["status", "--porcelain"]), "");
      assert.equal(git(repo, ["rev-parse", "refs/codara/put-away/moved"]), saved);
    });
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

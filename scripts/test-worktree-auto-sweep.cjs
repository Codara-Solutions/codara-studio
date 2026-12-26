// Main's own removal of agents' merged worktrees while the window is away
// (src/main/worktree-cleanup/auto-sweep.ts), driven through the real rail.ts
// against throwaway git repositories with a bare remote, an in-memory
// AppState and a fake home. What it must never take is most of this file.
//
//   node scripts/test-worktree-auto-sweep.cjs
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { mock } = require("node:test");

const ROOT = path.join(__dirname, "..");
const MINUTE = 60_000;

function git(cwd, args) {
  return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function commitFile(dir, name, content, message) {
  fs.writeFileSync(path.join(dir, name), content);
  git(dir, ["add", name]);
  git(dir, ["commit", "-q", "-m", message]);
}

let passed = 0;
async function check(name, fn) {
  await fn();
  passed += 1;
  console.log(`ok - ${name}`);
}

async function main() {
  const cacheDir = path.join(ROOT, "node_modules", ".cache");
  fs.mkdirSync(cacheDir, { recursive: true });
  const outfile = path.join(cacheDir, `spark-worktree-auto-sweep-${process.pid}.cjs`);
  await require("esbuild").build({
    stdin: {
      contents:
        'export * from "./src/main/worktree-cleanup/auto-sweep";\n' +
        'export { cleanUpRailWorkspace, railWorktreeOverview } from "./src/main/worktree-cleanup/rail";\n' +
        'export { createWorktreeAuditLog } from "./src/main/agent-worktrees";\n',
      resolveDir: ROOT,
      loader: "ts",
    },
    bundle: true,
    platform: "node",
    format: "cjs",
    outfile,
    alias: { "@shared": path.join(ROOT, "src", "shared") },
    external: ["electron", "ssh2", "cpu-features"],
    logLevel: "silent",
  });
  const mod = require(outfile);

  const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "codara-wt-sweep-")));
  const home = path.join(scratch, "home");
  const codaraHome = path.join(home, ".codarastudio");
  const managed = path.join(codaraHome, "worktrees", "repo-fake");
  const elsewhere = path.join(scratch, "elsewhere");
  fs.mkdirSync(managed, { recursive: true });
  fs.mkdirSync(elsewhere);
  const gitConfig = path.join(scratch, "gitconfig");
  fs.writeFileSync(gitConfig, "[user]\n\tname = Test\n\temail = test@example.com\n[init]\n\tdefaultBranch = main\n");
  process.env.GIT_CONFIG_GLOBAL = gitConfig;
  process.env.GIT_CONFIG_NOSYSTEM = "1";
  process.env.HOME = home;

  try {
    const makeRepo = (name) => {
      const origin = path.join(scratch, `${name}.git`);
      const repo = path.join(scratch, name);
      execFileSync("git", ["init", "-q", "--bare", "-b", "main", origin]);
      execFileSync("git", ["init", "-q", "-b", "main", repo]);
      commitFile(repo, "README.md", "# test\n", "init");
      git(repo, ["remote", "add", "origin", origin]);
      git(repo, ["push", "-q", "-u", "origin", "main"]);
      git(repo, ["remote", "set-head", "origin", "main"]);
      return repo;
    };
    const repo = makeRepo("repo");
    const other = makeRepo("other");

    const plain = (id, cwd) => ({ id, name: id, cwd, color: "#123456", workers: [] });
    const h = {};
    const reset = () => {
      Object.assign(h, {
        state: {
          workspaces: [plain("ws-repo", repo), plain("ws-other", other)],
          activeWorkspaceId: "ws-repo",
          workspaceRailOrder: ["ws-repo", "ws-other"],
        },
        enabled: true,
        online: true,
        held: {},
        processes: {},
        servers: {},
        merged: [],
        reads: [],
        asked: [],
        told: [],
        failRead: null,
        // An hour ahead, so everything made here reads as quiet.
        now: Date.now() + 60 * MINUTE,
      });
    };
    reset();

    const railDeps = {
      loadState: async () => structuredClone(h.state),
      updateState: async (mutator) => (h.state = await mutator(structuredClone(h.state))),
      publishState: () => undefined,
      invalidateGitCache: () => undefined,
      listRuns: async () => [],
      sessionCwd: () => null,
      sessionsUnderCwd: () => [],
      listRendererTerminals: async () => [],
      workspaceHeld: async (id) => (id in h.held ? h.held[id] : false),
      processesUnderCwds: async (dirs) => new Map(dirs.map((dir) => [dir, h.processes[dir] ?? []])),
      runningServers: (id) => h.servers[id] ?? 0,
      pullRequests: async () => ({ open: [], merged: h.merged }),
      regenerableIgnored: async () => [],
      appPaths: () => [path.join(scratch, "app-not-here")],
      isProtectedPath: () => false,
      audit: mod.createWorktreeAuditLog(path.join(scratch, "audit.jsonl")),
      now: () => new Date(h.now),
    };
    const autoRemoveMerged = () => ({ enabled: h.enabled, minUptimeMs: 0 });
    const sweepDeps = {
      enabled: async () => h.enabled,
      online: () => h.online,
      codaraHome: () => codaraHome,
      loadState: railDeps.loadState,
      overview: async (projects) => {
        h.reads.push(...projects);
        if (projects.includes(h.failRead)) throw new Error("unreadable");
        return mod.railWorktreeOverview(railDeps, { external: false, autoRemoveMerged: autoRemoveMerged(), projects });
      },
      held: async (id) => railDeps.workspaceHeld(id),
      cleanUp: (id) => {
        h.asked.push(id);
        return mod.cleanUpRailWorkspace(railDeps, { workspaceId: id, mode: "auto-merged" }, { autoRemoveMerged: autoRemoveMerged() });
      },
      onRemoved: (results) => h.told.push(results.map((result) => result.workspaceName)),
      now: () => h.now,
    };

    const worktree = (id, { root = managed, source = repo, merge = true, ...extra } = {}) => {
      const branch = `feature/${id}`;
      const dir = path.join(root, id);
      git(source, ["worktree", "add", "-q", dir, "-b", branch]);
      h.state.workspaces.push({
        ...plain(id, dir),
        copyBranch: {
          repoCwd: source,
          branch,
          baseBranch: "main",
          city: id,
          mode: "fork",
          createdAt: new Date(Date.now() - MINUTE).toISOString(),
          createdBy: { kind: "agent", client: "claude-code" },
          ...extra,
        },
      });
      h.state.workspaceRailOrder.push(id);
      commitFile(dir, `${id}.txt`, `${id}\n`, `${id} work`);
      if (merge) {
        git(source, ["merge", "-q", "--no-ff", "-m", `merge ${branch}`, branch]);
        git(source, ["push", "-q", "origin", "main"]);
      }
      return { id, dir, branch, source };
    };
    const branchExists = (entry) => git(entry.source, ["branch", "--list", entry.branch]) !== "";
    const gone = (entry) => {
      assert.equal(fs.existsSync(entry.dir), false, `${entry.id}: the folder goes`);
      assert.equal(h.state.workspaces.some((row) => row.id === entry.id), false, `${entry.id}: the row goes`);
      assert.equal(branchExists(entry), false, `${entry.id}: the branch goes`);
    };
    const stays = (entry) => {
      assert.equal(fs.existsSync(path.join(entry.dir, `${entry.id}.txt`)), true, `${entry.id}: the folder stays`);
      assert.equal(h.state.workspaces.some((row) => row.id === entry.id), true, `${entry.id}: the row stays`);
      assert.equal(branchExists(entry), true, `${entry.id}: the branch stays`);
    };
    const sweeper = () => mod.createAutoSweep(sweepDeps);

    await check("agents' merged worktrees go with no window asking, in every repository, told once per pass", async () => {
      reset();
      const one = worktree("one");
      const two = worktree("two");
      const far = worktree("far", { source: other });
      const auto = sweeper();
      await auto.sweep();
      for (const entry of [one, two, far]) gone(entry);
      assert.deepEqual(h.told, [["one", "two", "far"]]);
      assert.match(git(repo, ["for-each-ref", "refs/codara/removed-worktrees"]), /one/, "its last commit stays recoverable");
      h.reads = [];
      await auto.sweep();
      assert.deepEqual(h.reads, [], "with no agent worktree left, no repository is read");
      assert.equal(h.told.length, 1);
    });

    await check("a squash merged on GitHub goes on its pull request, with nothing fetched", async () => {
      reset();
      const entry = worktree("squashed", { merge: false });
      git(entry.dir, ["push", "-q", "-u", "origin", entry.branch]);
      const auto = sweeper();
      await auto.sweep();
      stays(entry);
      h.merged = [
        { number: 7, url: "https://example.invalid/7", headRefName: entry.branch, headRefOid: git(entry.dir, ["rev-parse", "HEAD"]), baseRefName: "main", isCrossRepository: false },
      ];
      await auto.sweep();
      gone(entry);
    });

    await check("a worktree the user made, one outside Codara's folder, a checkout and an imported pull request are never asked about", async () => {
      reset();
      const linked = path.join(managed, "linked");
      const entries = [
        worktree("by-user", { createdBy: { kind: "user" } }),
        worktree("by-nobody", { createdBy: undefined }),
        worktree("outside", { root: elsewhere }),
        worktree("checkout", { mode: "checkout" }),
        worktree("imported", { pullRequestCode: "untrusted" }),
      ];
      const behindLink = worktree("behind-link", { root: elsewhere });
      fs.symlinkSync(behindLink.dir, linked);
      h.state.workspaces.find((row) => row.id === behindLink.id).cwd = linked;
      await sweeper().sweep();
      for (const entry of [...entries, behindLink]) stays(entry);
      assert.deepEqual(h.asked, []);
      assert.deepEqual(h.told, []);
    });

    await check("unmerged, dirty, busy, serving, on screen, held or unanswered: all stay", async () => {
      reset();
      const unmerged = worktree("unmerged", { merge: false });
      const dirty = worktree("dirty");
      fs.writeFileSync(path.join(dirty.dir, "notes.txt"), "not committed\n");
      const busy = worktree("busy");
      h.processes[busy.dir] = [{ pid: 4242, name: "node", cwd: busy.dir }];
      const serving = worktree("serving");
      h.servers[serving.id] = 1;
      const held = worktree("held");
      h.held[held.id] = true;
      const silent = worktree("silent");
      h.held[silent.id] = null;
      const shown = worktree("shown");
      h.state.activeWorkspaceId = shown.id;
      await sweeper().sweep();
      for (const entry of [unmerged, dirty, busy, serving, held, silent, shown]) stays(entry);
      assert.deepEqual(h.asked.sort(), ["busy", "dirty", "serving"], "the others never reach the removal");
      assert.deepEqual(h.told, []);
    });

    await check("just used stays; it goes once it has been quiet", async () => {
      reset();
      const entry = worktree("fresh");
      const auto = sweeper();
      h.now = Date.now() + 5 * MINUTE;
      await auto.sweep();
      stays(entry);
      h.now = Date.now() + 45 * MINUTE;
      await auto.sweep();
      gone(entry);
    });

    await check("the user's setting and a missing network stop it, also halfway through a pass", async () => {
      reset();
      const first = worktree("first");
      const second = worktree("second");
      const auto = sweeper();
      h.enabled = false;
      await auto.sweep();
      h.enabled = true;
      h.online = false;
      await auto.sweep();
      assert.deepEqual(h.reads, []);
      h.online = true;
      const cleanUp = sweepDeps.cleanUp;
      sweepDeps.cleanUp = async (id) => {
        const result = await cleanUp(id);
        h.enabled = false;
        return result;
      };
      try {
        await auto.sweep();
      } finally {
        sweepDeps.cleanUp = cleanUp;
      }
      gone(first);
      stays(second);
      assert.deepEqual(h.told, [["first"]], "what went before is still told");
    });

    await check("a held worktree goes on the next pass after its tab closes; a refused one is asked about less and less", async () => {
      reset();
      const held = worktree("tabbed");
      const dirty = worktree("draft");
      const draft = path.join(dirty.dir, "unsaved.txt");
      fs.writeFileSync(draft, "not committed\n");
      h.held[held.id] = true;
      const auto = sweeper();
      await auto.sweep();
      h.held[held.id] = false;
      await auto.sweep();
      gone(held);
      const asks = () => h.asked.filter((id) => id === dirty.id).length;
      assert.equal(asks(), 1, "not again right after a refusal");
      h.now += 15 * MINUTE;
      await auto.sweep();
      assert.equal(asks(), 2);
      h.now += 15 * MINUTE;
      await auto.sweep();
      assert.equal(asks(), 2, "the wait doubled");
      h.now += 15 * MINUTE;
      fs.rmSync(draft);
      await auto.sweep();
      gone(dirty);
    });

    await check("one repository that cannot be read does not hold the others, and overlapping passes are one", async () => {
      reset();
      const near = worktree("near");
      const away = worktree("away", { source: other });
      h.failRead = repo;
      const auto = sweeper();
      const [a, b] = await Promise.all([auto.sweep(), auto.sweep()]);
      assert.equal(a, b);
      stays(near);
      gone(away);
      assert.deepEqual(h.asked, ["away"]);
      assert.deepEqual(h.told, [["away"]]);
    });

    await check("the clock waits for the start to settle, never overlaps, outlives a failure and stops", async () => {
      reset();
      const settle = async () => {
        for (let i = 0; i < 20; i += 1) await Promise.resolve();
      };
      mock.timers.enable({ apis: ["setTimeout"] });
      try {
        let passes = 0;
        const lines = [];
        const stop = mod.startAutoSweep(
          {
            ...sweepDeps,
            enabled: async () => {
              passes += 1;
              if (passes === 1) throw new Error("settings unreadable");
              return false;
            },
          },
          (line) => lines.push(line),
        );
        mock.timers.tick(4 * MINUTE);
        await settle();
        assert.equal(passes, 0);
        mock.timers.tick(MINUTE);
        await settle();
        assert.equal(passes, 1);
        assert.match(lines[0], /settings unreadable/);
        mock.timers.tick(15 * MINUTE);
        await settle();
        assert.equal(passes, 2);
        stop();
        mock.timers.tick(60 * MINUTE);
        await settle();
        assert.equal(passes, 2);
      } finally {
        mock.timers.reset();
      }
    });
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
    fs.rmSync(outfile, { force: true });
  }
  console.log(`\n${passed} passed`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

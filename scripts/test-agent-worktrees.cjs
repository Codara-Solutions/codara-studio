// test-runner: timeout=600 (about 130 s alone on a macOS CI runner, where every
// in-use scan runs lsof; more beside other suites)
// Integration test for src/main/agent-worktrees.ts, the policy behind the
// worktree.* agent-socket methods and the codara_worktree_* MCP tools. The
// module takes every app dependency as an argument, so it is bundled with
// esbuild (like test-worktrees.cjs) and driven against throwaway git
// repositories with an in-memory AppState, fake runs, panes and GitHub.
const assert = require("node:assert/strict");
const { execFileSync, spawn } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const leaveAside = (repoDir, dir, aside, how = "git") => {
  // As a removal Studio stopped in the middle leaves it: moved, and noted
  // in the repository's git folder.
  if (how === "git") execFileSync("git", ["-C", repoDir, "worktree", "move", dir, aside]);
  else require("node:fs").renameSync(dir, aside);
  const common = path.resolve(repoDir, execFileSync("git", ["-C", repoDir, "rev-parse", "--git-common-dir"], { encoding: "utf8" }).trim());
  const notes = path.join(common, "codara-aside");
  require("node:fs").mkdirSync(notes, { recursive: true });
  const name = `${require("node:crypto").createHash("sha256").update(path.resolve(aside)).digest("hex").slice(0, 24)}.json`;
  require("node:fs").writeFileSync(path.join(notes, name), JSON.stringify({ original: path.resolve(dir), aside }));
};

function git(cwd, args) {
  return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function commitFile(cwd, name, content, message) {
  fs.mkdirSync(path.dirname(path.join(cwd, name)), { recursive: true });
  fs.writeFileSync(path.join(cwd, name), content);
  git(cwd, ["add", name]);
  git(cwd, ["commit", "-q", "-m", message]);
  return git(cwd, ["rev-parse", "HEAD"]);
}

function refExists(cwd, ref) {
  try {
    git(cwd, ["rev-parse", "--verify", "--quiet", ref]);
    return true;
  } catch {
    return false;
  }
}

async function main() {
  const esbuild = require("esbuild");
  const cacheDir = path.join(__dirname, "..", "node_modules", ".cache");
  fs.mkdirSync(cacheDir, { recursive: true });
  const outFile = path.join(cacheDir, `spark-agent-worktrees-${process.pid}.cjs`);
  await esbuild.build({
    entryPoints: [path.join(__dirname, "..", "src", "main", "agent-worktrees.ts")],
    bundle: true,
    platform: "node",
    format: "cjs",
    outfile: outFile,
    alias: { "@shared": path.join(__dirname, "..", "src", "shared") },
    external: ["electron", "ssh2", "cpu-features"],
    logLevel: "silent",
  });
  const branchesOut = path.join(cacheDir, `spark-agent-worktrees-branches-${process.pid}.cjs`);
  await esbuild.build({
    entryPoints: [path.join(__dirname, "..", "src", "main", "git-branches.ts")],
    bundle: true,
    platform: "node",
    format: "cjs",
    outfile: branchesOut,
    alias: { "@shared": path.join(__dirname, "..", "src", "shared") },
    external: ["electron", "ssh2", "cpu-features"],
    logLevel: "silent",
  });
  const aw = require(outFile);
  const branches = require(branchesOut);

  const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "codara-agent-wt-")));
  // A fake home and git config: nothing here reads or writes the user's own.
  const home = path.join(scratch, "home");
  fs.mkdirSync(home, { recursive: true });
  const gitConfig = path.join(scratch, "gitconfig");
  fs.writeFileSync(gitConfig, "[user]\n\tname = Test\n\temail = test@example.com\n[init]\n\tdefaultBranch = main\n");
  process.env.GIT_CONFIG_GLOBAL = gitConfig;
  process.env.GIT_CONFIG_NOSYSTEM = "1";
  process.env.HOME = home;

  const children = [];
  try {
    const origin = path.join(scratch, "origin.git");
    const repo = path.join(scratch, "repo");
    execFileSync("git", ["init", "-q", "--bare", "-b", "main", origin]);
    execFileSync("git", ["init", "-q", "-b", "main", repo]);
    commitFile(repo, ".gitignore", "node_modules/\n.env.local\ndist/\n", "ignore");
    commitFile(repo, "README.md", "# test\n", "init");
    git(repo, ["remote", "add", "origin", origin]);
    git(repo, ["push", "-q", "-u", "origin", "main"]);
    git(repo, ["remote", "set-head", "origin", "main"]);

    const auditFile = path.join(home, "logs", "worktree-audit.jsonl");
    let ids = 0;
    const h = {
      state: {
        workspaces: [{ id: "ws-repo", name: "repo", cwd: repo, color: "#123456", workers: [] }],
        workspaceRailOrder: ["ws-repo"],
        activeWorkspaceId: "ws-repo",
      },
      prefs: { agentWorktreesEnabled: true, agentsMayRemoveUserWorktrees: false, agentWorktreeRegenerableIgnoredByRepo: {} },
      runs: new Map(),
      paneWorkspace: { "pane-1": "ws-repo" },
      sessionCwds: {},
      sessionsUnder: () => [],
      terminals: [],
      processes: [],
      pulls: [],
      events: [],
      published: 0,
      now: new Date("2026-10-12T10:00:00Z"),
      afterVerify: null,
      held: () => false,
      heldAsked: [],
    };
    const deps = {
      loadState: async () => structuredClone(h.state),
      updateState: async (mutator) => {
        h.state = await mutator(structuredClone(h.state));
        return h.state;
      },
      loadPreferences: async () => h.prefs,
      publishState: () => {
        h.published += 1;
      },
      invalidateGitCache: () => {},
      getRun: async (id) => h.runs.get(id) ?? null,
      listRuns: async () => [...h.runs.values()],
      paneWorkspaceId: async (paneId) => h.paneWorkspace[paneId] ?? null,
      sessionCwd: (paneId) => h.sessionCwds[paneId] ?? null,
      sessionsUnderCwd: (dir) => h.sessionsUnder(dir),
      listRendererTerminals: async () => h.terminals,
      workspaceHeld: async (workspaceId, paths) => {
        h.heldAsked.push({ workspaceId, paths });
        return h.held(workspaceId, paths);
      },
      processesUnderCwd: async () => h.processes,
      github: {
        listPullRequestsForHead: async () => {
          if (h.pullsError) throw h.pullsError;
          return h.pulls;
        },
        listMergedPullRequests: async () => h.pulls,
        listPullRequestsForCommit: async () => {
          if (h.pullsError) throw h.pullsError;
          return h.commitPulls ?? [];
        },
      },
      sendAgentEvent: (event) => h.events.push(event),
      audit: aw.createWorktreeAuditLog(auditFile),
      worktreesRoot: (repoCwd) => path.join(home, "worktrees", path.basename(repoCwd)),
      now: () => h.now,
      randomId: () => (++ids).toString(16).padStart(8, "a"),
      afterVerify: async () => {
        if (h.afterVerify) await h.afterVerify();
      },
      pretrustClaude: async (cwd, workspaces) => {
        h.pretrusted.push({ cwd, workspaceIds: workspaces.map((workspace) => workspace.id) });
      },
    };
    h.pretrusted = [];
    const terminalAgent = { role: "studio", client: "claude-code", paneId: "pane-1" };
    const workspaceOf = (id) => h.state.workspaces.find((workspace) => workspace.id === id);

    // ── Create ─────────────────────────────────────────────────────────────
    const created = await aw.createAgentWorktree(terminalAgent, { purpose: "Fix the login bug" }, deps);
    assert.equal(created.ok, true, JSON.stringify(created));
    assert.equal(created.created, true);
    assert.match(created.branch, /^agent\/fix-the-login-bug-[0-9a-f]{4}$/);
    assert.equal(created.base, "origin/main");
    assert.ok(fs.existsSync(path.join(created.path, "README.md")), "the worktree is checked out");
    assert.equal(path.dirname(created.path), deps.worktreesRoot(repo), "it sits directly under the managed root");
    assert.equal(created.sourceWorkspaceId, "ws-repo");
    assert.match(created.next, /codara_worktree_remove/);
    const createdWorkspace = workspaceOf(created.workspaceId);
    assert.deepEqual(createdWorkspace.copyBranch.createdBy, {
      kind: "agent",
      client: "claude-code",
      paneId: "pane-1",
      purpose: "Fix the login bug",
      fromWorkspaceId: "ws-repo",
      fromWorkspaceName: h.state.workspaces.find((workspace) => workspace.id === "ws-repo").name,
    });
    assert.deepEqual(h.state.workspaceRailOrder, ["ws-repo", created.workspaceId], "nested after its source");
    assert.equal(h.events.at(-1).kind, "created");
    assert.equal(h.published, 1, "the renderer hears about the new workspace once");
    assert.equal(h.state.activeWorkspaceId, "ws-repo", "creating a worktree does not take focus");
    assert.equal(created.setupCommand, null);

    const again = await aw.createAgentWorktree(terminalAgent, { branch: created.branch }, deps);
    assert.equal(again.ok, true);
    assert.equal(again.created, false, "repeating a branch returns its worktree");
    assert.equal(again.workspaceId, created.workspaceId);

    for (const [branch, code] of [
      ["main", "WORKTREE_RESERVED_BRANCH"],
      ["HEAD", "WORKTREE_RESERVED_BRANCH"],
      ["codara/pr/12", "WORKTREE_RESERVED_BRANCH"],
      ["sandbox-2", "WORKTREE_RESERVED_BRANCH"],
      ["-rf", "WORKTREE_INVALID_BRANCH"],
      ["a..b", "WORKTREE_INVALID_BRANCH"],
      ["x@{1}", "WORKTREE_INVALID_BRANCH"],
    ]) {
      const refused = await aw.createAgentWorktree(terminalAgent, { branch }, deps);
      assert.equal(refused.ok, false);
      assert.equal(refused.code, code, `${branch}: ${JSON.stringify(refused)}`);
    }
    git(repo, ["branch", "existing-topic"]);
    assert.equal((await aw.createAgentWorktree(terminalAgent, { branch: "existing-topic" }, deps)).code, "WORKTREE_BRANCH_EXISTS");
    assert.equal((await aw.createAgentWorktree(terminalAgent, { branch: "nope", checkout: true }, deps)).code, "WORKTREE_BRANCH_NOT_FOUND");
    assert.equal((await aw.createAgentWorktree(terminalAgent, { branch: "x1", base: "no-such-ref" }, deps)).code, "WORKTREE_BASE_NOT_FOUND");
    const checkedOut = await aw.createAgentWorktree(terminalAgent, { branch: "existing-topic", checkout: true }, deps);
    assert.equal(checkedOut.ok, true, JSON.stringify(checkedOut));
    assert.equal(checkedOut.mode, "checkout");
    assert.equal((await aw.createAgentWorktree(terminalAgent, { branch: "main", checkout: true }, deps)).code, "WORKTREE_RESERVED_BRANCH");

    // ── Claude folder trust ────────────────────────────────────────────────
    // A new worktree is trusted for Claude Code once it is saved, with the
    // state that lists it; one that starts from pull-request code never is,
    // and is marked so no later launch trusts it either.
    assert.deepEqual(h.pretrusted.map((entry) => entry.cwd), [created.path, checkedOut.path]);
    assert.ok(h.pretrusted[0].workspaceIds.includes(created.workspaceId), "the list already holds the new worktree");
    assert.equal(createdWorkspace.copyBranch.pullRequestCode, undefined);
    h.pretrusted.length = 0;
    const main = git(repo, ["rev-parse", "main"]);
    git(repo, ["checkout", "-q", "--detach"]);
    const prCommit = commitFile(repo, "pr.txt", "from a fork\n", "pull request change");
    git(repo, ["checkout", "-q", "main"]);
    git(repo, ["update-ref", "refs/codara/pr-import/abcd/tx1", prCommit]);
    git(repo, ["branch", "codara/pr/abcd/7/fix", prCommit]);
    const prMade = [];
    for (const [branch, base] of [
      ["agent/pr-ref", "refs/codara/pr-import/abcd/tx1"],
      ["agent/pr-branch", "codara/pr/abcd/7/fix"],
      ["agent/pr-sha", prCommit],
    ]) {
      const made = await aw.createAgentWorktree(terminalAgent, { branch, base }, deps);
      assert.equal(made.ok, true, `${base}: ${JSON.stringify(made)}`);
      assert.equal(workspaceOf(made.workspaceId).copyBranch.pullRequestCode, true, `${base} is pull-request code`);
      prMade.push(made);
    }
    assert.deepEqual(h.pretrusted, [], "pull-request code is never trusted");
    const fromMain = await aw.createAgentWorktree(terminalAgent, { branch: "agent/from-main-sha", base: main }, deps);
    assert.equal(workspaceOf(fromMain.workspaceId).copyBranch.pullRequestCode, undefined, "a commit on main is not");
    assert.deepEqual(h.pretrusted.map((entry) => entry.cwd), [fromMain.path]);
    // Made from a pull-request workspace, even from a commit main has.
    h.state.workspaces.push({
      id: "ws-pr", name: "pr", cwd: prMade[1].path, color: "#000000", workers: [],
      copyBranch: { repoCwd: repo, branch: "agent/pr-branch", city: "pr", mode: "fork", createdAt: h.now.toISOString(),
        origin: { kind: "github-pull-request" } },
    });
    h.paneWorkspace["pane-pr"] = "ws-pr";
    const fromPr = await aw.createAgentWorktree({ role: "studio", client: "claude-code", paneId: "pane-pr" }, { branch: "agent/from-pr", base: main }, deps);
    assert.equal(fromPr.ok, true, JSON.stringify(fromPr));
    assert.equal(workspaceOf(fromPr.workspaceId).copyBranch.pullRequestCode, true);
    assert.deepEqual(h.pretrusted.map((entry) => entry.cwd), [fromMain.path]);
    assert.equal(await aw.startsFromPullRequestCode({ repoCwd: repo, workspaces: [], names: [], commit: "f".repeat(40) }), true, "an unknown commit counts as pull-request code");
    // A plainly named branch or tag on a pull request's commit does not make
    // it trusted, as a base or checked out.
    git(repo, ["branch", "innocent", "codara/pr/abcd/7/fix"]);
    git(repo, ["tag", "innocent-tag", "refs/codara/pr-import/abcd/tx1"]);
    const laundered = await aw.createAgentWorktree(terminalAgent, { branch: "agent/laundered", base: prCommit }, deps);
    assert.equal(laundered.ok, true, JSON.stringify(laundered));
    assert.equal(workspaceOf(laundered.workspaceId).copyBranch.pullRequestCode, true, "a raw sha on a renamed branch");
    const fromTag = await aw.createAgentWorktree(terminalAgent, { branch: "agent/from-tag", base: "innocent-tag" }, deps);
    assert.equal(workspaceOf(fromTag.workspaceId).copyBranch.pullRequestCode, true, "a tag on the commit");
    const checkedOutPr = await aw.createAgentWorktree(terminalAgent, { branch: "innocent", checkout: true }, deps);
    assert.equal(checkedOutPr.ok, true, JSON.stringify(checkedOutPr));
    assert.equal(workspaceOf(checkedOutPr.workspaceId).copyBranch.pullRequestCode, true, "a checked-out branch is checked by its commit");
    assert.deepEqual(h.pretrusted.map((entry) => entry.cwd), [fromMain.path]);
    // Once main has the commit, it is the repository's own.
    git(repo, ["update-ref", "refs/heads/main", prCommit, main]);
    assert.equal(await aw.startsFromPullRequestCode({ repoCwd: repo, workspaces: [], names: [], commit: prCommit }), false);
    git(repo, ["update-ref", "refs/heads/main", main, prCommit]);
    git(repo, ["reset", "-q", "--hard", main]);
    for (const made of [laundered, fromTag]) {
      git(repo, ["worktree", "remove", "--force", made.path]);
      git(repo, ["branch", "-D", made.branch]);
    }
    git(repo, ["worktree", "remove", "--force", checkedOutPr.path]);
    git(repo, ["branch", "-D", "innocent"]);
    git(repo, ["tag", "-d", "innocent-tag"]);
    const launderedIds = new Set([laundered, fromTag, checkedOutPr].map((made) => made.workspaceId));
    h.state.workspaces = h.state.workspaces.filter((workspace) => !launderedIds.has(workspace.id));
    h.state.workspaceRailOrder = h.state.workspaceRailOrder.filter((id) => !launderedIds.has(id));
    for (const made of [...prMade, fromMain, fromPr]) {
      git(repo, ["worktree", "remove", "--force", made.path]);
      git(repo, ["branch", "-D", made.branch]);
    }
    const cleaned = new Set([...prMade, fromMain, fromPr].map((made) => made.workspaceId).concat("ws-pr"));
    h.state.workspaces = h.state.workspaces.filter((workspace) => !cleaned.has(workspace.id));
    h.state.workspaceRailOrder = h.state.workspaceRailOrder.filter((id) => !cleaned.has(id));
    git(repo, ["update-ref", "-d", "refs/codara/pr-import/abcd/tx1"]);
    git(repo, ["branch", "-D", "codara/pr/abcd/7/fix"]);
    h.pretrusted.length = 0;

    // ── In another workspace ───────────────────────────────────────────────
    // A coordinator in a plain folder, once the user allowed it into the
    // repository's workspace (terminal.create's worktree option), makes the
    // worktree there; the workspace never comes from the tool JSON.
    const notes = path.join(scratch, "notes");
    fs.mkdirSync(notes, { recursive: true });
    h.state.workspaces.push({ id: "ws-notes", name: "notes", cwd: notes, color: "#654321", workers: [] });
    h.paneWorkspace["pane-coord"] = "ws-notes";
    const coordinator = { role: "studio", client: "claude-code", paneId: "pane-coord" };
    assert.equal((await aw.createAgentWorktree(coordinator, { branch: "agent/from-notes" }, deps)).code, "WORKTREE_NOT_A_REPO");
    const elsewhere = await aw.createAgentWorktree(
      { ...coordinator, workspaceId: "ws-repo", origin: { workspaceId: "ws-notes", workspaceName: "notes" } },
      { branch: "agent/from-notes" },
      deps,
    );
    assert.equal(elsewhere.ok, true, JSON.stringify(elsewhere));
    assert.equal(elsewhere.sourceWorkspaceId, "ws-repo");
    assert.equal(workspaceOf(elsewhere.workspaceId).copyBranch.repoCwd, repo);
    assert.equal(workspaceOf(elsewhere.workspaceId).copyBranch.createdBy.paneId, "pane-coord");
    // The worktree says who works in it: the workspace the agent called from.
    assert.equal(workspaceOf(elsewhere.workspaceId).copyBranch.createdBy.fromWorkspaceId, "ws-notes");
    assert.equal(workspaceOf(elsewhere.workspaceId).copyBranch.createdBy.fromWorkspaceName, "notes");
    assert.equal((await aw.createAgentWorktree({ ...coordinator, workspaceId: "ws-gone" }, {}, deps)).code, "WORKTREE_NO_WORKSPACE");

    // Its maker finds it again from the plain folder: by workspaceId for
    // setup and remove, and in list under elsewhere. Another agent there
    // does not.
    h.paneWorkspace["pane-other"] = "ws-notes";
    const bystander = { role: "studio", client: "codex", paneId: "pane-other" };
    const setupFromNotes = await aw.getAgentWorktreeSetup(coordinator, { workspaceId: elsewhere.workspaceId }, deps);
    assert.equal(setupFromNotes.ok, true, JSON.stringify(setupFromNotes));
    const dryRemove = await aw.removeAgentWorktree(coordinator, { workspaceId: elsewhere.workspaceId, dryRun: true }, deps);
    assert.equal(dryRemove.ok, true, JSON.stringify(dryRemove));
    assert.equal(dryRemove.wouldRemove, true, JSON.stringify(dryRemove));
    assert.equal((await aw.removeAgentWorktree(bystander, { workspaceId: elsewhere.workspaceId, dryRun: true }, deps)).ok, false);
    // By path too: the worktree names its repository, not the plain folder.
    const dryRemoveByPath = await aw.removeAgentWorktree(coordinator, { path: elsewhere.path, dryRun: true }, deps);
    assert.equal(dryRemoveByPath.ok, true, JSON.stringify(dryRemoveByPath));
    assert.equal(dryRemoveByPath.wouldRemove, true, JSON.stringify(dryRemoveByPath));
    assert.equal(dryRemoveByPath.workspaceId, elsewhere.workspaceId);
    const setupByPath = await aw.getAgentWorktreeSetup(coordinator, { path: elsewhere.path }, deps);
    assert.equal(setupByPath.ok, true, JSON.stringify(setupByPath));
    assert.equal((await aw.removeAgentWorktree(bystander, { path: elsewhere.path, dryRun: true }, deps)).ok, false);
    // Another agent the user allowed into the repository's workspace
    // (codara_worktree_remove's workspace) reaches it as any agent there does.
    const allowedBystander = { ...bystander, workspaceId: "ws-repo", origin: { workspaceId: "ws-notes", workspaceName: "notes" } };
    const allowedDry = await aw.removeAgentWorktree(allowedBystander, { path: elsewhere.path, dryRun: true }, deps);
    assert.equal(allowedDry.wouldRemove, true, JSON.stringify(allowedDry));
    assert.equal(allowedDry.isCaller, undefined, "the caller runs in notes, not in the worktree");
    // Named by its own workspace, the caller still runs in notes, not inside it.
    const viaOwnRow = await aw.removeAgentWorktree(
      { ...bystander, workspaceId: elsewhere.workspaceId, origin: { workspaceId: "ws-notes", workspaceName: "notes" } },
      { workspaceId: elsewhere.workspaceId, dryRun: true },
      deps,
    );
    assert.equal(viaOwnRow.wouldRemove, true, JSON.stringify(viaOwnRow));

    // A workspace that is a folder of repositories: the folder named in
    // workspace picks one of them; a folder outside it is refused.
    const clients = path.join(scratch, "clients");
    const clientRepo = path.join(clients, "client-api");
    fs.mkdirSync(clients, { recursive: true });
    execFileSync("git", ["init", "-q", "-b", "main", clientRepo]);
    commitFile(clientRepo, "README.md", "# client\n", "init");
    h.state.workspaces.push({ id: "ws-clients", name: "clients", cwd: clients, color: "#abcdef", workers: [] });
    h.paneWorkspace["pane-client"] = "ws-clients";
    const clientAgent = { role: "studio", client: "claude-code", paneId: "pane-client" };
    const plainFolder = await aw.createAgentWorktree(clientAgent, { branch: "agent/client" }, deps);
    assert.equal(plainFolder.code, "WORKTREE_NOT_A_REPO");
    assert.match(plainFolder.hint, /pass workspace/);
    const inClient = await aw.createAgentWorktree({ ...clientAgent, repoFolder: clientRepo }, { branch: "agent/client" }, deps);
    assert.equal(inClient.ok, true, JSON.stringify(inClient));
    assert.equal(workspaceOf(inClient.workspaceId).copyBranch.repoCwd, clientRepo);
    assert.equal(
      (await aw.createAgentWorktree({ ...clientAgent, repoFolder: repo }, { branch: "agent/escape" }, deps)).code,
      "WORKTREE_FORBIDDEN",
      "a folder outside the caller's workspace is not a way into another repository",
    );
    // base HEAD is the named repository's HEAD, not the enclosing folder's.
    const clientHead = commitFile(clientRepo, "CHANGELOG.md", "one\n", "work on main");
    const fromHead = await aw.createAgentWorktree(
      { ...clientAgent, repoFolder: clientRepo },
      { branch: "agent/client-head", base: "HEAD" },
      deps,
    );
    assert.equal(fromHead.ok, true, JSON.stringify(fromHead));
    assert.equal(git(fromHead.path, ["rev-parse", "HEAD"]), clientHead);
    // A folder inside a managed worktree's checkout names that worktree's
    // repository: an allowed agent reaches it as from the worktree's row.
    const inWorktree = path.join(fromHead.path, "docs");
    fs.mkdirSync(inWorktree);
    const viaSubfolder = await aw.removeAgentWorktree(
      { ...bystander, workspaceId: fromHead.workspaceId, repoFolder: inWorktree, origin: { workspaceId: "ws-notes", workspaceName: "notes" } },
      { path: fromHead.path, dryRun: true },
      deps,
    );
    assert.equal(viaSubfolder.ok, true, JSON.stringify(viaSubfolder));
    assert.equal(viaSubfolder.workspaceId, fromHead.workspaceId);
    fs.rmdirSync(inWorktree);
    assert.equal((await aw.removeAgentWorktree(clientAgent, { path: fromHead.path }, deps)).removed, true);
    const clientRemoved = await aw.removeAgentWorktree(clientAgent, { path: inClient.path }, deps);
    assert.equal(clientRemoved.removed, true, JSON.stringify(clientRemoved));
    assert.equal(fs.existsSync(inClient.path), false);
    const listedFromNotes = await aw.listAgentWorktrees(coordinator, {}, deps);
    assert.equal(listedFromNotes.ok, true, JSON.stringify(listedFromNotes));
    assert.deepEqual(
      listedFromNotes.elsewhere.map((item) => [item.workspaceId, item.branch, item.repoCwd]),
      [[elsewhere.workspaceId, "agent/from-notes", repo]],
    );
    assert.equal((await aw.listAgentWorktrees(bystander, {}, deps)).code, "WORKTREE_NOT_A_REPO");
    assert.equal(
      (await aw.listAgentWorktrees(terminalAgent, {}, deps)).elsewhere,
      undefined,
      "a worktree in the caller's own repository is listed only once, under worktrees",
    );

    // terminal.create's worktree: never waits for setup (its call has 60 s,
    // part of it spent on the approval card), never opens in a checkout
    // another agent made, and goes again when the terminal does not open.
    const waits = [];
    const setupStatus = { id: "setup-1", state: "running", waitForSetup: true };
    const withSetup = {
      ...deps,
      worktreeSetup: {
        start: async () => setupStatus,
        whenPrepared: async () => setupStatus,
        waitFor: async (id, ms) => {
          waits.push(ms);
          return { ...setupStatus, state: "succeeded" };
        },
        get: async () => null,
        tail: async () => "",
        summary: (status) => ({ state: status.state }),
      },
    };
    const forTerminal = await aw.createTerminalWorktree({ ...coordinator, workspaceId: "ws-repo" }, { branch: "agent/term" }, withSetup);
    assert.equal(forTerminal.ok, true, JSON.stringify(forTerminal));
    assert.deepEqual(waits, [], "the setup runs on while the terminal opens");
    assert.equal(forTerminal.setup.state, "running");
    const reused = await aw.createTerminalWorktree({ ...coordinator, workspaceId: "ws-repo" }, { branch: "agent/term" }, deps);
    assert.equal(reused.ok, true, "its maker may open another terminal in it");
    assert.equal(reused.created, false);
    const taken = await aw.createTerminalWorktree({ ...bystander, workspaceId: "ws-repo" }, { branch: "agent/term" }, deps);
    assert.equal(taken.code, "WORKTREE_NOT_YOURS", JSON.stringify(taken));
    assert.ok(
      fs.readFileSync(auditFile, "utf8").trim().split("\n").map((entry) => JSON.parse(entry))
        .some((entry) => entry.outcome === "refused" && entry.code === "WORKTREE_NOT_YOURS" && entry.branch === "agent/term"),
      "a refused shared checkout is on the audit log",
    );
    assert.equal((await aw.rollBackTerminalWorktree(coordinator, reused, deps)).removed, false, "one that was there before stays");
    const rolledBack = await aw.rollBackTerminalWorktree(coordinator, forTerminal, deps);
    assert.equal(rolledBack.removed, true, JSON.stringify(rolledBack));
    assert.equal(fs.existsSync(forTerminal.path), false);
    assert.equal(refExists(repo, "refs/heads/agent/term"), false);
    assert.equal(workspaceOf(forTerminal.workspaceId), undefined);
    // Asked again from the other workspace, the removal answers as removed.
    const retriedElsewhere = await aw.removeAgentWorktree(coordinator, { workspaceId: forTerminal.workspaceId }, deps);
    assert.equal(retriedElsewhere.alreadyRemoved, true, JSON.stringify(retriedElsewhere));
    assert.notEqual(
      (await aw.removeAgentWorktree(bystander, { workspaceId: forTerminal.workspaceId }, deps)).alreadyRemoved,
      true,
      "another agent learns nothing about it",
    );
    // Its setup usually still runs (npm install) when the terminal fails: it
    // is stopped and its card dismissed first, or the process scan would
    // refuse the rollback and leave the worktree behind.
    const stops = [];
    const dismissals = [];
    let stopClears = true;
    let stopsInTime = true;
    const installing = {
      ...withSetup,
      worktreeSetup: {
        ...withSetup.worktreeSetup,
        // The setup's id, read while the folder still exists.
        get: async (idOrPath) => (fs.existsSync(idOrPath) ? { id: `setup:${path.basename(idOrPath)}`, state: "running" } : null),
        stop: async (idOrPath, timeoutMs) => {
          stops.push([idOrPath, timeoutMs]);
          if (stopClears) h.processes = [];
          return stopsInTime;
        },
        dismiss: async (idOrPath) => {
          dismissals.push(idOrPath);
        },
      },
    };
    // A removal still refused (a shell left in it) keeps the setup's card,
    // so the user can still see and rerun the half-run setup.
    const shellLeft = await aw.createTerminalWorktree({ ...coordinator, workspaceId: "ws-repo" }, { branch: "agent/shell-left" }, installing);
    assert.equal(shellLeft.ok, true, JSON.stringify(shellLeft));
    stopClears = false;
    h.processes = [{ pid: 4344, command: "zsh" }];
    const refusedRollback = await aw.rollBackTerminalWorktree(coordinator, shellLeft, installing);
    h.processes = [];
    stopClears = true;
    assert.equal(refusedRollback.removed, false, JSON.stringify(refusedRollback));
    assert.deepEqual(dismissals, [], "a refused rollback keeps the setup card");
    assert.ok(stops[0][1] > 0 && stops[0][1] <= 10_000, `the setup stop wait is capped: ${stops[0][1]}`);
    assert.equal((await aw.removeAgentWorktree(coordinator, { workspaceId: shellLeft.workspaceId }, deps)).removed, true);
    stops.length = 0;
    const busy = await aw.createTerminalWorktree({ ...coordinator, workspaceId: "ws-repo" }, { branch: "agent/installing" }, installing);
    assert.equal(busy.ok, true, JSON.stringify(busy));
    h.processes = [{ pid: 4343, command: "npm install" }];
    const stoppedFirst = await aw.rollBackTerminalWorktree(coordinator, busy, installing);
    h.processes = [];
    assert.equal(stoppedFirst.removed, true, JSON.stringify(stoppedFirst));
    assert.deepEqual(stops.map(([idOrPath]) => idOrPath), [busy.path]);
    assert.deepEqual(dismissals, [`setup:${path.basename(busy.path)}`], "the card goes, by its id, once the worktree is gone");
    assert.equal(fs.existsSync(busy.path), false);
    // A setup that did not stop within its 10 s is not followed by a removal:
    // the removal would wait for it again (up to 30 s) and fail all the same.
    stops.length = 0;
    dismissals.length = 0;
    const stubborn = await aw.createTerminalWorktree({ ...coordinator, workspaceId: "ws-repo" }, { branch: "agent/stubborn" }, installing);
    assert.equal(stubborn.ok, true, JSON.stringify(stubborn));
    stopsInTime = false;
    const notStopped = await aw.rollBackTerminalWorktree(coordinator, stubborn, installing);
    stopsInTime = true;
    assert.equal(notStopped.removed, false, JSON.stringify(notStopped));
    assert.match(notStopped.reason, /setup did not stop/);
    assert.equal(notStopped.setupRunning, true);
    assert.equal(fs.existsSync(stubborn.path), true, "the worktree stays for its maker to remove");
    // The agent is told plainly which worktree was left and how to remove it.
    const leftText = aw.terminalRollbackMessage(stubborn, notStopped);
    assert.ok(leftText.includes(stubborn.path), leftText);
    assert.ok(leftText.includes(stubborn.workspaceId), leftText);
    assert.ok(leftText.includes("agent/stubborn"), leftText);
    assert.match(leftText, /was left in place because its setup was still running after 10 s/);
    assert.match(leftText, new RegExp(`codara_worktree_remove\\(\\{ workspaceId: "${stubborn.workspaceId}" \\}\\) once its setup has ended`));
    assert.match(aw.terminalRollbackMessage(stubborn, { removed: true }), /the worktree made for it was removed/);
    const refusedText = aw.terminalRollbackMessage(stubborn, { removed: false, reason: "WORKTREE_RUNNING_PROCESSES: 1 processes use the worktree" });
    assert.ok(refusedText.includes(stubborn.path) && refusedText.includes("WORKTREE_RUNNING_PROCESSES"), refusedText);
    assert.match(refusedText, /codara_worktree_remove\(\{ workspaceId: /);
    assert.deepEqual(dismissals, []);
    assert.equal((await aw.removeAgentWorktree(coordinator, { workspaceId: stubborn.workspaceId }, deps)).removed, true);

    // ── Who may call ───────────────────────────────────────────────────────
    for (const role of ["worker", "automation"]) {
      const refused = await aw.createAgentWorktree({ role, client: "cora" }, {}, deps);
      assert.equal(refused.code, "WORKTREE_FORBIDDEN", `${role} is refused`);
    }
    h.runs.set("run-live", { id: "run-live", workspaceId: "ws-repo", status: "running" });
    h.runs.set("run-done", { id: "run-done", workspaceId: "ws-repo", status: "complete" });
    h.runs.set("run-loom", { id: "run-loom", workspaceId: "ws-repo", status: "running", automationId: "auto-1" });
    assert.equal((await aw.listAgentWorktrees({ role: "talk", client: "cora", runId: "run-live" }, {}, deps)).code, "WORKTREE_FORBIDDEN", "a chat worker inherits its run id but is no manager");
    assert.equal((await aw.listAgentWorktrees({ role: "manager", client: "cora", runId: "run-done" }, {}, deps)).code, "WORKTREE_FORBIDDEN");
    assert.equal((await aw.listAgentWorktrees({ role: "manager", client: "cora", runId: "run-loom" }, {}, deps)).code, "WORKTREE_FORBIDDEN");
    assert.equal((await aw.listAgentWorktrees({ role: "manager", client: "cora", runId: "run-missing" }, {}, deps)).code, "WORKTREE_FORBIDDEN");
    const managerList = await aw.listAgentWorktrees({ role: "manager", client: "cora", runId: "run-live" }, {}, deps);
    assert.equal(managerList.ok, true, "a live manager is placed by its run");
    assert.equal(managerList.repoCwd, repo);
    assert.equal((await aw.listAgentWorktrees({ role: "studio", client: "x", paneId: "pane-unknown" }, {}, deps)).code, "WORKTREE_NO_WORKSPACE");

    h.prefs.agentWorktreesEnabled = false;
    assert.equal((await aw.createAgentWorktree(terminalAgent, {}, deps)).code, "WORKTREE_DISABLED");
    assert.equal((await aw.removeAgentWorktree(terminalAgent, { workspaceId: created.workspaceId }, deps)).code, "WORKTREE_DISABLED");
    assert.equal((await aw.listAgentWorktrees(terminalAgent, {}, deps)).ok, true, "listing survives the kill switch");
    h.prefs.agentWorktreesEnabled = true;

    // A caller inside an agent worktree still acts on the same repository.
    h.paneWorkspace["pane-inside"] = created.workspaceId;
    const fromInside = await aw.listAgentWorktrees({ role: "studio", client: "codex", paneId: "pane-inside" }, {}, deps);
    assert.equal(fromInside.repoCwd, repo);
    assert.equal(fromInside.worktrees.find((item) => item.workspaceId === created.workspaceId).isCaller, true);

    // ── Remove: refusals ───────────────────────────────────────────────────
    const tip = commitFile(created.path, "src/login.ts", "export const fixed = true;\n", "fix login");
    let refused = await aw.removeAgentWorktree(terminalAgent, { workspaceId: created.workspaceId }, deps);
    assert.equal(refused.ok, false);
    assert.equal(refused.code, "WORKTREE_NOT_MERGED", JSON.stringify(refused));
    assert.equal(refused.tip, tip);
    assert.equal(refused.details.aheadOfTarget, 1);
    assert.deepEqual(refused.details.commits, ["fix login"]);
    assert.equal(refused.details.pushed, false);
    assert.match(refused.hint, /merge/);
    assert.ok(fs.existsSync(created.path), "an unmerged worktree stays");

    const dry = await aw.removeAgentWorktree(terminalAgent, { workspaceId: created.workspaceId, dryRun: true }, deps);
    assert.equal(dry.ok, true);
    assert.equal(dry.wouldRemove, false);
    assert.deepEqual(dry.blockers, ["WORKTREE_NOT_MERGED"]);

    // Merge it, then make it dirty in each way that must block.
    git(repo, ["merge", "-q", "--ff-only", created.branch]);
    git(repo, ["push", "-q", "origin", "main"]);
    fs.writeFileSync(path.join(created.path, "README.md"), "# edited\n");
    refused = await aw.removeAgentWorktree(terminalAgent, { workspaceId: created.workspaceId }, deps);
    assert.equal(refused.code, "WORKTREE_DIRTY");
    assert.deepEqual(refused.details.dirtyPaths, ["README.md"]);
    git(created.path, ["checkout", "--", "README.md"]);
    fs.writeFileSync(path.join(created.path, "notes.txt"), "scratch\n");
    assert.equal((await aw.removeAgentWorktree(terminalAgent, { workspaceId: created.workspaceId }, deps)).code, "WORKTREE_DIRTY");
    fs.rmSync(path.join(created.path, "notes.txt"));
    fs.writeFileSync(path.join(created.path, ".env.local"), "TOKEN=1\n");
    fs.mkdirSync(path.join(created.path, "node_modules", "left-pad"), { recursive: true });
    fs.writeFileSync(path.join(created.path, "node_modules", "left-pad", "index.js"), "\n");
    refused = await aw.removeAgentWorktree(terminalAgent, { workspaceId: created.workspaceId }, deps);
    assert.equal(refused.code, "WORKTREE_IGNORED_FILES");
    assert.deepEqual(refused.dirty.ignoredBlocking, [".env.local"], "node_modules is regenerable");
    h.prefs.agentWorktreeRegenerableIgnoredByRepo = { [repo]: [".env.local"] };
    assert.notEqual((await aw.removeAgentWorktree(terminalAgent, { workspaceId: created.workspaceId, dryRun: true }, deps)).blockers.includes("WORKTREE_IGNORED_FILES"), true, "a per-repo pattern allows it");
    h.prefs.agentWorktreeRegenerableIgnoredByRepo = {};

    h.sessionsUnder = (dir) => (dir === created.path ? ["pane-shell"] : []);
    refused = await aw.removeAgentWorktree(terminalAgent, { workspaceId: created.workspaceId, discardIgnoredFiles: true }, deps);
    assert.equal(refused.code, "WORKTREE_RUNNING_PANES");
    assert.deepEqual(refused.running.paneIds, ["pane-shell"]);
    h.sessionsUnder = () => [];
    h.terminals = [{ paneId: "pane-in-rail", workspaceId: created.workspaceId }];
    assert.equal((await aw.removeAgentWorktree(terminalAgent, { workspaceId: created.workspaceId, discardIgnoredFiles: true }, deps)).code, "WORKTREE_RUNNING_PANES");
    h.terminals = [];
    h.runs.set("run-inside", { id: "run-inside", workspaceId: created.workspaceId, status: "running" });
    assert.equal((await aw.removeAgentWorktree(terminalAgent, { workspaceId: created.workspaceId, discardIgnoredFiles: true }, deps)).code, "WORKTREE_ACTIVE_RUNS");
    h.runs.delete("run-inside");
    h.processes = [{ pid: 4242, command: "node server.js" }];
    refused = await aw.removeAgentWorktree(terminalAgent, { workspaceId: created.workspaceId, discardIgnoredFiles: true }, deps);
    assert.equal(refused.code, "WORKTREE_RUNNING_PROCESSES");
    assert.equal(refused.running.processes, 1);
    h.processes = [];
    // Tabs hold it: its own workspace's, and an editor tab of any workspace
    // on a file inside it (the window answers for the folder's paths).
    h.heldAsked = [];
    h.held = (workspaceId) => workspaceId === created.workspaceId;
    refused = await aw.removeAgentWorktree(terminalAgent, { workspaceId: created.workspaceId, discardIgnoredFiles: true }, deps);
    assert.equal(refused.code, "WORKTREE_OPEN_TABS", JSON.stringify(refused));
    assert.ok(h.heldAsked.some((ask) => ask.workspaceId === created.workspaceId && ask.paths.includes(created.path)), "it asks about the folder");
    h.held = (_workspaceId, paths) => paths.includes(created.path);
    assert.equal(
      (await aw.removeAgentWorktree(terminalAgent, { workspaceId: created.workspaceId, discardIgnoredFiles: true }, deps)).code,
      "WORKTREE_OPEN_TABS",
      "a tab of another workspace on a file inside it holds it",
    );
    h.held = () => null;
    refused = await aw.removeAgentWorktree(terminalAgent, { workspaceId: created.workspaceId, discardIgnoredFiles: true }, deps);
    assert.equal(refused.code, "WORKTREE_OPEN_TABS", "a window that does not answer holds it");
    assert.ok(refused.warnings.some((warning) => /did not answer/.test(warning)));
    // A tab opened while the removal waits for the lock is seen under it.
    h.held = () => false;
    h.afterVerify = async () => {
      h.held = (_workspaceId, paths) => paths.includes(created.path);
    };
    refused = await aw.removeAgentWorktree(terminalAgent, { workspaceId: created.workspaceId, discardIgnoredFiles: true }, deps);
    assert.equal(refused.code, "WORKTREE_CHANGED", JSON.stringify(refused));
    assert.ok(refused.blockers.includes("WORKTREE_OPEN_TABS"));
    assert.ok(fs.existsSync(created.path), "a held worktree stays");
    h.afterVerify = null;
    h.held = () => false;
    assert.equal(
      (await aw.removeAgentWorktree({ role: "studio", client: "codex", paneId: "pane-inside" }, { workspaceId: created.workspaceId, discardIgnoredFiles: true }, deps)).code,
      "WORKTREE_CALLER_INSIDE",
    );

    // A process started while the removal waited for the lock is seen under
    // it: the locked re-check scans processes too.
    h.afterVerify = async () => {
      h.processes = [{ pid: 4545, command: "npm run dev" }];
    };
    refused = await aw.removeAgentWorktree(terminalAgent, { workspaceId: created.workspaceId, discardIgnoredFiles: true }, deps);
    h.afterVerify = null;
    h.processes = [];
    assert.equal(refused.code, "WORKTREE_CHANGED", JSON.stringify(refused));
    assert.ok(refused.blockers.includes("WORKTREE_RUNNING_PROCESSES"));
    assert.ok(fs.existsSync(created.path));
    // An ignored file written after the last check (git deletes ignored
    // files without asking): the folder is moved aside, checked again
    // there, and put back.
    const isRegistered = (dir) =>
      git(repo, ["worktree", "list", "--porcelain"]).split("\n").includes(`worktree ${dir}`);
    const asideOf = (dir) => path.join(path.dirname(dir), `.${path.basename(dir)}.codara-removing`);
    const lateEnv = path.join(created.path, ".env.local");
    let heldCalls = 0;
    h.held = () => {
      heldCalls += 1;
      // The second ask is the locked re-check's, after its ignored-file scan.
      if (heldCalls === 2) fs.writeFileSync(lateEnv, "TOKEN=late\n");
      return false;
    };
    refused = await aw.removeAgentWorktree(terminalAgent, { workspaceId: created.workspaceId, discardIgnoredFiles: true }, deps);
    h.held = () => false;
    assert.equal(refused.code, "WORKTREE_CHANGED", JSON.stringify(refused));
    assert.equal(fs.readFileSync(lateEnv, "utf8"), "TOKEN=late\n", "the late file is kept, in its folder");
    assert.ok(!fs.existsSync(asideOf(created.path)), "nothing is left aside");
    assert.ok(isRegistered(created.path), "it is a worktree where it was");
    fs.rmSync(lateEnv);
    // A process started in it once it is aside puts it back as well.
    heldCalls = 0;
    h.held = () => {
      heldCalls += 1;
      if (heldCalls === 3) h.processes = [{ pid: 4646, command: "vim" }];
      return false;
    };
    refused = await aw.removeAgentWorktree(terminalAgent, { workspaceId: created.workspaceId, discardIgnoredFiles: true }, deps);
    h.held = () => false;
    h.processes = [];
    assert.equal(refused.code, "WORKTREE_CHANGED", JSON.stringify(refused));
    assert.ok(fs.existsSync(created.path) && !fs.existsSync(asideOf(created.path)));
    // Studio stopped between the move and the delete: the next removal puts
    // the folder back first and looks again.
    leaveAside(repo, created.path, asideOf(created.path));
    refused = await aw.removeAgentWorktree(terminalAgent, { workspaceId: created.workspaceId, discardIgnoredFiles: true }, deps);
    assert.equal(refused.code, "WORKTREE_CHANGED", JSON.stringify(refused));
    assert.ok(isRegistered(created.path) && !fs.existsSync(asideOf(created.path)), "it is back where it was");

    // A folder left aside that cannot go back (its parent cannot be written)
    // blocks the removal: the unlocked check saw it gone, and its row stays.
    if (process.platform !== "win32" && process.getuid?.() !== 0) {
      const stuckTree = await aw.createAgentWorktree(terminalAgent, { branch: "agent/stuck-aside" }, deps);
      leaveAside(repo, stuckTree.path, asideOf(stuckTree.path));
      fs.chmodSync(path.dirname(stuckTree.path), 0o555);
      let stuckResult;
      try {
        stuckResult = await aw.removeAgentWorktree(terminalAgent, { workspaceId: stuckTree.workspaceId }, deps);
      } finally {
        fs.chmodSync(path.dirname(stuckTree.path), 0o755);
      }
      assert.equal(stuckResult.code, "WORKTREE_CHANGED", JSON.stringify(stuckResult));
      assert.match(stuckResult.error, /could not be put back/);
      assert.ok(workspaceOf(stuckTree.workspaceId), "its row stays");
      assert.ok(fs.existsSync(asideOf(stuckTree.path)));
      assert.equal((await aw.removeAgentWorktree(terminalAgent, { workspaceId: stuckTree.workspaceId }, deps)).code, "WORKTREE_CHANGED");
      assert.ok(isRegistered(stuckTree.path), "once it can, it goes back");
      // Another repository's folder aside is that removal's own business,
      // under its own lock: this one leaves it alone.
      const foreignTree = path.join(scratch, "elsewhere", "wt");
      const foreignAside = asideOf(foreignTree);
      fs.mkdirSync(foreignAside, { recursive: true });
      h.state.workspaces.push({
        ...workspaceOf(stuckTree.workspaceId),
        id: "ws-foreign-repo",
        cwd: foreignTree,
        copyBranch: { ...workspaceOf(stuckTree.workspaceId).copyBranch, repoCwd: path.join(scratch, "elsewhere-repo") },
      });
      const gone = await aw.removeAgentWorktree(terminalAgent, { workspaceId: stuckTree.workspaceId }, deps);
      h.state.workspaces = h.state.workspaces.filter((workspace) => workspace.id !== "ws-foreign-repo");
      assert.equal(gone.removed, true, JSON.stringify(gone));
      assert.ok(fs.existsSync(foreignAside) && !fs.existsSync(foreignTree), "another repository's folder aside is not touched");
      fs.rmSync(path.join(scratch, "elsewhere"), { recursive: true, force: true });
    }

    // Installed packages and build output come back with an install: one
    // written while the removal runs (a cache, a postinstall, a watcher)
    // does not put the folder back. Anything else written then still does.
    {
      const regen = await aw.createAgentWorktree(terminalAgent, { branch: "agent/regenerable-churn" }, deps);
      assert.equal(regen.ok, true, JSON.stringify(regen));
      const dep = path.join(regen.path, "node_modules", "left-pad", "index.js");
      fs.mkdirSync(path.dirname(dep), { recursive: true });
      fs.writeFileSync(dep, "module.exports = 1;\n");
      fs.mkdirSync(path.join(regen.path, "dist"));
      fs.writeFileSync(path.join(regen.path, "dist", "app.js"), "built\n");
      // The second ask is the locked re-check's, after the first digest.
      const writeDuringRemoval = (write) => {
        let calls = 0;
        h.held = () => {
          calls += 1;
          if (calls === 2) write();
          return false;
        };
      };
      for (const [label, write, undo] of [
        ["an untracked file", () => fs.writeFileSync(path.join(regen.path, "notes.txt"), "mine\n"), () => fs.rmSync(path.join(regen.path, "notes.txt"))],
        ["a tracked edit", () => fs.writeFileSync(path.join(regen.path, "README.md"), "# edited\n"), () => git(regen.path, ["checkout", "--", "README.md"])],
        ["a secret in build output", () => fs.writeFileSync(path.join(regen.path, "dist", ".env.local"), "TOKEN=1\n"), () => fs.rmSync(path.join(regen.path, "dist", ".env.local"))],
        // A checkout holds commits of its own, wherever it is made.
        ...["dist/vendored", "node_modules/patched"].map((dir) => [
          `a checkout made in ${dir}`,
          () => execFileSync("git", ["init", "-q", path.join(regen.path, dir)]),
          () => fs.rmSync(path.join(regen.path, dir), { recursive: true, force: true }),
        ]),
        // As a case-insensitive disk spells it.
        ["a checkout's .GIT", () => fs.mkdirSync(path.join(regen.path, "node_modules", "cased", ".GIT"), { recursive: true }), () => fs.rmSync(path.join(regen.path, "node_modules", "cased"), { recursive: true, force: true })],
      ]) {
        writeDuringRemoval(write);
        const back = await aw.removeAgentWorktree(terminalAgent, { workspaceId: regen.workspaceId }, deps);
        h.held = () => false;
        assert.equal(back.code, "WORKTREE_CHANGED", `${label}: ${JSON.stringify(back)}`);
        assert.ok(fs.existsSync(regen.path) && !fs.existsSync(asideOf(regen.path)), `${label}: it is back where it was`);
        undo();
      }
      writeDuringRemoval(() => {
        fs.writeFileSync(dep, "module.exports = 2;\n");
        fs.mkdirSync(path.join(regen.path, "node_modules", ".cache"), { recursive: true });
        fs.writeFileSync(path.join(regen.path, "node_modules", ".cache", "build.json"), "{}\n");
        fs.writeFileSync(path.join(regen.path, "dist", "app.js"), "rebuilt\n");
      });
      const gone = await aw.removeAgentWorktree(terminalAgent, { workspaceId: regen.workspaceId }, deps);
      h.held = () => false;
      assert.equal(gone.removed, true, JSON.stringify(gone));
      assert.ok(!fs.existsSync(regen.path) && !fs.existsSync(asideOf(regen.path)), "the worktree is gone");
    }

    // husky's generated hooks (.husky/_/, with a .gitignore of their own, so
    // git lists each file) come back with its install: they never block.
    {
      const hooked = await aw.createAgentWorktree(terminalAgent, { branch: "agent/husky-hooks" }, deps);
      // The hooks the repository commits sit beside husky's folder; the
      // branch landed in a branch of its own, named as the target.
      const hookedTip = commitFile(hooked.path, ".husky/pre-commit", "npm test\n", "hooks");
      git(repo, ["branch", "hooks-landed", hookedTip]);
      const landed = { workspaceId: hooked.workspaceId, target: "hooks-landed" };
      const hooks = path.join(hooked.path, ".husky", "_");
      fs.mkdirSync(hooks, { recursive: true });
      fs.writeFileSync(path.join(hooks, ".gitignore"), "*\n");
      fs.writeFileSync(path.join(hooks, "h"), "#!/usr/bin/env sh\n");
      fs.writeFileSync(path.join(hooks, "pre-commit"), "#!/usr/bin/env sh\n. \"$(dirname \"$0\")/h\"\n");
      const dry = await aw.removeAgentWorktree(terminalAgent, { ...landed, dryRun: true }, deps);
      assert.equal(dry.wouldRemove, true, JSON.stringify(dry));
      assert.deepEqual(dry.dirty.ignoredBlocking, []);
      // A secret written among them is still the user's.
      fs.writeFileSync(path.join(hooks, ".env"), "TOKEN=1\n");
      const secret = await aw.removeAgentWorktree(terminalAgent, { ...landed, dryRun: true }, deps);
      assert.ok(secret.blockers.includes("WORKTREE_IGNORED_FILES"), JSON.stringify(secret));
      assert.deepEqual(secret.dirty.ignoredBlocking, [".husky/_/.env"]);
      fs.rmSync(path.join(hooks, ".env"));
      const gone = await aw.removeAgentWorktree(terminalAgent, landed, deps);
      assert.equal(gone.removed, true, JSON.stringify(gone));
      git(repo, ["branch", "-D", "hooks-landed"]);
    }

    // A commit between the check and the locked re-check is caught.
    h.afterVerify = async () => {
      commitFile(created.path, "late.txt", "late\n", "late commit");
    };
    refused = await aw.removeAgentWorktree(terminalAgent, { workspaceId: created.workspaceId, discardIgnoredFiles: true }, deps);
    assert.equal(refused.code, "WORKTREE_CHANGED", JSON.stringify(refused));
    h.afterVerify = null;
    assert.ok(fs.existsSync(created.path));
    git(repo, ["merge", "-q", "--ff-only", created.branch]);
    git(repo, ["push", "-q", "origin", "main"]);
    const mergedTip = git(created.path, ["rev-parse", "HEAD"]);

    // ── Remove: success ────────────────────────────────────────────────────
    git(repo, ["update-ref", "refs/codara/removed-worktrees/2026-08-01/ws-old", mergedTip]);
    git(repo, ["update-ref", "refs/codara/removed-worktrees/2026-10-01/ws-recent", mergedTip]);
    const removed = await aw.removeAgentWorktree(terminalAgent, { workspaceId: created.workspaceId, discardIgnoredFiles: true }, deps);
    assert.equal(removed.ok, true, JSON.stringify(removed));
    assert.equal(removed.removed, true);
    assert.equal(removed.proof, "ancestor");
    assert.equal(removed.verifiedCommit, mergedTip);
    assert.equal(removed.branchDeleted, true);
    // The attempts put back above saved refs of their own (an older tip
    // among them); this one goes above the newest.
    assert.match(removed.recoveryRef, new RegExp(`^refs/codara/removed-worktrees/2026-10-12/${created.workspaceId}-\\d+$`));
    assert.equal(git(repo, ["rev-parse", removed.recoveryRef]), mergedTip, "the tip is kept for recovery");
    assert.match(removed.recoverWith, /worktree add .* -b agent\//);
    assert.ok(!fs.existsSync(created.path), "the directory is gone");
    assert.ok(!refExists(repo, `refs/heads/${created.branch}`), "the branch is gone");
    assert.equal(workspaceOf(created.workspaceId), undefined, "the rail row is gone");
    assert.equal(h.events.at(-1).kind, "removed");
    assert.ok(!refExists(repo, "refs/codara/removed-worktrees/2026-08-01/ws-old"), "recovery refs older than 30 days are pruned");
    assert.ok(refExists(repo, "refs/codara/removed-worktrees/2026-10-01/ws-recent"));
    // A ref saved late on 2026-09-01 (UTC) lives 30 full days: it is still
    // there 30 days and an hour after that day's midnight, gone a day later.
    const lateDay = "refs/codara/removed-worktrees/2026-09-01/ws-late-day";
    git(repo, ["update-ref", lateDay, mergedTip]);
    await aw.pruneRecoveryRefs(repo, new Date("2026-10-01T01:00:00Z"));
    assert.ok(refExists(repo, lateDay), "a ref saved at 23:00 is not pruned after 29 days and 2 hours");
    await aw.pruneRecoveryRefs(repo, new Date("2026-10-02T00:00:00Z"));
    assert.ok(refExists(repo, lateDay), "nor at exactly 30 days after the end of its day");
    await aw.pruneRecoveryRefs(repo, new Date("2026-10-02T01:00:00Z"));
    assert.ok(!refExists(repo, lateDay), "it goes once 30 days have passed since the end of its day");

    const retried = await aw.removeAgentWorktree(terminalAgent, { workspaceId: created.workspaceId }, deps);
    assert.equal(retried.ok, true);
    assert.equal(retried.alreadyRemoved, true, "a retried removal succeeds without acting");
    assert.equal((await aw.removeAgentWorktree(terminalAgent, { workspaceId: "ws-nope" }, deps)).code, "WORKTREE_NOT_FOUND");
    assert.equal((await aw.removeAgentWorktree(terminalAgent, { path: repo }, deps)).code, "WORKTREE_NOT_FOUND", "the main checkout is never a target");

    // Squash merge: the content is in the target but the tip is not.
    const squash = await aw.createAgentWorktree(terminalAgent, { branch: "agent/squash" }, deps);
    commitFile(squash.path, "a.txt", "a\n", "a");
    commitFile(squash.path, "b.txt", "b\n", "b");
    git(repo, ["merge", "-q", "--squash", "agent/squash"]);
    git(repo, ["commit", "-q", "-m", "squash agent/squash"]);
    git(repo, ["push", "-q", "origin", "main"]);
    const squashed = await aw.removeAgentWorktree(terminalAgent, { workspaceId: squash.workspaceId }, deps);
    assert.equal(squashed.ok, true, JSON.stringify(squashed));
    assert.equal(squashed.proof, "content-in-target");
    assert.equal(squashed.branchDeleted, true);

    // A merged pull request whose head is exactly the tip.
    const viaPr = await aw.createAgentWorktree(terminalAgent, { branch: "agent/pr" }, deps);
    const prTip = commitFile(viaPr.path, "pr.txt", "pr\n", "pr work");
    commitFile(repo, "other.txt", "moved on\n", "unrelated");
    git(repo, ["push", "-q", "origin", "main"]);
    h.pulls = [{ number: 7, url: "https://github.com/o/r/pull/7", headRefName: "agent/pr", headRefOid: prTip, baseRefName: "main", isCrossRepository: true }];
    assert.equal((await aw.removeAgentWorktree(terminalAgent, { workspaceId: viaPr.workspaceId }, deps)).code, "WORKTREE_NOT_MERGED", "a fork's PR proves nothing");
    h.pulls = [{ number: 7, url: "https://github.com/o/r/pull/7", headRefName: "agent/pr", headRefOid: "0".repeat(40), baseRefName: "main", isCrossRepository: false }];
    assert.equal((await aw.removeAgentWorktree(terminalAgent, { workspaceId: viaPr.workspaceId }, deps)).code, "WORKTREE_NOT_MERGED", "a PR of another head proves nothing");
    h.pulls = [{ number: 7, url: "https://github.com/o/r/pull/7", headRefName: "agent/pr", headRefOid: prTip, baseRefName: "main", isCrossRepository: false }];
    const prRemoved = await aw.removeAgentWorktree(terminalAgent, { workspaceId: viaPr.workspaceId }, deps);
    assert.equal(prRemoved.ok, true, JSON.stringify(prRemoved));
    assert.equal(prRemoved.proof, "pull-request");
    assert.deepEqual(prRemoved.pullRequest, { number: 7, url: "https://github.com/o/r/pull/7" });
    assert.deepEqual(h.events.at(-1).pullRequest, prRemoved.pullRequest);
    h.pulls = [];

    // ── Remove: merged under another branch name ───────────────────────────
    // The agent's branch was pushed under another name (its upstream), that
    // pull request was squash-merged and GitHub deleted its branch, and main
    // then rewrote the same file: neither ancestry nor a merge into main's
    // tip proves it. Its only ignored content is empty folders.
    let otherNamePr = 40;
    const mergedUnderOtherName = async (name, { upstream = true } = {}) => {
      const remoteBranch = `feat/${name}`;
      git(repo, ["push", "-q", "origin", `main:refs/heads/${remoteBranch}`]);
      git(repo, ["fetch", "-q", "origin"]);
      const made = await aw.createAgentWorktree(terminalAgent, { branch: `fix/${name}`, base: `origin/${remoteBranch}` }, deps);
      assert.equal(made.ok, true, JSON.stringify(made));
      // Codara makes it without an upstream; its agent set one.
      if (upstream) git(made.path, ["branch", "-q", "--set-upstream-to", `origin/${remoteBranch}`]);
      fs.appendFileSync(path.join(made.path, ".gitignore"), "data/\n");
      git(made.path, ["commit", "-q", "-am", "ignore data"]);
      commitFile(made.path, `${name}.txt`, "first\n", "work");
      const head = commitFile(made.path, `${name}.txt`, "first\nsecond\n", "more work");
      git(made.path, ["push", "-q", "origin", `HEAD:${remoteBranch}`]);
      git(repo, ["merge", "-q", "--squash", `fix/${name}`]);
      git(repo, ["commit", "-q", "-m", `squash ${remoteBranch}`]);
      const squash = git(repo, ["rev-parse", "HEAD"]);
      commitFile(repo, `${name}.txt`, "rewritten on main\n", "main moves on");
      git(repo, ["push", "-q", "origin", "main"]);
      git(repo, ["push", "-q", "origin", "--delete", remoteBranch]);
      git(repo, ["fetch", "-q", "--prune", "origin"]);
      fs.mkdirSync(path.join(made.path, "data", "a"), { recursive: true });
      fs.mkdirSync(path.join(made.path, "data", "b", "c"), { recursive: true });
      otherNamePr += 1;
      const pr = {
        number: otherNamePr,
        url: `https://github.com/o/r/pull/${otherNamePr}`,
        headRefName: remoteBranch,
        headRefOid: head,
        baseRefName: "main",
        isCrossRepository: false,
        mergeCommitOid: squash,
      };
      return { made, head, squash, pr, remoteBranch };
    };
    const checkOnly = (made, extra = {}) => aw.removeAgentWorktree(terminalAgent, { workspaceId: made.workspaceId, dryRun: true, ...extra }, deps);

    // The whole shape is removable, without naming a target.
    const shape = await mergedUnderOtherName("other-name");
    assert.match(git(repo, ["branch", "-vv", "--list", "fix/other-name"]), /\[origin\/feat\/other-name: gone\]/);
    h.pulls = [shape.pr];
    const shapeDry = await checkOnly(shape.made);
    assert.equal(shapeDry.wouldRemove, true, JSON.stringify(shapeDry));
    const shapeListed = (await aw.listAgentWorktrees(terminalAgent, { checkMerge: true }, deps)).worktrees.find((entry) => entry.workspaceId === shape.made.workspaceId);
    assert.equal(shapeListed.removable, true, JSON.stringify(shapeListed));
    const shapeRemoved = await aw.removeAgentWorktree(terminalAgent, { workspaceId: shape.made.workspaceId }, deps);
    assert.equal(shapeRemoved.ok, true, JSON.stringify(shapeRemoved));
    assert.equal(shapeRemoved.proof, "pull-request");
    assert.deepEqual(shapeRemoved.pullRequest, { number: shape.pr.number, url: shape.pr.url });
    assert.equal(shapeRemoved.branchDeleted, true);
    assert.ok(!fs.existsSync(shape.made.path));

    // Pushed with no upstream left at all: found by its head commit.
    const noUpstream = await mergedUnderOtherName("no-upstream", { upstream: false });
    h.pulls = [];
    h.commitPulls = [noUpstream.pr];
    const noUpstreamRemoved = await aw.removeAgentWorktree(terminalAgent, { workspaceId: noUpstream.made.workspaceId }, deps);
    assert.equal(noUpstreamRemoved.ok, true, JSON.stringify(noUpstreamRemoved));
    assert.equal(noUpstreamRemoved.proof, "pull-request");
    h.commitPulls = null;

    // Each refusal that must stay, then the same worktree once it is fixed.
    const extraCommit = await mergedUnderOtherName("extra-commit");
    h.pulls = [extraCommit.pr];
    commitFile(extraCommit.made.path, "after-merge.txt", "after the merge\n", "after the merge");
    const extraRefused = await checkOnly(extraCommit.made);
    assert.deepEqual(extraRefused.blockers, ["WORKTREE_NOT_MERGED"], "a commit after the merged head is unmerged work");
    git(extraCommit.made.path, ["reset", "-q", "--hard", extraCommit.head]);
    assert.equal((await checkOnly(extraCommit.made)).wouldRemove, true);

    const closed = await mergedUnderOtherName("closed");
    h.pulls = [{ ...closed.pr, mergeCommitOid: null }];
    assert.deepEqual((await checkOnly(closed.made)).blockers, ["WORKTREE_NOT_MERGED"], "a pull request closed without a merge commit");
    h.pulls = [{ ...closed.pr, isCrossRepository: true }];
    assert.deepEqual((await checkOnly(closed.made)).blockers, ["WORKTREE_NOT_MERGED"], "a fork's pull request with the same branch name");
    h.commitPulls = [{ ...closed.pr, isCrossRepository: true }];
    assert.deepEqual((await checkOnly(closed.made)).blockers, ["WORKTREE_NOT_MERGED"], "nor found by its head commit");
    h.commitPulls = null;
    h.pulls = [{ ...closed.pr, headRefOid: git(closed.made.path, ["rev-parse", "HEAD~1"]) }];
    assert.deepEqual((await checkOnly(closed.made)).blockers, ["WORKTREE_NOT_MERGED"], "a pull request of an earlier head");
    h.pullsError = new Error("gh: API rate limit exceeded");
    h.pulls = [closed.pr];
    const ghRefused = await checkOnly(closed.made);
    assert.deepEqual(ghRefused.blockers, ["WORKTREE_NOT_MERGED"], "GitHub not answering proves nothing");
    assert.equal(ghRefused.merge.status, "unknown");
    assert.equal(ghRefused.details.pushed, false);
    assert.deepEqual(ghRefused.details.upstream, { branch: "origin/feat/closed", gone: true }, "pushed under another name that is gone");
    h.pullsError = null;
    assert.equal((await checkOnly(closed.made)).wouldRemove, true);

    // Merged into a branch that is not the target: the hint names it without
    // a retryWith (that branch may be unmerged itself), and naming it proves
    // the merge.
    const elsewhereMerge = await mergedUnderOtherName("merged-elsewhere");
    git(repo, ["push", "-q", "origin", `${elsewhereMerge.squash}~1:refs/heads/release-elsewhere`]);
    git(repo, ["checkout", "-q", "-b", "release-elsewhere", "origin/release-elsewhere"]);
    git(repo, ["merge", "-q", "--squash", "fix/merged-elsewhere"]);
    git(repo, ["commit", "-q", "-m", "squash into release"]);
    git(repo, ["push", "-q", "origin", "release-elsewhere"]);
    const releaseMerge = git(repo, ["rev-parse", "HEAD"]);
    git(repo, ["checkout", "-q", "main"]);
    git(repo, ["branch", "-q", "-D", "release-elsewhere"]);
    git(repo, ["fetch", "-q", "origin"]);
    h.pulls = [{ ...elsewhereMerge.pr, baseRefName: "release-elsewhere", mergeCommitOid: releaseMerge }];
    const elsewhereRefused = await aw.removeAgentWorktree(terminalAgent, { workspaceId: elsewhereMerge.made.workspaceId }, deps);
    assert.equal(elsewhereRefused.code, "WORKTREE_NOT_MERGED", JSON.stringify(elsewhereRefused));
    assert.equal(elsewhereRefused.retryWith, undefined);
    assert.match(elsewhereRefused.hint, /#\d+ merged this exact commit into release-elsewhere/);
    assert.equal((await checkOnly(elsewhereMerge.made, { target: "release-elsewhere" })).wouldRemove, true);
    h.pulls = [{ ...elsewhereMerge.pr, mergeCommitOid: releaseMerge }];
    assert.deepEqual((await checkOnly(elsewhereMerge.made)).blockers, ["WORKTREE_NOT_MERGED"], "a merge commit main does not hold");

    // Its copy pushed under another name, with nothing merged, is never a
    // target: neither suggested nor accepted.
    const pushedCopy = await aw.createAgentWorktree(terminalAgent, { branch: "fix/pushed-copy" }, deps);
    const pushedCopyTip = commitFile(pushedCopy.path, "pushed-copy.txt", "unmerged\n", "unmerged work");
    git(pushedCopy.path, ["push", "-q", "-u", "origin", "HEAD:feat/pushed-copy"]);
    h.pulls = [];
    const copyRefused = await aw.removeAgentWorktree(terminalAgent, { workspaceId: pushedCopy.workspaceId }, deps);
    assert.equal(copyRefused.code, "WORKTREE_NOT_MERGED", JSON.stringify(copyRefused));
    assert.equal(copyRefused.retryWith, undefined, "the pushed copy is not offered as a target");
    assert.equal(copyRefused.details.pushed, true, "pushed under its upstream's name");
    assert.deepEqual(copyRefused.details.upstream, { branch: "origin/feat/pushed-copy", gone: false });
    for (const target of ["feat/pushed-copy", "origin/feat/pushed-copy"]) {
      const named = await aw.removeAgentWorktree(terminalAgent, { workspaceId: pushedCopy.workspaceId, target }, deps);
      assert.equal(named.code, "WORKTREE_TARGET_NOT_FOUND", JSON.stringify(named));
      assert.match(named.details.targetProblem, /pushed under another name/);
    }
    assert.equal(git(repo, ["rev-parse", "refs/heads/fix/pushed-copy"]), pushedCopyTip, "the unmerged branch is kept");
    git(repo, ["push", "-q", "origin", "--delete", "feat/pushed-copy"]);
    git(repo, ["fetch", "-q", "--prune", "origin"]);
    git(pushedCopy.path, ["reset", "-q", "--hard", "HEAD~1"]);
    git(pushedCopy.path, ["branch", "-q", "--unset-upstream"]);
    assert.equal((await aw.removeAgentWorktree(terminalAgent, { workspaceId: pushedCopy.workspaceId }, deps)).ok, true);

    // A local base whose last segment is the upstream's name is not that
    // branch on origin: the pushed copy stays refused.
    git(repo, ["branch", "-q", "feature/suffix-base", "main"]);
    const suffix = await aw.createAgentWorktree(terminalAgent, { branch: "fix/suffix", base: "feature/suffix-base" }, deps);
    assert.equal(suffix.ok, true, JSON.stringify(suffix));
    const suffixTip = commitFile(suffix.path, "suffix.txt", "unmerged\n", "unmerged work");
    git(suffix.path, ["push", "-q", "-u", "origin", "HEAD:suffix-base"]);
    const suffixNamed = await aw.removeAgentWorktree(terminalAgent, { workspaceId: suffix.workspaceId, target: "suffix-base" }, deps);
    assert.equal(suffixNamed.code, "WORKTREE_TARGET_NOT_FOUND", JSON.stringify(suffixNamed));
    assert.equal(git(repo, ["rev-parse", "refs/heads/fix/suffix"]), suffixTip, "the unmerged branch is kept");
    git(repo, ["push", "-q", "origin", "--delete", "suffix-base"]);
    git(repo, ["fetch", "-q", "--prune", "origin"]);
    git(suffix.path, ["reset", "-q", "--hard", "HEAD~1"]);
    git(suffix.path, ["branch", "-q", "--unset-upstream"]);
    assert.equal((await aw.removeAgentWorktree(terminalAgent, { workspaceId: suffix.workspaceId }, deps)).ok, true);
    git(repo, ["branch", "-q", "-D", "feature/suffix-base"]);

    // The merge commit counts only in what origin has now: a local branch
    // holding it, or a tracking ref the fetch refspec leaves stale, after
    // origin dropped that merge, proves nothing.
    const dropped = await mergedUnderOtherName("dropped-merge");
    const preMerge = git(repo, ["rev-parse", `${dropped.squash}~1`]);
    git(repo, ["checkout", "-q", "-b", "release-dropped-local", preMerge]);
    git(repo, ["merge", "-q", "--squash", "fix/dropped-merge"]);
    git(repo, ["commit", "-q", "-m", "squash into release"]);
    const droppedMerge = git(repo, ["rev-parse", "HEAD"]);
    const staleTip = commitFile(repo, "dropped-merge.txt", "rewritten on release\n", "release moves on");
    git(repo, ["checkout", "-q", "main"]);
    git(repo, ["push", "-q", "origin", `${preMerge}:refs/heads/release-dropped`]);
    git(repo, ["update-ref", "refs/remotes/origin/release-dropped", staleTip]);
    h.pulls = [{ ...dropped.pr, baseRefName: "release-dropped", mergeCommitOid: droppedMerge }];
    assert.deepEqual(
      (await checkOnly(dropped.made, { target: "release-dropped-local" })).blockers,
      ["WORKTREE_NOT_MERGED"],
      "a local branch holding a merge origin dropped",
    );
    git(repo, ["config", "--replace-all", "remote.origin.fetch", "+refs/heads/main:refs/remotes/origin/main"]);
    try {
      const staleRefused = await aw.removeAgentWorktree(terminalAgent, { workspaceId: dropped.made.workspaceId, target: "origin/release-dropped" }, deps);
      assert.equal(staleRefused.code, "WORKTREE_NOT_MERGED", JSON.stringify(staleRefused));
    } finally {
      git(repo, ["config", "--replace-all", "remote.origin.fetch", "+refs/heads/*:refs/remotes/origin/*"]);
    }
    assert.equal(git(repo, ["rev-parse", "refs/heads/fix/dropped-merge"]), dropped.head, "the branch is kept");
    // Once origin holds the merge again, the same target proves it.
    git(repo, ["push", "-q", "-f", "origin", `${staleTip}:refs/heads/release-dropped`]);
    const droppedRemoved = await aw.removeAgentWorktree(terminalAgent, { workspaceId: dropped.made.workspaceId, target: "origin/release-dropped" }, deps);
    assert.equal(droppedRemoved.ok, true, JSON.stringify(droppedRemoved));
    assert.equal(droppedRemoved.proof, "pull-request");
    git(repo, ["push", "-q", "origin", "--delete", "release-dropped"]);
    git(repo, ["fetch", "-q", "--prune", "origin"]);
    git(repo, ["branch", "-q", "-D", "release-dropped-local"]);

    // The same with the stale tracking ref right at the squash (no later
    // rewrite): the content proof must judge what origin has now too.
    const staleSquash = await mergedUnderOtherName("stale-squash");
    const stalePreMerge = git(repo, ["rev-parse", `${staleSquash.squash}~1`]);
    git(repo, ["checkout", "-q", "-b", "release-stale-build", stalePreMerge]);
    git(repo, ["merge", "-q", "--squash", "fix/stale-squash"]);
    git(repo, ["commit", "-q", "-m", "squash into release"]);
    const staleMerge = git(repo, ["rev-parse", "HEAD"]);
    git(repo, ["checkout", "-q", "main"]);
    git(repo, ["branch", "-q", "-D", "release-stale-build"]);
    git(repo, ["push", "-q", "origin", `${stalePreMerge}:refs/heads/release-stale`]);
    git(repo, ["update-ref", "refs/remotes/origin/release-stale", staleMerge]);
    h.pulls = [{ ...staleSquash.pr, baseRefName: "release-stale", mergeCommitOid: staleMerge }];
    git(repo, ["config", "--replace-all", "remote.origin.fetch", "+refs/heads/main:refs/remotes/origin/main"]);
    try {
      const staleSquashRefused = await aw.removeAgentWorktree(terminalAgent, { workspaceId: staleSquash.made.workspaceId, target: "origin/release-stale" }, deps);
      assert.equal(staleSquashRefused.code, "WORKTREE_NOT_MERGED", JSON.stringify(staleSquashRefused));
    } finally {
      git(repo, ["config", "--replace-all", "remote.origin.fetch", "+refs/heads/*:refs/remotes/origin/*"]);
    }
    assert.equal(git(repo, ["rev-parse", "refs/heads/fix/stale-squash"]), staleSquash.head, "the branch is kept");
    git(repo, ["push", "-q", "-f", "origin", `${staleMerge}:refs/heads/release-stale`]);
    const staleSquashRemoved = await aw.removeAgentWorktree(terminalAgent, { workspaceId: staleSquash.made.workspaceId, target: "origin/release-stale" }, deps);
    assert.equal(staleSquashRemoved.ok, true, JSON.stringify(staleSquashRemoved));
    git(repo, ["push", "-q", "origin", "--delete", "release-stale"]);
    git(repo, ["fetch", "-q", "--prune", "origin"]);

    // origin/HEAD is an alias: judged as the branch the remote's HEAD names,
    // at the commit the remote has, never the local origin/HEAD.
    const viaHead = await mergedUnderOtherName("via-head");
    const mainNow = git(repo, ["rev-parse", "main"]);
    const behindSquash = git(repo, ["rev-parse", `${viaHead.squash}~1`]);
    git(repo, ["push", "-q", "-f", "origin", `${behindSquash}:refs/heads/main`]);
    git(repo, ["update-ref", "refs/remotes/origin/main", mainNow]);
    h.pulls = [viaHead.pr];
    try {
      const headRefused = await aw.removeAgentWorktree(terminalAgent, { workspaceId: viaHead.made.workspaceId, target: "origin/HEAD" }, deps);
      assert.equal(headRefused.code, "WORKTREE_NOT_MERGED", JSON.stringify(headRefused));
      assert.equal(git(repo, ["rev-parse", "refs/heads/fix/via-head"]), viaHead.head, "the branch is kept");
    } finally {
      git(repo, ["push", "-q", "-f", "origin", "main"]);
    }
    const headRemoved = await aw.removeAgentWorktree(terminalAgent, { workspaceId: viaHead.made.workspaceId, target: "origin/HEAD" }, deps);
    assert.equal(headRemoved.ok, true, JSON.stringify(headRemoved));

    // remoteCommitNow answers what the remote has, or nothing.
    const remoteMain = git(repo, ["ls-remote", "origin", "refs/heads/main"]).split("\t")[0];
    const older = git(repo, ["rev-parse", "main~2"]);
    const middle = git(repo, ["rev-parse", "main~1"]);
    git(repo, ["push", "-q", "origin", `${middle}:refs/heads/table-moved`, `${middle}:refs/heads/table-excluded`]);
    git(repo, ["push", "-q", "-f", "origin", `${older}:refs/heads/table-moved`]);
    git(repo, ["update-ref", "refs/remotes/origin/table-moved", middle]);
    git(repo, ["update-ref", "refs/remotes/origin/table-excluded", remoteMain]);
    git(repo, ["remote", "add", "unreachable", path.join(scratch, "no-such-remote.git")]);
    git(repo, ["config", "--replace-all", "remote.origin.fetch", "+refs/heads/main:refs/remotes/origin/main"]);
    try {
      for (const [name, branch, commit] of [
        ["main", "main", remoteMain],
        ["origin/main", "main", remoteMain],
        ["origin/HEAD", "main", remoteMain],
        ["HEAD", "main", remoteMain],
        ["origin/table-excluded", "table-excluded", middle],
        ["origin/table-moved", "table-moved", older],
        ["origin/no-such-branch"],
        ["unreachable/main"],
        ["origin/a..b"],
      ]) {
        const now = await aw.remoteCommitNow(repo, name, 10_000);
        assert.deepEqual(now, commit ? { remote: "origin", branch, commit } : null, name);
      }
      assert.equal(git(repo, ["rev-parse", "refs/remotes/origin/table-excluded"]), remoteMain, "a tracking ref the refspec leaves out is not moved");
    } finally {
      git(repo, ["config", "--replace-all", "remote.origin.fetch", "+refs/heads/*:refs/remotes/origin/*"]);
      git(repo, ["remote", "remove", "unreachable"]);
      git(repo, ["push", "-q", "origin", "--delete", "table-moved", "table-excluded"]);
      git(repo, ["fetch", "-q", "--prune", "origin"]);
    }

    // One file under the ignored folder keeps blocking.
    const keptFile = await mergedUnderOtherName("kept-file");
    h.pulls = [keptFile.pr];
    fs.writeFileSync(path.join(keptFile.made.path, "data", "b", "c", "keep.json"), "{}\n");
    const keptRefused = await checkOnly(keptFile.made);
    assert.deepEqual(keptRefused.blockers, ["WORKTREE_IGNORED_FILES"], JSON.stringify(keptRefused));
    assert.deepEqual(keptRefused.dirty.ignoredBlocking, ["data/"]);
    fs.rmSync(path.join(keptFile.made.path, "data", "b", "c", "keep.json"));
    assert.equal((await checkOnly(keptFile.made)).wouldRemove, true);

    for (const left of [extraCommit, closed, elsewhereMerge, keptFile]) {
      const elsewhere = left === elsewhereMerge;
      h.pulls = elsewhere ? [{ ...left.pr, baseRefName: "release-elsewhere", mergeCommitOid: releaseMerge }] : [left.pr];
      const gone = await aw.removeAgentWorktree(terminalAgent, { workspaceId: left.made.workspaceId, ...(elsewhere ? { target: "release-elsewhere" } : {}) }, deps);
      assert.equal(gone.ok, true, JSON.stringify(gone));
    }
    git(repo, ["push", "-q", "origin", "--delete", "release-elsewhere"]);
    git(repo, ["fetch", "-q", "--prune", "origin"]);
    h.pulls = [];

    // A worktree the user made is theirs unless they opt in.
    const userMade = await aw.createAgentWorktree(terminalAgent, { branch: "agent/user-owned" }, deps);
    h.state.workspaces = h.state.workspaces.map((workspace) =>
      workspace.id === userMade.workspaceId
        ? { ...workspace, copyBranch: { ...workspace.copyBranch, createdBy: undefined } }
        : workspace,
    );
    assert.equal((await aw.removeAgentWorktree(terminalAgent, { workspaceId: userMade.workspaceId }, deps)).code, "WORKTREE_USER_CREATED");
    h.prefs.agentsMayRemoveUserWorktrees = true;
    assert.equal((await aw.removeAgentWorktree(terminalAgent, { workspaceId: userMade.workspaceId }, deps)).ok, true);
    h.prefs.agentsMayRemoveUserWorktrees = false;

    // Another active run's worktree is off limits.
    const owned = await aw.createAgentWorktree({ role: "manager", client: "cora", runId: "run-live" }, { branch: "agent/owned" }, deps);
    assert.equal(owned.ok, true, JSON.stringify(owned));
    h.runs.set("run-other", { id: "run-other", workspaceId: "ws-repo", status: "running" });
    assert.equal(
      (await aw.removeAgentWorktree({ role: "manager", client: "cora", runId: "run-other" }, { workspaceId: owned.workspaceId }, deps)).code,
      "WORKTREE_OWNED_BY_ACTIVE_RUN",
    );
    assert.equal((await aw.removeAgentWorktree({ role: "manager", client: "cora", runId: "run-live" }, { workspaceId: owned.workspaceId }, deps)).ok, true);

    // So is the worktree of an agent whose pane is still open, even though
    // it works there only through absolute paths.
    const paneOwned = await aw.createAgentWorktree(terminalAgent, { branch: "agent/pane-owned" }, deps);
    assert.equal(paneOwned.ok, true, JSON.stringify(paneOwned));
    const otherPane = { role: "studio", client: "codex", paneId: "pane-2" };
    h.paneWorkspace["pane-2"] = "ws-repo";
    h.sessionCwds["pane-1"] = repo;
    const paneRefused = await aw.removeAgentWorktree(otherPane, { workspaceId: paneOwned.workspaceId }, deps);
    assert.equal(paneRefused.code, "WORKTREE_OWNED_BY_LIVE_AGENT", JSON.stringify(paneRefused));
    assert.equal(paneRefused.details.ownerPaneId, "pane-1");
    assert.match(paneRefused.error, /pane-1/);
    const paneDry = await aw.removeAgentWorktree(otherPane, { workspaceId: paneOwned.workspaceId, dryRun: true }, deps);
    assert.equal(paneDry.wouldRemove, false);
    assert.ok(paneDry.blockers.includes("WORKTREE_OWNED_BY_LIVE_AGENT"));
    const paneListed = (await aw.listAgentWorktrees(otherPane, {}, deps)).worktrees.find((entry) => entry.workspaceId === paneOwned.workspaceId);
    assert.equal(paneListed.removable, false, JSON.stringify(paneListed));
    delete h.sessionCwds["pane-1"];
    h.terminals = [{ paneId: "pane-1", workspaceId: "ws-elsewhere" }];
    assert.equal(
      (await aw.removeAgentWorktree(otherPane, { workspaceId: paneOwned.workspaceId }, deps)).code,
      "WORKTREE_OWNED_BY_LIVE_AGENT",
      "a pane the renderer still shows is open",
    );
    h.terminals = [];
    // A worktree on a drive that is unmounted right now: its folder is
    // missing, but removing some other worktree must not drop its
    // registration, or its branch would look free and its work unlisted.
    const unmounted = path.join(scratch, "unmounted-drive", "wt");
    git(repo, ["worktree", "add", "-q", "-b", "on-unmounted-drive", unmounted]);
    fs.rmSync(path.dirname(unmounted), { recursive: true, force: true });
    assert.ok(isRegistered(unmounted));
    const paneClosed = await aw.removeAgentWorktree(otherPane, { workspaceId: paneOwned.workspaceId }, deps);
    assert.equal(paneClosed.ok, true, JSON.stringify(paneClosed));
    assert.ok(isRegistered(unmounted), "a removal keeps another worktree's registration");

    // A worktree deleted from disk behind Codara's back: the row goes, the
    // branch only when its tip is merged.
    const vanished = await aw.createAgentWorktree(terminalAgent, { branch: "agent/vanished" }, deps);
    commitFile(vanished.path, "v.txt", "v\n", "unmerged work");
    fs.rmSync(vanished.path, { recursive: true, force: true });
    const vanishedResult = await aw.removeAgentWorktree(terminalAgent, { workspaceId: vanished.workspaceId }, deps);
    assert.equal(vanishedResult.ok, true, JSON.stringify(vanishedResult));
    assert.equal(vanishedResult.alreadyRemoved, true);
    assert.equal(vanishedResult.branchDeleted, false);
    assert.ok(refExists(repo, "refs/heads/agent/vanished"), "unmerged work on a branch is never deleted");
    assert.equal(workspaceOf(vanished.workspaceId), undefined);
    assert.equal(isRegistered(vanished.path), false, "the vanished worktree's own registration is dropped");
    assert.ok(isRegistered(unmounted), "a missing folder elsewhere keeps its registration");
    git(repo, ["worktree", "remove", unmounted]);
    git(repo, ["branch", "-D", "on-unmounted-drive"]);

    // Recovery refs outlive a removal that fails or is cut short.
    const todayRef = (id) => `refs/codara/removed-worktrees/2026-10-12/${id}`;
    const runRecovery = (command) => {
      assert.equal(typeof command, "string", "a recovery command is given");
      const [program, ...args] = command.split(" ");
      execFileSync(program, args, { stdio: ["ignore", "pipe", "pipe"] });
    };
    const landOnMain = (branch) => {
      git(repo, ["merge", "-q", "--ff-only", branch]);
      git(repo, ["push", "-q", "origin", "main"]);
    };
    // (A folder mode cannot stop root, and Windows ignores it.)
    if (process.platform !== "win32" && process.getuid?.() !== 0) {
      // git gives up halfway (a folder it cannot delete in): it has deleted
      // files and dropped the registration, so the ref may be the last copy.
      const partial = await aw.createAgentWorktree(terminalAgent, { branch: "agent/partial" }, deps);
      commitFile(partial.path, "a-first.txt", "a\n", "first");
      const partialTip = commitFile(partial.path, "stuck/keep.txt", "k\n", "stuck");
      landOnMain("agent/partial");
      fs.chmodSync(path.join(partial.path, "stuck"), 0o555);
      let partialResult;
      try {
        partialResult = await aw.removeAgentWorktree(terminalAgent, { workspaceId: partial.workspaceId }, deps);
      } finally {
        fs.chmodSync(path.join(partial.path, "stuck"), 0o755);
      }
      assert.equal(partialResult.ok, false, JSON.stringify(partialResult));
      assert.equal(isRegistered(partial.path), false, "git dropped the registration although it failed");
      assert.equal(partialResult.recoveryRef, todayRef(partial.workspaceId), JSON.stringify(partialResult));
      assert.equal(git(repo, ["rev-parse", todayRef(partial.workspaceId)]), partialTip, "the ref of a failed removal stays");
      // The rest of the folder goes by hand; a retry drops the row and finds
      // the branch's tip already saved.
      fs.rmSync(partial.path, { recursive: true, force: true });
      const partialRetry = await aw.removeAgentWorktree(terminalAgent, { workspaceId: partial.workspaceId }, deps);
      assert.equal(partialRetry.ok, true, JSON.stringify(partialRetry));
      assert.equal(partialRetry.branchDeleted, true);
      assert.equal(git(repo, ["rev-parse", partialRetry.recoveryRef]), partialTip);
    }

    // Finding 3: a worktree removed with plain git keeps its row until the
    // rail looks again. A new worktree on the same branch name gets another
    // folder, and a removal asked for the old row leaves it alone.
    // Storage could not read its file and started empty: no worktree is made,
    // since a folder a row it could not read names could be handed out.
    const loadState = deps.loadState;
    deps.loadState = async () => ({ ...(await loadState()), [Symbol.for("codara.unreadableState")]: true });
    let unreadable;
    try {
      unreadable = await aw.createAgentWorktree(terminalAgent, { branch: "agent/unreadable" }, deps);
    } finally {
      deps.loadState = loadState;
    }
    assert.equal(unreadable.code, "WORKTREE_STATE_FAILED", JSON.stringify(unreadable));
    assert.throws(() => git(repo, ["rev-parse", "--verify", "--quiet", "refs/heads/agent/unreadable"]), "no branch is made");
    const before = await aw.createAgentWorktree(terminalAgent, { branch: "agent/reused" }, deps);
    commitFile(before.path, "r.txt", "r\n", "reused work");
    landOnMain("agent/reused");
    git(repo, ["worktree", "remove", before.path]);
    git(repo, ["branch", "-D", "agent/reused"]);
    assert.ok(workspaceOf(before.workspaceId), "its row stays");
    const after = await aw.createAgentWorktree(terminalAgent, { branch: "agent/reused" }, deps);
    assert.equal(after.ok, true, JSON.stringify(after));
    assert.notEqual(after.path, before.path, "the folder the old row names is not handed out");
    // The folder is gone and a second row names it spelled another way,
    // through a link or in other case: the removal is not bound to one row.
    const treesAlias = `${path.dirname(before.path)}-alias`;
    if (process.platform !== "win32") fs.symlinkSync(path.dirname(before.path), treesAlias);
    try {
      const spellings = [path.join(path.dirname(before.path), path.basename(before.path).toUpperCase())];
      if (process.platform !== "win32") spellings.push(path.join(treesAlias, path.basename(before.path)));
      for (const cwd of spellings) {
        h.state.workspaces.push({ ...workspaceOf(before.workspaceId), id: "ws-old-spelling", name: "old spelling", cwd });
        let spelled;
        try {
          spelled = await aw.removeAgentWorktree(terminalAgent, { workspaceId: before.workspaceId }, deps);
        } finally {
          h.state.workspaces = h.state.workspaces.filter((workspace) => workspace.id !== "ws-old-spelling");
        }
        assert.equal(spelled.code, "WORKTREE_CHANGED", `${cwd}: ${JSON.stringify(spelled)}`);
        assert.ok(workspaceOf(before.workspaceId), "its row stays");
      }
    } finally {
      fs.rmSync(treesAlias, { force: true });
    }
    const oldRow = await aw.removeAgentWorktree(terminalAgent, { workspaceId: before.workspaceId }, deps);
    assert.equal(oldRow.ok, true, JSON.stringify(oldRow));
    assert.equal(oldRow.alreadyRemoved, true);
    assert.ok(fs.existsSync(after.path), "the new worktree stays");
    assert.ok(isRegistered(after.path));
    // A second row at a worktree's folder, made while the removal waited for
    // the lock: the removal is no longer bound to one row, so it stops.
    commitFile(after.path, "r2.txt", "r2\n", "more reused work");
    landOnMain("agent/reused");
    h.afterVerify = async () => {
      h.state.workspaces.push({ ...workspaceOf(after.workspaceId), id: "ws-same-folder", name: "same folder" });
    };
    let bound;
    try {
      bound = await aw.removeAgentWorktree(terminalAgent, { workspaceId: after.workspaceId }, deps);
    } finally {
      h.afterVerify = null;
      h.state.workspaces = h.state.workspaces.filter((workspace) => workspace.id !== "ws-same-folder");
    }
    assert.equal(bound.code, "WORKTREE_CHANGED", JSON.stringify(bound));
    assert.match(bound.reason ?? bound.message ?? JSON.stringify(bound), /same folder/);
    assert.ok(fs.existsSync(after.path), "a worktree two rows name stays");
    const unbound = await aw.removeAgentWorktree(terminalAgent, { workspaceId: after.workspaceId }, deps);
    assert.equal(unbound.ok, true, JSON.stringify(unbound));

    // The folder is gone and an earlier removal of it today, cut short after
    // its ref, left the plain name on an older commit: the branch's newer tip
    // is saved under the next free name before the branch goes.
    const cut = await aw.createAgentWorktree(terminalAgent, { branch: "agent/cut-short" }, deps);
    const oldTip = commitFile(cut.path, "c1.txt", "1\n", "first");
    git(repo, ["update-ref", todayRef(cut.workspaceId), oldTip]);
    const newTip = commitFile(cut.path, "c2.txt", "2\n", "second");
    landOnMain("agent/cut-short");
    fs.rmSync(cut.path, { recursive: true, force: true });
    const cutResult = await aw.removeAgentWorktree(terminalAgent, { workspaceId: cut.workspaceId }, deps);
    assert.equal(cutResult.ok, true, JSON.stringify(cutResult));
    assert.equal(cutResult.alreadyRemoved, true);
    assert.equal(cutResult.branchDeleted, true);
    assert.equal(cutResult.recoveryRef, `${todayRef(cut.workspaceId)}-2`, JSON.stringify(cutResult));
    assert.equal(git(repo, ["rev-parse", cutResult.recoveryRef]), newTip, "the deleted branch's tip stays reachable");
    assert.equal(git(repo, ["rev-parse", todayRef(cut.workspaceId)]), oldTip, "the older ref is never moved");
    const cutRetry = await aw.removeAgentWorktree(terminalAgent, { workspaceId: cut.workspaceId }, deps);
    assert.equal(cutRetry.alreadyRemoved, true, JSON.stringify(cutRetry));
    assert.equal(cutRetry.recoveryRef, cutResult.recoveryRef, "a retry names the newest save, not the cut-short one");
    assert.equal(cutRetry.verifiedCommit, newTip);

    // Saved A, then B, and the branch went back to A: the newest name holds A.
    const flip = await aw.createAgentWorktree(terminalAgent, { branch: "agent/flip" }, deps);
    const flipA = commitFile(flip.path, "flip-a.txt", "a\n", "flip a");
    const flipB = commitFile(flip.path, "flip-b.txt", "b\n", "flip b");
    git(repo, ["update-ref", todayRef(flip.workspaceId), flipA]);
    git(repo, ["update-ref", `${todayRef(flip.workspaceId)}-2`, flipB]);
    git(flip.path, ["reset", "-q", "--hard", flipA]);
    landOnMain("agent/flip");
    const flipped = await aw.removeAgentWorktree(terminalAgent, { workspaceId: flip.workspaceId }, deps);
    assert.equal(flipped.removed, true, JSON.stringify(flipped));
    assert.equal(flipped.recoveryRef, `${todayRef(flip.workspaceId)}-3`);
    assert.equal(git(repo, ["rev-parse", flipped.recoveryRef]), flipA);
    assert.equal(refExists(repo, `${todayRef(flip.workspaceId)}-4`), false, "the newest name holds the latest save");

    // The row outlived a removal that kept its branch; the branch moved on
    // and a retry saved its new tip: a later retry reports that one, not the
    // first removal's.
    const stale = await aw.createAgentWorktree(terminalAgent, { branch: "agent/stale-answer" }, deps);
    const staleA = commitFile(stale.path, "s.txt", "a\n", "stale a");
    landOnMain("agent/stale-answer");
    const keepUpdate = deps.updateState;
    deps.updateState = async () => {
      throw new Error("disk full");
    };
    let staleFirst;
    try {
      staleFirst = await aw.removeAgentWorktree(terminalAgent, { workspaceId: stale.workspaceId, deleteBranch: false }, deps);
    } finally {
      deps.updateState = keepUpdate;
    }
    assert.equal(staleFirst.removed, true, JSON.stringify(staleFirst));
    assert.equal(staleFirst.verifiedCommit, staleA);
    const staleB = git(repo, ["commit-tree", `${staleA}^{tree}`, "-p", staleA, "-m", "stale b"]);
    git(repo, ["update-ref", "refs/heads/agent/stale-answer", staleB]);
    landOnMain("agent/stale-answer");
    const staleSecond = await aw.removeAgentWorktree(terminalAgent, { workspaceId: stale.workspaceId }, deps);
    assert.equal(staleSecond.branchDeleted, true, JSON.stringify(staleSecond));
    assert.equal(staleSecond.recoveryRef, `${todayRef(stale.workspaceId)}-2`);
    assert.equal(staleSecond.verifiedCommit, staleB, "the commit the new ref holds");
    const staleThird = await aw.removeAgentWorktree(terminalAgent, { workspaceId: stale.workspaceId }, deps);
    assert.equal(staleThird.alreadyRemoved, true, JSON.stringify(staleThird));
    assert.equal(staleThird.recoveryRef, staleSecond.recoveryRef, "a later retry names the newest save");
    assert.equal(staleThird.verifiedCommit, staleB);

    // A failed attempt saved a newer ref after the remembered removal, then
    // the row went by hand: a retry reports the newest save.
    const late = await aw.createAgentWorktree(terminalAgent, { branch: "agent/late-save" }, deps);
    const lateA = commitFile(late.path, "l.txt", "a\n", "late a");
    landOnMain("agent/late-save");
    deps.updateState = async () => {
      throw new Error("disk full");
    };
    let lateFirst;
    try {
      lateFirst = await aw.removeAgentWorktree(terminalAgent, { workspaceId: late.workspaceId, deleteBranch: false }, deps);
    } finally {
      deps.updateState = keepUpdate;
    }
    assert.equal(lateFirst.verifiedCommit, lateA, JSON.stringify(lateFirst));
    git(repo, ["worktree", "add", "-q", late.path, "agent/late-save"]);
    const lateB = commitFile(late.path, "l2.txt", "b\n", "late b");
    landOnMain("agent/late-save");
    git(repo, ["update-ref", `${todayRef(late.workspaceId)}-2`, lateB]);
    git(repo, ["worktree", "remove", "--force", late.path]);
    h.state.workspaces = h.state.workspaces.filter((workspace) => workspace.id !== late.workspaceId);
    // The kept branch moved on since: recovery must not need to reset it.
    const lateC = git(repo, ["commit-tree", `${lateB}^{tree}`, "-p", lateB, "-m", "late c"]);
    git(repo, ["update-ref", "refs/heads/agent/late-save", lateC]);
    const lateRetry = await aw.removeAgentWorktree(terminalAgent, { workspaceId: late.workspaceId }, deps);
    assert.equal(lateRetry.alreadyRemoved, true, JSON.stringify(lateRetry));
    assert.equal(lateRetry.recoveryRef, `${todayRef(late.workspaceId)}-2`, "the newest save, not the remembered one");
    assert.equal(lateRetry.verifiedCommit, lateB);
    runRecovery(lateRetry.recoverWith);
    assert.equal(git(late.path, ["rev-parse", "HEAD"]), lateB, "the command brings back the saved commit");
    assert.equal(git(repo, ["rev-parse", "refs/heads/agent/late-save"]), lateC, "and leaves the branch where it is");
    git(repo, ["worktree", "remove", "--force", late.path]);
    git(repo, ["branch", "-D", "agent/late-save"]);

    // The branch went but the row could not be dropped: a retry still names
    // the ref that holds the deleted branch's tip.
    const kept = await aw.createAgentWorktree(terminalAgent, { branch: "agent/row-kept" }, deps);
    const keptTip = commitFile(kept.path, "k.txt", "k\n", "row kept");
    landOnMain("agent/row-kept");
    deps.updateState = async () => {
      throw new Error("disk full");
    };
    let keptFirst;
    try {
      keptFirst = await aw.removeAgentWorktree(terminalAgent, { workspaceId: kept.workspaceId }, deps);
    } finally {
      deps.updateState = keepUpdate;
    }
    assert.equal(keptFirst.branchDeleted, true, JSON.stringify(keptFirst));
    const keptRetry = await aw.removeAgentWorktree(terminalAgent, { workspaceId: kept.workspaceId }, deps);
    assert.equal(keptRetry.alreadyRemoved, true, JSON.stringify(keptRetry));
    assert.equal(keptRetry.recoveryRef, keptFirst.recoveryRef);
    assert.equal(keptRetry.verifiedCommit, keptTip);
    runRecovery(keptRetry.recoverWith);
    assert.equal(git(repo, ["rev-parse", "refs/heads/agent/row-kept"]), keptTip, "the command makes the branch again");
    git(repo, ["worktree", "remove", "--force", kept.path]);
    git(repo, ["branch", "-D", "agent/row-kept"]);

    // Same, but the first removal kept the branch: a retry that keeps it
    // too still names the saved ref.
    const both = await aw.createAgentWorktree(terminalAgent, { branch: "agent/both-kept" }, deps);
    const bothTip = commitFile(both.path, "both-kept.txt", "both\n", "both kept");
    landOnMain("agent/both-kept");
    deps.updateState = async () => {
      throw new Error("disk full");
    };
    try {
      await aw.removeAgentWorktree(terminalAgent, { workspaceId: both.workspaceId, deleteBranch: false }, deps);
    } finally {
      deps.updateState = keepUpdate;
    }
    const bothRetry = await aw.removeAgentWorktree(terminalAgent, { workspaceId: both.workspaceId, deleteBranch: false }, deps);
    assert.equal(bothRetry.alreadyRemoved, true, JSON.stringify(bothRetry));
    assert.equal(bothRetry.recoveryRef, todayRef(both.workspaceId));
    assert.equal(bothRetry.verifiedCommit, bothTip);
    runRecovery(bothRetry.recoverWith);
    assert.equal(git(both.path, ["rev-parse", "--abbrev-ref", "HEAD"]), "agent/both-kept", "back on its own branch");
    git(repo, ["worktree", "remove", "--force", both.path]);
    git(repo, ["branch", "-D", "agent/both-kept"]);

    // No free name at all: the branch stays.
    const full = await aw.createAgentWorktree(terminalAgent, { branch: "agent/no-free-name" }, deps);
    const fullTip = commitFile(full.path, "f.txt", "f\n", "full");
    landOnMain("agent/no-free-name");
    for (let n = 1; n <= 20; n += 1) {
      git(repo, ["update-ref", n === 1 ? todayRef(full.workspaceId) : `${todayRef(full.workspaceId)}-${n}`, oldTip]);
    }
    fs.rmSync(full.path, { recursive: true, force: true });
    const fullResult = await aw.removeAgentWorktree(terminalAgent, { workspaceId: full.workspaceId }, deps);
    assert.equal(fullResult.ok, true, JSON.stringify(fullResult));
    assert.equal(fullResult.branchDeleted, false);
    assert.equal(fullResult.branchKeptReason, "RECOVERY_REF_FAILED");
    assert.equal(git(repo, ["rev-parse", "refs/heads/agent/no-free-name"]), fullTip, "a tip that could not be saved keeps its branch");

    // ── List ───────────────────────────────────────────────────────────────
    const listed = await aw.createAgentWorktree(terminalAgent, { branch: "agent/listed" }, deps);
    const manual = path.join(scratch, "manual-wt");
    git(repo, ["worktree", "add", "-q", manual, "-b", "manual"]);
    const list = await aw.listAgentWorktrees(terminalAgent, { checkMerge: true }, deps);
    assert.equal(list.ok, true);
    const item = list.worktrees.find((entry) => entry.workspaceId === listed.workspaceId);
    assert.equal(item.removable, true, JSON.stringify(item));
    assert.equal(item.merge.status, "merged");
    assert.equal(item.merge.proof, "ancestor");
    assert.ok(list.unmanaged.some((entry) => entry.path === manual && entry.branch === "manual"), "a hand-made worktree is listed as unmanaged");
    assert.ok(!list.unmanaged.some((entry) => entry.path === repo), "the main checkout is not a worktree to manage");

    // ── Scope edges ────────────────────────────────────────────────────────
    // Without the renderer, a pane is placed by its spawn cwd, in the deepest
    // workspace that contains it; the repository is still the git root.
    const nested = path.join(repo, "packages", "app");
    fs.mkdirSync(path.join(nested, "src"), { recursive: true });
    h.state.workspaces.push({ id: "ws-nested", name: "app", cwd: nested, color: "#123456", workers: [] });
    h.sessionCwds["pane-orphan"] = path.join(nested, "src");
    const orphanScope = await aw.resolveWorktreeScope({ role: "studio", client: "codex", paneId: "pane-orphan" }, deps);
    assert.equal(orphanScope.callerWorkspace.id, "ws-nested", "the deepest workspace wins");
    assert.equal(orphanScope.parentWorkspace.id, "ws-repo", "the repository's own workspace is the parent");
    assert.equal(orphanScope.repoCwd, repo);
    h.state.workspaces = h.state.workspaces.filter((workspace) => workspace.id !== "ws-nested");
    h.state.workspaces.push({ id: "ws-ssh", name: "ssh", cwd: "ssh://host-1/srv/app", color: "#123456", workers: [], remote: { hostId: "host-1" } });
    h.paneWorkspace["pane-ssh"] = "ws-ssh";
    assert.equal((await aw.createAgentWorktree({ role: "studio", client: "codex", paneId: "pane-ssh" }, {}, deps)).code, "WORKTREE_REMOTE_UNSUPPORTED");
    const plain = path.join(scratch, "plain");
    fs.mkdirSync(plain);
    h.state.workspaces.push({ id: "ws-plain", name: "plain", cwd: plain, color: "#123456", workers: [] });
    h.paneWorkspace["pane-plain"] = "ws-plain";
    assert.equal((await aw.listAgentWorktrees({ role: "studio", client: "codex", paneId: "pane-plain" }, {}, deps)).code, "WORKTREE_NOT_A_REPO");
    h.state.workspaces = h.state.workspaces.filter((workspace) => workspace.id !== "ws-ssh" && workspace.id !== "ws-plain");

    // ── Create edges ───────────────────────────────────────────────────────
    const rootEntries = () => (fs.existsSync(deps.worktreesRoot(repo)) ? fs.readdirSync(deps.worktreesRoot(repo)) : []);
    const entriesBefore = rootEntries();
    const injected = await aw.createAgentWorktree(terminalAgent, { branch: "agent/inject", base: "--upload-pack=touch pwned" }, deps);
    assert.equal(injected.code, "WORKTREE_BASE_NOT_FOUND", "an option-looking base is just an unknown ref");
    assert.deepEqual(rootEntries(), entriesBefore, "a refused create touches nothing on disk");
    assert.ok(!refExists(repo, "refs/heads/agent/inject"));
    assert.ok(!fs.existsSync(path.join(repo, "pwned")));

    h.prefs.copyBranchSetupCommandByRepo = { [repo]: "npm ci" };
    const twins = await Promise.all([
      aw.createAgentWorktree(terminalAgent, { branch: "agent/twin" }, deps),
      aw.createAgentWorktree(terminalAgent, { branch: "agent/twin" }, deps),
    ]);
    delete h.prefs.copyBranchSetupCommandByRepo;
    assert.deepEqual(twins.map((result) => result.ok), [true, true], JSON.stringify(twins));
    assert.deepEqual(twins.map((result) => result.created).sort(), [false, true], "two concurrent creates make one worktree");
    assert.equal(twins[0].workspaceId, twins[1].workspaceId);
    assert.equal(h.state.workspaces.filter((workspace) => workspace.copyBranch?.branch === "agent/twin").length, 1);
    assert.equal(twins[0].setupCommand, "npm ci", "the repository's setup command comes back to run");
    assert.match(twins[0].next, /codara_terminal_create/);

    const realUpdate = deps.updateState;
    deps.updateState = async () => {
      throw new Error("disk full");
    };
    const unsaved = await aw.createAgentWorktree(terminalAgent, { branch: "agent/unsaved" }, deps);
    deps.updateState = realUpdate;
    assert.equal(unsaved.code, "WORKTREE_STATE_FAILED", JSON.stringify(unsaved));
    assert.equal(unsaved.rolledBack, true);
    assert.ok(!refExists(repo, "refs/heads/agent/unsaved"), "the rollback deletes the new branch");
    assert.ok(!rootEntries().some((entry) => entry.includes("unsaved")), "the rollback deletes the directory");

    const originUrl = git(repo, ["remote", "get-url", "origin"]);
    git(repo, ["remote", "set-url", "origin", path.join(scratch, "offline.git")]);
    const offline = await aw.createAgentWorktree(terminalAgent, { branch: "agent/offline" }, deps);
    git(repo, ["remote", "set-url", "origin", originUrl]);
    assert.equal(offline.ok, true, JSON.stringify(offline));
    assert.match(offline.warnings[0], /^fetch failed/, "an unreachable remote is a warning, not a failure");

    // ── Remove: identity and local-state refusals ──────────────────────────
    const blocked = async (workspaceId, code, message) => {
      const result = await aw.removeAgentWorktree(terminalAgent, { workspaceId, discardIgnoredFiles: true }, deps);
      assert.equal(result.ok, false, `${message}: ${JSON.stringify(result)}`);
      assert.ok(result.blockers.includes(code), `${message}: ${JSON.stringify(result.blockers)}`);
      return result;
    };
    const twin = twins[0];
    git(repo, ["branch", "conflict-base", "main"]);
    const conflictWorktree = path.join(scratch, "conflict-wt");
    git(repo, ["worktree", "add", "-q", conflictWorktree, "conflict-base"]);
    commitFile(conflictWorktree, "README.md", "# theirs\n", "theirs");
    git(repo, ["worktree", "remove", conflictWorktree]);
    commitFile(twin.path, "README.md", "# ours\n", "ours");
    try {
      git(twin.path, ["rebase", "conflict-base"]);
    } catch {
      /* the conflict is the point */
    }
    await blocked(twin.workspaceId, "WORKTREE_OPERATION_IN_PROGRESS", "a rebase in progress");
    git(twin.path, ["rebase", "--abort"]);
    git(twin.path, ["reset", "-q", "--hard", "HEAD~1"]);
    git(repo, ["branch", "-D", "conflict-base"]);

    git(repo, ["worktree", "lock", twin.path]);
    await blocked(twin.workspaceId, "WORKTREE_LOCKED", "a locked worktree");
    git(repo, ["worktree", "unlock", twin.path]);
    git(twin.path, ["checkout", "-q", "--detach"]);
    await blocked(twin.workspaceId, "WORKTREE_DETACHED_HEAD", "a detached HEAD");
    git(twin.path, ["checkout", "-q", "-b", "agent/elsewhere"]);
    // Unmerged work on the other branch (a merged one is removable: see
    // test-worktree-stacked-merge.cjs).
    commitFile(twin.path, "elsewhere.txt", "unmerged\n", "elsewhere");
    const switched = await blocked(twin.workspaceId, "WORKTREE_BRANCH_MISMATCH", "another branch");
    assert.equal(switched.details.checkedOutBranch, "agent/elsewhere");
    git(twin.path, ["checkout", "-q", "agent/twin"]);
    git(repo, ["branch", "-D", "agent/elsewhere"]);

    const fakeRecord = (id, cwd, branch, extra = {}) => ({
      id,
      name: id,
      cwd,
      color: "#123456",
      workers: [],
      copyBranch: {
        repoCwd: repo,
        branch,
        city: id,
        mode: "fork",
        createdAt: "2026-10-12T09:00:00.000Z",
        createdBy: { kind: "agent", client: "test" },
        ...extra,
      },
    });
    const link = path.join(deps.worktreesRoot(repo), "linked");
    fs.symlinkSync(twin.path, link, "dir");
    h.state.workspaces.push(
      fakeRecord("ws-link", link, "agent/twin"),
      fakeRecord("ws-outside", manual, "manual"),
    );
    await blocked("ws-link", "WORKTREE_NOT_MANAGED", "a symlinked path");
    await blocked("ws-outside", "WORKTREE_NOT_MANAGED", "a path outside the managed root");
    assert.ok(fs.existsSync(twin.path) && fs.existsSync(manual), "neither target was touched");
    h.state.workspaces = h.state.workspaces.filter((workspace) => workspace.id !== "ws-link" && workspace.id !== "ws-outside");
    fs.unlinkSync(link);

    h.state.workspaces = h.state.workspaces.map((workspace) =>
      workspace.id === twin.workspaceId
        ? { ...workspace, copyBranch: { ...workspace.copyBranch, origin: { kind: "issue", repository: "o/r", number: 1 } } }
        : workspace,
    );
    await blocked(twin.workspaceId, "WORKTREE_ORIGIN_MANAGED", "an issue workspace");
    h.state.workspaces = h.state.workspaces.map((workspace) => {
      if (workspace.id !== twin.workspaceId) return workspace;
      const { origin: _origin, ...copyBranch } = workspace.copyBranch;
      return { ...workspace, copyBranch };
    });

    // ── Remove: work that git status does not show ─────────────────────────
    // discardIgnoredFiles (passed by blocked()) acknowledges none of these.
    const hidden = await aw.createAgentWorktree(terminalAgent, { branch: "agent/hidden" }, deps);
    git(hidden.path, ["update-index", "--assume-unchanged", "README.md"]);
    fs.writeFileSync(path.join(hidden.path, "README.md"), "# edited where status cannot see\n");
    let unseen = await blocked(hidden.workspaceId, "WORKTREE_DIRTY", "an assume-unchanged edit");
    assert.deepEqual(unseen.details.hiddenChanges, ["README.md"]);
    git(hidden.path, ["update-index", "--no-assume-unchanged", "README.md"]);
    git(hidden.path, ["checkout", "--", "README.md"]);
    git(hidden.path, ["update-index", "--skip-worktree", "README.md"]);
    fs.writeFileSync(path.join(hidden.path, "README.md"), "# edited where status cannot see\n");
    await blocked(hidden.workspaceId, "WORKTREE_DIRTY", "a skip-worktree edit");
    git(hidden.path, ["update-index", "--no-skip-worktree", "README.md"]);
    git(hidden.path, ["checkout", "--", "README.md"]);

    // A linked worktree inside a regenerable ignored folder, and a clone
    // inside node_modules: git worktree remove would delete both with
    // everything they hold.
    const inner = path.join(hidden.path, "dist", "inner");
    git(repo, ["worktree", "add", "-q", "-b", "agent/inner", inner]);
    fs.writeFileSync(path.join(inner, "wip.txt"), "uncommitted\n");
    unseen = await blocked(hidden.workspaceId, "WORKTREE_NESTED_REPOSITORY", "a worktree nested in an ignored folder");
    assert.deepEqual(unseen.details.nestedRepositories, [inner]);
    git(repo, ["worktree", "remove", "--force", inner]);
    git(repo, ["branch", "-D", "agent/inner"]);
    const clone = path.join(hidden.path, "node_modules", "patched-dep");
    execFileSync("git", ["init", "-q", "-b", "main", clone]);
    commitFile(clone, "fix.js", "only here\n", "local patch");
    unseen = await blocked(hidden.workspaceId, "WORKTREE_NESTED_REPOSITORY", "a clone in node_modules");
    assert.deepEqual(unseen.details.nestedRepositories, [clone]);
    fs.rmSync(path.join(hidden.path, "node_modules"), { recursive: true, force: true });

    // The scan has no depth limit: a clone five folders down is still found.
    const deepClone = path.join(hidden.path, "dist", "a", "b", "c", "d", "deep-clone");
    execFileSync("git", ["init", "-q", "-b", "main", deepClone]);
    unseen = await blocked(hidden.workspaceId, "WORKTREE_NESTED_REPOSITORY", "a clone deep in an ignored folder");
    assert.deepEqual(unseen.details.nestedRepositories, [deepClone]);
    fs.rmSync(path.join(hidden.path, "dist"), { recursive: true, force: true });

    // A walk that runs out of budget proves nothing, so it blocks instead of
    // reporting the worktree clean, and names the folder it gave up on.
    for (let i = 0; i < 6; i += 1) fs.mkdirSync(path.join(hidden.path, "node_modules", `pkg-${i}`, "lib"), { recursive: true });
    const tightDeps = { ...deps, nestedScanMaxDirs: 4 };
    const unfinished = await aw.removeAgentWorktree(
      terminalAgent,
      { workspaceId: hidden.workspaceId, discardIgnoredFiles: true },
      tightDeps,
    );
    assert.equal(unfinished.ok, false, JSON.stringify(unfinished));
    assert.ok(unfinished.blockers.includes("WORKTREE_NESTED_SCAN_INCOMPLETE"), JSON.stringify(unfinished.blockers));
    assert.equal(unfinished.code, "WORKTREE_NESTED_SCAN_INCOMPLETE");
    assert.equal(unfinished.details.unscannedFolder, "node_modules/");
    assert.match(unfinished.error, /node_modules\/ is too large or unreadable/);
    assert.ok(fs.existsSync(hidden.path), "the refused removal left the worktree in place");
    const tightList = await aw.listAgentWorktrees(terminalAgent, {}, tightDeps);
    const listedHidden = tightList.worktrees.find((item) => item.workspaceId === hidden.workspaceId);
    assert.equal(listedHidden.removable, false);
    assert.ok(listedHidden.blockers.includes("WORKTREE_NESTED_SCAN_INCOMPLETE"), JSON.stringify(listedHidden.blockers));
    const enough = await aw.removeAgentWorktree(
      terminalAgent,
      { workspaceId: hidden.workspaceId, discardIgnoredFiles: true, dryRun: true },
      { ...deps, nestedScanMaxDirs: 13 },
    );
    assert.equal(enough.dryRun, true);
    assert.ok(!enough.blockers.includes("WORKTREE_NESTED_SCAN_INCOMPLETE"), JSON.stringify(enough.blockers));
    fs.rmSync(path.join(hidden.path, "node_modules"), { recursive: true, force: true });

    // A nested repository committed as a bare gitlink: git refuses to remove
    // the worktree, so list and dry run must not call it removable.
    const vendored = path.join(hidden.path, "vendored");
    execFileSync("git", ["init", "-q", "-b", "main", vendored]);
    commitFile(vendored, "only-copy.txt", "nowhere else\n", "only copy");
    git(hidden.path, ["add", "vendored"]);
    git(hidden.path, ["commit", "-q", "-m", "vendor"]);
    git(repo, ["merge", "-q", "--ff-only", "agent/hidden"]);
    unseen = await blocked(hidden.workspaceId, "WORKTREE_SUBMODULES", "a committed nested repository");
    assert.deepEqual(unseen.details.submodules, ["vendored"]);
    assert.ok(fs.existsSync(path.join(vendored, "only-copy.txt")));
    git(repo, ["reset", "-q", "--hard", "HEAD~1"]);

    // A worktree that cannot be read is not "already removed".
    if (process.platform !== "win32" && process.getuid?.() !== 0) {
      const managedRoot = deps.worktreesRoot(repo);
      fs.chmodSync(managedRoot, 0o000);
      try {
        unseen = await aw.removeAgentWorktree(terminalAgent, { workspaceId: hidden.workspaceId }, deps);
      } finally {
        fs.chmodSync(managedRoot, 0o755);
      }
      assert.equal(unseen.code, "WORKTREE_NOT_MANAGED", JSON.stringify(unseen));
      assert.ok(workspaceOf(hidden.workspaceId), "the row stays");
      assert.ok(fs.existsSync(path.join(vendored, "only-copy.txt")));
    }

    // A caller-named target must be another branch: the worktree's own
    // branch, its pushed copy, a commit id or a revision expression would
    // prove any tip merged.
    const own = await aw.createAgentWorktree(terminalAgent, { branch: "agent/own-target" }, deps);
    const ownTip = commitFile(own.path, "own.txt", "unmerged\n", "unmerged work");
    git(repo, ["push", "-q", "origin", "agent/own-target"]);
    for (const target of ["agent/own-target", "origin/agent/own-target", ownTip, "agent/own-target~0", "refs/heads/agent/own-target"]) {
      const result = await aw.removeAgentWorktree(terminalAgent, { workspaceId: own.workspaceId, target }, deps);
      assert.equal(result.code, "WORKTREE_TARGET_NOT_FOUND", `${target}: ${JSON.stringify(result)}`);
      assert.ok(result.details.targetProblem, target);
    }
    assert.ok(fs.existsSync(path.join(own.path, "own.txt")) && refExists(repo, "refs/heads/agent/own-target"));
    git(repo, ["branch", "release", ownTip]);
    const intoRelease = await aw.removeAgentWorktree(terminalAgent, { workspaceId: own.workspaceId, target: "release" }, deps);
    assert.equal(intoRelease.ok, true, JSON.stringify(intoRelease));
    assert.equal(intoRelease.target, "release");
    assert.equal(git(repo, ["rev-parse", "release"]), ownTip, "the work lives on in the target");
    git(repo, ["branch", "-D", "release"]);
    git(repo, ["push", "-q", "origin", "--delete", "agent/own-target"]);
    git(repo, ["fetch", "-q", "--prune", "origin"]);
    // The same rule holds when only the branch is left to delete.
    const gone = await aw.createAgentWorktree(terminalAgent, { branch: "agent/gone" }, deps);
    commitFile(gone.path, "gone.txt", "unmerged\n", "unmerged work");
    fs.rmSync(gone.path, { recursive: true, force: true });
    const goneResult = await aw.removeAgentWorktree(terminalAgent, { workspaceId: gone.workspaceId, target: "agent/gone" }, deps);
    assert.equal(goneResult.alreadyRemoved, true, JSON.stringify(goneResult));
    assert.equal(goneResult.branchDeleted, false);
    assert.ok(refExists(repo, "refs/heads/agent/gone"), "an unmerged branch outlives its deleted directory");
    git(repo, ["branch", "-D", "agent/gone"]);

    // list and remove decide alike.
    fs.writeFileSync(path.join(twin.path, "scratch.txt"), "x\n");
    h.terminals = [{ paneId: "pane-twin", workspaceId: twin.workspaceId }];
    const listedTwin = (await aw.listAgentWorktrees(terminalAgent, { checkMerge: true }, deps)).worktrees.find(
      (entry) => entry.workspaceId === twin.workspaceId,
    );
    const removedTwin = await aw.removeAgentWorktree(terminalAgent, { workspaceId: twin.workspaceId }, deps);
    assert.equal(listedTwin.removable, false);
    assert.deepEqual(listedTwin.blockers, removedTwin.blockers, "list reports what remove decides");
    assert.deepEqual(removedTwin.blockers, ["WORKTREE_DIRTY", "WORKTREE_RUNNING_PANES"]);
    h.terminals = [];
    fs.rmSync(path.join(twin.path, "scratch.txt"));

    // ── Remove: edges ──────────────────────────────────────────────────────
    h.state.activeWorkspaceId = twin.workspaceId;
    const removedActive = await aw.removeAgentWorktree(terminalAgent, { workspaceId: twin.workspaceId }, deps);
    assert.equal(removedActive.ok, true, JSON.stringify(removedActive));
    assert.equal(h.state.activeWorkspaceId, "ws-repo", "an active worktree hands focus to its parent");
    assert.ok(!h.state.workspaceRailOrder.includes(twin.workspaceId));

    const keptBranch = await aw.removeAgentWorktree(terminalAgent, { workspaceId: checkedOut.workspaceId }, deps);
    assert.equal(keptBranch.ok, true, JSON.stringify(keptBranch));
    assert.equal(keptBranch.branchDeleted, false, "a checked-out existing branch is kept by default");
    assert.ok(refExists(repo, "refs/heads/existing-topic"));

    const dryBefore = fs.existsSync(offline.path);
    const offlineDry = await aw.removeAgentWorktree(terminalAgent, { workspaceId: offline.workspaceId, dryRun: true }, deps);
    assert.equal(offlineDry.wouldRemove, true, JSON.stringify(offlineDry));
    assert.equal(fs.existsSync(offline.path), dryBefore, "a dry run changes nothing");
    assert.ok(workspaceOf(offline.workspaceId), "a dry run keeps the row");
    assert.ok(refExists(repo, "refs/heads/agent/offline"));

    // Self-cleanup requires a finished branch and the original session,
    // even when a new agent takes over the same pane while waiting for git.
    {
      let session = "in-first";
      const maker = { ...terminalAgent, sessionKey: session };
      const selfDeps = { ...deps, sessionKey: async () => session, archiveRoot: () => path.join(home, "archive") };
      const work = await aw.createAgentWorktree(maker, { branch: "agent/self" }, selfDeps);
      assert.equal(work.created, true, JSON.stringify(work));
      assert.match(work.next, /action:"mine"/);
      const mine = (dryRun = false, overrides = {}) => aw.cleanupOwnWorktree(maker, work.path, dryRun, { ...selfDeps, ...overrides });
      const clean = () => aw.removeAgentWorktree(maker, { path: work.path, mine: true }, selfDeps);
      const unstarted = await mine();
      assert.equal(unstarted.code, "WORKTREE_NOT_MERGED", "unstarted work stays");
      assert.match(unstarted.reason, /starting commit/);
      commitFile(work.path, "mine.txt", "done", "agent's work");
      assert.equal((await clean()).code, "WORKTREE_NOT_MERGED", "unmerged work stays");
      git(repo, ["merge", "-q", "--ff-only", work.branch]);
      git(repo, ["push", "-q", "origin", "main", work.branch]);
      const would = await mine(true);
      assert.equal(would.wouldRemove, true, JSON.stringify(would));
      assert.ok(!JSON.stringify(would).includes(session), "the dry run does not expose a session key");
      git(repo, ["remote", "set-url", "origin", path.join(scratch, "unreachable.git")]);
      assert.equal((await mine()).code, "WORKTREE_TARGET_NOT_FOUND", "a stale tracking ref cannot prove a merge");
      git(repo, ["remote", "set-url", "origin", origin]);
      const other = await aw.cleanupOwnWorktree({ ...maker, paneId: "pane-other" }, work.path, true, {
        ...selfDeps, paneWorkspaceId: async () => "ws-repo",
      });
      assert.equal(other.code, "WORKTREE_NOT_YOURS");
      assert.equal(other.wouldRemove, false);
      assert.match(other.next, /original session/);
      if (process.platform !== "win32") {
        const alias = path.join(home, "linked-worktree");
        fs.symlinkSync(work.path, alias);
        assert.equal((await aw.cleanupOwnWorktree(maker, alias, false, selfDeps)).code, "WORKTREE_NOT_FOUND");
      }
      const mounted = await mine(true, { mountRefusal: async () => "Drive mounted at data." });
      assert.equal(mounted.wouldRemove, false);
      assert.equal(mounted.code, "WORKTREE_MOUNT_INSIDE");
      assert.match(mounted.reason, /data/);
      assert.match(mounted.next, /mounted drive/);
      const active = await mine(true, {
        loadState: async () => ({ ...h.state, activeWorkspaceId: work.workspaceId }),
      });
      assert.equal(active.code, "WORKTREE_OPEN_TABS");
      assert.match(active.reason, /on screen/);
      assert.match(active.next, /tabs and files/);
      assert.equal((await mine(false, { listRuns: async () => { throw new Error("offline"); } })).code, "WORKTREE_USAGE_UNKNOWN");
      assert.equal((await mine(false, { listRendererTerminals: async () => null })).code, "WORKTREE_USAGE_UNKNOWN");
      assert.equal((await mine(false, { sessionCwd: () => work.path })).code, "WORKTREE_CALLER_INSIDE");
      assert.equal((await mine(false, { runningServers: () => 1 })).code, "WORKTREE_IN_USE");
      assert.equal((await mine(false, { appPaths: () => [work.path] })).code, "WORKTREE_IN_USE");
      assert.equal((await mine(false, { worktreeSetup: { get: async () => ({ state: "running" }) } })).code, "WORKTREE_IN_USE");
      const otherRow = { ...h.state.workspaces[0], id: "ws-extra", name: "Other", extraFolders: [path.join(work.path, "child")] };
      h.state.workspaces.push(otherRow);
      const shared = await mine();
      assert.equal(shared.code, "WORKTREE_IN_USE");
      assert.match(shared.reason, /Other/);
      h.state.workspaces.pop();
      git(repo, ["worktree", "lock", work.path]);
      assert.equal((await mine()).code, "WORKTREE_LOCKED");
      git(repo, ["worktree", "unlock", work.path]);
      git(work.path, ["switch", "-q", "-c", "agent/switched"]);
      assert.equal((await mine()).code, "WORKTREE_BRANCH_MISMATCH");
      git(work.path, ["switch", "-q", work.branch]);
      const autostash = path.join(git(work.path, ["rev-parse", "--absolute-git-dir"]), "MERGE_AUTOSTASH");
      const tip = git(work.path, ["rev-parse", "HEAD"]);
      fs.writeFileSync(autostash, tip + "\n");
      const pending = await mine();
      assert.equal(pending.code, "WORKTREE_OPERATION_IN_PROGRESS");
      assert.match(pending.reason, /autostash/);
      assert.match(pending.next, /recover/);
      assert.equal(fs.readFileSync(autostash, "utf8").trim(), tip);
      fs.renameSync(autostash, path.join(home, "saved-stash"));
      fs.writeFileSync(path.join(work.path, "dirty"), "keep");
      const dirty = await mine(true);
      assert.equal(dirty.code, "WORKTREE_DIRTY");
      assert.match(dirty.reason, /dirty/);
      assert.equal(dirty.wouldRemove, false);
      fs.renameSync(path.join(work.path, "dirty"), path.join(work.path, ".env.local"));
      const ignored = await mine();
      assert.equal(ignored.code, "WORKTREE_IGNORED_FILES");
      assert.match(ignored.reason, /\.env\.local/);
      assert.doesNotMatch(ignored.next, /discard|delete/i);
      fs.renameSync(path.join(work.path, ".env.local"), path.join(home, "kept"));
      h.processes = [{ pid: 4242, command: "node server.js" }];
      assert.equal((await clean()).code, "WORKTREE_RUNNING_PROCESSES");
      h.processes = [];
      h.afterVerify = () => { session = "in-replaced"; };
      assert.equal((await clean()).code, "WORKTREE_CHANGED");
      h.afterVerify = null;
      assert.equal((await clean()).code, "WORKTREE_NOT_YOURS");
      assert.ok(fs.existsSync(work.path));
      session = maker.sessionKey;
      let probes = 0;
      const late = await mine(false, { sessionKey: async () => (++probes === 3 ? "next-session" : session) });
      assert.equal(late.code, "WORKTREE_CHANGED");
      assert.ok(fs.existsSync(work.path), "an owner change after the move restores the folder");
      const result = await mine();
      assert.equal(result.removed, true, JSON.stringify(result));
      assert.equal(result.branchDeleted, false);
      assert.ok(refExists(repo, "refs/heads/" + work.branch));
      assert.ok(refExists(origin, "refs/heads/" + work.branch));

      const replaced = await aw.createAgentWorktree(maker, { branch: "agent/replaced" }, selfDeps);
      const original = fs.readFileSync(path.join(replaced.path, "mine.txt"), "utf8");
      commitFile(replaced.path, "mine.txt", "experiment", "unmerged change");
      commitFile(replaced.path, "mine.txt", original, "unmerged revert");
      const unpushed = await aw.cleanupOwnWorktree(maker, replaced.path, false, selfDeps);
      assert.equal(unpushed.code, "WORKTREE_NOT_MERGED");
      assert.match(unpushed.reason, /pushed/);
      commitFile(replaced.path, "replace.txt", "merged", "replacement");
      git(repo, ["merge", "-q", "--ff-only", replaced.branch]);
      git(repo, ["push", "-q", "origin", "main"]);
      // Git can recreate both the path and the branch without Studio's row changing.
      git(repo, ["worktree", "remove", replaced.path]);
      git(repo, ["worktree", "add", "-q", replaced.path, replaced.branch]);
      const staleRow = await aw.cleanupOwnWorktree(maker, replaced.path, false, selfDeps);
      assert.equal(staleRow.code, "WORKTREE_CHANGED", JSON.stringify(staleRow));
      assert.ok(fs.existsSync(replaced.path));
      assert.ok(refExists(repo, "refs/heads/" + replaced.branch));
    }

    // ── Limit ──────────────────────────────────────────────────────────────
    const fakes = Array.from({ length: 20 }, (_, index) => ({
      id: `ws-fake-${index}`,
      name: `fake ${index}`,
      cwd: path.join(scratch, `fake-${index}`),
      color: "#000000",
      workers: [],
      copyBranch: {
        repoCwd: repo,
        branch: `agent/fake-${index}`,
        city: `fake-${index}`,
        mode: "fork",
        createdAt: new Date(Date.UTC(2026, 0, index + 1)).toISOString(),
        createdBy: { kind: "agent", client: "test" },
      },
    }));
    h.state.workspaces = [...h.state.workspaces, ...fakes];
    const limited = await aw.createAgentWorktree(terminalAgent, { branch: "agent/one-too-many" }, deps);
    assert.equal(limited.code, "WORKTREE_LIMIT");
    assert.equal(limited.limit, 20);
    assert.match(limited.error, /limit 20/);
    assert.match(limited.hint, /Settings > Git > Worktrees/);
    assert.equal(limited.oldest[0].workspaceId, "ws-fake-0");
    h.prefs.agentWorktreeLimit = 1;
    const lowered = await aw.createAgentWorktree(terminalAgent, { branch: "agent/one-too-many" }, deps);
    assert.equal(lowered.code, "WORKTREE_LIMIT");
    assert.match(lowered.error, /limit 1\)/);
    h.prefs.agentWorktreeLimit = h.state.workspaces.length + 1;
    const raised = await aw.createAgentWorktree(terminalAgent, { branch: "agent/raised-limit" }, deps);
    assert.equal(raised.ok, true, JSON.stringify(raised));
    h.prefs.agentWorktreeLimit = 1;
    const existing = await aw.createAgentWorktree(terminalAgent, { branch: "agent/raised-limit" }, deps);
    assert.equal(existing.workspaceId, raised.workspaceId, "the cap still permits returning an existing worktree");
    h.prefs.agentWorktreeLimit = 0;
    const unlimited = await aw.createAgentWorktree(terminalAgent, { branch: "agent/unlimited" }, deps);
    assert.equal(unlimited.ok, true, JSON.stringify(unlimited));
    h.state.workspaces = h.state.workspaces.filter((workspace) => !workspace.id.startsWith("ws-fake-"));

    // ── Branch compare-and-delete ──────────────────────────────────────────
    git(repo, ["branch", "cad", "HEAD~1"]);
    const moved = await branches.deleteBranchIfAt(repo, "cad", git(repo, ["rev-parse", "HEAD"]));
    assert.deepEqual([moved.ok, moved.reason], [false, "BRANCH_MOVED"]);
    assert.equal((await branches.deleteBranchIfAt(repo, "manual", git(repo, ["rev-parse", "manual"]))).reason, "BRANCH_CHECKED_OUT");
    assert.equal((await branches.deleteBranchIfAt(repo, "cad", git(repo, ["rev-parse", "cad"]))).ok, true);
    assert.ok(!refExists(repo, "refs/heads/cad"));

    // ── Audit log ──────────────────────────────────────────────────────────
    const auditLines = fs.readFileSync(auditFile, "utf8").trim().split("\n").map((line) => JSON.parse(line));
    assert.ok(auditLines.some((entry) => entry.action === "create" && entry.outcome === "created"));
    assert.ok(auditLines.some((entry) => entry.action === "remove" && entry.outcome === "removed" && entry.recoveryRef));
    assert.ok(auditLines.some((entry) => entry.outcome === "refused" && entry.code === "WORKTREE_NOT_MERGED"));
    assert.ok(auditLines.some((entry) => entry.outcome === "dry-run"));
    assert.equal(fs.statSync(auditFile).mode & 0o777, 0o600, "the audit log is private");
    const rotating = path.join(scratch, "rotate", "audit.jsonl");
    fs.mkdirSync(path.dirname(rotating), { recursive: true });
    fs.writeFileSync(rotating, "x".repeat(5 * 1024 * 1024));
    await aw.createWorktreeAuditLog(rotating)({ action: "create", outcome: "refused", code: "WORKTREE_LIMIT", caller: terminalAgent });
    assert.ok(fs.existsSync(`${rotating}.1`), "a full log rotates");
    assert.equal(fs.readFileSync(rotating, "utf8").trim().split("\n").length, 1);

    // ── Pure helpers ───────────────────────────────────────────────────────
    const packages = (dir) => dir === "packages/a" || dir === "packages/web";
    for (const entry of [
      "node_modules/",
      "packages/a/node_modules/",
      "dist/",
      "src/x.pyc",
      ".DS_Store",
      "tsconfig.tsbuildinfo",
      "test-results/",
      "playwright-report/",
      "packages/web/test-results/",
      ".ruff_cache/",
      ".husky/_/",
      ".husky/_/pre-commit",
      ".husky/_/.gitignore",
      "packages/web/.husky/_/h",
    ]) {
      assert.equal(aw.isRegenerableIgnored(entry, [], packages), true, `${entry} regenerates`);
    }
    for (const entry of [
      ".env.local",
      "secrets/",
      "notes.md",
      "config/credentials.json",
      // Only at the root or a package root: git lists a wholly ignored folder as one entry.
      "docs/test-results/",
      "packages/b/node_modules/",
      // A file inside a folder that is not ignored as a whole is that file, not the folder.
      "dist/.env",
      "test-results/.env.production",
      // husky's own folder, only where husky puts it, and never a secret in it.
      ".husky/_/.env",
      ".husky/pre-commit",
      "docs/.husky/_/",
      "packages/b/.husky/_/h",
    ]) {
      assert.equal(aw.isRegenerableIgnored(entry, [], packages), false, `${entry} is kept`);
    }
    assert.equal(aw.isRegenerableIgnored(".env", ["*.pyc"]), false, "no built-in pattern makes a .env regenerable");
    assert.equal(aw.isRegenerableIgnored("test-results/.env.local", [".env.local"]), true, "the user's own pattern can");
    assert.equal(aw.isRegenerableIgnored("packages/a/node_modules/"), false, "without package roots, the root only");
    for (const name of [
      ".env",
      ".env.local",
      ".env.production.local",
      ".ENV",
      ".env-staging",
      ".envrc",
      "server.pem",
      "tls.key",
      "id_rsa",
      "id_ed25519",
      ".npmrc",
      ".netrc",
    ]) {
      assert.equal(aw.isSecretFile(name), true, name);
    }
    for (const name of [".env.example", ".env-sample", ".env.template", "env.ts", "id_rsa.pub", "keys.json", "monkey.ts"]) {
      assert.equal(aw.isSecretFile(name), false, name);
    }
    for (const name of ["id_rsa", "deploy.pem", ".npmrc"]) {
      assert.equal(aw.isRegenerableIgnored(name), false, `${name} is never regenerable by the built-in list`);
    }
    {
      const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "codara-pkg-root-"));
      fs.mkdirSync(path.join(rootDir, "packages", "web"), { recursive: true });
      fs.writeFileSync(path.join(rootDir, "packages", "web", "package.json"), "{}");
      const tester = aw.packageRootTester(rootDir);
      assert.equal(tester("packages/web"), true);
      assert.equal(tester("packages"), false);
      fs.rmSync(rootDir, { recursive: true, force: true });
    }
    assert.equal(aw.isRegenerableIgnored("generated/", ["generated/"]), true);
    assert.equal(aw.isRegenerableIgnored("out.log", ["*.log"]), true);

    const order = [];
    const first = aw.withRepoLock("k", async () => {
      order.push("first:start");
      await new Promise((resolve) => setTimeout(resolve, 80));
      order.push("first:end");
    });
    const timedOut = aw.withRepoLock("k", async () => order.push("never"), { waitMs: 10 });
    const third = aw.withRepoLock("k", async () => order.push("third"));
    await assert.rejects(timedOut, (err) => err instanceof aw.RepoLockTimeoutError);
    await Promise.all([first, third]);
    assert.deepEqual(order, ["first:start", "first:end", "third"], "one at a time, and a timed-out waiter never blocks the next");
    await aw.withRepoLock("other", async () => order.push("parallel"));

    // ── Process scan ───────────────────────────────────────────────────────
    if (process.platform === "linux" || process.platform === "darwin") {
      const busy = path.join(scratch, "busy");
      fs.mkdirSync(busy);
      const child = spawn("sleep", ["30"], { cwd: busy, stdio: "ignore" });
      children.push(child);
      await new Promise((resolve) => setTimeout(resolve, 200));
      const foreign = await aw.scanProcessesUnderCwd(busy, { appPid: 2 ** 22 + 7, sessionPids: [] });
      assert.ok(foreign && foreign.some((entry) => entry.pid === child.pid), "a process in the directory is found");
      const own = await aw.scanProcessesUnderCwd(busy, { appPid: process.pid, sessionPids: [] });
      assert.ok(own && !own.some((entry) => entry.pid === child.pid), "Codara's own helpers are not counted");
      const inSession = await aw.scanProcessesUnderCwd(busy, { appPid: process.pid, sessionPids: [child.pid] });
      assert.ok(inSession && inSession.some((entry) => entry.pid === child.pid), "a terminal session's process is counted");
    }

    console.log("PASS: agent worktrees (create, list, remove, proofs, refusals, audit, lock, scan)");
  } finally {
    for (const child of children) child.kill("SIGKILL");
    fs.rmSync(scratch, { recursive: true, force: true });
    fs.rmSync(outFile, { force: true });
    fs.rmSync(branchesOut, { force: true });
  }
}

main().catch((err) => {
  console.error("FAIL:", err);
  process.exit(1);
});

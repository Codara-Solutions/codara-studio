// Integration test for freeing the space of old worktrees
// (src/main/worktree-cleanup/old-packages.ts), against throwaway git
// repositories and an in-memory AppState. A fake home and git config: nothing
// reads or writes the user's own. It runs under the Electron binary as Node,
// whose fs reads an .asar file as a folder and could not delete one.
const assert = require("node:assert/strict");
const { execFileSync, spawnSync } = require("node:child_process");
const fs = process.versions.electron ? require("original-fs") : require("node:fs");
const os = require("node:os");
const path = require("node:path");

const ROOT = path.join(__dirname, "..");
const DAY = 24 * 60 * 60_000;
const git = (cwd, args) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

async function bundle(entry) {
  const cacheDir = path.join(ROOT, "node_modules", ".cache");
  fs.mkdirSync(cacheDir, { recursive: true });
  const outfile = path.join(cacheDir, `old-packages-${path.basename(entry, ".ts")}-${process.pid}.cjs`);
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

// The smallest .asar archive: two length headers around the JSON index.
function writeAsar(file) {
  const json = Buffer.from(JSON.stringify({ files: { "main.js": { size: 0, offset: "0" } } }));
  const padded = Math.ceil(json.length / 4) * 4;
  const header = Buffer.alloc(16 + padded);
  [4, 8 + padded, 4 + padded, json.length].forEach((value, index) => header.writeUInt32LE(value, index * 4));
  json.copy(header, 16);
  fs.writeFileSync(file, header);
  assert.ok(require("node:fs").statSync(file).isDirectory(), "Electron reads the archive as a folder");
}

async function main() {
  const [packages, trees] = await Promise.all([bundle("src/main/worktree-cleanup/old-packages.ts"), bundle("src/main/git-worktrees.ts")]);
  const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "codara-old-packages-")));
  try {
    const home = path.join(scratch, "home");
    const repo = path.join(scratch, "repo");
    const gitConfig = path.join(scratch, "gitconfig");
    fs.mkdirSync(home);
    fs.writeFileSync(gitConfig, "[user]\n\tname = Test\n\temail = test@example.com\n");
    Object.assign(process.env, { GIT_CONFIG_GLOBAL: gitConfig, GIT_CONFIG_NOSYSTEM: "1", HOME: home });
    const write = (file, text = "x\n") => {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, text);
    };
    execFileSync("git", ["init", "-q", "-b", "main", repo]);
    write(path.join(repo, ".gitignore"), "node_modules\n.next/\n.env.local\ndata/\ntarget/\n");
    write(path.join(repo, "a.txt"));
    git(repo, ["add", "."]);
    git(repo, ["commit", "-qm", "init"]);

    let state = { workspaces: [{ id: "ws-repo", name: "Repo", cwd: repo, color: "#123456", workers: [] }], activeWorkspaceId: "ws-repo" };
    let held = false;
    let processes = [];
    // Everything made here is a month old by this clock.
    let now = Date.now() + 30 * DAY;
    const deps = {
      codaraHome: () => home,
      loadState: async () => structuredClone(state),
      updateState: async () => assert.fail("the rows stay"),
      publishState: () => undefined,
      invalidateGitCache: () => undefined,
      listRuns: async () => [],
      sessionCwd: () => null,
      sessionsUnderCwd: () => [],
      listRendererTerminals: async () => [],
      workspaceHeld: async () => held,
      processesUnderCwds: async (dirs) => new Map(dirs.map((dir) => [dir, processes])),
      runningServers: () => 0,
      pullRequests: async () => ({ open: [], merged: [] }),
      regenerableIgnored: async () => [],
      appPaths: () => [path.join(scratch, "app-not-here")],
      isProtectedPath: () => false,
      audit: async () => undefined,
      now: () => new Date(now),
    };
    const worktree = (id, kind = "agent") => {
      const dir = path.join(trees.managedWorktreesRoot(home, repo), id);
      fs.mkdirSync(path.dirname(dir), { recursive: true });
      git(repo, ["worktree", "add", "-q", dir, "-b", `feature/${id}`]);
      write(path.join(dir, "node_modules", ".package-lock.json"), "{}");
      write(path.join(dir, "node_modules", "x", "index.js"));
      state.workspaces.push({
        id, name: `Work ${id}`, cwd: dir, color: "#123456", workers: [],
        copyBranch: { repoCwd: repo, branch: `feature/${id}`, baseBranch: "main", city: id, mode: "fork", createdAt: new Date().toISOString(), createdBy: { kind } },
      });
      return dir;
    };
    const pass = (enabled = true) => packages.freeOldPackages(deps, async () => enabled);
    const files = (dir, under = "") =>
      fs.readdirSync(path.join(dir, under), { withFileTypes: true })
        .flatMap((entry) => (entry.isDirectory() ? files(dir, `${under}${entry.name}/`) : [under + entry.name]))
        .sort();

    const dir = worktree("full");
    const mine = worktree("mine", "user");
    write(path.join(dir, "app", "node_modules", ".modules.yaml"));
    write(path.join(dir, ".next", "BUILD_ID"));
    fs.mkdirSync(path.join(dir, "node_modules", "electron"));
    writeAsar(path.join(dir, "node_modules", "electron", "default_app.asar"));
    write(path.join(dir, "node_modules", "read-only", "index.js"));
    fs.chmodSync(path.join(dir, "node_modules", "read-only"), 0o555);
    // Node goes on deleting these after it gave up on the read-only one.
    for (let n = 0; n < 300; n += 1) write(path.join(dir, "node_modules", `package-${n}`, "lib", "index.js"));
    // All of this stays: work, private files, and folders no tool marked as its own.
    write(path.join(dir, "a.txt"), "staged\n");
    git(dir, ["add", "a.txt"]);
    write(path.join(dir, "a.txt"), "edited\n");
    write(path.join(dir, "new.txt"));
    write(path.join(dir, ".env.local"), "PORT=1\n");
    write(path.join(dir, "data", "node_modules", ".package-lock.json"));
    write(path.join(dir, "target", ".env"));
    write(path.join(dir, "tools", "node_modules", "by-hand.js"));
    // A link to the main checkout's packages.
    write(path.join(repo, "node_modules", ".package-lock.json"));
    fs.mkdirSync(path.join(dir, "linked"));
    fs.symlinkSync(path.join(repo, "node_modules"), path.join(dir, "linked", "node_modules"), "junction");
    const status = git(dir, ["status", "--porcelain"]);
    const all = files(dir);

    const stays = async (why, enabled) => {
      assert.deepEqual(await pass(enabled), [], why);
      assert.deepEqual(files(dir), all, why);
    };
    await stays("off", false);
    held = true;
    await stays("open tab");
    held = false;
    if (process.platform !== "win32") {
      processes = [{ pid: 4242, name: "node" }];
      await stays("a program runs in it");
      processes = [];
    }
    state.activeWorkspaceId = "full";
    await stays("on screen");
    state.activeWorkspaceId = "ws-repo";
    git(repo, ["worktree", "lock", dir]);
    await stays("locked");
    git(repo, ["worktree", "unlock", dir]);
    now = Date.now() + 6 * DAY;
    await stays("used this week");
    now = Date.now() + 30 * DAY;
    console.log("ok - a worktree that is used, recent, locked or on screen keeps everything");

    assert.deepEqual(await pass(), ["Work full"]);
    assert.deepEqual(
      files(dir),
      all.filter((file) => !/^(node_modules|app\/node_modules|\.next)\//.test(file)),
      "only packages and caches are gone",
    );
    assert.equal(git(dir, ["status", "--porcelain"]), status);
    assert.equal(git(dir, ["show", ":a.txt"]), "staged");
    assert.ok(fs.existsSync(path.join(repo, "node_modules", ".package-lock.json")), "the main checkout keeps its packages");
    assert.ok(fs.existsSync(path.join(mine, "node_modules")), "a worktree the user made is left alone");
    assert.ok(!fs.existsSync(path.join(home, "worktrees", ".removed-packages")));
    console.log("ok - an old worktree loses its packages and nothing else");

    assert.equal(await packages.packagesMissing(state, "mine"), false);
    assert.equal(await packages.packagesMissing(state, "full"), true);
    assert.equal(await packages.packagesMissing(state, "full"), false, "said once");
    write(path.join(dir, "node_modules", ".package-lock.json"));
    const installed = new Date(now - DAY);
    fs.utimesSync(path.join(dir, "node_modules", ".package-lock.json"), installed, installed);
    assert.deepEqual(await pass(), [], "packages installed again yesterday stay");
    console.log("ok - opening it says once that packages are missing, and new ones are not taken again at once");
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

if (process.versions.electron) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
} else {
  const run = spawnSync(require("electron"), [__filename], { stdio: "inherit", env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" } });
  process.exit(run.status ?? 1);
}

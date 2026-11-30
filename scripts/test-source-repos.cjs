"use strict";
// Which repository Source Control shows (DESIGN.md, "Source Control",
// "Parent folders and agents elsewhere"): the bounded scan in
// src/main/source-repos.ts against a throwaway folder (depth, skipped
// folders, a symbolic link out of the workspace, the cap, the time limit, no
// git process), and the choice rules in src/shared/source-repo.ts.
//
//   node scripts/test-source-repos.cjs

const assert = require("node:assert/strict");
const childProcess = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const esbuild = require("esbuild");

const ROOT = path.resolve(__dirname, "..");

// The scan must never start a process: every spawn is recorded.
const spawned = [];
const watchedChildProcess = new Proxy(childProcess, {
  get(target, key) {
    const value = target[key];
    if (typeof value !== "function") return value;
    return (...args) => {
      spawned.push(String(key));
      return value(...args);
    };
  },
});
const watchedRequire = (name) =>
  name === "node:child_process" || name === "child_process" ? watchedChildProcess : require(name);

async function load() {
  const out = await esbuild.build({
    stdin: {
      contents: `
        export * from "./main/source-repos";
        export * from "./shared/source-repo";
      `,
      resolveDir: path.join(ROOT, "src"),
      loader: "ts",
    },
    bundle: true,
    write: false,
    platform: "node",
    format: "cjs",
    alias: { "@shared": path.join(ROOT, "src/shared") },
    logLevel: "silent",
  });
  const mod = { exports: {} };
  new Function("module", "exports", "require", out.outputFiles[0].text)(mod, mod.exports, watchedRequire);
  return mod.exports;
}

function repo(dir, asFile = false) {
  fs.mkdirSync(dir, { recursive: true });
  if (asFile) fs.writeFileSync(path.join(dir, ".git"), "gitdir: /tmp/fake-home/elsewhere/.git/worktrees/x\n");
  else fs.mkdirSync(path.join(dir, ".git"));
  fs.writeFileSync(path.join(dir, "README.md"), "# fixture\n");
}

async function main() {
  const lib = await load();
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "codara-source-repos-")));
  try {
    const work = path.join(base, "work");
    const outside = path.join(base, "outside");
    repo(path.join(work, "alpha"));
    repo(path.join(work, "beta"));
    repo(path.join(work, "clients", "acme", "site"));
    repo(path.join(work, "linked-worktree"), true);
    // Three folders below the workspace is the limit; four is too deep.
    repo(path.join(work, "a", "b", "c", "too-deep"));
    // Dependency, build and hidden folders are skipped.
    repo(path.join(work, "node_modules", "left-pad"));
    repo(path.join(work, "dist", "bundle"));
    repo(path.join(work, ".cache", "mirror"));
    // A repository inside a found one is not looked for.
    repo(path.join(work, "alpha", "packages", "inner"));
    // A link out of the workspace is never followed.
    repo(path.join(outside, "secret-repo"));
    fs.symlinkSync(outside, path.join(work, "shortcut"));
    fs.symlinkSync(path.join(outside, "secret-repo"), path.join(work, "shortcut-repo"));

    {
      const { repos, truncated } = await lib.scanRepos(work);
      assert.deepEqual(
        repos.map((dir) => path.relative(work, dir)).sort(),
        ["alpha", "beta", path.join("clients", "acme", "site"), "linked-worktree"],
        "finds repositories up to three folders down, a worktree's .git file too",
      );
      assert.equal(truncated, false);
      assert.ok(!repos.some((dir) => dir.startsWith(outside)), "never follows a link out of the workspace");
    }

    {
      const { repos, truncated } = await lib.scanRepos(work, { maxDepth: 1 });
      assert.deepEqual(repos.map((dir) => path.basename(dir)).sort(), ["alpha", "beta", "linked-worktree"]);
      assert.equal(truncated, false);
    }

    {
      const { repos, truncated } = await lib.scanRepos(work, { cap: 2 });
      assert.equal(repos.length, 2, "stops at the cap");
      assert.equal(truncated, true);
    }

    {
      // A clock that moves 100 ms per look: a 250 ms limit allows three folders.
      let clock = 0;
      const { repos, truncated } = await lib.scanRepos(work, { timeLimitMs: 250, now: () => (clock += 100) });
      assert.equal(truncated, true, "stops at the time limit");
      assert.ok(repos.length < 4);
    }

    {
      // Another mount (a network or cloud drive) is not entered.
      const mounted = path.join(work, "beta");
      const io = {
        readdir: (dir) => fs.promises.readdir(dir, { withFileTypes: true }),
        device: async (dir) => (dir === mounted ? 99 : 1),
      };
      const { repos } = await lib.scanRepos(work, { io });
      assert.ok(!repos.includes(mounted), "a folder on another device is skipped");
      assert.ok(repos.includes(path.join(work, "alpha")));
    }

    {
      // A folder that never answers: the time limit still returns what was found.
      const stuck = path.join(work, "clients");
      const io = {
        readdir: (dir) => (dir === stuck ? new Promise(() => {}) : fs.promises.readdir(dir, { withFileTypes: true })),
        device: async () => 1,
      };
      const started = Date.now();
      const { repos, truncated } = await lib.scanRepos(work, { io, timeLimitMs: 200 });
      assert.ok(Date.now() - started < 1_000, "returns at the time limit");
      assert.equal(truncated, true);
      assert.ok(repos.includes(path.join(work, "alpha")), "keeps what it found before the stuck folder");
    }

    {
      // A workspace folder on a network or cloud file system is not walked.
      const io = { readdir: (dir) => fs.promises.readdir(dir, { withFileTypes: true }), device: async () => 1, remote: async () => true };
      assert.deepEqual((await lib.scanRepos(work, { io })).repos, []);
    }

    {
      // A folder that never answers holds one read, however often the panel asks.
      const stuck = path.join(work, "clients");
      let stuckReads = 0;
      const io = {
        readdir: (dir) => {
          if (dir !== stuck) return fs.promises.readdir(dir, { withFileTypes: true });
          stuckReads += 1;
          return new Promise(() => {});
        },
        device: async () => 1,
        remote: async () => false,
      };
      const root = fs.realpathSync(work);
      const first = lib.cachedScan(root, { io, timeLimitMs: 150 });
      const second = lib.cachedScan(root, { io, timeLimitMs: 150 });
      const [a, b] = await Promise.all([first, second]);
      assert.equal(a.truncated, true);
      assert.deepEqual(a, b);
      await lib.cachedScan(root, { io, timeLimitMs: 150 });
      assert.equal(stuckReads, 1, "one stuck read, not one per ask");
    }

    {
      // A pick deeper than the scan looks is kept while it is a repository root.
      const deep = path.join(work, "a", "b", "c", "too-deep");
      assert.equal((await lib.sourceRepoScan(work, [], deep)).picked, deep);
      assert.equal((await lib.sourceRepoScan(work, [], path.join(work, "a"))).picked, null);
      // A pick outside the workspace folder is not confirmed, repository or not:
      // only a pane of the workspace working there keeps it on screen.
      assert.equal((await lib.sourceRepoScan(work, [], path.join(outside, "secret-repo"))).picked, null);
      assert.equal((await lib.sourceRepoScan(work, [], `${work}-old`)).picked, null);
      // Through a link to the workspace, a pick in the resolved spelling still counts.
      const viaLink = path.join(base, "work-link");
      fs.symlinkSync(work, viaLink);
      assert.equal((await lib.sourceRepoScan(viaLink, [], deep)).picked, deep);
    }

    {
      // A workspace opened through a link to another disk: the folders it leads
      // to are on that disk, and the scan still walks them.
      const shm = "/dev/shm";
      if (fs.existsSync(shm)) {
        const disk = fs.mkdtempSync(path.join(shm, "codara-source-repos-"));
        try {
          repo(path.join(disk, "gamma"));
          const link = path.join(base, "other-disk");
          fs.symlinkSync(disk, link);
          if (fs.lstatSync(link).dev !== fs.statSync(disk).dev) {
            const { repos } = await lib.scanRepos(link);
            assert.deepEqual(repos, [path.join(link, "gamma")], "the link's own device does not hide the folder it leads to");
          }
        } finally {
          fs.rmSync(disk, { recursive: true, force: true });
        }
      }
    }

    {
      assert.equal(await lib.repoRootOf(path.join(work, "alpha", "src", "deep")), path.join(work, "alpha"));
      assert.equal(await lib.repoRootOf(path.join(work, "linked-worktree")), path.join(work, "linked-worktree"));
      const scan = await lib.sourceRepoScan(work, [path.join(work, "beta"), "relative/path"]);
      assert.deepEqual(Object.keys(scan.panes), [path.join(work, "beta")], "only absolute pane folders are looked up");
      assert.equal(scan.panes[path.join(work, "beta")], path.join(work, "beta"));
      assert.equal(scan.workspaceReal, null, "no link, no second spelling");
    }

    {
      // A workspace opened through a link: pane folders come resolved from the
      // system, their repositories take the workspace's spelling.
      const linked = path.join(base, "linked-work");
      fs.symlinkSync(work, linked);
      const paneDir = path.join(work, "alpha", "src");
      const scan = await lib.sourceRepoScan(linked, [paneDir]);
      assert.equal(scan.workspaceReal, work);
      assert.equal(scan.panes[paneDir], path.join(linked, "alpha"));
      const inRepo = await lib.sourceRepoScan(path.join(linked, "alpha"), [paneDir]);
      assert.equal(inRepo.workspaceRepo, path.join(linked, "alpha"));
      assert.equal(inRepo.panes[paneDir], path.join(linked, "alpha"), "the same choice as the workspace: no hint");
      assert.equal(lib.respell(path.join(base, "elsewhere"), work, linked), path.join(base, "elsewhere"));
      assert.equal(lib.respell(`${work}-old/x`, work, linked), `${work}-old/x`, "a sibling sharing the prefix is not respelled");
    }
    assert.deepEqual(spawned, [], "no process started: no git, no shell");
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }

  // The choice rules, on invented folders.
  const W = "/tmp/fake-home/work";
  const A = `${W}/alpha`;
  const B = `${W}/beta`;
  const T = "/tmp/fake-home/worktrees/alpha-fix";
  const scanOf = (workspaceRepo, panes, found = [A, B]) => ({ workspaceRepo, found, panes });

  {
    // A folder that is not a repository follows the active pane.
    const facts = {
      workspaceCwd: W,
      scan: scanOf(null, { [`${B}/src`]: B, [A]: A }),
      panes: [
        { paneId: "p1", cwd: A },
        { paneId: "p2", cwd: `${B}/src` },
      ],
      activePaneId: "p2",
      picked: null,
    };
    const view = lib.chooseSourceRepo(facts);
    assert.equal(view.shown, B);
    assert.equal(view.elsewhere, null);
    assert.deepEqual(view.choices, [
      { path: A, kind: "pane" },
      { path: B, kind: "pane" },
    ]);
    assert.equal(lib.chooseSourceRepo({ ...facts, activePaneId: "p1" }).shown, A);
    // No active pane (a chat tab is in front): the first pane in a repository.
    assert.equal(lib.chooseSourceRepo({ ...facts, activePaneId: null }).shown, A);
    // A pick holds, and the active pane elsewhere shows as a hint.
    const picked = lib.chooseSourceRepo({ ...facts, picked: A });
    assert.equal(picked.shown, A);
    assert.equal(picked.picked, true);
    assert.equal(picked.elsewhere, B);
    // Picking in such a folder is remembered even when it matches the pane.
    assert.equal(lib.pickToRemember(facts, B), B);
    assert.equal(lib.pickToRemember(facts, null), null);
    // A pick that is no longer offered is ignored.
    assert.equal(lib.chooseSourceRepo({ ...facts, picked: "/tmp/fake-home/gone" }).shown, B);
    // No pane in a repository: nothing shown, the found ones offered.
    const quiet = lib.chooseSourceRepo({ ...facts, scan: scanOf(null, {}), panes: [], activePaneId: null });
    assert.equal(quiet.shown, null);
    assert.deepEqual(quiet.choices.map((choice) => choice.kind), ["found", "found"]);
  }

  {
    // A workspace that is a repository shows itself; a pane elsewhere is a hint.
    const facts = {
      workspaceCwd: A,
      scan: scanOf(A, { [A]: A, [`${A}/src`]: A, [T]: T }, []),
      panes: [
        { paneId: "p1", cwd: `${A}/src` },
        { paneId: "p2", cwd: T },
      ],
      activePaneId: "p2",
      picked: null,
    };
    const view = lib.chooseSourceRepo(facts);
    assert.equal(view.shown, A);
    assert.equal(view.elsewhere, T);
    assert.deepEqual(view.choices, [
      { path: A, kind: "workspace" },
      { path: T, kind: "pane" },
    ]);
    // Every pane inside it: one choice, no hint, nothing changes.
    const single = lib.chooseSourceRepo({ ...facts, panes: [facts.panes[0]], activePaneId: "p1" });
    assert.deepEqual(single, { shown: A, picked: false, choices: [{ path: A, kind: "workspace" }], elsewhere: null, truncated: false });
    assert.equal(lib.repoLineVisible(single, A), false);
    // Picking the worktree holds; picking the workspace again clears the pick.
    assert.equal(lib.pickToRemember(facts, T), T);
    assert.equal(lib.chooseSourceRepo({ ...facts, picked: T }).shown, T);
    assert.equal(lib.chooseSourceRepo({ ...facts, picked: T }).elsewhere, null);
    assert.equal(lib.pickToRemember(facts, A), null);
  }

  {
    // A workspace opened below its repository's root: git keeps running in
    // the workspace folder, and a pane at the root is the same repository.
    const sub = `${A}/packages/app`;
    const view = lib.chooseSourceRepo({
      workspaceCwd: sub,
      scan: scanOf(A, { [A]: A }, []),
      panes: [{ paneId: "p1", cwd: A }],
      activePaneId: "p1",
      picked: null,
    });
    assert.equal(view.shown, sub);
    assert.equal(view.elsewhere, null);
    assert.equal(view.choices.length, 1);
  }

  {
    // In a folder that is not a repository, a pane's repository outside it is
    // offered, never followed by itself: git does not run there unasked.
    const facts = {
      workspaceCwd: W,
      scan: scanOf(null, { [A]: A, [T]: T }),
      panes: [
        { paneId: "p1", cwd: T },
        { paneId: "p2", cwd: A },
      ],
      activePaneId: "p1",
      picked: null,
    };
    const view = lib.chooseSourceRepo(facts);
    assert.equal(view.shown, A, "the first pane inside the folder, not the active one outside");
    assert.equal(view.elsewhere, T);
    const alone = lib.chooseSourceRepo({ ...facts, panes: [facts.panes[0]] });
    assert.equal(alone.shown, null);
    assert.equal(alone.elsewhere, T);
    assert.ok(alone.choices.some((choice) => choice.path === T));
    // A sibling folder that shares the name's start is outside too.
    const sibling = "/tmp/fake-home/work-old/repo";
    const next = lib.chooseSourceRepo({ ...facts, scan: scanOf(null, { [sibling]: sibling }), panes: [{ paneId: "p1", cwd: sibling }] });
    assert.equal(next.shown, null);
    // The user picks it: then it shows.
    assert.equal(lib.chooseSourceRepo({ ...facts, picked: T }).shown, T);
    // The pane that worked there closes: the pick no longer holds, even if
    // main were to confirm it, and git does not run there.
    const gone = { ...facts, scan: { ...scanOf(null, { [A]: A }), picked: T }, panes: [facts.panes[1]], activePaneId: "p2", picked: T };
    const afterClose = lib.chooseSourceRepo(gone);
    assert.equal(afterClose.shown, A);
    assert.equal(afterClose.picked, false);
    assert.ok(!afterClose.choices.some((choice) => choice.path === T));
    // Through a link to the workspace, a pick in the resolved spelling is inside.
    const real = "/tmp/fake-home/real-work";
    const linked = lib.chooseSourceRepo({ ...gone, scan: { ...gone.scan, picked: `${real}/deep`, workspaceReal: real }, picked: `${real}/deep` });
    assert.equal(linked.shown, `${real}/deep`);
  }

  {
    // A pick the scan no longer lists (cut short) holds while main says it is a repository.
    const deep = `${W}/a/b/c/d/deep`;
    const facts = { workspaceCwd: W, scan: { ...scanOf(null, {}), truncated: true, picked: deep }, panes: [], activePaneId: null, picked: deep };
    const view = lib.chooseSourceRepo(facts);
    assert.equal(view.shown, deep);
    assert.equal(view.truncated, true);
    assert.equal(lib.chooseSourceRepo({ ...facts, scan: { ...facts.scan, picked: null } }).shown, null);
  }

  {
    // The header line: absent for one repository with its panes inside, even with
    // submodules or nested clones found inside it.
    const withNested = lib.chooseSourceRepo({
      workspaceCwd: A,
      scan: scanOf(A, { [A]: A }, [`${A}/vendor-lib`, `${A}/docs/site`]),
      panes: [{ paneId: "p1", cwd: A }],
      activePaneId: "p1",
      picked: null,
    });
    assert.equal(withNested.choices.length, 3);
    assert.equal(lib.repoLineVisible(withNested, A), false);
    // A pane in a nested one: the line and the hint show.
    const nestedPane = lib.chooseSourceRepo({
      workspaceCwd: A,
      scan: scanOf(A, { [`${A}/docs/site`]: `${A}/docs/site` }, [`${A}/docs/site`]),
      panes: [{ paneId: "p1", cwd: `${A}/docs/site` }],
      activePaneId: "p1",
      picked: null,
    });
    assert.equal(nestedPane.elsewhere, `${A}/docs/site`);
    assert.equal(lib.repoLineVisible(nestedPane, A), true);
    // A parent folder with two repositories: the line shows.
    const parent = lib.chooseSourceRepo({ workspaceCwd: W, scan: scanOf(null, {}), panes: [], activePaneId: null, picked: null });
    assert.equal(lib.repoLineVisible(parent, W), true);
  }

  console.log("source repos: ok");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

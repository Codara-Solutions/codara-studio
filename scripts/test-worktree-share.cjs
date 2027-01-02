// src/main/worktree-share/: files that are the same in two worktrees'
// node_modules share their space as APFS clones. What must hold: the two
// stay separate, nothing but equal bytes is ever swapped, and a disk that
// cannot clone is left alone. The clone checks run on macOS only; when it
// runs by itself is checked everywhere with a fake worker.
const assert = require("node:assert/strict");
const { execFileSync, spawn, spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { waitUntil } = require("./wait-until.cjs");

const ROOT = path.join(__dirname, "..");
const MAC = process.platform === "darwin";
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "codara-worktree-share-")));
// Inside the checkout, where a bundle still finds ssh2.
fs.mkdirSync(path.join(ROOT, "node_modules", ".cache"), { recursive: true });
const built = fs.mkdtempSync(path.join(ROOT, "node_modules", ".cache", "codara-worktree-share-"));

let passed = 0;
async function test(name, run) {
  await run();
  passed += 1;
  console.log(`ok - ${name}`);
}

async function bundle(entry, name) {
  const outfile = path.join(built, `${name}.cjs`);
  await require("esbuild").build({
    entryPoints: [path.join(ROOT, entry)],
    bundle: true,
    platform: "node",
    format: "cjs",
    outfile,
    alias: { "@shared": path.join(ROOT, "src", "shared") },
    external: ["electron", "ssh2", "cpu-features"],
    logLevel: "error",
  });
  return outfile;
}

const bytes = (seed, size = 64 * 1024) => Buffer.alloc(size, seed);
let count = 0;
/** Two node_modules on the same disk, with an install record. */
function pair() {
  const dir = path.join(root, `pair-${(count += 1)}`);
  const make = (name) => {
    const modules = path.join(dir, name, "node_modules");
    fs.mkdirSync(modules, { recursive: true });
    fs.writeFileSync(path.join(modules, ".package-lock.json"), Buffer.concat([Buffer.from("{}"), Buffer.alloc(40_000, 32)]));
    return modules;
  };
  return { dir, a: make("a"), b: make("b") };
}
function put(modules, name, content, mode = 0o644) {
  const file = path.join(modules, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, { mode });
  return file;
}
const tmpOf = (modules) => path.join(modules, ".codara-share-tmp");

async function cloning(share, workerFile) {
  const probe = pair();
  put(probe.a, "p/i.js", bytes("p"));
  put(probe.b, "p/i.js", bytes("p"));
  if (!(await share.shareFiles(probe.b, probe.a)).supported) {
    console.log("skip - the temporary folder's disk cannot clone");
    return;
  }

  await test("equal files share their space and stay separate both ways", async () => {
    const { a, b, dir } = pair();
    const names = ["one/index.js", "two/index.js"];
    for (const name of names) for (const modules of [a, b]) put(modules, name, bytes("x"));
    put(a, "small.js", "tiny");
    put(b, "small.js", "tiny");
    const before = await share.spaceUse(path.join(dir, "b"));
    assert.equal(before.sharedBytes, 0);
    const about = await share.estimateShare(b, a);
    assert.equal(about, 128 * 1024);
    const result = await share.shareFiles(b, a);
    assert.deepEqual(result, { supported: true, files: 2, freedBytes: about, stopped: false });
    const after = await share.spaceUse(path.join(dir, "b"));
    assert.equal(after.sharedBytes, 128 * 1024);
    assert.equal(after.bytes, before.bytes - 128 * 1024);
    fs.writeFileSync(path.join(b, names[0]), "changed in b");
    assert.deepEqual(fs.readFileSync(path.join(a, names[0])), bytes("x"));
    fs.writeFileSync(path.join(a, names[1]), "changed in a");
    assert.deepEqual(fs.readFileSync(path.join(b, names[1])), bytes("x"));
    assert.equal(fs.existsSync(tmpOf(b)), false);
    // What is shared already is not done again.
    assert.equal((await share.shareFiles(b, a)).files, 0);
  });

  await test("a file with other bytes of the same size is left alone", async () => {
    const { a, b } = pair();
    put(a, "x.js", bytes("a"));
    const file = put(b, "x.js", Buffer.concat([bytes("a", 64 * 1024 - 1), Buffer.from("b")]));
    const ino = fs.statSync(file).ino;
    assert.equal((await share.shareFiles(b, a)).files, 0);
    assert.equal(fs.statSync(file).ino, ino);
  });

  await test("a file written or replaced during the check keeps the new content", async () => {
    const { a, b } = pair();
    for (const modules of [a, b]) for (const name of ["w.js", "r.js", "same.js"]) put(modules, name, bytes("q"));
    const result = await share.shareFiles(b, a, {
      beforeSwap: (file) => {
        if (file.endsWith("w.js")) fs.writeFileSync(file, bytes("n"));
        if (file.endsWith("r.js")) {
          fs.writeFileSync(`${file}.new`, bytes("n"));
          fs.renameSync(`${file}.new`, file);
        }
      },
    });
    assert.equal(result.files, 1);
    for (const name of ["w.js", "r.js"]) assert.deepEqual(fs.readFileSync(path.join(b, name)), bytes("n"));
  });

  await test("modes, times, links, hard links and the install record stay as they were", async () => {
    const { a, b } = pair();
    put(a, "tool/run", bytes("t"), 0o644);
    const run = put(b, "tool/run", bytes("t"), 0o755);
    fs.utimesSync(run, 1_700_000_000, 1_700_000_000);
    fs.mkdirSync(path.join(b, ".bin"));
    fs.symlinkSync("../tool/run", path.join(b, ".bin", "run"));
    put(a, "linked.js", bytes("t"));
    fs.symlinkSync("tool/run", path.join(b, "linked.js"));
    put(a, "store.js", bytes("t"));
    const store = put(b, "store.js", bytes("t"));
    fs.linkSync(store, path.join(b, "store-2.js"));
    const record = fs.statSync(path.join(b, ".package-lock.json"));
    assert.equal((await share.shareFiles(b, a)).files, 1);
    const stat = fs.statSync(run);
    assert.equal(stat.mode & 0o777, 0o755);
    assert.equal(stat.mtimeMs, 1_700_000_000_000);
    assert.equal(fs.readlinkSync(path.join(b, ".bin", "run")), "../tool/run");
    assert.equal(fs.readlinkSync(path.join(b, "linked.js")), "tool/run");
    assert.equal(fs.statSync(store).nlink, 2);
    assert.equal(fs.statSync(path.join(b, ".package-lock.json")).ino, record.ino);
  });

  await test("a quarantine mark does not travel with a clone", async () => {
    const { a, b } = pair();
    execFileSync("/usr/bin/xattr", ["-w", "com.apple.quarantine", "0081;00000000;Test;", put(a, "q.js", bytes("q"))]);
    const file = put(b, "q.js", bytes("q"));
    assert.equal((await share.shareFiles(b, a)).files, 0);
    assert.doesNotMatch(execFileSync("/usr/bin/xattr", [file], { encoding: "utf8" }), /quarantine/);
  });

  await test("a linked node_modules, or the reference itself, is never written", async () => {
    const { a, dir } = pair();
    const file = put(a, "x.js", bytes("a"));
    const ino = fs.statSync(file).ino;
    fs.mkdirSync(path.join(dir, "c"));
    fs.symlinkSync(a, path.join(dir, "c", "node_modules"));
    assert.equal((await share.shareFiles(path.join(dir, "c", "node_modules"), a)).supported, false);
    assert.equal((await share.shareFiles(a, a)).supported, false);
    assert.equal(fs.statSync(file).ino, ino);
  });

  await test("an install that starts meanwhile stops it", async () => {
    const { a, b } = pair();
    for (let i = 0; i < 450; i += 1) for (const modules of [a, b]) put(modules, `p${i}.js`, bytes("i", 16 * 1024));
    let swaps = 0;
    const result = await share.shareFiles(b, a, {
      beforeSwap: () => {
        if ((swaps += 1) === 1) fs.rmSync(path.join(b, ".package-lock.json"));
      },
    });
    assert.equal(result.stopped, true);
    assert.equal(result.files, 200);
    assert.equal(fs.existsSync(tmpOf(b)), false);
  });

  await test("a disk that cannot clone is left alone", async () => {
    const { a, dir } = pair();
    put(a, "x.js", bytes("a"));
    const image = path.join(dir, "hfs.dmg");
    const mount = path.join(dir, "hfs");
    fs.mkdirSync(mount);
    const made = spawnSync("/usr/bin/hdiutil", ["create", "-quiet", "-size", "8m", "-fs", "HFS+", "-volname", "codara-share-test", image]);
    const attached = made.status === 0 && spawnSync("/usr/bin/hdiutil", ["attach", "-quiet", "-nobrowse", "-mountpoint", mount, image]);
    if (!attached || attached.status !== 0) return console.log("skip - no disk image here");
    try {
      const modules = ["one", "two"].map((name) => path.join(mount, name, "node_modules"));
      const files = modules.map((folder) => {
        put(folder, ".package-lock.json", "{}");
        return put(folder, "x.js", bytes("a"));
      });
      const inos = files.map((file) => fs.statSync(file).ino);
      assert.deepEqual(await share.shareFiles(modules[1], modules[0]), { supported: false, files: 0, freedBytes: 0, stopped: false });
      assert.equal((await share.shareFiles(modules[1], a)).supported, false, "another disk");
      assert.equal(await share.spaceUse(modules[1]), null);
      assert.deepEqual(files.map((file) => fs.statSync(file).ino), inos);
      assert.equal(fs.existsSync(tmpOf(modules[1])), false);
    } finally {
      spawnSync("/usr/bin/hdiutil", ["detach", "-quiet", "-force", mount]);
    }
  });

  // Studio runs the worker with Electron's program as plain Node, whose fs
  // shows an archive as a folder.
  const electron = (() => {
    try {
      const file = require("electron");
      return typeof file === "string" && fs.existsSync(file) ? file : null;
    } catch {
      return null;
    }
  })();
  const worker = (job) =>
    spawn(electron ?? process.execPath, [workerFile, JSON.stringify(job)], {
      env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
      stdio: ["pipe", "pipe", "inherit"],
    });
  const answerOf = (child) =>
    new Promise((resolve) => {
      let out = "";
      child.stdout.on("data", (text) => (out += text));
      child.on("close", () => resolve(out ? JSON.parse(out) : null));
    });

  await test("an .asar archive and a signed app work after a share", async () => {
    const { a, b } = pair();
    // An archive's header, then its one file.
    const header = JSON.stringify({ files: { "a.js": { size: 32 * 1024, offset: "0" } } });
    const padded = Math.ceil(header.length / 4) * 4;
    const head = Buffer.alloc(16 + padded);
    head.writeUInt32LE(4, 0);
    head.writeUInt32LE(padded + 8, 4);
    head.writeUInt32LE(padded + 4, 8);
    head.writeUInt32LE(header.length, 12);
    head.write(header, 16);
    for (const modules of [a, b]) put(modules, "app/default_app.asar", Buffer.concat([head, bytes("z", 32 * 1024)]));
    const app = path.join(a, "app", "Test.app");
    put(a, "app/Test.app/Contents/Info.plist", `<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleExecutable</key><string>test</string><key>CFBundleIdentifier</key><string>test.codara.share</string></dict></plist>`);
    fs.mkdirSync(path.join(app, "Contents", "MacOS"));
    fs.copyFileSync("/bin/echo", path.join(app, "Contents", "MacOS", "test"));
    execFileSync("/usr/bin/codesign", ["--force", "--sign", "-", app], { stdio: "ignore" });
    execFileSync("/bin/cp", ["-R", app, path.join(b, "app")]);
    const result = await answerOf(worker({ mode: "share", modules: b, reference: a }));
    assert.equal(result.files, 2);
    const signed = path.join(b, "app", "Test.app");
    execFileSync("/usr/bin/codesign", ["--verify", "--deep", "--strict", signed]);
    assert.equal(execFileSync(path.join(signed, "Contents", "MacOS", "test"), ["runs"], { encoding: "utf8" }), "runs\n");
  });

  await test("a stopped worker, and one after a killed one, leave no temporary folder", async () => {
    const { a, b } = pair();
    for (let i = 0; i < 1_500; i += 1) for (const modules of [a, b]) put(modules, `p${i}.js`, bytes("i", 16 * 1024));
    const appears = async (child) => {
      while (!fs.existsSync(tmpOf(b)) && child.exitCode === null) await new Promise((next) => setTimeout(next, 1));
    };
    const first = worker({ mode: "share", modules: b, reference: a });
    const firstAnswer = answerOf(first);
    await appears(first);
    first.stdin.end();
    assert.equal((await firstAnswer).stopped, true);
    assert.equal(fs.existsSync(tmpOf(b)), false);

    fs.mkdirSync(tmpOf(b));
    fs.writeFileSync(path.join(tmpOf(b), "0"), "left by a killed run");
    const result = await share.shareFiles(b, a);
    assert.equal(result.stopped, false);
    assert.equal(fs.existsSync(tmpOf(b)), false);
    for (let i = 0; i < 1_500; i += 1) assert.equal(fs.readFileSync(path.join(b, `p${i}.js`)).equals(bytes("i", 16 * 1024)), true);
  });
}

async function cloningOnLinux(share) {
  const { a, b } = pair();
  for (const name of ["one.js", "two.js", "written.js"]) for (const modules of [a, b]) put(modules, name, bytes("x"), modules === b ? 0o755 : 0o644);
  put(a, "differs.js", bytes("a"));
  put(b, "differs.js", bytes("b"));
  const result = await share.shareFiles(b, a, {
    beforeSwap: (file) => file.endsWith("written.js") && fs.writeFileSync(file, bytes("n")),
  });
  if (![0x9123683e, 0x58465342].includes(fs.statfsSync(b).type)) return console.log("skip - the temporary folder's disk cannot clone");
  await test("Linux: equal files are cloned and stay separate both ways", async () => {
    assert.deepEqual([result.files, result.stopped], [2, false]);
    assert.deepEqual(fs.readFileSync(path.join(b, "written.js")), bytes("n"));
    assert.deepEqual(fs.readFileSync(path.join(b, "differs.js")), bytes("b"));
    assert.equal(fs.statSync(path.join(b, "one.js")).mode & 0o777, 0o755);
    fs.writeFileSync(path.join(b, "one.js"), "changed in b");
    fs.writeFileSync(path.join(a, "two.js"), "changed in a");
    assert.deepEqual(fs.readFileSync(path.join(a, "one.js")), bytes("x"));
    assert.deepEqual(fs.readFileSync(path.join(b, "two.js")), bytes("x"));
    assert.equal(fs.existsSync(tmpOf(b)), false);
  });
}

function git(cwd, ...args) {
  execFileSync("git", ["-C", cwd, "-c", "user.name=T", "-c", "user.email=t@example.com", ...args], { stdio: "ignore" });
}

async function deciding(service) {
  const repo = path.join(root, "repo");
  fs.mkdirSync(repo);
  git(repo, "init", "-q", "-b", "main");
  git(repo, "commit", "-q", "--allow-empty", "-m", "first");
  const trees = ["one", "two", "three"].map((name) => {
    const tree = path.join(root, name);
    git(repo, "worktree", "add", "-q", "-b", name, tree);
    return tree;
  });
  const install = (tree, lock) => put(path.join(tree, "node_modules"), ".package-lock.json", lock);
  const modulesOf = (tree) => path.join(tree, "node_modules");

  await test("it shares with the same install first, else with the main checkout", async () => {
    assert.equal(await service.referenceFor(trees[0]), null);
    install(repo, "main");
    install(trees[0], "new");
    assert.equal(await service.referenceFor(trees[0]), modulesOf(repo));
    install(trees[1], "new");
    assert.equal(await service.referenceFor(trees[0]), modulesOf(trees[1]));
  });

  const jobs = [];
  let battery = false;
  let busy = false;
  let programs = [];
  let hold = null;
  let enabled = true;
  const deps = {
    platform: "darwin",
    home: root,
    enabled: async () => enabled,
    run: async (job, signal) => {
      jobs.push(job);
      if (hold) await new Promise((next) => signal.addEventListener("abort", next));
      return { supported: true, files: 1, freedBytes: 5, stopped: signal.aborted };
    },
    loadState: async () => ({
      workspaces: [
        { id: "main", cwd: repo },
        { id: "one", cwd: trees[0], copyBranch: {} },
      ],
    }),
    onBattery: () => battery,
    agentBusy: async () => busy,
    programsIn: async () => programs,
    onShared: () => undefined,
    log: () => undefined,
    settleMs: 5,
    watchMs: 20,
  };
  const share = service.createWorktreeShare(deps);
  const settled = () => new Promise((next) => setTimeout(next, 400));
  const turn = async () => {
    share.turnEnded();
    await settled();
    return jobs.splice(0).length;
  };
  // Where one must start: a busy machine needs longer than the time above.
  const started = async () => {
    await waitUntil(() => jobs.length, "a share to start");
    await settled();
  };
  const shared = async () => {
    share.turnEnded();
    await started();
    return jobs.splice(0).length;
  };

  await test("an agent's own install is shared after its turn, once per install", async () => {
    battery = true;
    assert.equal(await turn(), 0, "on battery");
    battery = false;
    busy = true;
    assert.equal(await turn(), 0, "an agent works there");
    busy = false;
    programs = ["npm ci"];
    assert.equal(await turn(), 0, "an install runs");
    programs = null;
    assert.equal(await turn(), 0, "unknown what runs");
    programs = ["npm run dev"];
    assert.equal(await shared(), 1);
    assert.equal(await turn(), 0, "the same install");
    fs.rmSync(modulesOf(trees[0]), { recursive: true });
    install(trees[0], "newer");
    assert.equal(await shared(), 1, "a new install");
    assert.equal(git(trees[0], "status"), undefined);
    assert.equal(execFileSync("git", ["-C", trees[0], "status", "--porcelain", "--", ":!node_modules"], { encoding: "utf8" }), "");
  });

  await test("setup's end shares, a removal stops it, and the main checkout is only read", async () => {
    hold = true;
    share.setupSucceeded(trees[1]);
    await started();
    assert.equal(jobs.length, 1);
    await share.release(trees[1]);
    hold = null;
    assert.equal(jobs.splice(0).length, 1);
    share.setupSucceeded(trees[1]);
    await started();
    assert.equal(jobs.splice(0).length, 1, "a stopped one is not counted as done");
    assert.equal(await share.share(repo), null);
    assert.equal(await share.share(trees[2]), null, "nothing installed");
    assert.equal(jobs.length, 0);
  });

  await test("one that waited its turn looks again before it starts", async () => {
    install(trees[2], "third");
    install(trees[1], "again");
    hold = true;
    share.setupSucceeded(trees[1]);
    await started();
    share.setupSucceeded(trees[2]);
    await started();
    assert.equal(jobs.splice(0).length, 1, "one at a time");
    // Removing the one that waits must not wait for the one that runs.
    const waited = Date.now();
    await share.release(trees[2]);
    assert.ok(Date.now() - waited < 200);
    share.setupSucceeded(trees[2]);
    busy = true;
    hold = null;
    await share.release(trees[1]);
    await settled();
    assert.equal(jobs.length, 0, "an agent began to work meanwhile");
    busy = false;
  });

  await test("an install that begins during a share stops it, also one the user asked for", async () => {
    hold = true;
    const result = share.share(trees[2]);
    await started();
    assert.equal(jobs.splice(0).length, 1);
    programs = ["npm install left-pad"];
    assert.equal((await result).stopped, true);
    hold = null;
    assert.equal(await share.share(trees[2]), null, "and none starts while it runs");
    programs = ["npm run dev"];
  });

  await test("a removal also stops one that is still looking around", async () => {
    let answer;
    const slow = service.createWorktreeShare({ ...deps, programsIn: () => new Promise((next) => (answer = next)) });
    slow.setupSucceeded(trees[2]);
    while (!answer) await new Promise((next) => setTimeout(next, 5));
    await slow.release(trees[2]);
    answer([]);
    await settled();
    assert.equal(jobs.length, 0);
  });

  await test("other systems do nothing", async () => {
    const linux = service.createWorktreeShare({ ...deps, platform: "linux", diskClones: () => false });
    assert.equal(linux.supported, false);
    assert.equal(await linux.share(trees[1]), null);
    assert.equal(await linux.estimate(trees[1]), 0);
    linux.setupSucceeded(trees[1]);
    linux.turnEnded();
    await settled();
    assert.equal(jobs.length, 0);
  });

  await test("a Linux disk that clones is shared once per install, also when asked for", async () => {
    const linux = service.createWorktreeShare({ ...deps, platform: "linux", diskClones: () => true });
    install(trees[0], "linux");
    await linux.share(trees[0]);
    assert.equal(jobs.splice(0).length, 1);
    assert.equal(await linux.share(trees[0]), null);
    assert.equal(await linux.estimate(trees[0]), 0);
    assert.equal(jobs.length, 0);
  });

  await test("turned off, nothing is shared by itself", async () => {
    install(trees[0], "off");
    enabled = false;
    assert.equal(await turn(), 0);
    enabled = true;
    assert.equal(await shared(), 1);
  });

  await test("installers are told from other programs", async () => {
    for (const command of [
      "npm ci",
      "npm install left-pad",
      "node /opt/homebrew/bin/npm i",
      "node /usr/lib/node_modules/npm/bin/npm-cli.js install",
      "pnpm add x",
      "node /x/yarn.js",
      "yarn --frozen-lockfile",
      "yarn workspace web add x",
      "pnpm -r install",
      "pnpm --filter web add x",
      "npm --prefix web ci",
      "bun install",
      "node /x/node-gyp/bin/node-gyp.js rebuild",
    ])
      assert.equal(service.isInstaller(command), true, command);
    for (const command of ["npm run dev", "yarn --cwd web dev", "pnpm --filter web dev", "npm test", "node server.js", "-zsh", "claude", "node vite.js"])
      assert.equal(service.isInstaller(command), false, command);
  });
}

(async () => {
  try {
    const share = require(await bundle("src/main/worktree-share/share-files.ts", "share-files"));
    const service = require(await bundle("src/main/worktree-share/service.ts", "service"));
    const space = require(await bundle("src/main/worktree-cleanup/space.ts", "space"));
    if (MAC) await cloning(share, await bundle("src/main/worktree-share/share-worker.ts", "worker"));
    if (process.platform === "linux") await cloningOnLinux(share);
    await deciding(service);
    await test("a size says what a removal frees, and falls back to du", async () => {
      const dir = path.join(root, "one");
      const du = async () => ({ bytes: 900, complete: true });
      const size = (spaceUse, platform = "darwin") => space.measureDirectory(dir, { platform, du, spaceUse, now: () => 1 });
      assert.deepEqual(await size(async () => ({ bytes: 100, sharedBytes: 800 })), { bytes: 100, sharedBytes: 800, complete: true, measuredAt: 1 });
      assert.equal((await size(async () => ({ bytes: 100, sharedBytes: 800, complete: false }))).complete, false, "at least");
    assert.deepEqual(await size(async () => null), { bytes: 900, complete: true, measuredAt: 1 });
      assert.deepEqual(await size(async () => assert.fail("macOS only"), "linux"), { bytes: 900, complete: true, measuredAt: 1 });
    });
    console.log(`${passed} tests passed`);
  } finally {
    for (const dir of [root, built]) fs.rmSync(dir, { recursive: true, force: true });
  }
})().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});

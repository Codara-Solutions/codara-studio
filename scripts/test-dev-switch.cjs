#!/usr/bin/env node
"use strict";

const assert = require("node:assert/strict");
const { execFileSync, spawn } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "codara-dev-switch-")));
process.on("exit", () => fs.rmSync(tmp, { recursive: true, force: true }));
// Before the module reads it: versions are checked out under the home folder.
process.env.HOME = process.env.USERPROFILE = path.join(tmp, "home");
fs.mkdirSync(process.env.HOME);
const { switchRequest, separateEnv, replaceEnv, otherVersions, resolveVersion, dataFolders, openStudio, closeStudio, backUp, TEST_HOME } = require("./dev-switch.cjs");
assert.ok(TEST_HOME.startsWith(tmp));

// Plain `npm run dev` never switches.
assert.equal(switchRequest([], {}), null);
assert.equal(switchRequest(["--inspect"], {}), null);
assert.equal(switchRequest(["--switch"], {}), "");
assert.equal(switchRequest(["--switch", "714"], {}), "714");
assert.equal(switchRequest(["--switch=feat/x"], {}), "feat/x");
assert.equal(switchRequest(["--switch", "--inspect"], {}), "");
// Without the extra `--`, npm takes the flag for itself.
assert.equal(switchRequest([], { npm_config_switch: "true" }), "");
assert.equal(switchRequest(["714"], { npm_config_switch: "true" }), "714");
assert.equal(switchRequest([], { npm_config_switch: "714" }), "714");
console.log("PASS --switch is read with and without npm's extra dashes");

const pane = {
  PATH: ["/bin", path.join("/real", "integrations", "bin"), "/usr/bin"].join(path.delimiter), ZDOTDIR: "/me/.cache/spark/shell-integration/zsh", LANG: "en_US.UTF-8",
  SPARK_PANE_ID: "p1", SPARK_HOOK_TOKEN: "t", SPARK_HOME_DIR: "/real", CODARA_HOME_DIR: "/real", ELECTRON_RUN_AS_NODE: "1",
  CLAUDECODE: "1", CLAUDE_CONFIG_DIR: "/real/claude", CODEX_HOME: "/real/codex", GROK_HOME: "/real/grok",
  SPARK_PERSONAL_CODEX_HOME: "/mine/codex", npm_config_switch: "true",
};
assert.deepEqual(separateEnv(pane, "/test"), {
  PATH: ["/bin", "/usr/bin"].join(path.delimiter), LANG: "en_US.UTF-8", CODEX_HOME: "/mine/codex",
  CODARA_HOME_DIR: "/test", SPARK_HOME_DIR: "/test", SPARK_USER_DATA_DIR: path.join("/test", "app"), SPARK_SKIP_LEGACY_MIGRATION: "1",
});
assert.equal(separateEnv({ CLAUDE_CONFIG_DIR: "/mine/claude" }, "/test").CLAUDE_CONFIG_DIR, "/mine/claude");
console.log("PASS the test Studio inherits nothing from the open one");

const env = {
  ...process.env, GIT_CONFIG_GLOBAL: os.devNull, GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com",
};
const git = (cwd, ...args) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", env, stdio: ["ignore", "pipe", "pipe"] }).trim();
const commit = (cwd, text) => {
  fs.writeFileSync(path.join(cwd, "file"), text);
  git(cwd, "add", "file");
  git(cwd, "commit", "-qm", text);
  return git(cwd, "rev-parse", "HEAD");
};
const read = (dir) => fs.readFileSync(path.join(dir, "file"), "utf8");
const server = path.join(tmp, "server");
fs.mkdirSync(server);
git(server, "init", "-q", "-b", "main");
commit(server, "main 1");
const root = path.join(tmp, "checkout");
execFileSync("git", ["clone", "-q", server, root], { env });
const before = git(root, "rev-parse", "HEAD");

assert.deepEqual(otherVersions(root), []);
const tree = path.join(tmp, "tree");
git(root, "worktree", "add", "-q", "-b", "feat/local", tree);
assert.deepEqual(otherVersions(root).map(({ name, dir }) => [name, dir]), [["feat/local", tree]]);
assert.equal(resolveVersion(root, "feat/local"), tree);
assert.equal(resolveVersion(root, tree), tree);
console.log("PASS other checkouts are listed and used where they are");

git(server, "checkout", "-q", "-b", "work");
git(server, "update-ref", "refs/pull/7/head", commit(server, "pull 1"));
const pull = resolveVersion(root, "7");
assert.ok(pull.startsWith(TEST_HOME));
assert.equal(read(pull), "pull 1");
git(server, "update-ref", "refs/pull/7/head", commit(server, "pull 2"));
assert.equal(resolveVersion(root, "#7"), pull);
assert.equal(read(pull), "pull 2");
fs.writeFileSync(path.join(pull, "file"), "mine");
git(server, "update-ref", "refs/pull/7/head", commit(server, "pull 3"));
resolveVersion(root, "7");
assert.equal(read(pull), "mine", "a change made in that folder is kept");
console.log("PASS a pull request is fetched, brought up to date, and never written over");

assert.equal(read(resolveVersion(root, "work")), "pull 3");
git(server, "checkout", "-q", "main");
commit(server, "main 2");
const latest = resolveVersion(root, "main");
assert.notEqual(latest, root);
assert.equal(read(latest), "main 2");
assert.throws(() => resolveVersion(root, "nothing-here"), /no branch, pull request or folder/);
assert.equal(git(root, "rev-parse", "HEAD"), before);
assert.equal(git(root, "status", "--porcelain"), "");
console.log("PASS a branch works too, and the calling checkout stays as it was");

(async () => {
  assert.deepEqual(dataFolders({}, "darwin", "/me"), {
    home: path.join("/me", ".codarastudio"), app: path.join("/me", "Library", "Application Support", "Codara Studio"),
  });
  assert.deepEqual(dataFolders({ SPARK_HOME_DIR: "/a", SPARK_USER_DATA_DIR: "/b" }, "linux", "/me"), { home: "/a", app: "/b" });

  const { planDevHome } = require("./dev-home.cjs");
  const replaced = planDevHome({ env: replaceEnv({ npm_config_switch: "x", npm_config_replace: "true" }), args: [], root: tmp, userHome: tmp });
  assert.match(replaced.message, /real Codara Studio data/);
  assert.deepEqual(replaced.env, { CODARA_DEV_REAL_DATA: "1" });
  const apart = separateEnv({}, path.join(tmp, "apart"));
  assert.equal(planDevHome({ env: apart, args: [], root: tmp, userHome: tmp }).env.CODARA_HOME_DIR, path.join(tmp, "apart"));

  const home = path.join(tmp, "data-home");
  const app = path.join(tmp, "data-app");
  for (const file of [[home, "spark-state.json"], [home, "worktrees", "big"], [app, "Local Storage", "db"], [app, "Cache", "junk"]]) {
    fs.mkdirSync(path.join(...file.slice(0, -1)), { recursive: true });
    fs.writeFileSync(path.join(...file), "x");
  }
  const to = path.join(tmp, "backup");
  fs.mkdirSync(path.join(home, "hooks", "processed"), { recursive: true });
  fs.writeFileSync(path.join(home, "hooks", "kept.json"), "{}");
  fs.writeFileSync(path.join(home, "hooks", "moved.json"), "{}");
  fs.writeFileSync(path.join(home, "hooks", "processed", "old.json"), "{}");
  // An agent that is still closing takes its event file away mid-copy.
  const copyFileSync = fs.copyFileSync;
  fs.copyFileSync = (source, ...rest) => {
    if (path.basename(source) === "moved.json") fs.rmSync(source);
    return copyFileSync(source, ...rest);
  };
  try {
    backUp({ home, app }, to);
  } finally {
    fs.copyFileSync = copyFileSync;
  }
  assert.deepEqual(fs.readdirSync(path.join(to, "home", "hooks")), ["kept.json"]);
  assert.ok(fs.existsSync(path.join(to, "home", "spark-state.json")));
  assert.ok(fs.existsSync(path.join(to, "app", "Local Storage", "db")));
  assert.ok(!fs.existsSync(path.join(to, "home", "worktrees")) && !fs.existsSync(path.join(to, "app", "Cache")));
  if (process.platform !== "win32") {
    assert.equal(fs.statSync(to).mode & 0o077, 0, "it holds sign-ins, so only the user may read it");
    const lock = path.join(app, "SingletonLock");
    assert.equal(openStudio(app), null);
    // A crashed Studio's pid now belongs to something else.
    const other = spawn("sleep", ["30"]);
    fs.symlinkSync(`host-name-${other.pid}`, lock);
    assert.equal(openStudio(app), null);
    other.kill();
    fs.rmSync(lock);
    const studio = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)", "codara-stand-in"], { stdio: "ignore" });
    fs.symlinkSync(`host-name-${studio.pid}`, lock);
    process.env.COLUMNS = "20";
    assert.equal(openStudio(app), studio.pid);
    await closeStudio(studio.pid);
    assert.equal(openStudio(app), null);
  }
  console.log("PASS --replace finds the open Studio, closes it, and copies its data without caches or worktrees");
})().catch((error) => {
  console.error(error);
  process.exit(1);
});

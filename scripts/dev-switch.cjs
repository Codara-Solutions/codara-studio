"use strict";

// `npm run dev -- --switch [branch | pull request | folder]`: run another
// version of Studio next to the one that is open. It gets a home of its own,
// so neither instance reads or writes the other's data, and the checkout this
// is called from is never touched. With `--replace` it takes the open one's
// place instead, on the same data. See CONTRIBUTING.md.
const { execFileSync, spawn, spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const readline = require("node:readline/promises");

const TEST_HOME = path.join(os.homedir(), ".codarastudio-test");
const VERSIONS = path.join(TEST_HOME, "versions");
const NPM = process.platform === "win32" ? "npm.cmd" : "npm";

/**
 * null without --switch, else the version asked for ("" to pick from a list).
 * npm keeps `npm run dev --switch 714` for itself and only passes 714 on, with
 * the flag left in npm_config_switch.
 */
function switchRequest(argv, env) {
  const at = argv.findIndex((arg) => arg === "--switch" || arg.startsWith("--switch="));
  if (at >= 0) {
    const value = argv[at].includes("=") ? argv[at].slice(argv[at].indexOf("=") + 1) : argv[at + 1] ?? "";
    return value.startsWith("-") ? "" : value.trim();
  }
  const kept = env.npm_config_switch;
  if (!kept || kept === "false") return null;
  return kept === "true" ? (argv[0] ?? "").trim() : kept.trim();
}

/** The environment of a Studio that shares nothing with the one whose terminal this may be. */
function separateEnv(env, home) {
  const clean = {};
  const inPane = Boolean(env.SPARK_PANE_ID);
  for (const [key, value] of Object.entries(env)) {
    if (/^(SPARK|CODARA|ELECTRON)_/.test(key) || key === "npm_config_switch") continue;
    // In a Studio terminal these name that Studio's session and accounts.
    if (inPane && /^(CLAUDE|CODEX_HOME$|GROK_HOME$)/.test(key)) continue;
    clean[key] = value;
  }
  if (inPane) {
    // Its shell setup and command wrappers, too.
    const own = (dir) => /[\\/]\.cache[\\/]spark[\\/]/.test(dir) || (env.SPARK_HOME_DIR && dir.startsWith(env.SPARK_HOME_DIR + path.sep));
    if (clean.ZDOTDIR && own(clean.ZDOTDIR)) delete clean.ZDOTDIR;
    const key = Object.keys(clean).find((name) => name.toUpperCase() === "PATH");
    if (key) clean[key] = clean[key].split(path.delimiter).filter((dir) => !own(dir)).join(path.delimiter);
  }
  for (const key of ["CLAUDE_CONFIG_DIR", "CODEX_HOME", "GROK_HOME"]) {
    if (inPane && env[`SPARK_PERSONAL_${key}`]) clean[key] = env[`SPARK_PERSONAL_${key}`];
  }
  return {
    ...clean,
    CODARA_HOME_DIR: home,
    SPARK_HOME_DIR: home,
    SPARK_USER_DATA_DIR: path.join(home, "app"),
    // Otherwise a first start moves or copies an older install's data in here.
    SPARK_SKIP_LEGACY_MIGRATION: "1",
  };
}

function parseWorktrees(porcelain) {
  return porcelain.split(/\n\n+/).filter(Boolean).map((block) => {
    const field = (name) => block.match(new RegExp(`^${name} (.*)$`, "m"))?.[1] ?? "";
    return {
      dir: field("worktree"),
      branch: field("branch").replace("refs/heads/", ""),
      gone: /^prunable/m.test(block),
    };
  });
}

function git(cwd, ...args) {
  return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function tryGit(cwd, ...args) {
  try {
    return git(cwd, ...args);
  } catch {
    return null;
  }
}

/** The other checkouts of this repository, latest commit first. */
function otherVersions(root) {
  const here = fs.realpathSync(root);
  return parseWorktrees(git(root, "worktree", "list", "--porcelain"))
    .filter(({ dir, gone }) => !gone && fs.existsSync(dir) && fs.realpathSync(dir) !== here)
    .map((version) => {
      const [at = "0", when = "", subject = ""] = (tryGit(version.dir, "log", "-1", "--format=%ct%x09%cr%x09%s") ?? "").split("\t");
      return { ...version, name: version.branch || path.basename(version.dir), at: Number(at), when, subject };
    })
    .sort((a, b) => b.at - a.at);
}

/** Checks a version out in a folder of its own, or brings that folder up to date. */
function checkOut(root, name, commit) {
  const dir = path.join(VERSIONS, name.replace(/[^\w.-]+/g, "-"));
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(VERSIONS, { recursive: true, mode: 0o700 });
    git(root, "worktree", "prune");
    git(root, "worktree", "add", "--detach", dir, commit);
  } else if (git(dir, "status", "--porcelain")) {
    console.log(`[switch] ${dir} has changes of its own, so it stays as it is.`);
  } else {
    // A commit made in that folder is on no branch: moving away would lose it.
    if (!git(dir, "for-each-ref", "--contains", "HEAD", "--count=1") && tryGit(dir, "merge-base", "--is-ancestor", "HEAD", commit) === null) {
      git(dir, "update-ref", `refs/codara/switch/${git(dir, "rev-parse", "HEAD")}`, "HEAD");
    }
    git(dir, "checkout", "--detach", "--quiet", commit);
  }
  return dir;
}

/** The folder that holds `wanted`: a pull request number, a branch, a commit or a folder. */
function resolveVersion(root, wanted) {
  const versions = otherVersions(root);
  const known = versions.find(({ name, dir }) => name === wanted || dir === path.resolve(wanted));
  if (known) return known.dir;
  const pull = wanted.match(/^(?:#|pr-?)?(\d{1,6})$/i)?.[1];
  if (pull) {
    console.log(`[switch] Getting pull request #${pull}...`);
    git(root, "fetch", "--quiet", "origin", `+refs/pull/${pull}/head:refs/codara/pull/${pull}`);
    return checkOut(root, `pr-${pull}`, `refs/codara/pull/${pull}`);
  }
  if (wanted.startsWith("-")) throw new Error(`"${wanted}" is not a version.`);
  const remote = wanted.replace(/^origin\//, "");
  tryGit(root, "fetch", "--quiet", "origin", `+refs/heads/${remote}:refs/remotes/origin/${remote}`);
  // The branch checked out here means the latest one on the server: this
  // folder already runs with a plain `npm run dev`.
  const own = wanted === tryGit(root, "branch", "--show-current");
  for (const ref of own ? [`origin/${wanted}`] : [wanted, `origin/${wanted}`]) {
    const commit = tryGit(root, "rev-parse", "--verify", "--quiet", `${ref}^{commit}`);
    if (commit) return checkOut(root, remote, commit);
  }
  throw new Error(`There is no branch, pull request or folder "${wanted}".`);
}

async function pick(root) {
  const versions = otherVersions(root);
  versions.forEach(({ name, when, subject }, i) => console.log(`  ${i + 1}. ${name}  (${when})\n     ${subject}`));
  if (!process.stdin.isTTY) throw new Error("Name a version: npm run dev -- --switch <branch or pull request number>");
  const prompt = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = (await prompt.question(`\n${versions.length ? "Number from the list" : "Branch"}, #pull request, or branch name: `)).trim();
    if (!answer) return null;
    return versions[Number(answer) - 1]?.dir ?? resolveVersion(root, answer);
  } finally {
    prompt.close();
  }
}

function installIfNeeded(dir, env) {
  const modules = path.join(dir, "node_modules");
  const time = (file) => fs.statSync(file, { throwIfNoEntry: false })?.mtimeMs ?? 0;
  // A linked node_modules belongs to another checkout: never install into it.
  if (fs.lstatSync(modules, { throwIfNoEntry: false })?.isSymbolicLink()) return;
  const installed = time(path.join(modules, ".package-lock.json"));
  const outdated = dir.startsWith(VERSIONS + path.sep) && installed < time(path.join(dir, "package-lock.json"));
  if (installed && !outdated) return;
  console.log("[switch] Installing its packages. This takes a minute or two...");
  const { status } = spawnSync(NPM, ["ci", "--no-audit", "--no-fund"], { cwd: dir, env, stdio: "inherit", shell: process.platform === "win32" });
  if (status !== 0) throw new Error(`npm ci failed in ${dir}`);
}

/** Where Studio keeps its data when nothing overrides it: its home and Electron's folder. */
function dataFolders(env, platform = process.platform, userHome = os.homedir()) {
  const settings = {
    darwin: path.join(userHome, "Library", "Application Support"),
    win32: env.APPDATA || path.join(userHome, "AppData", "Roaming"),
  }[platform] ?? (env.XDG_CONFIG_HOME || path.join(userHome, ".config"));
  return {
    home: env.CODARA_HOME_DIR ?? env.SPARK_HOME_DIR ?? env.SPARK_USER_DATA_DIR ?? path.join(userHome, ".codarastudio"),
    app: env.SPARK_USER_DATA_DIR ?? path.join(settings, "Codara Studio"),
  };
}

function isRunning(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
}

/** The process that holds Chromium's lock on `app`, or null. A crash leaves the lock behind, and its pid may be anyone's by now. */
function openStudio(app) {
  let lock;
  try {
    lock = fs.readlinkSync(path.join(app, "SingletonLock"));
  } catch {
    return null;
  }
  const pid = Number(lock.slice(lock.lastIndexOf("-") + 1));
  if (!Number.isInteger(pid) || pid <= 1 || !isRunning(pid)) return null;
  // Without -ww, ps cuts the line at the width of the terminal.
  const { stdout } = spawnSync("ps", ["-ww", "-o", "command=", "-p", String(pid)], { encoding: "utf8" });
  return /electron|codara/i.test(stdout ?? "") ? pid : null;
}

async function closeStudio(pid, waitMs = 180_000) {
  process.kill(pid, "SIGTERM");
  const until = Date.now() + waitMs;
  while (isRunning(pid)) {
    if (Date.now() > until) throw new Error("Studio is still open, so nothing was changed. Close it, then run this again.");
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
}

/** Copies the data aside: the other version may save it in a way this one cannot read. */
function backUp({ home, app }, to) {
  fs.mkdirSync(to, { recursive: true, mode: 0o700 });
  const caches = new Set(["Cache", "Code Cache", "GPUCache", "DawnGraphiteCache", "DawnWebGPUCache"]);
  const copyEntry = (source, target, relative, skip) => {
    if (skip(relative)) return;
    try {
      const stat = fs.lstatSync(source);
      if (stat.isDirectory()) {
        fs.mkdirSync(target, { recursive: true, mode: stat.mode & 0o777 });
        for (const name of fs.readdirSync(source)) copyEntry(path.join(source, name), path.join(target, name), path.join(relative, name), skip);
      } else if (stat.isSymbolicLink()) {
        fs.symlinkSync(fs.readlinkSync(source), target);
      } else if (stat.isFile()) {
        // Takes no space until either side changes, where the disk can do that.
        fs.copyFileSync(source, target, fs.constants.COPYFILE_FICLONE);
        fs.utimesSync(target, stat.atime, stat.mtime);
      }
    } catch (error) {
      // Agents that are still closing move and delete their event files. Only
      // a file that is gone may be left out of the copy.
      if (error.code !== "ENOENT" || fs.lstatSync(source, { throwIfNoEntry: false })) throw error;
    }
  };
  const copy = (from, name, skip) => {
    if (fs.existsSync(from)) copyEntry(from, path.join(to, name), "", skip);
  };
  // Hook events that were already handled are thousands of files nothing reads again.
  const handled = path.join("hooks", "processed");
  copy(home, "home", (relative) => relative === "worktrees" || relative === handled);
  copy(app, "app", (relative) => caches.has(path.basename(relative)) || relative.startsWith("Singleton"));
}

/** For the version that takes the open Studio's place: the same data, which a dev build does not use unless asked (dev-home.cjs). */
function replaceEnv(source) {
  const env = { ...source, CODARA_DEV_REAL_DATA: "1" };
  delete env.npm_config_switch;
  delete env.npm_config_replace;
  return env;
}

async function replaceOpen(dir) {
  if (process.platform === "win32") throw new Error("--replace does not work on Windows. Close Studio, then run npm run dev in " + dir);
  if (process.env.SPARK_PANE_ID) throw new Error("Run this in a terminal outside Studio: closing Studio closes its own terminals.");
  const env = replaceEnv(process.env);
  installIfNeeded(dir, env);
  const folders = dataFolders(env);
  const pid = openStudio(folders.app);
  if (pid) {
    console.log("[switch] Closing the open Studio. Agents that are working stop.");
    await closeStudio(pid);
  }
  const backup = path.join(TEST_HOME, "backups", new Date().toISOString().replace(/[:.]/g, "-"));
  console.log("[switch] Copying your data first. Leave Studio closed: the new version opens by itself in under a minute.");
  backUp(folders, backup);
  if (openStudio(folders.app)) throw new Error("Studio was opened again during the copy, so the new version did not start. Run this again and leave Studio closed.");
  console.log(`[switch] Your data was copied to ${backup}`);
  return env;
}

async function runSwitch(root, wanted, replace = false) {
  const dir = wanted ? resolveVersion(root, wanted) : await pick(root);
  if (!dir) return;
  if (replace) {
    const env = await replaceOpen(dir);
    console.log(`[switch] Starting ${tryGit(dir, "log", "-1", "--format=%h %s") ?? dir} with your workspaces.`);
    console.log("[switch] To go back: Ctrl+C here, then start your usual Studio.");
    return launch(dir, env);
  }
  const env = separateEnv(process.env, TEST_HOME);
  installIfNeeded(dir, env);
  console.log(`[switch] Starting ${tryGit(dir, "log", "-1", "--format=%h %s") ?? dir}`);
  console.log(`[switch] A second Studio opens with its own settings and data (${TEST_HOME}).`);
  console.log("[switch] Your open Studio is not affected. Ctrl+C here closes the test one.");
  launch(dir, env);
}

function launch(dir, env) {
  const child = spawn(NPM, ["run", "dev"], { cwd: dir, env, stdio: "inherit", shell: process.platform === "win32" });
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(signal, () => child.kill(signal));
  child.on("error", (error) => {
    console.error(`[switch] ${error.message}`);
    process.exitCode = 1;
  });
  child.on("close", (code, signal) => {
    process.exitCode = code ?? 128 + (os.constants.signals[signal] || 0);
  });
}

module.exports = { switchRequest, separateEnv, replaceEnv, parseWorktrees, otherVersions, resolveVersion, dataFolders, openStudio, closeStudio, backUp, runSwitch, TEST_HOME };

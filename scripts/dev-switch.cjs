"use strict";

// `npm run dev -- --switch [branch | pull request | folder]`: run another
// version of Studio next to the one that is open. It gets a home of its own,
// so neither instance reads or writes the other's data, and the checkout this
// is called from is never touched. See CONTRIBUTING.md.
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

async function runSwitch(root, wanted) {
  const dir = wanted ? resolveVersion(root, wanted) : await pick(root);
  if (!dir) return;
  const env = separateEnv(process.env, TEST_HOME);
  installIfNeeded(dir, env);
  console.log(`[switch] Starting ${tryGit(dir, "log", "-1", "--format=%h %s") ?? dir}`);
  console.log(`[switch] A second Studio opens with its own settings and data (${TEST_HOME}).`);
  console.log("[switch] Your open Studio is not affected. Ctrl+C here closes the test one.");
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

module.exports = { switchRequest, separateEnv, parseWorktrees, otherVersions, resolveVersion, runSwitch, TEST_HOME };

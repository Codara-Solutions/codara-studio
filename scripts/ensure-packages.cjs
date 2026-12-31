#!/usr/bin/env node
"use strict";

// Installs the packages the code needs before Studio starts or builds from
// source. A `git pull` can bring code that needs a new package, and nothing
// else says so: Studio starts, and one feature ends with "Cannot find package".
//
// npm writes what it installed to node_modules/.package-lock.json. Optional
// packages are left out: which ones are there depends on the system.

const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const ROOT = path.join(__dirname, "..");

const packagesIn = (file) => JSON.parse(fs.readFileSync(file, "utf8")).packages ?? {};

/** Names of the packages that are missing or at another version than the lock file's. */
function stalePackages(root) {
  const wanted = packagesIn(path.join(root, "package-lock.json"));
  let installed = {};
  try {
    installed = packagesIn(path.join(root, "node_modules", ".package-lock.json"));
  } catch {
    // Never installed, or by another package manager.
  }
  return Object.entries(wanted)
    .filter(([at, entry]) => at.startsWith("node_modules/") && !entry.optional && !entry.devOptional && !entry.peer)
    .filter(([at, entry]) => installed[at]?.version !== entry.version || !fs.existsSync(path.join(root, at, "package.json")))
    .map(([at]) => at.slice(at.lastIndexOf("node_modules/") + "node_modules/".length));
}

// `npm install` and not `npm ci`, which first deletes everything and would
// leave nothing without a network. --no-save keeps the lock file as it is.
function npmInstall(root) {
  const npm = process.env.npm_execpath;
  const args = ["install", "--no-save", "--no-audit", "--no-fund"];
  const result = npm && /\.c?js$/.test(npm)
    ? spawnSync(process.execPath, [npm, ...args], { cwd: root, stdio: "inherit" })
    : spawnSync("npm", args, { cwd: root, stdio: "inherit", shell: process.platform === "win32" });
  return result.status === 0;
}

/** @returns {boolean} whether the packages match the code now */
function ensurePackages({ root = ROOT, install = npmInstall, log = (line) => console.error(`[packages] ${line}`) } = {}) {
  const stale = stalePackages(root);
  if (!stale.length) return true;
  const names = `${stale.slice(0, 3).join(", ")}${stale.length > 3 ? ` and ${stale.length - 3} more` : ""}`;
  // A linked folder belongs to another checkout, which may need these versions.
  if (fs.lstatSync(path.join(root, "node_modules"), { throwIfNoEntry: false })?.isSymbolicLink()) {
    log(`not up to date: ${names}. node_modules is a link to another checkout, so nothing was installed.`);
    return true;
  }
  log(`the code needs other packages than the installed ones (${names}), installing them`);
  if (install(root) && !stalePackages(root).length) return true;
  // The packages can be there while a native one was not built. Without npm's
  // list the next start tries again.
  fs.rmSync(path.join(root, "node_modules", ".package-lock.json"), { force: true });
  log("could not install them. Run `npm install` in this folder, then try again.");
  return false;
}

if (require.main === module && !ensurePackages()) process.exitCode = 1;

module.exports = { ensurePackages, stalePackages };

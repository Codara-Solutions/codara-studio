#!/usr/bin/env node
"use strict";

// Does this pull request change documentation only? Run on GitHub's merge
// commit, whose first parent is the branch it merges into (fetch-depth: 2).
//
//   node scripts/ci-docs-only.cjs
//
// Writes docs=true to GITHUB_OUTPUT when every changed file is documentation,
// and ci.yml and ci-linux.yml then skip the app's suites. Anything else (one
// other file, no change, not a merge commit, a git error) leaves the output
// unset, and everything runs. Markdown under src/ or resources/ can be part of
// the app, so only these places count.

const { execFileSync } = require("node:child_process");
const fs = require("node:fs");

const DOCUMENTATION = /^(?:docs\/.+\.(?:md|png|jpe?g|webp|svg|gif)|[^/]+\.md|\.github\/.+\.md)$/;

const isDocsOnly = (files) => files.length > 0 && files.every((file) => DOCUMENTATION.test(file));

function changedFiles(cwd = process.cwd()) {
  const git = (...args) => execFileSync("git", args, { cwd, encoding: "utf8" });
  if (git("rev-list", "--parents", "-n", "1", "HEAD").trim().split(" ").length !== 3) return [];
  return git("diff", "--name-only", "--no-renames", "-z", "HEAD^1", "HEAD").split("\0").filter(Boolean);
}

module.exports = { isDocsOnly, changedFiles };

if (require.main === module) {
  let docs = false;
  try {
    docs = isDocsOnly(changedFiles());
  } catch (error) {
    console.log(`::warning::everything runs: ${error.message}`);
  }
  console.log(docs ? "only documentation changed" : "the app's suites run");
  if (docs && process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, "docs=true\n");
}

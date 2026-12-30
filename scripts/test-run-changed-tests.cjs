#!/usr/bin/env node
"use strict";

const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "changed-tests-"));
const run = (command, ...args) => execFileSync(command, args, { cwd: dir, encoding: "utf8" });
const write = (file, text) => fs.writeFileSync(path.join(dir, file), text);
const selected = (...flags) => run(process.execPath, "scripts/run-changed-tests.cjs", "--list", ...flags, "HEAD")
  .trim().split(/\r?\n/).slice(1);

try {
  run("git", "init", "--quiet");
  fs.mkdirSync(path.join(dir, "scripts"));
  fs.mkdirSync(path.join(dir, "src"));
  for (const runner of ["run-changed-tests.cjs", "run-all-tests.cjs"]) {
    fs.copyFileSync(path.join(__dirname, runner), path.join(dir, "scripts", runner));
  }
  write("scripts/test-view.cjs", 'for (const name of ["first.ts", "second.ts"]) read(name);');
  write("scripts/test-entry.cjs", 'bundle(path.join(root, "src", "entry.ts"));');
  write("scripts/test-extra.mjs", 'import "../src/unrelated.js";');
  write("docs-guide.md", "guide");
  write("scripts/guide-helper.cjs", 'read("docs-guide.md");');
  write("scripts/test-guide.cjs", 'read("docs-guide.md");');
  write("scripts/test-guide-built.cjs", '// test-runner: built\nread("docs-guide.md");');
  write("scripts/test-guide-word.cjs", 'start("docs-guide");');
  write("scripts/test-indirect.cjs", 'require("./guide-helper.cjs");');
  write("src/first.ts", "export const x = 1;");
  write("src/second.ts", "export const y = 2;");
  write("src/entry.ts", 'export { value } from "./dependency";');
  write("src/dependency.ts", "export const value = 3;");
  write("src/unrelated.js", "export default 4;");
  run("git", "add", ".");
  run("git", "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "fixture");
  assert.deepEqual(selected(), []);

  write("docs-guide.md", "new guide");
  assert.deepEqual(selected(), ["test-guide-built.cjs", "test-guide-word.cjs", "test-guide.cjs", "test-indirect.cjs"]);
  assert.deepEqual(selected("--direct"), ["test-guide.cjs"], "a documentation run has no build and skips suites that only share a helper or a word");
  write("docs-guide.md", "guide");

  write("src/second.ts", "export const y = 5;");
  assert.deepEqual(selected(), ["test-view.cjs"], "a list of source names is not a single joined path");

  // The old import is now broken. Git may record only the destination name.
  run("git", "mv", "src/dependency.ts", "src/moved.ts");
  assert.deepEqual(selected(), ["test-entry.cjs", "test-view.cjs"], "run importers of the old path too");
} finally {
  fs.rmSync(dir, { recursive: true, force: true });
}

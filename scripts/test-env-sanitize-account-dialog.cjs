#!/usr/bin/env node
"use strict";

// sanitizeNestedAgentEnv and Claude Code's account dialog variable: every
// child Codara starts outside a pane (worktree setup commands) and every pane
// goes through it. CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG is the person's own
// choice and survives; the "1" an outer Codara pane set (it carries Codara's
// mark, SPARK_CLAUDE_ACCOUNT_DIALOG_SET) is Codara's and goes, so it never
// reaches a child on the person's own login. Nothing else under CLAUDE_CODE_
// gets through.
//
//   node scripts/test-env-sanitize-account-dialog.cjs

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const esbuild = require("esbuild");

const ROOT = path.resolve(__dirname, "..");
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "codara-env-sanitize-dialog-"));

try {
  const outfile = path.join(TMP, "env-sanitize.cjs");
  esbuild.buildSync({
    entryPoints: [path.join(ROOT, "src", "main", "env-sanitize.ts")],
    bundle: true,
    platform: "node",
    format: "cjs",
    outfile,
    logLevel: "silent",
  });
  const { sanitizeNestedAgentEnv } = require(outfile);
  const run = (env) => {
    const copy = { PATH: "/bin", CLAUDE_CODE_ENTRYPOINT: "cli", CLAUDECODE: "1", ...env };
    sanitizeNestedAgentEnv(copy);
    return copy;
  };
  const dialog = (env) =>
    `${env.CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG ?? "unset"}|${env.SPARK_CLAUDE_ACCOUNT_DIALOG_SET ?? "unset"}`;

  for (const value of ["1", "0", ""]) {
    const env = run({ CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG: value });
    assert.equal(dialog(env), `${value}|unset`, `the person's own ${JSON.stringify(value)} survives`);
    assert.equal(env.CLAUDE_CODE_ENTRYPOINT, undefined, "the nesting markers still go");
    assert.equal(env.CLAUDECODE, undefined);
    assert.equal(env.PATH, "/bin");
  }
  assert.equal(
    dialog(run({ CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG: "1", SPARK_CLAUDE_ACCOUNT_DIALOG_SET: "1" })),
    "unset|unset",
    "Codara's marked 1 from an outer pane goes",
  );
  assert.equal(
    dialog(run({ CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG: "0", SPARK_CLAUDE_ACCOUNT_DIALOG_SET: "1" })),
    "0|unset",
    "a value the person changed after Codara's mark survives",
  );
  assert.equal(dialog(run({ SPARK_CLAUDE_ACCOUNT_DIALOG_SET: "1" })), "unset|unset", "a stray mark goes");
  assert.equal(run({ CLAUDE_CODE_DISABLE_ACCOUNT_DIALOGX: "1" }).CLAUDE_CODE_DISABLE_ACCOUNT_DIALOGX, undefined);
  console.log("PASS sanitizeNestedAgentEnv keeps the person's account dialog value and drops Codara's");
} finally {
  fs.rmSync(TMP, { recursive: true, force: true });
}

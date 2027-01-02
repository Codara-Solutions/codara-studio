#!/usr/bin/env node
"use strict";

// A sign-in account must not be deleted while an unfinished run or worker
// still uses it (src/main/orchestration/pi-account-run-guard.ts).
//
//   node scripts/test-pi-account-run-guard.cjs

const assert = require("node:assert/strict");
const path = require("node:path");
const esbuild = require("esbuild");

const built = esbuild.buildSync({
  entryPoints: [path.join(__dirname, "../src/main/orchestration/pi-account-run-guard.ts")],
  bundle: true,
  write: false,
  platform: "node",
  format: "cjs",
});
const mod = { exports: {} };
new Function("module", "exports", "require", built.outputFiles[0].text)(mod, mod.exports, require);
const { assertPiAccountProfileIsNotActive: guard, PI_ACCOUNT_IN_USE_MESSAGE } = mod.exports;

const run = (status, extra = {}) => ({ status, sparkCalls: [], workerAttempts: [], ...extra });
const refused = (...runs) => assert.throws(() => guard(runs, "mine"), { message: PI_ACCOUNT_IN_USE_MESSAGE }, JSON.stringify(runs));
const allowed = (...runs) => assert.doesNotThrow(() => guard(runs, "mine"), JSON.stringify(runs));

const selected = { chatAccountProfileId: "mine" };
// The selector has moved on, the call that is still running has not.
const called = { chatAccountProfileId: "other", sparkCalls: [{ accountProfileId: "mine" }] };
const attempt = (status, accountProfileId = "mine") => ({ workerAttempts: [{ accountProfileId, status }] });

for (const uses of [selected, called]) {
  // "a-later-status": one the guard does not know counts as unfinished.
  for (const status of ["running", "paused", "a-later-status"]) refused(run("complete"), run(status, uses));
  for (const status of ["complete", "failed", "cancelled"]) allowed(run(status, uses));
}
// A worker can outlive its run.
for (const status of ["running", "a-later-status"]) refused(run("complete", attempt(status)));
for (const status of ["succeeded", "failed", "timed_out", "cancelled"]) allowed(run("complete", attempt(status)));
allowed(run("running", { chatAccountProfileId: "other", ...attempt("running", "other") }));
allowed();

console.log("PASS an account in use by an unfinished run or worker is not deleted");

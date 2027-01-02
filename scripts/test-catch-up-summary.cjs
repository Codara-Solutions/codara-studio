#!/usr/bin/env node
"use strict";

// Unit tests for how one result reads (src/shared/catch-up-summary.ts): its
// first sentence, the state word it says plainly, and its text without
// addresses. Every report here is invented.

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const esbuild = require("esbuild");

const ROOT = path.resolve(__dirname, "..");
const TESTS = [];
function test(name, fn) {
  TESTS.push({ name, fn });
}

test("where it stands: the first sentence, a state only when the text says it plainly", ({ sum }) => {
  assert.equal(sum.catchUpFirstSentence("Fixed six review findings. Tests pass."), "Fixed six review findings.");
  assert.equal(sum.catchUpFirstSentence("Bumped v1.2 and more"), "Bumped v1.2 and more");
  assert.equal(sum.catchUpSubjectState("The pull request is merged"), "merged");
  assert.equal(sum.catchUpSubjectState("Not merged yet"), null);
  assert.equal(sum.catchUpSubjectState("The reviewer approved it"), "approved");
  assert.equal(sum.catchUpSubjectState("The build failed on Windows"), "failed");
  assert.equal(sum.catchUpSubjectState("The failing test is fixed"), null);
  assert.equal(sum.catchUpSubjectState("Waiting for the second builder"), "waiting");
  assert.equal(sum.catchUpSubjectState("Moved the button"), null);
});

test("review round 1: a state word never says the opposite of the sentence", ({ sum }) => {
  const state = (text) => sum.catchUpSubjectState(sum.catchUpFirstSentence(text));
  assert.equal(state("Merged origin/main into the branch and fixed the conflicts."), null);
  assert.equal(state("Merged main into the branch."), null);
  assert.equal(state("Not yet merged: waiting for CI."), "waiting");
  assert.equal(state("Ready to be merged once CI is green."), null);
  assert.equal(state("Changes requested, not yet approved."), null);
  assert.equal(state("No tests failed in the full run."), null);
  assert.equal(state("#51 is merged into main."), "merged");
  assert.equal(state("The pull request has been merged."), "merged");
  // The state is read from the first sentence only, which may be short.
  assert.equal(sum.catchUpFirstSentence("Done. The reviewer approved the change."), "Done.");
  assert.equal(state("Done. The reviewer approved the change."), null);
  assert.equal(sum.catchUpFirstSentence("#51 merged. Next is the docs."), "#51 merged.");
});

test("review round 2: no state from a question, a negation or a state that is over", ({ sum }) => {
  const state = (text) => sum.catchUpSubjectState(sum.catchUpFirstSentence(text));
  assert.equal(state("Is #12 merged? No, CI is red."), null);
  assert.equal(state("Approved? No, changes requested."), null);
  assert.equal(state("Merged? Not yet, CI is red"), null);
  assert.equal(state("Waiting is over: #12 is open again."), null);
  assert.equal(state("Blocked no longer: the key came back."), null);
  assert.equal(state("Nothing failed in the run."), null);
  assert.equal(state("Ran the suite without failing tests."), null);
  // Still a state when it says so plainly.
  assert.equal(state("Waiting for review: the frost table is done."), "waiting");
  assert.equal(state("The nightly run failed on the frost table."), "failed");
});

test("review round 2: the first sentence does not end at an abbreviation, a version, a decimal or an address", ({ sum }) => {
  assert.equal(sum.catchUpFirstSentence("Fixed the bug, e.g. the parser crash. Then the docs."), "Fixed the bug, e.g. the parser crash.");
  assert.equal(sum.catchUpFirstSentence("Compared the old import vs. the new one. Both pass."), "Compared the old import vs. the new one.");
  assert.equal(sum.catchUpFirstSentence("Watered bed No. 4 and the roses. Next the paths."), "Watered bed No. 4 and the roses.");
  assert.equal(sum.catchUpFirstSentence("Bumped to v1.2.3 and 3.5 ms faster, see https://example.com/a.b/c. Next."), "Bumped to v1.2.3 and 3.5 ms faster, see https://example.com/a.b/c.");
});

test("review round 1: an unclosed bracket of addresses takes no time", ({ sum }) => {
  for (const text of [
    `Shipped it (${"www.".repeat(40)}x`,
    `Shipped it (${"https://a,".repeat(40)}(`,
    `Shipped it (${"#11/1".repeat(40)} x`,
    `Shipped it (${"www.a ".repeat(40)}(`,
  ]) {
    const start = process.hrtime.bigint();
    sum.catchUpResultText(text);
    const ms = Number(process.hrtime.bigint() - start) / 1e6;
    assert.ok(ms < 200, `${text.slice(0, 30)}: ${ms} ms`);
  }
  assert.equal(sum.catchUpResultText("Done ([#12](https://example.com/p/12), see https://example.com/y_(z)) today."), "Done today.");
  assert.equal(sum.catchUpResultText("Done (#12, #13;) today."), "Done today.");
});

async function build(entry, outfile) {
  await esbuild.build({ entryPoints: [entry], outfile, bundle: true, platform: "node", format: "cjs", logLevel: "silent" });
  return require(outfile);
}

(async () => {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), "catch-up-summary-test-"));
  let failed = 0;
  try {
    const sum = await build(path.join(ROOT, "src", "shared", "catch-up-summary.ts"), path.join(out, "summary.cjs"));
    for (const { name, fn } of TESTS) {
      try {
        await fn({ sum });
        console.log(`ok - ${name}`);
      } catch (err) {
        failed += 1;
        console.error(`not ok - ${name}`);
        console.error(err);
      }
    }
  } finally {
    fs.rmSync(out, { recursive: true, force: true });
  }
  if (failed) {
    console.error(`${failed} of ${TESTS.length} failed`);
    process.exit(1);
  }
  console.log(`${TESTS.length} passed`);
})().catch((err) => {
  console.error(err);
  process.exit(1);
});

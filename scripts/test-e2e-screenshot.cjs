#!/usr/bin/env node
"use strict";

// tests/e2e/screenshot.ts: a capture is repeated only while Chromium says it
// has no frame to copy, for a bounded time, and every other failure reaches
// the spec at once.
//
//   node scripts/test-e2e-screenshot.cjs

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const esbuild = require("esbuild");

const E2E = path.resolve(__dirname, "..", "tests", "e2e");
const { code } = esbuild.transformSync(fs.readFileSync(path.join(E2E, "screenshot.ts"), "utf8"), {
  loader: "ts",
  format: "cjs",
});
const mod = { exports: {} };
// eslint-disable-next-line no-new-func
new Function("module", "exports", "require", code)(mod, mod.exports, require);
const { retryCapture, takeScreenshot } = mod.exports;

// The message Playwright gives when Electron is asked too early.
const refusal = (api = "page.screenshot") =>
  new Error(`${api}: Protocol error (Page.captureScreenshot): Unable to capture screenshot\nCall log:\n  - taking page screenshot`);

function clock() {
  let time = 0;
  const sleeps = [];
  return { sleeps, now: () => time, sleep: async (ms) => { sleeps.push(ms); time += ms; } };
}

function failing(times, error) {
  const run = async () => {
    run.calls += 1;
    if (run.calls <= times) throw error;
    return "png";
  };
  run.calls = 0;
  return run;
}

async function main() {
  for (const api of ["page.screenshot", "locator.screenshot", "cdpSession.send"]) {
    const capture = failing(2, refusal(api));
    assert.equal(await retryCapture(capture, clock()), "png");
    assert.equal(capture.calls, 3, api);
  }

  // Everything else is the spec's to see, on the first try.
  const others = [
    new Error("expect(locator).toBeVisible() failed"),
    new Error("page.screenshot: Target page, context or browser has been closed"),
    new Error("page.screenshot: Timeout 30000ms exceeded."),
    new Error("Protocol error (Page.captureScreenshot): Cannot take screenshot with 0 width."),
    Object.assign(new Error("ENOENT: no such file or directory"), { code: "ENOENT" }),
  ];
  for (const error of others) {
    const capture = failing(1, error);
    const time = clock();
    await assert.rejects(retryCapture(capture, time), (thrown) => thrown === error);
    assert.equal(capture.calls, 1, error.message);
    assert.deepEqual(time.sleeps, []);
  }

  // A window that never paints still fails, with Chromium's own error.
  const never = refusal();
  const capture = failing(Infinity, never);
  const time = clock();
  await assert.rejects(retryCapture(capture, { ...time, timeout: 1_000, interval: 100 }), (thrown) => thrown === never);
  assert.equal(capture.calls, 11);
  assert.equal(time.now(), 1_000);

  // The target and options reach Playwright unchanged.
  const options = { path: "a.png", animations: "disabled" };
  const target = { async screenshot(given) { assert.equal(this, target); assert.equal(given, options); return "png"; } };
  assert.equal(await takeScreenshot(target, options), "png");

  // Specs that always write a proof picture use the helper, and none wraps a
  // capture in a retried assertion block, which would hide other failures.
  // The two extension specs drive a real browser, not the Electron window.
  const browsers = new Set(["chrome-extension.spec.ts", "firefox-extension.spec.ts"]);
  const wrong = [];
  for (const name of fs.readdirSync(E2E).filter((file) => file.endsWith(".ts") && !browsers.has(file))) {
    const source = fs.readFileSync(path.join(E2E, name), "utf8");
    if (/\.screenshot\(\{\s*path: test(?:Info|\.info\(\))\.outputPath/.test(source)) wrong.push(`${name}: use takeScreenshot`);
    for (const [block] of source.matchAll(/expect\(async \(\) => \{(?:(?!expect\(async)[\s\S])*?\}\)\.toPass\(/g)) {
      if (/\bscreenshot\(|takeScreenshot\(/.test(block)) wrong.push(`${name}: a capture inside toPass`);
    }
  }
  assert.deepEqual(wrong, []);
  console.log("ok - Electron captures wait for the first frame and nothing else");
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});

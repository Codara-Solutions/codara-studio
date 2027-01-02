#!/usr/bin/env node
"use strict";

// Packages behind the code are installed before Studio starts or builds
// (scripts/ensure-packages.cjs), against throwaway folders and no network.

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test, after } = require("node:test");
const { ensurePackages, stalePackages } = require("./ensure-packages.cjs");

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "ensure-packages-"));
after(() => fs.rmSync(scratch, { recursive: true, force: true }));

const LOCK = {
  "": { version: "1.0.0" },
  "node_modules/@acme/sdk": { version: "2.0.0" },
  "node_modules/term": { version: "6.0.0" },
  "node_modules/only-mac": { version: "1.0.0", optional: true },
};

function checkout(installed) {
  const root = fs.mkdtempSync(path.join(scratch, "repo-"));
  fs.writeFileSync(path.join(root, "package-lock.json"), JSON.stringify({ packages: LOCK }));
  if (installed) put(root, installed);
  return root;
}

function put(root, versions) {
  const packages = {};
  for (const [name, version] of Object.entries(versions)) {
    packages[`node_modules/${name}`] = { version };
    fs.mkdirSync(path.join(root, "node_modules", name), { recursive: true });
    fs.writeFileSync(path.join(root, "node_modules", name, "package.json"), "{}");
  }
  fs.writeFileSync(path.join(root, "node_modules", ".package-lock.json"), JSON.stringify({ packages }));
}

const CURRENT = { "@acme/sdk": "2.0.0", term: "6.0.0" };
const never = () => assert.fail("nothing to install");
const log = () => {};

test("nothing runs when the packages match, another system's optional ones aside", () => {
  assert.equal(ensurePackages({ root: checkout(CURRENT), install: never, log }), true);
});

test("a new package, another version and a deleted folder are installed", () => {
  assert.deepEqual(stalePackages(checkout()), ["@acme/sdk", "term"]);
  assert.deepEqual(stalePackages(checkout({ term: "5.5.0" })), ["@acme/sdk", "term"]);
  const root = checkout(CURRENT);
  fs.rmSync(path.join(root, "node_modules", "term"), { recursive: true });
  assert.deepEqual(stalePackages(root), ["term"]);
  assert.equal(ensurePackages({ root, install: (at) => { put(at, CURRENT); return true; }, log }), true);
});

test("a failed install stops the start", () => {
  assert.equal(ensurePackages({ root: checkout(), install: () => false, log }), false);
  assert.equal(ensurePackages({ root: checkout(), install: () => true, log }), false);
  const root = checkout();
  assert.equal(ensurePackages({ root, install: (at) => { put(at, CURRENT); return false; }, log }), false);
  assert.notDeepEqual(stalePackages(root), [], "a half finished install is tried again");
});

test("packages shared from another checkout are left alone", { skip: process.platform === "win32" }, () => {
  const root = checkout();
  fs.symlinkSync(path.join(checkout({ term: "5.5.0" }), "node_modules"), path.join(root, "node_modules"));
  assert.equal(ensurePackages({ root, install: never, log }), true);
});

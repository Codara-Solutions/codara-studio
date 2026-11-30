"use strict";
// The Explorer's follow row (DESIGN.md, "Source Control", "Parent folders and
// agents elsewhere"): when it offers the active pane's folder, when it offers
// the way back, and when it stays away. Paths are invented.
//
//   node scripts/test-explorer-follow.cjs

const assert = require("node:assert/strict");
const path = require("node:path");
const esbuild = require("esbuild");

const ROOT = path.resolve(__dirname, "..");

async function load() {
  const out = await esbuild.build({
    entryPoints: [path.join(ROOT, "src/shared/explorer-follow.ts")],
    bundle: true,
    write: false,
    platform: "node",
    format: "cjs",
    logLevel: "silent",
  });
  const mod = { exports: {} };
  new Function("module", "exports", "require", out.outputFiles[0].text)(mod, mod.exports, require);
  return mod.exports;
}

async function main() {
  const { explorerFollow, isInsideFolder } = await load();
  const work = "/tmp/fake-home/work";

  // Inside the tree, or unknown: no row. A single repository with its panes inside looks as before.
  assert.equal(explorerFollow(work, work, null), null);
  assert.equal(explorerFollow(work, work, work), null);
  assert.equal(explorerFollow(work, work, `${work}/alpha`), null);
  assert.equal(explorerFollow(`${work}/`, work, `${work}/alpha/src`), null);

  // Outside the tree: offer it. A sibling that only shares the prefix is outside.
  assert.deepEqual(explorerFollow(work, work, "/tmp/fake-home/elsewhere/alpha-fix"), {
    kind: "show",
    folder: "/tmp/fake-home/elsewhere/alpha-fix",
  });
  assert.deepEqual(explorerFollow(work, work, "/tmp/fake-home/work-old/"), { kind: "show", folder: "/tmp/fake-home/work-old" });

  // A workspace opened below its repository root, the pane inside it: no row,
  // though the pane's repository (the root) is outside the workspace folder.
  const repo = "/tmp/fake-home/mono";
  assert.equal(explorerFollow(`${repo}/app`, `${repo}/app`, `${repo}/app/src`, repo), null);
  // The pane outside the workspace: the row offers its repository, not the bare folder.
  assert.deepEqual(explorerFollow(`${repo}/app`, `${repo}/app`, `${repo}/lib/src`, repo), { kind: "show", folder: repo });
  assert.deepEqual(explorerFollow(work, work, "/tmp/fake-home/elsewhere/alpha-fix/src", "/tmp/fake-home/elsewhere/alpha-fix"), {
    kind: "show",
    folder: "/tmp/fake-home/elsewhere/alpha-fix",
  });

  // The tree shows the pane's folder: the row offers the way back, whatever the pane does now.
  for (const pane of [null, work, "/tmp/fake-home/elsewhere/alpha-fix"]) {
    assert.deepEqual(explorerFollow(work, "/tmp/fake-home/elsewhere/alpha-fix", pane), { kind: "back", folder: work });
  }

  // Windows spellings.
  assert.equal(isInsideFolder("C:\\fake\\work", "C:\\fake\\work\\alpha"), true);
  assert.equal(isInsideFolder("C:\\fake\\work", "C:\\fake\\work2"), false);
  assert.equal(isInsideFolder("/", "/tmp"), true);

  console.log("explorer follow: ok");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

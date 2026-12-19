"use strict";

const assert = require("node:assert/strict");
const path = require("node:path");
const esbuild = require("esbuild");

const out = esbuild.buildSync({
  entryPoints: [path.resolve(__dirname, "../src/renderer/src/components/Terminal/recordedDiffModel.ts")],
  bundle: true, write: false, format: "cjs", platform: "node",
});
const mod = { exports: {} };
new Function("module", out.outputFiles[0].text)(mod);
const { editBlocks, quoteLine } = mod.exports;

const patch = "@@ -7,4 +10,3 @@ function f()\n abc\n---\n-old\n+++\n end\n@@\n-old\n+new";
const [a, b] = editBlocks(patch, true);
assert.equal(a.heading, "function f()");
assert.deepEqual(a.rows.map(([l, r]) => [l?.before, r?.after]), [[7, 10], [8, 11], [9, undefined], [10, 12]]);
assert.deepEqual(a.rows[1].map(line => line.text), ["--", "++"]);
assert.equal(quoteLine("a", a.rows[1][0]), "a:8 (removed in this reply)\n> --\n");
assert.equal(quoteLine("a", a.rows[1][1]), "a:11 (added in this reply)\n> ++\n");
assert.equal(b.rows[0][0].before, undefined);
assert.equal(b.rows[0][1].after, undefined);
assert.deepEqual(editBlocks(patch, false)[0].rows.map(([line]) => line.text), ["abc", "--", "old", "++", "end"]);

const [insert] = editBlocks("+new\n+\n+last", true);
assert.equal(insert.rows.length, 3);
assert.equal(insert.rows[1][1].text, "");
assert.equal(insert.rows[0][0], undefined);
assert.equal(insert.rows[0][1].after, undefined);
const [emoji] = editBlocks("-let flag = '🙂'\n+let flag = '🙃'", true);
for (const line of emoji.rows[0]) assert.equal(Array.from(line.text.slice(...line.highlight)).length, 1);
const notes = editBlocks("-a\n\\ No newline at end of file\n+b", false)[0];
assert.deepEqual(notes.rows.map(([line]) => line.kind), ["remove", "note", "add"]);
assert.deepEqual(editBlocks("", false), []);
console.log("Recorded diff lines, pairing, highlighting and Chat references passed");

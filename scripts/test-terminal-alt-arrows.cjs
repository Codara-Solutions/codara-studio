"use strict";

// Alt+arrow alone jumps by word in a default shell. xterm 6 sends a sequence
// no default shell binds, so Codara answers the key itself (altArrows.ts).

const assert = require("node:assert/strict");
const path = require("node:path");
const esbuild = require("esbuild");

const ROOT = path.resolve(__dirname, "..");
const built = esbuild.buildSync({
  entryPoints: [path.join(ROOT, "src/renderer/src/components/Terminal/altArrows.ts")],
  bundle: true, write: false, format: "cjs", platform: "node",
});
const mod = { exports: {} };
new Function("module", "exports", built.outputFiles[0].text)(mod, mod.exports);
const press = (key, mac, extra = {}) =>
  mod.exports.altArrowWordJump({ key, altKey: true, ctrlKey: false, shiftKey: false, metaKey: false, ...extra }, mac);

assert.deepEqual(["ArrowLeft", "ArrowRight", "ArrowUp"].map((key) => press(key, true)), ["\x1bb", "\x1bf", null]);
assert.deepEqual(["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].map((key) => press(key, false)),
  ["\x1b[1;5D", "\x1b[1;5C", "\x1b[1;5A", "\x1b[1;5B"]);
for (const extra of [{ altKey: false }, { ctrlKey: true }, { shiftKey: true }, { metaKey: true }]) {
  assert.equal(press("ArrowLeft", true, extra), null);
}
assert.equal(press("b", true), null);
console.log("PASS Alt+arrow alone jumps by word");

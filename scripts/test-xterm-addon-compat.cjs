// Every xterm.js addon is built against one core release and reads its
// internals. An addon from another generation loads fine and then fails at
// runtime: addon-webgl 0.19 on xterm 5.5 threw while falling back to the DOM
// renderer and left panes blank. The 6.x addons declare no peer range, so the
// versions published together are listed here; update the list with the core.
//
//   node scripts/test-xterm-addon-compat.cjs

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const ROOT = path.resolve(__dirname, "..");
const RELEASED_TOGETHER = {
  "@xterm/xterm": "6.0.0",
  "@xterm/headless": "6.0.0",
  "@xterm/addon-fit": "0.11.0",
  "@xterm/addon-search": "0.16.0",
  "@xterm/addon-unicode11": "0.9.0",
  "@xterm/addon-web-links": "0.12.0",
  "@xterm/addon-webgl": "0.19.0",
};

const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
const names = Object.keys({ ...pkg.dependencies, ...pkg.devDependencies }).filter((name) => name.startsWith("@xterm/"));
assert.deepEqual(names.sort(), Object.keys(RELEASED_TOGETHER).sort(), "every xterm package is in the list");
for (const name of names) {
  const { version } = JSON.parse(fs.readFileSync(path.join(ROOT, "node_modules", name, "package.json"), "utf8"));
  assert.equal(version, RELEASED_TOGETHER[name], `${name} belongs to another xterm.js release`);
}
console.log(`xterm packages match the ${RELEASED_TOGETHER["@xterm/xterm"]} release: ${names.join(", ")}`);

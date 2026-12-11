// The end-to-end specs that load the Chrome extension and press Connect must
// move it to the test's own port first. Without that the extension pairs on
// the default ports, where the Codara of whoever runs the tests listens, and
// a pairing prompt appears in that person's real app. Each browser a spec
// launches has its own extension, so each needs its own useLinkPort call.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const dir = path.join(__dirname, "..", "tests", "e2e");
const count = (text, needle) => text.split(needle).length - 1;

/** What is wrong with one spec's source, or null. */
function problem(source) {
  if (!source.includes("--load-extension") || !source.includes("#connect-button")) return null;
  const launches = count(source, "launchPersistentContext(");
  const moved = count(source, "await useLinkPort(");
  if (moved >= launches) return null;
  return `launches ${launches} browser(s) with the extension and presses Connect, but calls useLinkPort ${moved} time(s)`;
}

assert.equal(problem('args: ["--load-extension=x"]'), null, "a spec that never presses Connect needs no port");
assert.equal(
  problem('launchPersistentContext("--load-extension"); await useLinkPort(w, p); click("#connect-button")'),
  null,
);
assert.match(
  problem('launchPersistentContext("--load-extension"); click("#connect-button")'),
  /calls useLinkPort 0 time/,
);
assert.match(
  problem(
    'launchPersistentContext("--load-extension"); launchPersistentContext(b); await useLinkPort(w, p); click("#connect-button")',
  ),
  /launches 2 browser/,
);

const specs = fs.readdirSync(dir).filter((name) => name.endsWith(".spec.ts"));
const pairing = [];
for (const name of specs) {
  const source = fs.readFileSync(path.join(dir, name), "utf8");
  if (source.includes("--load-extension") && source.includes("#connect-button")) pairing.push(name);
  assert.equal(problem(source), null, `${name} ${problem(source)}`);
}
// The rule reads the specs' own words: if they are renamed it must not pass by finding nothing.
assert.ok(pairing.length >= 2, `expected the pairing specs, found ${pairing.join(", ") || "none"}`);

console.log(`e2e-extension-ports: ok (${pairing.join(", ")})`);

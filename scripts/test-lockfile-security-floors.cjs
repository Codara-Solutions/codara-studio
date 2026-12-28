// Security floors for both lockfiles.
//
//   node scripts/test-lockfile-security-floors.cjs
//
// Every copy of these packages in package-lock.json and cli/package-lock.json
// must be at or above the first version that fixes the advisories GitHub
// raised against them (Dependabot alerts 204 to 252, 256, 257, 259
// and 260). Several are reached
// only through `overrides` in package.json and cli/package.json: Pi 1.7.0
// pins cross-spawn 7.0.6 and minimatch 11.0.3 exactly, so a lockfile
// regenerated without those overrides, or an override that stops matching,
// would quietly put the vulnerable copies back. Nothing else in CI notices
// that: `npm ci` installs whatever the lockfile says.
//
// The check reads only the lockfiles, so it needs no network and no install.

const fs = require("node:fs");
const path = require("node:path");

const ROOT = path.resolve(__dirname, "..");
const LOCKFILES = ["package-lock.json", "cli/package-lock.json"];

// `from` limits a floor to one release line: minimatch 3 and 5 are not in
// the affected range and have no 11.x API, so only 7 and later must move.
const FLOORS = [
  { name: "cross-spawn", min: "7.1.2", advisories: "GHSA-ghv9-86vm-4v8m, GHSA-m6qr-m48x-3xhh, GHSA-w3gc-668g-rf8f" },
  { name: "dompurify", min: "3.5.0", advisories: "GHSA-hrxw-jjj6-2g2j, GHSA-qm7q-q8h9-jg8q" },
  { name: "ws", min: "8.23.0", advisories: "GHSA-37g9-w4hg-h9qr" },
  { name: "minimatch", from: "7.0.0", min: "11.0.10", advisories: "GHSA-cf2h-pxjq-68xw, GHSA-hqmv-qgp3-jx75, GHSA-c859-jr93-m5j4, GHSA-3924-r96c-gp9w" },
  { name: "hono", min: "4.13.26", advisories: "GHSA-h7mg-cq63-vhpq, GHSA-fchq-xxfc-3c5m and four more" },
  { name: "@hono/node-server", min: "2.1.6", advisories: "GHSA-jpvv-r467-5p4w, GHSA-qv5m-9pm6-hqp3" },
  { name: "tar", min: "8.0.2", advisories: "GHSA-7c32-79xj-j3jp and 17 more" },
  { name: "parse5", from: "7.0.0", min: "8.1.1", advisories: "GHSA-wp8c-jm64-5g84" },
  { name: "es-toolkit", min: "1.53.1", advisories: "GHSA-mc5p-3gj7-h877" },
  { name: "semver", from: "7.0.0", min: "7.8.6", advisories: "GHSA-rfgr-cjwv-66j6" },
];

function parse(version) {
  const m = /^(\d+)\.(\d+)\.(\d+)/.exec(version);
  if (!m) throw new Error(`not a release version: ${version}`);
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

function compare(a, b) {
  const x = parse(a);
  const y = parse(b);
  for (let i = 0; i < 3; i += 1) if (x[i] !== y[i]) return x[i] - y[i];
  return 0;
}

let failures = 0;
const check = (cond, msg) => {
  if (!cond) failures += 1;
  console.log((cond ? "PASS " : "FAIL ") + msg);
};

check(compare("7.0.6", "7.1.2") < 0 && compare("11.0.12", "11.0.10") > 0 && compare("8.23.1", "8.23.1") === 0,
  "version compare orders patch, minor and equal versions");

for (const lockfile of LOCKFILES) {
  const lock = JSON.parse(fs.readFileSync(path.join(ROOT, lockfile), "utf8"));
  check(lock.lockfileVersion >= 2 && lock.packages, `${lockfile} has a packages map`);
  const copies = new Map(FLOORS.map((floor) => [floor.name, []]));
  for (const [location, entry] of Object.entries(lock.packages || {})) {
    if (!location) continue;
    const name = entry.name || location.slice(location.lastIndexOf("node_modules/") + "node_modules/".length);
    if (copies.has(name) && entry.version) copies.get(name).push({ location, version: entry.version });
  }
  for (const floor of FLOORS) {
    for (const copy of copies.get(floor.name)) {
      if (floor.from && compare(copy.version, floor.from) < 0) continue;
      check(compare(copy.version, floor.min) >= 0,
        `${lockfile}: ${copy.location} ${copy.version} is at least ${floor.min} (${floor.advisories})`);
    }
  }
}

// The overrides are what hold the Pi copies up; say so when they go missing
// rather than leaving the reader to work it out from a version number.
for (const manifest of ["package.json", "cli/package.json"]) {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, manifest), "utf8"));
  const pi = ((pkg.dependencies || {})["@earendil-works/pi-coding-agent"] || "").replace(/^[^\d]*/, "");
  if (pi && compare(pi, "1.8.0") < 0) {
    const overrides = pkg.overrides || {};
    check(typeof overrides["cross-spawn"] === "string", `${manifest} overrides cross-spawn while Pi ${pi} pins 7.0.6`);
    check(Object.keys(overrides).some((key) => key.startsWith("minimatch@")),
      `${manifest} overrides minimatch while Pi ${pi} pins 11.0.3`);
  }
}

// npm applies an override without checking the range it replaces. node-gyp 12
// pipes the Electron headers into tar.extract(), which tar 8 no longer returns
// a stream for, so a fresh `npm ci` on Linux fails unless node-gyp gets the
// major it asks for: 13.2.0 is the first release that asks for tar 8, and
// @electron/rebuild still asks for node-gyp 12, hence the node-gyp override.
// A machine with the headers cached never notices.
for (const lockfile of LOCKFILES) {
  const packages = JSON.parse(fs.readFileSync(path.join(ROOT, lockfile), "utf8")).packages || {};
  for (const [location, entry] of Object.entries(packages)) {
    if (!location.endsWith("node_modules/node-gyp") || !entry.dependencies?.tar) continue;
    let base = location;
    while (base && !packages[`${base}/node_modules/tar`]) base = base.slice(0, Math.max(0, base.lastIndexOf("/node_modules/")));
    const copy = packages[base ? `${base}/node_modules/tar` : "node_modules/tar"];
    const wanted = entry.dependencies.tar;
    check(copy && parse(copy.version)[0] === parse(wanted.replace(/^[^\d]*/, ""))[0],
      `${lockfile}: ${location} gets tar ${copy?.version}, the major of its own range ${wanted}`);
  }
}

if (failures) {
  console.error(`\n${failures} check(s) failed`);
  process.exit(1);
}
console.log("\nall lockfile security floors hold");

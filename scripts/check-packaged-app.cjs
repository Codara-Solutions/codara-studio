// Packaged-app check: every package the main and preload bundles load at run
// time is inside the shipped app.asar, with its whole dependency closure.
//
//   node scripts/check-packaged-app.cjs <dist-dir | app.asar> [--min N]
//
// The main and preload bundles keep `require("pkg")` for every key of
// package.json `dependencies` (electron.vite.config.ts `build.externalizeDeps`),
// so the packaged app resolves them from the node_modules electron-builder
// copied into app.asar. Which files go in is decided by electron-builder's
// module collector and its file filter (minimatch). If either drops a package,
// nothing fails at build time: the app ships, and the feature dies with
// "Cannot find module" on a user's machine. That happened once already with
// electron-updater's `debug` (see the comment in electron.vite.config.ts).
//
// This reads the asar header (the file list, unpacked entries included), takes
// the bare specifiers from out/main and out/preload, and walks each package's
// `dependencies` with Node's lookup rules (nested node_modules first, then the
// parent folders). Optional and peer dependencies are followed when present
// and never required. Given a folder, it checks every `app.asar` below it and
// fails when there are fewer than --min (default 1).
//
// .github/workflows/release.yml runs it on the macOS and Windows packages
// before they are sealed for publication. Checked by test-check-packaged-app.

const fs = require("node:fs");
const path = require("node:path");
const { builtinModules } = require("node:module");

const BUILTINS = new Set([...builtinModules, ...builtinModules.map((name) => `node:${name}`)]);
// Supplied by the Electron runtime, never shipped.
const RUNTIME = new Set(["electron", "original-fs"]);
const BUNDLE_DIRS = ["out/main", "out/preload"];
// Lowercase npm package name, optionally scoped, with an optional subpath.
const PACKAGE_SPEC = /^((?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*)(?:\/.*)?$/;
const SPECIFIER = /\b(?:require|import)\(\s*["']([^"'\s]+)["']\s*\)/g;

function loadAsar() {
  return require("@electron/asar");
}

function packageNameOf(specifier) {
  if (BUILTINS.has(specifier) || RUNTIME.has(specifier)) return null;
  if (specifier.startsWith(".") || specifier.startsWith("/")) return null;
  const match = PACKAGE_SPEC.exec(specifier);
  return match ? match[1] : null;
}

/** Bare package names required by the given bundle sources. */
function requiredPackages(sources) {
  const names = new Set();
  for (const source of sources) {
    for (const match of source.matchAll(SPECIFIER)) {
      const name = packageNameOf(match[1]);
      if (name) names.add(name);
    }
  }
  return [...names].sort();
}

function readJson(asar, archive, file) {
  return JSON.parse(asar.extractFile(archive, file.replace(/^\//, "")).toString("utf8"));
}

/**
 * Checks one app.asar. Returns { required, packages, missing } where missing
 * lists "name (needed by X)" for each package that would not resolve.
 */
function checkArchive(archive, { asar = loadAsar() } = {}) {
  const files = new Set(asar.listPackage(archive).map((file) => file.split(path.sep).join("/")));
  const problems = [];
  for (const entry of ["/package.json", "/out/main/index.js", "/out/preload/index.js"]) {
    if (!files.has(entry)) problems.push(`${entry.slice(1)} (the app entry files)`);
  }
  const sources = [...files]
    .filter((file) => BUNDLE_DIRS.some((dir) => file.startsWith(`/${dir}/`)) && /\.(c|m)?js$/.test(file))
    .map((file) => asar.extractFile(archive, file.slice(1)).toString("utf8"));
  const required = requiredPackages(sources);

  // Node's lookup: <dir>/node_modules/<name>, then each parent folder's.
  const locate = (name, fromDir) => {
    const parts = fromDir.split("/").filter(Boolean);
    for (let i = parts.length; i >= 0; i--) {
      if (i > 0 && parts[i - 1] === "node_modules") continue;
      const base = parts.slice(0, i).join("/");
      const candidate = `${base ? `/${base}` : ""}/node_modules/${name}`;
      if (files.has(`${candidate}/package.json`)) return candidate;
    }
    return null;
  };

  const seen = new Set();
  const queue = required.map((name) => ({ name, from: "/", by: "out/main or out/preload", optional: false }));
  while (queue.length) {
    const { name, from, by, optional } = queue.shift();
    const found = locate(name, from);
    if (!found) {
      if (!optional) problems.push(`${name} (needed by ${by})`);
      continue;
    }
    if (seen.has(found)) continue;
    seen.add(found);
    const manifest = readJson(asar, archive, `${found}/package.json`);
    const label = `${manifest.name ?? name}@${manifest.version ?? "?"}`;
    for (const dep of Object.keys(manifest.dependencies ?? {})) {
      queue.push({ name: dep, from: found, by: label, optional: false });
    }
    for (const dep of [...Object.keys(manifest.optionalDependencies ?? {}), ...Object.keys(manifest.peerDependencies ?? {})]) {
      queue.push({ name: dep, from: found, by: label, optional: true });
    }
  }
  return { required, packages: seen.size, missing: [...new Set(problems)] };
}

function findArchives(target) {
  if (fs.statSync(target).isFile()) return [target];
  const found = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name !== "node_modules" && !entry.name.endsWith(".asar.unpacked")) walk(full);
      } else if (entry.name === "app.asar") {
        found.push(full);
      }
    }
  };
  walk(target);
  return found.sort();
}

function main(argv) {
  let target = null;
  let min = 1;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--min") min = Number(argv[++i]);
    else if (!target) target = argv[i];
    else throw new Error(`unexpected argument ${argv[i]}`);
  }
  if (!target || !Number.isInteger(min) || min < 1) {
    console.error("usage: node scripts/check-packaged-app.cjs <dist-dir | app.asar> [--min N]");
    return 2;
  }
  const archives = findArchives(path.resolve(target));
  if (archives.length < min) {
    console.error(`check-packaged-app: found ${archives.length} app.asar under ${target}, expected at least ${min}`);
    return 1;
  }
  let failed = false;
  for (const archive of archives) {
    const { required, packages, missing } = checkArchive(archive);
    const where = path.relative(process.cwd(), archive) || archive;
    if (missing.length) {
      failed = true;
      console.error(`FAIL ${where}: ${missing.length} missing from the package:`);
      for (const line of missing) console.error(`  - ${line}`);
    } else {
      console.log(`ok ${where}: ${required.length} external packages, ${packages} packages in their closure`);
    }
  }
  return failed ? 1 : 0;
}

if (require.main === module) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (error) {
    console.error(`check-packaged-app: ${error.message}`);
    process.exitCode = 2;
  }
}

module.exports = { checkArchive, findArchives, requiredPackages, packageNameOf, main };

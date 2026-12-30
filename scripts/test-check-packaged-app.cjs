"use strict";

// scripts/check-packaged-app.cjs: a package the main bundle requires, or one
// of its own dependencies, missing from app.asar fails the release build.

const { test, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { finished } = require("node:stream/promises");
const yaml = require("js-yaml");
const asar = require("@electron/asar");
const { checkArchive, findArchives, requiredPackages, main } = require("./check-packaged-app.cjs");

const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "codara-packaged-app-"));
after(() => fs.rmSync(temporary, { recursive: true, force: true }));

function write(root, file, content) {
  const full = path.join(root, file);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, typeof content === "string" ? content : JSON.stringify(content));
}

function pkg(name, version, extra = {}) {
  return { name, version, main: "index.js", ...extra };
}

// A tiny app the way electron-builder lays it out: the bundles under out/,
// production node_modules beside them.
async function packApp(name, { omit = [] } = {}) {
  const root = path.join(temporary, name, "app");
  write(root, "package.json", pkg("app", "1.0.0"));
  write(
    root,
    "out/main/index.js",
    '"use strict";const e=require("electron"),f=require("node:fs"),p=require("path");' +
      'const u=require("updater/lib/x.js");const s=require("@scope/ssh");require("./chunks/a.js");',
  );
  write(root, "out/main/chunks/a.js", 'module.exports=()=>import("lazy-pkg");');
  write(root, "out/preload/index.js", 'require("electron");');
  const modules = {
    "node_modules/updater/package.json": pkg("updater", "1.0.0", { dependencies: { debug: "^4" } }),
    "node_modules/updater/lib/x.js": "",
    // Nested copy wins over the hoisted one for its parent.
    "node_modules/debug/package.json": pkg("debug", "4.0.0", { dependencies: { ms: "^2" } }),
    "node_modules/ms/package.json": pkg("ms", "2.0.0"),
    "node_modules/@scope/ssh/package.json": pkg("@scope/ssh", "1.0.0", {
      dependencies: { asn1: "^1" },
      optionalDependencies: { "cpu-features": "*" },
      peerDependencies: { "not-installed-peer": "*" },
    }),
    "node_modules/@scope/ssh/node_modules/asn1/package.json": pkg("asn1", "1.0.0"),
    "node_modules/lazy-pkg/package.json": pkg("lazy-pkg", "1.0.0"),
  };
  for (const [file, content] of Object.entries(modules)) {
    if (!omit.some((prefix) => file.startsWith(prefix))) write(root, file, content);
  }
  const archive = path.join(temporary, name, "resources", "app.asar");
  fs.mkdirSync(path.dirname(archive), { recursive: true });
  // It hands back the archive's stream before the last files are on disk.
  await finished(await asar.createPackage(root, archive));
  return archive;
}

test("bare specifiers come from require and import calls, minus builtins and electron", () => {
  assert.deepEqual(
    requiredPackages([
      'require("fs");require("node:path");require("electron");require("./x");',
      'require("@a/b/sub/c.js");import("lazy");require("debug");x.require("debug")',
      'require(`tpl`);require("Foundation")',
    ]),
    ["@a/b", "debug", "lazy"],
  );
});

test("a complete package passes, following nested node_modules first", async () => {
  const archive = await packApp("complete");
  const result = checkArchive(archive);
  assert.deepEqual(result.missing, []);
  assert.deepEqual(result.required, ["@scope/ssh", "lazy-pkg", "updater"]);
  assert.equal(result.packages, 6);
});

test("a transitive dependency missing from the asar fails, naming who needs it", async () => {
  const archive = await packApp("missing-debug", { omit: ["node_modules/debug/"] });
  assert.deepEqual(checkArchive(archive).missing, ["debug (needed by updater@1.0.0)"]);
});

test("a package the bundle requires directly, or a nested dependency, is found missing", async () => {
  const top = await packApp("missing-top", { omit: ["node_modules/lazy-pkg/"] });
  assert.deepEqual(checkArchive(top).missing, ["lazy-pkg (needed by out/main or out/preload)"]);
  const nested = await packApp("missing-nested", { omit: ["node_modules/@scope/ssh/node_modules/asn1/"] });
  assert.deepEqual(checkArchive(nested).missing, ["asn1 (needed by @scope/ssh@1.0.0)"]);
});

test("the command checks every app.asar under a folder and enforces --min", async () => {
  await packApp("cli-a");
  const dir = path.join(temporary, "cli-a");
  assert.equal(findArchives(dir).length, 1);
  const log = console.log;
  const error = console.error;
  const lines = [];
  console.log = console.error = (line) => lines.push(line);
  try {
    assert.equal(main([dir]), 0);
    assert.equal(main([dir, "--min", "2"]), 1);
    await packApp("cli-b", { omit: ["node_modules/ms/"] });
    assert.equal(main([path.join(temporary, "cli-b")]), 1);
  } finally {
    console.log = log;
    console.error = error;
  }
  assert.ok(lines.some((line) => /ms \(needed by debug@4\.0\.0\)/.test(String(line))), lines.join("\n"));
});

test("the release build checks both packages before sealing them", () => {
  const workflow = yaml.load(fs.readFileSync(path.join(__dirname, "../.github/workflows/release.yml"), "utf8"));
  const steps = workflow.jobs.build.steps;
  const index = (pattern) => steps.findIndex((step) => pattern.test(step.run ?? ""));
  const check = index(/node scripts\/check-packaged-app\.cjs dist --min 2/);
  assert.ok(check > index(/npm run package:mac/), "runs after the macOS package");
  assert.ok(check > index(/npm run package:win/), "runs after the Windows package");
  assert.ok(check < index(/release-bundle\.cjs create/), "runs before the bundle is sealed");
});

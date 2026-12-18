#!/usr/bin/env node
"use strict";

// The file tree and file list sort with one shared Intl.Collator instead of
// localeCompare with options on every comparison (src/main/fs-tree.ts). The
// order must stay exactly what localeCompare gave, in every locale. The suite
// runs itself once per locale (LC_ALL/LANG pick the process's default locale)
// and checks, for every pair of names and paths, that compareNames agrees in
// sign with the old comparison, then that listDir and listFiles return that
// order on real folders.

const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const ROOT = path.resolve(__dirname, "..");
const LOCALES = ["en-US", "cs-CZ", "sv-SE", "de-DE", "es-ES"];

const NAMES = [
  "cha", "cia", "chata", "hrad", "aab", "ab", "t.ts", "z.ts", "t.tsx", "t-ts", "t_ts",
  "README.md", "readme2.md", "Zeta", "alpha", "Alpha2", "beta", "BETA3",
  "äpple", "apple", "zebra", "école", "ecole2", "Éclair", "ñandu", "nube", "Ötzi", "oz",
  "file10", "file2", "file1", "_hidden", ".env", "-dash", "~tilde", "日本", "😀smile",
];

function oldCompare(a, b) {
  return a.localeCompare(b, undefined, { sensitivity: "base" });
}

async function buildBundle(outfile) {
  const esbuild = require("esbuild");
  await esbuild.build({
    entryPoints: [path.join(ROOT, "src", "main", "fs-tree.ts")],
    outfile,
    bundle: true,
    platform: "node",
    format: "cjs",
    alias: { "@shared": path.join(ROOT, "src", "shared") },
    plugins: [
      {
        name: "stubs",
        setup(build) {
          build.onResolve({ filter: /^electron$|\/remote\/remote-fs$/ }, (args) => ({ path: args.path, namespace: "stub" }));
          build.onLoad({ filter: /.*/, namespace: "stub" }, (args) => ({
            contents: args.path === "electron"
              ? "module.exports = { app: { getPath: () => '' }, shell: {} };"
              : "module.exports = {};",
            loader: "js",
          }));
        },
      },
    ],
    logLevel: "silent",
  });
}

function sign(n) {
  return n < 0 ? -1 : n > 0 ? 1 : 0;
}

async function child(bundle, locale) {
  assert.equal(new Intl.Collator().resolvedOptions().locale, locale, "the requested default locale took effect");
  const { compareNames, listDir, listFiles } = require(bundle);

  const paths = NAMES.flatMap((name) => [`/r/${name}`, `/r/${name}/x.ts`, `/r/src/${name}`]);
  for (const list of [NAMES, paths]) {
    for (const a of list) {
      for (const b of list) {
        assert.equal(sign(compareNames(a, b)), sign(oldCompare(a, b)), `${locale}: ${a} vs ${b}`);
      }
    }
  }

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "codara-fs-sort-"));
  try {
    for (const [i, name] of NAMES.entries()) {
      if (i % 4 === 0) {
        fs.mkdirSync(path.join(tmp, name));
        fs.writeFileSync(path.join(tmp, name, "x.ts"), "");
      } else {
        fs.writeFileSync(path.join(tmp, name), "");
      }
    }
    const entries = await listDir(tmp);
    const expected = fs
      .readdirSync(tmp, { withFileTypes: true })
      .map((e) => ({ name: e.name, isDir: e.isDirectory() }))
      .sort((a, b) => (a.isDir !== b.isDir ? (a.isDir ? -1 : 1) : oldCompare(a.name, b.name)));
    assert.deepEqual(entries.map((e) => [e.name, e.isDir]), expected.map((e) => [e.name, e.isDir]), `${locale}: listDir order`);

    const { files } = await listFiles(tmp);
    const listed = files.map((f) => f.path);
    assert.deepEqual(listed, [...listed].sort(oldCompare), `${locale}: listFiles order`);
    assert.equal(listed.length, NAMES.length, "every file listed once");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  return localeProbe();
}

// A short order that differs between locales, so the parent can tell the
// locales were really different.
function localeProbe() {
  return ["hrad", "chata", "zebra", "äpple"].sort(oldCompare).join(" ");
}

async function main() {
  if (process.env.FS_SORT_CHILD_BUNDLE) {
    const probe = await child(process.env.FS_SORT_CHILD_BUNDLE, process.env.FS_SORT_CHILD_LOCALE);
    process.stdout.write(probe);
    return;
  }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "codara-fs-sort-bundle-"));
  try {
    const bundle = path.join(tmp, "fs-tree.cjs");
    await buildBundle(bundle);
    const target = path.join(tmp, "original");
    fs.mkdirSync(target);
    fs.symlinkSync(target, path.join(tmp, "alias"), "junction");
    const roots = await require(bundle).listDir(tmp);
    assert.equal(roots.find(item => item.name === "alias").shortcutTo, "original");
    assert.equal(roots.find(item => item.name === "original").shortcutTo, undefined);
    const probes = new Map();
    for (const locale of LOCALES) {
      const posix = `${locale.replace("-", "_")}.UTF-8`;
      const probe = execFileSync(process.execPath, [__filename], {
        env: {
          ...process.env,
          LC_ALL: posix,
          LANG: posix,
          FS_SORT_CHILD_BUNDLE: bundle,
          FS_SORT_CHILD_LOCALE: locale,
        },
        encoding: "utf8",
      });
      probes.set(locale, probe);
    }
    assert.notEqual(probes.get("cs-CZ"), probes.get("en-US"), "Czech sorts ch after h");
    assert.notEqual(probes.get("sv-SE"), probes.get("en-US"), "Swedish sorts ä after z");
    console.log(`PASS: fs-tree order unchanged in ${LOCALES.join(", ")}`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

#!/usr/bin/env node
"use strict";

// "Usage in the status bar" (the `usageBarLimits` preference) shows both
// limits unless the user chose otherwise. Guards:
//
//   - with no preference file, a value this build does not know, or a file
//     from a build that still had the usage forecast, both limits are shown,
//     nothing else in the file is lost, and the old forecast keys go
//   - a choice survives a restart and later saves of other settings
//
//   node scripts/test-usage-bar-preference.cjs

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const esbuild = require("esbuild");

const ROOT = path.resolve(__dirname, "..");
const OUT = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "codara-usage-bar-pref-"));
const HOME = path.join(OUT, "home");
fs.mkdirSync(HOME);
process.env.CODARA_HOME_DIR = HOME;
const PREFS = path.join(HOME, "spark-preferences.json");

let bundles = 0;
async function load(entry) {
  bundles += 1;
  const outfile = path.join(OUT, `bundle-${bundles}.cjs`);
  await esbuild.build({
    entryPoints: [path.join(ROOT, entry)],
    bundle: true,
    platform: "node",
    format: "cjs",
    outfile,
    logLevel: "silent",
    plugins: [
      {
        name: "stubs",
        setup(build) {
          build.onResolve({ filter: /^@shared\// }, (args) => ({
            path: path.join(ROOT, "src", "shared", `${args.path.slice("@shared/".length)}.ts`),
          }));
          build.onResolve({ filter: /^electron$/ }, () => ({ path: "electron", namespace: "stub" }));
          build.onLoad({ filter: /.*/, namespace: "stub" }, () => ({
            contents: `export const app = { getPath: () => ${JSON.stringify(HOME)}, isPackaged: false }; export const shell = {};`,
            loader: "js",
          }));
        },
      },
    ],
  });
  return require(outfile);
}

/** A fresh preference store, as after a restart. */
const prefsStore = () => load("src/main/preferences-store.ts");

(async () => {
  try {
    assert.equal(fs.existsSync(PREFS), false);
    assert.equal((await (await prefsStore()).loadPreferences()).usageBarLimits, "both", "no file: both limits");

    fs.writeFileSync(PREFS, JSON.stringify({
      usageForecast: true,
      usageForecastChosen: true,
      usageForecastIdeas: { workerForecast: true },
      usageBarLimits: "monthly",
      vimMode: true,
    }));
    const upgraded = await (await prefsStore()).loadPreferences();
    assert.equal(upgraded.usageBarLimits, "both");
    assert.equal(upgraded.vimMode, true);
    assert.deepEqual(Object.keys(upgraded).filter((key) => key.startsWith("usageForecast")), []);
    console.log("ok - a preferences file from a build with the forecast still loads");

    const store = await prefsStore();
    for (const choice of ["five-hour", "weekly", "closest", "both", "closest"]) {
      assert.equal((await store.setPreference("usageBarLimits", choice)).usageBarLimits, choice);
    }
    await store.setPreference("vimMode", false);
    assert.equal((await (await prefsStore()).loadPreferences()).usageBarLimits, "closest");
    console.log("ok - the choice survives a restart and other saves");
  } finally {
    fs.rmSync(OUT, { recursive: true, force: true });
  }
})().catch((err) => {
  console.error(err);
  process.exit(1);
});

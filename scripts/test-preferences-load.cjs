// src/main/preferences-store.ts: early callers share one read of the
// preferences file, and a value set while that read is in flight is not put
// back by it. Any boolean preference stands in for the one that needs it:
// Codara turns the graphics-card switch off at startup while other modules
// are still loading preferences, and a late read used to restore the old
// value, which the next save then wrote to disk.
//
// The startup reads (readPreferenceFromDiskSync, getPreferenceSync) give the
// defaults when the file is a named pipe or a link to one, instead of
// blocking the process for good; each runs in a child with a deadline, so a
// regression fails instead of hanging the suite (Linux and macOS only).
//
// A file from before numbered pins that unbound workspace.selectByIndex
// (then Alt+1..9) loads with agents.openPinned unbound too, once: a file
// saved since then is read as it is.
//
// One choice replaced the two agent feedback switches: only a stored
// autoReportStudioIssues true becomes Send automatically, and a saved file
// holds nothing an older Studio reads as permission to send unasked.
//
// The glass strengths became one switch: saved strengths are dropped, and
// only a glass tuned down to a flat fill turns the switch off, once.
//
//   node scripts/test-preferences-load.cjs
//
// Exits non-zero on any failed assertion.

const path = require("node:path");
const fs = require("node:fs");
const os = require("node:os");
const { spawnSync } = require("node:child_process");
const esbuild = require("esbuild");

const ROOT = path.resolve(__dirname, "..");
const SHARED_DIR = path.join(ROOT, "src", "shared");
const MODULE_TS = path.join(ROOT, "src", "main", "preferences-store.ts");

let failures = 0;
function check(name, cond, detail) {
  console.log(`${cond ? "  PASS" : "  FAIL"} ${name}${cond || detail === undefined ? "" : ` (${detail})`}`);
  if (!cond) failures += 1;
}

const sharedAlias = {
  name: "preferences-load-test",
  setup(build) {
    // Only reached through imports this test never calls.
    build.onResolve({ filter: /^electron$/ }, () => ({ path: "electron", namespace: "stub" }));
    build.onLoad({ filter: /.*/, namespace: "stub" }, () => ({
      contents: "module.exports = { app: { getPath: () => process.env.CODARA_HOME_DIR, isPackaged: false } };",
      loader: "js",
    }));
    build.onResolve({ filter: /^@shared\// }, (args) => ({
      path: path.join(SHARED_DIR, `${args.path.slice("@shared/".length)}.ts`),
    }));
  },
};

(async () => {
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), "preferences-load-test-"));
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "preferences-load-home-"));
  const savedHome = process.env.CODARA_HOME_DIR;
  try {
    const outfile = path.join(outDir, "preferences-store.cjs");
    await esbuild.build({ entryPoints: [MODULE_TS], bundle: true, platform: "node", format: "cjs", outfile, logLevel: "silent", plugins: [sharedAlias] });
    process.env.CODARA_HOME_DIR = home;
    fs.writeFileSync(path.join(home, "spark-preferences.json"), JSON.stringify({ remoteAccessEnabled: true }));
    const prefs = require(fs.realpathSync(outfile));

    const first = prefs.loadPreferences();
    const second = prefs.loadPreferences();
    const turnedOff = prefs.setPreference("remoteAccessEnabled", false);
    const late = prefs.loadPreferences();
    const [a, b, , c] = await Promise.all([first, second, turnedOff, late]);
    check("early callers share one read", a === b && b === c);
    check("once all of them settle, the cache holds the value that was set", prefs.getPreferenceCached("remoteAccessEnabled") === false);
    await prefs.flushPreferences();
    const onDisk = JSON.parse(fs.readFileSync(path.join(home, "spark-preferences.json"), "utf8"));
    check("and what is on disk", onDisk.remoteAccessEnabled === false);
    const again = await prefs.loadPreferences();
    check("a load after that returns the cache", again.remoteAccessEnabled === false);
    if (process.platform !== "win32") {
      for (const kind of ["a named pipe", "a link to a named pipe"]) {
        const pipeHome = fs.mkdtempSync(path.join(outDir, "pipe-home-"));
        const file = path.join(pipeHome, "spark-preferences.json");
        const pipe = kind === "a named pipe" ? file : path.join(pipeHome, "pipe");
        if (spawnSync("mkfifo", [pipe]).status !== 0) {
          check(`mkfifo works (${kind})`, false);
          continue;
        }
        if (pipe !== file) fs.symlinkSync(pipe, file);
        const child = `
          const prefs = require(process.argv[1]);
          const fromDisk = prefs.readPreferenceFromDiskSync("remoteAccessEnabled");
          const cached = prefs.getPreferenceSync("remoteAccessEnabled");
          process.stdout.write(JSON.stringify({ fromDisk, cached }));
        `;
        const run = spawnSync(process.execPath, ["-e", child, fs.realpathSync(outfile)], {
          env: { ...process.env, CODARA_HOME_DIR: pipeHome },
          encoding: "utf8",
          timeout: 15_000,
        });
        check(`${kind}: the startup reads return instead of blocking`, run.status === 0 && run.signal === null, `status ${run.status}, signal ${run.signal}`);
        check(`${kind}: with the defaults`, run.stdout === JSON.stringify({ fromDisk: false, cached: false }), run.stdout);
      }
    }

    // Numbered pins took the digit keys workspace.selectByIndex had. A file
    // from before them that unbound it starts agents.openPinned unbound;
    // unbinding the workspace keys afterwards leaves the pins alone.
    const restart = () => {
      delete require.cache[fs.realpathSync(outfile)];
      return require(fs.realpathSync(outfile));
    };
    const file = path.join(home, "spark-preferences.json");
    fs.writeFileSync(file, JSON.stringify({ githubLiveEvents: true }));
    const upgraded = restart();
    check("existing installations get the default agent worktree limit", (await upgraded.loadPreferences()).agentWorktreeLimit === 20);
    for (const limit of [7, 0]) {
      await upgraded.setPreference("agentWorktreeLimit", limit);
      check(`agent worktree limit ${limit} survives a restart`, (await restart().loadPreferences()).agentWorktreeLimit === limit);
    }
    for (const invalid of [-1, 0.5, "0", null]) {
      const saved = await upgraded.setPreference("agentWorktreeLimit", invalid);
      check(`invalid agent worktree limit ${JSON.stringify(invalid)} restores the default`, saved.agentWorktreeLimit === 20);
    }
    check("the old default-on stream does not opt anyone into local webhooks", (await upgraded.loadPreferences()).githubLiveEvents === false);
    await upgraded.setPreference("githubLiveEvents", true);
    check("an explicit opt-in survives a restart", (await restart().loadPreferences()).githubLiveEvents === true);

    for (const [stored, mode] of [
      [{}, "ask"],
      [{ autoReportStudioIssues: true, askBeforeAgentFeedback: true }, "auto"],
      [{ autoReportStudioIssues: true, askBeforeAgentFeedback: false }, "auto"],
      [{ autoReportStudioIssues: false, askBeforeAgentFeedback: false }, "ask"],
      [{ askBeforeAgentFeedback: false }, "ask"],
      [{ autoReportStudioIssues: "true" }, "ask"],
      [{ agentProblemReports: "never", autoReportStudioIssues: true }, "never"],
      [{ agentProblemReports: "ask", autoReportStudioIssues: true }, "ask"],
      [{ agentProblemReports: "auto" }, "auto"],
      ...["always", "", true, null, 1, {}].map((invalid) => [{ agentProblemReports: invalid, autoReportStudioIssues: true }, "ask"]),
    ]) {
      fs.writeFileSync(file, JSON.stringify(stored));
      const store = restart();
      check(`${JSON.stringify(stored)} loads as ${mode}`, (await store.loadPreferences()).agentProblemReports === mode);
      await store.setPreference("vimMode", true);
      const written = JSON.parse(fs.readFileSync(file, "utf8"));
      check("and is saved without the old switches", written.agentProblemReports === mode && !("autoReportStudioIssues" in written) && !("askBeforeAgentFeedback" in written));
      check("and survives a restart", (await restart().loadPreferences()).agentProblemReports === mode);
    }
    for (const [stored, on] of [
      [{}, true],
      [{ glassEffects: false, glassVeil: 40 }, false],
      [{ glassEffects: true, glassVeil: 40, glassBlur: 200, glassRefraction: 0, glassChroma: 0 }, true],
      [{ glassEffects: true, glassVeil: 10, glassBlur: 0, glassRefraction: 0 }, true],
      [{ glassEffects: true, glassVeil: 200, glassBlur: 0, glassRefraction: 0 }, false],
    ]) {
      fs.writeFileSync(file, JSON.stringify(stored));
      const store = restart();
      check(`glass ${JSON.stringify(stored)} loads ${on ? "on" : "off"}`, (await store.loadPreferences()).glassEffects === on);
      await store.setPreference("glassEffects", true);
      await store.flushPreferences();
      check("and is saved without the strengths", !/glass(Veil|Blur|Refraction|Chroma)/.test(fs.readFileSync(file, "utf8")));
      check("and can be turned on for good", (await restart().loadPreferences()).glassEffects === true);
    }
    fs.writeFileSync(file, JSON.stringify({ quickCommands: [{ id: "t", label: "Tests", command: "npm test" }], keybindings: { "quickCommands.open": "mod+shift+x" }, terminalRightClick: "menu" }));
    const old = restart();
    check("the right-click choice outlives quick commands", (await old.loadPreferences()).terminalRightClick === "menu");
    check("an unknown right-click choice pastes", (await old.setPreference("terminalRightClick", "sideways")).terminalRightClick === "paste");
    await old.flushPreferences();
    check("commands the user saved stay in the file", JSON.parse(fs.readFileSync(file, "utf8")).quickCommands?.[0]?.command === "npm test");
    fs.rmSync(file, { force: true });
    const reports = restart();
    await reports.setPreference("agentProblemReports", "never");
    check("setting an old switch changes nothing", (await reports.setPreference("autoReportStudioIssues", true)).agentProblemReports === "never");
    check("setting an invalid choice asks", (await reports.setPreference("agentProblemReports", "yes")).agentProblemReports === "ask");

    const keysAfterLoad = async (stored) => {
      if (stored === undefined) fs.rmSync(file, { force: true });
      else fs.writeFileSync(file, JSON.stringify(stored));
      return (await restart().loadPreferences()).keybindings;
    };
    const unbound = await keysAfterLoad({ keybindings: { "workspace.selectByIndex": null } });
    check("an old file that unbound the workspace keys starts the pinned keys unbound", unbound["agents.openPinned"] === null, JSON.stringify(unbound));
    const rebound = await keysAfterLoad({ keybindings: { "workspace.selectByIndex": "ctrl+alt+1" } });
    check("an old file that moved the workspace keys keeps the pinned keys' default", !("agents.openPinned" in rebound), JSON.stringify(rebound));
    const chosen = await keysAfterLoad({ keybindings: { "workspace.selectByIndex": null, "agents.openPinned": "ctrl+alt+1" } });
    check("a binding chosen for the pinned keys is kept", chosen["agents.openPinned"] === "ctrl+alt+1", JSON.stringify(chosen));
    await keysAfterLoad({ keybindings: { "workspace.selectByIndex": null } });
    const saver = restart();
    await saver.setPreference("vimMode", true);
    await saver.flushPreferences();
    const saved = JSON.parse(fs.readFileSync(file, "utf8"));
    check("the next save writes it, marked as read", saved.keybindings["agents.openPinned"] === null && saved.keybindingsPinsMigrated === true, JSON.stringify(saved.keybindings));
    const later = await keysAfterLoad({ keybindingsPinsMigrated: true, keybindings: { "workspace.selectByIndex": null } });
    check("a file from after the change that unbinds the workspace keys keeps the pinned keys", !("agents.openPinned" in later), JSON.stringify(later));
    await keysAfterLoad(undefined);
    const fresh = restart();
    check("a fresh installation starts with direct polling alone", (await fresh.loadPreferences()).githubLiveEvents === false);
    await fresh.setPreference("keybindings", { "workspace.selectByIndex": null });
    await fresh.flushPreferences();
    const afterUnbind = (await restart().loadPreferences()).keybindings;
    check("unbinding the workspace keys on a new install leaves the pinned keys bound, after a restart too", !("agents.openPinned" in afterUnbind), JSON.stringify(afterUnbind));
  } finally {
    if (savedHome === undefined) delete process.env.CODARA_HOME_DIR;
    else process.env.CODARA_HOME_DIR = savedHome;
    fs.rmSync(outDir, { recursive: true, force: true });
    fs.rmSync(home, { recursive: true, force: true });
  }
  if (failures > 0) {
    console.error(`\n${failures} check(s) failed`);
    process.exit(1);
  }
  console.log("\nall preferences-load checks passed");
})().catch((err) => {
  console.error(err);
  process.exit(1);
});

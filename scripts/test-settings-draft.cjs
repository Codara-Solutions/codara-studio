#!/usr/bin/env node
"use strict";

// The Settings dialog's draft (src/renderer/src/components/settings/settings-draft.ts):
// Terminal and API edits wait for Save, every other page saves at once. A save
// from another page refreshes the settings; the unsaved edits made here must
// survive it, and everything else must follow the refresh.

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const esbuild = require("esbuild");

const ROOT = path.resolve(__dirname, "..");

async function load() {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "codara-settings-draft-"));
  const outfile = path.join(temp, "settings-draft.cjs");
  try {
    await esbuild.build({
      entryPoints: [path.join(ROOT, "src", "renderer", "src", "components", "settings", "settings-draft.ts")],
      outfile,
      bundle: true,
      platform: "node",
      format: "cjs",
      logLevel: "silent",
    });
    return require(outfile);
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
}

// Plays the dialog: a draft, the saved settings, and the set of edited keys.
function dialog({ trackDraftEdit, mergeSettingsRefresh }, initial) {
  const state = { saved: initial, draft: initial, dirty: new Set() };
  return {
    state,
    edit(patch) {
      const next = { ...state.draft, ...patch };
      trackDraftEdit(state.dirty, state.draft, next, state.saved);
      state.draft = next;
    },
    refresh(settings) {
      state.saved = settings;
      state.draft = mergeSettingsRefresh(settings, state.draft, state.dirty);
    },
  };
}

const BASE = {
  terminalScrollbackLineLimit: 3000,
  terminalOsc52Clipboard: true,
  openRouterApiKey: "",
  openRouterModel: "model-a",
  theme: "dark",
  fontSize: 13,
};

async function main() {
  const mod = await load();

  // An unsaved Terminal edit survives a save made on another page.
  {
    const d = dialog(mod, BASE);
    d.edit({ terminalScrollbackLineLimit: 8000 });
    d.refresh({ ...BASE, theme: "light" });
    assert.equal(d.state.draft.terminalScrollbackLineLimit, 8000, "the unsaved edit is kept");
    assert.equal(d.state.draft.theme, "light", "the other page's save is taken");
  }

  // Edits on two draft pages both survive, and a later refresh too.
  {
    const d = dialog(mod, BASE);
    d.edit({ terminalOsc52Clipboard: false });
    d.edit({ openRouterModel: "model-b" });
    d.refresh({ ...BASE, fontSize: 15 });
    d.refresh({ ...BASE, fontSize: 16, theme: "light" });
    assert.deepEqual(d.state.draft, {
      ...BASE,
      terminalOsc52Clipboard: false,
      openRouterModel: "model-b",
      fontSize: 16,
      theme: "light",
    });
  }

  // Editing a value back to the saved one stops holding it over refreshes.
  {
    const d = dialog(mod, BASE);
    d.edit({ terminalScrollbackLineLimit: 8000 });
    d.edit({ terminalScrollbackLineLimit: 3000 });
    assert.equal(d.state.dirty.size, 0);
    d.refresh({ ...BASE, terminalScrollbackLineLimit: 5000 });
    assert.equal(d.state.draft.terminalScrollbackLineLimit, 5000, "a key not edited follows the refresh");
  }

  // Nothing edited: the draft is the refreshed settings themselves.
  {
    const d = dialog(mod, BASE);
    const next = { ...BASE, theme: "light" };
    d.refresh(next);
    assert.equal(d.state.draft, next);
  }

  // The SettingsDialog uses both helpers (the React wiring around them).
  const source = fs.readFileSync(path.join(ROOT, "src", "renderer", "src", "components", "SettingsDialog.tsx"), "utf8");
  assert.match(source, /trackDraftEdit\(dirtyKeysRef\.current, current, resolved, settingsRef\.current\)/);
  assert.match(source, /setDraft\(\(current\) => mergeSettingsRefresh\(settings, current, dirtyKeysRef\.current\)\)/);
  assert.match(source, /<ApiSettings draft=\{draft\} onChange=\{updateDraft\} \/>/);

  console.log("test-settings-draft: ok");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

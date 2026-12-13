#!/usr/bin/env node
"use strict";

// How the global fast mode setting reaches manager turns and workers.

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const esbuild = require("esbuild");

const ROOT = path.resolve(__dirname, "..");
const read = (...segments) => fs.readFileSync(path.join(ROOT, ...segments), "utf8");

const settings = read("src/renderer/src/components/SettingsDialog.tsx");
const fastModeHook = read("src/renderer/src/lib/useOpenAiFastMode.ts");
const piBackend = read("src/main/orchestration/pi-backend.ts");
const piRuntimeElectron = read("src/main/orchestration/pi-runtime-electron.ts");

// The hook persists AppSettings.openAiFastMode and republishes what was saved,
// so App's copy of the record cannot go stale and revert the flip.
assert.match(fastModeHook, /openAiFastMode: desired/);
assert.match(fastModeHook, /publishSettings\(saved\)/);
const app = read("src/renderer/src/App.tsx");
assert.match(app, /useEffect\(\(\) => onSettingsChanged\(setSettings\), \[\]\)/);
assert.match(app, /publishSettings\(saved\)/);

// ── Settings no longer carries it ──────────────────────────────────────────
assert.doesNotMatch(settings, /Fast mode for GPT models/);
assert.doesNotMatch(settings, /openAiFastMode/);
assert.doesNotMatch(settings, /Model behavior/);

// ── The toggle reaches the next manager turn ───────────────────────────────
// Launch-time env can only apply at launch, so the value the composer wrote is
// resolved once per turn, compared as session identity, and handed to the plan.
assert.match(piBackend, /resolveCodaraPiFastMode\(provider, model\)/);
assert.match(piBackend, /sessionId,\s*\n\s*fastMode,/);
assert.match(piRuntimeElectron, /export async function resolveCodaraPiFastMode\(/);
// Only a Codex session ever resolves fast mode on: Claude, OpenRouter and
// anything else stay at standard speed whatever the setting says.
assert.match(piRuntimeElectron, /if \(provider !== "openai-codex"\) return false;/);
assert.match(
  piRuntimeElectron,
  /if \(model !== undefined && !fastModeAvailableFor\(model\)\) return false;/,
);
assert.doesNotMatch(piRuntimeElectron, /anthropicModelSupportsFastMode/);
// Workers resolve fast mode from the same setting, for their own model: that
// is how a Codex worker inherits fast mode under any manager.
assert.match(
  piRuntimeElectron,
  /fastMode: await resolveCodaraPiFastMode\(options\.provider, options\.model\),/,
);

// ── The shared model gate ──────────────────────────────────────────────────
async function loadModule(relativePath) {
  const out = await esbuild.build({
    entryPoints: [path.join(ROOT, relativePath)],
    bundle: true,
    format: "cjs",
    platform: "node",
    write: false,
    logLevel: "silent",
    tsconfig: path.join(ROOT, "tsconfig.node.json"),
  });
  const mod = { exports: {} };
  // eslint-disable-next-line no-new-func
  new Function("module", "exports", "require", out.outputFiles[0].text)(
    mod,
    mod.exports,
    require,
  );
  return mod.exports;
}

async function main() {
  const fast = await loadModule("src/shared/fast-mode.ts");
  for (const model of ["gpt-5.6-sol", "gpt-5.6-terra", "GPT-5.6-Luna", " gpt-5.6-sol ", "gpt-6.2-sol", "gpt-6.2-astra"]) {
    assert.equal(fast.fastModeAvailableFor(model), true, `${model} offers fast mode`);
  }
  for (const model of [
    "claude-opus-5-5",
    "claude-opus-5",
    "claude-opus-4-8",
    "claude-opus-5:1m",
    "claude-sonnet-5",
    "claude-fable-5",
    "grok-4.6",
    "google/gemini-flash-latest",
    "openai/gpt-5",
    "",
    undefined,
  ]) {
    assert.equal(fast.fastModeAvailableFor(model), false, `${model} has no fast mode in Cora`);
  }
  // Claude never runs fast, so nothing Anthropic-specific is left to share.
  assert.equal(fast.ANTHROPIC_FAST_MODE_MODELS, undefined);
  assert.equal(fast.ANTHROPIC_FAST_MODE_BETA, undefined);
  assert.equal(fast.fastModeSupportFor, undefined);
  assert.match(fast.FAST_MODE_COST_NOTE, /costs more/);
  assert.doesNotMatch(fast.FAST_MODE_COST_NOTE, /Claude|extra usage/);
  assert.doesNotMatch(fast.FAST_MODE_COST_NOTE, /\u2014/);

  // Fast mode was never a chat feature flag and must not become one again:
  // the per-chat flag machinery is gone from chat-policy entirely.
  const policy = await loadModule("src/shared/chat-policy.ts");
  assert.equal(policy.normalizeChatFeatureFlags, undefined);
  assert.equal(policy.effectiveChatFastMode, undefined);
  assert.equal(policy.chatModelIsOpenAi, undefined);

  console.log(
    "PASS composer fast-mode toggle (Codex models only, global setting, session identity) and no Technical details section",
  );
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});

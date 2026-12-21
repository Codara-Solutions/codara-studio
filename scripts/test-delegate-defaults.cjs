#!/usr/bin/env node
"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const esbuild = require("esbuild");

const root = path.resolve(__dirname, "..");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "delegate-defaults-"));
const home = path.join(tmp, "user");
const studio = path.join(tmp, "studio");
const managedId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
Object.assign(process.env, {
  HOME: home, USERPROFILE: home, CODARA_HOME_DIR: studio,
  CODEX_HOME: path.join(home, "custom-codex"), GROK_HOME: path.join(home, "custom-grok"),
  CLAUDE_CONFIG_DIR: path.join(home, "custom-claude"), PI_CODING_AGENT_DIR: path.join(home, "custom-pi"),
});
delete process.env.ANTHROPIC_MODEL;
delete process.env.CLAUDE_CODE_EFFORT_LEVEL;

function write(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof value === "string" ? value : JSON.stringify(value));
}

function selectManaged(runtime) {
  write(path.join(studio, runtime + "-cli", "account-profiles.json"), {
    version: 1, defaultProfileId: managedId,
    profiles: [{ id: managedId, label: "Work", createdAt: new Date(0).toISOString(), updatedAt: new Date(0).toISOString() }],
  });
}

async function main() {
  const bundle = path.join(tmp, "defaults.cjs");
  await esbuild.build({
    entryPoints: [path.join(root, "src/main/delegate-defaults.ts")],
    bundle: true, platform: "node", format: "cjs", outfile: bundle,
    alias: { "@shared": path.join(root, "src/shared") },
    plugins: [{
      name: "test-preferences",
      setup(build) {
        build.onResolve({ filter: /^\.\/preferences-store$/ }, () => ({ path: "prefs", namespace: "fixture" }));
        build.onLoad({ filter: /.*/, namespace: "fixture" }, () => ({
          contents: "export async function loadPreferences() { return { piSessionProfileId: process.env.TEST_PI_PIN }; }",
        }));
      },
    }],
  });
  const { readDelegateDefaults: read } = require(bundle);
  assert.deepEqual(await read("codex"), {});
  assert.equal(fs.existsSync(studio), false, "reading defaults never provisions account directories");
  const file = path.join(process.env.CODEX_HOME, "config.toml");
  write(file, 'model = "base"\nmodel_reasoning_effort = "medium"\nprofile = "fast"\n[profiles.fast]\nmodel = "swift"');
  assert.deepEqual(await read("codex"), { model: "swift", effort: "medium" });
  selectManaged("codex");
  const managed = path.join(studio, "codex-cli/accounts", managedId, "home/config.toml");
  write(managed, 'model = "managed"\nmodel_reasoning_effort = "high"\napi_key = "private"');
  assert.deepEqual(await read("codex"), { model: "managed", effort: "high" });
  write(managed, "broken toml!");
  assert.deepEqual(await read("codex"), {});
  write(managed, 'model = "with spaces"\nmodel_reasoning_effort = "invalid"');
  assert.deepEqual(await read("codex"), {});
  write(managed, 'model = "large"\n#' + "a".repeat(1024 * 1024));
  assert.deepEqual(await read("codex"), {});
  write(path.join(process.env.CLAUDE_CONFIG_DIR, "settings.json"), { model: "sonnet", effortLevel: "low" });
  assert.deepEqual(await read("claude"), { model: "sonnet", effort: "low" });
  selectManaged("claude");
  write(path.join(studio, "claude-cli/live/home/settings.json"), { model: "opus", effortLevel: "max" });
  assert.deepEqual(await read("claude"), { model: "opus", effort: "max" });
  process.env.CLAUDE_CODE_EFFORT_LEVEL = "high";
  assert.deepEqual(await read("claude"), { model: "opus", effort: "high" });
  selectManaged("grok");
  write(path.join(studio, "grok-cli/accounts", managedId, "config.toml"), '[models]\ndefault = "grok-build"');
  assert.deepEqual(await read("grok"), { model: "grok-build" });
  write(path.join(home, ".gemini/antigravity-cli/settings.json"), { model: "Gemini Neon (High)" });
  assert.deepEqual(await read("antigravity"), { model: "Gemini Neon (High)", effort: "high" });
  delete process.env.OMP_PROFILE;
  delete process.env.PI_PROFILE;
  const ompConfig = path.join(process.env.PI_CODING_AGENT_DIR, "config.yaml");
  write(ompConfig, "modelRoles:\n  default: local/fast\ndefaultThinkingLevel: minimal\n");
  assert.deepEqual(await read("omp"), { model: "local/fast", effort: "minimal" });
  write(path.join(path.dirname(ompConfig), "config.yml"), "malformed: [");
  assert.deepEqual(await read("omp"), {});
  write(path.join(process.env.PI_CODING_AGENT_DIR, "settings.json"), {
    defaultModel: "fast", defaultProvider: "local", defaultThinkingLevel: "medium", modelThinkingLevels: { "local/fast": "minimal" },
  });
  delete process.env.TEST_PI_PIN;
  assert.deepEqual(await read("pi"), { model: "local/fast", effort: "minimal" });
  process.env.TEST_PI_PIN = managedId;
  assert.deepEqual(await read("pi"), {});
  console.log("Delegate defaults follow the active CLI settings and omit unavailable or invalid values.");
}

main().finally(() => fs.rmSync(tmp, { recursive: true, force: true })).catch(error => {
  console.error(error);
  process.exitCode = 1;
});

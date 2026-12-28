#!/usr/bin/env node
"use strict";

// The order of Cora's models and the fallback for a saved model that is gone.
//
//   node scripts/test-cora-model-preference.cjs

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const esbuild = require("esbuild");

const ROOT = path.resolve(__dirname, "..");
const SHARED_DIR = path.join(ROOT, "src", "shared");

async function bundle(entry) {
  const result = await esbuild.build({
    entryPoints: [entry],
    bundle: true,
    platform: "node",
    format: "cjs",
    write: false,
    logLevel: "silent",
    plugins: [{
      name: "cora-model-preference-aliases",
      setup(build) {
        build.onResolve({ filter: /^@shared\// }, (args) => ({
          path: path.join(SHARED_DIR, `${args.path.slice("@shared/".length)}.ts`),
        }));
      },
    }],
  });
  const mod = { exports: {} };
  new Function("module", "exports", "require", result.outputFiles[0].text)(
    mod,
    mod.exports,
    require,
  );
  return mod.exports;
}

async function main() {
  const composerTypes = await bundle(path.join(
    ROOT,
    "src/renderer/src/components/chat/composer/types.ts",
  ));
  const groups = composerTypes.buildVisibleGroups({ piCatalog: [
    { id: "gpt-6.2-astra", label: "GPT-6.2 Astra", provider: "openai-codex" },
  ] });
  assert.equal(groups[0].models[0].id, "gpt-6.2-sol", "GPT-6.2 Sol must lead OpenAI");
  assert.equal(
    composerTypes.resolvePreferredChatModel(groups, "gpt-6.2-astra")?.id,
    "gpt-6.2-astra",
  );
  assert.equal(
    composerTypes.resolvePreferredChatModel(composerTypes.buildVisibleGroups({}), "gpt-6-astra")?.id,
    "gpt-5.6-sol",
    "an unavailable saved model must use the normal fallback",
  );

  const preferenceStore = fs.readFileSync(
    path.join(ROOT, "src/main/preferences-store.ts"),
    "utf8",
  );
  assert.match(
    preferenceStore,
    /typeof src\.coraChatModel === "string"[\s\S]*?src\.coraChatModel\.trim\(\)/,
    "the preference store must preserve valid dynamic model ids",
  );

  console.log("PASS Cora model ordering and fallback");
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});

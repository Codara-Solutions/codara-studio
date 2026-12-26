// Which subscriptions can serve Cora and how account settings open.
//
//   node scripts/test-chat-account-readiness.cjs

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const esbuild = require("esbuild");

const ROOT = path.resolve(__dirname, "..");
const CHAT = path.join(ROOT, "src", "renderer", "src", "components", "chat");
const READINESS = path.join(CHAT, "account-readiness.ts");

async function loadReadiness() {
  const out = await esbuild.build({
    entryPoints: [READINESS],
    bundle: true,
    format: "cjs",
    platform: "node",
    write: false,
    logLevel: "silent",
    external: ["react"],
    tsconfig: path.join(ROOT, "tsconfig.node.json"),
  });
  const mod = { exports: {} };
  // eslint-disable-next-line no-new-func
  new Function("module", "exports", "require", out.outputFiles[0].text)(mod, mod.exports, require);
  return mod.exports;
}

let passed = 0;
function test(name, fn) {
  fn();
  passed += 1;
  console.log(`  PASS ${name}`);
}

async function main() {
  const R = await loadReadiness();
  const connection = (provider, extra = {}) => ({
    provider,
    connected: true,
    expired: false,
    canRefresh: true,
    ...extra,
  });

  test("a connected or refreshable credential makes its provider usable", () => {
    const usable = R.usableProvidersFromOverview({
      connections: [
        connection("anthropic"),
        connection("openai-codex", { expired: true, canRefresh: false }),
        connection("xai", { connected: false }),
      ],
      profiles: [connection("xai", { expired: true, canRefresh: true })],
    });
    assert.deepEqual([...usable].sort(), ["anthropic", "xai"]);
  });

  test("an empty profile has no usable provider and Pi presence is reported", () => {
    const readiness = R.readinessFromOverview({
      runtimeInstalled: false,
      runtimeVersion: null,
      runtimeExpectedVersion: "0.85.1",
      connections: [],
    });
    assert.equal(readiness.usableProviders.size, 0);
    assert.equal(readiness.runtimeMissing, true);
    assert.equal(readiness.settled, true);
  });

  const sections = await (async () => {
    const out = await esbuild.build({
      entryPoints: [path.join(ROOT, "src", "renderer", "src", "lib", "settings-sections.ts")],
      bundle: true,
      format: "cjs",
      platform: "node",
      write: false,
      logLevel: "silent",
      tsconfig: path.join(ROOT, "tsconfig.node.json"),
    });
    const mod = { exports: {} };
    // eslint-disable-next-line no-new-func
    new Function("module", "exports", "require", out.outputFiles[0].text)(mod, mod.exports, require);
    return mod.exports;
  })();

  test("a settings deep link accepts real tabs only", () => {
    assert.equal(sections.isSettingsTab("agents"), true);
    assert.equal(sections.isSettingsTab("remote-access"), true);
    assert.equal(sections.isSettingsTab("accounts"), false);
    assert.equal(sections.isSettingsTab("toString"), false);
    assert.equal(sections.isSettingsTab(undefined), false);
  });

  test("the accounts action deep-links to Settings > Agents", () => {
    const source = fs.readFileSync(READINESS, "utf8");
    assert.match(source, /"spark:open-settings", \{ detail: \{ section: "agents" \} \}/);
    const app = fs.readFileSync(path.join(ROOT, "src", "renderer", "src", "App.tsx"), "utf8");
    assert.match(app, /setSettingsInitialTab\(typeof detail\?\.section === "string" \? detail\.section : undefined\)/);
    assert.match(app, /initialTab=\{settingsInitialTab\}/);
    const dialog = fs.readFileSync(path.join(ROOT, "src", "renderer", "src", "components", "SettingsDialog.tsx"), "utf8");
    assert.match(dialog, /isSettingsTab\(initialTab\) \? initialTab : lastTab/);
  });

  test("only a settled read with no subscription and no OpenRouter needs an account", () => {
    const overview = { runtimeInstalled: true, runtimeVersion: "1", runtimeExpectedVersion: "1", connections: [] };
    assert.equal(R.needsCoraAccount(R.readinessFromOverview(overview)), true);
    // OpenRouter runs Cora with no subscription: telling that user to connect
    // an account would be wrong.
    assert.equal(R.needsCoraAccount(R.readinessFromOverview(overview, ["anthropic/claude-sonnet-4.5"])), false);
    assert.equal(
      R.needsCoraAccount(R.readinessFromOverview({ ...overview, connections: [connection("xai")] })),
      false,
    );
    // Unknown (failed read) and unsettled states never nag.
    assert.equal(
      R.needsCoraAccount({ usableProviders: null, runtimeMissing: false, openRouterReady: false, settled: true }),
      false,
    );
    assert.equal(
      R.needsCoraAccount({ usableProviders: new Set(), runtimeMissing: false, openRouterReady: false, settled: false }),
      false,
    );
  });

  // An account connected while no chat was mounted must reach the next new
  // chat's default model: the cached answer went stale when nothing listened.
  let connections = [];
  globalThis.window = {
    spark: {
      piSubscriptions: {
        status: async () => ({ runtimeInstalled: true, connections }),
        onEvent: () => () => {},
      },
      openRouter: { coraModels: async () => [] },
    },
  };
  const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
  const stop = R.subscribeCoraAccountReadiness(() => {});
  await tick();
  assert.equal((await R.loadCoraAccountReadiness()).usableProviders.size, 0);
  stop();
  connections = [connection("anthropic")];
  const stopAgain = R.subscribeCoraAccountReadiness(() => {});
  const fresh = await R.loadCoraAccountReadiness();
  stopAgain();
  assert.deepEqual([...fresh.usableProviders], ["anthropic"]);
  passed += 1;
  console.log("  PASS a readiness read after every chat closed does not reuse the stale answer");
  delete globalThis.window;

  console.log(`\n${passed} chat account readiness checks passed`);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});

// An automation can outlive a cancellation request. The account must stay
// leased until the CLI's actual close, including unsuccessful launches.
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { PassThrough } = require("node:stream");
const path = require("node:path");
const esbuild = require("esbuild");

const root = path.resolve(__dirname, "..");
const active = new Set();
const events = [];
const started = [];
const mocks = {
  "../binary-resolver": { resolveBinary: async (name) => name },
  "../env-sanitize": { processEnvWithoutElectronViteDev: () => ({}), sanitizeNestedAgentEnv() {} },
  "../path-reconstruction": { injectEnrichedPath() {} },
  "./pi-runtime-electron": {},
  "./automation-precheck": { killPrecheckTree() { events.push("stopping"); } },
  "node:child_process": {
    spawn(name, argv, { env }) {
      assert.equal(env.account, name);
      assert.ok(active.size);
      const child = Object.assign(new EventEmitter(), {
        stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
      });
      started.push(child);
      return child;
    },
  },
};
for (const provider of ["Claude", "Codex", "Grok"]) {
  const name = provider.toLowerCase();
  mocks["./native-" + name + "-profile-runtime"] = {
    ["resolveNewNative" + provider + "Profile"]: async () => ({ profileId: name, env: { account: name } }),
    ["acquireNative" + provider + "ProfileLease"]: (id, owner) => {
      assert.equal(id, name);
      assert(!active.has(owner));
      active.add(owner);
      return () => { assert(active.delete(owner)); events.push("released"); };
    },
    ["notifyNative" + provider + "ProfileLeaseReleased"]: (id) => {
      assert.equal(id, name);
      events.push("reconciled");
    },
  };
}

const bundle = esbuild.buildSync({
  entryPoints: [path.join(root, "src/main/orchestration/automation-cli.ts")],
  alias: { "@shared": path.join(root, "src/shared") },
  write: false, format: "cjs", platform: "node", bundle: true,
  external: Object.keys(mocks), supported: { "dynamic-import": false },
});
const loaded = { exports: {} };
new Function("module", "require", bundle.outputFiles[0].text)(loaded, (id) => mocks[id] ?? require(id));

async function check(harness, outcome) {
  events.length = 0;
  const controller = new AbortController();
  const task = { automationHarness: harness, modelHint: "test-model", effortHint: "medium", description: "Test" };
  const pending = loaded.exports.runAutomationCli(task, root, controller.signal);
  await new Promise((resolve) => setImmediate(resolve));
  const child = started.shift();
  assert(child);
  assert.equal(active.size, 1);
  if (outcome === "cancel") {
    controller.abort();
    assert.deepEqual(events, ["stopping"]);
    assert.equal(active.size, 1);
    child.emit("close", null, "SIGTERM");
    await assert.rejects(pending, /stopped/);
  } else if (outcome === "error") {
    child.emit("error", new Error("could not launch"));
    assert.equal(active.size, 1);
    child.emit("close", -1, null);
    await assert.rejects(pending, /could not launch/);
  } else {
    child.stdout.write(harness === "codex" ? "ok" : '{"subtype":"success","result":"ok"}');
    child.emit("close", 0, null);
    assert.equal((await pending).summary, "ok");
  }
  assert.equal(active.size, 0);
  assert.deepEqual(events.slice(-2), ["released", "reconciled"]);
}

async function main() {
  for (const harness of ["claude", "codex", "grok"]) {
    for (const outcome of ["success", "cancel", "error"]) await check(harness, outcome);
  }
  console.log("Native automation profile leases stay held until close and reconcile once.");
}
main().catch((err) => { console.error(err); process.exitCode = 1; });

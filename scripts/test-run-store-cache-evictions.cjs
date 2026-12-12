// What getRun puts in run-store's cache after reading run.json from disk.
//
// 1. A read that opened run.json before deleteRun removed the run folder can
//    finish after deleteRun evicted the run. It used to cache the run again,
//    so the deleted run came back in every later read until a restart.
// 2. A run folder whose name differs from the id inside its run.json used to
//    be cached under that id, replacing the run that really has it: one run
//    then showed another run's state after the next listRuns.
//
// The late read is held open on purpose: the first read of the run file
// waits until the test lets it finish. No timers decide the order.
//
//   node scripts/test-run-store-cache-evictions.cjs

const { completeStubExports } = require("./run-store-stub-exports.cjs");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const esbuild = require("esbuild");

const ROOT = path.resolve(__dirname, "..");
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), "codara-run-store-cache-evictions-"));
// Inside the checkout, so the bundle's external packages resolve.
const OUT = path.join(ROOT, "node_modules", ".cache", "run-store-cache-evictions-test");
const AT = "2026-11-17T09:00:00.000Z";

const noop = "const noop = () => {};";
const STUBS = {
  electron: `${noop}
export const app = { getPath: () => "/tmp", getVersion: () => "0.0.0", getName: () => "codara", isPackaged: false, on: noop, whenReady: () => Promise.resolve(), setName: noop };
export class BrowserWindow { static getAllWindows() { return []; } }
export class Notification { static isSupported() { return false; } show() {} on() {} }
export const ipcMain = { on: noop, handle: noop, removeHandler: noop };
export const shell = { openPath: noop, openExternal: noop, showItemInFolder: noop };
export const dialog = { showOpenDialog: noop, showMessageBox: noop };
export const clipboard = { readText: () => "", writeText: noop, readImage: () => null };
export const nativeImage = { createFromPath: () => null, createFromBuffer: () => null };
export const nativeTheme = { on: noop };
export const safeStorage = { isEncryptionAvailable: () => false };
export const webContents = { getAllWebContents: () => [] };
export default { app };`,
  "node-pty": `export function spawn() { throw new Error("node-pty is stubbed"); }
export default { spawn };`,
  "./backend-registry": `export function getBackend() { throw new Error("no manager backend in this test"); }
export function listBackends() { return []; }
export async function disposeManagerSessions() {}`,
  "./pi-runtime-electron": `export async function listCodaraPiSkillNames() { return new Set(); }
export async function resolveCodaraPiExecutionAccount() { throw new Error("stubbed"); }
export async function resolveCodaraPiRuntime() { throw new Error("stubbed"); }
export async function resolveCodaraPiLibrary() { throw new Error("stubbed"); }
export async function resolveUserPiRuntime() { throw new Error("stubbed"); }
export function codaraPiPaths() { return { home: "/tmp/codara-stub-pi" }; }
export async function cleanupPiMcpBridgeConfig() {}
export async function createCodaraPiWorkerLaunchPlan() { throw new Error("stubbed"); }`,
};

function runFixture(id, title) {
  return {
    id,
    title,
    status: "running",
    executionMode: "managed",
    chatBackend: "pi",
    chatMode: "execute",
    workspaceId: "ws-cache-evictions",
    cwd: HOME,
    artifactDir: path.join(HOME, "runs", id, "artifacts"),
    createdAt: AT,
    updatedAt: AT,
    steps: [],
    workerTasks: [],
    workerAttempts: [],
    humanMessages: [],
    sparkCalls: [],
  };
}

function writeRunFolder(folder, run) {
  const file = path.join(HOME, "runs", folder, "run.json");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(run, null, 2));
  return file;
}

async function bundleRunStore() {
  fs.mkdirSync(OUT, { recursive: true });
  const outfile = path.join(OUT, "run-store.cjs");
  await esbuild.build({
    entryPoints: [path.join(ROOT, "src", "main", "orchestration", "run-store.ts")],
    bundle: true,
    platform: "node",
    format: "cjs",
    outfile,
    logLevel: "silent",
    packages: "external",
    tsconfig: path.join(ROOT, "tsconfig.node.json"),
    plugins: [
      {
        name: "run-store-cache-evictions-stubs",
        setup(build) {
          build.onResolve({ filter: /^(electron|node-pty|\.\/backend-registry|\.\/pi-runtime-electron)$/ }, (args) => ({
            path: args.path,
            namespace: "stub",
          }));
          build.onLoad({ filter: /.*/, namespace: "stub" }, (args) => ({ contents: completeStubExports(args.path, STUBS[args.path]), loader: "js" }));
        },
      },
    ],
  });
  return outfile;
}

// The next read of `file` returns its content only when release() is called.
function holdNextRead(file) {
  const realReadFile = fs.promises.readFile;
  let release;
  const mayFinish = new Promise((resolve) => (release = resolve));
  let markHolding;
  const holding = new Promise((resolve) => (markHolding = resolve));
  let held = false;
  fs.promises.readFile = async function readFile(target, ...rest) {
    const content = await realReadFile.call(this, target, ...rest);
    if (!held && String(target) === file) {
      held = true;
      markHolding();
      await mayFinish;
    }
    return content;
  };
  return {
    holding,
    release: () => release(),
    restore: () => {
      fs.promises.readFile = realReadFile;
    },
  };
}

async function deletedRunStaysDeleted(runStore) {
  const runId = "run-deleted-during-read";
  const runFile = writeRunFolder(runId, runFixture(runId, "deleted during a read"));
  const hold = holdNextRead(runFile);
  try {
    const lateRead = runStore.getRun(runId); // the renderer listing runs
    await hold.holding; // it has the file as it was before the delete

    await runStore.deleteRun(runId);
    assert.equal(fs.existsSync(path.dirname(runFile)), false, "deleteRun removed the run folder");
    hold.release();
    const lateResult = await lateRead;

    assert.equal(
      await runStore.getRun(runId),
      null,
      "a read that opened run.json before deleteRun must not put the deleted run back in the cache",
    );
    assert.equal(lateResult, null, "a read that finishes after the delete reports the run as gone");
    assert.equal(
      (await runStore.listRuns()).some((run) => run.id === runId),
      false,
      "the deleted run is not listed again",
    );
  } finally {
    hold.restore();
  }
}

async function misnamedFolderLeavesOtherRunCached(runStore) {
  const runId = "run-real";
  writeRunFolder(runId, runFixture(runId, "the real run"));
  // A copy of another run's folder under a new name keeps the old id inside.
  writeRunFolder("run-copied-folder", runFixture(runId, "a copy under another folder name"));

  const real = await runStore.getRun(runId);
  assert.equal(real?.title, "the real run");

  await runStore.listRuns();
  await runStore.listRuns();

  const after = await runStore.getRun(runId);
  assert.equal(
    after,
    real,
    "listing a folder whose run.json carries another run's id must not replace that run in the cache",
  );
  assert.equal(after?.title, "the real run");
  const copied = await runStore.getRun("run-copied-folder");
  assert.equal(copied?.title, "a copy under another folder name", "the misnamed folder still reads its own file");
}

async function main() {
  process.env.CODARA_HOME_DIR = HOME;
  const runStore = require(await bundleRunStore());
  const cases = [
    ["a read that finishes after deleteRun does not bring the deleted run back", deletedRunStaysDeleted],
    ["a misnamed run folder does not overwrite another run's cache entry", misnamedFolderLeavesOtherRunCached],
  ];
  let failed = 0;
  for (const [name, fn] of cases) {
    try {
      await fn(runStore);
      console.log(`PASS ${name}`);
    } catch (error) {
      failed += 1;
      console.log(`FAIL ${name}`);
      console.error(error && error.stack ? error.stack : error);
    }
  }
  return failed;
}

main()
  .then((failed) => {
    fs.rmSync(HOME, { recursive: true, force: true });
    if (failed > 0) process.exit(1);
  })
  .catch((error) => {
    console.log("FAIL run-store cache evictions");
    console.error(error && error.stack ? error.stack : error);
    fs.rmSync(HOME, { recursive: true, force: true });
    process.exit(1);
  });

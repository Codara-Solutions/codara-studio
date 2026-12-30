// Deleting a run folder whose name differs from the id inside its run.json.
//
// A copied or renamed run folder keeps the id of the run it was copied from.
// deleteRun used to load it by its folder name and then clean up by the id
// inside the file: it removed the other run's folder, cache entry, worktrees
// and journal, and left the misnamed folder in place. The retention sweep
// picks runs by folder name, so it could delete a live run that way.
//
// Each case deletes the misnamed folder only, and checks that the run that
// really has the id is untouched: its folder, its run.json, its artifacts,
// its event journal, its cache entry, and no run-deleted notice for it.
//
// The same two ways to delete also keep a run whose worker changed files in a
// worktree of its own that was never merged back: that is the only copy.
//
//   node scripts/test-run-store-delete-misnamed-folder.cjs

const { completeStubExports } = require("./run-store-stub-exports.cjs");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const esbuild = require("esbuild");

const ROOT = path.resolve(__dirname, "..");
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), "codara-run-store-delete-misnamed-"));
// Inside the checkout, so the bundle's external packages resolve.
const OUT = path.join(ROOT, "node_modules", ".cache", "run-store-delete-misnamed-test");
const AT = "2026-11-17T09:00:00.000Z";
// Above RUN_RETENTION_KEEP in run-store.ts, so the sweep has something to purge.
const RETENTION_FILLERS = 50;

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

function runFixture(id, title, status, createdAt = AT) {
  return {
    id,
    title,
    status,
    executionMode: "managed",
    chatBackend: "pi",
    chatMode: "execute",
    workspaceId: "ws-delete-misnamed",
    cwd: HOME,
    artifactDir: path.join(HOME, "runs", id, "artifacts"),
    createdAt,
    updatedAt: createdAt,
    steps: [],
    workerTasks: [],
    workerAttempts: [],
    humanMessages: [],
    sparkCalls: [],
  };
}

function runFolder(name) {
  return path.join(HOME, "runs", name);
}

function writeRunFolder(folder, run) {
  const file = path.join(runFolder(folder), "run.json");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(run, null, 2));
  return file;
}

// The real run `runId` with an artifact and a journal line, and folder
// `copyName` holding an older copy of its run.json.
async function realRunAndCopy(runStore, runId, copyName, copyStatus) {
  writeRunFolder(runId, runFixture(runId, "the real run", "running"));
  const artifact = path.join(runFolder(runId), "artifacts", "report.md");
  fs.mkdirSync(path.dirname(artifact), { recursive: true });
  fs.writeFileSync(artifact, "the real run's report\n");
  const journal = path.join(runFolder(runId), "events.jsonl");
  fs.writeFileSync(journal, `${JSON.stringify({ runId, type: "run.created", timestamp: AT })}\n`);
  writeRunFolder(copyName, runFixture(runId, "an older copy under another folder name", copyStatus));

  const real = await runStore.getRun(runId);
  assert.equal(real?.title, "the real run");
  return {
    real,
    runJson: fs.readFileSync(path.join(runFolder(runId), "run.json"), "utf8"),
    artifact,
    journal,
    journalText: fs.readFileSync(journal, "utf8"),
  };
}

async function assertRealRunUntouched(runStore, runId, before, deletedNotices) {
  assert.equal(fs.existsSync(runFolder(runId)), true, "the folder of the run that really has the id still exists");
  assert.equal(
    fs.readFileSync(path.join(runFolder(runId), "run.json"), "utf8"),
    before.runJson,
    "its run.json is unchanged",
  );
  assert.equal(fs.existsSync(before.artifact), true, "its artifacts are still there");
  assert.equal(fs.readFileSync(before.journal, "utf8"), before.journalText, "nothing was added to its event journal");
  const after = await runStore.getRun(runId);
  assert.equal(after, before.real, "its cache entry is the same object as before");
  assert.equal(after.title, "the real run");
  assert.equal(after.status, "running");
  assert.deepEqual(
    deletedNotices.filter((notice) => notice.runId === runId),
    [],
    "no run-deleted notice was sent for it",
  );
}

function recordDeletedNotices(runStore) {
  const notices = [];
  const stop = runStore.onRunDeleted((notice) => {
    notices.push(notice);
  });
  return { notices, stop };
}

async function deleteRemovesOnlyTheMisnamedFolder(runStore) {
  const before = await realRunAndCopy(runStore, "run-a", "run-b", "complete");
  const deleted = recordDeletedNotices(runStore);
  try {
    await runStore.deleteRun("run-b");
  } finally {
    deleted.stop();
  }
  await assertRealRunUntouched(runStore, "run-a", before, deleted.notices);
  assert.equal(fs.existsSync(runFolder("run-b")), false, "the misnamed folder that was asked for is removed");
  assert.equal(await runStore.getRun("run-b"), null);
}

async function refuseLiveDeleteRemovesOnlyTheMisnamedFolder(runStore) {
  const before = await realRunAndCopy(runStore, "run-c", "run-d", "complete");
  const deleted = recordDeletedNotices(runStore);
  try {
    await runStore.deleteRun("run-d", { refuseLive: true });
  } finally {
    deleted.stop();
  }
  await assertRealRunUntouched(runStore, "run-c", before, deleted.notices);
  assert.equal(fs.existsSync(runFolder("run-d")), false, "the misnamed folder that was asked for is removed");
}

// The misnamed branch removes the folder by the name it was given, so that
// name must stay a folder directly under runs/.
async function misnamedDeleteStaysInsideRuns(runStore) {
  const outside = path.join(HOME, "outside-runs");
  fs.mkdirSync(outside, { recursive: true });
  fs.writeFileSync(path.join(outside, "run.json"), JSON.stringify(runFixture("run-g", "outside the runs folder", "complete")));
  await assert.rejects(runStore.deleteRun(path.join("..", "outside-runs")), /Not a run folder/);
  assert.equal(fs.existsSync(path.join(outside, "run.json")), true, "a folder outside runs/ is never removed");
}

// An empty name is the runs folder itself: never removed.
async function emptyNameIsNotARunFolder(runStore) {
  writeRunFolder("run-x", runFixture("run-x", "a run beside the stray file", "complete"));
  fs.writeFileSync(path.join(HOME, "runs", "run.json"), JSON.stringify(runFixture("run-x", "a stray run.json in runs/", "complete")));
  try {
    await assert.rejects(runStore.deleteRun(""));
    assert.equal(fs.existsSync(path.join(HOME, "runs", "run-x", "run.json")), true, "the runs folder is never removed");
  } finally {
    fs.rmSync(path.join(HOME, "runs", "run.json"), { force: true });
  }
}

// A link named like a run is a copy, never the folder it points to: only the
// link goes, the run it points to stays.
async function linkNamedLikeARunRemovesOnlyTheLink(runStore) {
  const before = await realRunAndCopy(runStore, "run-k", "run-scratch", "complete");
  fs.rmSync(runFolder("run-scratch"), { recursive: true, force: true });
  fs.symlinkSync(runFolder("run-k"), runFolder("run-j"), "dir");
  const deleted = recordDeletedNotices(runStore);
  try {
    await runStore.deleteRun("run-j");
  } finally {
    deleted.stop();
  }
  await assertRealRunUntouched(runStore, "run-k", before, deleted.notices);
  assert.equal(fs.existsSync(runFolder("run-j")), false, "the link is removed");
}

// On a case-insensitive disk (macOS, Windows) runs/run-I and runs/run-i are
// one folder. Linux disks here are case-sensitive, so the test makes
// runs/run-i an alias of runs/run-I for lstat and rm, the two calls that
// decide and do the delete. Asking for "run-I" must delete run "run-i" in
// full (its run-deleted notice is sent), not just drop its folder.
async function caseOnlyDifferenceDeletesTheRunInFull(runStore) {
  writeRunFolder("run-I", runFixture("run-i", "a run whose folder differs only in case", "complete"));
  const alias = runFolder("run-i");
  const real = runFolder("run-I");
  const mapped = (target) => (typeof target === "string" && (target === alias || target.startsWith(alias + path.sep)) ? real + target.slice(alias.length) : target);
  const { lstat, rm } = fs.promises;
  fs.promises.lstat = (target, ...rest) => lstat.call(fs.promises, mapped(target), ...rest);
  fs.promises.rm = (target, ...rest) => rm.call(fs.promises, mapped(target), ...rest);
  const deleted = recordDeletedNotices(runStore);
  try {
    await runStore.deleteRun("run-I");
  } finally {
    deleted.stop();
    fs.promises.lstat = lstat;
    fs.promises.rm = rm;
  }
  assert.equal(fs.existsSync(real), false, "the folder is removed");
  assert.deepEqual(
    deleted.notices.map((notice) => notice.runId),
    ["run-i"],
    "the run was deleted in full, with its run-deleted notice",
  );
}

async function waitFor(condition, what) {
  const deadline = Date.now() + 10_000;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

// The sweep runs once per process, from the first listRuns: this case must
// be the first one to list runs.
async function retentionPurgesOnlyTheMisnamedFolder(runStore) {
  const before = await realRunAndCopy(runStore, "run-e", "run-f", "complete");
  // Between two folders the sweep removes, so it has looked at this one too.
  const kept = writeRunFolder("run-unmerged", runWithUnmergedWork("run-unmerged", "2026-11-17T08:00:00.000Z"));
  writeRunFolder("run-oldest", runFixture("run-oldest", "the oldest finished run", "complete", "2026-11-17T07:00:00.000Z"));
  for (let index = 0; index < RETENTION_FILLERS; index += 1) {
    const id = `run-filler-${String(index).padStart(2, "0")}`;
    writeRunFolder(id, runFixture(id, `finished filler ${index}`, "complete", `2026-11-18T09:${String(index).padStart(2, "0")}:00.000Z`));
  }
  const deleted = recordDeletedNotices(runStore);
  try {
    await runStore.listRuns();
    // The real run is running, so the sweep may only purge the oldest
    // finished folder: the misnamed copy. It either removes that folder or,
    // before this fix, the real run's folder.
    await waitFor(
      () => !fs.existsSync(runFolder("run-f")) || !fs.existsSync(runFolder("run-e")),
      "the retention sweep to purge a folder",
    );
    await waitFor(() => !fs.existsSync(runFolder("run-oldest")), "the retention sweep to purge the oldest run");
  } finally {
    deleted.stop();
  }
  await assertRealRunUntouched(runStore, "run-e", before, deleted.notices);
  assert.equal(fs.existsSync(runFolder("run-f")), false, "the sweep removed the misnamed copy it picked");
  assert.equal(fs.existsSync(kept), true, "the sweep keeps a run whose work was never merged back");
  assert.equal(fs.existsSync(runFolder("run-filler-00")), true, "the sweep kept the newest finished runs");
}

function runWithUnmergedWork(id, createdAt = AT) {
  return {
    ...runFixture(id, "finished, but its work was never merged back", "complete", createdAt),
    workerAttempts: [{
      id: `${id}-attempt`,
      status: "succeeded",
      sandboxWorktreePath: path.join(HOME, "sandboxes", id),
      sandboxBranch: `codara/${id}`,
      sandboxBaseRepo: HOME,
    }],
  };
}

async function unmergedWorkIsNeverDeleted(runStore) {
  const file = writeRunFolder("run-m", runWithUnmergedWork("run-m"));
  const before = fs.readFileSync(file, "utf8");
  const deleted = recordDeletedNotices(runStore);
  try {
    await assert.rejects(runStore.deleteRun("run-m"), /not confirmed merged back \(codara\/run-m\).*Open or recover those worktrees/);
  } finally {
    deleted.stop();
  }
  assert.equal(fs.readFileSync(file, "utf8"), before, "nothing about the run changed");
  assert.deepEqual(deleted.notices, []);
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
        name: "run-store-delete-misnamed-stubs",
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

async function main() {
  process.env.CODARA_HOME_DIR = HOME;
  const runStore = require(await bundleRunStore());
  const cases = [
    ["deleteRun of a misnamed folder removes only that folder", deleteRemovesOnlyTheMisnamedFolder],
    ["deleteRun with refuseLive of a misnamed folder removes only that folder", refuseLiveDeleteRemovesOnlyTheMisnamedFolder],
    ["a misnamed delete never leaves the runs folder", misnamedDeleteStaysInsideRuns],
    ["the retention sweep purging a misnamed folder removes only that folder", retentionPurgesOnlyTheMisnamedFolder],
    ["a link named like a run removes only the link", linkNamedLikeARunRemovesOnlyTheLink],
    ["a name differing only in case deletes that run in full", caseOnlyDifferenceDeletesTheRunInFull],
    ["an empty name is not a run folder", emptyNameIsNotARunFolder],
    ["a run with work that was never merged back is not deleted", unmergedWorkIsNeverDeleted],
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
    console.log("FAIL run-store delete of a misnamed folder");
    console.error(error && error.stack ? error.stack : error);
    fs.rmSync(HOME, { recursive: true, force: true });
    process.exit(1);
  });

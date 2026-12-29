// What an older version saved for the whiteboard, opened by a version without
// it: the tab is dropped (from the strip and from a split) and the rest of the
// layout loads; a run keeps its whiteboard in run.json exactly as it was, also
// after the run is saved again.
//
//   node scripts/test-old-whiteboards.cjs

const { completeStubExports } = require("./run-store-stub-exports.cjs");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const esbuild = require("esbuild");

const ROOT = path.resolve(__dirname, "..");
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), "codara-old-whiteboards-"));
// Inside the checkout, so the bundle's external packages resolve.
const OUT = path.join(ROOT, "node_modules", ".cache", "old-whiteboards-test");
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

const REACT = `export const useCallback = (fn) => fn;
export const useEffect = () => {};
export const useLayoutEffect = () => {};
export const useMemo = (fn) => fn();
export const useRef = (v) => ({ current: v });
export const useState = (v) => [typeof v === "function" ? v() : v, () => {}];`;

async function bundle(entry, name, modules, tsconfig) {
  const outfile = path.join(OUT, name);
  const names = Object.keys(modules);
  await esbuild.build({
    entryPoints: [path.join(ROOT, entry)],
    bundle: true,
    platform: "node",
    format: "cjs",
    outfile,
    logLevel: "silent",
    packages: "external",
    tsconfig: path.join(ROOT, tsconfig),
    plugins: [
      {
        name: "old-whiteboards-stubs",
        setup(build) {
          build.onResolve({ filter: /.*/ }, (args) => (names.includes(args.path) ? { path: args.path, namespace: "stub" } : undefined));
          build.onLoad({ filter: /.*/, namespace: "stub" }, (args) => ({ contents: completeStubExports(args.path, modules[args.path]), loader: "js" }));
        },
      },
    ],
  });
  return require(outfile);
}

async function savedTabs() {
  const store = new Map();
  global.window = { localStorage: { getItem: (key) => store.get(key) ?? null, setItem: (key, value) => store.set(key, value) } };
  const source = fs.readFileSync(path.join(ROOT, "src/renderer/src/tabs/useTabs.ts"), "utf8");
  const prefix = source.match(/STORAGE_KEY_PREFIX = "([^"]+)"/)[1];
  const { useTabs } = await bundle("src/renderer/src/tabs/useTabs.ts", "useTabs.cjs", { react: REACT }, "tsconfig.web.json");

  const board = (id) => ({ id, kind: "whiteboard", title: "Untitled whiteboard" });
  const editor = { id: "e1", kind: "editor", title: "a.ts", path: "/repo/a.ts", entry: { path: "/repo/a.ts", name: "a.ts", isDir: false }, dirty: false };
  const grid = {
    id: "t1",
    kind: "terminal",
    title: "terminals",
    activePaneId: "d1",
    root: {
      kind: "split",
      direction: "horizontal",
      ratio: 0.5,
      a: { kind: "leaf", paneId: "p1", cwd: "/repo" },
      b: { kind: "leaf", paneId: "d1", content: { type: "tab", tabId: "board-2", tabKind: "whiteboard" } },
    },
  };
  store.set(`${prefix}ws`, JSON.stringify({ v: 7, tabs: [board("board-1"), grid, board("board-2"), editor], activeId: "board-1", closedChatRunIds: [] }));
  const { tabs, activeId } = useTabs("ws", "/repo");
  assert.deepEqual(tabs.map((tab) => tab.id), ["t1", "e1"], "both whiteboard tabs are gone, the others stay");
  assert.equal(tabs[0].root.kind, "leaf", "the split that held one is a single pane again");
  assert.equal(tabs[0].root.paneId, "p1");
  assert.equal(tabs[0].activePaneId, "p1");
  assert.ok(activeId === null || tabs.some((tab) => tab.id === activeId), "the selection is a tab that exists");
}

async function savedRun() {
  process.env.CODARA_HOME_DIR = HOME;
  const runStore = await bundle("src/main/orchestration/run-store.ts", "run-store.cjs", STUBS, "tsconfig.node.json");
  // A card with no title and a link to nothing: the old reader dropped both.
  const whiteboard = {
    version: 1,
    revision: 3,
    title: "Release plan",
    nodes: [{ id: "a", kind: "flow", title: "Build", x: 1.5, y: 2, extra: { kept: true } }, { id: "b", kind: "note", x: 0, y: 0 }],
    edges: [{ id: "ab", from: "a", to: "gone" }],
    updatedAt: AT,
  };
  const file = path.join(HOME, "runs", "run-old", "run.json");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(
    file,
    JSON.stringify({
      id: "run-old", title: "An old chat", status: "complete", executionMode: "managed", chatBackend: "pi", chatMode: "execute",
      workspaceId: "ws", cwd: HOME, artifactDir: path.join(HOME, "runs", "run-old", "artifacts"), createdAt: AT, updatedAt: AT,
      steps: [], workerTasks: [], workerAttempts: [], humanMessages: [], sparkCalls: [], whiteboard,
    }),
  );
  assert.equal((await runStore.getRun("run-old"))?.title, "An old chat", "the run loads");
  await runStore.renameRun({ runId: "run-old", title: "Renamed" });
  const saved = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.equal(saved.title, "Renamed", "the run was saved again");
  assert.deepEqual(saved.whiteboard, whiteboard, "its whiteboard is as it was");
}

async function main() {
  fs.mkdirSync(OUT, { recursive: true });
  await savedTabs();
  console.log("PASS a saved layout with whiteboard tabs loads without them");
  await savedRun();
  console.log("PASS a run keeps its old whiteboard untouched when it is saved again");
}

main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(() => fs.rmSync(HOME, { recursive: true, force: true }));

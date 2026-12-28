// What run-store's plan rewriters read as the user's own words
// (src/main/orchestration/user-intent.ts), against the synthetic note about
// queued board cards.
//
//   node scripts/test-user-intent.cjs

const path = require("node:path");
const fs = require("node:fs");
const esbuild = require("esbuild");

const ROOT = path.resolve(__dirname, "..");

const electronStub = {
  name: "electron-stub",
  setup(build) {
    build.onResolve({ filter: /^electron$/ }, () => ({ path: "electron", namespace: "stub" }));
    build.onLoad({ filter: /.*/, namespace: "stub" }, () => ({
      contents: [
        "export const app = { getPath: () => '/tmp/userdata', getVersion: () => '0.0.0', isPackaged: false, on: () => {}, whenReady: () => Promise.resolve() };",
        "export const BrowserWindow = { getAllWindows: () => [] };",
        "export class Notification { constructor() {} show() {} on() {} }",
        "export const shell = { openExternal: async () => {} };",
        "export const safeStorage = { isEncryptionAvailable: () => false, encryptString: (s) => Buffer.from(s), decryptString: (b) => b.toString() };",
        "export const ipcMain = { on: () => {}, handle: () => {} };",
        "export const nativeImage = { createFromPath: () => ({}) };",
        "export const clipboard = { writeText: () => {} };",
        "export const dialog = {};",
        "export const webContents = { getAllWebContents: () => [] };",
      ].join("\n"),
      loader: "js",
    }));
  },
};

let failures = 0;
function check(name, condition, detail) {
  if (condition) {
    console.log(`  PASS ${name}`);
  } else {
    failures += 1;
    console.log(`  FAIL ${name}${detail ? ` - ${detail}` : ""}`);
  }
}

function card(id, status) {
  const now = new Date().toISOString();
  return { id, title: `Card ${id}`, status, order: 0, createdAt: now, updatedAt: now };
}

async function main() {
  // Under node_modules so the bundle's external packages resolve.
  const bundleDir = path.join(ROOT, "node_modules", `.codara-user-intent-test-${process.pid}`);
  fs.mkdirSync(bundleDir, { recursive: true });

  // The synthetic note is delivered as user-authored text; pin that (a) its
  // wording never trips hasExplicitParallelAgentIntent (the canned staging
  // plan rewriter's trigger), and (b) the last-user-text heuristic skips
  // boardNote messages entirely, so even a hostile card title cannot arm it.
  const heurEntry = path.join(bundleDir, "entry-heuristics.ts");
  fs.writeFileSync(
    heurEntry,
    [
      `export { composeBoardNudgeMessage } from ${JSON.stringify(
        path.join(ROOT, "src", "main", "orchestration", "board-store.ts"),
      )};`,
      `export { hasExplicitParallelAgentIntent, isHeuristicUserMessage, latestUserRunMessageText } from ${JSON.stringify(
        path.join(ROOT, "src", "main", "orchestration", "user-intent.ts"),
      )};`,
    ].join("\n"),
  );
  const heurOut = path.join(bundleDir, "heuristics.bundle.cjs");
  await esbuild.build({
    entryPoints: [heurEntry],
    bundle: true,
    platform: "node",
    format: "cjs",
    outfile: heurOut,
    logLevel: "silent",
    packages: "external",
    plugins: [electronStub],
    tsconfig: path.join(ROOT, "tsconfig.node.json"),
  });
  const heur = require(heurOut);

  check(
    "the intent trigger itself still works",
    heur.hasExplicitParallelAgentIntent(
      "please spawn two workers in parallel and combine the results",
    ) === true,
  );
  const note = heur.composeBoardNudgeMessage([
    card("n1", "queued"),
    card("n2", "queued"),
    card("n3", "queued"),
  ]);
  check(
    "the composed nudge note never trips the parallel-agent trigger",
    heur.hasExplicitParallelAgentIntent(note) === false,
    note,
  );
  const boardNoteMessage = {
    id: "m2",
    runId: "r",
    author: "user",
    kind: "note",
    boardNote: true,
    message: "spawn workers in parallel and combine everything", // hostile-worst-case body
    createdAt: new Date().toISOString(),
  };
  check(
    "boardNote messages are not heuristic user messages",
    heur.isHeuristicUserMessage(boardNoteMessage) === false,
  );
  const heurRun = {
    humanMessages: [
      { id: "m1", runId: "r", author: "user", kind: "note", message: "real ask", createdAt: "2026-01-01T00:00:00.000Z" },
      boardNoteMessage,
    ],
  };
  check(
    "latestUserRunMessageText skips board notes",
    heur.latestUserRunMessageText(heurRun) === "real ask",
  );
  check(
    "a run whose only user text is a board note reads as empty intent",
    heur.latestUserRunMessageText({ humanMessages: [boardNoteMessage] }) === "",
  );

  fs.rmSync(bundleDir, { recursive: true, force: true });
  if (failures > 0) console.log(`\n${failures} user-intent check(s) failed.`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

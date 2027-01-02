// Runtime test for src/main/orchestration/direct-worker.ts: the boot-recovery
// decision table (report-first). esbuild bundles the REAL
// direct-worker.ts and stubs pty-manager / run-store so every decision is
// observable.
//
//   node scripts/test-direct-worker.cjs
//
// Exits non-zero on any failed assertion.

const path = require("node:path");
const fs = require("node:fs");
const os = require("node:os");
const esbuild = require("esbuild");

const ROOT = path.resolve(__dirname, "..");
const SHARED_DIR = path.join(ROOT, "src", "shared");
const DIRECT_WORKER_TS = path.join(ROOT, "src", "main", "orchestration", "direct-worker.ts");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const harnessPlugin = {
  name: "direct-worker-test-harness",
  setup(build) {
    build.onResolve({ filter: /^@shared\// }, (args) => ({
      path: path.join(SHARED_DIR, `${args.path.slice("@shared/".length)}.ts`),
    }));
    build.onResolve(
      { filter: /^(\.\/run-store|\.\.\/pty-manager)$/ },
      (args) => ({ path: args.path.replace(/^\.\.?\//, ""), namespace: "stub" }),
    );
    build.onLoad({ filter: /.*/, namespace: "stub" }, (args) => {
      const init =
        "globalThis.__DW ??= { runs: new Map(), failed: [], settled: [], statusUpdates: [], ptys: new Set(), runStoreLoads: 0 };\n";
      if (args.path === "pty-manager") {
        return {
          contents:
            init +
            "export function exists(id){ return globalThis.__DW.ptys.has(id); }\n",
          loader: "js",
        };
      }
      return {
        contents:
          init +
          "globalThis.__DW.runStoreLoads += 1;\n" +
          "export async function getRun(id){ return globalThis.__DW.runs.get(id) ?? null; }\n" +
          "export async function listRuns(){ return [...globalThis.__DW.runs.values()]; }\n" +
          "export async function failWorkerAttempt(runId, attemptId, error){ globalThis.__DW.failed.push({ runId, attemptId, error }); const run = globalThis.__DW.runs.get(runId); if (run) run.status = 'failed'; return run; }\n" +
          "export async function settleRecoveredDirectAttempt(runId, attemptId){ globalThis.__DW.settled.push({ runId, attemptId }); }\n" +
          "export async function updateRunStatus(input){ globalThis.__DW.statusUpdates.push(input); const run = globalThis.__DW.runs.get(input.runId); if (run) run.status = input.status; return run; }\n",
        loader: "js",
      };
    });
  },
};

async function main() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "spark-dw-"));
  const outfile = path.join(tmp, "direct-worker.bundle.cjs");
  await esbuild.build({
    entryPoints: [DIRECT_WORKER_TS],
    bundle: true,
    platform: "node",
    format: "cjs",
    outfile,
    logLevel: "silent",
    resolveExtensions: [".ts", ".js", ".cjs", ".mjs", ".json"],
    plugins: [harnessPlugin],
  });
  globalThis.__DW = {
    runs: new Map(),
    failed: [],
    settled: [],
    statusUpdates: [],
    ptys: new Set(),
    runStoreLoads: 0,
  };
  const D = globalThis.__DW;
  const dw = require(outfile);

  let passed = 0;
  const ok = (name, cond) => {
    if (!cond) throw new Error(`FAIL: ${name}`);
    passed += 1;
    console.log(`  PASS ${name}`);
  };
  ok("importing direct-worker does not load run-store", D.runStoreLoads === 0);

  const mkRun = (id, over = {}) => {
    const run = {
      id,
      workspaceId: "ws",
      title: `run ${id}`,
      status: "running",
      executionMode: "direct",
      humanMessages: [],
      steps: [{ id: "s1" }],
      workerTasks: [{ id: "t1", runtimePreference: "claude", modelHint: "claude-opus-4-8", effortHint: "high" }],
      workerAttempts: [],
      ...over,
    };
    D.runs.set(id, run);
    return run;
  };
  // ── 1) recovery decision table ──
  {
    D.runs.clear();
    D.failed.length = 0;
    D.settled.length = 0;
    D.statusUpdates.length = 0;

    // (a) report on disk → settle, never re-run.
    const reportPath = path.join(tmp, "final-report.json");
    fs.writeFileSync(reportPath, JSON.stringify({ status: "complete", summary: "done" }));
    mkRun("rec-report").workerAttempts.push({
      id: "att-r1", workerTaskId: "t1", attemptNumber: 1, status: "running", cwd: tmp, finalReportPath: reportPath,
    });
    // (b) no report → fail; the next message starts a fresh turn.
    mkRun("rec-no-report").workerAttempts.push({
      id: "att-r2", workerTaskId: "t1", attemptNumber: 1, status: "running", cwd: tmp,
      finalReportPath: path.join(tmp, "missing-1.json"),
    });
    // (d) attempt already terminal but the run never finalized → settle.
    mkRun("rec-settle").workerAttempts.push({
      id: "att-r4", workerTaskId: "t1", attemptNumber: 1, status: "succeeded", cwd: tmp,
    });
    // (e) no attempts at all → run failed.
    mkRun("rec-empty");
    // (f) paused runs are user-owned → untouched.
    mkRun("rec-paused", { status: "paused" }).workerAttempts.push({
      id: "att-r5", workerTaskId: "t1", attemptNumber: 1, status: "running", cwd: tmp,
    });
    // (g) terminal runs are done → untouched.
    mkRun("rec-done", { status: "complete" });

    await dw.recoverDirectRuns();

    ok("recovery settles a run whose report landed before quit", D.settled.some((s) => s.runId === "rec-report"));
    ok("recovery fails an attempt with no report", D.failed.some((f) => f.runId === "rec-no-report"));
    ok("recovery finalizes a terminal attempt the review missed", D.settled.some((s) => s.runId === "rec-settle"));
    ok("recovery fails a direct run with no attempts", D.statusUpdates.some((u) => u.runId === "rec-empty" && u.status === "failed"));
    ok(
      "recovery leaves paused + terminal runs untouched",
      !D.settled.some((s) => s.runId === "rec-paused" || s.runId === "rec-done") &&
        !D.failed.some((f) => f.runId === "rec-paused" || f.runId === "rec-done"),
    );
  }

  // ── 2) blocked-run recovery splits by what blocked the run ──
  {
    D.runs.clear();
    D.failed.length = 0;
    D.settled.length = 0;
    D.statusUpdates.length = 0;

    // (h) report-blocked: the worker EXITED declaring blocked (attempt is
    // terminal): the question is still answerable, so recovery leaves it.
    mkRun("rec-ask-done", { status: "blocked" }).workerAttempts.push({
      id: "att-b1", workerTaskId: "t1", attemptNumber: 1, status: "succeeded", cwd: tmp,
    });
    // (i) ask-blocked: the worker died MID-question (attempt still active,
    // its pty gone with the old process) — nobody can ever consume the
    // answer, so recovery unblocks the run and applies the normal table
    // (no report → fail).
    mkRun("rec-ask-dead", { status: "blocked" }).workerAttempts.push({
      id: "att-b2", workerTaskId: "t1", attemptNumber: 1, status: "running", cwd: tmp,
      finalReportPath: path.join(tmp, "missing-ask.json"),
    });

    await dw.recoverDirectRuns();

    ok(
      "report-blocked run is left untouched (answer seam owns it)",
      !D.settled.some((s) => s.runId === "rec-ask-done") &&
        !D.failed.some((f) => f.runId === "rec-ask-done") &&
        !D.statusUpdates.some((u) => u.runId === "rec-ask-done"),
    );
    ok(
      "dead mid-ask worker is unblocked then failed",
      D.statusUpdates.some((u) => u.runId === "rec-ask-dead" && u.status === "running") &&
        D.failed.some((f) => f.runId === "rec-ask-dead"),
    );

    // A later sibling may have terminalized after the ask-owning worker blocked.
    // Recovery must inspect the whole active frontier, not workerAttempts.at(-1).
    const wave = mkRun("rec-ask-dead-before-terminal", {
      status: "blocked",
      workerTasks: [
        { id: "tA", loomNodeId: "A", runtimePreference: "claude" },
        { id: "tB", loomNodeId: "B", runtimePreference: "claude" },
      ],
    });
    wave.workerAttempts.push(
      {
        id: "att-ask-A",
        workerTaskId: "tA",
        attemptNumber: 1,
        status: "running",
        cwd: tmp,
        finalReportPath: path.join(tmp, "missing-ask-A.json"),
      },
      { id: "att-done-B", workerTaskId: "tB", attemptNumber: 1, status: "succeeded", cwd: tmp },
    );
    await dw.recoverDirectRuns();
    ok(
      "blocked recovery finds a dead live ask before a later terminal sibling",
      D.statusUpdates.some((u) => u.runId === wave.id && u.status === "running") &&
        D.failed.some((f) => f.runId === wave.id && f.attemptId === "att-ask-A"),
    );
  }

  try {
    fs.rmSync(tmp, { recursive: true, force: true });
  } catch {
    /* best effort */
  }
  console.log(`\nAll ${passed} direct-worker checks PASSED.`);
}

main().then(
  () => process.exit(0),
  (err) => {
    console.error("\nDIRECT-WORKER TEST FAILED:\n", err);
    process.exit(1);
  },
);

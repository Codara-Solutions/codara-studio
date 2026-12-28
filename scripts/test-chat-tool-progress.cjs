// Live output of a running tool in the Cora chat (Pi's bash: tests, builds).
//
//   node scripts/test-chat-tool-progress.cjs
//
// Pinned:
//   - The run store broadcasts chat.tool_progress without journaling it, under
//     one stable id per call, so each tail replaces the last. It reaches
//     windows only, and listeners that refetch runs on any event skip it.

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const esbuild = require("esbuild");

const ROOT = path.resolve(__dirname, "..");
const read = (...segments) => fs.readFileSync(path.join(ROOT, ...segments), "utf8");

let passed = 0;
function test(name, fn) {
  fn();
  passed += 1;
  console.log(`  PASS ${name}`);
}

const event = (id, type, payload, sequence, timestamp = "2026-10-10T10:00:00.000Z") => ({
  id,
  type,
  timestamp,
  eventVersion: 1,
  workspaceId: "ws",
  runId: "run",
  sparkCallId: "call",
  ...(sequence ? { sequence } : {}),
  payload,
});

async function main() {
  const use = event("e1", "chat.tool_use", { toolUseId: "t1", toolName: "bash", input: { command: "npm test" } }, 1);
  const progress = (output, at) =>
    event("chat-tool-progress:call:t1", "chat.tool_progress", { toolUseId: "t1", output }, undefined, at);

  test("main forwards tool_progress live-only", () => {
    const runStore = read("src/main/orchestration/run-store.ts");
    assert.match(
      runStore,
      /if \(event\.kind === "tool_progress"\) \{\s*broadcastLiveEvent\(\{ \.\.\.input, id: `chat-tool-progress:\$\{callId\}:\$\{event\.toolUseId\}` \}\);\s*return;\s*\}/,
    );
    const eventLog = read("src/main/orchestration/event-log.ts");
    // Windows only: main subscribers (phone invalidation, board pushes) track
    // journaled state, and a tail several times a second would make every
    // paired phone refetch an unchanged run.
    assert.match(eventLog, /export function broadcastLiveEvent\(input: AppendEventInput\): void \{\s*sendToWindows\(\[createEvent\(input\)\]\);\s*\}/);
    const backend = read("src/main/orchestration/agent-backend.ts");
    assert.match(backend, /kind: "tool_progress";\s*toolUseId: string;\s*output: string;/);
  });

  await (async () => {
    const out = await esbuild.build({
      entryPoints: [path.join(ROOT, "src/shared/live-events.ts")],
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
    const { isLiveOnlyEvent, leavesRunListUnchanged, scopedEvents } = mod.exports;
    test("a streamed turn crosses the bridge only for views following that run", () => {
      const counts = [0, 0, 0, 0];
      const listeners = [["run"], ["other"], "updates", undefined].map((scope, i) => scopedEvents(() => counts[i]++, scope));
      for (let i = 0; i < 1000; i++) {
        const chunk = i % 2 ? progress("tail") : event("text", "chat.assistant_block", { text: "word" });
        for (const receive of listeners) receive(chunk);
      }
      assert.deepEqual(counts, [1000, 0, 0, 1000]);
      for (const receive of listeners) receive(use);
      assert.deepEqual(counts, [1001, 0, 1, 1001]);
    });
    test("tool progress is live-only; journaled chat events are not", () => {
      assert.equal(isLiveOnlyEvent({ type: "chat.tool_progress" }), true);
      assert.equal(isLiveOnlyEvent({ type: "chat.tool_result" }), false);
      assert.equal(isLiveOnlyEvent({ type: "chat.assistant_block" }), false);
    });
    test("streamed text and live-only events leave the run list unchanged", () => {
      assert.equal(leavesRunListUnchanged({ type: "chat.tool_progress" }), true);
      assert.equal(leavesRunListUnchanged({ type: "chat.assistant_block" }), true);
      // Low-rate chat events still refresh: a tool call can launch a worker,
      // and a backend notice follows the turn's settle write.
      assert.equal(leavesRunListUnchanged({ type: "chat.tool_use" }), false);
      assert.equal(leavesRunListUnchanged({ type: "chat.tool_result" }), false);
      assert.equal(leavesRunListUnchanged({ type: "chat.backend_notice" }), false);
      assert.equal(leavesRunListUnchanged({ type: "run.status_updated" }), false);
    });
  })();

  test("run-list refreshers ignore live-only and streamed text events", () => {
    // Each of these refetches runs (or a run's detail) on any event; a long
    // command, or a streaming Cora reply, would otherwise re-list every run,
    // and re-render the app, once a second for as long as it prints.
    const globalRuns = read("src/renderer/src/lib/useGlobalRuns.ts");
    assert.match(globalRuns, /onEvent\(\(event\) => \{\s*if \(leavesRunListUnchanged\(event\)\) return;/);
    const app = read("src/renderer/src/App.tsx");
    assert.match(app, /if \(!event\.workspaceId \|\| leavesRunListUnchanged\(event\)\) return;/);
  });

  console.log(`\n${passed} passed`);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});

const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const esbuild = require("esbuild");

(async () => {
  const root = path.resolve(__dirname, "..");
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "codara-codex-session-tracker-"));
  const outfile = path.join(tmp, "tracker.cjs");
  await esbuild.build({ entryPoints: [path.join(root, "src/main/codex-session-tracker.ts")],
    outfile, bundle: true, platform: "node", format: "cjs", logLevel: "silent",
    alias: { "@shared": path.join(root, "src/shared") } });
  const { createCodexSessionTracker, openCodexChildren, agentProcessForPane, codexProcessForPane, parseCodexOpenFiles, sessionFromOpenRollouts } = require(outfile);
  const ids = ["11111111-1111-4111-8111-111111111111", "22222222-2222-4222-8222-222222222222", "33333333-3333-4333-8333-333333333333"];
  const dir = path.join(tmp, "codex", "sessions", "2026", "08", "01");
  await fs.mkdir(dir, { recursive: true });
  const paths = ids.map((id) => path.join(dir, `rollout-2026-08-01T00-00-00-${id}.jsonl`));
  for (let i = 0; i < paths.length; i++) {
    await fs.writeFile(paths[i], JSON.stringify({ type: "session_meta", payload: {
      id: ids[i], cwd: "/same/project", source: i === 2 ? { subagent: "review" } : "cli",
      timestamp: "2026-08-01T00:00:00Z",
      base_instructions: { text: "Long CLI instructions with unicode é. ".repeat(2000) },
    } }) + "\n");
    await fs.utimes(paths[i], 100 + i, 100 + i);
  }
  const realFirst = await fs.realpath(paths[0]);
  const normalized = await sessionFromOpenRollouts([realFirst], path.join(tmp, "codex"));
  assert.equal(normalized.transcriptPath, paths[0], "filesystem aliases persist the selected home's path spelling");
  let processes = [
    { pid: 100, parentPid: 1, command: "/bin/zsh" },
    { pid: 101, parentPid: 100, command: "codex resume old" },
    { pid: 102, parentPid: 101, command: "codex exec child" },
    { pid: 200, parentPid: 1, command: "codex" },
  ];
  assert.equal(codexProcessForPane(100, processes), 101);
  assert.equal(codexProcessForPane(200, processes), 200);
  assert.equal(codexProcessForPane(100, [
    processes[0],
    { pid: 101, parentPid: 100, command: "node /usr/local/lib/node_modules/@openai/codex/bin/codex.js" },
    { pid: 102, parentPid: 101, command: "/usr/local/lib/node_modules/@openai/codex/vendor/codex" },
    { pid: 103, parentPid: 102, command: "codex exec review" },
  ]), 102, "npm launchers bind through their native child without following its workers");

  assert.equal(codexProcessForPane(100, [{ pid: 100, parentPid: 1, command: "claude" }, ...processes.slice(1)]), null);
  assert.deepEqual(agentProcessForPane(100, [{ pid: 100, parentPid: 1, command: "claude" }, ...processes.slice(1)]),
    { pid: 100, runtime: "claude" }, "a nested Codex worker cannot replace the outer Claude session");
  assert.equal(codexProcessForPane(100, [processes[0],
    { pid: 101, parentPid: 100, command: "codex -p /usr/local/lib/node_modules/@openai/codex/bin/codex.js" },
    processes[2],
  ]), 101, "mentioning the launcher in a prompt must not select a child agent");
  assert.deepEqual(parseCodexOpenFiles(`p101\nn${paths[0]}\nn${paths[0]}\np200\nn${paths[1]}\nn/tmp/log`), new Map([[101, [paths[0]]], [200, [paths[1]]]]));
  assert.equal((await sessionFromOpenRollouts(paths)).sessionId, ids[1], "subagent transcripts never replace the interactive conversation");
  await fs.utimes(paths[0], 500, 500);
  assert.equal((await sessionFromOpenRollouts(paths)).sessionId, ids[0], "resuming an older conversation follows its new activity");

  // Codex 0.157+: the terminal UI records `source: "vscode"` and continues long
  // conversations in `<session>_<segment>` files.
  const session = "01a0ef0d-0bf8-7473-aba0-27ae2adba02d";
  const segment = path.join(dir, `rollout-2026-08-01T02-14-30-${session}_01a0efa9-b107-7c93-9f39-749c2959a034.jsonl`);
  const sidepanel = path.join(dir, "rollout-2026-08-01T02-15-00-01a0f23b-06a8-7be1-89d5-e0b0a6266923.jsonl");
  await fs.writeFile(segment, JSON.stringify({ type: "session_meta", payload: {
    session_id: session, id: session, cwd: "/same/project", originator: "codex-tui", source: "vscode",
    timestamp: "2026-08-01T02:14:30Z",
  } }) + "\n");
  await fs.writeFile(sidepanel, JSON.stringify({ type: "session_meta", payload: {
    id: "01a0f23b-06a8-7be1-89d5-e0b0a6266923", cwd: "/same/project",
    originator: "codex-chrome-extension-sidepanel", source: "vscode", timestamp: "2026-08-01T02:15:00Z",
  } }) + "\n");
  const current = await sessionFromOpenRollouts([segment]);
  assert.equal(current.sessionId, session, "a segment file binds the conversation's session id");
  assert.equal(current.transcriptPath, segment);
  assert.equal(await sessionFromOpenRollouts([sidepanel]), null, "other Codex clients are not a terminal conversation");

  let panes = [{ paneId: "a", pid: 100, generationId: "a1" }, { paneId: "b", pid: 200, generationId: "b1" }];
  let files = new Map();
  const records = new Map();
  let clock = 1_000_000;
  let probed = [];
  const tracker = createCodexSessionTracker({ panes: () => panes, processes: async () => processes,
    files: async (pids) => { probed = pids; return files; }, latest: (id) => records.get(id) ?? null,
    record: (rec) => records.set(rec.paneId, rec), now: () => clock });
  await tracker.refresh();
  assert.equal(records.size, 0, "a delayed transcript does not adopt a neighboring pane's file");
  files = new Map([[101, [paths[0]]], [102, [paths[2]]], [200, [paths[1]]]]);
  await tracker.refresh();
  assert.equal(records.get("a").sessionId, ids[0]);
  assert.equal(records.get("b").sessionId, ids[1]);
  assert.equal(records.get("a").active, true);
  const original = records.get("a");
  await tracker.refresh();
  assert.equal(records.get("a"), original, "idle polls do not churn the binding");
  assert.deepEqual(probed, [], "a Codex whose session was found is not probed again (no lsof) on the next poll");
  await fs.writeFile(paths[2], JSON.stringify({ type: "session_meta", payload: {
    id: ids[2], cwd: "/same/project", source: { subagent: { thread_spawn: {
      parent_thread_id: ids[0], agent_path: "/root/review",
    } } },
  } }) + "\n");
  files.set(101, [paths[0], paths[2]]);
  panes[0] = { ...panes[0], agentRevision: 1 };
  await tracker.refresh();
  assert.deepEqual(probed, [101]);
  assert.deepEqual(openCodexChildren("a", ids[0], paths[0]), [{ id: ids[2], name: "review", transcriptPath: paths[2] }]);
  assert.deepEqual(openCodexChildren("b", ids[0], paths[0]), [], "same session in another pane cannot inherit children");
  assert.deepEqual(openCodexChildren("a", ids[1], paths[1]), [], "another session in the same pane cannot inherit children");
  clock += 7000;
  files.set(101, [paths[0]]);
  await tracker.refresh();
  assert.deepEqual(openCodexChildren("a", ids[0], paths[0]), [], "a released child file disappears without another transcript event");
  files.set(101, [paths[1], paths[2]]);
  panes[0] = { ...panes[0], inputRevision: 1 };
  await tracker.refresh();
  assert.deepEqual(probed, [101], "input probes only its own pane on the next poll");
  assert.equal(records.get("a").sessionId, ids[1], "the roster switches with the active conversation");
  assert.deepEqual(openCodexChildren("a", ids[1], paths[1]), [], "stale file from previous parent is ignored");
  await tracker.refresh();
  assert.deepEqual(probed, [], "the same input never keeps triggering lsof");
  clock += 60_000;
  await tracker.refresh();
  assert.equal(records.get("a").sessionId, ids[1], "an in-process session switch replaces the exact ID");
  // /resume inside a found Codex, then quit before the next re-check: the
  // shutdown snapshot reads the open files again.
  files.set(101, [paths[0]]);
  await tracker.refresh();
  assert.equal(records.get("a").sessionId, ids[1], "within the back-off the found session is not re-read");
  await tracker.flush();
  assert.equal(records.get("a").sessionId, ids[0], "flush reads a found Codex again and saves the session it switched to");
  // The same while an ordinary poll (inside the back-off) is still running.
  const gatedRecords = new Map();
  let gate = null;
  const listing = processes;
  const gated = createCodexSessionTracker({ panes: () => panes,
    processes: async () => { if (gate) await gate; return listing; },
    files: async () => files, latest: (id) => gatedRecords.get(id) ?? null,
    record: (rec) => gatedRecords.set(rec.paneId, rec), now: () => clock });
  await gated.refresh();
  assert.equal(gatedRecords.get("a").sessionId, ids[0]);
  files.set(101, [paths[1]]);
  let open;
  gate = new Promise((resolve) => { open = resolve; });
  const poll = gated.refresh();
  const flushing = gated.flush();
  open();
  await poll;
  await flushing;
  assert.equal(gatedRecords.get("a").sessionId, ids[1], "flush during a running poll forces a fresh read after it");
  tracker.stop();
  processes = null;
  await tracker.refresh();
  assert.equal(records.get("a").active, true, "a failed process listing is not an exit");
  processes = [{ pid: 100, parentPid: 1, command: "/bin/zsh" }, { pid: 200, parentPid: 1, command: "codex" }];
  await tracker.refresh();
  assert.equal(records.get("a").active, false, "an intentional CLI exit disables automatic restore");
  assert.equal(records.get("b").active, true);
  tracker.stop();

  let finish;
  let writes = 0;
  const delayed = createCodexSessionTracker({ panes: () => panes,
    processes: () => new Promise((resolve) => { finish = resolve; }),
    files: async () => files, record: () => { writes++; } });
  const pending = delayed.refresh();
  await delayed.flush();
  finish([{ pid: 200, parentPid: 1, command: "codex" }]);
  await pending;
  assert.equal(writes, 0, "a timed-out shutdown scan cannot change the saved snapshot later");
  console.log("Codex session identity checks passed.");
})().catch((error) => { console.error(error); process.exitCode = 1; });

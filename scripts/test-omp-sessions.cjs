// Native OMP title slot, file naming, and writer ownership, all under a temporary home.
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const esbuild = require("esbuild");

async function main() {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "studio-omp-sessions-"));
  try {
    const root = path.resolve(__dirname, "..");
    const outfile = path.join(tmp, "sessions.cjs");
    await esbuild.build({
      stdin: { contents: [
        "export * from './src/main/omp-session-tracker';",
        "export * from './src/main/omp-session-paths';",
        "export * from './src/main/pane-transcript';",
        "export * from './src/main/session-search/transcript-parsers';",
        "export * from './src/main/session-search/session-index';",
      ].join("\n"), resolveDir: root },
      platform: "node", format: "cjs", bundle: true, outfile, alias: { "@shared": path.join(root, "src/shared") },
    });
    const m = require(outfile);
    const home = path.join(tmp, "home");
    const cwd = path.join(home, "work");
    await fs.mkdir(cwd, { recursive: true });
    const sessions = m.ompSessionsDir({}, home);
    assert.equal(sessions, path.join(home, ".omp", "agent", "sessions"));
    assert.equal(m.ompAgentDir({ OMP_PROFILE: "build" }, home), path.join(home, ".omp", "profiles", "build", "agent"));
    assert.equal(m.ompSessionBucket(cwd, sessions, home, path.join(tmp, "other")), path.join(sessions, "-work"));
    const bucket = m.ompSessionBucket(cwd, sessions);
    await fs.mkdir(bucket, { recursive: true });
    const id = "019affff-0000-7000-8000-000000000001";
    const timestamp = "2026-01-01T10:00:00.000Z";
    const nativePath = path.join(bucket, timestamp.replace(/[:.]/g, "-") + "_" + id + ".jsonl");
    const rows = [
      { type: "title", v: 1, title: "Native title", source: "user", updatedAt: timestamp, pad: " " },
      { type: "session", version: 3, id, cwd, timestamp },
      { type: "message", id: "a", parentId: null, timestamp, message: { role: "user", content: "Synthetic request" } },
      { type: "message", id: "b", parentId: "a", timestamp, message: { role: "assistant", content: "Discarded" } },
      { type: "message", id: "c", parentId: "a", timestamp, message: {
        role: "assistant", stopReason: "stop", model: "fixture", content: [{ type: "text", text: "Synthetic reply" }],
      } },
      { type: "model_usage", id: "d", parentId: "b", activeLeafId: "c", timestamp },
      { type: "message", id: "e", parentId: "b", activeLeafId: "c", timestamp,
        message: { role: "assistant", content: "Late reply on discarded branch" } },
    ];
    await fs.writeFile(nativePath, rows.map(row => JSON.stringify(row)).join("\n") + "\n");
    const transcriptPath = await fs.realpath(nativePath);
    assert.equal(await m.findOmpSessionFile(cwd, id, sessions), transcriptPath);
    assert.equal(await m.findOmpSessionFile(home, id, sessions), null);
    assert.equal(await m.ompOpenSession([nativePath], home), null);
    assert.deepEqual(await m.ompOpenSession([nativePath], sessions), { cwd, sessionId: id, transcriptPath });
    if (process.platform === "linux") {
      const handle = await fs.open(nativePath, "a");
      try { assert((await m.ompOpenFiles([process.pid])).get(process.pid).includes(transcriptPath)); }
      finally { await handle.close(); }
    }
    let paths = [nativePath];
    let record = null;
    const tracker = m.createOmpSessionTracker({
      panes: () => [{ paneId: "pane", pid: 40, generationId: "one" }],
      processes: async () => [{ pid: 40, parentPid: 1, command: "/bin/sh" }, { pid: 41, parentPid: 40, command: "omp" }],
      files: async pids => new Map(pids.map(pid => [pid, paths])),
      sessionsDir: () => sessions, latest: () => record, record: next => { record = next; },
    });
    await tracker.refresh();
    assert.equal(record?.runtime, "omp");
    assert.equal(record?.sessionId, id);
    assert.equal(record?.active, true);
    paths = [];
    await tracker.refresh();
    assert.equal(record?.active, false, "closing the old writer clears its binding");
    tracker.stop();
    const state = m.initialTranscriptState();
    const entries = rows.map(row => m.transcriptEntry(JSON.stringify(row), "omp", state)).filter(Boolean);
    const visible = m.projectChatHistory(entries, true);
    assert.equal(m.sessionTitle(state), "Native title");
    assert.deepEqual(visible.messages.map(item => item.text), ["Synthetic request", "Synthetic reply"]);
    assert.deepEqual(visible.removed.map(item => item.text), ["Discarded", "Late reply on discarded branch"]);
    assert.equal(visible.piFinal, true);
    const index = await m.SessionIndex.open(path.join(tmp, "index.sqlite"));
    try {
      const sync = () => index.sync([{ agent: "omp", dir: sessions }], new Set(["omp"]), { checkpoint: async () => {} });
      const search = () => index.search({ query: "Synthetic", agents: ["omp"], scopeKeys: null, limit: 10,
        offset: 0, now: Date.now(), snippetTokens: 10 }).hits;
      await sync();
      assert.deepEqual(search().map(hit => [hit.key, hit.title]), [["omp:" + id, "Native title"]]);
      await fs.appendFile(nativePath, JSON.stringify({ type: "title_change", title: "Renamed" }) + "\n");
      await sync();
      assert.equal(search()[0].title, "Renamed");
    } finally { index.close(); }
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });

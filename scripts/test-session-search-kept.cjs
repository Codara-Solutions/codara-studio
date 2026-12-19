// Keep sessions the agent removed: with the setting off a session whose
// transcript is deleted leaves the index, as it always did; with it on the
// session stays as a kept copy that search finds and the transcript view
// reads. Kept copies survive Rebuild and a schema change, an unreadable folder
// still drops nothing, a transcript that comes back replaces its copy, and
// Forget leaves no trace of the text in the file.
//
//   node scripts/test-session-search-kept.cjs
//
// Every transcript is an invented fixture in a temp folder.

"use strict";

const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const esbuild = require("esbuild");

const ROOT = path.resolve(__dirname, "..");

let passed = 0;
async function check(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`PASS ${name}`);
  } catch (err) {
    console.error(`FAIL ${name}`);
    throw err;
  }
}

async function load(work) {
  const outfile = path.join(work, "session-search-kept-test.cjs");
  await esbuild.build({
    stdin: {
      contents: [
        'export * from "./src/main/session-search/session-index";',
        'export * from "./src/shared/session-search";',
      ].join("\n"),
      resolveDir: ROOT,
      loader: "ts",
    },
    bundle: true,
    platform: "node",
    format: "cjs",
    target: "node22",
    outfile,
    logLevel: "silent",
    tsconfig: path.join(ROOT, "tsconfig.node.json"),
  });
  return require(outfile);
}

/** The index thread as Codara runs it, answering jobs by id. */
async function startWorker(work) {
  const outfile = path.join(work, "session-index-worker-test.cjs");
  await esbuild.build({
    entryPoints: [path.join(ROOT, "src/main/session-search/session-index-worker.ts")],
    bundle: true,
    platform: "node",
    format: "cjs",
    target: "node22",
    outfile,
    logLevel: "silent",
    tsconfig: path.join(ROOT, "tsconfig.node.json"),
  });
  const { Worker } = require("node:worker_threads");
  const thread = new Worker(outfile);
  const waiting = new Map();
  thread.on("message", (message) => {
    const job = waiting.get(message.id);
    if (!job) return;
    waiting.delete(message.id);
    if (message.ok) job.resolve(message.value);
    else job.reject(new Error(message.error));
  });
  let next = 1;
  const call = (job) =>
    new Promise((resolve, reject) => {
      const id = next++;
      waiting.set(id, { resolve, reject });
      thread.postMessage({ ...job, id });
    });
  return { call, stop: () => thread.terminate() };
}

const at = (minute) => new Date(Date.UTC(2026, 0, 1, 10, minute)).toISOString();
const noPause = { checkpoint: async () => undefined };
const claude = new Set(["claude"]);

function writeSession(root, folder, id, user, reply) {
  const cwd = `/work/${folder}`;
  const file = path.join(root, `-work-${folder}`, `${id}.jsonl`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const lines = [
    { type: "user", cwd, timestamp: at(1), message: { role: "user", content: user } },
    { type: "assistant", timestamp: at(2), message: { role: "assistant", model: "claude-test", content: [{ type: "text", text: reply }] } },
  ];
  fs.writeFileSync(file, lines.map((line) => `${JSON.stringify(line)}\n`).join(""));
  return file;
}

async function main() {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "codara-session-kept-test-"));
  try {
    const m = await load(work);
    let n = 0;
    // A fresh home with two sessions, indexed once with the setting off.
    const setup = async () => {
      n += 1;
      const root = path.join(work, `home-${n}`, "projects");
      const ids = { otter: crypto.randomUUID(), lynx: crypto.randomUUID() };
      const files = {
        otter: writeSession(root, "otter", ids.otter, "Where did the otterfjord notes go?", "They are in the otterfjord appendix."),
        lynx: writeSession(root, "lynx", ids.lynx, "Rename the lynxwing module", "Renamed lynxwing to lynx-core."),
      };
      const dbPath = path.join(work, `index-${n}`, "sessions.sqlite");
      const index = await m.SessionIndex.open(dbPath, "linux");
      const roots = [{ agent: "claude", dir: root }];
      await index.sync(roots, claude, noPause);
      const sync = (idx, keepRemoved, agents = claude) => idx.sync(roots, agents, noPause, undefined, { keepRemoved });
      return { root, ids, files, dbPath, index, roots, sync };
    };
    const search = (index, query) =>
      index.search({ query, agents: ["claude"], scopeKeys: null, limit: 20, offset: 0, now: Date.now(), snippetTokens: 10 }).hits;

    await check("Setting off (the default): a transcript deleted between two passes leaves the index", async () => {
      assert.equal(m.normalizeSessionSearchPreferences({}).keepRemoved, false);
      const { index, files, sync } = await setup();
      assert.equal(search(index, "otterfjord").length, 1);
      fs.rmSync(files.otter);
      const pass = await sync(index, false);
      assert.equal(pass.removedFiles, 1);
      assert.deepEqual(search(index, "otterfjord"), []);
      assert.equal(index.stats().keptSessions, 0);
      index.close();
    });

    await check("Setting on: a session already indexed whose file is gone is kept, found, marked and readable", async () => {
      const { index, ids, files, sync } = await setup();
      // Deleted while the setting was off and no pass had run yet.
      fs.rmSync(files.otter);
      await sync(index, true);
      const [hit] = search(index, "otterfjord");
      assert.equal(hit?.sessionId, ids.otter, "search finds the kept text");
      assert.equal(hit.kept, true);
      assert.equal(search(index, "lynxwing")[0].kept, false, "a session with its file is not a kept copy");
      const forAgent = m.agentSearchHit(hit);
      assert.match(forAgent.kept, /cannot be resumed/, "codara_session_search marks a kept copy");
      assert.match(forAgent.snippet, /otterfjord/);
      assert.equal("kept" in m.agentSearchHit(search(index, "lynxwing")[0]), false);
      assert.equal(index.transcript(`claude:${ids.otter}`, 10).messages[1].text, "They are in the otterfjord appendix.");
      assert.equal(index.session(`claude:${ids.otter}`).transcriptPath, null, "nothing to reveal");
      const stats = index.stats();
      assert.equal(stats.keptSessions, 1);
      assert.ok(stats.keptBytes > 40 && stats.keptBytes < 400, `kept bytes ${stats.keptBytes}`);
      // Another pass keeps it as it is.
      await sync(index, true);
      await sync(index, false);
      assert.equal(search(index, "otterfjord")[0].kept, true, "turning the setting off forgets nothing by itself");
      index.close();
    });

    await check("An unreadable folder drops nothing and keeps nothing; an agent taken out of search still leaves", async () => {
      const { root, index, sync } = await setup();
      fs.renameSync(root, `${root}-away`);
      await sync(index, true);
      assert.equal(search(index, "otterfjord")[0].kept, false, "a missing folder is not a deleted transcript");
      fs.renameSync(`${root}-away`, root);
      await sync(index, true, new Set(["codex"]));
      assert.deepEqual(search(index, "otterfjord"), [], "left-out agents' sessions leave even with the setting on");
      assert.equal(index.stats().keptSessions, 0);
      index.close();
    });

    await check("A transcript that comes back replaces its kept copy, with no message twice", async () => {
      const { index, ids, files, sync } = await setup();
      const saved = fs.readFileSync(files.otter);
      fs.rmSync(files.otter);
      await sync(index, true);
      fs.writeFileSync(files.otter, saved);
      await sync(index, true);
      const [hit] = search(index, "otterfjord");
      assert.equal(hit.kept, false);
      assert.equal(hit.messageCount, 2);
      assert.equal(index.transcript(`claude:${ids.otter}`, 10).total, 2);
      index.close();
    });

    await check("A returning file that gives no messages leaves the kept copy as it is", async () => {
      const { index, ids, files, sync } = await setup();
      fs.rmSync(files.otter);
      await sync(index, true);
      fs.writeFileSync(files.otter, "");
      await sync(index, true);
      const [hit] = search(index, "otterfjord");
      assert.equal(hit?.kept, true, "an empty file is no reason to drop the copy");
      assert.equal(index.transcript(`claude:${ids.otter}`, 10).total, 2);
      index.close();
    });

    await check("Picker deletion scrubs the index, including file names, search terms and WAL", async () => {
      const { index, ids, files, sync, dbPath } = await setup();
      const key = `claude:${ids.otter}`;
      assert.ok(index.session(key).fingerprint);
      fs.rmSync(files.otter);
      index.erase(key);
      await sync(index, true);
      assert.equal(index.session(key), null);
      assert.equal(search(index, "lynxwing").length, 1);
      for (const suffix of ["", "-wal"]) {
        if (!fs.existsSync(dbPath + suffix)) continue;
        const data = fs.readFileSync(dbPath + suffix);
        assert.equal(data.includes("otterfjord"), false);
        assert.equal(data.includes(ids.otter), false);
      }
      index.close();
    });

    await check("A session deleted in Codara leaves at once and is never kept", async () => {
      const { index, ids, files, sync } = await setup();
      fs.rmSync(files.otter);
      assert.equal(index.drop(`claude:${ids.otter}`), true);
      await sync(index, true);
      assert.deepEqual(search(index, "otterfjord"), []);
      assert.equal(index.stats().keptSessions, 0);
      assert.equal(index.drop(`claude:${ids.otter}`), false);
      index.close();
    });

    await check("With keeping on, Rebuild (which a schema change uses too) keeps sessions no pass has marked yet", async () => {
      const { index, files, dbPath } = await setup();
      fs.rmSync(files.otter);
      index.close();
      // The agent's cleanup ran, then Rebuild came before any pass.
      assert.equal(await m.SessionIndex.replaceKeepingKept(dbPath, "linux", { keepRemoved: true }), 1);
      let rebuilt = await m.SessionIndex.open(dbPath, "linux");
      assert.equal(search(rebuilt, "otterfjord")[0]?.kept, true);
      assert.ok(rebuilt.stats().keptBytes > 40);
      assert.deepEqual(search(rebuilt, "lynxwing"), [], "a session with its file is read again, not carried");
      rebuilt.close();
      // With keeping off nothing unmarked is carried.
      const other = await setup();
      fs.rmSync(other.files.otter);
      other.index.close();
      assert.equal(await m.SessionIndex.replaceKeepingKept(other.dbPath, "linux", { keepRemoved: false }), 0);
      rebuilt = await m.SessionIndex.open(other.dbPath, "linux");
      assert.deepEqual(search(rebuilt, "otterfjord"), []);
      rebuilt.close();
    });

    await check("Open and Rebuild retire old run transcripts and kept copies while preserving native sessions", async () => {
      const { DatabaseSync } = require("node:sqlite");
      for (const rebuild of [false, true]) {
        const { index, files, dbPath, sync } = await setup();
        fs.rmSync(files.otter);
        await sync(index, true);
        index.close();

        const db = new DatabaseSync(dbPath);
        db.exec(`
          INSERT INTO sessions (id, agent, session_id, message_count, kept_at) VALUES
            (20, 'cora', 'run-old', 1, NULL), (21, 'cora', 'run-kept', 1, 1);
          INSERT INTO files (id, path, agent, session_row, size, mtime, ino, offset)
            VALUES (20, 'missing-run.json', 'cora', 20, 1, 1, '1', 1);
          INSERT INTO messages (id, session_row, file_row, role, part) VALUES
            (20, 20, 20, 'user', 0), (21, 21, 0, 'assistant', 0);
          INSERT INTO messages_fts (rowid, text) VALUES (20, 'narwhalpass'), (21, 'narwhalarchive');
        `);
        db.close();

        if (rebuild) assert.equal(await m.SessionIndex.replaceKeepingKept(dbPath, "linux", { keepRemoved: true }), 1);
        const opened = await m.SessionIndex.open(dbPath, "linux", { keepRemoved: true });
        assert.equal(opened.stats().sessions, rebuild ? 1 : 2);
        assert.equal(opened.stats().keptSessions, 1);
        assert.equal(search(opened, "otterfjord")[0].kept, true);
        assert.equal(opened.transcript("cora:run-kept", 5), null);
        await sync(opened, true);
        assert.equal(search(opened, "lynxwing")[0].kept, false);
        opened.close();

        const checkDb = new DatabaseSync(dbPath);
        assert.equal(checkDb.prepare("SELECT COUNT(*) AS n FROM files WHERE agent = 'cora'").get().n, 0);
        assert.equal(checkDb.prepare("SELECT COUNT(*) AS n FROM messages WHERE session_row IN (20, 21)").get().n, 0);
        checkDb.close();
        assert.equal(fs.readFileSync(dbPath).includes("narwhal"), false);
      }
    });

    await check("Rebuild carries kept copies into the new file, owner-only, and reads the rest again", async () => {
      const { index, ids, files, dbPath, sync } = await setup();
      fs.rmSync(files.otter);
      await sync(index, true);
      index.close();
      const carried = await m.SessionIndex.replaceKeepingKept(dbPath, "linux");
      assert.equal(carried, 1);
      const rebuilt = await m.SessionIndex.open(dbPath, "linux");
      assert.deepEqual(search(rebuilt, "lynxwing"), [], "live sessions are read again, not copied");
      assert.equal(search(rebuilt, "otterfjord")[0].kept, true);
      assert.equal(rebuilt.transcript(`claude:${ids.otter}`, 10).total, 2);
      await sync(rebuilt, true);
      assert.equal(search(rebuilt, "lynxwing").length, 1);
      assert.equal(search(rebuilt, "otterfjord")[0].kept, true);
      if (process.platform !== "win32") {
        assert.equal(fs.statSync(dbPath).mode & 0o777, 0o600);
        assert.equal(fs.statSync(path.dirname(dbPath)).mode & 0o777, 0o700);
      }
      assert.equal(fs.existsSync(`${dbPath}.next`), false);
      rebuilt.close();
    });

    await check("On the index thread, jobs sent during Rebuild wait for the new file, and a drop stops a pass first", async () => {
      const { index, ids, files, dbPath, roots } = await setup();
      fs.rmSync(files.otter);
      index.close();
      const worker = await startWorker(work);
      try {
        await worker.call({ type: "open", dbPath, platform: "linux", keepRemoved: true });
        await worker.call({ type: "sync", roots, agents: ["claude"], pace: "interactive", keepRemoved: true });
        const input = { query: "otterfjord", agents: ["claude"], scopeKeys: null, limit: 5, offset: 0, now: Date.now(), snippetTokens: 10 };
        // Sent together: before, the search ran while the file was closed, and an open could reach the old file.
        const [, found, reopened, after] = await Promise.all([
          worker.call({ type: "rebuild", dbPath, platform: "linux", keepRemoved: true }),
          worker.call({ type: "search", input }),
          worker.call({ type: "open", dbPath, platform: "linux", keepRemoved: true }),
          worker.call({ type: "search", input }),
        ]);
        assert.equal(found.hits[0]?.kept, true);
        assert.equal(reopened.keptSessions, 1);
        assert.equal(after.hits[0]?.kept, true);
        // A delete in Codara during a pass: the pass stops, the session is gone and never kept.
        await worker.call({ type: "sync", roots, agents: ["claude"], pace: "interactive", keepRemoved: true });
        fs.rmSync(files.lynx);
        const [passed, dropped] = await Promise.allSettled([
          worker.call({ type: "sync", roots, agents: ["claude"], pace: "background", keepRemoved: true }),
          worker.call({ type: "drop", key: `claude:${ids.lynx}` }),
        ]);
        assert.equal(dropped.value, true);
        assert.equal(passed.status, "rejected", "the drop stopped the pass");
        assert.match(String(passed.reason), /pass was stopped/);
        await worker.call({ type: "sync", roots, agents: ["claude"], pace: "interactive", keepRemoved: true });
        const lynx = await worker.call({ type: "search", input: { ...input, query: "lynxwing" } });
        assert.deepEqual(lynx.hits, [], "a deleted session is not kept");
        await worker.call({ type: "close" });
      } finally {
        await worker.stop();
      }
      const { DatabaseSync } = require("node:sqlite");
      const db = new DatabaseSync(dbPath);
      const orphans = db.prepare("SELECT COUNT(*) AS n FROM messages WHERE session_row NOT IN (SELECT id FROM sessions)").get().n;
      db.close();
      assert.equal(orphans, 0, "no message is left under a session that is gone");
      assert.equal(fs.existsSync(`${dbPath}.next`), false);
    });

    await check("Rebuild never deletes an index it could not read for a passing reason; a damaged one is replaced", async () => {
      const { index, files, dbPath, sync } = await setup();
      fs.rmSync(files.otter);
      await sync(index, true);
      index.close();
      // Another connection holds the file exclusively: SQLite answers busy.
      const { DatabaseSync } = require("node:sqlite");
      const holder = new DatabaseSync(dbPath);
      holder.exec("PRAGMA locking_mode = EXCLUSIVE; BEGIN EXCLUSIVE; UPDATE meta SET value = value;");
      await assert.rejects(m.SessionIndex.replaceKeepingKept(dbPath, "linux"), (err) => !/not a database/.test(String(err)));
      holder.exec("ROLLBACK");
      holder.close();
      assert.equal(fs.existsSync(`${dbPath}.next`), false, "the half-built file is cleaned up");
      const kept = await m.SessionIndex.open(dbPath, "linux");
      assert.equal(search(kept, "otterfjord")[0].kept, true, "the old index is whole");
      kept.close();

      await m.SessionIndex.removeFiles(dbPath);
      fs.writeFileSync(dbPath, "not a database ".repeat(300));
      assert.equal(await m.SessionIndex.replaceKeepingKept(dbPath, "linux"), 0);
      const fresh = await m.SessionIndex.open(dbPath, "linux");
      assert.equal(fresh.stats().sessions, 0);
      fresh.close();
    });

    await check("A schema change keeps kept copies; schema 2 gains its column in place and keeps everything", async () => {
      const { index, files, dbPath, sync } = await setup();
      fs.rmSync(files.otter);
      await sync(index, true);
      index.close();
      const { DatabaseSync } = require("node:sqlite");
      let db = new DatabaseSync(dbPath);
      db.exec("UPDATE meta SET value = '99' WHERE key = 'schema'");
      db.close();
      const replaced = await m.SessionIndex.open(dbPath, "linux");
      assert.equal(search(replaced, "otterfjord")[0].kept, true);
      assert.deepEqual(search(replaced, "lynxwing"), []);
      await sync(replaced, false);
      replaced.close();

      db = new DatabaseSync(dbPath);
      db.exec(
        "UPDATE sessions SET kept_at = NULL; ALTER TABLE sessions DROP COLUMN kept_at; ALTER TABLE sessions DROP COLUMN kept_bytes; UPDATE meta SET value = '2' WHERE key = 'schema'",
      );
      db.close();
      const migrated = await m.SessionIndex.open(dbPath, "linux");
      assert.equal(search(migrated, "lynxwing").length, 1, "nothing is read again");
      assert.equal(search(migrated, "otterfjord").length, 1);
      migrated.close();
      db = new DatabaseSync(dbPath);
      // Still schema 2, so an older build keeps the file (and its kept copies).
      assert.equal(db.prepare("SELECT value FROM meta WHERE key = 'schema'").get().value, "2");
      const columns = db.prepare("PRAGMA table_info(sessions)").all().map((row) => row.name);
      assert.ok(columns.includes("kept_at") && columns.includes("kept_bytes"));
      db.close();
    });

    await check("Rebuild with keeping on never takes Antigravity's database rows for deleted files", async () => {
      const { index, dbPath } = await setup();
      index.close();
      const { DatabaseSync } = require("node:sqlite");
      const db = new DatabaseSync(dbPath);
      db.exec("INSERT INTO sessions (agent, session_id, message_count, title) VALUES ('antigravity', 'agy-1', 1, 'Agy talk')");
      db.exec(
        `INSERT INTO files (path, agent, session_row, size, mtime, ino, offset, state, skipped)
         SELECT '/tmp/fake-home/agy/state.db#agy-1', 'antigravity', id, 0, 0, 0, 0, '{}', 0 FROM sessions WHERE session_id = 'agy-1'`,
      );
      db.close();
      assert.equal(await m.SessionIndex.replaceKeepingKept(dbPath, "linux", { keepRemoved: true }), 0);
    });

    await check("Forget removes a kept copy for good, leaves live sessions alone, and Forget all empties the rest", async () => {
      const { index, ids, files, dbPath, sync } = await setup();
      fs.rmSync(files.otter);
      fs.rmSync(files.lynx);
      await sync(index, true);
      assert.equal(index.stats().keptSessions, 2);
      assert.equal(index.forget(`claude:${ids.otter}`), true);
      assert.equal(index.forget(`claude:${ids.otter}`), false);
      assert.deepEqual(search(index, "otterfjord"), []);
      assert.equal(index.transcript(`claude:${ids.otter}`, 10), null);
      const onDisk = Buffer.concat(["", "-wal"].map((suffix) => (fs.existsSync(dbPath + suffix) ? fs.readFileSync(dbPath + suffix) : Buffer.alloc(0))));
      assert.equal(onDisk.includes(Buffer.from("otterfjord")), false, "the word is nowhere in the file or its WAL");
      assert.equal(onDisk.includes(Buffer.from("lynxwing")), true, "the other kept copy is still there");
      assert.deepEqual(index.forgetKept(), [`claude:${ids.lynx}`], "the keys forgotten, so their names go too");
      assert.equal(index.stats().keptSessions, 0);
      assert.deepEqual(search(index, "lynxwing"), []);
      index.close();
      // A Forget whose rewrite failed left its mark; the next open finishes it.
      const { DatabaseSync } = require("node:sqlite");
      let db = new DatabaseSync(dbPath);
      assert.equal(db.prepare("SELECT value FROM meta WHERE key = 'vacuumPending'").get(), undefined);
      db.exec("INSERT INTO meta (key, value) VALUES ('vacuumPending', '1')");
      db.close();
      (await m.SessionIndex.open(dbPath, "linux")).close();
      db = new DatabaseSync(dbPath);
      assert.equal(db.prepare("SELECT value FROM meta WHERE key = 'vacuumPending'").get(), undefined, "open rewrote the file");
      db.close();

      const live = await setup();
      assert.equal(live.index.forget(`claude:${live.ids.otter}`), false, "Forget never touches a session that has its file");
      assert.equal(search(live.index, "otterfjord").length, 1);
      live.index.close();
    });

    console.log(`\n${passed} kept-session checks passed`);
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

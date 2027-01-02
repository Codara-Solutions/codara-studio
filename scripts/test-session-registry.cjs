// Harness for src/main/agent-session-registry.ts — the pane → session-identity
// map fed by SessionStart hook events. Covers the pure newest-wins merge
// (applySessionStart), the init/record/latest lifecycle, persistence roundtrip
// (debounced atomic write), corrupt-file tolerance, and the entry cap.
//
//   node scripts/test-session-registry.cjs
//
// esbuild-bundles the REAL module (dependency-injected, no electron imports).

const path = require("node:path");
const os = require("node:os");
const fs = require("node:fs");
const esbuild = require("esbuild");
const { waitUntil } = require("./wait-until.cjs");

const ROOT = path.resolve(__dirname, "..");
const ENTRY = path.join(ROOT, "src", "main", "agent-session-registry.ts");

const rec = (over = {}) => ({
  paneId: "pane-1",
  runtime: "claude",
  sessionId: "sess-a",
  transcriptPath: "C:/t/sess-a.jsonl",
  cwd: "C:/repo",
  source: "startup",
  timestamp: "2026-07-15T12:00:00.000Z",
  ...over,
});

async function main() {
  const outfile = path.join(os.tmpdir(), "spark-session-registry-test", "agent-session-registry.cjs");
  fs.mkdirSync(path.dirname(outfile), { recursive: true });
  await esbuild.build({
    entryPoints: [ENTRY],
    bundle: true,
    platform: "node",
    format: "cjs",
    outfile,
    logLevel: "silent",
  });
  const {
    applySessionStart,
    initAgentSessionRegistry,
    agentSessionBackfillSettled,
    forgetSessionStart,
    recordSessionStart,
    lastExplicitSwitch,
    latestSessionStart,
    flushAgentSessionRegistry,
    flushAgentSessionRegistrySync,
    snapshotAgentSessionsForQuit,
    saveSessionCronHolds,
    savedSessionCronHolds,
    __resetAgentSessionRegistryForTest,
  } = require(outfile);

  let failures = 0;
  const check = (name, cond) => {
    if (!cond) failures += 1;
    console.log(`${cond ? "PASS" : "FAIL"} ${name}`);
  };

  // ── applySessionStart: pure newest-wins merge ──
  {
    const map = new Map();
    check("apply: first record lands", applySessionStart(map, rec()) === true && map.size === 1);
    check(
      "apply: older record for same pane rejected",
      applySessionStart(map, rec({ sessionId: "sess-old", timestamp: "2026-07-15T10:00:00.000Z" })) === false &&
        map.get("pane-1").sessionId === "sess-a",
    );
    check(
      "apply: newer record for same pane wins",
      applySessionStart(map, rec({ sessionId: "sess-b", timestamp: "2026-07-15T14:00:00.000Z" })) === true &&
        map.get("pane-1").sessionId === "sess-b",
    );
    check(
      "apply: same-instant same-id duplicate is a no-op",
      applySessionStart(map, rec({ sessionId: "sess-b", timestamp: "2026-07-15T14:00:00.000Z" })) === false,
    );
    check(
      "apply: same-instant DIFFERENT id applies (backlog rescans are unordered)",
      applySessionStart(map, rec({ sessionId: "sess-c", timestamp: "2026-07-15T14:00:00.000Z" })) === true &&
        map.get("pane-1").sessionId === "sess-c",
    );
    check("apply: missing paneId rejected", applySessionStart(map, rec({ paneId: "" })) === false);
    check("apply: missing sessionId rejected", applySessionStart(map, rec({ sessionId: "" })) === false);
    check(
      "apply: second pane coexists",
      applySessionStart(map, rec({ paneId: "pane-2", sessionId: "sess-z" })) === true && map.size === 2,
    );
    check(
      "apply: a Pi record from the session tracker is accepted",
      applySessionStart(map, rec({ paneId: "pi-pane", runtime: "pi", sessionId: "01a0d846-6ded-7009-8e06-51c7f805f522" })) === true,
    );
    check("apply: an unknown runtime is rejected", applySessionStart(map, rec({ paneId: "x-pane", runtime: "aider" })) === false);
  }

  // ── applySessionStart: entry cap prunes oldest-by-timestamp ──
  {
    const map = new Map();
    for (let i = 0; i < 5; i++) {
      applySessionStart(
        map,
        rec({ paneId: `pane-${i}`, timestamp: `2026-07-15T0${i}:00:00.000Z` }),
        3,
      );
    }
    check(
      "apply: cap keeps the 3 newest panes",
      map.size === 3 && !map.has("pane-0") && !map.has("pane-1") && map.has("pane-4"),
    );
  }

  // ── record/latest lifecycle + persistence roundtrip ──
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "spark-session-registry-"));
  {
    __resetAgentSessionRegistryForTest();
    const broadcasts = [];
    await initAgentSessionRegistry({
      dir: tmpDir,
      broadcast: (r) => broadcasts.push(r),
    });
    check("latest: empty registry → null", latestSessionStart("pane-1") === null);
    recordSessionStart(rec());
    check("latest: recorded → returned", latestSessionStart("pane-1")?.sessionId === "sess-a");
    check("record: change broadcast once", broadcasts.length === 1 && broadcasts[0].sessionId === "sess-a");
    recordSessionStart(rec({ sessionId: "sess-old", timestamp: "2026-07-15T10:00:00.000Z" }));
    check("record: stale record neither stored nor broadcast", latestSessionStart("pane-1")?.sessionId === "sess-a" && broadcasts.length === 1);
    recordSessionStart(rec({ source: "stop", timestamp: "2026-07-15T12:30:00.000Z" }));
    check(
      "record: same-id freshness bump stored but NOT re-broadcast",
      latestSessionStart("pane-1")?.timestamp === "2026-07-15T12:30:00.000Z" && broadcasts.length === 1,
    );

    // The `claude -p` steal scenario: a one-shot session inside the pane
    // announces itself, then the interactive session's turn-end Stop re-binds.
    recordSessionStart(rec({ sessionId: "one-shot", source: "startup", timestamp: "2026-07-15T12:31:00.000Z" }));
    check("record: one-shot -p binds transiently", latestSessionStart("pane-1")?.sessionId === "one-shot");
    recordSessionStart(rec({ sessionId: "sess-a", source: "stop", timestamp: "2026-07-15T12:31:05.000Z" }));
    check(
      "record: interactive turn-end Stop re-binds over the one-shot",
      latestSessionStart("pane-1")?.sessionId === "sess-a" && broadcasts.length === 3,
    );

    const resumed = "2026-07-15T12:32:00.000Z";
    recordSessionStart(rec({ source: "resume", timestamp: resumed }));
    recordSessionStart(rec({ source: "prompt", timestamp: "2026-07-15T12:32:05.000Z" }));
    check("record: a prompt keeps the same-id resume boundary", lastExplicitSwitch("pane-1") === Date.parse(resumed));

    const unprompted = (fields) => {
      recordSessionStart(rec({ paneId: "p-empty", active: true, ...fields }));
      return latestSessionStart("p-empty")?.unprompted === true;
    };
    check("empty: a startup opens a session nobody wrote to", unprompted({ sessionId: "e1", source: "startup", timestamp: "2026-07-15T12:00:00Z" }));
    check("empty: a quit does not change that", unprompted({ sessionId: "e1", source: "shutdown", timestamp: "2026-07-15T12:00:01Z" }));
    check("empty: a prompt does", !unprompted({ sessionId: "e1", source: "prompt", timestamp: "2026-07-15T12:00:02Z" }));
    check("empty: and a later event cannot take it back", !unprompted({ sessionId: "e1", source: "startup", unprompted: true, timestamp: "2026-07-15T12:00:03Z" }));
    check("empty: /clear opens an empty session", unprompted({ sessionId: "e2", source: "clear", timestamp: "2026-07-15T12:00:04Z" }));
    check("empty: a resumed session has a conversation", !unprompted({ sessionId: "e3", source: "resume", timestamp: "2026-07-15T12:00:05Z" }));
    check("empty: a session first seen at the quit is not known to be empty", !unprompted({ sessionId: "e4", source: "shutdown", timestamp: "2026-07-15T12:00:06Z" }));

    // Persistence is debounced, and later writes replace the file: wait for the last event.
    const file = path.join(tmpDir, "agent-session-starts.json");
    await waitUntil(() => fs.existsSync(file) && fs.readFileSync(file, "utf8").includes('"e4"'), "the saved registry");
    check("persist: file written after debounce", true);

    // Reload into a fresh registry instance: the record must survive.
    __resetAgentSessionRegistryForTest();
    await initAgentSessionRegistry({ dir: tmpDir });
    check("persist: roundtrip restores the record", latestSessionStart("pane-1")?.sessionId === "sess-a");

    // Newer persisted record must win against a stale backlog replay after boot.
    recordSessionStart(rec({ sessionId: "sess-backlog", timestamp: "2026-07-15T09:00:00.000Z" }));
    check(
      "persist: loaded record beats older backlog replay",
      latestSessionStart("pane-1")?.sessionId === "sess-a",
    );
  }

  {
    recordSessionStart(rec({ paneId: "codex-pane", runtime: "codex", active: true, timestamp: "2026-09-05T12:00:00Z" }));
    check("Codex live bindings are not cold restore requests", latestSessionStart("codex-pane").restoreOnBoot === false);
    await flushAgentSessionRegistry();
    __resetAgentSessionRegistryForTest();
    await initAgentSessionRegistry({ dir: tmpDir });
    check("Codex presence survives shutdown independently of renderer capture", latestSessionStart("codex-pane").restoreOnBoot === true);
    recordSessionStart(rec({ paneId: "codex-pane", runtime: "codex", active: false, timestamp: "2026-09-05T12:01:00Z" }));
    await flushAgentSessionRegistry();
    __resetAgentSessionRegistryForTest();
    await initAgentSessionRegistry({ dir: tmpDir });
    check("an intentionally closed Codex is not restored", latestSessionStart("codex-pane").restoreOnBoot === false && latestSessionStart("codex-pane").active === false);
  }

  // ── first-init backfill from hooks/processed (one-time seed) ──
  {
    const seedDir = fs.mkdtempSync(path.join(os.tmpdir(), "spark-session-registry-"));
    const processed = path.join(seedDir, "hooks", "processed");
    fs.mkdirSync(processed, { recursive: true });
    const envelope = (name, over = {}) =>
      fs.writeFileSync(
        path.join(processed, name),
        JSON.stringify({
          hookName: "SessionStart",
          timestamp: "2026-07-15T12:00:00.000Z",
          paneId: "pane-bf",
          payload: {
            session_id: "sess-bf",
            transcript_path: "C:/t/sess-bf.jsonl",
            cwd: "C:/repo",
            source: "resume",
          },
          ...over,
        }),
        "utf8",
      );
    envelope("a.json");
    envelope("b-newer.json", {
      timestamp: "2026-07-15T13:00:00.000Z",
      payload: { session_id: "sess-bf-2", cwd: "C:/repo" },
    });
    envelope("c-other-hook.json", { hookName: "PreToolUse" });
    envelope("d-no-pane.json", { paneId: "" });
    fs.writeFileSync(path.join(processed, "corrupt.json"), "{nope", "utf8");

    __resetAgentSessionRegistryForTest();
    await initAgentSessionRegistry({ dir: seedDir });
    // The backfill no longer blocks init (it once stalled boot 30s+ on a large
    // migrated history) — tests await its settlement explicitly.
    await agentSessionBackfillSettled();
    check(
      "backfill: newest processed SessionStart wins",
      latestSessionStart("pane-bf")?.sessionId === "sess-bf-2",
    );

    // Wait for the marker write, then prove the backfill is one-time: a fresh
    // init with MORE processed files must not re-scan.
    await waitUntil(() => fs.existsSync(path.join(seedDir, "agent-session-starts.json")), "the backfill's marker");
    envelope("e-even-newer.json", {
      timestamp: "2026-07-15T14:00:00.000Z",
      payload: { session_id: "sess-bf-3", cwd: "C:/repo" },
    });
    __resetAgentSessionRegistryForTest();
    await initAgentSessionRegistry({ dir: seedDir });
    await agentSessionBackfillSettled();
    check(
      "backfill: runs once (persisted file is the marker)",
      latestSessionStart("pane-bf")?.sessionId === "sess-bf-2",
    );
    fs.rmSync(seedDir, { recursive: true, force: true });
  }

  // ── corrupt persistence file: start empty, don't throw ──
  {
    const corruptDir = fs.mkdtempSync(path.join(os.tmpdir(), "spark-session-registry-"));
    fs.writeFileSync(path.join(corruptDir, "agent-session-starts.json"), "{not json", "utf8");
    __resetAgentSessionRegistryForTest();
    let threw = false;
    try {
      await initAgentSessionRegistry({ dir: corruptDir });
    } catch {
      threw = true;
    }
    check("corrupt file: init survives", threw === false && latestSessionStart("pane-1") === null);
    fs.rmSync(corruptDir, { recursive: true, force: true });
  }

  {
    const quitDir = fs.mkdtempSync(path.join(os.tmpdir(), "spark-session-quit-"));
    __resetAgentSessionRegistryForTest();
    await initAgentSessionRegistry({ dir: quitDir });
    await agentSessionBackfillSettled();
    recordSessionStart(rec({ paneId: "live-claude" }));
    recordSessionStart(rec({ paneId: "closed-claude", active: true }));
    recordSessionStart(rec({ paneId: "replaced-claude", active: true }));
    recordSessionStart(rec({ paneId: "live-codex", runtime: "codex", active: true }));
    recordSessionStart(rec({ paneId: "live-pi", runtime: "pi", sessionId: "01a0d846-pi", active: true }));
    snapshotAgentSessionsForQuit(new Map([["live-claude", "claude"], ["live-codex", "codex"], ["replaced-claude", "codex"], ["live-pi", "pi"]]));
    recordSessionStart(rec({ paneId: "live-claude", sessionId: "teardown-hook", timestamp: "2099-01-01T00:00:00Z" }));
    await flushAgentSessionRegistry();
    __resetAgentSessionRegistryForTest();
    await initAgentSessionRegistry({ dir: quitDir });
    check("quit snapshot restores the live Claude conversation", latestSessionStart("live-claude")?.restoreOnBoot === true && latestSessionStart("live-claude")?.sessionId === "sess-a");
    check("quit snapshot restores live Codex", latestSessionStart("live-codex")?.restoreOnBoot === true);
    check("quit snapshot restores a live Pi pane", latestSessionStart("live-pi")?.restoreOnBoot === true && latestSessionStart("live-pi")?.runtime === "pi");
    check("quit snapshot closes a stale Claude pointer", latestSessionStart("closed-claude")?.active === false);
    check("quit snapshot cannot restore the wrong runtime", latestSessionStart("replaced-claude")?.active === false);
    // Quit a second time before the background workspace has mounted.
    const before = latestSessionStart("live-codex");
    snapshotAgentSessionsForQuit(new Map(), new Set(["live-pi"]));
    await flushAgentSessionRegistry();
    __resetAgentSessionRegistryForTest();
    await initAgentSessionRegistry({ dir: quitDir });
    check("cold Codex pane survives a second quit", latestSessionStart("live-codex")?.restoreOnBoot === true &&
      latestSessionStart("live-codex")?.timestamp === before.timestamp);
    check("cold Claude pane survives a second quit", latestSessionStart("live-claude")?.restoreOnBoot === true);
    check("observed shell stays closed", latestSessionStart("live-pi")?.active === false);
    check("previously closed pane stays closed", latestSessionStart("closed-claude")?.active === false);
    fs.rmSync(quitDir, { recursive: true, force: true });
  }

  // ── Cron holds saved with the pane's session, across a restart ──
  {
    const cronDir = fs.mkdtempSync(path.join(os.tmpdir(), "spark-session-crons-"));
    const now = Date.now();
    const cron = (over = {}) => ({ id: "cron-1", createdAt: now - 60_000, recurring: true, fireAt: null, ...over });
    __resetAgentSessionRegistryForTest();
    await initAgentSessionRegistry({ dir: cronDir });
    await agentSessionBackfillSettled();
    recordSessionStart(rec({ paneId: "p-cron", sessionId: "sess-c", active: true }));
    saveSessionCronHolds("p-cron", "sess-c", [cron(), cron({ id: "once", recurring: false, fireAt: now + 600_000 })], now);
    saveSessionCronHolds("p-gone", "sess-g", [cron()], now);
    saveSessionCronHolds("p-gone", "sess-g", [], now);
    snapshotAgentSessionsForQuit(new Map([["p-cron", "claude"]]));
    saveSessionCronHolds("p-cron", "sess-c", [], now);
    flushAgentSessionRegistrySync();
    const onDisk = JSON.parse(fs.readFileSync(path.join(cronDir, "agent-session-starts.json"), "utf8"));
    check(
      "cron holds: saved in the registry's own file, beside the entries an older build reads",
      Array.isArray(onDisk.entries) && onDisk.entries.length === 1 && Array.isArray(onDisk.cronHolds) && onDisk.cronHolds.length === 1 && onDisk.cronHolds[0].paneId === "p-cron",
    );

    __resetAgentSessionRegistryForTest();
    await initAgentSessionRegistry({ dir: cronDir });
    const loaded = savedSessionCronHolds("p-cron", "sess-c");
    check(
      "cron holds: loaded after a restart for the same session, as saved",
      loaded?.savedAt === now && JSON.stringify(loaded.crons) === JSON.stringify([cron(), cron({ id: "once", recurring: false, fireAt: now + 600_000 })]),
    );
    check("cron holds: a quit's teardown hooks cannot erase them", loaded !== null);
    check("cron holds: another session in the pane gets none", savedSessionCronHolds("p-cron", "sess-other") === null);
    check("cron holds: a pane whose holds were cleared has none", savedSessionCronHolds("p-gone", "sess-g") === null);
    check("cron holds: the restore record still resumes", latestSessionStart("p-cron")?.restoreOnBoot === true);
    saveSessionCronHolds("p-cron", "sess-new", [], now);
    check("cron holds: an empty save for the pane's next session forgets the old one", savedSessionCronHolds("p-cron", "sess-c") === null);
    await flushAgentSessionRegistry();

    saveSessionCronHolds("p-cron", "sess-c", [cron()], now);
    await forgetSessionStart("codex", "sess-c");
    check("delete: another CLI with the same id is untouched", !!latestSessionStart("p-cron"));
    await forgetSessionStart("claude", "sess-c");
    check("delete: restore and hold data leave the registry",
      latestSessionStart("p-cron") === null && savedSessionCronHolds("p-cron", "sess-c") === null &&
      !fs.readFileSync(path.join(cronDir, "agent-session-starts.json"), "utf8").includes("sess-c"));

    // A hand-made file: malformed and stale entries are dropped on load.
    fs.writeFileSync(
      path.join(cronDir, "agent-session-starts.json"),
      JSON.stringify({
        version: 1,
        entries: [],
        cronHolds: [
          {
            paneId: "p-ok",
            sessionId: "s",
            savedAt: now,
            crons: [cron(), { id: 7 }, cron({ id: "old", createdAt: now - 32 * 24 * 3_600_000 }), cron({ id: "day-10", createdAt: now - 10 * 24 * 3_600_000 }), cron({ id: "day-29", createdAt: now - 29 * 24 * 3_600_000 }), cron({ id: "last-run", createdAt: now - (30 * 24 + 0.5) * 3_600_000 })],
          },
          { paneId: "p-stale", sessionId: "s", savedAt: now, crons: [cron({ createdAt: now - 32 * 24 * 3_600_000 })] },
          { paneId: "p-bad", sessionId: "s", savedAt: "yesterday", crons: [cron()] },
          "nonsense",
        ],
      }),
    );
    __resetAgentSessionRegistryForTest();
    await initAgentSessionRegistry({ dir: cronDir });
    check(
      "cron holds: a malformed cron, or one older than any hold, is dropped on load; recurring ones 10 and 29 days old, and one in its last-run hour after 30 days, are kept (Claude Code keeps them 30)",
      JSON.stringify(savedSessionCronHolds("p-ok", "s")?.crons.map((c) => c.id)) === '["cron-1","day-10","day-29","last-run"]' &&
        savedSessionCronHolds("p-stale", "s") === null &&
        savedSessionCronHolds("p-bad", "s") === null,
    );
    fs.writeFileSync(path.join(cronDir, "agent-session-starts.json"), JSON.stringify({ version: 1, entries: [rec({ paneId: "p-old" })] }));
    __resetAgentSessionRegistryForTest();
    await initAgentSessionRegistry({ dir: cronDir });
    check("cron holds: a file from before them loads", latestSessionStart("p-old")?.sessionId === "sess-a" && savedSessionCronHolds("p-old", "sess-a") === null);
    __resetAgentSessionRegistryForTest();
    fs.rmSync(cronDir, { recursive: true, force: true });
  }

  fs.rmSync(tmpDir, { recursive: true, force: true });

  if (failures > 0) {
    console.error(`${failures} failure(s)`);
    process.exit(1);
  }
  console.log("all session-registry checks passed");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

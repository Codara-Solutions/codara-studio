// Harness for the pure resume-decision helpers in
// src/renderer/src/components/Terminal/resume-policy.ts (decideResume,
// canAutoResume, pruneAttempts). These drive BOTH the boot-once restore path
// and the in-place death re-arm in useTerminalSession, so their branch logic is
// worth pinning without spinning up xterm / a PTY.
//
//   node scripts/test-resume-policy.cjs
//
// esbuild-bundles the REAL resume-policy.ts (dep-free, so no import shims).

const path = require("node:path");
const os = require("node:os");
const fs = require("node:fs");
const esbuild = require("esbuild");

const ROOT = path.resolve(__dirname, "..");
const ENTRY = path.join(ROOT, "src", "renderer", "src", "components", "Terminal", "resume-policy.ts");

async function main() {
  const outfile = path.join(os.tmpdir(), "spark-resume-policy-test", "resume-policy.cjs");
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
    decideResume,
    canAutoResume,
    pruneAttempts,
    mergeSessionStart,
    adoptLiveSessionAccount,
    relocateResumePointer,
    refreshCodexTranscriptPath,
  } = require(outfile);

  let failures = 0;
  const check = (name, cond) => {
    if (!cond) failures += 1;
    console.log(`${cond ? "PASS" : "FAIL"} ${name}`);
  };

  // ── decideResume: healthy transcript → resume as-is ──
  check(
    "claude healthy → resume",
    decideResume({ exists: true, resumable: true }, "claude").kind === "resume",
  );
  check(
    "codex healthy → resume",
    decideResume({ exists: true, resumable: true }, "codex").kind === "resume",
  );
  // resumable omitted (undefined) means "don't block" → treated as resumable.
  check(
    "claude resumable-undefined → resume",
    decideResume({ exists: true }, "claude").kind === "resume",
  );

  // ── decideResume: repairable claude tail → repair-resume (codex never) ──
  check(
    "claude repairable → repair-resume",
    decideResume({ exists: true, resumable: true, repairable: true }, "claude").kind ===
      "repair-resume",
  );
  check(
    "codex repairable flag is ignored → resume",
    decideResume({ exists: true, resumable: true, repairable: true }, "codex").kind === "resume",
  );

  // ── decideResume: nothing to resume → a missing conversation keeps its id ──
  check(
    "claude transcript without a conversation → fresh",
    decideResume({ exists: true, resumable: false }, "claude").kind === "fresh",
  );
  check(
    "grok stillborn probe heals to a fresh forced-id session",
    decideResume({ exists: true, resumable: false }, "grok").kind === "fresh",
  );
  check(
    "claude missing transcript → keep",
    decideResume({ exists: false }, "claude").kind === "keep",
  );
  check(
    "claude missing transcript of a session never prompted → fresh",
    decideResume({ exists: false }, "claude", true).kind === "fresh",
  );
  check("pi session file present → resume", decideResume({ exists: true, resumable: true }, "pi").kind === "resume");
  check("pi session file gone → fresh pi", decideResume({ exists: false }, "pi").kind === "fresh");
  check(
    "codex rollout without a conversation → fresh",
    decideResume({ exists: true, resumable: false }, "codex").kind === "fresh",
  );
  check(
    "codex missing transcript → keep",
    decideResume({ exists: false }, "codex").kind === "keep",
  );
  // A probe that failed knows nothing about the session: it keeps the
  // pointer for every runtime instead of clearing or replacing it.
  for (const runtime of ["codex", "claude", "grok", "pi"]) {
    check(
      `${runtime} probe error → keep the pointer`,
      decideResume({ exists: false, error: "Native Codex shell-snapshot root cannot be a symbolic link." }, runtime, true).kind === "keep",
    );
  }
  const rolloutPtr = {
    runtime: "codex",
    sessionId: "01a20385-d477-74a0-9e33-f3df6306fb1e",
    cwd: "/w",
    capturedAt: "2026-11-22T14:50:32.000Z",
    active: true,
  };
  const foundRollout = "/h/.codex/sessions/2026/11/22/rollout-2026-11-22T19-20-03-01a20385-d477-74a0-9e33-f3df6306fb1e_01a2047c-9506-7701-891c-609b4d962adb.jsonl";
  check(
    "codex: a rollout found by id fills a missing path",
    refreshCodexTranscriptPath(rolloutPtr, { exists: true, resumable: true, transcriptPath: foundRollout })?.transcriptPath === foundRollout,
  );
  check(
    "codex: a found rollout replaces a stale path",
    refreshCodexTranscriptPath({ ...rolloutPtr, transcriptPath: "/old.jsonl" }, { exists: true, transcriptPath: foundRollout })?.transcriptPath === foundRollout,
  );
  check(
    "codex: the same path changes nothing",
    refreshCodexTranscriptPath({ ...rolloutPtr, transcriptPath: foundRollout }, { exists: true, transcriptPath: foundRollout }) === null,
  );
  check(
    "codex: a missing or failed probe changes nothing",
    refreshCodexTranscriptPath(rolloutPtr, { exists: false }) === null &&
      refreshCodexTranscriptPath(rolloutPtr, { exists: false, error: "x", transcriptPath: foundRollout }) === null,
  );
  check(
    "only Codex pointers are refreshed",
    refreshCodexTranscriptPath({ ...rolloutPtr, runtime: "claude" }, { exists: true, transcriptPath: foundRollout }) === null,
  );

  // A missing transcript can't be repaired even if the flag leaks in.
  check(
    "claude missing+repairable → keep (not repair)",
    decideResume({ exists: false, repairable: true }, "claude").kind === "keep",
  );

  // ── canAutoResume: ≤2 attempts per rolling 5 min ──
  const NOW = 10_000_000;
  const MIN = 60_000;
  check("no prior attempts → allowed", canAutoResume([], NOW) === true);
  check("one recent attempt → allowed", canAutoResume([NOW - MIN], NOW) === true);
  check(
    "two recent attempts → blocked",
    canAutoResume([NOW - MIN, NOW - 2 * MIN], NOW) === false,
  );
  check(
    "two attempts but one outside window → allowed",
    canAutoResume([NOW - MIN, NOW - 6 * MIN], NOW) === true,
  );
  check(
    "both attempts outside window → allowed",
    canAutoResume([NOW - 6 * MIN, NOW - 7 * MIN], NOW) === true,
  );

  // ── pruneAttempts: drops timestamps older than the window ──
  const pruned = pruneAttempts([NOW - MIN, NOW - 6 * MIN, NOW - 10 * MIN], NOW);
  check("pruneAttempts keeps only the in-window entry", pruned.length === 1 && pruned[0] === NOW - MIN);

  // ── mergeSessionStart: SessionStart hook record vs persisted pointer ──
  // The hook is identity ground truth (covers in-TUI /resume and /clear);
  // the pointer keeps the running-at-quit `active` judgment.
  const T0 = "2026-07-15T10:00:00.000Z";
  const T1 = "2026-07-15T12:00:00.000Z";
  const T2 = "2026-07-15T14:00:00.000Z";
  const ptr = (over = {}) => ({
    runtime: "claude",
    sessionId: "old-id",
    cwd: "C:/repo",
    capturedAt: T1,
    active: true,
    ...over,
  });
  const rec = (over = {}) => ({
    paneId: "pane-1",
    runtime: "claude",
    sessionId: "new-id",
    cwd: "C:/repo-real",
    transcriptPath: "C:/t/new-id.jsonl",
    source: "resume",
    timestamp: T2,
    ...over,
  });

  check("merge: no record → no change", mergeSessionStart(ptr(), null) === null);
  check("merge: record without id → no change", mergeSessionStart(ptr(), rec({ sessionId: "" })) === null);
  check(
    "merge: record with unparseable timestamp → no change",
    mergeSessionStart(ptr(), rec({ timestamp: "not-a-date" })) === null,
  );
  check("merge: older record → no change", mergeSessionStart(ptr(), rec({ timestamp: T0 })) === null);
  check(
    "merge: same-instant record → no change",
    mergeSessionStart(ptr(), rec({ timestamp: T1 })) === null,
  );

  const healedDiff = mergeSessionStart(ptr(), rec());
  check(
    "merge: newer different id → healed to record identity",
    healedDiff !== null &&
      healedDiff.sessionId === "new-id" &&
      healedDiff.cwd === "C:/repo-real" &&
      healedDiff.transcriptPath === "C:/t/new-id.jsonl" &&
      healedDiff.capturedAt === T2,
  );
  check("merge: heal preserves active=true", healedDiff !== null && healedDiff.active === true);
  const healedInactive = mergeSessionStart(ptr({ active: false }), rec());
  check(
    "merge: heal preserves active=false",
    healedInactive !== null && healedInactive.active === false,
  );
  const healedNoCwd = mergeSessionStart(ptr(), rec({ cwd: undefined }));
  check(
    "merge: record without cwd falls back to pointer cwd",
    healedNoCwd !== null && healedNoCwd.cwd === "C:/repo",
  );

  check(
    "merge: newer SAME id with pointer path already set → no change",
    mergeSessionStart(ptr({ sessionId: "new-id", transcriptPath: "C:/t/have.jsonl" }), rec()) === null,
  );
  const filled = mergeSessionStart(ptr({ sessionId: "new-id", transcriptPath: undefined }), rec());
  check(
    "merge: newer SAME id fills missing transcriptPath only",
    filled !== null &&
      filled.sessionId === "new-id" &&
      filled.transcriptPath === "C:/t/new-id.jsonl" &&
      filled.active === true,
  );

  const adopted = mergeSessionStart(null, rec());
  check(
    "merge: no pointer → adopt record, never restore-eligible",
    adopted !== null && adopted.sessionId === "new-id" && adopted.active === false,
  );
  check(
    "merge: no pointer and no cwd on record → cannot adopt",
    mergeSessionStart(null, rec({ cwd: undefined })) === null,
  );
  const codexPtr = ptr({ runtime: "codex", sessionId: "codex-roll" });
  const codexHealed = mergeSessionStart(codexPtr, rec());
  check(
    "merge: newer claude record replaces codex pointer",
    codexHealed !== null && codexHealed.runtime === "claude" && codexHealed.sessionId === "new-id",
  );
  // Pi pointers only ever come from main's attribution, so a pane that never
  // had one adopts it, carrying the process-confirmed `active`.
  const piAdopted = mergeSessionStart(null, rec({ runtime: "pi", sessionId: "01a0d846-pi", active: true }));
  check(
    "merge: a Pi record creates the pane's pointer with its active flag",
    piAdopted !== null && piAdopted.runtime === "pi" && piAdopted.sessionId === "01a0d846-pi" && piAdopted.active === true,
  );
  const piNewSession = mergeSessionStart(
    ptr({ runtime: "pi", sessionId: "01a0d846-pi" }),
    rec({ runtime: "pi", sessionId: "01a0d900-pi" }),
  );
  check(
    "merge: a Pi /new session replaces the older Pi pointer",
    piNewSession !== null && piNewSession.runtime === "pi" && piNewSession.sessionId === "01a0d900-pi",
  );
  check(
    "merge: pointer with unparseable capturedAt treated as oldest → heals",
    mergeSessionStart(ptr({ capturedAt: "garbage" }), rec()) !== null,
  );
  const emptyPtr = mergeSessionStart(ptr({ sessionId: "" }), rec());
  check(
    "merge: pointer with empty id (pending codex capture) → adopt",
    emptyPtr !== null && emptyPtr.sessionId === "new-id",
  );

  const codexRecord = rec({ runtime: "codex", active: true, nativeCodexProfileId: "personal" });
  const recoveredCodex = mergeSessionStart(null, codexRecord);
  check("merge: process-bound Codex recovers a missing restore pointer", recoveredCodex?.runtime === "codex" && recoveredCodex.active === true && recoveredCodex.sessionId === "new-id");
  const switchedCodex = mergeSessionStart(ptr(), codexRecord);
  check("merge: a Codex session replaces a stale Claude pointer without its profile", switchedCodex?.runtime === "codex" && switchedCodex.nativeClaudeProfileId === undefined && switchedCodex.nativeCodexProfileId === "personal");
  const exitedCodex = mergeSessionStart(ptr({ runtime: "codex", sessionId: "new-id", active: true }), { ...codexRecord, active: false });
  check("shutdown census deactivates stale Claude pointers", mergeSessionStart(ptr(), rec({ active: false, source: "shutdown" })).active === false);
  check("shutdown census recovers missing Claude pointers", mergeSessionStart(null, rec({ active: true, source: "shutdown" })).active === true);
  check("merge: process-confirmed Codex exit disables restore", exitedCodex?.active === false);

  // ── adoptLiveSessionAccount: the pointer follows the live pty's account ──
  // A stale account on the pointer used to fail every later re-attach with
  // "already pinned to another native Claude account".
  const A = "10000000-0000-4000-8000-00000000000a";
  const B = "10000000-0000-4000-8000-00000000000b";
  const claudePtr = { runtime: "claude", sessionId: "s1", cwd: "/w", capturedAt: "2026-10-01T00:00:00Z", active: true, nativeClaudeProfileId: A };
  const adoptedClaude = adoptLiveSessionAccount(claudePtr, { nativeClaudeProfileId: B });
  check(
    "adopt: a Claude restore that landed on the Active account updates the pointer",
    adoptedClaude?.nativeClaudeProfileId === B && adoptedClaude.sessionId === "s1" && adoptedClaude.active === true,
  );
  check("adopt: the same account changes nothing", adoptLiveSessionAccount(claudePtr, { nativeClaudeProfileId: A }) === null);
  check(
    "adopt: a plain shell reporting no account keeps the captured one",
    adoptLiveSessionAccount(claudePtr, {}) === null,
  );
  check(
    "adopt: another runtime's account is ignored",
    adoptLiveSessionAccount(claudePtr, { nativeCodexProfileId: B }) === null,
  );
  check(
    "adopt: a Codex pointer takes the live Codex account",
    adoptLiveSessionAccount({ ...claudePtr, runtime: "codex", nativeClaudeProfileId: undefined, nativeCodexProfileId: A }, { nativeCodexProfileId: B })?.nativeCodexProfileId === B,
  );
  check(
    "adopt: a Grok pointer without an account takes the live one",
    adoptLiveSessionAccount({ ...claudePtr, runtime: "grok", nativeClaudeProfileId: undefined }, { nativeGrokProfileId: B })?.nativeGrokProfileId === B,
  );
  check("adopt: a Pi pointer has no account", adoptLiveSessionAccount({ ...claudePtr, runtime: "pi" }, { nativeClaudeProfileId: B }) === null);
  check("adopt: no pointer, nothing to adopt", adoptLiveSessionAccount(null, { nativeClaudeProfileId: B }) === null);

  // ── relocateResumePointer: a pointer that saved a cwd the agent cd'ed into
  // resumes from the start cwd the probe found its transcript under ──
  const movedPtr = {
    runtime: "claude",
    sessionId: "0d34e9f6-eaa0-4b77-b80e-11d4c469602b",
    cwd: "/home/u/Codara SL/Studio/codara-studio",
    nativeClaudeProfileId: "profile-a",
    capturedAt: "2026-10-27T13:34:09.304Z",
    active: true,
  };
  const foundAt = "/cfg/projects/-home-u-Codara-SL/0d34e9f6-eaa0-4b77-b80e-11d4c469602b.jsonl";
  const moved = relocateResumePointer(movedPtr, {
    exists: true,
    resumable: true,
    transcriptPath: foundAt,
    cwd: "/home/u/Codara SL",
  });
  check("relocate: resumes from the start cwd", moved?.cwd === "/home/u/Codara SL");
  check("relocate: records where the transcript was found", moved?.transcriptPath === foundAt);
  check(
    "relocate: keeps id, account and liveness",
    moved?.sessionId === movedPtr.sessionId &&
      moved?.nativeClaudeProfileId === "profile-a" &&
      moved?.active === true &&
      moved?.capturedAt === movedPtr.capturedAt,
  );
  check(
    "relocate: the decision is still a plain resume",
    decideResume({ exists: true, resumable: true, cwd: "/home/u/Codara SL" }, "claude").kind === "resume",
  );
  check(
    "relocate: a probe found under the pointer's own cwd moves nothing",
    relocateResumePointer(movedPtr, { exists: true, resumable: true, transcriptPath: foundAt }) === null,
  );
  check(
    "relocate: the same cwd moves nothing",
    relocateResumePointer(movedPtr, { exists: true, cwd: movedPtr.cwd }) === null,
  );
  check(
    "relocate: a missing transcript moves nothing (pointer stays in place)",
    relocateResumePointer(movedPtr, { exists: false, cwd: "/home/u/Codara SL" }) === null,
  );

  if (failures > 0) {
    console.error(`${failures} failure(s)`);
    process.exit(1);
  }
  console.log("all resume-policy checks passed");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

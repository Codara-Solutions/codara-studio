// Harness for the Claude transcript tail-repair helpers in
// src/main/orchestration/claude-paths.ts (inspectClaudeTranscriptTail /
// repairClaudeTranscriptTail). These recover a transcript whose LAST line an
// abrupt kill (sleep/crash mid-write) truncated, so `claude --resume` accepts it
// instead of the renderer silently starting a fresh session and losing the
// conversation.
//
//   node scripts/test-transcript-repair.cjs
//
// esbuild-bundles the REAL claude-paths.ts (node builtins only) and drives the
// helpers against temp .jsonl fixtures.

const path = require("node:path");
const os = require("node:os");
const fs = require("node:fs");
const esbuild = require("esbuild");

const ROOT = path.resolve(__dirname, "..");
const ENTRY = path.join(ROOT, "src", "main", "orchestration", "claude-paths.ts");

// A couple of realistic-shaped transcript records (only that each line is valid
// standalone JSON matters to the repair logic).
const line = (type, i) => JSON.stringify({ type, uuid: `u${i}`, message: { role: type, content: `m${i}` } });

async function main() {
  const dir = path.join(os.tmpdir(), "spark-transcript-repair-test");
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });

  const codaraHome = path.join(dir, "codara-home");
  process.env.CODARA_HOME_DIR = codaraHome;
  process.env.SPARK_SKIP_LEGACY_MIGRATION = "1";
  process.env.CLAUDE_CONFIG_DIR = path.join(dir, "personal-claude");

  const outfile = path.join(dir, "claude-paths.cjs");
  await esbuild.build({
    entryPoints: [ENTRY],
    bundle: true,
    platform: "node",
    format: "cjs",
    outfile,
    logLevel: "silent",
  });
  const {
    claudeTranscriptHasUser,
    inspectClaudeTranscriptTail,
    repairClaudeTranscriptTail,
    REPAIR_SCAN_MAX_BYTES = 32 * 1024 * 1024,
    resolveSafeClaudeTranscriptPath,
    assertSafeClaudeStoragePath,
  } = require(outfile);

  let failures = 0;
  const check = (name, cond) => {
    if (!cond) failures += 1;
    console.log(`${cond ? "PASS" : "FAIL"} ${name}`);
  };
  const write = (name, content) => {
    const p = path.join(dir, name);
    fs.writeFileSync(p, content, "utf8");
    return p;
  };

  // ── healthy transcript: clean, newline-terminated → not repairable, no-op ──
  const healthy = write("healthy.jsonl", `${line("user", 0)}\n${line("assistant", 1)}\n`);
  const metadata = JSON.stringify({ type: "file-history-snapshot", value: "x".repeat(115000) });
  check("large metadata alone is not a conversation", !await claudeTranscriptHasUser(write("metadata.jsonl", metadata)));
  check("a turn after long metadata resumes", await claudeTranscriptHasUser(write("long.jsonl", metadata + "\n" + line("user", 0))));
  const crossing = " ".repeat(65530) + '{"type": "user"}\n';
  check("user marker split across reads", await claudeTranscriptHasUser(write("crossing.jsonl", crossing)));
  const healthyInspect = await inspectClaudeTranscriptTail(healthy);
  check("healthy transcript not flagged repairable", healthyInspect.repairable === false);
  const healthyBefore = fs.readFileSync(healthy, "utf8");
  check("healthy transcript repair is a no-op", (await repairClaudeTranscriptTail(healthy)) === false);
  check("healthy transcript content unchanged", fs.readFileSync(healthy, "utf8") === healthyBefore);
  check("healthy transcript left no .bak", !fs.existsSync(`${healthy}.bak`));

  // ── truncated tail: last line is a partial JSON write (the sleep/crash case) ──
  const goodPart = `${line("user", 0)}\n${line("assistant", 1)}\n`;
  const truncated = write("truncated.jsonl", `${goodPart}{"type":"assistant","uuid":"u2","messa`);
  const truncInspect = await inspectClaudeTranscriptTail(truncated);
  check("truncated tail flagged repairable", truncInspect.repairable === true);
  check("truncated tail repaired", (await repairClaudeTranscriptTail(truncated)) === true);
  const repaired = fs.readFileSync(truncated, "utf8");
  check("repaired file drops the partial line", repaired === goodPart);
  check("repaired file's every line parses", repaired.trim().split("\n").every((l) => {
    try { JSON.parse(l); return true; } catch { return false; }
  }));
  check("repair kept a .bak copy", fs.existsSync(`${truncated}.bak`));

  // ── complete-but-unterminated last line (no trailing newline): valid, no-op ──
  const unterminated = write("unterminated.jsonl", `${line("user", 0)}\n${line("assistant", 1)}`);
  const unterminatedInspect = await inspectClaudeTranscriptTail(unterminated);
  check("complete-but-unterminated last line NOT repairable", unterminatedInspect.repairable === false);
  check("unterminated last line repair is a no-op", (await repairClaudeTranscriptTail(unterminated)) === false);

  // ── empty file: nothing to inspect or repair ──
  const empty = write("empty.jsonl", "");
  check("empty transcript not repairable", (await inspectClaudeTranscriptTail(empty)).repairable === false);
  check("empty transcript repair is a no-op", (await repairClaudeTranscriptTail(empty)) === false);

  // ── missing file: helpers stay quiet, never throw ──
  const missing = path.join(dir, "does-not-exist.jsonl");
  check("missing transcript not repairable", (await inspectClaudeTranscriptTail(missing)).repairable === false);
  check("missing transcript repair is a no-op", (await repairClaudeTranscriptTail(missing)) === false);

  // ── only a truncated line (no prior good record): nothing parseable → leave ──
  const allBad = write("allbad.jsonl", `{"type":"user","uuid":"u0","conte`);
  check("all-truncated repair leaves it for self-heal", (await repairClaudeTranscriptTail(allBad)) === false);

  // ── same cut as the whole-file repair it replaced, on normal-sized files ──
  // The reference is the former implementation: split the whole text, walk up
  // to the last line that parses, keep everything up to it plus a newline.
  const reference = (content) => {
    if (!content) return null;
    const lines = content.split("\n");
    if (content.endsWith("\n")) lines.pop();
    let lastGood = -1;
    for (let i = lines.length - 1; i >= 0; i--) {
      const text = lines[i].trim();
      if (!text) continue;
      try { JSON.parse(text); lastGood = i; break; } catch { /* keep walking */ }
    }
    if (lastGood === -1 || lastGood === lines.length - 1) return null;
    const repairedText = lines.slice(0, lastGood + 1).join("\n") + "\n";
    return repairedText === content ? null : repairedText;
  };
  const longTorn = `{"type":"assistant","content":"${"x".repeat(5000)}`;
  const shapes = {
    torn: `${goodPart}{"type":"assistant","uuid":"u2","messa`,
    "torn after blank lines": `${goodPart}\n\n{"partial":`,
    "trailing blank lines": `${goodPart}\n\n`,
    "crlf torn": `${line("user", 0)}\r\n${line("assistant", 1)}\r\n{"partial":`,
    "two torn lines": `${goodPart}{"a":\n{"b":`,
    "torn line longer than the first window": `${goodPart}${longTorn}`,
    "torn line ending in a newline": `${goodPart}{"partial":\n`,
    "healthy": goodPart,
    "unterminated last record": `${line("user", 0)}\n${line("assistant", 1)}`,
    "nothing parses": `{"a":\n{"b":`,
    "only blank lines": "\n\n\n",
    "unicode": `${JSON.stringify({ type: "user", text: "café \u{1F600}" })}\n{"text":"café`,
  };
  for (const [name, content] of Object.entries(shapes)) {
    const p = write(`shape-${name.replace(/\W+/g, "-")}.jsonl`, content);
    const expected = reference(content);
    // A first window of 64 bytes makes every shape grow it at least once.
    const result = await repairClaudeTranscriptTail(p, { firstWindowBytes: 64 });
    const after = fs.readFileSync(p, "utf8");
    check(`same cut as before: ${name}`, result === (expected !== null) && after === (expected ?? content));
  }

  // ── a transcript far above the scan cap is never read whole ──
  // A sparse file: tens of megabytes of hole, then records and a torn write.
  const fsp = fs.promises;
  const handleProto = Object.getPrototypeOf(await fsp.open(path.join(dir, "healthy.jsonl"), "r").then(async (h) => { await h.close(); return h; }));
  const realRead = handleProto.read;
  const realReadFile = fsp.readFile;
  const big = path.join(dir, "big-sparse.jsonl");
  const hole = 3 * REPAIR_SCAN_MAX_BYTES;
  fs.closeSync(fs.openSync(big, "w"));
  fs.truncateSync(big, hole);
  fs.appendFileSync(big, `\n${goodPart}{"type":"assistant","uuid":"u9","messa`);
  const bigSize = fs.statSync(big).size;
  let bytesRequested = 0;
  let wholeReads = 0;
  handleProto.read = function countingRead(buffer, offset, length, position) {
    if (typeof length === "number") bytesRequested += length;
    return realRead.call(this, buffer, offset, length, position);
  };
  fsp.readFile = function refusingReadFile(target, ...rest) {
    if (String(target) === big) wholeReads += 1;
    return realReadFile.call(this, target, ...rest);
  };
  let bigRepaired;
  try {
    bigRepaired = await repairClaudeTranscriptTail(big);
  } finally {
    handleProto.read = realRead;
    fsp.readFile = realReadFile;
  }
  check("big transcript repaired", bigRepaired === true);
  check("big transcript cut just after its last whole record", fs.statSync(big).size === hole + 1 + Buffer.byteLength(goodPart));
  check("big transcript never read whole", wholeReads === 0);
  check(`big transcript: only its end was read (${bytesRequested} of ${bigSize} bytes)`, bytesRequested > 0 && bytesRequested <= 1024 * 1024);
  fs.rmSync(big, { force: true });
  fs.rmSync(`${big}.bak`, { force: true });

  // ── a torn line longer than the cap is left for self-heal, still bounded ──
  const giantTorn = write("giant-torn.jsonl", `${goodPart}{"content":"${"y".repeat(256 * 1024)}`);
  const giantBefore = fs.statSync(giantTorn).size;
  bytesRequested = 0;
  handleProto.read = function countingRead(buffer, offset, length, position) {
    if (typeof length === "number") bytesRequested += length;
    return realRead.call(this, buffer, offset, length, position);
  };
  let giantResult;
  try {
    giantResult = await repairClaudeTranscriptTail(giantTorn, { firstWindowBytes: 16 * 1024, maxScanBytes: 64 * 1024 });
  } finally {
    handleProto.read = realRead;
  }
  check("torn line past the cap: no repair", giantResult === false && fs.statSync(giantTorn).size === giantBefore);
  check(`torn line past the cap: reads stop at the cap (${bytesRequested} bytes)`, bytesRequested <= 2 * 64 * 1024);

  // The IPC repair path resolves the transcript from the frozen Claude home
  // before invoking the low-level truncator. Prove selected-home isolation and
  // reject every symlinked ancestor/leaf used to escape that home.
  const cwd = path.join(dir, "workspace");
  const sessionId = "11111111-1111-4111-8111-111111111111";
  const encoded = cwd.replace(/[^a-zA-Z0-9]/g, "-");
  const selectedHome = path.join(dir, "selected-home");
  const selectedProject = path.join(selectedHome, "projects", encoded);
  fs.mkdirSync(selectedProject, { recursive: true });
  const selectedTranscript = path.join(selectedProject, `${sessionId}.jsonl`);
  fs.writeFileSync(selectedTranscript, `${goodPart}{"partial":`, "utf8");
  const safeSelected = await resolveSafeClaudeTranscriptPath(
    cwd,
    sessionId,
    selectedHome,
    { requireExisting: true },
  );
  check("repair resolves inside the explicitly selected Claude home", safeSelected === selectedTranscript);
  check("selected-home truncated tail repaired", (await repairClaudeTranscriptTail(safeSelected)) === true);

  const otherHome = path.join(dir, "other-home");
  const otherProject = path.join(otherHome, "projects", encoded);
  fs.mkdirSync(otherProject, { recursive: true });
  const otherTranscript = path.join(otherProject, `${sessionId}.jsonl`);
  fs.writeFileSync(otherTranscript, `${goodPart}{"other":`, "utf8");
  let crossHomeRejected = false;
  try {
    await resolveSafeClaudeTranscriptPath(cwd, sessionId, selectedHome, {
      requireExisting: true,
    });
    fs.rmSync(selectedTranscript);
    await resolveSafeClaudeTranscriptPath(cwd, sessionId, selectedHome, {
      requireExisting: true,
    });
  } catch {
    crossHomeRejected = true;
  }
  check(
    "repair lookup never falls through to another Claude home",
    crossHomeRejected && fs.readFileSync(otherTranscript, "utf8").endsWith('{"other":'),
  );

  const outside = path.join(dir, "outside-repair");
  fs.mkdirSync(path.join(outside, encoded), { recursive: true });
  fs.writeFileSync(
    path.join(outside, encoded, `${sessionId}.jsonl`),
    `${goodPart}{"outside":`,
  );
  const projectsLinkHome = path.join(dir, "projects-link-home");
  fs.mkdirSync(projectsLinkHome, { recursive: true });
  fs.symlinkSync(outside, path.join(projectsLinkHome, "projects"), "dir");
  let projectsLinkRejected = false;
  try {
    await resolveSafeClaudeTranscriptPath(cwd, sessionId, projectsLinkHome, {
      requireExisting: true,
    });
  } catch {
    projectsLinkRejected = true;
  }
  check("repair rejects a symlinked projects ancestor", projectsLinkRejected);

  const encodedLinkHome = path.join(dir, "encoded-link-home");
  fs.mkdirSync(path.join(encodedLinkHome, "projects"), { recursive: true });
  fs.symlinkSync(
    path.join(outside, encoded),
    path.join(encodedLinkHome, "projects", encoded),
    "dir",
  );
  let encodedLinkRejected = false;
  try {
    await resolveSafeClaudeTranscriptPath(cwd, sessionId, encodedLinkHome, {
      requireExisting: true,
    });
  } catch {
    encodedLinkRejected = true;
  }
  check("repair rejects a symlinked encoded-project ancestor", encodedLinkRejected);

  // A managed Claude home links projects into the user's own home, and the
  // resume probe must find transcripts through that one link (otherwise every
  // pane restarts fresh after a relaunch). A managed home's link anywhere else
  // and a deeper link are still refused.
  const personalHome = path.join(dir, "personal-claude");
  const personalProject = path.join(personalHome, "projects", encoded);
  fs.mkdirSync(personalProject, { recursive: true });
  const personalTranscript = path.join(personalProject, `${sessionId}.jsonl`);
  fs.writeFileSync(personalTranscript, `${goodPart}`, "utf8");
  const liveHome = path.join(codaraHome, "claude-cli", "live", "home");
  fs.mkdirSync(liveHome, { recursive: true });
  fs.symlinkSync(path.join(personalHome, "projects"), path.join(liveHome, "projects"), "dir");
  const throughShared = await resolveSafeClaudeTranscriptPath(cwd, sessionId, liveHome, {
    requireExisting: true,
  }).catch((error) => error);
  check(
    "a managed home finds transcripts through its link to the personal projects",
    throughShared === path.join(liveHome, "projects", encoded, `${sessionId}.jsonl`),
  );
  // The session list reads history.jsonl, a shared FILE link.
  fs.writeFileSync(path.join(personalHome, "history.jsonl"), "{}\n", "utf8");
  fs.symlinkSync(path.join(personalHome, "history.jsonl"), path.join(liveHome, "history.jsonl"));
  const history = await assertSafeClaudeStoragePath(liveHome, path.join(liveHome, "history.jsonl"), {
    includeLeaf: true,
    leafType: "file",
  }).catch((error) => error);
  check(
    "a managed home reads history.jsonl through its link to the personal home",
    history === path.join(liveHome, "history.jsonl"),
  );
  const strayHome = path.join(codaraHome, "claude-cli", "accounts", "x", "home");
  fs.mkdirSync(strayHome, { recursive: true });
  fs.symlinkSync(outside, path.join(strayHome, "projects"), "dir");
  let strayRejected = false;
  try {
    await resolveSafeClaudeTranscriptPath(cwd, sessionId, strayHome, { requireExisting: true });
  } catch {
    strayRejected = true;
  }
  check("a managed home's link outside the personal home is refused", strayRejected);
  fs.rmSync(personalProject, { recursive: true });
  fs.symlinkSync(path.join(outside, encoded), personalProject, "dir");
  let deeperRejected = false;
  try {
    await resolveSafeClaudeTranscriptPath(cwd, sessionId, liveHome, { requireExisting: true });
  } catch {
    deeperRejected = true;
  }
  check("a link below the shared projects folder is refused", deeperRejected);

  const leafLinkHome = path.join(dir, "leaf-link-home");
  const leafLinkProject = path.join(leafLinkHome, "projects", encoded);
  fs.mkdirSync(leafLinkProject, { recursive: true });
  fs.symlinkSync(
    path.join(outside, encoded, `${sessionId}.jsonl`),
    path.join(leafLinkProject, `${sessionId}.jsonl`),
  );
  let leafLinkRejected = false;
  try {
    await resolveSafeClaudeTranscriptPath(cwd, sessionId, leafLinkHome, {
      requireExisting: true,
    });
  } catch {
    leafLinkRejected = true;
  }
  check("repair rejects a transcript leaf symlink", leafLinkRejected);

  if (failures > 0) {
    console.error(`${failures} failure(s)`);
    process.exit(1);
  }
  console.log("all transcript-repair checks passed");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

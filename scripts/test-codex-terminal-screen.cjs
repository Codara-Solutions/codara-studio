const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const esbuild = require("esbuild");

(async () => {
  const root = path.resolve(__dirname, "..");
  const outfile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "codara-codex-screen-")), "screen.cjs");
  await esbuild.build({
    entryPoints: [path.join(root, "src/main/codex-terminal-screen.ts")],
    outfile, bundle: true, platform: "node", format: "cjs", logLevel: "silent",
    alias: { "@shared": path.join(root, "src/shared") },
  });
  const { CodexTerminalScreen } = require(outfile);
  let idleFrames = 0;
  const screen = new CodexTerminalScreen(100, 20, () => { idleFrames += 1; });
  const paint = async (data) => {
    screen.write(data);
    await new Promise((resolve) => setTimeout(resolve, 10));
  };
  const busy = (elapsed) => `\x1b[2J\x1b[HOpenAI Codex (v0.153.4)\x1b[5;1H• Working (${elapsed} • esc to interrupt)\x1b[7;1H› Ask Codex to do anything\x1b[8;1Hgpt-6-astra high fast · ~/project`;
  try {
    for (const status of [
      "• Compacting context (24s • esc to interrupt)\r\n  └ Making room to continue.",
      "• Working (2m 31s • esc to interrupt)\r\n\r\n• Messages to be submitted after next tool call (press esc to interrupt and send immediately)\r\n  ↳ [Image #1] also here it should not show ready",
      "• Working\r\n• Messages to be submitted after next tool call (press esc to interrupt and send immediately)\r\n  ↳ a queued request with a long line that wraps across the terminal width and continues here",
    ]) {
      await paint(`\x1b[2J\x1b[H${status}\r\n\r\n   ⠁ ⠈ ⠐\r\n› Ask Codex to do anything\r\ngpt-6-astra xhigh · ~/project`);
      assert.equal(screen.state(), "working", "compaction and queued-message details must not hide the live status");
      await paint(`\x1b[2J\x1b[H${status}\r\n\r\nFinished the request.\r\n\r\n› Ask Codex to do anything\r\ngpt-6-astra xhigh · ~/project`);
      assert.equal(screen.state(), "idle", "a completed answer supersedes an old status and queue");
      await paint(`\x1b[2J\x1b[HFinal response.\r\n› Explain this screenshot\r\n${status}\r\ngpt-6-astra xhigh · ~/project`);
      assert.equal(screen.state(), "idle", "busy chrome quoted in a draft is not a live status");
    }
    for (const elapsed of ["0s", "59s", "1m 0s", "9m 21s", "1h 2m 3s"]) {
      await paint(busy(elapsed));
      assert.equal(screen.state(), "working", elapsed);
    }
    // Codex rust-v0.154.0 draws these eight Braille dots on the Astra composer.
    // Source: codex-rs/tui/src/bottom_pane/chat_composer/sparkle.rs (DOTS).
    const stars = "⠁ ⠂ ⠄ ⠈ ⠐ ⠠ ⡀ ⢀";
    const rule = "─".repeat(100);
    const sparkle = "\x1b[38;2;95;95;95m⠐\x1b[39m";
    const prompt = body => paint("\x1b[2J\x1b[16H" + rule + "\r\n›" + sparkle + body + "    " + sparkle +
      "\r\n" + rule + "\r\n  gpt-6.3-astra xhigh · ~/work\r\n  ⚠ 2 warnings · f2 to view\x1b[17;3H");
    await prompt("\x1b[2mAsk Codex to do anything\x1b[22m");
    assert.equal(screen.composer(100, 20), "empty", "painted dots do not turn a dim suggestion into a draft");
    for (const draft of ["[Image #1]", "⠁", "native draft"]) {
      await prompt(draft);
      assert.equal(screen.composer(100, 20), "text");
    }
    await paint("\x1b[2J\x1b[15H› \r\n  ⠁\r\n  GPT-6.3-Astra xhigh fast · ~/work");
    assert.equal(screen.composer(100, 20), "text", "a typed dot on the next line is native input");
    for (const status of ["• Working (5s • esc to interrupt)", "• Working"]) {
      await paint(`\x1b[2J\x1b[HOpenAI Codex (v0.154.0)\x1b[5;1H${status}\x1b[6;8H${stars}\x1b[7;1H› Ask Codex to do anything    ${stars}\x1b[8;10H${stars}\x1b[9;1Hgpt-6-astra xhigh · ~/project · Respond to greeting`);
      assert.equal(screen.state(), "working", "sparkles on the composer padding must not hide the live status");
      await paint("\x1b[6;8H\x1b[38;2;100;100;110m⢀\x1b[m");
      assert.equal(screen.state(), "working", "an animation-only repaint keeps the turn working");
      await paint("\x1b[5;1H\x1b[2K");
      assert.equal(screen.state(), "idle", "sparkles on their own do not imply work");
      await paint(`\x1b[5;1HFinal response.\x1b[7;3HExplain this status\x1b[K\x1b[8;1H${status}\x1b[K`);
      assert.equal(screen.state(), "idle", "quoted status text in a sparkling draft stays idle");
    }
    for (const status of ["• Working", "Working", "• Working…", "• Working (esc to interrupt)"]) {
      await paint(`\x1b[2J\x1b[HOpenAI Codex\x1b[5;1H${status}\x1b[7;1H› Ask Codex to do anything\x1b[8;1Hgpt-6-astra high fast · ~/project`);
      assert.equal(screen.state(), "working", "the live shimmer does not require an elapsed timer");
      await paint(`\x1b[5;${status.indexOf("Working") + 1}H\x1b[38;2;128;128;128mW\x1b[m`);
      assert.equal(screen.state(), "working", "a color-only shimmer keeps the same activity");
      await paint("\x1b[5;1H\x1b[2K");
      assert.equal(screen.state(), "idle", "erasing the shimmer returns to ready");
    }
    await paint("\x1b[2J\x1b[HFinal response.\r\n› Explain this status\r\n• Working\r\ngpt-6-astra high fast · ~/project");
    assert.equal(screen.state(), "idle", "a bare shimmer quoted in the draft is still editable text");
    await paint("\x1b[2J\x1b[H• Working\r\nAll tests passed.\r\n› Ask Codex to do anything\r\ngpt-6-astra high fast · ~/project");
    assert.equal(screen.state(), "idle", "a completed response supersedes an old shimmer");
    await paint(busy("9m 21s"));
    for (const data of ["\x1b[5;3HW", "\x1b[5;4Ho", "\x1b[5;6Hking", "\x1b[5;16H2", "\x1b]0;⠙ project\x07", "\x1b[2 q"]) {
      await paint(data);
      assert.equal(screen.state(), "working", "partial repaint must preserve the busy footer");
    }
    await paint("\x1b[?1049h\x1b[2J\x1b[HTranscript view");
    assert.equal(screen.state(), null, "a full-screen view is not proof of readiness");
    await paint("\x1b[?1049l");
    assert.equal(screen.state(), "working", "closing transcript view preserves the live turn");
    await paint("\x1b[5;1H\x1b[2K");
    assert.equal(screen.state(), "idle", "erasing the busy footer returns to ready");
    await paint("\x1b[7;1H\x1b[J› Explain this status\r\nWorking (9m 21s • esc to interrupt)\r\nGenerating and streaming output\r\ngpt-6-astra high fast · ~/project");
    assert.equal(screen.state(), "idle", "quoted busy text inside a draft must not start work");
    await paint(busy("1m 2s"));
    screen.resize(60, 20);
    assert.equal(screen.state(), "working", "resize preserves the live footer");
    screen.write("\x1b[");
    await paint("5;1H\x1b[2K");
    assert.equal(screen.state(), "idle", "split ANSI erasure is interpreted across writes");
    const previousIdleFrames = idleFrames;
    screen.write("\x1b[5;1H\x1b[2K");
    await paint(busy("0s"));
    assert.equal(screen.state(), "working", "a new turn can follow an idle frame immediately");
    assert.ok(idleFrames > previousIdleFrames, "the idle boundary survives queued writes between sweeps");
    await paint("\x1b[2J\x1b[H" + "x".repeat(60 * 10));
    await paint("\x1b[6;1H• Working (9m 21s • esc to interrupt)\x1b[K\x1b[7;1H› Ask Codex to do anything\x1b[K\x1b[8;1Hgpt-6-astra high fast · ~/project\x1b[J");
    assert.equal(screen.state(), "working", "repainting over wrapped transcript still recognizes the busy footer");
    await paint("\x1b[6;1HFinal response.\x1b[K");
    assert.equal(screen.state(), "idle", "stale wrap flags must not swallow the idle composer or its model footer");
    await paint("\x1b[7;3HExplain this status\x1b[K\x1b[8;1HWorking (9m 21s • esc to interrupt)\x1b[K\x1b[9;1Hgpt-6-astra high fast · ~/project\x1b[J");
    assert.equal(screen.state(), "idle", "a draft stays idle after repainting over wrapped transcript");
    await paint("\x1b[6;1H• Working (0s • esc to interrupt)\x1b[K");
    assert.equal(screen.state(), "working", "the next live turn is recognized after the stale-wrap completion");
    screen.resize(160, 24);
    const background = "• Waiting for background terminal (15m 35s • esc to interrupt) · 1 background terminal running · /ps to view · /stop to close";
    await paint("\x1b[2J\x1b[HFinal progress update.\r\n\r\n" + background + "\r\n  └ npx playwright test tests/e2e/codex-session-restore.spec.ts\r\n    --workers=1 --output=/tmp/restore-tests\r\n\r\n› Ask Codex to do anything\r\ngpt-6-astra high fast · ~/project");
    assert.equal(screen.state(), "working", "background terminal command details do not hide the live timer");
    screen.resize(75, 24);
    assert.equal(screen.state(), "working", "wrapped background terminal status remains working");
    await paint("\x1b[2J\x1b[H" + background + "\r\n  └ npx playwright test\r\n\r\nAll tests passed.\r\n\r\n› Ask Codex to do anything\r\ngpt-6-astra high fast · ~/project");
    assert.equal(screen.state(), "idle", "a final response after an old background wait is ready");
    await paint("\x1b[2J\x1b[HFinal response.\r\n› Explain this status\r\n" + background + "\r\n  └ npx playwright test\r\ngpt-6-astra high fast · ~/project");
    assert.equal(screen.state(), "idle", "a background terminal footer quoted in a draft stays ready");
    await paint(busy("53s"));
    screen.markCompleted();
    assert.equal(screen.hasProgressSinceCompletion(), false, "completion waits for its parser barrier");
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(screen.hasProgressSinceCompletion(), false, "the completed turn's stale busy footer cannot restart work");
    await paint("\x1b[6;8H⠁ ⠂ ⠄ ⠈ ⠐ ⠠ ⡀ ⢀");
    assert.equal(screen.hasProgressSinceCompletion(), false, "sparkle-only output cannot release the completion guard");
    await paint("\x1b[7;3HEditing a draft\x1b[K");
    assert.equal(screen.hasProgressSinceCompletion(), false, "editing the composer cannot revive a stale working footer");
    await paint(busy("54s"));
    assert.equal(screen.state(), "working");
    assert.equal(screen.hasProgressSinceCompletion(), true, "an advancing live timer recovers when no idle frame was observed");
    screen.write(busy("55s"));
    screen.markCompleted();
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(screen.hasProgressSinceCompletion(), false, "a queued final repaint belongs to completion, not a fresh turn");
    console.log("Codex terminal screen checks passed.");
  } finally {
    screen.dispose();
  }
})().catch((err) => { console.error(err); process.exitCode = 1; });

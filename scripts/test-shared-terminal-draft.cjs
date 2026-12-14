const assert = require("node:assert/strict");
const path = require("node:path");
const esbuild = require("esbuild");
const { Terminal } = require("@xterm/headless");
const root = path.join(__dirname, "..");
const output = esbuild.buildSync({
  entryPoints: [path.join(root, "src/renderer/src/components/Terminal/terminalPrompt.ts")],
  alias: { "@shared": path.join(root, "src/shared") },
  platform: "node", format: "cjs", bundle: true, write: false,
});
const compiled = { exports: {} };
new Function("module", "exports", "require", output.outputFiles[0].text)(compiled, compiled.exports, require);
const { emptyAgentPrompt, startsSharedDraft } = compiled.exports;

async function test() {
  const x = new Terminal({ cols: 76, rows: 14, allowProposedApi: true });
  const term = { buffer: x.buffer, cols: x.cols, rows: x.rows, hasSelection: () => false };
  const write = data => new Promise(resolve => x.write(data, resolve));
  const rule = "─".repeat(term.cols);
  const frame = (line, hints, column = 2, above = rule, below = rule) => write(
    "\x1b[2J\x1b[10H" + above + "\x1b[11H" + line + "\x1b[12H" + below + "\x1b[14H" + hints + "\x1b[11;" + (column + 1) + "H",
  );
  for (const [runtime, prefix, footer, cursor] of [
    ["claude", "❯ ", "manual mode on · ? for shortcuts", 2],
    ["codex", "› ", "gpt-6 high · Context 90% left", 2],
    ["pi", "", "2.1%/200k (auto)", 0],
    ["grok", "> ", "always-approve · ? for shortcuts", 2],
    ["antigravity", "> ", "? for shortcuts", 2],
  ]) {
    await frame(prefix, footer, cursor);
    assert.ok(emptyAgentPrompt(term, runtime), runtime + " is ready");
    assert.ok(!emptyAgentPrompt({ ...term, hasSelection: () => true }, runtime));
    await frame(prefix + "native unsent", footer, cursor);
    assert.ok(!emptyAgentPrompt(term, runtime));
    await frame(prefix, footer, cursor + 1);
    assert.ok(!emptyAgentPrompt(term, runtime));
    await frame(prefix, "Enter to select · Escape to cancel · " + footer, cursor);
    assert.ok(!emptyAgentPrompt(term, runtime));
    await frame(prefix, "Password (" + footer + ")", cursor);
    assert.ok(!emptyAgentPrompt(term, runtime));
    await frame("$ ", footer, cursor);
    assert.ok(!emptyAgentPrompt(term, runtime));
  }
  await frame("› \x1b[2mExplain this code\x1b[0m", "gpt-6 high", 2, "", "");
  assert.ok(emptyAgentPrompt(term, "codex"), "shaded Codex prompt with a dim suggestion");
  const sparkle = "\x1b[38;2;98;98;98m⠂\x1b[39m";
  const suggestion = "›" + sparkle + "\x1b[2mAsk Codex to do anything\x1b[22m  " + sparkle;
  for (const note of ["⚠ 3 warnings · f2 to view", "tab to queue message"]) {
    const footer = "GPT-6.3-Astra xhigh fast · ~/project   " + note;
    await frame(suggestion, footer);
    assert.ok(emptyAgentPrompt(term, "codex"), "an animated Codex placeholder can start a draft");
    await frame(suggestion, footer, 2, sparkle, sparkle);
    assert.ok(emptyAgentPrompt(term, "codex"), "a shaded, animated Codex placeholder can start a draft");
    for (const native of ["[Image #1]", "⠂", "test"]) {
      await frame("› " + native + sparkle, footer);
      assert.ok(!emptyAgentPrompt(term, "codex"), "real input at the beginning of a native prompt is protected");
    }
    await frame(suggestion, footer, 2, "native text", rule);
    assert.ok(!emptyAgentPrompt(term, "codex"));
    await frame("› ", footer, 2, "", "  ⠂");
    assert.ok(!emptyAgentPrompt(term, "codex"), "a default-colored dot on the next line is real input");
    const shade = text => "\x1b[48;2;47;47;49m" + text + " ".repeat(term.cols - text.length) + "\x1b[0m";
    await frame(shade("› "), footer, 2, shade(""), shade("") + "\r\n" + shade("  later draft text"));
    assert.ok(!emptyAgentPrompt(term, "codex"), "a blank line in a shaded draft isn't its bottom");
  }
  await frame("› ", "gpt-6 high", 2, "", "more native text");
  assert.ok(!emptyAgentPrompt(term, "codex"));
  await frame("❯ ", "manual mode on", 2, "one native line");
  assert.ok(!emptyAgentPrompt(term, "claude"));
  await frame("❯ \x1b[7mT\x1b[27;2mry this\x1b[0m", "manual mode on");
  assert.ok(emptyAgentPrompt(term, "claude"));
  x.dispose();
  for (const text of ["", "/model", "/tmp/file.png", "@file", "!ls", "#note", "$skill", "?", ":q", "hello\x1b[201~", "a".repeat(32001)]) {
    assert.ok(!startsSharedDraft(text), text.slice(0, 20));
  }
  for (const text of ["Hi", "Tell me about\nthe options", "¿Qué?", "你好", "🎉"]) assert.ok(startsSharedDraft(text));
}
test().then(() => console.log("shared terminal draft: ok"));

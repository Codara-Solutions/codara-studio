#!/usr/bin/env node
"use strict";

// Chat driving a CLI's own prompt and menus. The fake CLI below draws screens
// recorded from Claude Code 2.1.358 and Codex 0.169.0 and copies how they
// behave: Claude Code attaches an image some time after its path was pasted,
// and Enter sends whatever the prompt holds at that moment.

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const esbuild = require("esbuild");

const root = path.join(__dirname, "..");
const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "studio-pane-native-")));
process.env.TMPDIR = temp;
// The waits under test are seconds long. The CLI runs on the same clock.
const SPEED = 20;
const quick = (fn, ms, ...args) => setTimeout(fn, ms / SPEED, ...args);
let COLS = 100;
const ROWS = 30;
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64");
const ESC = "\x1b", ENTER = "\r", CLEAR = "\x15";
const paste = text => ESC + "[200~" + text + ESC + "[201~";

let cli;
let codexScreen = null;
const state = {};
const mocks = {
  "./pty-manager": {
    readTailChunks: () => [Buffer.from(cli.painted)],
    tap: (_, listener) => { cli.taps.add(listener); return () => cli.taps.delete(listener); },
    sessionDimensions: () => ({ cols: COLS, rows: ROWS }),
    inputRevision: () => cli.revision,
    write: (_, data) => { cli.revision++; cli.keys.push(data); cli.input(data); },
    hibernationSessionInfo: () => ({ generationId: "g", pid: 10, createdAt: 10, remote: false }),
    onExit: () => () => {},
  },
  "./terminal-agent-notify": {
    codexRewindScreen: () => codexScreen, COMPOSER_ECHO_MS: 1_000,
    terminalAgentHibernationEvidence: () => state, terminalAgentSessionLive: () => state,
    noteTerminalUserInput: (_, data) => { cli.noted.push(data); state.lastComposerEditAt = data.endsWith(ENTER) ? 0 : 30; },
    noteComposerEmptied: () => { state.lastComposerEditAt = 0; },
    prepareTerminalAgentComposer: async () => {},
  },
  "./pane-chat-discovery": { paneChatCommandCollision: async () => false },
  "./agent-session-registry": { latestSessionStart: () => null },
  "./agent-session-store": {}, "./codex-session-tracker": {}, "./antigravity-presence": {},
  "./terminal-foreground": { foregroundProcessGroup: async () => 20 },
  "./owned-process-tree": {
    descendantProcessesWithCommands: async () => {
      // Output that lands between Chat's process check and its last look at the screen.
      if (cli?.noisy && cli.probes++ % 2) cli.paint();
      return [{ parentPid: 10, pid: 20, startedAt: "now", command: state.runtime }];
    },
  },
  "./session-search/service": {}, "./pi-session-tracker": {}, "./session-inbox-live": {}, "./antigravity-usage": {},
  "./orchestration/grok-sessions": {},
};
const { outputFiles } = esbuild.buildSync({
  stdin: {
    contents: 'export * from "./pane-chat"; export * from "./codex-terminal-screen"; export * from "../shared/pane-chat-commands"; export * from "../shared/terminal-text";',
    resolveDir: path.join(root, "src/main"),
  },
  write: false, platform: "node", format: "cjs", bundle: true, external: [...Object.keys(mocks), "@xterm/headless"],
  supported: { "dynamic-import": false }, alias: { "@shared": path.join(root, "src/shared") },
});
const compiled = { exports: {} };
new Function("module", "require", "process", "setTimeout", outputFiles[0].text)(
  compiled, name => mocks[name] ?? require(name), { ...process, platform: "darwin" }, quick,
);
const { actOnPaneChat, readPaneChat, handlePaneChatModels, togglePaneChatFastMode, CodexTerminalScreen, isDeviceReply,
  paneChatDelivery } = compiled.exports;

const PICKER_FOOTER = "  ↑/↓ to navigate · s to use this session only · enter to save · esc to cancel";

class FakeCli {
  constructor(options) {
    Object.assign(this, { decode: () => 0, firstImage: 1, attaches: () => true, rows: [], fast: false, offersFast: true }, options);
    Object.assign(this, { taps: new Set(), keys: [], noted: [], sent: [], revision: 0, box: "", images: 0, log: [], menu: null, painted: "", held: [], probes: 0 });
    this.paint();
  }

  paint() {
    const lines = Array(ROWS).fill("");
    this.log.forEach((line, i) => { lines[i + 5] = line; });
    let cursor;
    // Outside the alternate screen a CLI ends wherever its output does.
    const end = ROWS - (this.inline ? 8 : 0);
    const bottom = (rows, at) => rows.forEach((row, i) => { lines[end - at + i] = row; });
    if (this.menu) {
      bottom(this.menu.rows, this.menu.rows.length);
      cursor = [end - this.menu.rows.length + this.menu.cursor + 1, 3];
    } else if (this.runtime === "claude") {
      // The caret is drawn over the placeholder's first letter.
      const rows = (this.box || this.placeholder && ESC + "[7mT" + ESC + "[27m" + ESC + "[2mry \"write a test\"" + ESC + "[0m" || " ").split("\n").map((row, i) => (i ? "  " : "❯ ") + row);
      bottom(["─".repeat(COLS), ...rows, "─".repeat(COLS), this.pasting ? "  Pasting…" : "  ⏵⏵ auto mode on (shift+tab to cycle)"], rows.length + 3);
      cursor = [end - 2, 3];
    } else {
      const fill = text => ESC + "[48;2;45;45;45m" + text.padEnd(COLS) + ESC + "[0m";
      const hint = this.box === "/fast" && this.offersFast ? "› /fast  2x speed, increased usage" : "";
      const text = this.box ? fill("› " + this.box) : ESC + "[48;2;45;45;45m› " + ESC + "[2m" + "Ask Codex to do anything".padEnd(COLS - 2) + ESC + "[0m";
      bottom([hint, fill(""), text, fill(""), "  GPT-6-Luna medium" + (this.fast ? " Fast" : "") + " · ~/work",
        this.box ? "  tab to queue message" : "  ← for agents · ? for shortcuts"], 6);
      cursor = [end - 3, 3];
    }
    this.painted = ESC + (this.inline ? "[?1049l" : "[?1049h") + ESC + "[2J" + lines.map((line, i) => line && ESC + "[" + (i + 1) + ";1H" + line).join("") +
      ESC + "[" + cursor.join(";") + "H";
    for (const tap of this.taps) tap(Buffer.from(this.painted));
    codexScreen?.write(this.painted);
  }

  later(ms, change) { quick(() => { if (cli === this) { change(); this.paint(); } }, ms); }

  input(data) {
    if (this.stall) {
      this.held.push(data);
      if (this.held.length === 1) this.later(this.stall, () => {
        this.stall = 0;
        for (const key of this.held.splice(0)) this.input(key);
      });
      return;
    }
    if (this.menu) return this.menu.key(data);
    for (const [key] of data.matchAll(/\x1b\[200~[\s\S]*?\x1b\[201~|\r|\x15|\x1b/g)) {
      if (key === ENTER) this.submit();
      else if (key === CLEAR) this.later(5, () => { this.box = ""; });
      else if (key !== ESC) this.pasted(key.slice(6, -6));
    }
  }

  pasted(text) {
    if (this.slowPaste) return this.later(this.slowPaste, () => { this.box += text; });
    if (!/codara-chat-[^/]+\/\d+\.png$/.test(text)) {
      this.box += text.split("\n").length > 3 ? "[Pasted text #9 +" + text.split("\n").length + " lines]" : text;
      this.body = text;
      return this.paint();
    }
    const index = this.images++;
    this.pasting = true;
    this.paint();
    this.later(this.decode(index), () => {
      this.pasting = false;
      if (!this.attaches(index)) return this.box += text;
      const label = "[Image #" + (index + this.firstImage) + "]";
      this.attached = [...this.attached ?? [], { label, file: fs.readFileSync(text) }];
      this.box += label + " ";
    });
  }

  submit() {
    if (this.box === "/model") this.later(this.slow ?? 0, () => { this.box = ""; this.open(); });
    else if (this.box === "/fast") {
      this.fast = !this.fast;
      this.log.push("• Service tier set to " + (this.fast ? "priority" : "default"));
      this.box = "";
    } else {
      this.sent.push({ box: this.box, body: this.body, images: (this.attached ?? []).filter(image => this.box.includes(image.label)) });
      Object.assign(this, { box: "", attached: [], body: undefined });
    }
    this.paint();
  }
}

async function startCli(runtime, options) {
  Object.assign(state, { runtime, state: "idle", attached: true, lastOutputAt: 25, lastSubmitAt: 12, lastUserInputAt: 12, lastComposerEditAt: 0 });
  codexScreen?.dispose();
  codexScreen = runtime === "codex" ? new CodexTerminalScreen(COLS, ROWS) : null;
  cli = new FakeCli({ runtime, ...options });
  await codexScreen?.settled();
  const pane = { paneId: "native-" + ++startCli.count, runtime, sessionId: null };
  const target = { ...pane, identity: (await readPaneChat(pane)).identity };
  return { target, act: action => actOnPaneChat({ ...target, ...action }), read: () => readPaneChat(pane) };
}
startCli.count = 0;
const start = startCli;
const staged = () => fs.readdirSync(temp).filter(name => name.startsWith("codara-chat-"));

async function checkImages(runtime, look = {}) {
  const start = (name, options) => startCli(name, { ...look, ...options });
  const text = "Compare [Image #1]\nwith [Image #2]\nand [Image #3]\nplease";
  const imageOffsets = [1, 2, 3].map(i => text.indexOf("[Image #" + i));
  // Each file differs, and the first decodes slowest.
  const images = [1, 2, 3].map(n => new Uint8Array(Buffer.concat([PNG, Buffer.from([n])])));
  const send = { kind: "send", text, images, imageOffsets };
  let { act, read } = await start(runtime, { decode: i => 900 - i * 300, firstImage: 3 });
  assert.equal(await act(send), null);
  assert.equal(cli.sent.length, 1, "one message");
  assert.deepEqual(cli.sent[0].images.map(image => image.file.at(-1)), [1, 2, 3], runtime + " sends every image, in order");
  assert.equal(cli.sent[0].body, "Compare [Image #3]\nwith [Image #4]\nand [Image #5]\nplease",
    "the text is one block and refers to the CLI's own image numbers");
  assert.equal(cli.box, "", "nothing stays behind in the prompt");
  assert.equal(cli.keys.length, 4);
  assert.ok(cli.keys.slice(0, 3).every(key => !key.includes(ENTER)), "no Enter while an image is still loading");
  assert.equal(cli.noted.at(-1), paste(text) + ENTER);
  assert.ok(cli.noted.every(note => !note.includes("codara-chat-")), "a path would be taken for a slash command");
  assert.equal((await read()).refusal, null);

  ({ act, read } = await start(runtime, {}));
  assert.equal(await act({ ...send, text: "[Image #1] what is this?", images: [images[0]], imageOffsets: [0] }), null);
  assert.equal(cli.sent[0].body, "what is this?", "a leading marker is the attachment itself");
  assert.equal(await act({ ...send, text: "[Image #1]", images: [images[0]], imageOffsets: [0] }), null);
  assert.equal(cli.sent[1].images.length, 1);
  assert.equal(cli.keys.at(-1), ENTER);

  // The second image is refused: nothing is sent and the prompt is cleaned up.
  ({ act, read } = await start(runtime, { attaches: i => i !== 1 }));
  const before = staged().length;
  assert.match(await act(send), /nothing was sent.*still here/);
  assert.deepEqual([cli.sent, cli.box], [[], ""]);
  assert.equal(staged().length, before, "the private copies are removed");
  assert.equal((await read()).refusal, null, "Chat can send again at once");

  // An image that never attaches ends the same way.
  ({ act, read } = await start(runtime, { decode: () => 60_000 }));
  assert.match(await act(send), /nothing was sent/);
  assert.deepEqual(cli.sent, []);

  // A key typed in Terminal meanwhile takes the prompt back.
  ({ act, read } = await start(runtime, { decode: () => { quick(() => { cli.revision++; }, 60); return 200; } }));
  assert.match(await act(send), /nothing was sent/);
  assert.deepEqual(cli.sent, []);
  assert.ok(cli.keys.every(key => !key.includes(ENTER)));
  assert.match((await read()).refusal, /Terminal/, "the user's prompt is not cleared for them");

  // Chips an older build left behind must not go out with the next message.
  ({ act, read } = await start(runtime, { box: "" }));
  cli.box = "/tmp/codara-chat-Ab12/1.png";
  cli.paint();
  assert.match(await act({ kind: "send", text: "next" }), /holds images/, "a path that never became an image");
  cli.box = "[Image #3] [Image #4] ";
  cli.paint();
  for (const action of [{ kind: "send", text: "next" }, send]) {
    assert.match(await act(action), /holds images/);
    assert.deepEqual(cli.keys, []);
    assert.match((await read()).refusal, /holds images/);
  }
  cli.box = "";
  cli.paint();
  assert.equal((await read()).refusal, null, "clearing the prompt in Terminal releases Chat");
  assert.equal(await act({ kind: "send", text: "next" }), null);
}

const claudeRows = [
  ["Default (recommended)", "Sonnet 5.6 · Most efficient for simpler tasks"],
  ["Sonnet", "Sonnet 5.6 · Most efficient for simpler tasks"],
  ["Fable", "Fable 5.2 · For your toughest challenges"],
  ["Opus", "Opus 5.6 · For complex work and everyday tasks"],
  ["Haiku", "Haiku 5.5 · Fastest for quick answers"],
];

function claudePicker({ rows = claudeRows, current = 3, cached = false, notice = "", footer = PICKER_FOOTER, stuck = false } = {}) {
  let at = current;
  return function open() {
    const show = () => {
      this.menu = {
        rows: ["▔".repeat(COLS - notice.length) + notice, "  Select model", "  Your pick is the default for new sessions. For other models, use --model.", "",
          ...rows.map(([label, about], i) => "  " + (i === at ? "❯ " : "  ") + (i + 1) + ". " + (label + (i === current ? " ✔" : "")).padEnd(25) + " " + about),
          "", ...(rows[at][0] === "Haiku" ? [] : ["  ◐ Medium effort (default) ←/→ to adjust"]), "", footer],
        cursor: 4 + at,
        key: data => {
          if (data === ESC && !stuck) this.menu = null;
          const steps = data.match(/\x1b\[[AB]/g) ?? [];
          for (const step of steps) at += step.endsWith("B") ? 1 : -1;
          if (steps.length) show();
          if (data === "s") {
            const name = / {0,}((?:Opus|Sonnet|Fable|Haiku) [\d.]+)/.exec(rows[at][1])?.[1] ?? rows[at][0];
            const done = () => { this.menu = null; this.log = ["❯ /model", "  ⎿  Set model to " + name + " for this session only"]; };
            if (!cached) done();
            else this.menu = {
              rows: ["▔".repeat(COLS), "  Switch model?", "  Your next response will be slower and use more tokens", "",
                "  This conversation is cached for the current model. Switching to " + name + " means the full history gets", "  re-read.", "",
                "  ❯ 1. Yes, switch to " + name, "    2. No, go back", "", "  enter to confirm · esc to cancel"],
              cursor: 7,
              key: answer => {
                if (answer === ENTER) done();
                else if (answer === ESC) this.menu = null;
                this.paint();
              },
            };
          }
          assert.notEqual(data, ENTER, "Enter in the picker would save a new default");
          this.paint();
        },
      };
    };
    show();
  };
}

async function checkModels() {
  const pinned = [...claudeRows, ["Opus 5.5", "Newer version available · select Opus for Opus 5.6"]];
  const plan = [...claudeRows, ["Opus Plan Mode", "Use Opus in plan mode, Sonnet otherwise"]];
  for (const [name, options, current, choice, label] of [
    ["the plain list", {}, "opus", "haiku", "Haiku 5.5"],
    ["from a model without effort", { current: 4 }, "haiku", "opus", "Opus 5.6"],
    ["a cached conversation", { cached: true }, "opus", "haiku", "Haiku 5.5"],
    ["a pinned older version", { rows: pinned, current: 5 }, "opus-5.5", "opus", "Opus 5.6"],
    ["switching to a pinned version", { rows: pinned, cached: true }, "opus", "opus-5.5", "Opus 5.5"],
    ["Opus Plan Mode", { rows: plan, current: 5 }, "opus-plan-mode", "sonnet", "Sonnet 5.6"],
    ["a notice over the picker's rule", { notice: " ctrl+y to paste deleted text ▔" }, "opus", "fable", "Fable 5.2"],
    ["a slow machine", { slow: 4_000 }, "opus", "haiku", "Haiku 5.5"],
  ]) {
    const { target, act, read } = await start("claude", { slow: options.slow });
    cli.open = claudePicker(options);
    const list = await handlePaneChatModels(target);
    assert.equal(list.refusal, null, name);
    assert.equal(list.model, current, name);
    assert.equal(cli.menu, null, name + ": listing closes the picker");
    const applied = await handlePaneChatModels(target, { ...target, model: choice });
    assert.deepEqual([applied.refusal, applied.model], [null, label], name);
    assert.equal(cli.menu, null, name + ": no menu is left open");
    assert.equal((await read()).refusal, null);
    assert.equal(await act({ kind: "send", text: "hello" }), null, name + ": Send works right after");
  }

  // A picker this version cannot parse is closed again, not left to the user.
  let { target, act, read } = await start("claude");
  cli.open = claudePicker({ footer: "  j/k to move · esc to cancel" });
  assert.ok((await handlePaneChatModels(target)).refusal);
  assert.equal(cli.menu, null);
  assert.equal((await read()).refusal, null);
  assert.equal(await act({ kind: "send", text: "hello" }), null);

  // One that will not close holds Send, offers a way out and lets go by itself.
  ({ target, act, read } = await start("claude"));
  cli.open = claudePicker({ footer: "  j/k to move · esc to cancel", stuck: true });
  assert.match((await handlePaneChatModels(target)).refusal, /menu may still be open/);
  assert.equal(cli.keys.filter(key => key === ESC).length, 1, "an unchanged menu gets one Esc");
  let snapshot = await read();
  assert.deepEqual([snapshot.menu, snapshot.refusal], [true, "A menu is open in Terminal."]);
  assert.ok(await act({ kind: "send", text: "hello" }));
  assert.deepEqual(cli.sent, []);
  // Switching to Terminal can resize the pane before the menu is left.
  COLS = 120;
  cli.menu = null;
  cli.paint();
  snapshot = await read();
  COLS = 100;
  assert.deepEqual([snapshot.menu, snapshot.refusal], [undefined, null], "finishing in Terminal needs no confirmation");

  // The CLI reads /model only after Studio gave up on its picker.
  for (const options of [{ stall: 14_000 }, { slow: 14_000 }]) {
    ({ target, act, read } = await start("claude", options));
    cli.open = claudePicker();
    const opened = paste("/model") + ENTER;
    assert.match((await handlePaneChatModels(target)).refusal, /hasn’t opened its menu yet/);
    assert.equal(cli.menu, null, "not drawn yet");
    assert.equal((await read()).menu, true, "an unchanged prompt does not release Chat");
    assert.equal(await act({ kind: "send", text: "hello" }), "A menu is open in Terminal.");
    assert.match(await act({ kind: "close-menu" }), /hasn’t opened its menu yet/);
    assert.ok(await act({ kind: "send", text: "hello" }));
    assert.deepEqual(cli.keys, [opened]);
    while (!cli.menu) await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal((await read()).menu, true);
    assert.equal(await act({ kind: "close-menu" }), null);
    assert.deepEqual([cli.keys, cli.menu], [[opened, ESC], null]);
    assert.equal((await read()).refusal, null);
    assert.equal(await act({ kind: "send", text: "hello" }), null);
    assert.equal(cli.sent[0].body, "hello");
  }

  // One drawn a little late is still closed, and a key in Terminal ends the wait for one.
  ({ target, act, read } = await start("claude", { stall: 7_000 }));
  cli.open = claudePicker();
  assert.ok((await handlePaneChatModels(target)).refusal);
  assert.deepEqual([cli.keys, cli.menu], [[paste("/model") + ENTER, ESC], null]);
  assert.equal((await read()).refusal, null);
  ({ target, act, read } = await start("claude", { stall: 60_000 }));
  assert.ok((await handlePaneChatModels(target)).refusal);
  assert.ok((await read()).refusal);
  cli.revision++;
  assert.equal((await read()).refusal, null);

  // A menu the user opened in Terminal must not receive a message.
  ({ target, act, read } = await start("claude"));
  claudePicker().call(cli);
  cli.paint();
  assert.equal(await act({ kind: "send", text: "hello" }), "A menu is open in Terminal.");
  assert.deepEqual(cli.keys, []);
  assert.equal((await read()).menu, true);
  assert.equal(await act({ kind: "close-menu" }), null);
  assert.deepEqual(cli.keys, [ESC]);
  assert.equal((await read()).refusal, null);
  assert.equal(await act({ kind: "send", text: "hello" }), null);
  assert.equal(cli.sent[0].body, "hello");

  // A key typed just now may not be drawn: an empty-looking prompt is no proof.
  ({ act, read } = await start("claude"));
  claudePicker().call(cli);
  cli.paint();
  assert.ok(await act({ kind: "send", text: "hello" }));
  cli.menu = null;
  cli.paint();
  Object.assign(state, { lastUserInputAt: Date.now(), lastComposerEditAt: Date.now() });
  await read();
  assert.ok(state.lastComposerEditAt, "the fresh edit is not taken for cleared");
  state.lastUserInputAt = 12;
  assert.equal((await read()).refusal, null);

  // Esc closes a menu that covered a draft, and the draft stays the user's.
  ({ act, read } = await start("claude"));
  cli.box = "half a thought";
  claudePicker().call(cli);
  cli.paint();
  assert.ok(await act({ kind: "send", text: "hello" }));
  assert.equal(await act({ kind: "close-menu" }), null);
  assert.deepEqual(cli.keys, [ESC]);
  assert.match(await act({ kind: "send", text: "hello" }), /may be a draft/);
  assert.deepEqual([cli.keys, cli.box], [[ESC], "half a thought"]);

  for (const reply of [ESC + "[I", ESC + "[O", ESC + "[?1;2c", ESC + "[12;3R", ESC + "]11;rgb:1e1e/1e1e/1e1e" + ESC + "\\"]) {
    assert.ok(isDeviceReply(reply), "a focus change or query reply is not the user taking over: " + JSON.stringify(reply));
  }
  for (const key of ["a", ENTER, ESC, ESC + "[A", ESC + "[<0;5;5M", paste("x")]) assert.ok(!isDeviceReply(key), JSON.stringify(key));
}

async function checkFast() {
  assert.equal(paneChatDelivery("codex", "/fast"), "command");
  assert.equal(paneChatDelivery("codex", "/fast on"), "prefill", "Codex 0.169 sends /fast with arguments to the model");
  let { target, act, read } = await start("codex");
  assert.deepEqual(await togglePaneChatFastMode(target), { fast: true, refusal: null });
  assert.deepEqual(await togglePaneChatFastMode(target), { fast: false, refusal: null });
  assert.deepEqual(cli.keys, [paste("/fast"), ENTER, paste("/fast"), ENTER]);
  assert.deepEqual(cli.sent, []);
  assert.equal((await read()).refusal, null);
  assert.equal(await act({ kind: "send", text: "hello" }), null);

  ({ target, act, read } = await start("codex", { offersFast: false }));
  assert.match((await togglePaneChatFastMode(target)).refusal, /isn’t available/);
  assert.deepEqual(cli.keys, [paste("/fast"), CLEAR], "never Enter a command Codex does not offer");
  assert.equal(cli.box, "");
  state.state = "working";
  assert.ok((await togglePaneChatFastMode(target)).refusal);
  assert.equal(cli.keys.length, 2);
  assert.ok((await togglePaneChatFastMode({ ...target, runtime: "claude" })).refusal);

  // Codex draws the paste only after Studio gave up on it.
  ({ target, act, read } = await start("codex", { slowPaste: 8_000 }));
  assert.match((await togglePaneChatFastMode(target)).refusal, /Clear “\/fast”/);
  assert.equal(cli.box, "", "not drawn yet");
  assert.match((await read()).refusal, /may be a draft/, "an empty prompt does not release Chat before the paste lands");
  assert.match(await act({ kind: "send", text: "hello" }), /may be a draft/);
  await new Promise(resolve => setTimeout(resolve, 8_000 / SPEED));
  assert.equal(cli.box, "/fast");
  await codexScreen.settled();
  assert.match((await read()).refusal, /may be a draft/);
  assert.match(await act({ kind: "send", text: "hello" }), /may be a draft/);
  assert.deepEqual([cli.keys, cli.sent], [[paste("/fast")], []]);
  Object.assign(cli, { box: "", slowPaste: 0 });
  cli.paint();
  assert.equal((await read()).refusal, null, "clearing it in Terminal releases Chat");
  assert.equal(await act({ kind: "send", text: "hello" }), null);
  assert.equal(cli.sent[0].body, "hello");

  // Text no key accounts for is on screen all the same.
  ({ act } = await start("codex"));
  cli.box = "/fast";
  cli.paint();
  await codexScreen.settled();
  assert.match(await act({ kind: "send", text: "hello" }), /may be a draft/);
  assert.deepEqual(cli.keys, []);
}

(async () => {
  try {
    await checkImages("claude");
    await checkImages("claude", { placeholder: true });
    await checkImages("codex");
    await checkImages("codex", { inline: true });
    await checkImages("claude", { noisy: true });
    await checkImages("codex", { noisy: true });
    console.log("images reach the prompt before Enter, in order, or nothing is sent");
    await checkModels();
    console.log("models: every picker is completed or closed, and Send recovers");
    await checkFast();
    console.log("/fast runs in Codex from Chat");
  } finally {
    codexScreen?.dispose();
    fs.rmSync(temp, { recursive: true, force: true });
  }
})().then(() => process.exit(0), error => { console.error(error); process.exit(1); });

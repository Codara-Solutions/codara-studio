#!/usr/bin/env node
// test-runner: heavy
// The parts of the snappiness benchmark (scripts/bench-snappy/) that run
// without the app: the chat feed against the renderer's own merge, the isolated
// environment, the fixture, the t3code sandbox's host side (with a stand-in for
// bwrap), the tab-switch check in Chromium, failed streams and the summary. The flows themselves boot the app and are run by
// hand (scripts/bench-snappy/run.mjs).

import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "@playwright/test";
import esbuild from "esbuild";
import { AGENT_WORKING, fakeAgentSource, streamChunks } from "./bench-snappy/fixtures.mjs";
import { clickAndPaint, cpuOver, finishLaunch, measureScroll, measureStream, pixelTimings, summarize } from "./bench-snappy/lib.mjs";
import { disposeFixture, launchEnv, prepare, terminalOnScreen } from "./bench-snappy/studio.mjs";
import { markdownTable, summarizeRuns } from "./bench-snappy/summarize.mjs";

// A single changed frame after two sends must not count for both keys.
const timings = pixelTimings([{ ts: 0, text: "aaa" }, { ts: 240, text: "bbb" }], [100, 200], (frame) => Buffer.from(frame.text), 0);
assert.deepEqual(timings.raw, [40]);
assert.equal(timings.pixelMissed, 1);

const require = createRequire(import.meta.url);
const { createChatFeed } = require("./bench-snappy/chat-feed.cjs");
const { outputFiles } = esbuild.buildSync({
  entryPoints: [fileURLToPath(new URL("../src/shared/pane-chat.ts", import.meta.url))],
  bundle: true, format: "cjs", platform: "node", write: false,
});
const compiled = { exports: {} };
new Function("module", "exports", outputFiles[0].text)(compiled, compiled.exports);
const { mergePaneChat } = compiled.exports;

// Polling the feed the way Chat does always ends with the feed's live tail.
{
  const feed = createChatFeed();
  const history = Array.from({ length: 60 }, (_, i) => [{ role: "user", text: `q${i}` }, { role: "assistant", text: `a${i}` }]).flat();
  feed.replace(history);
  let shown = null;
  const poll = () => {
    const delta = feed.read({ revision: shown?.revision, incremental: true });
    shown = mergePaneChat(shown, delta);
    return delta;
  };
  assert.equal(poll().messages.length, 24);
  assert.deepEqual(shown.messages, history.slice(-24));
  assert.equal(poll().messages.length, 0, "an unchanged transcript sends nothing");
  const before = shown;
  poll();
  assert.equal(shown, before, "and keeps the same snapshot, so Chat does not render");

  feed.append({ role: "user", text: "stream" });
  feed.setState("working");
  for (let i = 0; i < 30; i += 1) {
    feed.append({ role: "assistant", text: `s${i}` });
    if (i % 2) assert.equal(poll().messages.length, i === 1 ? 3 : 2, "only new messages cross IPC");
  }
  assert.equal(shown.messages[0].text, "stream", "a page starts at the prompt of a long turn");
  assert.equal(shown.messages.length, 31);
  assert.equal(shown.state, "working");

  // Earlier pages walk back to the first message without gaps.
  const seen = [...shown.messages];
  let before2 = shown.earlier;
  while (before2) {
    const page = feed.read({ revision: shown.revision, before: before2 });
    seen.unshift(...page.messages);
    before2 = page.earlier;
  }
  assert.deepEqual(seen.map((m) => m.text), [...history.map((m) => m.text), "stream", ...Array.from({ length: 30 }, (_, i) => `s${i}`)]);
  assert.deepEqual(feed.read({ revision: -1, before: 10 }).messages, [], "a cursor from another revision is refused");
}

// The app gets nothing from the caller's environment except the display.
{
  process.env.FAKE_BENCH_SECRET = "leak";
  const fixture = prepare();
  try {
    const env = launchEnv(fixture);
    assert.equal(env.FAKE_BENCH_SECRET, undefined);
    assert.equal(env.PATH, `${fixture.bin}:/usr/bin:/bin`);
    for (const key of ["HOME", "CODARA_HOME_DIR", "SPARK_HOME_DIR", "SPARK_USER_DATA_DIR", "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME"]) {
      assert.ok(env[key].startsWith(fixture.root), `${key} stays in the fixture`);
    }
    const [first, second] = fixture.workspaces;
    assert.ok(statSync(`${first.cwd}/big.ts`).size >= 2_000_000);
    assert.ok(existsSync(`${first.cwd}/many/file-2999.ts`));
    assert.ok(!existsSync(`${second.cwd}/many`));
    assert.equal(readFileSync(`${fixture.bin}/claude`, "utf8"), fakeAgentSource());
  } finally {
    disposeFixture(fixture);
    delete process.env.FAKE_BENCH_SECRET;
  }
  assert.ok(!existsSync(fixture.root));
  assert.ok(fakeAgentSource().includes(`process.argv.includes("${AGENT_WORKING}")`));
}

{
  const { text, chunks } = streamChunks(24_000);
  assert.equal(chunks.join(""), text);
  assert.ok(text.length >= 24_000);
  assert.deepEqual(summarize([3, NaN, 1, 2]), { n: 3, min: 1, median: 2, p95: 3, max: 3, mean: 2 });
}

// The pinned browser, or any headless shell already in Playwright's cache.
async function launchChromium() {
  try {
    return await chromium.launch();
  } catch (error) {
    const cache = join(homedir(), process.platform === "darwin" ? "Library/Caches/ms-playwright" : ".cache/ms-playwright");
    const shells = (existsSync(cache) ? readdirSync(cache) : []).flatMap((dir) =>
      ["mac-arm64", "mac-x64", "linux64"].map((os) => join(cache, dir, `chrome-headless-shell-${os}`, "chrome-headless-shell")).filter(existsSync));
    if (!shells.length) throw error;
    return chromium.launch({ executablePath: shells.sort().at(-1) });
  }
}

const run = (round, raw, extra = {}) => ({
  app: "studio", round, version: { outSha256: "a" }, before: { at: "t", load1: 1, memAvailableMb: 9000 }, flows: { workspaceSwitch: { raw } }, ...extra,
});
const rowOf = (result, name) => result.rows.find((row) => row.name.startsWith(name)).studio;

// Samples are pooled, the range is over round medians, and busy rounds and
// failed flows never count.
{
  const busy = run(2, [900, 900, 900], { before: { at: "t", load1: 20, memAvailableMb: 9000 } });
  const failed = run(3, undefined, { flows: { workspaceSwitch: { error: "missing" }, chatStream: { error: "boom" } } });
  const result = summarizeRuns([run(0, [10, 20, 30]), run(1, [40, 50, 60]), busy, failed]);
  assert.deepEqual(rowOf(result, "Workspace/thread switch"), { median: 35, p95: 57.5, n: 6, rounds: 2, roundMin: 20, roundMax: 50 });
  assert.equal(result.accepted, 3);
  assert.deepEqual(result.dropped.map((r) => r.round), [2]);
  assert.deepEqual(result.errors.map((e) => e.flow), ["workspaceSwitch", "chatStream"]);
  assert.equal(rowOf(result, "Renderer CPU, 30-40 s"), null, "a flow that did not run is missing, not 0%");
  assert.match(markdownTable(result), /\| Switch \| Workspace\/thread switch, click to painted \(ms\) \| 35 \(20 to 50\) \| 57\.5 \| 6 \|/);
  assert.throws(() => summarizeRuns([run(0, [1]), run(1, [1], { version: { outSha256: "b" } })]), /2 different builds/);
}

// A stream flow that fails stops its sender and waits for it before the error
// leaves, and the sender's own rejection is never unhandled.
{
  const unhandled = [];
  const onUnhandled = (reason) => unhandled.push(reason);
  process.on("unhandledRejection", onUnhandled);
  let recording = false;
  const page = {
    async evaluate(fn) {
      const source = fn.toString();
      if (source.includes("__bench.start")) recording = true;
      else if (source.includes("__bench.stop")) recording = false;
      else return false;
    },
  };
  const options = { chunks: ["a"], head: "head", tail: "tail", deltasPerSecond: 150 };
  let settled = false;
  let release;
  const pending = new Promise((resolve) => (release = resolve));
  const abandoned = measureStream({ page, pid: process.pid }, {
    ...options,
    send: async () => {
      await pending;
      settled = true;
      throw new Error("the app closed");
    },
    stop: async () => void setTimeout(release, 50),
  });
  const early = measureStream({ page, pid: process.pid }, { ...options, send: async () => { throw new Error("no such button"); }, stop: async () => {} });
  const outcomes = await Promise.allSettled([abandoned.catch((error) => ({ message: error.message, settled })), early]);
  assert.deepEqual(outcomes[0].value, { message: "the streamed reply is not on screen", settled: true });
  assert.equal(outcomes[1].status, "rejected");
  await new Promise((resolve) => setImmediate(resolve));
  process.off("unhandledRejection", onUnhandled);
  assert.deepEqual(unhandled, []);

  await assert.rejects(measureScroll({ ...page, mouse: { move: async () => {} } }, 0, 0, async () => { throw new Error("gone"); }), /gone/);
  assert.equal(recording, false, "a failed action does not leave its recorder running");

  let closed = false;
  await assert.rejects(finishLaunch({ firstWindow: async () => { throw new Error("no window"); }, close: async () => void (closed = true) }, 0, () => true), /no window/);
  assert.ok(closed, "an app that never became usable is closed");
}

{
  const feed = createChatFeed();
  const streaming = feed.stream("q", ["one", "two", "three"], 30);
  setTimeout(() => feed.stopStream(), 150);
  await streaming;
  const { messages, state } = feed.read({});
  assert.deepEqual(messages.map((m) => m.text), ["q", "one"], "a stopped stream adds nothing more");
  assert.equal(state, "idle");
  await feed.stream("q2", ["four"], 1000);
  assert.equal(feed.read({}).messages.at(-1).text, "four");
}

// A process that starts inside the CPU window counts. The sampler reads /proc,
// which only Linux has.
if (process.platform === "linux") {
  const measuring = cpuOver(process.pid, 1_000);
  const child = spawn("/bin/sh", ["-c", "while :; do :; done"], { stdio: "ignore" });
  try {
    const { byKind } = await measuring;
    assert.ok(Object.entries(byKind).some(([kind, pct]) => /sh$/.test(kind) && pct > 5), JSON.stringify(byKind));
  } finally {
    child.kill("SIGKILL");
  }
}

// The switch back to the terminal ends when that terminal is really on screen,
// not while it, or the chat tab's own terminal, is mounted but hidden.
{
  const browser = await launchChromium();
  try {
    const page = await browser.newPage();
    const pane = (id, hidden) => `<div class="codara-terminal-session" data-pane-id="${id}" style="position:absolute;inset:0;${hidden}"><div class="xterm-screen" style="width:600px;height:300px"></div></div>`;
    const HIDDEN = "visibility:hidden;transform:translateX(-100000px)";
    await page.setContent(`<button>terminal</button>${pane("chat", HIDDEN)}${pane("shell", HIDDEN)}`);
    assert.equal(await page.evaluate(terminalOnScreen, "shell"), false);
    await page.evaluate(() => {
      const show = (id) => (document.querySelector(`[data-pane-id="${id}"]`).style.cssText = "position:absolute;inset:0");
      document.querySelector("button").onclick = () => {
        show("chat");
        setTimeout(() => show("shell"), 300);
      };
    });
    const ms = await clickAndPaint(page, "button", terminalOnScreen, "shell");
    assert.ok(ms >= 295, `a switch that takes 300 ms measured ${ms} ms`);
    await page.evaluate(() => (document.querySelector('[data-pane-id="shell"]').style.transform = "translateX(-100000px)"));
    assert.equal(await page.evaluate(terminalOnScreen, "shell"), false, "moved off the viewport");
  } finally {
    await browser.close();
  }
}

// t3code's side: once its folder exists, the host runs no git on it, gives the
// sandbox no way to write where the host writes, and follows no planted link.
if (process.platform === "linux") {
  const root = mkdtempSync(join(tmpdir(), "bench-t3code-"));
  const [stubs, T, victim] = ["stubs", "t3", "victim"].map((name) => join(root, name));
  const log = join(root, "log");
  const saved = { PATH: process.env.PATH, T3CODE_BENCH_DIR: process.env.T3CODE_BENCH_DIR };
  try {
    for (const dir of [stubs, victim, join(T, "node/bin"), join(T, "repo/.git")]) mkdirSync(dir, { recursive: true });
    writeFileSync(join(T, "node/bin/node"), "", { mode: 0o755 });
    writeFileSync(join(T, "repo/package.json"), '  "packageManager": "pnpm@9.0.0"\n');
    writeFileSync(log, "");
    // Records its arguments and answers for the commands whose output is read.
    writeFileSync(join(stubs, "bwrap"), `#!/bin/sh\nprintf 'sandbox %s\\n' "$*" >> "${log}"\ncase "$*" in *rev-parse*) echo abc123;; *packageManager*) echo 9.0.0;; esac\n`, { mode: 0o755 });
    for (const name of ["git", "curl", "npm", "pnpm"]) writeFileSync(join(stubs, name), `#!/bin/sh\necho "host ${name} $*" >> "${log}"\n`, { mode: 0o755 });
    process.env.PATH = `${stubs}:/usr/bin:/bin`;
    process.env.T3CODE_BENCH_DIR = T;

    // What an earlier build could have planted.
    mkdirSync(join(T, "home/bin"), { recursive: true });
    writeFileSync(join(victim, "keep"), "mine");
    mkdirSync(join(victim, "t3code-v2"));
    writeFileSync(join(victim, "t3code-v2/keep"), "mine");
    for (const name of ["stream.json", "rate.txt", "fake-pi.mjs", "pi"]) symlinkSync(join(victim, "keep"), join(T, "home/bin", name));
    symlinkSync(victim, join(T, "home/.config"));

    const setup = spawnSync(fileURLToPath(new URL("./bench-snappy/t3code/setup.sh", import.meta.url)), { encoding: "utf8", env: { ...process.env, T3CODE_REF: "main" } });
    assert.equal(setup.status, 0, setup.stderr);
    const hostCalls = () => readFileSync(log, "utf8").split("\n").filter((line) => line.startsWith("host "));
    assert.deepEqual(hostCalls(), []);
    writeFileSync(join(T, "control/ids.json"), JSON.stringify({ builtFrom: "abc123" }));
    const t3code = await import("./bench-snappy/t3code.mjs");
    assert.deepEqual(t3code.version(), { commit: "abc123", profile: "abc123" });
    t3code.prepare();
    t3code.writeStream(["x"]);

    const calls = readFileSync(log, "utf8").split("\n").filter(Boolean);
    assert.deepEqual(hostCalls(), []);
    for (const command of ["git fetch origin main", "git checkout --detach FETCH_HEAD", "git log -1", "git rev-parse HEAD"]) {
      assert.ok(calls.some((line) => line.startsWith("sandbox ") && line.includes(command)), command);
    }
    const writable = [...calls[0].matchAll(/ --bind (\S+) \S+/g)].map((match) => match[1]);
    assert.deepEqual(writable, ["home", "repo", "profile-template"].map((name) => join(T, name)));
    assert.ok(calls[0].includes(`--ro-bind ${join(T, "control")} `));
    assert.ok(calls[0].includes(`--tmpfs ${homedir()} `), "the real home is hidden wherever it is");
    assert.deepEqual(JSON.parse(readFileSync(join(T, "control/stream.json"), "utf8")), { chunks: ["x"] });
    assert.equal(readFileSync(join(victim, "keep"), "utf8"), "mine");
    assert.deepEqual(readdirSync(victim).sort(), ["keep", "t3code-v2"]);
    assert.equal(readFileSync(join(victim, "t3code-v2/keep"), "utf8"), "mine");
  } finally {
    for (const [key, value] of Object.entries(saved)) if (value === undefined) delete process.env[key]; else process.env[key] = value;
    rmSync(root, { recursive: true, force: true });
  }
}

console.log("bench-snappy: ok");

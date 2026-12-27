#!/usr/bin/env node
// Pure parts of the snappiness benchmark (scripts/bench-snappy/): the chat
// feed against the renderer's own merge, the isolated environment, the fixture
// and the summary's rules. The flows themselves boot the app and are run by
// hand (scripts/bench-snappy/run.mjs).

import assert from "node:assert/strict";
import { existsSync, readFileSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import esbuild from "esbuild";
import { AGENT_WORKING, fakeAgentSource, streamChunks } from "./bench-snappy/fixtures.mjs";
import { summarize } from "./bench-snappy/lib.mjs";
import { disposeFixture, launchEnv, prepare } from "./bench-snappy/studio.mjs";
import { markdownTable, summarizeRuns } from "./bench-snappy/summarize.mjs";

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

console.log("bench-snappy: ok");

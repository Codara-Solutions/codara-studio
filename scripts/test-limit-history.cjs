#!/usr/bin/env node
"use strict";

// The limit recorder (src/main/limit-history.ts): what it keeps of the limit
// readings Studio makes anyway, for how long, and what a damaged file costs.

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const esbuild = require("esbuild");

const ROOT = path.resolve(__dirname, "..");
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "codara-limit-history-"));
process.on("exit", () => fs.rmSync(TMP, { recursive: true, force: true }));
process.env.CODARA_HOME_DIR = path.join(TMP, "home");
process.env.SPARK_HOME_DIR = process.env.CODARA_HOME_DIR;

const outfile = path.join(TMP, "bundle.cjs");
const built = esbuild.build({
  entryPoints: [path.join(ROOT, "src/main/limit-history.ts")],
  outfile,
  bundle: true,
  platform: "node",
  format: "cjs",
  logLevel: "silent",
  alias: { "@shared": path.join(ROOT, "src/shared") },
  plugins: [{
    name: "electron-stub",
    setup(build) {
      build.onResolve({ filter: /^electron$/ }, () => ({ path: "electron", namespace: "stub" }));
      build.onLoad({ filter: /.*/, namespace: "stub" }, () => ({
        contents: "module.exports = { app: { getPath: () => '/dev/null' } };",
      }));
    },
  }],
});

const MIN = 60_000;
const DAY = 24 * 60 * MIN;
const START = Date.parse("2026-12-20T08:00:00Z");
const RESET = START + 5 * 60 * MIN;
let homes = 0;

const reading = (minute, used, extra = {}) => ({
  t: START + minute * MIN, provider: "anthropic", account: "id-1", windowId: "five_hour", label: "5-hour",
  used, resetsAt: RESET, active: true, ...extra,
});
const newHome = () => {
  const home = path.join(TMP, `h${homes += 1}`);
  fs.mkdirSync(home, { recursive: true });
  return home;
};
const files = (home) => fs.readdirSync(path.join(home, "limit-history")).filter((name) => name.endsWith(".json")).sort();
const saved = (home, name) => JSON.parse(fs.readFileSync(path.join(home, "limit-history", name), "utf8"));
const all = async (history) => (await history.read(START - 500 * DAY, START + 2 * DAY)).readings;

const tests = {
  async "an unchanged reading is written once per heartbeat"({ LimitHistory }) {
    const home = newHome();
    const history = new LimitHistory(home);
    for (let minute = 0; minute <= 40; minute += 5) await history.record([reading(minute, 10)], START + minute * MIN);
    assert.deepEqual(saved(home, "2026-12-20.json").samples.map(([t]) => (t - START) / MIN), [0, 15, 30]);
    // The latest reading is known without having been written.
    assert.equal((await all(history)).at(-1).t, START + 40 * MIN);
  },

  async "a change also writes the reading before it"({ LimitHistory }) {
    const home = newHome();
    const history = new LimitHistory(home);
    for (const [minute, used] of [[0, 10], [5, 10], [10, 10], [12, 14]]) await history.record([reading(minute, used)]);
    assert.deepEqual(saved(home, "2026-12-20.json").samples.map(([t, , used]) => [(t - START) / MIN, used]), [[0, 10], [10, 10], [12, 14]]);
  },

  async "the same answer read again, or a late older one, adds nothing"({ LimitHistory }) {
    const home = newHome();
    const history = new LimitHistory(home);
    await Promise.all([history.record([reading(5, 10)]), history.record([reading(5, 10)]), history.record([reading(1, 60)])]);
    assert.equal(saved(home, "2026-12-20.json").samples.length, 1);
    // A reset time that moves by seconds is the same window; a new one is not.
    await history.record([reading(6, 10, { resetsAt: RESET + 2000 })]);
    assert.equal(saved(home, "2026-12-20.json").samples.length, 1);
    await history.record([reading(7, 10, { resetsAt: RESET + 60 * MIN })]);
    assert.equal(saved(home, "2026-12-20.json").samples.length, 3);
  },

  async "switching the account in use is written, with nothing else changed"({ LimitHistory }) {
    const home = newHome();
    const history = new LimitHistory(home);
    await history.record([reading(0, 10)]);
    await history.record([reading(0, 10, { active: false })]);
    assert.deepEqual(saved(home, "2026-12-20.json").samples.map((sample) => sample[4]), [1, 0]);
  },

  async "a restart carries on without writing the same thing twice"({ LimitHistory }) {
    const home = newHome();
    await new LimitHistory(home).record([reading(0, 10)], START);
    await new LimitHistory(home).record([reading(5, 10)], START + 5 * MIN);
    assert.equal(saved(home, "2026-12-20.json").samples.length, 1);
  },

  async "a day goes in its own private file and old days are dropped"({ LimitHistory, KEEP_DAYS }) {
    const home = newHome();
    const history = new LimitHistory(home);
    await history.record([reading(-KEEP_DAYS * 24 * 60 - 48 * 60, 1, { resetsAt: null })], START);
    await history.record([reading(0, 10)], START);
    await history.record([reading(24 * 60, 20)], START + DAY);
    assert.deepEqual(files(home), ["2026-12-20.json", "2026-12-21.json"]);
    if (process.platform !== "win32") {
      assert.equal(fs.statSync(path.join(home, "limit-history", "2026-12-20.json")).mode & 0o777, 0o600);
      assert.equal(fs.statSync(path.join(home, "limit-history")).mode & 0o777, 0o700);
    }
    const { readings, since } = await history.read(START, START + DAY);
    assert.equal(readings.length, 2);
    assert.equal(since, START);
  },

  async "a day's file stops growing at its limit"({ LimitHistory, MAX_SAMPLES_PER_DAY }) {
    const home = newHome();
    const history = new LimitHistory(home);
    const many = Array.from({ length: MAX_SAMPLES_PER_DAY + 50 }, (_, index) => ({ ...reading(0, index % 2 ? 10 : 11), t: START + index * 1000 }));
    await history.record(many, START);
    assert.equal(saved(home, "2026-12-20.json").samples.length, MAX_SAMPLES_PER_DAY);
  },

  async "damage costs one day, or one sample"({ LimitHistory }) {
    const home = newHome();
    const dir = path.join(home, "limit-history");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "2026-12-18.json"), '{"version":1,"series":[["anthropic"');
    fs.writeFileSync(path.join(dir, "2026-12-19.json"), JSON.stringify({
      version: 1, series: [["anthropic", "id-1", "five_hour", "5-hour"]],
      samples: [[START - DAY, 0, 12, RESET, 1], [START - DAY, 7, 12, RESET, 1], ["x", 0, 1, null, 1], null],
    }));
    const history = new LimitHistory(home);
    await history.record([reading(0, 10)], START);
    assert.deepEqual((await all(history)).map((entry) => entry.used), [12, 10]);
    fs.writeFileSync(path.join(dir, "2026-12-20.json"), "null");
    const after = new LimitHistory(home);
    await after.record([reading(20, 30)], START);
    assert.deepEqual((await all(after)).map((entry) => entry.used), [12, 30]);
  },

  async "readings an older build kept are carried over once"({ LimitHistory }) {
    const home = newHome();
    const row = (minute, used) => JSON.stringify({ t: START + minute * MIN, profileId: "id-1", provider: "anthropic", windowId: "five_hour", label: "5-hour", used, resetsAt: RESET });
    fs.writeFileSync(path.join(home, "usage-history.jsonl"), [row(-DAY / MIN, 3), row(0, 10), '{"t":17', JSON.stringify({ t: START, provider: "other" })].join("\n"));
    assert.deepEqual((await all(new LimitHistory(home))).map((entry) => entry.used), [3, 10]);
    assert.deepEqual(files(home), ["2026-12-19.json", "2026-12-20.json"]);
    assert.equal((await all(new LimitHistory(home))).length, 2);
  },

  async "an email never reaches the disk"({ LimitHistory }) {
    const home = newHome();
    const id = await new LimitHistory(home).accountId("someone@example.com");
    assert.match(id, /^[0-9a-f]{16}$/);
    assert.equal(await new LimitHistory(home).accountId("Someone@example.com"), id);
    assert.notEqual(await new LimitHistory(newHome()).accountId("someone@example.com"), id);
    for (const name of fs.readdirSync(path.join(home, "limit-history"))) {
      assert.ok(!fs.readFileSync(path.join(home, "limit-history", name), "utf8").includes("example"));
    }
  },

  async "only fresh, whole-plan windows of a good read are kept"({ readingsFromOverview }) {
    const window = (id, extra = {}) => ({ id, label: "5-hour", scope: { kind: "general" }, usedPercent: 5, remainingPercent: 95, resetsAt: new Date(RESET).toISOString(), ...extra });
    const profile = (extra) => ({ profileId: "p", provider: "anthropic", label: "me@example.com", isDefault: true, status: "ok", checkedAt: new Date(START).toISOString(), windows: [window("five_hour")], ...extra });
    const kept = readingsFromOverview({ checkedAt: "", providers: [], profiles: [
      profile({ windows: [window("five_hour"), window("opus", { scope: { kind: "model", modelLabel: "Opus" } }), window("idle", { resetsAt: undefined })] }),
      profile({ staleReason: "throttled" }), profile({ status: "error" }), profile({ checkedAt: "?" }),
    ] });
    assert.deepEqual(kept.map((entry) => [entry.windowId, entry.resetsAt]), [["five_hour", RESET], ["idle", null]]);
    assert.ok(!JSON.stringify(kept).includes("example"));
    assert.deepEqual(readingsFromOverview({ checkedAt: "", providers: [] }), []);
  },
};

(async () => {
  await built;
  const api = require(outfile);
  for (const [name, test] of Object.entries(tests)) {
    await test(api);
    console.log(`ok - ${name}`);
  }
  console.log(`${Object.keys(tests).length} checks passed`);
})().catch((err) => {
  console.error(err);
  process.exit(1);
});

#!/usr/bin/env node
// CI runs the suites on four macOS machines (CODARA_TEST_SHARD=1/4 to 4/4).
// Between them the shards must run every
// suite exactly once, agree on the split without sharing any state, balance the
// known slow suites' seconds, and refuse a malformed setting instead of silently
// running nothing.
//
//   node scripts/test-run-all-tests-shard.cjs
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const yaml = require("js-yaml");
const { selectShard, shardFromEnv, listTests, selectPart, SLOW_SUITES, PAIRED_SUITES, partOf } = require("./run-all-tests.cjs");

let failed = 0;
function check(name, fn) {
  try {
    fn();
    console.log(`ok - ${name}`);
  } catch (error) {
    failed += 1;
    console.log(`not ok - ${name}`);
    console.log(error && error.stack ? error.stack : String(error));
  }
}

check("unset means no sharding", () => {
  assert.equal(shardFromEnv({}), null);
  const tests = ["test-b.cjs", "test-a.cjs"];
  assert.deepEqual(selectShard(tests, null), tests);
});

check("k/n is read as a zero-based index", () => {
  assert.deepEqual(shardFromEnv({ CODARA_TEST_SHARD: "1/2" }), { index: 0, count: 2 });
  assert.deepEqual(shardFromEnv({ CODARA_TEST_SHARD: " 2/2 " }), { index: 1, count: 2 });
});

check("a malformed shard is refused", () => {
  for (const raw of ["0/2", "3/2", "1/0", "2", "a/b", "1/2/3"]) {
    assert.throws(() => shardFromEnv({ CODARA_TEST_SHARD: raw }), /CODARA_TEST_SHARD must be/, raw);
  }
});

check("an unmatched suite filter cannot produce a passing run", () => {
  const result = spawnSync(process.execPath, [require.resolve("./run-all-tests.cjs"), "^no-such-suite$"], {
    encoding: "utf8",
  });
  assert.equal(result.status, 2);
  assert.match(result.stderr, /No test suites matched.*no-such-suite/);
});

const all = listTests(null);

check("the shards cover every suite exactly once", () => {
  for (const [part, count] of [["pool", 2], ["pool", 3], ["system", 4]]) {
    const suites = selectPart(all, part);
    const seen = Array.from({ length: count }, (_, index) => selectShard(suites, { index, count })).flat();
    assert.deepEqual(seen.sort(), [...suites].sort());
  }
});

check("the split does not depend on the order the suites come in", () => {
  const tests = ["test-c.cjs", "test-a.cjs", "test-d.cjs", "test-b.cjs"];
  assert.deepEqual(selectShard(tests, { index: 0, count: 2 }), ["test-a.cjs", "test-c.cjs"]);
  assert.deepEqual(selectShard([...tests].reverse(), { index: 0, count: 2 }), ["test-a.cjs", "test-c.cjs"]);
});

check("each suite goes to the lightest shard, the slow ones first and a paired one at less than its seconds", () => {
  const tests = ["test-a.cjs", "test-b.cjs", "test-big.cjs", "test-mid1.cjs", "test-mid2.cjs"];
  const options = { slow: { "test-big.cjs": 100, "test-mid1.cjs": 90, "test-mid2.cjs": 50 }, paired: new Set(["test-big.cjs"]) };
  // big -> 1 (60/0); mid1 -> 2 (60/90); mid2 -> 1 (110/90); the rest on 2.
  assert.deepEqual(selectShard(tests, { index: 0, count: 2 }, options), ["test-big.cjs", "test-mid2.cjs"]);
  assert.deepEqual(selectShard(tests, { index: 1, count: 2 }, options), ["test-a.cjs", "test-b.cjs", "test-mid1.cjs"]);
});

check("the serial and built suites are all in the last shard", () => {
  const suites = selectPart(all, "system");
  const last = selectShard(suites, { index: 3, count: 4 });
  const serial = selectPart(all, "serial");
  assert.ok(serial.includes("test-agent-socket.cjs") && serial.includes("test-app-exit-electron.cjs"));
  assert.deepEqual(serial.filter((f) => !last.includes(f)), []);
});

check("a suite that reads the built app says so", () => {
  // A suite that skips its check when out/ is missing would pass on a machine that never builds.
  const reads = /(?:ROOT|root),\s*"out(?:"|\/(?:main|preload|renderer)\b)|= "out\/shell-integration\//;
  const own = new Set(["test-bundle-budgets.cjs", "test-bundled-resources.cjs", "test-check-packaged-app.cjs"]); // make an out/ of their own
  const untagged = all.filter((f) => !own.has(f) && partOf(f) !== "serial" && reads.test(fs.readFileSync(path.join(__dirname, f), "utf8")));
  assert.deepEqual(untagged, [], "add `// test-runner: built`");
});

check("every listed suite exists", () => {
  for (const name of [...Object.keys(SLOW_SUITES), ...PAIRED_SUITES]) {
    assert.ok(all.includes(name), `${name} is listed in run-all-tests.cjs but gone: rename or remove it there`);
  }
});

check("Linux matrix runs each suite exactly once, including serial suites", () => {
  const ci = yaml.load(fs.readFileSync(path.join(__dirname, "..", ".github", "workflows", "ci-linux.yml"), "utf8"));
  const { strategy, steps } = ci.jobs.linux;
  const units = steps.find((step) => step.run === "npm test");
  assert.equal(units.if, "matrix.part == 'pool' || matrix.part == 'serial'");
  assert.equal(units.env.CODARA_TEST_PART, "${{ matrix.part }}");
  assert.equal(units.env.CODARA_TEST_SHARD, "${{ matrix.shard }}");
  const selected = strategy.matrix.include.flatMap(({ part, shard }) => {
    if (part !== "pool" && part !== "serial") return [];
    if (part === "serial") assert.equal(shard, undefined);
    return selectShard(selectPart(all, part), shardFromEnv({ CODARA_TEST_SHARD: shard }));
  });
  // ci.yml's Linux job runs the rest.
  assert.deepEqual([...selected, ...selectPart(all, "once")].sort(), [...all].sort());
});

check("CI's shards get about the same seconds", () => {
  // As many shards as the workflow's matrix runs, so the two cannot drift.
  const ci = yaml.load(fs.readFileSync(path.join(__dirname, "..", ".github", "workflows", "ci.yml"), "utf8"));
  const count = ci.jobs["test-mac"].strategy.matrix.shard.length;
  const suites = selectPart(all, "system");
  const seconds = Array.from({ length: count }, (_, index) =>
    selectShard(suites, { index, count }).reduce((sum, f) => sum + (SLOW_SUITES[f] ?? 0.7) * (PAIRED_SUITES.has(f) ? 0.6 : 1), index === count - 1 ? 60 : 0),
  );
  const total = seconds.reduce((a, b) => a + b, 0);
  // Within a tenth of one shard's fair share, whatever the shard count.
  assert.ok(Math.max(...seconds) - Math.min(...seconds) <= (total / count) * 0.1, `expected seconds per shard: ${seconds}`);
});

if (failed > 0) process.exit(1);
console.log("run-all-tests shards: all passed");

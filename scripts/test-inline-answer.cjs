const assert = require("node:assert/strict");
const { buildSync } = require("esbuild");
const path = require("node:path");

const { outputFiles } = buildSync({
  entryPoints: [path.resolve(__dirname, "../src/shared/inline-answer.ts")],
  platform: "node", format: "cjs", bundle: true, write: false,
});
const output = {};
new Function("module", outputFiles[0].text)(output);
const { parseInlineAnswer, answerPosition } = output.exports;
const timeline = [
  { role: "user", at: 100 }, { role: "assistant", at: 120 },
  { role: "assistant", at: 150 }, { role: "user", at: 200 }, { role: "assistant", at: 240 },
];
assert.equal(answerPosition(timeline, 110, false), 1);
assert.equal(answerPosition(timeline, 140, false), 1);
assert.equal(answerPosition(timeline, 155, false), 2);
assert.equal(answerPosition(timeline, 205, false), 4);
assert.equal(answerPosition(timeline.slice(3), 140, true), undefined);
assert.equal(answerPosition([], 140, false), -1);

const data = {
  title: "Compare plans", columns: ["Storage", "Seats"], unit: "USD",
  quantities: [0, 1000000], rows: [{ label: "Plan", values: [-1, 0.00006] }],
};
assert.deepEqual(parseInlineAnswer({
  ...data, paneId: "other", script: "run", rows: [{ ...data.rows[0], html: "<b>ignored</b>" }],
}), data);
for (const override of [
  { title: " " }, { title: "\u202edisguised" }, { unit: "x".repeat(17) },
  { columns: ["a", "a"] }, { columns: [] }, { columns: ["a", "b", "c", "d", "e", "f", "g"] },
  { rows: [null] }, { rows: [] }, { rows: Array(25).fill(data.rows[0]) },
  { quantities: [1] }, { quantities: [-1, 2] }, { quantities: [1.1, 2] }, { quantities: [1e7, 2] },
  ...[[5], [Infinity, 2], [NaN, 0], ["2", 0], [1e18, 0]].map(values => ({ rows: [{ label: "a", values }] })),
]) assert.equal(parseInlineAnswer({ ...data, ...override }), null);
console.log("Inline answer validation passed");

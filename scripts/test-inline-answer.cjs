const assert = require("node:assert/strict");
const { buildSync } = require("esbuild");
const path = require("node:path");

const { outputFiles } = buildSync({
  entryPoints: [path.resolve(__dirname, "../src/shared/inline-answer.ts")],
  platform: "node", format: "cjs", bundle: true, write: false,
});
const output = {};
new Function("module", outputFiles[0].text)(output);
const { parseInlineAnswer } = output.exports;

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

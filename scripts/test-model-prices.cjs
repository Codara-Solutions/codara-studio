// Usage rate lookup, including the offline Pi catalog. Run with npm test -- model-prices.
const assert = require("node:assert/strict");
const path = require("node:path");
const esbuild = require("esbuild");

const root = path.resolve(__dirname, "..");
const code = esbuild.buildSync({
  entryPoints: [path.join(root, "src/main/model-prices.ts")],
  platform: "node",
  format: "cjs",
  bundle: true,
  write: false,
}).outputFiles[0].text;

function load(environment) {
  const instance = {};
  new Function("require", "module", "process", code)(require, instance, environment);
  return instance.exports.lookupUsagePrice;
}

const lookup = load({ cwd: () => root });

function check(id, provider, prices, prompt = 0) {
  // Half of the prompt is cached. Output and reasoning must not affect tiers.
  const totals = {
    uncachedInputTokens: Math.floor(prompt / 2),
    cachedInputTokens: Math.floor(prompt / 2),
    cacheCreationTokens: prompt % 2,
    outputTokens: 10_000,
    reasoningTokens: 1_000,
  };
  const [input, output, cacheRead, cacheWrite] = prices;
  assert.deepEqual(lookup(id, provider, totals), { input, output, cacheRead, cacheWrite }, id);
}

const astra = [8, 40, 0.4, 10];
check("gpt-6.3-astra", "codex", astra, 272_000);
check("openai-codex/gpt-6.3-astra@xhigh", "pi", [16, 60, 0.8, 20], 272_001);
check("GPT-6.3-ASTRA-2026-12-01", "omp", astra);
check("openai/gpt-6.1-terra", "cora", [1, 5, 0.05, 1.25]);
check("gpt-6-luna", "codex", [0.1, 0.5, 0.01, 0.125]);
check("claude-haiku-5-5", "claude", [0.1, 0.5, 0.01, 0.125], 100_000);
check("claude-haiku-5-5-20261101[1m]@high", "pi", [0.5, 2.5, 0.05, 0.625], 100_001);
check("anthropic/claude-opus-5.6", "omp", [4, 20, 0.2, 5]);
check("claude-opus-4-1-20250805", "claude", [15, 75, 1.5, 18.75]);
check("claude-sonnet-5-6", "cora", [2, 10, 0.1, 2.5]);
check("claude-fable-5-2", "claude", [8, 40, 0.2, 10]);
check("us.anthropic.claude-haiku-4-5-20251001-v1:0", "claude", [1, 5, 0.1, 1.25]);
check("gemini-4-neon", "antigravity", [3, 15, 0.15, 3]);
check("models/gemini-4-carbon", "antigravity", [4, 20, 0.2, 4]);
check("gemini-4-neon-xhigh", "antigravity", [3, 15, 0.15, 3]);
check("claude-sonnet-5-5-high", "antigravity", [2, 10, 0.1, 2.5]);
assert.equal(lookup("gemini-99-neon-high", "antigravity"), null);
assert.equal(lookup("gemini-4-neon-xhigh", "pi"), null);
check("google/gemini-3.5-flash:nitro", "pi", [1.5, 9, 0.15, 1.5]);
check("grok-4.7", "grok", [2, 6, 0.5, 2], 200_000);
check("xai/grok-4.6", "pi", [4, 12, 1, 4], 200_001);

for (const [id, rates] of [
  ["deepseek-ai/DeepSeek-V4.1-Flash-1214-abliterated", [0.3, 1.2, 0.006, 0.3]],
  ["moonshotai/kimi-k3.1-pro-abliterated", [2, 10, 0.2, 2]],
]) {
  check(id, "pi", rates);
  check(`nearai/${id}`, "omp", rates);
}
assert.equal(lookup("nearai/deepseek-ai/DeepSeek-V4.1-Flash-9999-abliterated", "omp"), null);
assert.equal(lookup("nearai/moonshotai/kimi-k3.2-pro-abliterated", "pi"), null);

// Exercises chat entries, routed ids and long prompts from Pi's bundled data.
check("mistral/codestral-latest", "pi", [0.3, 0.9, 0.03, 0.3]);
check("openrouter/qwen/qwen3-coder", "omp", [0.3, 1, 0.1, 0.3]);
check("qwen/qwen3-coder", "pi", [0.3, 1, 0.1, 0.3]);
check("minimax-m3", "pi", [0.6, 2.4, 0.12, 0.6], 512_001);
check("deepseek-v4-pro", "omp", [1.32, 3.96, 0.044, 1.32]);

for (const id of ["", "opus[1m]", "claude-opus-5-99", "gpt-99-astra", "unknown/gpt-6.3-astra",
  "google/gemma-4-31b-it", "gpt-6.3-astra:free", "../../outside", "__proto__"]) {
  assert.equal(lookup(id, "pi"), null, id);
}

// Even an unavailable catalog must leave explicit rates and unknowns intact.
const missing = load({ resourcesPath: path.join(root, "missing-resources") });
assert.equal(missing("mistral/codestral-latest", "pi"), null);
assert.equal(missing("gpt-6.3-astra", "codex").output, 40);
console.log("PASS model prices, context tiers, aliases, offline Pi data and missing prices");

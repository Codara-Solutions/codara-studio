// The Codex chat driver against the real codex binary, a throwaway CODEX_HOME
// and a local model. Costs nothing and touches no login. --record also rewrites
// the recordings that scripts/test-chat-driver-codex.cjs plays back.
const { execFileSync } = require("node:child_process");
const { createLab } = require("./fixtures/codex-chat/lab.cjs");
const { scenarios } = require("./fixtures/codex-chat/scenarios.cjs");
const { handoff } = require("./fixtures/codex-chat/handoff.cjs");

const record = process.argv.includes("--record");
const only = process.argv.slice(2).filter(arg => !arg.startsWith("-"));

(async () => {
  const binary = process.env.CODEX_BINARY || execFileSync("which", ["codex"], { encoding: "utf8" }).trim();
  for (const [name, scenario] of Object.entries(record ? scenarios : { ...scenarios, handoff })) {
    if (only.length > 0 && !only.includes(name)) continue;
    const started = Date.now();
    const lab = await createLab({ name, mode: record ? "record" : "live", binary, model: scenario.model, config: scenario.config });
    let passed = false;
    try {
      await scenario.run(lab);
      passed = true;
    } finally {
      await lab.dispose({ keep: record && passed });
    }
    console.log(`ok ${name} (${((Date.now() - started) / 1000).toFixed(1)} s)`);
  }
})().catch(error => {
  console.error(error);
  process.exit(1);
});

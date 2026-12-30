const assert = require("node:assert/strict");
const { buildSync } = require("esbuild");
const { outputFiles } = buildSync({
  entryPoints: ["src/main/pane-process-agents.ts"], platform: "node", format: "cjs",
  tsconfig: "tsconfig.node.json", bundle: true, write: false,
});
const api = {};
new Function("exports", "module", "require", outputFiles[0].text)(api, api, require);
const { processAgents } = api.exports;
const start = "Mon Dec 14 12:00:00 2026";
const row = (pid, parentPid, command) => ({ pid, parentPid, command, depth: 1, startedAt: start });
const processes = [
  row(30, 20, "zsh -c claude-bare --model fable"),
  row(40, 30, "python3 /bin/claude-bare --model fable --effort high --verbose"),
  row(50, 40, "claude -p --safe-mode --model fable --effort high"),
  row(60, 30, "node /bin/codex.js exec --model gpt-6.3-astra -"),
  row(61, 60, "codex exec --model gpt-6.3-astra -"),
  row(62, 61, "codex exec --model gpt-6.3-astra -"),
  row(70, 30, "/usr/bin/grok --single --model=private-argument"),
  row(80, 30, "pi -p --thinking low --some-flag private-argument"),
  row(90, 30, "agy --output-format stream-json"),
];
const result = processAgents(processes);
assert.deepEqual(result.map(r => [r.runtime, r.model, r.effort]), [
  ["claude", "fable", "high"], ["codex", "gpt-6.3-astra", undefined], ["grok", "", undefined], ["pi", "", "low"], ["antigravity", "", undefined],
]);
assert.ok(result.every(r => r.status === "working" && !r.tabId && !r.paneId && r.startedAt === Date.parse(start)));
assert.doesNotMatch(JSON.stringify(result), /private-argument|\/bin/);
assert.deepEqual(processAgents([]), []);
for (const command of [
  "echo claude -p", "node helper.js codex exec", "claude --version", "claude --print --help",
  "codex mcp-server", "claude mcp serve", "pi auth login", "grok --help", "agy login",
]) assert.deepEqual(processAgents([row(10, 1, command)]), [], command);
console.log("PASS direct CLI launches, deduplication, privacy and exit");

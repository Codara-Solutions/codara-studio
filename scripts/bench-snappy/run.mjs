#!/usr/bin/env node
// Snappiness benchmark. Boots the built app (npm run build first) on a private
// Xvfb display with a throwaway home, runs the flows, and appends one JSON
// line per app run to <out>/runs.jsonl, with CPU profiles in <out>/profiles
// (open them in Chrome DevTools).
//
//   node scripts/bench-snappy/run.mjs --rounds 5 --out /tmp/bench
//   node scripts/bench-snappy/run.mjs --apps studio,t3code --rounds 5 --out /tmp/ab
//   node scripts/bench-snappy/run.mjs --apps t3code --build-profile
//   node scripts/bench-snappy/summarize.mjs /tmp/bench
//
// With several apps, each round runs them back to back and swaps which goes
// first, so drift on the machine lands on both. Every run records the build,
// and the load and free memory before it starts, so summarize.mjs can drop
// busy rounds. A flow that fails is recorded and makes the exit code 1.
// The t3code adapter needs T3CODE_BENCH_DIR (see t3code/setup.sh).

import { appendFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { parseArgs } from "node:util";
import { cpuOver, memorySnapshot, sleep, systemSnapshot } from "./lib.mjs";

const { values } = parseArgs({
  options: {
    rounds: { type: "string", default: "1" },
    apps: { type: "string", default: "studio" },
    flows: { type: "string", default: "" },
    out: { type: "string" },
    "idle-seconds": { type: "string", default: "20" },
    "build-profile": { type: "boolean", default: false },
  },
});

// The same order for every app, so state left by one flow (open tabs, a long
// scrollback) weighs on both the same way.
const ORDER = ["workspaceSwitch", "tabSwitch", "composerTyping", "terminalTyping", "chatOpenScroll", "explorer", "bigFile", "browserPane", "terminalBusy", "chatStream", "agents"];
const ALL = ["startup", "idle", ...ORDER];
const ADAPTERS = { studio: "./studio.mjs", t3code: "./t3code.mjs" };
const wanted = values.flows ? values.flows.split(",") : ALL;
const apps = values.apps.split(",");
const rounds = Number(values.rounds);
const idleMs = Number(values["idle-seconds"]) * 1000;
for (const flow of wanted) if (!ALL.includes(flow)) throw new Error(`unknown flow ${flow}; pick from ${ALL.join(", ")}`);
for (const app of apps) if (!ADAPTERS[app]) throw new Error(`unknown app ${app}`);
if (!Number.isInteger(rounds) || rounds < 1) throw new Error("--rounds must be a positive whole number");
if (!(idleMs > 0)) throw new Error("--idle-seconds must be positive");

createRequire(import.meta.url)("../bench/lib.cjs").ensureHeadlessDisplay();

if (values["build-profile"]) {
  const t3code = await import(ADAPTERS.t3code);
  console.log(JSON.stringify(await t3code.buildProfile()));
  process.exit(0);
}
if (!values.out) throw new Error("--out DIR is required");
const runsFile = `${values.out}/runs.jsonl`;
if (existsSync(runsFile)) throw new Error(`${runsFile} already has results; use a new --out folder`);
mkdirSync(`${values.out}/profiles`, { recursive: true });

let failures = 0;

async function runApp(name, adapter, version, round) {
  const record = { app: name, round, version, before: systemSnapshot(), flows: {} };
  const fixture = adapter.prepare();
  let session;
  try {
    // The first launch on prepared state, then a relaunch on the same state:
    // the second is the warm start. The OS file cache is warm for both.
    session = await adapter.launch(fixture);
    record.flows.firstStart = session.startup;
    if (wanted.includes("startup")) {
      await sleep(3000);
      await adapter.close(session);
      session = undefined;
      session = await adapter.launch(fixture);
      record.flows.warmStart = session.startup;
    }
    await sleep(5000);
    if (wanted.includes("idle")) record.flows.idle = { ...(await cpuOver(session.pid, idleMs)), memory: memorySnapshot(session.pid) };
    for (const flow of ORDER) {
      if (!wanted.includes(flow) || !adapter.flows[flow]) continue;
      const startedAt = Date.now();
      let result;
      try {
        result = await adapter.flows[flow](session, fixture);
      } catch (error) {
        result = { error: String(error?.message ?? error).split("\n")[0] };
        failures += 1;
      }
      if (result.profile) {
        writeFileSync(`${values.out}/profiles/${name}-r${round}-${flow}.cpuprofile`, JSON.stringify(result.profile));
        delete result.profile;
      }
      result.load1 = systemSnapshot().load1;
      result.wallMs = Date.now() - startedAt;
      record.flows[flow] = result;
      console.error(`[${name} r${round}] ${flow}: ${JSON.stringify(result).slice(0, 300)}`);
    }
  } catch (error) {
    if (session) throw error;
    record.flows.launch = { error: String(error?.message ?? error).split("\n")[0] };
    failures += 1;
  } finally {
    if (session) await adapter.close(session).catch(() => {});
    adapter.disposeFixture(fixture);
  }
  record.after = systemSnapshot();
  appendFileSync(runsFile, `${JSON.stringify(record)}\n`);
}

const loaded = [];
for (const name of apps) {
  const adapter = await import(ADAPTERS[name]);
  loaded.push([name, adapter, adapter.version()]);
}
for (let round = 0; round < rounds; round += 1) {
  for (const [name, adapter, version] of round % 2 === 0 ? loaded : [...loaded].reverse()) await runApp(name, adapter, version, round);
}
if (failures) {
  console.error(`${failures} flow(s) failed; their metrics are missing from the summary`);
  process.exitCode = 1;
}

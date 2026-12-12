"use strict";

// Main-process event-loop p99 and drain time during a simultaneous 20-pane PTY output burst.

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { performance } = require("node:perf_hooks");
const { launchApp, prepareWorkspaceHome, round2, spreadAll } = require("./lib.cjs");

const GENERATOR_SOURCE = `"use strict";
const fs = require("node:fs");
const [idxStr, readyFile, barrierFile, bytesStr, sentFile] = process.argv.slice(2);
const idx = Number(idxStr), targetBytes = Number(bytesStr);
const block = ("\\x1b[3" + ((idx % 6) + 1) + "m[pane-" + String(idx).padStart(2, "0") + "]\\x1b[0m build step ok src/module-" + idx + ".ts (14ms) 0123456789abcdef\\r\\n").repeat(8);
fs.writeFileSync(readyFile, "1");
const wait = setInterval(() => {
  if (!fs.existsSync(barrierFile)) return;
  clearInterval(wait);
  let sent = 0;
  (function pump() {
    while (sent < targetBytes) {
      const ok = process.stdout.write(block);
      sent += Buffer.byteLength(block);
      if (!ok) { process.stdout.once("drain", pump); return; }
    }
    const end = "CODARA_BURST_END_" + idx + "\\r\\n";
    const lineFeeds = (sent / Buffer.byteLength(block)) * 8 + 1;
    fs.writeFileSync(sentFile, JSON.stringify({ bytes: sent + Buffer.byteLength(end), lineFeeds }));
    process.stdout.write(end);
    setTimeout(() => process.exit(0), 15000);
  })();
}, 5);
`;

// node-pty opens unix ptys with OPOST|ONLCR (node-pty src/unix/pty.cc), so
// every "\n" a generator writes arrives as "\r\n": one byte more per line.
function expectedPaneBytes(sent) {
  return sent.bytes + sent.lineFeeds;
}

// The end markers only say each generator finished; output dropped on the
// way would make the burst drain sooner and read as a gain. Each pane is
// checked on its own and exactly, so one pane's loss cannot hide in a total.
function assertBurstComplete(receivedPerPane, sentPerPane, round) {
  if (!Array.isArray(receivedPerPane) || receivedPerPane.length !== sentPerPane.length) {
    throw new Error(`pty burst round ${round}: received counts for ${receivedPerPane?.length ?? 0} panes, expected ${sentPerPane.length}`);
  }
  sentPerPane.forEach((sent, i) => {
    const expected = expectedPaneBytes(sent);
    if (receivedPerPane[i] !== expected) throw new Error(`pty burst round ${round}: pane ${i} received ${receivedPerPane[i]} bytes, expected exactly ${expected}`);
  });
}

async function runBurstOnce(app, page, { workDir, generatorPath, panes, bytesPerPane, round }) {
  const roundDir = path.join(workDir, `round-${round}`);
  fs.mkdirSync(roundDir, { recursive: true });
  const barrierFile = path.join(roundDir, "go");
  const paneIds = Array.from({ length: panes }, (_, i) => `bench-burst-${round}-${i}`);

  await page.evaluate(
    async ({ ids, exe, scriptPath, cwd, dir, barrier, totalBytes }) => {
      const api = window.spark.pty, decoder = new TextDecoder(), tails = new Map(), done = new Set();
      const received = ids.map(() => 0);
      let resolveDone;
      const allDone = new Promise((r) => { resolveDone = r; });
      const unsubs = ids.map((id, i) => {
        const marker = `CODARA_BURST_END_${i}\r`;
        tails.set(id, "");
        return api.onData(id, (chunk) => {
          const bytes = typeof chunk === "string" ? chunk.length : chunk.byteLength;
          received[i] += bytes;
          api.ack(id, bytes);
          if (done.has(id)) return;
          const combined = (tails.get(id) + (typeof chunk === "string" ? chunk : decoder.decode(chunk, { stream: true }))).slice(-128);
          tails.set(id, combined);
          // The pane is complete once the marker line's final "\n" is in.
          const at = combined.lastIndexOf(marker);
          if (at >= 0 && combined.indexOf("\n", at) >= 0) { done.add(id); if (done.size === ids.length) resolveDone(received); }
        });
      });
      window.__codaraBurstState = { allDone, unsubs, ids };
      await Promise.all(ids.map((id, i) => api.spawn({
        id, cwd, cols: 160, rows: 45,
        shell: { id: "bench-node", label: "bench", exe, args: [scriptPath, String(i), `${dir}/ready-${i}`, barrier, String(totalBytes), `${dir}/sent-${i}`], family: "other" },
      })));
    },
    { ids: paneIds, exe: process.execPath, scriptPath: generatorPath, cwd: workDir, dir: roundDir, barrier: barrierFile, totalBytes: bytesPerPane },
  );

  const deadline = Date.now() + 30_000;
  let ready = 0;
  while (Date.now() < deadline) {
    ready = 0;
    for (let i = 0; i < panes; i += 1) if (fs.existsSync(path.join(roundDir, `ready-${i}`))) ready += 1;
    if (ready === panes) break;
    await new Promise((r) => setTimeout(r, 20));
  }
  if (ready !== panes) throw new Error(`pty burst round ${round}: only ${ready} of ${panes} generators started`);

  await app.evaluate(() => {
    const perfHooks = typeof process.getBuiltinModule === "function"
      ? process.getBuiltinModule("node:perf_hooks")
      : process.mainModule.require("node:perf_hooks");
    const h = perfHooks.monitorEventLoopDelay({ resolution: 1 });
    h.enable();
    globalThis.__codaraBenchEld = h;
  });

  const started = performance.now();
  fs.writeFileSync(barrierFile, "go");
  const receivedPerPane = await page.evaluate(() =>
    Promise.race([window.__codaraBurstState.allDone, new Promise((_, rej) => setTimeout(() => rej(new Error("pty burst drain timed out")), 60_000))]),
  );
  const burstDrainMs = performance.now() - started;

  const eld = await app.evaluate(() => {
    const h = globalThis.__codaraBenchEld;
    delete globalThis.__codaraBenchEld;
    h.disable();
    const toMs = (ns) => Math.round((ns / 1e6) * 100) / 100;
    return { eventLoopP50Ms: toMs(h.percentile(50)), eventLoopP95Ms: toMs(h.percentile(95)), eventLoopP99Ms: toMs(h.percentile(99)), eventLoopMaxMs: toMs(h.max) };
  });

  await page.evaluate(async () => {
    const st = window.__codaraBurstState;
    delete window.__codaraBurstState;
    if (!st) return;
    for (const off of st.unsubs) off();
    await Promise.all(st.ids.map((id) => window.spark.pty.dispose(id).catch(() => {})));
  });

  const sentPerPane = paneIds.map((_, i) => JSON.parse(fs.readFileSync(path.join(roundDir, `sent-${i}`), "utf8")));
  assertBurstComplete(receivedPerPane, sentPerPane, round);
  const receivedBytes = receivedPerPane.reduce((total, n) => total + n, 0);
  return { ...eld, burstDrainMs: round2(burstDrainMs), receivedBytes };
}

async function runPtyBurst(electron, { runs = 3, panes = 20, bytesPerPane = 2 * 1024 * 1024 } = {}) {
  if (process.platform === "win32") throw new Error("pty-burst checks bytes through a unix pty; ConPTY rewrites the stream");
  const osHome = fs.mkdtempSync(path.join(os.tmpdir(), "codara-bench-pty-os-"));
  const { root, ws, env } = prepareWorkspaceHome("codara-bench-pty-", osHome, "ws-pty", "pty-bench");
  let app = null;
  try {
    const generatorPath = path.join(root, "burst-gen.cjs");
    fs.writeFileSync(generatorPath, GENERATOR_SOURCE, "utf8");
    app = await launchApp(electron, env);
    const page = await app.firstWindow({ timeout: 60_000 });
    await page.locator('[data-workspace-id="ws-pty"]').first().waitFor({ state: "visible", timeout: 60_000 });
    await page.waitForTimeout(800);
    await runBurstOnce(app, page, { workDir: ws, generatorPath, panes: 4, bytesPerPane: 64 * 1024, round: 0 });
    await page.waitForTimeout(400);
    const samples = [];
    for (let r = 1; r <= runs; r += 1) {
      samples.push(await runBurstOnce(app, page, { workDir: ws, generatorPath, panes, bytesPerPane, round: r }));
      await page.waitForTimeout(500);
    }
    const keys = ["eventLoopP50Ms", "eventLoopP95Ms", "eventLoopP99Ms", "eventLoopMaxMs", "burstDrainMs", "receivedBytes"];
    return { panes, bytesPerPane, totalBytes: panes * bytesPerPane, runs: samples, summary: spreadAll(samples, keys) };
  } finally {
    await app?.close().catch(() => {});
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(osHome, { recursive: true, force: true });
  }
}

module.exports = { GENERATOR_SOURCE, assertBurstComplete, expectedPaneBytes, runPtyBurst };

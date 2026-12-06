// src/main/session-loss-relaunch.ts on fakes (relaunch or not, the hourly
// limit, the waits, the kill of a hung shutdown), then the built helper for
// real against a stand-in process, display socket and relaunch command (Linux),
// then the wiring. node scripts/test-session-loss-relaunch.cjs

const { spawn } = require("node:child_process");
const fs = require("node:fs");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const esbuild = require("esbuild");

const ROOT = path.resolve(__dirname, "..");
const read = (...parts) => fs.readFileSync(path.join(ROOT, ...parts), "utf8");

let failures = 0;
function check(name, cond, detail) {
  console.log(`${cond ? "  PASS" : "  FAIL"} ${name}${cond || detail === undefined ? "" : ` (${detail})`}`);
  if (!cond) failures += 1;
}

// One helper run on a fake clock. The old process lives until `endAt` ms or
// until killed (unless `stuck`); from `reuseAt` ms its pid names another one.
async function fakeRun(mod, { endAt = 0, stuck = false, reuseAt = Infinity, connect = async () => true, history = [], historyWrites = true } = {}, overrides = {}) {
  let t = 0;
  let killed = false;
  const calls = { killed: [], launched: [], history: null, logs: [] };
  const config = { mode: "spawn", pid: 1234, killAfterMs: 2000, logFile: "", historyFile: "", maxPerHour: 3, displaySocket: "/run/wayland-1", busSocket: null, socketWaitMs: 30_000, launch: { command: "/opt/s/studio", args: [], cwd: "/" }, ...overrides };
  const result = await mod.runRelauncher(config, {
    now: () => 1e9 + t,
    sleep: async (ms) => void (t += ms),
    startTime: () => (t >= reuseAt ? "other" : (killed && !stuck) || t >= endAt ? null : "boot"),
    kill: (pid) => void (calls.killed.push({ pid, after: t }), (killed = true)),
    connect,
    readHistory: () => history.map((ago) => 1e9 + t - ago),
    writeHistory: (list) => (historyWrites && (calls.history = list), historyWrites),
    launch: (command) => (calls.launched.push(command), 4321),
    log: (line) => calls.logs.push(line),
  });
  return { ...result, ...calls, elapsed: t };
}

async function main() {
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), "session-loss-relaunch-test-"));
  const build = (entry, outfile) => esbuild.build({ entryPoints: [path.join(ROOT, "src", "main", entry)], bundle: true, platform: "node", format: "cjs", outfile: path.join(outDir, outfile), logLevel: "silent" });
  await build("session-loss-relaunch.ts", "module.cjs");
  await build("session-loss-relauncher.ts", "helper.js");
  const mod = require(path.join(outDir, "module.cjs"));

  // ── relaunch or not ─────────────────────────────────────────────────────
  const plan = (env, isPackaged, devRequestFile = null) => mod.relaunchPlan({ env, isPackaged, devRequestFile });
  check("a packaged app, or a build without the dev server, relaunches itself by default", plan({}, true).mode === "spawn" && plan({}, false).mode === "spawn" && plan({ CODARA_SESSION_LOSS_RELAUNCH: "1" }, true).mode === "spawn");
  for (const value of ["0", "off", "FALSE"]) {
    const p = plan({ CODARA_SESSION_LOSS_RELAUNCH: value }, false, "/tmp/r.json");
    check(`CODARA_SESSION_LOSS_RELAUNCH=${value} turns it off, the dev launcher's too, saying so, and starts no helper`, p.mode === "off" && p.devRequestFile === null && !p.startHelper && p.why === `turned off by CODARA_SESSION_LOSS_RELAUNCH=${value}`, JSON.stringify(p));
  }
  const dev = plan({ ELECTRON_RENDERER_URL: "http://localhost:5173" }, false, "/tmp/r.json");
  check("under scripts/dev.cjs the dev launcher relaunches, not the helper", dev.mode === "off" && dev.devRequestFile === "/tmp/r.json" && dev.startHelper, JSON.stringify(dev));
  const bare = plan({ ELECTRON_RENDERER_URL: "http://localhost:5173" }, false);
  check("electron-vite without scripts/dev.cjs is not relaunched (its renderer server is gone), but a hung shutdown is still ended", bare.mode === "off" && bare.devRequestFile === null && bare.startHelper, JSON.stringify(bare));
  check("a packaged app starts the helper", plan({}, true).startHelper);
  check("a packaged app never answers a dev launcher", plan({}, true, "/tmp/r.json").mode === "spawn");
  const same = mod.relaunchCommand({ execPath: "/opt/s/studio", argv: ["/opt/s/studio", "--a"], env: {} });
  check("the relaunch runs the same binary with the same arguments", same.command === "/opt/s/studio" && same.args.join() === "--a");
  check("an AppImage is started from the image, not from its mount", mod.relaunchCommand({ execPath: "/tmp/.mount_X/studio", argv: ["x"], env: { APPIMAGE: "/apps/S.AppImage" } }).command === "/apps/S.AppImage");
  check("the helper runs from the unpacked asar", mod.unpackedPath("/o/resources/app.asar/out/main/h.js") === "/o/resources/app.asar.unpacked/out/main/h.js" && mod.unpackedPath("/w/out/main/h.js") === "/w/out/main/h.js");

  // ── the limit, the waits, the kill ──────────────────────────────────────
  const hour = 3_600_000;
  check("three per hour", mod.MAX_RELAUNCHES_PER_HOUR === 3 && mod.checkRelaunchLimit([hour - 1, hour - 2], hour).allowed && !mod.checkRelaunchLimit([hour - 1, hour - 2, hour - 3], hour).allowed);
  const limit = mod.checkRelaunchLimit([0, hour - 5, 2 * hour, Number.NaN], hour);
  check("older than an hour, future or invalid entries do not count", limit.allowed && limit.recent.join() === String(hour - 5), limit.recent.join());
  check("the start time comes after the command name in /proc/<pid>/stat", mod.processStartTime(7, () => "7 (a (b) c) S 1 7 7 0 -1 4194560 1 0 0 0 0 0 0 0 20 0 1 0 98765 0") === "98765" && mod.processStartTime(7, () => { throw new Error("ENOENT"); }) === null);
  let r = await fakeRun(mod, { endAt: 300 });
  check("a process that ends by itself is not killed", r.killed.length === 0 && r.logs.some((l) => /ended by itself/.test(l)), r.logs.join(" | "));
  check("and Studio is started again, and counted", r.relaunched && /relaunched as pid 4321 \(1 of 3 this hour/.test(r.why) && r.history?.length === 1, r.why);
  r = await fakeRun(mod, { endAt: Infinity });
  check("a shutdown that hangs is ended after 2 s, not 10", r.killed.length === 1 && r.killed[0].pid === 1234 && r.killed[0].after >= 2000 && r.killed[0].after < 2200, JSON.stringify(r.killed));
  check("saying so, and Studio still comes back", r.logs.some((l) => /still running \d+ ms after the quit .*ending it/.test(l)) && r.relaunched, r.logs.join(" | "));
  r = await fakeRun(mod, { endAt: Infinity, reuseAt: 500 });
  check("a pid that now names another process is never killed", r.killed.length === 0);
  r = await fakeRun(mod, { endAt: Infinity }, { startTime: "studio" });
  check("a pid reused before the helper first looked (start time differs from Studio's own) is never killed", r.killed.length === 0 && r.logs.some((l) => /had ended before the helper looked/.test(l)), r.logs.join(" | "));
  r = await fakeRun(mod, { endAt: Infinity }, { startTime: "boot" });
  check("with Studio's own start time matching, a hung shutdown is still ended", r.killed.length === 1, JSON.stringify(r.killed));
  r = await fakeRun(mod, { historyWrites: false });
  check("a relaunch the history cannot record is not made (the hourly limit could not count it)", !r.relaunched && r.launched.length === 0 && /history could not be written/.test(r.why), r.why);
  r = await fakeRun(mod, { endAt: Infinity, stuck: true });
  check("no relaunch while the old process holds on (it holds the single-instance lock)", !r.relaunched && r.launched.length === 0 && /did not end/.test(r.why), r.why);
  r = await fakeRun(mod, { history: [1000, 2000, 3000] });
  check("a fourth loss within the hour is not relaunched", !r.relaunched && r.launched.length === 0 && r.history === null && /3 time\(s\) in the last hour \(limit 3\)/.test(r.why), r.why);
  let tries = 0;
  r = await fakeRun(mod, { connect: async () => ++tries >= 4 });
  check("waits until the display accepts a connection", r.relaunched && tries === 4, `${tries} ${r.why}`);
  tries = 0;
  r = await fakeRun(mod, { connect: async () => (tries++, false) });
  check("a display that stays gone (logout, compositor crash) is not relaunched", !r.relaunched && r.launched.length === 0 && r.history === null && /did not accept a connection within 30000 ms/.test(r.why), r.why);
  check("and the helper gives up after its wait, without looping on", r.elapsed <= 31_000 && tries <= 62, `${r.elapsed} ms, ${tries} tries`);
  r = await fakeRun(mod, { connect: async (p) => p !== "/bus" }, { busSocket: "/bus", socketWaitMs: 2000 });
  check("the session bus must accept too", !r.relaunched && /display or the session bus/.test(r.why), r.why);
  r = await fakeRun(mod, { endAt: Infinity }, { mode: "off", launch: null });
  check("no relaunch from the helper (a bare electron-vite run): a hung process is still ended, nothing is started or counted", r.killed.length === 1 && r.launched.length === 0 && r.history === null && !r.relaunched);
  r = await fakeRun(mod, {}, { displaySocket: null });
  check("no local display socket to wait for: no relaunch", !r.relaunched && r.launched.length === 0);
  r = await fakeRun(mod, {}, { mode: "decide", killAfterMs: null, launch: null });
  check("for the dev launcher it only decides (and counts)", r.relaunched && r.launched.length === 0 && r.history?.length === 1 && r.killed.length === 0, r.why);

  if (process.platform === "linux") await realHelper(path.join(outDir, "helper.js"), outDir);
  else console.log("  SKIP the real helper run needs /proc (Linux)");

  // ── wiring ──────────────────────────────────────────────────────────────
  const index = read("src", "main", "index.ts");
  const quit = index.slice(index.indexOf('app.on("quit", (_event, exitCode) => {'), index.indexOf('app.on("window-all-closed"'));
  check("only a quit Studio did not start, on Linux, hands over, after saying so", /if \(unrequested && process\.platform === "linux"\) handOverAfterSessionLoss\(\);/.test(quit) && quit.indexOf("if (unrequested) logMainSync(") < quit.indexOf("handOverAfterSessionLoss();"));
  const hand = quit.slice(quit.indexOf("function handOverAfterSessionLoss("));
  check("agent sessions and breadcrumbs are written synchronously, before the helper starts, and nothing awaits", hand.indexOf("flushAgentSessionRegistrySync();") !== -1 && hand.indexOf("flushBreadcrumbsSync();") < hand.indexOf("spawnDetached(") && !/\bawait\b/.test(hand));
  const offAt = hand.indexOf("if (!plan.startHelper) {");
  check("the off switch returns before the dev request file and the helper, and after the sessions are saved", offAt !== -1 && offAt > hand.indexOf("flushBreadcrumbsSync();") && offAt < hand.indexOf("writeFileSync(plan.devRequestFile") && offAt < hand.indexOf("spawnDetached(") && /if \(!plan\.startHelper\) \{\n[^\n]*\n\s*return;\n\s*\}/.test(hand));
  check("Studio passes its own start time to the helper", /startTime: processStartTime\(process\.pid\),/.test(hand));
  check("the dev launcher's variable leaves Studio's environment at boot", /delete process\.env\[DEV_RELAUNCH_REQUEST_ENV\];/.test(index));
  check("the helper is built on its own and unpacked from the asar", /session-loss-relauncher\.ts", outfile: "session-loss-relauncher\.js"/.test(read("electron.vite.config.ts")) && JSON.parse(read("package.json")).build.asarUnpack.includes("out/main/session-loss-relauncher.js"));
  const devScript = read("scripts", "dev.cjs");
  check("scripts/dev.cjs names its request file and restarts electron-vite only on the helper's yes", /env\.CODARA_DEV_RELAUNCH_REQUEST = requestFile;/.test(devScript) && /if \(answer === 0 && !stopping\) start\(\);/.test(devScript));

  fs.rmSync(outDir, { recursive: true, force: true });
  if (failures) {
    console.error(`\n${failures} check(s) failed`);
    process.exit(1);
  }
  console.log("\nsession-loss relaunch: all checks passed");
}

async function realHelper(helper, dir) {
  const runHelper = (cfg) => new Promise((resolve) => {
    const child = spawn(process.execPath, [helper, JSON.stringify(cfg)], { stdio: ["ignore", "ignore", "pipe"] });
    let stderr = "";
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.on("exit", (code) => resolve({ code, stderr }));
  });
  const display = path.join(dir, "display.sock");
  const server = net.createServer((socket) => socket.destroy());
  await new Promise((resolve) => server.listen(display, resolve));
  const logFile = path.join(dir, "main.log");
  const marker = path.join(dir, "relaunched");
  const relaunches = () => (fs.existsSync(marker) ? fs.readFileSync(marker, "utf8").length : 0);
  const base = { mode: "spawn", killAfterMs: 400, logFile, historyFile: path.join(dir, "history.json"), maxPerHour: 3, displaySocket: display, busSocket: null, socketWaitMs: 1_500, launch: { command: process.execPath, args: ["-e", `require("fs").appendFileSync(${JSON.stringify(marker)}, "x")`], cwd: dir } };
  fs.writeFileSync(base.historyFile, "damaged");
  for (let round = 1; round <= 4; round += 1) {
    const old = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
    const signal = new Promise((resolve) => old.once("exit", (_code, sig) => resolve(sig)));
    const started = Date.now();
    const run = await runHelper({ ...base, pid: old.pid });
    const killed = (await signal) === "SIGKILL" && Date.now() - started >= 400;
    for (let i = 0; i < 100 && relaunches() < Math.min(round, 3); i += 1) await new Promise((resolve) => setTimeout(resolve, 50));
    if (round <= 3) check(`real run ${round}: the stuck stand-in is killed after the wait, and the relaunch command runs${round === 1 ? " (a damaged history counts as none)" : ""}`, killed && run.code === 0 && relaunches() === round, `code=${run.code}`);
    else check("real run 4 within the hour: killed, but nothing started", killed && run.code === 3 && relaunches() === 3 && /already relaunched 3 time\(s\) in the last hour/.test(fs.readFileSync(logFile, "utf8")), `code=${run.code}`);
  }
  await new Promise((resolve) => server.close(resolve));
  const gone = await runHelper({ ...base, mode: "decide", killAfterMs: null, launch: null, pid: 999_999_999, historyFile: path.join(dir, "h2.json") });
  check("with the display gone the helper answers no (exit 3) after its bounded wait, and tells the dev terminal why", gone.code === 3 && /\[dev\] session-loss relauncher .*did not accept a connection within 1500 ms/.test(gone.stderr), `code=${gone.code} ${gone.stderr}`);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});

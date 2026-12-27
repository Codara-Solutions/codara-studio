// Unit tests for src/main/app-exit.ts: the dev launcher watch (fake pids and
// timers), the single-instance hand-off between a broken holder and a new
// launch (fake clock, a real answer file), and the termination signals that
// quit without the live-work prompt. The source checks at the end pin the
// wiring in index.ts that the module cannot see. The built app is driven by
// test-app-exit-electron.cjs.
//
//   node scripts/test-app-exit.cjs
//
// Exits non-zero on any failed assertion.

const path = require("node:path");
const fs = require("node:fs");
const os = require("node:os");
const esbuild = require("esbuild");

const ROOT = path.resolve(__dirname, "..");
const MODULE_TS = path.join(ROOT, "src", "main", "app-exit.ts");
const INDEX_TS = path.join(ROOT, "src", "main", "index.ts");

let failures = 0;
function check(name, cond, detail) {
  console.log(`${cond ? "  PASS" : "  FAIL"} ${name}${cond || detail === undefined ? "" : ` (${detail})`}`);
  if (!cond) failures += 1;
}

async function load() {
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), "app-exit-test-"));
  const outfile = path.join(outDir, "app-exit.cjs");
  await esbuild.build({ entryPoints: [MODULE_TS], bundle: true, platform: "node", format: "cjs", outfile, logLevel: "silent" });
  return { mod: require(outfile), outDir };
}

function fakeInterval() {
  const timer = { fn: null, ms: null, cleared: false };
  return {
    timer,
    setInterval: (fn, ms) => {
      timer.fn = fn;
      timer.ms = ms;
      return timer;
    },
    clearInterval: (handle) => {
      if (handle === timer) timer.cleared = true;
    },
  };
}

function fakeClock() {
  let now = 1_000;
  return {
    now: () => now,
    sleep: async (ms) => {
      now += ms;
    },
  };
}

async function main() {
  const { mod, outDir } = await load();

  // ── dev launcher watch ──────────────────────────────────────────────────
  check("watches only an unpackaged app on the dev renderer URL", mod.shouldWatchDevParent({ isPackaged: false, rendererUrl: "http://localhost:5173", parentPid: 4242 }));
  check("never watches a packaged app", !mod.shouldWatchDevParent({ isPackaged: true, rendererUrl: "http://localhost:5173", parentPid: 4242 }));
  check("never watches a build that loads its files", !mod.shouldWatchDevParent({ isPackaged: false, rendererUrl: undefined, parentPid: 4242 }));
  check("never watches when launched by init", !mod.shouldWatchDevParent({ isPackaged: false, rendererUrl: "http://localhost:5173", parentPid: 1 }));

  {
    const t = fakeInterval();
    let ppid = 4242;
    const alive = new Set([4242]);
    const gone = [];
    mod.watchParentProcess({ parentPid: 4242, currentParentPid: () => ppid, isAlive: (pid) => alive.has(pid), onGone: (r) => gone.push(r), setInterval: t.setInterval, clearInterval: t.clearInterval });
    check("checks every 2 seconds", t.timer.ms === 2000, t.timer.ms);
    t.timer.fn();
    t.timer.fn();
    check("a live parent is left alone", gone.length === 0);
    ppid = 1;
    t.timer.fn();
    check("a reparent (Linux, macOS) quits", gone.length === 1 && /parent 4242 is gone \(now 1\)/.test(gone[0]), gone.join());
    check("and stops the watch", t.timer.cleared);
    t.timer.fn();
    check("onGone runs once", gone.length === 1);
  }
  {
    const t = fakeInterval();
    const alive = new Set([77]);
    const gone = [];
    mod.watchParentProcess({ parentPid: 77, currentParentPid: () => 77, isAlive: (pid) => alive.has(pid), onGone: (r) => gone.push(r), setInterval: t.setInterval, clearInterval: t.clearInterval, intervalMs: 500 });
    t.timer.fn();
    alive.delete(77);
    t.timer.fn();
    check("a dead parent without a reparent (Windows) quits", gone.length === 1 && gone[0] === "parent 77 is gone", gone.join());
  }
  {
    const t = fakeInterval();
    const gone = [];
    const stop = mod.watchParentProcess({ parentPid: 9, currentParentPid: () => 2, isAlive: () => false, onGone: (r) => gone.push(r), setInterval: t.setInterval, clearInterval: t.clearInterval });
    stop();
    t.timer.fn();
    check("a stopped watch never fires", gone.length === 0 && t.timer.cleared);
  }

  const err = (code) => Object.assign(new Error(code), { code });
  check("a pid that answers signal 0 is alive", mod.isProcessAlive(10, () => {}));
  check("ESRCH is dead", !mod.isProcessAlive(10, () => { throw err("ESRCH"); }));
  check("EPERM is alive (another user's process)", mod.isProcessAlive(10, () => { throw err("EPERM"); }));
  check("pid 0 and negative pids are never probed", !mod.isProcessAlive(0, () => {}) && !mod.isProcessAlive(-5, () => {}));
  check("this process is alive", mod.isProcessAlive(process.pid));
  {
    const { spawnSync } = require("node:child_process");
    const child = spawnSync(process.execPath, ["-e", "process.stdout.write(String(process.pid))"], { encoding: "utf8" });
    check("an exited child is dead", !mod.isProcessAlive(Number(child.stdout)), child.stdout);
  }

  // ── termination signals ─────────────────────────────────────────────────
  {
    // A process-like target that records when Node would install its OS
    // handler: on the first listener of a signal.
    const listeners = new Map();
    const installs = [];
    const target = {
      listeners: (signal) => [...(listeners.get(signal) ?? [])],
      removeAllListeners: (signal) => listeners.delete(signal),
      on: (signal, fn) => {
        const list = listeners.get(signal) ?? [];
        if (list.length === 0) installs.push(signal);
        listeners.set(signal, [...list, fn]);
      },
    };
    const signalExit = () => {};
    target.on("SIGTERM", signalExit);
    installs.length = 0;
    const seen = [];
    const onSignal = (signal) => seen.push(signal);
    const installed = mod.installQuitSignals(onSignal, { platform: "linux", target });
    check("Linux and macOS quit on SIGTERM, SIGINT and SIGHUP", JSON.stringify(installed) === JSON.stringify(["SIGTERM", "SIGINT", "SIGHUP"]), installed.join());
    check("an earlier listener does not keep Node from installing its handler again (after Chromium's)", installs.join() === "SIGTERM,SIGINT,SIGHUP", installs.join());
    check("the earlier listener stays, after ours", target.listeners("SIGTERM").length === 2 && target.listeners("SIGTERM")[0] === onSignal && target.listeners("SIGTERM")[1] === signalExit);
    mod.installQuitSignals(onSignal, { platform: "linux", target });
    check("installing again re-installs without doubling our listener", target.listeners("SIGTERM").length === 2 && target.listeners("SIGINT").length === 1 && installs.length === 6, `${target.listeners("SIGTERM").length} ${installs.length}`);
    target.listeners("SIGTERM")[0]("SIGTERM");
    target.listeners("SIGHUP")[0]("SIGHUP");
    check("each signal reaches the quit", JSON.stringify(seen) === JSON.stringify(["SIGTERM", "SIGHUP"]), seen.join());
    const win = mod.installQuitSignals(() => {}, { platform: "win32", target });
    check("Windows adds SIGBREAK", win.includes("SIGBREAK") && win.includes("SIGINT"), win.join());
  }

  // ── single-instance hand-off ────────────────────────────────────────────
  const nonce = "0f8e3c2a-1b4d-4e6f-9a7b-5c3d2e1f0a9b";
  check("the nonce is read from additionalData", mod.handoffNonceOf({ codaraHandoff: nonce }) === nonce);
  check("anything else carries no nonce", mod.handoffNonceOf(null) === null && mod.handoffNonceOf({ codaraHandoff: "../../x" }) === null && mod.handoffNonceOf("x") === null);
  {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "handoff-"));
    check("no answer before the holder writes one", mod.readHandoffAnswer(dir, nonce) === null);
    mod.writeHandoffAnswer(dir, nonce, "quitting");
    check("the holder's answer is read back", mod.readHandoffAnswer(dir, nonce) === "quitting");
    check("an answer to another launch is not ours", mod.readHandoffAnswer(dir, "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee") === null);
    check("no temp file is left", fs.readdirSync(dir).join() === mod.HANDOFF_FILE, fs.readdirSync(dir).join());
    fs.writeFileSync(path.join(dir, mod.HANDOFF_FILE), "{not json");
    check("a torn file is no answer", mod.readHandoffAnswer(dir, nonce) === null);
    mod.writeHandoffAnswer(dir, nonce, "quitting");
    check("the answer names the holder's pid", mod.readHandoffHolderPid(dir, nonce) === process.pid);
    check("but not to another launch", mod.readHandoffHolderPid(dir, "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee") === null);
    fs.rmSync(dir, { recursive: true, force: true });
  }
  {
    const clock = fakeClock();
    let requests = 0;
    const got = await mod.acquireLockAfterHandoff({ ...clock, requestLock: () => (requests += 1, true), readAnswer: () => "focused" });
    check("a healthy holder keeps the lock and is not asked again", got === false && requests === 0, `${got} ${requests}`);
  }
  {
    const clock = fakeClock();
    let requests = 0;
    const start = clock.now();
    const got = await mod.acquireLockAfterHandoff({ ...clock, requestLock: () => (requests += 1, true), readAnswer: () => null });
    check("no answer (an older Codara) quits as before, within a second", got === false && requests === 0 && clock.now() - start <= 1100, `${got} ${requests} ${clock.now() - start}`);
  }
  {
    const clock = fakeClock();
    let requests = 0;
    const got = await mod.acquireLockAfterHandoff({ ...clock, requestLock: () => (requests += 1) >= 3, readAnswer: () => "quitting" });
    check("a broken holder hands over: the lock is retried until it is free", got === true && requests === 3, `${got} ${requests}`);
  }
  {
    const clock = fakeClock();
    let reads = 0;
    let requests = 0;
    const got = await mod.acquireLockAfterHandoff({ ...clock, requestLock: () => (requests += 1) >= 2, readAnswer: () => ((reads += 1) >= 4 ? "quitting" : null) });
    check("an answer that lands a moment later still counts", got === true && reads === 4, `${got} ${reads}`);
  }
  {
    const clock = fakeClock();
    let requests = 0;
    const start = clock.now();
    const got = await mod.acquireLockAfterHandoff({ ...clock, requestLock: () => (requests += 1, false), readAnswer: () => "quitting" });
    const waited = clock.now() - start;
    check("a holder that never lets go is given up on after 15 s", got === false && waited >= 15_000 && waited <= 15_500, `${got} ${waited}`);
    check("retrying every 250 ms", requests >= 55 && requests <= 61, requests);
  }

  {
    const { spawn } = require("node:child_process");
    const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 300)"], { stdio: "ignore" });
    const started = Date.now();
    const gone = await mod.waitForProcessExit(child.pid, 5_000, 20);
    check("the wait ends when the holder's process is gone", gone && Date.now() - started >= 200, `${gone} ${Date.now() - started} ms`);
    const lingering = spawn(process.execPath, ["-e", "setTimeout(() => {}, 5000)"], { stdio: "ignore" });
    check("and gives up on one that stays", (await mod.waitForProcessExit(lingering.pid, 200, 20)) === false);
    lingering.kill();
  }

  // ── after the quit: what holds the process, and the hand-over backstop ──
  check("active resources are named by type and count, most common first", mod.describeActiveResources(["Timeout", "FSReqCallback", "Timeout", "TCPSocketWrap", "Timeout"]) === "Timeout x3, FSReqCallback x1, TCPSocketWrap x1", mod.describeActiveResources(["Timeout", "FSReqCallback", "Timeout", "TCPSocketWrap", "Timeout"]));
  check("an empty loop says none", mod.describeActiveResources([]) === "none");
  check("a type never carries a path or URL", !/[/:]/.test(mod.describeActiveResources(["/Users/someone/secret", "http://127.0.0.1:1/x"])), mod.describeActiveResources(["/Users/someone/secret", "http://127.0.0.1:1/x"]));
  {
    const logged = [];
    let pending = null;
    let unrefd = false;
    mod.armQuitStallReport({
      cleanupDoneAt: 1_000,
      now: () => 6_200,
      phase: () => "will-quit",
      resources: () => ["Timeout", "Timeout", "PipeWrap"],
      windows: () => 1,
      log: (line) => logged.push(line),
      setTimeout: (fn, ms) => {
        pending = { fn, ms };
        return { unref: () => (unrefd = true) };
      },
    });
    check("the stall report waits QUIT_STALL_REPORT_MS and never keeps the loop alive", pending?.ms === mod.QUIT_STALL_REPORT_MS && unrefd && logged.length === 0);
    pending.fn();
    check("then names the step reached and what is on the loop", logged.length === 1 && /^still alive 5200 ms after quit cleanup done \(pid \d+, last step: will-quit, windows: 1\): active handles and requests: Timeout x2, PipeWrap x1$/.test(logged[0]), logged[0]);
  }
  {
    const held = setTimeout(() => {}, 10_000);
    const line = await new Promise((resolve) => {
      mod.armQuitStallReport({ cleanupDoneAt: Date.now(), phase: () => "quit cleanup done", resources: () => process.getActiveResourcesInfo(), windows: () => 0, log: resolve, delayMs: 20 });
    });
    clearTimeout(held);
    check("with a real loop it names the real resources by type", /active handles and requests: .*Timeout x\d/.test(line) && !/[/\\]/.test(line.split("requests: ")[1]), line);
  }
  const broken = { reason: mod.HANDOVER_QUIT_REASON, windowCannotLoad: true, liveWork: false, promptOpen: false };
  check("the backstop arms for a broken instance handed over with nothing live", mod.shouldArmQuitBackstop(broken));
  check("never with live work", !mod.shouldArmQuitBackstop({ ...broken, liveWork: true }));
  check("never for a healthy window", !mod.shouldArmQuitBackstop({ ...broken, windowCannotLoad: false }));
  check("never with the live-work prompt open", !mod.shouldArmQuitBackstop({ ...broken, promptOpen: true }));
  check("never on a signal, the dev launcher or an ordinary quit", !mod.shouldArmQuitBackstop({ ...broken, reason: "received SIGTERM" }) && !mod.shouldArmQuitBackstop({ ...broken, reason: "dev launcher parent 1 is gone" }) && !mod.shouldArmQuitBackstop({ ...broken, reason: null }));
  check("Windows gets no outside watcher", mod.armQuitBackstop({ pid: process.pid, logFile: "/dev/null", why: "test", platform: "win32", spawn: () => { throw new Error("spawned"); } }) === null);
  if (process.platform !== "win32") {
    const { spawn } = require("node:child_process");
    const logDir = fs.mkdtempSync(path.join(os.tmpdir(), "app-exit-backstop-"));
    const logFile = path.join(logDir, "main.log");
    const stuck = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore" });
    const stuckExit = new Promise((resolve) => stuck.once("exit", (code, signal) => resolve(signal)));
    const startedAt = Date.now();
    const watcher = mod.armQuitBackstop({ pid: stuck.pid, logFile, afterMs: 1_000, why: "test backstop" });
    check("the outside watcher starts", Number.isInteger(watcher), watcher);
    const signal = await Promise.race([stuckExit, new Promise((resolve) => setTimeout(() => resolve("timeout"), 8_000).unref())]);
    const log = fs.existsSync(logFile) ? fs.readFileSync(logFile, "utf8") : "";
    check("and kills a process still alive past its limit", signal === "SIGKILL" && Date.now() - startedAt >= 900, `${signal} after ${Date.now() - startedAt} ms`);
    check("after logging why, with its state", new RegExp(`\\[lifecycle\\] quit backstop: pid ${stuck.pid} still alive 1 s after quit cleanup done \\(state [A-Za-z+<>]+\\): forcing exit \\(test backstop\\)\\n$`).test(log), log);
    if (signal === "timeout") stuck.kill("SIGKILL");
    const quick = spawn(process.execPath, ["-e", "setTimeout(() => {}, 200)"], { stdio: "ignore" });
    const quickExit = new Promise((resolve) => quick.once("exit", (code, sig) => resolve({ code, sig })));
    const quickLog = path.join(logDir, "quick.log");
    const quickWatcher = mod.armQuitBackstop({ pid: quick.pid, logFile: quickLog, afterMs: 2_000, why: "test backstop" });
    const quickResult = await quickExit;
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    check("a process that exits on its own is left alone and nothing is logged", quickResult.code === 0 && !fs.existsSync(quickLog) && !mod.isProcessAlive(quickWatcher), `${JSON.stringify(quickResult)} log=${fs.existsSync(quickLog)} watcher alive=${mod.isProcessAlive(quickWatcher)}`);
    // Without `ps` the watcher cannot tell a reused pid from the original, so it must give up, not kill.
    const blind = spawn(process.execPath, ["-e", "setTimeout(() => {}, 4000)"], { stdio: "ignore" });
    const blindLog = path.join(logDir, "blind.log");
    const blindWatcher = spawn("/bin/sh", ["-c", mod.QUIT_BACKSTOP_SCRIPT, "codara-quit-backstop", String(blind.pid), blindLog, "1", "test backstop"], { stdio: "ignore", env: { PATH: path.join(logDir, "no-such-bin") } });
    const blindCode = await new Promise((resolve) => blindWatcher.once("exit", (code) => resolve(code)));
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    check("a watcher that cannot read the start time gives up and kills nothing", blindCode === 0 && mod.isProcessAlive(blind.pid) && !fs.existsSync(blindLog), `code=${blindCode} alive=${mod.isProcessAlive(blind.pid)} log=${fs.existsSync(blindLog)}`);
    blind.kill("SIGKILL");
    fs.rmSync(logDir, { recursive: true, force: true });
  }

  // ── exits nobody logged ─────────────────────────────────────────────────
  check("the lock holder is read from SingletonLock", mod.readSingletonLockPid("/fake-user-data", (p) => (p === path.join("/fake-user-data", "SingletonLock") ? "fake-host-name-4242" : "")) === 4242);
  check("no lock, or a lock without a pid, names no holder", mod.readSingletonLockPid("/fake-user-data", () => { throw new Error("ENOENT"); }) === null && mod.readSingletonLockPid("/fake-user-data", () => "fake-host") === null);
  check("a quick lock request says nothing", mod.describeSlowLock({ ms: mod.SLOW_LOCK_MS - 1, owned: true, holderPid: 4242, holderAlive: false }) === null);
  const slow = mod.describeSlowLock({ ms: 20_150, owned: true, holderPid: 4242, holderAlive: false });
  check("a slow one names the wait, the outcome and the holder Chromium killed", /^the single-instance lock request took 20150 ms \(taken; holder pid 4242 gone\): Chromium waits up to 20 s for a holder that does not answer, then kills it$/.test(slow ?? ""), slow);
  check("and says when nothing named a holder", /\(not taken; no holder named in the lock\)/.test(mod.describeSlowLock({ ms: 3000, owned: false, holderPid: null, holderAlive: false }) ?? ""));

  const present = new Set(["/fake-run/wayland-1", "/fake-run/bus", "/tmp/.X11-unix/X7", "/fake-bus/socket"]);
  const exists = (p) => present.has(p);
  check("the Wayland socket is found under XDG_RUNTIME_DIR, the bus at its default", mod.describeSessionSockets({ platform: "linux", display: "wayland", env: { WAYLAND_DISPLAY: "wayland-1", XDG_RUNTIME_DIR: "/fake-run" }, exists }) === "wayland display socket present, session bus socket present");
  check("a socket that went away reads gone", mod.describeSessionSockets({ platform: "linux", display: "wayland", env: { WAYLAND_DISPLAY: "wayland-2", XDG_RUNTIME_DIR: "/fake-run", DBUS_SESSION_BUS_ADDRESS: "unix:path=/fake-bus/gone,guid=00" }, exists }) === "wayland display socket gone, session bus socket gone");
  check("a local X display and a bus path from the address", mod.describeSessionSockets({ platform: "linux", display: "x11", env: { DISPLAY: ":7.0", DBUS_SESSION_BUS_ADDRESS: "unix:path=/fake-bus/socket" }, exists }) === "x11 display socket present, session bus socket present");
  check("a remote display and an abstract bus cannot be looked at", mod.describeSessionSockets({ platform: "linux", display: "x11", env: { DISPLAY: "fake-host:10.0", DBUS_SESSION_BUS_ADDRESS: "unix:abstract=/tmp/dbus-fake" }, exists }) === "x11 display socket unknown, session bus socket unknown");
  check("the line names no paths", !/\//.test(mod.describeSessionSockets({ platform: "linux", display: "wayland", env: { WAYLAND_DISPLAY: "wayland-1", XDG_RUNTIME_DIR: "/fake-run" }, exists })));

  const sockets = () => "wayland display socket present, session bus socket present";
  check("Studio's own quit is not reported as unrequested", mod.describeUnrequestedQuit({ beforeQuit: true, studioExit: null, sockets, platform: "linux" }) === null);
  check("nor an exit Studio called with its reason", mod.describeUnrequestedQuit({ beforeQuit: false, studioExit: "fake reason", sockets, platform: "linux" }) === null);
  const unrequested = mod.describeUnrequestedQuit({ beforeQuit: false, studioExit: null, sockets, platform: "linux" });
  check("a quit nobody in Studio started names Electron's session-loss exit and the sockets", /^quit not started by Studio \(no before-quit, no will-quit, no exit call of its own\): Electron ends the app this way when the display server or session bus connection is lost \(wayland display socket present, session bus socket present\)$/.test(unrequested ?? ""), unrequested);
  check("a failing socket probe still leaves the line", /\(sockets unknown\)$/.test(mod.describeUnrequestedQuit({ beforeQuit: false, studioExit: null, sockets: () => { throw new Error("probe"); }, platform: "linux" }) ?? ""));
  check("elsewhere it names no Linux cause", /: Electron or a dependency ended the app$/.test(mod.describeUnrequestedQuit({ beforeQuit: false, studioExit: null, sockets, platform: "darwin" }) ?? ""));
  // Issue 331: the probe reported once a minute, so the seconds before a lost
  // display connection were never written.
  const mainThread = () => "event loop over the last 26.0 s: p50 0.2 ms, p99 120 ms, max 1.4 s, last sample 30 ms ago; last watchdog heartbeat 240 ms ago";
  const withState = mod.describeUnrequestedQuit({ beforeQuit: false, studioExit: null, sockets, mainThread, platform: "linux" });
  check("the line ends with what the main thread did just before", /\(wayland display socket present, session bus socket present\); main thread before it: event loop over the last 26\.0 s: .*; last watchdog heartbeat 240 ms ago$/.test(withState ?? ""), withState);
  check("on every platform", /ended the app; main thread before it: event loop/.test(mod.describeUnrequestedQuit({ beforeQuit: false, studioExit: null, sockets, mainThread, platform: "darwin" }) ?? ""));
  check("a failing main-thread read still leaves the line", /\(wayland display socket present, session bus socket present\)$/.test(mod.describeUnrequestedQuit({ beforeQuit: false, studioExit: null, sockets, mainThread: () => { throw new Error("probe"); }, platform: "linux" }) ?? ""));

  // ── wiring in index.ts ──────────────────────────────────────────────────
  const index = fs.readFileSync(INDEX_TS, "utf8");
  // An exit that writes nothing leaves main.log ending on a bare quit line.
  const exitCalls = index.match(/^\s*(?:app|process)\.exit\(/gm) ?? [];
  check("every exit Studio makes goes through exitWithReason", exitCalls.length === 1 &&/function exitWithReason\(reason: string\): void \{\s*studioExitReason = reason;\s*logMainSync\("lifecycle", `\$\{reason\}: exiting \(pid \$\{process\.pid\}\)`\);\s*app\.exit\(0\);/.test(index), `${exitCalls.length} exit calls`);
  check("the quit handler passes the main thread's state from diagnostics", /describeUnrequestedQuit\(\{[^}]*\}\),\s*mainThread: describeMainThreadBeforeQuit,\s*\}\);/.test(index) && /import \{[^}]*\bdescribeMainThreadBeforeQuit\b[^}]*\} from "\.\/diagnostics";/.test(index));
  check("the quit handler reports a quit Studio did not start, before the quit line",/app\.on\("quit", \(_event, exitCode\) => \{[\s\S]{0,200}describeUnrequestedQuit\(\{\s*beforeQuit: cleanupRan,\s*studioExit: studioExitReason,[\s\S]{0,300}if \(unrequested\) logMainSync\("lifecycle", [\s\S]{0,80}quitStep = "quit";\s*logMainSync\(/.test(index));
  check("a main window destroyed while not quitting is written at once", /windowForEvents\.once\("closed", \(\) => \{[\s\S]{0,400}if \(!isQuitting && !studioExitReason\) \{[\s\S]{0,200}logMainSync\("lifecycle", `main window closed while Studio was not quitting/.test(index));
  const allClosed = index.slice(index.indexOf('app.on("window-all-closed"'), index.indexOf("const codexSessionTracker"));
  check("every window closed while not quitting says what follows", /logMain\("lifecycle", "every window closed while not quitting: running on in the background"\);\s*return;/.test(allClosed) && /logMain\("lifecycle", "every window closed while not quitting: quitting"\);\s*app\.quit\(\);/.test(allClosed));
  check("a slow lock request is logged with its holder", /const lockHolderBefore = [^;]*readSingletonLockPid\(app\.getPath\("userData"\)\);\s*const lockRequestedAt = Date\.now\(\);/.test(index) && /if \(slowLock\) logMainSync\("lifecycle", /.test(index));
  const ready = index.slice(index.indexOf("app.whenReady().then(async () => {"));
  check("the signal handlers are installed after ready (Chromium's would win before)", ready.indexOf("installQuitSignals(onQuitSignal);") !== -1 && index.indexOf("installQuitSignals(onQuitSignal)") > index.indexOf("app.whenReady().then(async () => {"));
  // A second install closes the handle a caught signal is waiting on, and the
  // app then ignores that SIGTERM (issue #170).
  check("and installed only once", (index.match(/installQuitSignals\(/g) ?? []).length === 1, (index.match(/installQuitSignals\(/g) ?? []).length);
  check("a signal quits without the prompt", /function onQuitSignal\(signal: NodeJS\.Signals\): void \{\s*quitWithoutPrompt\(`received \$\{signal\}`\);/.test(index));
  const forced = index.slice(index.indexOf("function quitWithoutPrompt("), index.indexOf("function confirmQuitWithLiveWork("));
  check("the forced quit confirms live work and closes an open prompt before it quits", forced.indexOf("quitWithLiveWorkConfirmed = true;") !== -1 && forced.indexOf("quitPrompt?.abort();") !== -1 && forced.indexOf("quitWithLiveWorkConfirmed = true;") < forced.indexOf("app.quit();"));
  check("the forced quit is logged with the live work it skipped", /logMain\("lifecycle", `\$\{reason\}: quitting without the live-work prompt \(live: /.test(forced));
  check("the live-work prompt never blocks the main thread", !/showMessageBoxSync|showErrorBox\(/.test(index));
  check("the dev launcher watch is gated on the dev renderer URL", /shouldWatchDevParent\(\{\s*isPackaged: app\.isPackaged,\s*rendererUrl: process\.env\.ELECTRON_RENDERER_URL,/.test(index));
  check("the boot parent is recorded at load", /const bootParentPid = process\.ppid;/.test(index));
  const handoff = index.slice(index.indexOf("void lockHandoff?.then("), index.indexOf("app.on(\"second-instance\""));
  check("a launch that lost the lock exits without waiting for ready (macOS never sends it), saying why", /if \(!tookOver\) \{\s*exitWithReason\(`a new launch found Studio running, which kept the single-instance lock \(its answer: \$\{answer\}\)`\);/.test(handoff));
  check("on macOS a launch handed the lock starts over once the holder is gone", handoff.indexOf("waitForProcessExit(holder") < handoff.indexOf("app.releaseSingleInstanceLock();") && handoff.indexOf("app.releaseSingleInstanceLock();") < handoff.indexOf("app.relaunch({") && handoff.indexOf("app.relaunch({") < handoff.lastIndexOf("exitWithReason("));
  // Finder's files reach a macOS launch as events, after its lock request.
  const lost = handoff.slice(handoff.indexOf("if (!owned) {"), handoff.indexOf("} else {"));
  check("a launch that lost the lock sends on files that came as events before it exits", lost.indexOf("await takeLateOpenPaths(lateOpenPathsWaitMs)") !== -1 && lost.indexOf("await takeLateOpenPaths(") < lost.indexOf("await forwardOpenPaths(latePaths,") && lost.indexOf("await forwardOpenPaths(latePaths,") < lost.indexOf("exitWithReason("));
  check("and one that starts over passes them to its fresh launch", /latePaths = await takeLateOpenPaths\(lateOpenPathsWaitMs\);\s*\}\s*app\.releaseSingleInstanceLock\(\);\s*app\.relaunch\(\{ args: relaunchWithPendingPaths\(process\.argv\.slice\(1\), latePaths\) \}\);/.test(handoff));
  check("boot recovery carries pending files", index.includes("app.relaunch({ args: relaunchWithPendingPaths([...process.argv.slice(1), RELAUNCHED_FLAG]) })"));
  check("a launch before ready (a macOS relaunch wait) never opens the window", /function showMainWindow\(\): void \{[^}]*if \(!app\.isReady\(\)\) return;/.test(index));
  check("the lock carries the hand-off nonce", /const lockData = \{ codaraHandoff: handoffNonce,/.test(index) && (index.match(/app\.requestSingleInstanceLock\((?:lockData|\{ \.\.\.data \})\)/g) ?? []).length === (index.match(/app\.requestSingleInstanceLock\(/g) ?? []).length);
  check("SPARK_ALLOW_MULTI still skips the lock and the hand-off", /process\.env\.SPARK_ALLOW_MULTI === "1" \|\|\s*app\.requestSingleInstanceLock/.test(index) && /if \(process\.env\.SPARK_ALLOW_MULTI !== "1"\) \{\s*app\.on\("second-instance"/.test(index));
  const second = index.slice(index.indexOf("function onSecondInstance("), index.indexOf("function onSecondInstance(") + 1200);
  check("a broken holder answers quitting before it quits", second.indexOf('writeHandoffAnswer(userData, nonce, "quitting");\n    quitWithoutPrompt(') !== -1);
  check("a healthy holder answers focused and shows its window", /writeHandoffAnswer\(userData, nonce, "focused"\);\s*receiveOpenPaths\(openPaths, nonce\);/.test(second) && /function receiveOpenPaths\([^{]*\{\s*queueOpenPaths\(paths, launchId\);\s*(?:\/\/[^\n]*\s*)?if \(!bootCreatedWindow\) return;\s*if \(cleanupRan \|\| forcedQuitReason\) \{\s*logMainSync\([^\n]*\);\s*return;\s*\}\s*showMainWindow\(\);/.test(index));
  const cleanup = index.slice(index.indexOf('app.on("before-quit"'), index.indexOf("const plainQuit = "));
  check("the quit cleanup logs its end per pid, on disk, before the window closes (test-app-exit-electron waits on it)", /logMain\("lifecycle", `quit cleanup done \(pid \$\{process\.pid\}, /.test(cleanup) && cleanup.indexOf("await flushMainLog();") > cleanup.indexOf("quit cleanup done") && cleanup.indexOf("await flushMainLog();") < cleanup.indexOf("} finally {"));
  const bootFailure = index.slice(index.indexOf("function onBootFailure("), index.indexOf("let bootDialogOpen = false;"));
  check("a boot failure while quitting neither reloads nor opens a dialog", bootFailure.indexOf("if (isQuitting) return;") !== -1 && bootFailure.indexOf("if (isQuitting) return;") < bootFailure.indexOf("bootFailures += 1;"));
  check("the boot dialog goes through the non-blocking message box", bootFailure.includes("void showMessageBoxWithoutBlocking({"));
  const helper = index.slice(index.indexOf("function showMessageBoxWithoutBlocking("), index.indexOf("function showMessageBoxWithoutBlocking(") + 1500);
  check("which attaches it to the window (with no parent, macOS runs it modally and blocks signals, #170)", helper.includes("dialog.showMessageBox(parent, options)"));
  check("and on macOS shows nothing rather than a parentless one", helper.indexOf('if (process.platform === "darwin")') !== -1 && helper.indexOf("return Promise.resolve(null);") > helper.indexOf('if (process.platform === "darwin")') && helper.indexOf("return Promise.resolve(null);") < helper.indexOf("dialog.showMessageBox(options)"));
  const boxes = index.match(/\.showMessageBox\(/g) ?? [];
  const inHelper = helper.match(/\.showMessageBox\(/g) ?? [];
  check("every message box goes through it, the live-work prompt too", boxes.length === inHelper.length && /void showMessageBoxWithoutBlocking\(\{ \.\.\.options, signal: asking\.signal \}\)/.test(index), `${boxes.length} in index.ts, ${inHelper.length} in the helper`);
  const second2 = index.slice(index.indexOf("function onSecondInstance("), index.indexOf("// ── Renderer-entry self-check"));
  check("the hand-over decides on the backstop from live work and the prompt before it quits", /quitBackstopWanted = shouldArmQuitBackstop\(\{[\s\S]*liveWork: hasLiveWork\(currentLiveWork\(\)\),\s*promptOpen: quitPrompt !== null,\s*\}\);\s*if \(nonce\) writeHandoffAnswer\(userData, nonce, "quitting"\);\s*quitWithoutPrompt\(HANDOVER_QUIT_REASON\);/.test(second2));
  check("it is the only place that wants it", (index.match(/(?<!let )quitBackstopWanted = /g) ?? []).length === 1);
  const afterDone = cleanup.slice(cleanup.indexOf("quit cleanup done (pid"), cleanup.indexOf("} catch (err) {"));
  check("after the cleanup is on disk, the stall report is armed for every quit", afterDone.indexOf("await flushMainLog();") < afterDone.indexOf("armQuitStallReport({") && afterDone.includes("resources: () => process.getActiveResourcesInfo(),"));
  check("and the backstop only when wanted and the window still cannot load", /if \(quitBackstopWanted && rendererCannotBoot\(\)\) \{\s*const watcher = armQuitBackstop\(/.test(afterDone) && afterDone.indexOf("await flushMainLog();") < afterDone.indexOf("armQuitBackstop("));
  check("will-quit and quit are written at once (Node is gone right after)", /app\.on\("will-quit", \(\) => \{\s*quitStep = "will-quit";\s*logMainSync\(/.test(index) && /app\.on\("quit", \(_event, exitCode\) => \{[\s\S]{0,700}quitStep = "quit";\s*logMainSync\(/.test(index));
  check("the final close after cleanup is time-boxed", /const lastResort = setTimeout\(\(\) => \{[\s\S]{0,160}exitWithReason\("the window did not close 3 s after the quit cleanup: forcing the exit"\);\s*\}, 3000\);/.test(index));
  check("and so is the cleanup itself", /const hardExitTimer = setTimeout\(\(\) => \{[\s\S]{0,200}exitWithReason\("the quit cleanup was still running after 5 s: forcing the exit"\);\s*\}, 5000\);/.test(index));

  fs.rmSync(outDir, { recursive: true, force: true });
  if (failures) {
    console.error(`\n${failures} check(s) failed`);
    process.exit(1);
  }
  console.log("\napp-exit: all checks passed");
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});

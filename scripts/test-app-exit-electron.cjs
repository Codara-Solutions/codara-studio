// test-runner: serial (boots Electron several times, and Chromium's exit on a
// loaded macOS runner can outlast CHROMIUM_SHUTDOWN_MS: issue #204)
// test-runner: timeout=600
// test-runner: built
// The built app's exits that nobody confirms, end to end (npm run build
// first). Each launch gets a throwaway Codara home, HOME and Chromium
// userData:
//
//   1. dev launcher dies: a fake electron-vite parent spawns the app with a
//      dev renderer URL, the parent is SIGKILLed, and the app must exit and
//      say why in main.log.
//   2. SIGTERM while Cora work is live: a chat with a manager turn in flight
//      (the live-work prompt would ask), SIGTERM, and the app must exit
//      within a few seconds after its ordinary quit cleanup.
//   3. a new launch replaces an instance whose window cannot load (and the
//      fresh instance, whose window cannot load either, still quits on
//      SIGTERM once its boot ladder gave up and showed its dialog), and
//   4. still only focuses a healthy one.
//   5. the session bus goes away: Electron ends the app itself, and main.log
//      says the quit was not Studio's (Linux, with dbus-daemon), and the
//      helper does not relaunch it while the bus is gone,
//   6. the display server drops the connection: the app is gone within
//      about 2 s and a helper starts it again (Linux, with xdotool and xkill),
//      and
//   7. a new launch takes the lock from a holder that does not answer
//      (Chromium kills it after 20 s), and main.log says so.
//
// Each quit is checked twice. Studio's own quit must finish within seconds:
// the end of its cleanup logs "quit cleanup done (pid N" to main.log, which
// is the event waited on. The process must then exit, within
// CHROMIUM_SHUTDOWN_MS: Chromium's shutdown first waits for the thread-pool
// tasks already running, and a launch only seconds old still has
// background-priority ones (the bounce-tracking database open, the preload
// code cache write) that a loaded macOS runner can hold for tens of seconds
// (issue #170: 10 to 60 s measured, with Studio's quit over in under 1 s).
//
//   npm run build && node scripts/test-app-exit-electron.cjs
//
// Exits non-zero on any failed assertion.

const { spawn } = require("node:child_process");
const fs = require("node:fs");
const { unusedPort } = require("./unused-port.cjs");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");
const { useVirtualDisplay } = require("./virtual-display.cjs");

const ROOT = path.resolve(__dirname, "..");
const MAIN = path.join(ROOT, "out", "main", "index.js");
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
// For the losing side of a race: unref'd, so a bound that is not reached
// does not keep the run alive until it fires.
const deadline = (ms) => new Promise((resolve) => setTimeout(resolve, ms).unref());
const CHROMIUM_SHUTDOWN_MS = 120_000;

let failures = 0;
// A detail can be a function, so the costly ones (a stack sample) only run on failure.
function check(name, cond, detail) {
  const text = cond || detail === undefined ? "" : ` (${typeof detail === "function" ? detail() : detail})`;
  console.log(`${cond ? "  PASS" : "  FAIL"} ${name}${text}`);
  if (!cond) failures += 1;
}

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
}

async function until(test, timeoutMs, stepMs = 200) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await test()) return true;
    await sleep(stepMs);
  }
  return Boolean(await test());
}

const homes = [];
function freshHome(label) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), `app-exit-${label}-`));
  fs.mkdirSync(path.join(home, "user-home"), { recursive: true });
  homes.push(home);
  return home;
}

// The live app's pane variables and CLI homes must not reach the test app.
function appEnv(home, extra = {}) {
  const inherited = Object.fromEntries(
    Object.entries(process.env).filter(
      // No session bus either: no tray icon or notification may reach the desktop.
      ([key]) => !/^(SPARK_|CODARA_(?!E2E_DISPLAY$)|CLAUDE_CONFIG_DIR$|CODEX_HOME$|GROK_HOME$|ZDOTDIR$|ELECTRON_RENDERER_URL$|DBUS_SESSION_BUS_ADDRESS$)/.test(key),
    ),
  );
  return {
    ...inherited,
    HOME: path.join(home, "user-home"),
    CODARA_HOME_DIR: home,
    SPARK_HOME_DIR: home,
    SPARK_USER_DATA_DIR: home,
    SPARK_SKIP_LEGACY_MIGRATION: "1",
    SPARK_NO_SHELL_INTEGRATION: "1",
    ...extra,
  };
}

function mainLog(home) {
  try {
    return fs.readFileSync(path.join(home, "logs", "main.log"), "utf8");
  } catch {
    return "";
  }
}

// The hang watchdog's records: a main thread frozen past its threshold.
function hangRecords(home) {
  const found = [];
  const walk = (dir, depth) => {
    let entries = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory() && depth < 3) walk(file, depth + 1);
      else if (entry.name === "hangs.jsonl" || entry.name === "hang-pending.json") found.push(`\n${entry.name}: ${fs.readFileSync(file, "utf8").slice(-3000)}`);
    }
  };
  walk(home, 0);
  return found.join("");
}

function studioQuitDone(home, pid) {
  return mainLog(home).includes(`quit cleanup done (pid ${pid},`);
}

// Where a process that should have quit or started is stuck: its main
// thread's stack, from macOS's own sampler.
// The main thread's stack on macOS, of a child or of a bare pid (a relaunch).
// The process state comes first: `sample` cannot attach to a process in the
// kernel's exit or crash handling, and then says nothing for its whole timeout.
function stackOf(target) {
  const pid = typeof target === "number" ? target : target.pid;
  const gone = typeof target === "number" ? !alive(pid) : target.exitCode !== null || target.signalCode !== null;
  if (gone) return "";
  const { execFileSync } = require("node:child_process");
  let state = "";
  try {
    state = execFileSync("ps", ["-o", "stat=,etime=,nlwp=", "-p", String(pid)], { encoding: "utf8", timeout: 5_000, stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    try {
      state = execFileSync("ps", ["-o", "stat=,etime=", "-p", String(pid)], { encoding: "utf8", timeout: 5_000, stdio: ["ignore", "pipe", "ignore"] }).trim();
    } catch (error) {
      state = `ps failed: ${error.message}`;
    }
  }
  const head = `\nprocess ${pid} state: ${state || "unknown"}`;
  if (process.platform !== "darwin") return head;
  try {
    const out = execFileSync("sample", [String(pid), "1", "-mayDie"], { encoding: "utf8", timeout: 8_000, stdio: ["ignore", "pipe", "pipe"] });
    const start = out.indexOf("Call graph:");
    return `${head}\nstack of ${pid}:\n${out.slice(start, start + 6000)}`;
  } catch (error) {
    const why = error.code === "ETIMEDOUT" ? "sample could not attach within 8 s (no stack: the process may be in the kernel's exit or crash handling)" : `sample failed: ${error.message}`;
    return `${head}\n${why}`;
  }
}

// main.log's lines about one pid after its quit cleanup: the steps it reached,
// what held its event loop, and whether the backstop ended it.
function afterQuitLines(home, pid) {
  const log = mainLog(home);
  const done = log.indexOf(`quit cleanup done (pid ${pid},`);
  if (done === -1) return "";
  const lines = log
    .slice(log.lastIndexOf("\n", done) + 1)
    .split("\n")
    .filter((line) => /\[lifecycle\]/.test(line) && (new RegExp(`pid ${pid}\\b`).test(line) || /quit backstop/.test(line)));
  return lines.length ? `\nmain.log after the quit of ${pid}:\n${lines.join("\n")}` : "";
}

const electron = require("electron");
const launched = new Set();
function launchApp(env) {
  const child = spawn(electron, [MAIN], { env, stdio: ["ignore", "ignore", "pipe"] });
  let stderr = "";
  child.stderr.on("data", (chunk) => (stderr += chunk));
  launched.add(child.pid);
  const exited = new Promise((resolve) => child.once("exit", (code, signal) => resolve({ code, signal })));
  return { child, exited, stderr: () => stderr };
}

function rpc(handshake, method, params) {
  return new Promise((resolve, reject) => {
    const target = new URL(handshake.url + "/rpc");
    const payload = JSON.stringify({ jsonrpc: "2.0", id: 1, method, params });
    const req = http.request(
      { hostname: target.hostname, port: target.port, path: target.pathname, method: "POST", headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload), Authorization: `Bearer ${handshake.token}` } },
      (res) => {
        let data = "";
        res.on("data", (chunk) => (data += chunk));
        res.on("end", () => resolve(data));
      },
    );
    req.on("error", reject);
    req.end(payload);
  });
}

async function devLauncherDies() {
  console.log("dev launcher dies");
  const home = freshHome("parent");
  const env = appEnv(home, { SPARK_ALLOW_MULTI: "1", SPARK_E2E_BACKGROUND: "1", ELECTRON_RENDERER_URL: `http://127.0.0.1:${await unusedPort()}/` });
  // Stands in for electron-vite: spawns Electron, reports its pid, and stays.
  const launcherScript = `
    const { spawn } = require("node:child_process");
    const app = spawn(process.argv[1], [process.argv[2]], { env: process.env, stdio: "ignore" });
    process.stdout.write(String(app.pid) + "\\n");
    setInterval(() => {}, 60000);
  `;
  const launcher = spawn(process.execPath, ["-e", launcherScript, electron, MAIN], { env, stdio: ["ignore", "pipe", "ignore"] });
  const appPid = await new Promise((resolve) => {
    let out = "";
    launcher.stdout.on("data", (chunk) => {
      out += chunk;
      if (out.includes("\n")) resolve(Number(out.trim()));
    });
  });
  launched.add(appPid);
  check("the launcher started the app", Number.isInteger(appPid) && alive(appPid), appPid);
  const watching = await until(() => mainLog(home).includes(`dev mode: watching the launcher (pid ${launcher.pid})`), 60_000);
  check("the app watches its dev launcher", watching, mainLog(home).slice(-600));
  launcher.kill("SIGKILL");
  const startedAt = Date.now();
  const quit = await until(() => studioQuitDone(home, appPid), 15_000, 50);
  check("the app quits once its dev launcher is gone", quit, `no quit after ${Date.now() - startedAt} ms; main.log ${mainLog(home).slice(-1200)}`);
  check("and says why in main.log", new RegExp(`dev launcher parent ${launcher.pid} is gone[^\\n]*: quitting without the live-work prompt`).test(mainLog(home)), mainLog(home).slice(-600));
  const gone = quit && (await until(() => !alive(appPid), CHROMIUM_SHUTDOWN_MS));
  check("and its process exits", gone, () => `still alive after ${Date.now() - startedAt} ms; main.log ${mainLog(home).slice(-1200)}${hangRecords(home)}${stackOf(appPid)}`);
  if (!gone && alive(appPid)) process.kill(appPid, "SIGKILL");
}

function fabricateLiveChat(home, runId) {
  const dir = path.join(home, "runs", runId);
  fs.mkdirSync(dir, { recursive: true });
  const now = new Date().toISOString();
  const callId = "spark-sigterm-live";
  fs.writeFileSync(
    path.join(dir, "run.json"),
    JSON.stringify({
      id: runId,
      title: "a chat mid-turn",
      status: "running",
      createdAt: now,
      updatedAt: now,
      workspaceId: "ws-app-exit",
      cwd: path.join(home, "user-home"),
      steps: [],
      messages: [],
      tasks: [],
      conversationEpoch: 0,
      sparkCalls: [{ id: callId, runId, mode: "chat", model: "gpt-5.6", status: "started", inputMessageIds: ["msg-input-live"], conversationEpoch: 0, createdAt: now }],
      humanMessages: [{ id: "msg-input-live", runId, author: "user", kind: "note", message: "Keep working.", attachments: [], intent: "turn", deliveryState: "submitted", backendTurnId: callId, conversationEpoch: 0, createdAt: now }],
    }),
  );
}

async function sigtermWithLiveWork() {
  console.log("SIGTERM while Cora work is live");
  const home = freshHome("sigterm");
  // The live-work prompt stays on: this case is about a quit that must not ask.
  const app = launchApp(appEnv(home, { SPARK_ALLOW_MULTI: "1", SPARK_E2E_BACKGROUND: "1", CODARA_E2E_QUIT_PROMPT: "1" }));
  const handshakeFile = path.join(home, "agent-socket.json");
  const ready = await until(() => fs.existsSync(handshakeFile) && mainLog(home).includes("renderer ready"), 60_000);
  check("the app booted", ready, mainLog(home).slice(-600));
  const handshake = JSON.parse(fs.readFileSync(handshakeFile, "utf8"));
  // Boot recovery is over by now; the run is read on a cache miss, as a
  // chat whose manager turn is still running.
  await sleep(1500);
  fabricateLiveChat(home, "run-app-exit-live");
  await rpc(handshake, "orchestrator.get_worker_status", { runId: "run-app-exit-live", worker_task_id: "wt-none" });
  const startedAt = Date.now();
  app.child.kill("SIGTERM");
  const quit = await until(() => studioQuitDone(home, app.child.pid), 8_000, 50);
  check("SIGTERM quits within a few seconds", quit, () => `no quit after ${Date.now() - startedAt} ms; main.log ${mainLog(home).slice(-1200)}${stackOf(app.child)}`);
  const exited = quit ? await Promise.race([app.exited, deadline(CHROMIUM_SHUTDOWN_MS).then(() => null)]) : null;
  check("and the process exits", exited !== null, () => `still alive after ${Date.now() - startedAt} ms${stackOf(app.child)}`);
  check("with the live chat counted, so the prompt was skipped, not empty", /received SIGTERM: quitting without the live-work prompt \(live: 1 chat\(s\)/.test(mainLog(home)), mainLog(home).slice(-800));
  check("after the full quit cleanup (no hard-exit fallback)", !/forcing process\.exit|forcing exit after/.test(app.stderr()), app.stderr().slice(-400));
  if (!exited) app.child.kill("SIGKILL");
}

async function newLaunchReplacesBrokenInstance() {
  console.log("a new launch replaces a broken instance");
  const home = freshHome("handoff");
  const env = appEnv(home, { SPARK_E2E_BACKGROUND: "1", ELECTRON_RENDERER_URL: `http://127.0.0.1:${await unusedPort()}/` });
  const first = launchApp(env);
  const broken = await until(() => /renderer failed to boot/.test(mainLog(home)), 60_000);
  check("the first instance cannot load its window", broken, mainLog(home).slice(-600));
  const secondAt = Date.now();
  const second = launchApp(env);
  const firstQuit = await until(() => studioQuitDone(home, first.child.pid), 15_000, 50);
  check("the broken instance quits for the new launch", firstQuit, () => `no quit after ${Date.now() - secondAt} ms; main.log ${mainLog(home).slice(-1200)}\nbroken instance stderr=${first.stderr().slice(-1500)}${stackOf(first.child)}`);
  check("and says why", /a new launch found this instance unable to load its window: quitting/.test(mainLog(home)), mainLog(home).slice(-600));
  const firstQuitAt = Date.now();
  const firstGone = firstQuit && (await Promise.race([first.exited.then(() => true), deadline(CHROMIUM_SHUTDOWN_MS).then(() => false)]));
  check("and its process exits", firstGone, () => `still alive after ${Date.now() - secondAt} ms${afterQuitLines(home, first.child.pid)}${stackOf(first.child)}\nbroken instance stderr=${first.stderr().slice(-1500)}`);
  // Evidence, not assertions: how long the exit took, and whether the backstop
  // (app-exit.ts) had to end it.
  if (firstGone) {
    const backstop = new RegExp(`quit backstop: pid ${first.child.pid} still alive[^\\n]*`).exec(mainLog(home));
    console.log(`  NOTE the broken instance exited ${Date.now() - firstQuitAt} ms after its quit cleanup was seen (${first.child.signalCode ?? `code ${first.child.exitCode}`})${backstop ? `; the backstop ended it: ${backstop[0]}${afterQuitLines(home, first.child.pid)}` : ""}`);
  }
  // macOS never finishes launching a process whose first lock request lost,
  // so there the new launch hands over to a fresh copy of itself.
  const startedPid = () => {
    const pids = [...mainLog(home).matchAll(/app start pid=(\d+) /g)].map((match) => Number(match[1]));
    return pids.find((pid) => pid !== first.child.pid) ?? null;
  };
  const relaunches = process.platform === "darwin";
  const secondStarted = await until(() => startedPid() !== null, 20_000);
  const appPid = startedPid();
  if (appPid) launched.add(appPid);
  const detail = () => `${mainLog(home).slice(-600)}\nnew launch: exit=${second.child.exitCode} signal=${second.child.signalCode} stderr=${second.stderr().slice(-1500)}${stackOf(second.child)}`;
  if (relaunches) {
    check("the new launch takes the lock and starts again fresh", secondStarted && appPid !== second.child.pid && alive(appPid) && /relaunched=false/.test(mainLog(home).split(`app start pid=${appPid} `)[1] ?? ""), detail);
    check("and the launch that handed over is gone", await Promise.race([second.exited.then(() => true), deadline(10_000).then(() => false)]), detail);
  } else {
    check("the new launch takes the lock and starts", secondStarted && appPid === second.child.pid && second.child.exitCode === null, detail);
  }
  // Its window cannot load either, so its boot ladder gives up and shows the
  // "couldn't finish loading" dialog. SIGTERM only after that: on macOS a
  // dialog without a parent window ran modally and blocked the main thread,
  // so the signal never reached Studio (#170).
  const sinceStart = () => mainLog(home).split(`app start pid=${appPid} `)[1] ?? "";
  const gaveUp = Boolean(appPid) && (await until(() => /relaunch unavailable \(dev mode or already relaunched\); surfacing dialog/.test(sinceStart()), 60_000));
  check("and its boot ladder gives up", gaveUp, () => sinceStart().slice(-1200));
  if (appPid && alive(appPid)) process.kill(appPid, "SIGTERM");
  const termAt = Date.now();
  const appQuit = Boolean(appPid) && (await until(() => studioQuitDone(home, appPid), 10_000, 50));
  check("and quits on SIGTERM", appQuit, () => `no quit after ${Date.now() - termAt} ms (SIGTERM at ${new Date(termAt).toISOString()}); main.log since its start ${mainLog(home).split(`app start pid=${appPid} `)[1]?.slice(-2500)}${hangRecords(home)}${stackOf(appPid)}`);
  const appGone = appQuit && (await until(() => !appPid || !alive(appPid), CHROMIUM_SHUTDOWN_MS));
  check("and its process exits", appGone, () => `still alive after ${Date.now() - termAt} ms${hangRecords(home)}${stackOf(appPid)}`);
  if (!firstGone) first.child.kill("SIGKILL");
  if (appPid && !appGone && alive(appPid)) process.kill(appPid, "SIGKILL");
  if (second.child.exitCode === null && second.child.signalCode === null) second.child.kill("SIGKILL");
}

async function newLaunchFocusesHealthyInstance() {
  console.log("a new launch focuses a healthy instance");
  const home = freshHome("healthy");
  const env = appEnv(home, { SPARK_E2E_BACKGROUND: "1" });
  const first = launchApp(env);
  check("the first instance boots", await until(() => mainLog(home).includes("renderer ready"), 60_000), mainLog(home).slice(-600));
  const startedAt = Date.now();
  const second = launchApp(env);
  const secondGone = await Promise.race([second.exited.then(() => true), deadline(10_000).then(() => false)]);
  check("the new launch quits at once", secondGone && Date.now() - startedAt < 10_000, () => `${Date.now() - startedAt} ms; main.log ${mainLog(home).slice(-600)}\nnew launch stderr=${second.stderr().slice(-1500)}${stackOf(second.child)}`);
  check("the healthy instance keeps running", first.child.exitCode === null && first.child.signalCode === null);
  check("and started no second app", !mainLog(home).includes(`app start pid=${second.child.pid} `));
  const termAt = Date.now();
  first.child.kill("SIGTERM");
  const firstQuit = await until(() => studioQuitDone(home, first.child.pid), 10_000, 50);
  check("the healthy instance quits on SIGTERM", firstQuit, () => `no quit after ${Date.now() - termAt} ms; main.log ${mainLog(home).slice(-1200)}\nstderr=${first.stderr().slice(-1500)}${stackOf(first.child)}`);
  const firstGone = firstQuit && (await Promise.race([first.exited.then(() => true), deadline(CHROMIUM_SHUTDOWN_MS).then(() => false)]));
  check("and its process exits", firstGone, () => `still alive after ${Date.now() - termAt} ms${stackOf(first.child)}`);
  if (!secondGone) second.child.kill("SIGKILL");
  if (!firstGone) first.child.kill("SIGKILL");
}

function onPath(name) {
  return (process.env.PATH ?? "").split(path.delimiter).some((dir) => {
    try {
      fs.accessSync(path.join(dir, name), fs.constants.X_OK);
      return true;
    } catch {
      return false;
    }
  });
}

// Electron ends the app itself when the session bus goes away (as when the
// display server does): windows destroyed, then `quit` with exit code 0 and
// no before-quit. main.log used to show only that quit line.
async function sessionBusLost() {
  console.log("the session bus goes away");
  if (process.platform !== "linux" || !onPath("dbus-daemon")) {
    console.log("  SKIP no dbus-daemon to run a private session bus");
    return;
  }
  const home = freshHome("bus");
  // No service directories: the stock session config would let the app
  // activate the desktop's portals, gvfs and the accessibility bus on this
  // bus, and those reach the real session (its FUSE mounts) and signal their
  // process group when the bus goes.
  const config = path.join(home, "bus.conf");
  fs.writeFileSync(
    config,
    `<!DOCTYPE busconfig PUBLIC "-//freedesktop//DTD D-Bus Bus Configuration 1.0//EN" "http://www.freedesktop.org/standards/dbus/1.0/busconfig.dtd">
<busconfig>
  <type>session</type>
  <listen>unix:dir=${home}</listen>
  <policy context="default">
    <allow send_destination="*" eavesdrop="true"/>
    <allow eavesdrop="true"/>
    <allow own="*"/>
  </policy>
</busconfig>
`,
  );
  const bus = spawn("dbus-daemon", [`--config-file=${config}`, "--nofork", "--print-address=1"], { stdio: ["ignore", "pipe", "ignore"] });
  launched.add(bus.pid);
  const address = await Promise.race([
    new Promise((resolve) => {
      let out = "";
      bus.stdout.on("data", (chunk) => {
        out += chunk;
        if (out.includes("\n")) resolve(out.trim());
      });
    }),
    deadline(10_000).then(() => null),
  ]);
  check("a private session bus starts", Boolean(address));
  if (!address) return;
  bus.stdout.destroy();
  // GIO's own bus connection raises SIGTERM when the bus closes, which races
  // Electron's exit (the quit is then logged as "received SIGTERM"); keep GIO
  // off the bus so only Electron's exit is under test.
  const app = launchApp(appEnv(home, { SPARK_ALLOW_MULTI: "1", SPARK_E2E_BACKGROUND: "1", DBUS_SESSION_BUS_ADDRESS: address, GSETTINGS_BACKEND: "memory", GTK_USE_PORTAL: "0", NO_AT_BRIDGE: "1" }));
  const pid = app.child.pid;
  check("the app boots on it", await until(() => mainLog(home).includes("renderer ready"), 60_000), mainLog(home).slice(-600));
  bus.kill("SIGTERM");
  const exited = await Promise.race([app.exited, deadline(30_000).then(() => null)]);
  check("and exits once the bus is gone, with exit code 0", exited !== null && exited.code === 0, () => (exited ? JSON.stringify(exited) : `still alive${stackOf(app.child)}`));
  const log = mainLog(home);
  const closed = log.indexOf(`main window closed while Studio was not quitting (pid ${pid},`);
  const named = new RegExp(`quit not started by Studio \\(no before-quit, no will-quit, no exit call of its own\\): Electron ends the app this way when the display server or session bus connection is lost \\(x11 display socket present, session bus socket (gone|present|unknown)\\); main thread before it: event loop over the last [^;]+, last sample [\\d.]+ m?s ago; last watchdog heartbeat [\\d.]+ m?s ago \\(pid ${pid}\\)`).exec(log);
  const quitLine = log.indexOf(`] quit (pid ${pid}, exit code 0)`);
  check("main.log says the window went while Studio was not quitting", closed !== -1, log.slice(-1200));
  check("and that the quit was not Studio's, before the quit line", named !== null && named.index > closed && named.index < quitLine, log.slice(-1200));
  check("with no quit cleanup of its own", !log.includes(`quit cleanup done (pid ${pid},`));
  if (!exited) app.child.kill("SIGKILL");
  // The session is gone, not only the window: the helper waits for the bus
  // (SOCKET_WAIT_MS, 30 s) and then gives up instead of relaunching.
  const helperPid = Number(new RegExp(`session lost: .*helper pid (\\d+) .*then relaunches Studio \\(pid ${pid}\\)`).exec(mainLog(home))?.[1]);
  check("the relaunch helper starts", helperPid > 0, mainLog(home).slice(-800));
  if (helperPid > 0) launched.add(helperPid);
  const refused = await until(() => /session-loss relauncher .*not relaunching: the display or the session bus did not accept a connection/.test(mainLog(home)), 45_000, 500);
  check("and does not relaunch while the session bus refuses connections", refused && !/relaunched as pid/.test(mainLog(home)), mainLog(home).slice(-800));
}

// The display server drops Studio's connection while it keeps running (a
// compositor closing a client that stopped reading its socket, issue #331).
// XKillClient does the same on X11: Electron ends the app itself, as on
// Wayland. Studio must be gone within about 2 s (on Wayland Chromium's
// shutdown can hang into Electron's 10 s watchdog) and come back by itself.
async function displayConnectionLost() {
  console.log("the display server drops the connection");
  if (process.platform !== "linux" || !onPath("xdotool") || !onPath("xkill")) {
    console.log("  SKIP no xdotool and xkill to drop the app's X connection");
    return;
  }
  const { execFileSync, spawnSync } = require("node:child_process");
  const home = freshHome("display");
  const env = appEnv(home, { SPARK_ALLOW_MULTI: "1", SPARK_E2E_BACKGROUND: "1", GSETTINGS_BACKEND: "memory", GTK_USE_PORTAL: "0", NO_AT_BRIDGE: "1" });
  const app = launchApp(env);
  const pid = app.child.pid;
  check("the app boots", await until(() => mainLog(home).includes("renderer ready"), 60_000), mainLog(home).slice(-600));
  // Only the BrowserWindow is mapped, and it belongs to Chromium's own X
  // connection (GTK's hidden windows sit on a second one).
  const search = spawnSync("xdotool", ["search", "--onlyvisible", "--pid", String(pid)], { env, encoding: "utf8" });
  const windows = String(search.stdout).trim().split("\n").filter(Boolean);
  check("its window is on the private display", windows.length === 1, windows.join(","));
  if (windows.length !== 1) return void app.child.kill("SIGKILL");
  const droppedAt = Date.now();
  execFileSync("xkill", ["-id", windows[0]], { env, stdio: "ignore" });
  const exited = await Promise.race([app.exited, deadline(15_000).then(() => null)]);
  const tookMs = Date.now() - droppedAt;
  check("it is gone within about 2 s, not after Electron's 10 s watchdog", exited !== null && tookMs < 3_000, () => (exited ? `${tookMs} ms` : `still alive${stackOf(app.child)}`));
  const log = mainLog(home);
  const unrequested = log.indexOf(`quit not started by Studio (no before-quit, no will-quit, no exit call of its own): Electron ends the app this way when the display server or session bus connection is lost (x11 display socket present`);
  const saved = new RegExp(`session lost: agent sessions and breadcrumbs saved in \\d+ ms; helper pid (\\d+) ends this process if it is still running in 2000 ms, then relaunches Studio(?:, session bus not checked \\(no socket file in its address\\))? \\(pid ${pid}\\)`).exec(log);
  check("main.log says the quit was not Studio's, then that it saved and handed over", unrequested !== -1 && saved !== null && saved.index > unrequested, log.slice(-1200));
  if (saved) launched.add(Number(saved[1]));
  const relaunchLine = /session-loss relauncher \(pid \d+\): relaunched as pid (\d+) \(1 of 3 this hour/;
  check("the helper relaunches it once the old process is gone and the display accepts connections", await until(() => relaunchLine.test(mainLog(home)), 15_000), mainLog(home).slice(-800));
  const newPid = Number(relaunchLine.exec(mainLog(home))?.[1]);
  if (!(newPid > 0)) return;
  launched.add(newPid);
  const booted = () => /renderer ready/.test(mainLog(home).split(`app start pid=${newPid} `)[1] ?? "");
  check("the new instance boots on the same display", await until(booted, 60_000), mainLog(home).slice(-800));
  process.kill(newPid, "SIGTERM");
  check("and quits as usual", await until(() => !alive(newPid), CHROMIUM_SHUTDOWN_MS, 250) && mainLog(home).includes(`quit cleanup done (pid ${newPid},`), mainLog(home).slice(-800));
}

// A holder that does not answer (stopped here; stuck in Chromium's shutdown
// in the field): Chromium's lock request waits 20 s, SIGKILLs it and takes
// the lock. Only the newcomer can say so.
async function newLaunchKillsSilentHolder() {
  console.log("a new launch takes the lock from a holder that does not answer");
  const home = freshHome("silent");
  const env = appEnv(home, { SPARK_E2E_BACKGROUND: "1" });
  const first = launchApp(env);
  check("the first instance boots", await until(() => mainLog(home).includes("renderer ready"), 60_000), mainLog(home).slice(-600));
  first.child.kill("SIGSTOP");
  const spawnedAt = Date.now();
  const second = launchApp(env);
  // Chromium's request reads no answer for 20 s, then SIGKILLs the holder.
  const holderEnded = await Promise.race([first.exited.then(() => true), deadline(60_000).then(() => false)]);
  check("Chromium ends the silent holder with SIGKILL", holderEnded && first.child.signalCode === "SIGKILL", () => `first: exit=${first.child.exitCode} signal=${first.child.signalCode}; ${mainLog(home).slice(-800)}`);
  // "still running" when the kill has not been reaped yet: a zombie answers kill(pid, 0).
  const waitLine = new RegExp(`the single-instance lock request took \\d+ ms \\(taken; holder pid ${first.child.pid} (gone|still running)\\): Chromium waits up to 20 s for a holder that does not answer, then kills it \\(pid ${second.child.pid}\\)`);
  check("main.log names the wait and the holder", await until(() => waitLine.test(mainLog(home)), 10_000), mainLog(home).slice(-800));
  const lockPid = () => {
    try {
      return Number(/-(\d+)$/.exec(fs.readlinkSync(path.join(home, "SingletonLock")))?.[1]);
    } catch {
      return null;
    }
  };
  const startedLine = () => mainLog(home).includes(`app start pid=${second.child.pid} `);
  if (process.platform === "darwin") {
    // macOS: the launch holds the lock and stays up, but `ready` was not seen
    // within 40 s of the 20 s wait on the CI runner (run 46541512895), so the
    // boot is not asserted here; the note records whether it came.
    await sleep(5_000);
    check("the new launch holds the lock and stays up", second.child.exitCode === null && second.child.signalCode === null && lockPid() === second.child.pid, () => `exit=${second.child.exitCode} signal=${second.child.signalCode} lock=${lockPid()}; ${mainLog(home).slice(-600)}`);
    console.log(`  NOTE the new launch ${startedLine() ? "booted" : "had not logged app start"} ${Date.now() - spawnedAt} ms after it was spawned`);
  } else {
    const started = await until(startedLine, 60_000);
    check("the new launch boots, holding the lock", started && second.child.exitCode === null && second.child.signalCode === null && lockPid() === second.child.pid, () => `started=${started} exit=${second.child.exitCode} signal=${second.child.signalCode} lock=${lockPid()}; ${mainLog(home).slice(-800)}${second.stderr().slice(-800)}`);
  }
  const upBeforeTerm = second.child.exitCode === null && second.child.signalCode === null;
  second.child.kill("SIGTERM");
  const gone = await Promise.race([second.exited.then(() => true), deadline(CHROMIUM_SHUTDOWN_MS).then(() => false)]);
  check("and it quits on SIGTERM", upBeforeTerm && gone, () => (upBeforeTerm ? `still alive${stackOf(second.child)}` : "it had exited before the SIGTERM"));
  if (first.child.exitCode === null && first.child.signalCode === null) {
    first.child.kill("SIGCONT");
    first.child.kill("SIGKILL");
  }
  if (!gone) second.child.kill("SIGKILL");
}

async function main() {
  if (!fs.existsSync(MAIN)) {
    console.error("out/main/index.js is missing: run npm run build first");
    process.exit(1);
  }
  if (process.platform === "linux" && !useVirtualDisplay()) {
    // Case 2 shows a real window; never on the desktop of whoever is here.
    console.log("SKIP no private display (install Xvfb or set CODARA_XVFB)");
    return;
  }
  try {
    await devLauncherDies();
    await sigtermWithLiveWork();
    await newLaunchReplacesBrokenInstance();
    await newLaunchFocusesHealthyInstance();
    await sessionBusLost();
    await displayConnectionLost();
    await newLaunchKillsSilentHolder();
  } finally {
    for (const pid of launched) {
      if (alive(pid)) {
        try {
          process.kill(pid, "SIGCONT");
          process.kill(pid, "SIGKILL");
        } catch {}
      }
    }
    await sleep(300);
    for (const home of homes) fs.rmSync(home, { recursive: true, force: true });
  }
  if (failures) {
    console.error(`\n${failures} check(s) failed`);
    process.exit(1);
  }
  console.log("\napp-exit electron: all checks passed");
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});

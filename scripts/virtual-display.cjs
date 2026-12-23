"use strict";

// Gives a test run its own invisible X display on Linux, so every Electron
// window the run opens lands there instead of on the desktop of whoever is
// using the machine.
//
// Chromium's headless Ozone backend would be the obvious tool, but this
// Electron segfaults as soon as it creates a BrowserWindow on it, and
// selecting it from the app's main script is too late to take effect at all.
// setOpacity, which hides the e2e window on macOS and Windows, is a no-op on
// Linux. A private Xvfb server is the one place a real, compositing window can
// live where nobody sees it.
//
// The first caller in a run starts the server and records it in
// CODARA_E2E_DISPLAY; child processes (Playwright workers, unit tests) inherit
// that and only point their environment at it. Without one on a Linux desktop,
// whatever would open app windows refuses to start instead.

const { spawn, spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

const MARKER = "CODARA_E2E_DISPLAY";
// Set by a runner that found no private display, to the reason its windows
// would have been visible: its suites then refuse at once instead of looking again.
const NO_DISPLAY = "CODARA_E2E_NO_DISPLAY";
const SOCKET_DIR = "/tmp/.X11-unix";
const LOCK_DIR = "/tmp";
const FIRST_DISPLAY = 90;
const LAST_DISPLAY = 189;
// A competing runner can win a number. Repeated launch failures on free
// displays usually mean a broken server, not a hundred separate races.
const MAX_LAUNCH_FAILURES = 3;
const HOW_TO_FIX =
  "Install Xvfb (`sudo apt install xvfb`), point CODARA_XVFB at one, or set CODARA_TEST_ALLOW_VISIBLE=1 " +
  "to show the windows on purpose.";

function findXvfb(env) {
  const pinned = env.CODARA_XVFB?.trim();
  if (pinned) return isExecutable(pinned) ? pinned : null;
  for (const dir of (env.PATH ?? "").split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, "Xvfb");
    if (isExecutable(candidate)) return candidate;
  }
  return null;
}

function isExecutable(file) {
  try {
    fs.accessSync(file, fs.constants.X_OK);
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

function displayOptions(options = {}) {
  return {
    socketDir: options.socketDir ?? SOCKET_DIR,
    lockDir: options.lockDir ?? LOCK_DIR,
    first: options.first ?? FIRST_DISPLAY,
    last: options.last ?? LAST_DISPLAY,
    startServer: options.startServer ?? startXvfb,
    listSockets: options.listSockets ?? listeningSockets,
  };
}

const socketPath = (o, n) => path.join(o.socketDir, `X${n}`);
const lockPath = (o, n) => path.join(o.lockDir, `.X${n}-lock`);

function lstat(file) {
  try {
    return fs.lstatSync(file);
  } catch {
    return null;
  }
}

function lockPid(file) {
  try {
    const text = fs.readFileSync(file, "utf8").trim();
    return /^\d+$/.test(text) && Number(text) > 0 ? Number(text) : null;
  } catch {
    return null;
  }
}

function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
}

/** Paths of the Unix sockets something listens on, or null where that cannot be read. */
function listeningSockets() {
  let text;
  try {
    text = fs.readFileSync("/proc/net/unix", "utf8");
  } catch {
    return null;
  }
  const out = new Set();
  for (const line of text.split("\n").slice(1)) {
    const fields = line.trim().split(/\s+/);
    // Flag 0x10000 (__SO_ACCEPTCON) marks a listening socket.
    if (fields.length >= 8 && Number.parseInt(fields[3], 16) & 0x10000) out.add(fields.slice(7).join(" "));
  }
  return out;
}

// "free", "live", or "stale": files left by a server that is gone. An Xvfb
// killed hard (a memory or CPU cap ends its whole process group, watcher
// included) leaves its socket and lock file behind for good, and counting
// those as taken once used up the whole range on a machine.
function displayState(n, o, listening) {
  const socket = socketPath(o, n);
  const lock = lockPath(o, n);
  const hasSocket = !!lstat(socket);
  const hasLock = !!lstat(lock);
  if (!hasSocket && !hasLock) return "free";
  if (hasLock) {
    // An unreadable lock file may be a server that is still writing it.
    const pid = lockPid(lock);
    if (!pid || pidAlive(pid)) return "live";
  }
  // Without a lock file to read, a socket nobody can be seen listening on is
  // only known dead when the listening list is readable at all.
  if (hasSocket && (listening ? listening.has(socket) : !hasLock)) return "live";
  return "stale";
}

// A run in its own PID and network namespaces that still shares /tmp (a
// bubblewrap sandbox) sees neither another run's Xvfb process nor its
// listening socket, so its display looks stale. A connection through the
// socket file still reaches that server across namespaces. Only a refused
// connection (exit 1) proves nobody is there: a check that timed out or never
// started (a loaded machine) keeps the socket, at the cost of one number.
function socketMayBeLive(socket) {
  const probe =
    "const s=require('node:net').connect(process.argv[1]);" +
    "s.on('connect',()=>process.exit(0));" +
    "s.on('error',(e)=>process.exit(e&&(e.code==='ECONNREFUSED'||e.code==='ENOENT')?1:2));" +
    "setTimeout(()=>process.exit(2),1000);";
  const result = spawnSync(process.execPath, ["-e", probe, socket], {
    stdio: "ignore",
    timeout: 2_000,
    env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
  });
  return result.status !== 1;
}

// Removes the dead socket, which startXvfb waits to see appear. The lock
// file stays: Xvfb itself replaces a lock whose PID is gone. Leftovers of
// another user (who may own a server this process cannot see) are left alone.
function clearLeftovers(n, o) {
  const uid = process.getuid();
  const socket = socketPath(o, n);
  if ([socket, lockPath(o, n)].some((file) => (lstat(file)?.uid ?? uid) !== uid)) return false;
  if (lstat(socket)?.isSocket() && socketMayBeLive(socket)) return false;
  try {
    fs.rmSync(socket, { force: true });
    return true;
  } catch {
    return false;
  }
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

// The server runs under a small shell that also watches this process: a
// runner killed with SIGKILL never reaches its exit handler, and an Xvfb left
// behind would hold its display number until the next reboot.
function startXvfb(xvfb, n) {
  // Avoid loading the host GPU driver in a headless sandbox. The EGL probe
  // can crash before Xvfb opens its socket.
  const script =
    `"$0" ":${n}" -screen 0 1920x1080x24 -extension GLX -nolisten tcp -noreset >/dev/null 2>&1 & x=$!; ` +
    `trap 'kill $x 2>/dev/null; exit 0' TERM INT HUP; ` +
    `while kill -0 ${process.pid} 2>/dev/null && kill -0 $x 2>/dev/null; do sleep 1; done; ` +
    `kill $x 2>/dev/null`;
  const child = spawn("sh", ["-c", script, xvfb], { stdio: "ignore" });
  child.unref();
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    if (fs.existsSync(path.join(SOCKET_DIR, `X${n}`))) return child;
    if (child.exitCode !== null || child.signalCode !== null) break;
    sleepSync(50);
  }
  try {
    child.kill("SIGTERM");
  } catch {}
  return null;
}

function pointAt(env, display) {
  env[MARKER] = display;
  env.DISPLAY = display;
  env.XDG_SESSION_TYPE = "x11";
  env.GDK_BACKEND = "x11";
  delete env.WAYLAND_DISPLAY;
  delete env.ELECTRON_OZONE_PLATFORM_HINT;
}

/**
 * Point `env` (default: this process) at the run's private display, starting
 * one if no parent already did. Returns the display name, or null when the
 * run keeps the desktop (not Linux, opted out with SPARK_E2E_BACKGROUND=0) or
 * none could be had. Callers that open windows go through
 * keepTestAppOffDesktop or keepTestRunOffDesktop, which refuse on null.
 * `options` (socketDir, lockDir, first, last, startServer, listSockets) are for tests.
 */
function useVirtualDisplay(env = process.env, options = {}) {
  if (process.platform !== "linux" || env.SPARK_E2E_BACKGROUND === "0") return null;
  if (env[NO_DISPLAY]) return null;
  const o = displayOptions(options);
  const inherited = env[MARKER];
  if (/^:\d+$/.test(inherited ?? "") && displayState(Number(inherited.slice(1)), o, o.listSockets()) === "live") {
    pointAt(env, inherited);
    return inherited;
  }
  const xvfb = findXvfb(env);
  if (!xvfb) {
    console.warn(
      "[virtual-display] No Xvfb found, so there is no private display for test windows. " +
        "Install it with `sudo apt install xvfb`, or point CODARA_XVFB at an Xvfb binary.",
    );
    return null;
  }
  const listening = o.listSockets();
  let failures = 0;
  for (let n = o.first; n <= o.last; n += 1) {
    const state = displayState(n, o, listening);
    if (state === "live" || (state === "stale" && !clearLeftovers(n, o))) continue;
    const server = o.startServer(xvfb, n);
    if (!server) {
      if (++failures >= MAX_LAUNCH_FAILURES) break;
      continue;
    }
    process.on("exit", () => {
      try {
        server.kill("SIGTERM");
      } catch {}
    });
    pointAt(env, `:${n}`);
    return `:${n}`;
  }
  console.warn(`[virtual-display] No private display available after ${failures} failed Xvfb launches.`);
  return null;
}

/** Why a run that is about to open app windows would show them, or null. */
function visibleDesktopReason(env, display) {
  if (process.platform !== "linux" || display) return null;
  // A person asking to watch the windows.
  if (env.SPARK_E2E_BACKGROUND === "0") return null;
  const ci = (env.CI ?? "").trim().toLowerCase();
  if ((ci && ci !== "false" && ci !== "0") || env.CODARA_TEST_ALLOW_VISIBLE === "1") return null;
  if (env[NO_DISPLAY]) return env[NO_DISPLAY];
  if (env.WAYLAND_DISPLAY) return `WAYLAND_DISPLAY is set (${env.WAYLAND_DISPLAY})`;
  if (env.DISPLAY) return `DISPLAY points at a real display (${env.DISPLAY})`;
  return null;
}

/**
 * For anything that boots the app or opens Electron windows (a suite run
 * directly or from the runner, the Playwright config, the measure scripts):
 * points this process, and so every child it starts, at the run's private
 * display. When none can be had on a Linux desktop, it refuses to start
 * rather than open windows in front of the person at the machine. CI,
 * CODARA_TEST_ALLOW_VISIBLE=1 or SPARK_E2E_BACKGROUND=0 lets it go ahead.
 */
function keepTestAppOffDesktop(env = process.env, options = {}) {
  const display = useVirtualDisplay(env, options);
  const reason = visibleDesktopReason(env, display);
  if (!reason) return display;
  const message =
    `[virtual-display] Refusing to boot the app: its windows would open on your desktop (${reason}) ` +
    `and no private Xvfb display could be started. ${HOW_TO_FIX}`;
  if (options.throwInstead) throw new Error(message);
  console.error(message);
  process.exit(2);
}

/**
 * For a runner whose suites mostly open no window (scripts/run-all-tests.cjs).
 * Without a private display on a Linux desktop the run goes on with no
 * display at all: suites that open no window still run, those that do refuse
 * through keepTestAppOffDesktop, and one that forgot to ask has no desktop
 * to reach.
 */
function keepTestRunOffDesktop(env = process.env, options = {}) {
  const display = useVirtualDisplay(env, options);
  const reason = visibleDesktopReason(env, display);
  if (!reason) return display;
  console.error(
    `[virtual-display] No private Xvfb display, and test windows would open on your desktop (${reason}): ` +
      `suites that open app windows will refuse to start, the rest run without a display. ${HOW_TO_FIX}`,
  );
  env[NO_DISPLAY] = reason;
  delete env.DISPLAY;
  delete env.WAYLAND_DISPLAY;
  // Without WAYLAND_DISPLAY a Wayland client still dials the default
  // $XDG_RUNTIME_DIR/wayland-0, and the app and Electron's automatic platform
  // choice pick Wayland from these alone.
  delete env.XDG_SESSION_TYPE;
  delete env.ELECTRON_OZONE_PLATFORM_HINT;
  return null;
}

module.exports = { useVirtualDisplay, keepTestAppOffDesktop, keepTestRunOffDesktop };

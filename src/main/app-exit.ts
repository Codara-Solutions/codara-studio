import { spawn as spawnChild } from "node:child_process";
import { existsSync, readFileSync, readlinkSync, renameSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";

// The ways Codara is told to go away that must never wait on a person: the
// dev launcher dying, a termination signal, and a newer launch finding this
// instance unable to show its window. No electron import, so the unit suite
// drives every piece with fake pids, timers and files.

// ── Dev parent watch ───────────────────────────────────────────────────────
// `npm run dev` runs electron-vite, which spawns Electron and serves the
// renderer. When electron-vite dies, Electron is reparented (to init or a
// subreaper) and keeps the single-instance lock with a window that can no
// longer load, so every later `npm run dev` quits at once. Only the dev
// renderer URL makes this watch apply: a packaged app has no such parent.

export const PARENT_WATCH_INTERVAL_MS = 2_000;

export interface ParentWatchOptions {
  /** process.ppid at boot. */
  parentPid: number;
  /** process.ppid now (Linux and macOS report the new parent after a reparent). */
  currentParentPid: () => number;
  isAlive: (pid: number) => boolean;
  onGone: (reason: string) => void;
  intervalMs?: number;
  setInterval?: (fn: () => void, ms: number) => unknown;
  clearInterval?: (handle: unknown) => void;
}

export function shouldWatchDevParent(input: {
  isPackaged: boolean;
  rendererUrl: string | undefined;
  parentPid: number;
}): boolean {
  return !input.isPackaged && Boolean(input.rendererUrl) && input.parentPid > 1;
}

/** True while `pid` names a live process. EPERM means it lives under another user. */
export function isProcessAlive(pid: number, kill: (pid: number, signal: 0) => void = (p, s) => void process.kill(p, s)): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === "EPERM";
  }
}

/** Calls onGone once, when the boot-time parent exits or this process is reparented. Returns stop. */
export function watchParentProcess(options: ParentWatchOptions): () => void {
  const every = options.setInterval ?? ((fn, ms) => setInterval(fn, ms));
  const stopEvery = options.clearInterval ?? ((handle) => clearInterval(handle as NodeJS.Timeout));
  let stopped = false;
  let handle: unknown = null;
  const stop = (): void => {
    if (stopped) return;
    stopped = true;
    if (handle !== null) stopEvery(handle);
  };
  const check = (): void => {
    if (stopped) return;
    const now = options.currentParentPid();
    // Windows never reparents, so a dead parent is seen through its pid; on
    // Linux and macOS the reparent is the first sign.
    let reason: string | null = null;
    if (now !== options.parentPid) reason = `parent ${options.parentPid} is gone (now ${now})`;
    else if (!options.isAlive(options.parentPid)) reason = `parent ${options.parentPid} is gone`;
    if (!reason) return;
    stop();
    options.onGone(reason);
  };
  handle = every(check, options.intervalMs ?? PARENT_WATCH_INTERVAL_MS);
  (handle as { unref?: () => void } | null)?.unref?.();
  return stop;
}

// ── Termination signals ────────────────────────────────────────────────────
// Chromium installs its own SIGTERM, SIGINT and SIGHUP handlers before
// `ready` (Electron's PostCreateMainMessageLoop, on Linux and macOS alike),
// which only call app.quit() and so reach the live-work prompt; the last
// handler installed with the OS wins. Node installs its OS handler only when a
// signal gets its first listener, and a dependency (signal-exit) adds one at
// load, before Chromium. So every listener is taken off and put back once
// `ready` has fired: that makes Node install its handler again, now after
// Chromium's. For the few microseconds in between the signal has its default
// action.
//
// Do it once. Taking the listeners off closes Node's signal handle, and a
// signal libuv already caught but has not yet handed to JS (the main thread
// was busy) goes with it: the process ignores that SIGTERM and keeps running.

export const QUIT_SIGNALS: readonly NodeJS.Signals[] = ["SIGTERM", "SIGINT", "SIGHUP"];

export function quitSignalsFor(platform: NodeJS.Platform): NodeJS.Signals[] {
  // SIGBREAK is Ctrl+Break in a Windows console; SIGHUP there is the console
  // window closing.
  return platform === "win32" ? [...QUIT_SIGNALS, "SIGBREAK"] : [...QUIT_SIGNALS];
}

type SignalListener = (signal: NodeJS.Signals) => void;

export interface SignalTarget {
  listeners(signal: NodeJS.Signals): Function[];
  removeAllListeners(signal: NodeJS.Signals): unknown;
  on(signal: NodeJS.Signals, listener: SignalListener): unknown;
}

/** Call once, after `ready`. Idempotent for the same onSignal, but each call can drop a signal still in flight. */
export function installQuitSignals(
  onSignal: SignalListener,
  options: { platform?: NodeJS.Platform; target?: SignalTarget } = {},
): NodeJS.Signals[] {
  const signals = quitSignalsFor(options.platform ?? process.platform);
  const target = options.target ?? (process as unknown as SignalTarget);
  for (const signal of signals) {
    const others = target.listeners(signal).filter((listener) => listener !== onSignal) as SignalListener[];
    target.removeAllListeners(signal);
    target.on(signal, onSignal);
    for (const listener of others) target.on(signal, listener);
  }
  return signals;
}

// ── Single-instance hand-off ───────────────────────────────────────────────
// requestSingleInstanceLock carries a nonce in its additionalData. The
// instance holding the lock answers in a file next to the lock (both share
// userData): "quitting" when it cannot show its window, or is already
// quitting, and "focused" otherwise. second-instance runs before the
// newcomer's request returns, so the answer is usually there at once; the
// newcomer still polls briefly for it. Only after "quitting" does it retry the
// lock, since every retry is another second-instance in the holder.

export const HANDOFF_FILE = "single-instance-handoff.json";
export const HANDOFF_ANSWER_WAIT_MS = 1_000;
export const HANDOFF_LOCK_WAIT_MS = 15_000;
export const HANDOFF_RETRY_MS = 250;
export const HANDOFF_HOLDER_EXIT_WAIT_MS = 10_000;

export type HandoffAnswer = "quitting" | "focused";

export function handoffNonceOf(additionalData: unknown): string | null {
  const nonce = (additionalData as { codaraHandoff?: unknown } | null)?.codaraHandoff;
  return typeof nonce === "string" && /^[0-9a-f-]{16,64}$/i.test(nonce) ? nonce : null;
}

export function writeHandoffAnswer(userDataDir: string, nonce: string, answer: HandoffAnswer): void {
  const file = join(userDataDir, HANDOFF_FILE);
  const temp = `${file}.${process.pid}.tmp`;
  try {
    writeFileSync(temp, JSON.stringify({ nonce, answer, pid: process.pid }));
    renameSync(temp, file);
  } catch {
    /* the newcomer then quits as it always did */
  }
}

export function readHandoffAnswer(userDataDir: string, nonce: string): HandoffAnswer | null {
  try {
    const parsed = JSON.parse(readFileSync(join(userDataDir, HANDOFF_FILE), "utf8")) as { nonce?: unknown; answer?: unknown };
    if (parsed.nonce !== nonce) return null;
    return parsed.answer === "quitting" || parsed.answer === "focused" ? parsed.answer : null;
  } catch {
    return null;
  }
}

/** The pid of the instance that answered this launch, or null. */
export function readHandoffHolderPid(userDataDir: string, nonce: string): number | null {
  try {
    const parsed = JSON.parse(readFileSync(join(userDataDir, HANDOFF_FILE), "utf8")) as { nonce?: unknown; pid?: unknown };
    return parsed.nonce === nonce && Number.isInteger(parsed.pid) && (parsed.pid as number) > 0 ? (parsed.pid as number) : null;
  } catch {
    return null;
  }
}

// Chromium's lock request waits up to 20 s for a holder that does not answer
// (one stopped, or stuck in its shutdown), then SIGKILLs it and takes the
// lock. The holder cannot log that, so the newcomer does.
export const SLOW_LOCK_MS = 2_000;

/** The pid in userData's SingletonLock ("host-pid"), or null. */
export function readSingletonLockPid(userDataDir: string, readlink: (path: string) => string = readlinkSync): number | null {
  try {
    const match = /-(\d+)$/.exec(readlink(join(userDataDir, "SingletonLock")));
    return match ? Number(match[1]) : null;
  } catch {
    return null;
  }
}

/** A main.log line for a lock request that took SLOW_LOCK_MS or more, or null. */
export function describeSlowLock(input: { ms: number; owned: boolean; holderPid: number | null; holderAlive: boolean }): string | null {
  if (input.ms < SLOW_LOCK_MS) return null;
  const holder = input.holderPid === null ? "no holder named in the lock" : `holder pid ${input.holderPid} ${input.holderAlive ? "still running" : "gone"}`;
  return `the single-instance lock request took ${input.ms} ms (${input.owned ? "taken" : "not taken"}; ${holder}): Chromium waits up to 20 s for a holder that does not answer, then kills it`;
}

/** Resolves once `pid` is gone, or after maxMs. */
export async function waitForProcessExit(pid: number, maxMs: number, stepMs = 100): Promise<boolean> {
  const deadline = Date.now() + maxMs;
  while (isProcessAlive(pid)) {
    if (Date.now() >= deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, stepMs));
  }
  return true;
}

export interface HandoffOptions {
  requestLock: () => boolean;
  readAnswer: () => HandoffAnswer | null;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  answerWaitMs?: number;
  lockWaitMs?: number;
  retryMs?: number;
}

/**
 * Called after the first request lost the lock. Resolves true once this
 * process holds it (the holder answered "quitting" and then released it),
 * false when the holder kept it (healthy, or no answer in time).
 */
export async function acquireLockAfterHandoff(options: HandoffOptions): Promise<boolean> {
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const retryMs = options.retryMs ?? HANDOFF_RETRY_MS;
  const answerBy = now() + (options.answerWaitMs ?? HANDOFF_ANSWER_WAIT_MS);
  let answer = options.readAnswer();
  while (answer === null && now() < answerBy) {
    await sleep(Math.min(50, retryMs));
    answer = options.readAnswer();
  }
  if (answer !== "quitting") return false;
  const lockBy = now() + (options.lockWaitMs ?? HANDOFF_LOCK_WAIT_MS);
  while (now() < lockBy) {
    await sleep(retryMs);
    if (options.requestLock()) return true;
  }
  return false;
}

// ── After the quit ─────────────────────────────────────────────────────────
// "quit cleanup done" ends Studio's part of a quit: stores and main.log are on
// disk. What follows is the window close and Chromium's own shutdown, which
// runs no JS once Node is torn down. A process still running JS
// QUIT_STALL_REPORT_MS later is held by its event loop, and main.log names
// what is on it by type and count only (no paths or URLs).
//
// A broken instance a new launch replaced has nothing left to save, yet on
// macOS CI it has outlived that point by minutes (still alive, and `sample`
// could not attach to it). For that one path a shell outside the process
// kills it QUIT_BACKSTOP_MS after its cleanup, with the reason logged. It is a
// backstop, not a diagnosis: a JS timer cannot do it, since nothing in JS runs
// once Chromium's shutdown has taken over.

export const QUIT_STALL_REPORT_MS = 5_000;
export const QUIT_BACKSTOP_MS = 15_000;
export const HANDOVER_QUIT_REASON = "a new launch found this instance unable to load its window";

/** "Timeout x3, FSReqCallback x1": resource types and counts, most common first. */
export function describeActiveResources(types: readonly string[]): string {
  const counts = new Map<string, number>();
  for (const raw of types) {
    const type = String(raw).replace(/[^\w.-]/g, "").slice(0, 40) || "unknown";
    counts.set(type, (counts.get(type) ?? 0) + 1);
  }
  if (!counts.size) return "none";
  return [...counts]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([type, count]) => `${type} x${count}`)
    .join(", ");
}

export interface QuitStallReportOptions {
  /** When "quit cleanup done" was logged. */
  cleanupDoneAt: number;
  /** The last lifecycle step reached: "quit cleanup done", "will-quit", "quit". */
  phase: () => string;
  resources: () => readonly string[];
  windows: () => number;
  log: (message: string) => void;
  delayMs?: number;
  now?: () => number;
  setTimeout?: (fn: () => void, ms: number) => unknown;
}

/** Logs once what holds a process whose JS still runs QUIT_STALL_REPORT_MS after its quit cleanup. */
export function armQuitStallReport(options: QuitStallReportOptions): void {
  const now = options.now ?? Date.now;
  const later = options.setTimeout ?? ((fn, ms) => setTimeout(fn, ms));
  const handle = later(() => {
    let resources = "unknown";
    try {
      resources = describeActiveResources(options.resources());
    } catch {
      /* the line still names the phase */
    }
    options.log(
      `still alive ${now() - options.cleanupDoneAt} ms after quit cleanup done (pid ${process.pid}, last step: ${options.phase()}, windows: ${options.windows()}): active handles and requests: ${resources}`,
    );
  }, options.delayMs ?? QUIT_STALL_REPORT_MS);
  (handle as { unref?: () => void } | null)?.unref?.();
}

export interface QuitBackstopInput {
  /** Why the quit skipped the live-work prompt, or null for an ordinary quit. */
  reason: string | null;
  /** The window never loaded (boot ladder failed or gave up), checked when the quit started and after cleanup. */
  windowCannotLoad: boolean;
  /** Cora turns, workers, automations or terminal agents live when the quit started. */
  liveWork: boolean;
  /** The live-work prompt was open when the quit started. */
  promptOpen: boolean;
}

/** Only a broken instance handed over to a new launch, with no live work and no open prompt. */
export function shouldArmQuitBackstop(input: QuitBackstopInput): boolean {
  return input.reason === HANDOVER_QUIT_REASON && input.windowCannotLoad && !input.liveWork && !input.promptOpen;
}

// $1 pid, $2 main.log, $3 seconds, $4 why. A zombie has exited already (its
// parent has not reaped it yet): nothing to kill and nothing to report. A
// different start time means the pid was reused by another process.
export const QUIT_BACKSTOP_SCRIPT = `pid=$1; log=$2; limit=$3; why=$4; waited=0
started=$(ps -o lstart= -p "$pid" 2>/dev/null)
[ -n "$started" ] || exit 0
while kill -0 "$pid" 2>/dev/null; do
  state=$(ps -o stat= -p "$pid" 2>/dev/null | tr -d ' ')
  case "$state" in Z*) exit 0 ;; esac
  [ "$(ps -o lstart= -p "$pid" 2>/dev/null)" = "$started" ] || exit 0
  if [ "$waited" -ge "$limit" ]; then
    printf '%s [lifecycle] quit backstop: pid %s still alive %s s after quit cleanup done (state %s): forcing exit (%s)\\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$pid" "$limit" "\${state:-unknown}" "$why" >> "$log"
    kill -9 "$pid" 2>/dev/null
    exit 0
  fi
  sleep 1
  waited=$((waited + 1))
done`;

export interface QuitBackstopOptions {
  pid: number;
  logFile: string;
  afterMs?: number;
  why: string;
  platform?: NodeJS.Platform;
  spawn?: typeof spawnChild;
}

/** Starts the outside watcher; its pid, or null where there is none (Windows) or it failed to start. */
export function armQuitBackstop(options: QuitBackstopOptions): number | null {
  if ((options.platform ?? process.platform) === "win32") return null;
  const seconds = Math.max(1, Math.ceil((options.afterMs ?? QUIT_BACKSTOP_MS) / 1000));
  try {
    const child = (options.spawn ?? spawnChild)(
      "/bin/sh",
      ["-c", QUIT_BACKSTOP_SCRIPT, "codara-quit-backstop", String(options.pid), options.logFile, String(seconds), options.why],
      { detached: true, stdio: "ignore" },
    );
    child.on("error", () => undefined);
    child.unref();
    return child.pid ?? null;
  } catch {
    return null;
  }
}

// ── Exits Studio did not start ─────────────────────────────────────────────
// Every exit Studio makes itself writes its reason first. Electron also ends
// the app on its own, the way app.exit(0) does (windows destroyed, then
// `quit` with exit code 0, no before-quit and no will-quit): on Linux when the
// display server connection or the session bus connection is lost
// (ExitOnSessionLoss in Electron's browser main parts). main.log then showed
// only the quit line. The sockets' state tells a server that went away from a
// connection the server dropped; the line names no paths.

export type DisplayKind = "wayland" | "x11";

export interface SessionSocketsInput {
  platform: NodeJS.Platform;
  display: DisplayKind;
  /** Read: WAYLAND_DISPLAY, DISPLAY, XDG_RUNTIME_DIR, DBUS_SESSION_BUS_ADDRESS. */
  env: Readonly<Record<string, string | undefined>>;
  exists?: (path: string) => boolean;
}

type SocketState = "present" | "gone" | "unknown";

export function displaySocketPath(input: SessionSocketsInput): string | null {
  if (input.display === "wayland") {
    const name = input.env.WAYLAND_DISPLAY || "wayland-0";
    if (isAbsolute(name)) return name;
    return input.env.XDG_RUNTIME_DIR ? join(input.env.XDG_RUNTIME_DIR, name) : null;
  }
  // Only a local display has a socket to look at (":1", ":1.0", "unix:1").
  const local = /^(?:unix)?:(\d+)(?:\.\d+)?$/.exec(input.env.DISPLAY ?? "");
  return local ? `/tmp/.X11-unix/X${local[1]}` : null;
}

export function busSocketPath(input: SessionSocketsInput): string | null {
  const address = input.env.DBUS_SESSION_BUS_ADDRESS;
  if (!address) return input.env.XDG_RUNTIME_DIR ? join(input.env.XDG_RUNTIME_DIR, "bus") : null;
  // Abstract sockets and other transports have no file to look at.
  const path = /(?:^|;)unix:(?:[^;]*,)?path=([^,;]+)/.exec(address);
  return path ? decodeURIComponent(path[1]) : null;
}

function socketState(path: string | null, exists: (path: string) => boolean): SocketState {
  if (!path) return "unknown";
  try {
    return exists(path) ? "present" : "gone";
  } catch {
    return "unknown";
  }
}

export function describeSessionSockets(input: SessionSocketsInput): string {
  const exists = input.exists ?? existsSync;
  return `${input.display} display socket ${socketState(displaySocketPath(input), exists)}, session bus socket ${socketState(busSocketPath(input), exists)}`;
}

/**
 * The main.log line for a quit Studio neither asked for nor started, or null
 * when it did. `mainThread` says what the main thread did just before: on
 * Wayland a main thread that stops reading the display connection for a
 * moment can lose it (issue 331).
 */
export function describeUnrequestedQuit(input: { beforeQuit: boolean; studioExit: string | null; sockets: () => string; mainThread?: () => string; platform: NodeJS.Platform }): string | null {
  if (input.beforeQuit || input.studioExit) return null;
  const head = "quit not started by Studio (no before-quit, no will-quit, no exit call of its own)";
  let mainThread = "";
  try {
    mainThread = input.mainThread ? `; main thread before it: ${input.mainThread()}` : "";
  } catch {
    /* the line still says who quit */
  }
  if (input.platform !== "linux") return `${head}: Electron or a dependency ended the app${mainThread}`;
  let sockets = "sockets unknown";
  try {
    sockets = input.sockets();
  } catch {
    /* the line still says who quit */
  }
  return `${head}: Electron ends the app this way when the display server or session bus connection is lost (${sockets})${mainThread}`;
}

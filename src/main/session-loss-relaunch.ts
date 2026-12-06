import { spawn } from "node:child_process";
import { appendFileSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";

// After a quit Studio did not start on Linux (a lost display or session bus
// connection), Chromium's shutdown can hang until Electron's watchdog crashes
// the process 10 s later, with no JS running. So a helper outside the process
// (plain Node, session-loss-relauncher.ts) ends it after
// SESSION_LOSS_KILL_AFTER_MS and starts Studio again once the display (and the
// bus Studio had) accepts a connection, at most MAX_RELAUNCHES_PER_HOUR times
// an hour. Under scripts/dev.cjs the helper only decides; dev.cjs restarts.

export const SESSION_LOSS_RELAUNCH_ENV = "CODARA_SESSION_LOSS_RELAUNCH";
export const DEV_RELAUNCH_REQUEST_ENV = "CODARA_DEV_RELAUNCH_REQUEST";
export const SESSION_LOSS_KILL_AFTER_MS = 2_000;
export const MAX_RELAUNCHES_PER_HOUR = 3;
export const SOCKET_WAIT_MS = 30_000;
export const RELAUNCH_HISTORY_FILE = "session-loss-relaunches.json";
/** The helper's exit code when it does not relaunch. */
export const NO_RELAUNCH_EXIT_CODE = 3;
const HOUR_MS = 60 * 60 * 1000;
const SOCKET_RETRY_MS = 500;
const KILLED_EXIT_WAIT_MS = 5_000;

/** spawn: start Studio again; decide: only answer by exit code (dev launcher); off: only end a hung process. */
export type RelaunchMode = "spawn" | "decide" | "off";

type Env = Readonly<Record<string, string | undefined>>;

/**
 * devRequestFile: DEV_RELAUNCH_REQUEST_ENV at boot, where dev.cjs reads the helper's settings. why: why the helper does not relaunch.
 * startHelper: false only for the user's off switch, which must start nothing (it is also the way out if the helper misbehaves).
 */
export function relaunchPlan(input: { env: Env; isPackaged: boolean; devRequestFile: string | null }): { mode: RelaunchMode; why: string | null; devRequestFile: string | null; startHelper: boolean } {
  const setting = input.env[SESSION_LOSS_RELAUNCH_ENV]?.trim();
  if (setting && /^(0|off|false)$/i.test(setting)) {
    return { mode: "off", why: `turned off by ${SESSION_LOSS_RELAUNCH_ENV}=${setting}`, devRequestFile: null, startHelper: false };
  }
  if (input.isPackaged) return { mode: "spawn", why: null, devRequestFile: null, startHelper: true };
  if (input.devRequestFile) return { mode: "off", why: "scripts/dev.cjs restarts electron-vite", devRequestFile: input.devRequestFile, startHelper: true };
  // electron-vite's renderer server ends with this process: a new Electron
  // alone would have nothing to load.
  if (input.env.ELECTRON_RENDERER_URL) return { mode: "off", why: "a dev run started without scripts/dev.cjs", devRequestFile: null, startHelper: true };
  return { mode: "spawn", why: null, devRequestFile: null, startHelper: true };
}

/** An AppImage runs from a mount that goes away with it: start the image itself. */
export function relaunchCommand(input: { execPath: string; argv: readonly string[]; env: Env }): { command: string; args: string[] } {
  return { command: input.env.APPIMAGE?.trim() || input.execPath, args: input.argv.slice(1) };
}

/** Relaunch times within the last hour, oldest first, and whether one more is allowed. */
export function checkRelaunchLimit(history: readonly number[], now: number, max = MAX_RELAUNCHES_PER_HOUR): { allowed: boolean; recent: number[] } {
  const recent = history.filter((at) => Number.isFinite(at) && at > now - HOUR_MS && at <= now).sort((a, b) => a - b);
  return { allowed: recent.length < max, recent };
}

/** True once every named socket accepts a connection within maxMs; null paths are skipped. */
export async function waitForSockets(paths: readonly (string | null)[], options: Pick<RelauncherDeps, "connect" | "now" | "sleep"> & { maxMs: number }): Promise<boolean> {
  const deadline = options.now() + options.maxMs;
  const pending = paths.filter((path): path is string => Boolean(path));
  for (;;) {
    for (const path of [...pending]) if (await options.connect(path)) pending.splice(pending.indexOf(path), 1);
    if (!pending.length) return true;
    if (options.now() >= deadline) return false;
    await options.sleep(SOCKET_RETRY_MS);
  }
}

function connectUnixSocket(path: string): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = createConnection({ path });
    const done = (ok: boolean): void => {
      clearTimeout(timer);
      socket.destroy();
      resolve(ok);
    };
    const timer = setTimeout(() => done(false), 1_000);
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
  });
}

/** Field 22 of /proc/<pid>/stat: the start time that tells a reused pid apart. */
export function processStartTime(pid: number, read: (path: string) => string = (path) => readFileSync(path, "utf8")): string | null {
  try {
    const stat = read(`/proc/${pid}/stat`);
    return stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19] ?? null;
  } catch {
    return null;
  }
}

export interface RelauncherConfig {
  mode: RelaunchMode;
  pid: number;
  /** The pid's start time as Studio read it itself; the helper reads it only after its own startup, when the pid may name another process. */
  startTime?: string | null;
  /** End the old process when it is still there this long after the helper started; null: never. */
  killAfterMs: number | null;
  logFile: string;
  historyFile: string;
  maxPerHour: number;
  displaySocket: string | null;
  busSocket: string | null;
  socketWaitMs: number;
  launch: { command: string; args: string[]; cwd: string } | null;
}

export type RelauncherDeps = ReturnType<typeof relauncherDeps>;

/** The helper's whole run. relaunched: Studio was started again, or ("decide") may be. */
export async function runRelauncher(config: RelauncherConfig, deps: RelauncherDeps): Promise<{ relaunched: boolean; why: string }> {
  const { now, sleep } = deps;
  const startedAt = now();
  // A different start time later means the pid now names another process.
  const seen = deps.startTime(config.pid);
  const started = config.startTime == null || seen === config.startTime ? seen : null;
  const waitGone = async (maxMs: number): Promise<boolean> => {
    const until = now() + maxMs;
    while (started !== null && deps.startTime(config.pid) === started) {
      if (now() >= until) return false;
      await sleep(100);
    }
    return true;
  };
  if (config.killAfterMs !== null) {
    if (await waitGone(config.killAfterMs)) {
      deps.log(started === null ? `pid ${config.pid} had ended before the helper looked` : `pid ${config.pid} ended by itself ${now() - startedAt} ms after the quit`);
    } else {
      deps.log(`pid ${config.pid} still running ${now() - startedAt} ms after the quit (Chromium's shutdown is stuck): ending it`);
      deps.kill(config.pid);
    }
  }
  const no = (why: string) => ({ relaunched: false, why });
  // It holds the single-instance lock until it is gone.
  if (!(await waitGone(KILLED_EXIT_WAIT_MS))) return no(`pid ${config.pid} did not end: not relaunching`);
  if (config.mode === "off") return no("no relaunch from the helper");
  const limit = checkRelaunchLimit(deps.readHistory(), now(), config.maxPerHour);
  if (!limit.allowed) return no(`not relaunching: already relaunched ${limit.recent.length} time(s) in the last hour (limit ${config.maxPerHour})`);
  if (!config.displaySocket) return no("not relaunching: no local display socket to wait for");
  const waitStarted = now();
  if (!(await waitForSockets([config.displaySocket, config.busSocket], { connect: deps.connect, now, sleep, maxMs: config.socketWaitMs }))) {
    return no(`not relaunching: the display${config.busSocket ? " or the session bus" : ""} did not accept a connection within ${config.socketWaitMs} ms (session ended or display server gone)`);
  }
  // An uncounted relaunch would escape the hourly limit.
  if (!deps.writeHistory([...limit.recent, now()])) return no("not relaunching: the relaunch history could not be written, so the hourly limit could not count it");
  const detail = `${limit.recent.length + 1} of ${config.maxPerHour} this hour, ${now() - waitStarted} ms after the old process ended`;
  if (config.mode === "decide" || !config.launch) return { relaunched: true, why: `relaunch ${detail}: the display accepts connections` };
  const newPid = deps.launch(config.launch.command, config.launch.args, config.launch.cwd);
  return newPid === null ? no("the relaunch failed to start") : { relaunched: true, why: `relaunched as pid ${newPid} (${detail})` };
}

/** Starts `command` in its own session, not waited on; its pid, or null. */
export function spawnDetached(command: string, args: string[], env: NodeJS.ProcessEnv, cwd?: string): number | null {
  try {
    const child = spawn(command, args, { cwd, env, detached: true, stdio: "ignore" });
    child.on("error", () => undefined);
    child.unref();
    return child.pid ?? null;
  } catch {
    return null;
  }
}

/** The real effects, for the helper process. */
export function relauncherDeps(config: RelauncherConfig, echo?: (line: string) => void) {
  return {
    startTime: (pid: number): string | null => processStartTime(pid),
    kill: (pid: number): void => {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        /* gone already */
      }
    },
    connect: connectUnixSocket,
    readHistory: (): number[] => {
      try {
        const list = (JSON.parse(readFileSync(config.historyFile, "utf8")) as { relaunches?: unknown }).relaunches;
        return Array.isArray(list) ? list.filter((at): at is number => typeof at === "number") : [];
      } catch {
        return [];
      }
    },
    /** True when the file now holds the list. */
    writeHistory: (relaunches: number[]): boolean => {
      try {
        const temp = `${config.historyFile}.${process.pid}.tmp`;
        writeFileSync(temp, JSON.stringify({ relaunches }));
        renameSync(temp, config.historyFile);
        return true;
      } catch {
        return false;
      }
    },
    launch: (command: string, args: string[], cwd: string): number | null => {
      const env = { ...process.env };
      delete env.ELECTRON_RUN_AS_NODE;
      return spawnDetached(command, args, env, cwd);
    },
    log: (message: string): void => {
      const line = `session-loss relauncher (pid ${process.pid}): ${message}`;
      echo?.(line);
      try {
        appendFileSync(config.logFile, `${new Date().toISOString()} [lifecycle] ${line}\n`, "utf8");
      } catch {
        /* best effort */
      }
    },
    now: Date.now,
    sleep: (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms)),
  };
}

/** The helper inside app.asar runs from the unpacked copy (package.json asarUnpack). */
export function unpackedPath(path: string): string {
  return path.replace(/([\\/])app\.asar([\\/])/, "$1app.asar.unpacked$2");
}

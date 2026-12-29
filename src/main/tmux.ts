// Read-only questions to the user's tmux, and the command that attaches a pane
// to a session. Nothing here starts a server, changes an option or ends a
// session, and nothing runs on a machine without tmux.

import { execFile } from "node:child_process";
import { basename } from "node:path";

import { savedTmuxTarget, type TmuxSession, type TmuxTarget } from "@shared/tmux";

import { findBinaryOutsideNpm } from "./binary-resolver";

const TMUX_TIMEOUT_MS = 2_000;

const shQuote = (text: string): string => `'${text.replace(/'/g, "'\\''")}'`;

let found: { path: string; attachFlags: string } | null = null;

async function tmuxBinary(): Promise<{ path: string; attachFlags: string } | null> {
  if (found || process.platform === "win32") return found;
  const binary = await findBinaryOutsideNpm("tmux");
  if (!binary) return null;
  const version = /(\d+)\.(\d+)/.exec((await run(binary.path, ["-V"])) ?? "");
  // tmux does not know this terminal by name, so it is told on the client's own
  // command line (3.2 and later) and the user's configuration stays as it is.
  // An older tmux stops reading at the first feature it does not know.
  const takesFeatures = version && (Number(version[1]) > 3 || (version[1] === "3" && Number(version[2]) >= 2));
  found = { path: binary.path, attachFlags: takesFeatures ? "-u -T usstyle,hyperlinks" : "-u" };
  return found;
}

function run(path: string, args: string[]): Promise<string | null> {
  const env = { ...process.env };
  delete env.TMUX;
  delete env.TMUX_PANE;
  return new Promise((resolve) => {
    execFile(path, args, { env, timeout: TMUX_TIMEOUT_MS, encoding: "utf8" }, (error, stdout) =>
      resolve(error ? null : stdout));
  });
}

const serverFlags = (socket?: string): string[] => (socket ? ["-S", socket] : []);

function attachLine(tmux: { path: string; attachFlags: string }, target: TmuxTarget): string {
  const server = target.socket ? ` -S ${shQuote(target.socket)}` : "";
  const path = /^[\w./-]+$/.test(tmux.path) ? tmux.path : shQuote(tmux.path);
  return `${path} ${tmux.attachFlags}${server} attach-session -t ${shQuote(`=${target.session}`)}`;
}

/** The sessions on the user's default server; empty without tmux or a server. */
export async function tmuxSessions(): Promise<TmuxSession[]> {
  const tmux = await tmuxBinary();
  if (!tmux) return [];
  const out = await run(tmux.path, ["-u", "list-sessions", "-F", "#{session_windows} #{session_attached} #{session_name}"]);
  return (out ?? "").split("\n").flatMap((line) => {
    const row = /^(\d+) (\d+) (.+)$/.exec(line);
    const target = row && savedTmuxTarget({ session: row[3] });
    if (!row || !target) return [];
    return [{ name: target.session, windows: Number(row[1]), attached: row[2] !== "0", command: attachLine(tmux, target) }];
  });
}

/** The command that attaches to `saved` again, or null when it no longer exists. */
export async function tmuxAttachCommand(saved: unknown): Promise<string | null> {
  const target = savedTmuxTarget(saved);
  const tmux = target && (await tmuxBinary());
  if (!target || !tmux) return null;
  const alive = await run(tmux.path, [...serverFlags(target.socket), "has-session", "-t", `=${target.session}`]);
  return alive === null ? null : attachLine(tmux, target);
}

/** The server flags of a tmux command line, or null when it is another program. */
export function tmuxServerArgs(command: string): string[] | null {
  const words = command.trim().split(/\s+/);
  if (basename(words[0] ?? "") !== "tmux") return null;
  const server: string[] = [];
  for (let i = 1; i < words.length && words[i].startsWith("-"); i += 1) {
    const flag = words[i].slice(0, 2);
    if (!/^-[cfLST]$/.test(flag)) continue;
    const value = words[i].length > 2 ? words[i].slice(2) : words[(i += 1)];
    if (value && (flag === "-L" || flag === "-S")) server.push(flag, value);
  }
  return server;
}

export interface TmuxClientView {
  target: TmuxTarget;
  /** The first process of each pane of the window on screen, and of the other windows. */
  visiblePids: number[];
  hiddenPids: number[];
}

/** What the tmux client `pid` shows. Null when it is not an attached client. */
export async function tmuxClientView(pid: number, command: string): Promise<TmuxClientView | null> {
  const server = tmuxServerArgs(command);
  const tmux = server && (await tmuxBinary());
  if (!server || !tmux) return null;
  const panes = "#{W:#{P:#{pane_pid} },#{P:v#{pane_pid} }}";
  const out = await run(tmux.path, ["-u", ...server, "list-clients", "-F", `#{client_pid}|${panes}|#{socket_path}|#{session_name}`]);
  const row = (out ?? "").split("\n").map((line) => /^(\d+)\|([v\d ]*)\|([^|]*)\|(.+)$/.exec(line)).find((m) => m?.[1] === String(pid));
  if (!row) return null;
  const target = savedTmuxTarget({ session: row[4], ...(server.length > 0 ? { socket: row[3] } : {}) });
  if (!target) return null;
  const pids = row[2].split(" ").filter(Boolean);
  return {
    target,
    visiblePids: pids.filter((entry) => entry.startsWith("v")).map((entry) => Number(entry.slice(1))),
    hiddenPids: pids.filter((entry) => !entry.startsWith("v")).map(Number),
  };
}

/**
 * The processes of the clients that show the tmux pane named by a hook's TMUX
 * and TMUX_PANE; empty while its session is detached, null when tmux cannot say.
 */
export async function tmuxPaneClients(tmuxEnv: string, tmuxPane: string): Promise<number[] | null> {
  const socket = tmuxEnv.replace(/,\d+,\d+$/, "");
  if (!socket.startsWith("/") || !/^%\d+$/.test(tmuxPane)) return null;
  const tmux = await tmuxBinary();
  const out = tmux && (await run(tmux.path, ["-S", socket, "list-clients", "-t", tmuxPane, "-F", "#{client_pid}"]));
  return out === null ? null : out.split("\n").map(Number).filter((pid) => pid > 1);
}

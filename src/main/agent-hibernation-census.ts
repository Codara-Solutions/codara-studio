// Process census for agent hibernation: may this pane's process tree be
// stopped without taking anything but the idle agent with it?
//
// The answer is yes only when the tree is exactly "the pane's shell, maybe a
// launcher chain, the agent, and what the agent started while booting (its
// MCP servers)". Anything else (a dev server the user backgrounded before
// starting the agent, a command the agent ran with its shell tool, a process
// the agent started long after boot) keeps the pane awake. Unknown start
// times or an unreadable process list keep it awake too.
//
// The classifier is pure and unit-tested (scripts/test-agent-hibernation-
// census.cjs); the listing below is the only OS-specific part.

import { execFile, fork } from "node:child_process";
import { promises as fsp } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { runtimeFromProcessCommand } from "@shared/agent-patterns";
import { MAYBE_AGY_RE, type AgentHibernationRuntime } from "@shared/agent-hibernation";
import { commandRunsCodaraMcpServer } from "@shared/codara-mcp-server";
import { commandRunsNativeCli } from "./orchestration/native-cli-process-shutdown";
import { listProcessesWithCommands, processStartMs, readProcFile } from "./owned-process-tree";

export interface CensusProcess {
  pid: number;
  parentPid: number;
  // Epoch ms, or null when the platform did not say.
  startMs: number | null;
  command: string;
  // Resident memory in bytes, when the listing carries it (Windows only).
  memoryBytes?: number | null;
  // Session and process group ids, when the listing carries them (Linux, from /proc).
  sessionId?: number | null;
  processGroupId?: number | null;
  // The named pipe its standard input reads, by path, when that was read
  // (Linux, for the pane terminal's holders: readStandardInputFifos).
  stdinFifo?: string | null;
  // Exited, not yet reaped by its parent (Linux, from /proc).
  zombie?: boolean;
  // The file it runs as the kernel reports it, when that was read (Linux,
  // for Codex's own helpers and their parents: readExecutables).
  executable?: string | null;
}

export type CensusVerdict =
  // memoryBytes: what the pane's whole tree holds, the memory a stop gives
  // back; null when the listing had no memory column (POSIX: the caller then
  // reads it for `pids`, the pane's shell and everything under it).
  // note: what the census let through besides the tree, for the log.
  | { ok: true; agentPid: number; members: number; memoryBytes: number | null; pids: number[]; note?: string }
  | {
      ok: false;
      reason: "process-list-unavailable" | "no-agent-process" | "other-processes";
      detail?: string;
    };

// MCP servers and other helpers an agent starts on launch come up within a
// minute of it. A process that appears later was started by the agent doing
// work (or by the user) and may be anything, a dev server included. Measured
// on Windows while seven restored agents booted at once: `npx` and `pipx` MCP
// servers came up to 32 s after the agent, so 20 s refused every pane. Tool
// shells are refused at any age, so the wider window only admits processes
// that are not running a command for the user.
export const AGENT_BOOT_WINDOW_MS = 60_000;
// `ps -o lstart` has one-second resolution, so a child can read as starting
// up to a second BEFORE its parent.
const START_SLACK_MS = 1_500;
// What one of Codex's own servers starts with itself (npx's shell and node, a
// Python venv's interpreter) comes up within a second or two of it. Codex can
// open its servers with the first message, inside a turn, so a model calling
// a server's command-running tool soon after must not pass: past this window
// a process under a server is judged like any other child. Inside it, each
// step of the start-up chain (npm exec, its `sh -c`, node) also follows its
// own parent within START_SLACK_MS: a fast server can be asked to run a
// command a few seconds after it started, never within a second of it, since
// that takes a model's round trip.
export const CODEX_SERVER_START_WINDOW_MS = 5_000;
// powerlevel10k's git status (gitstatus) forks copies of the pane's shell
// that disown themselves (`&!`): they leave the pane's tree for init (or a
// subreaper) but stay in the shell's session on its terminal, and one of them
// runs gitstatusd. The theme starts them while the shell loads, before its
// first prompt, within a second or two of the shell on an idle machine; a
// restore that starts many panes at once stretches that several-fold. A
// shell that appears later came from something typed or run in the pane.
export const PROMPT_HELPER_START_WINDOW_MS = 30_000;
// powerlevel10k's async worker (internal/worker.zsh, _p9k_worker_start): the
// pane's shell names the pipe its worker reads requests from after itself,
// `$tmpdir/p10k.worker.$EUID.<shell pid>.$EPOCHSECONDS.fifo`, and the worker
// removes the name once it has the pipe open as its standard input.
const P10K_WORKER_FIFO_RE = /(?:^|\/)p10k\.worker\.\d+\.(\d+)\.\d+\.fifo(?: \(deleted\))?$/;

// Codex's code mode host: Codex starts it with a session's first turn, which
// can come any time after boot, and keeps it for as long as it runs. It holds
// no user work (a resumed Codex starts its own), so it may sleep with the
// pane once proved to be Codex's (isCodexOwnHelper). Codex 0.174 with the
// user's shared app-server daemon runs it under the daemon instead; Codex
// started with `-c` overrides, as Codara starts it, runs it under itself.
const CODEX_OWN_HELPER_NAMES = new Set(["codex-code-mode-host"]);
const CODEX_EXECUTABLE_NAME = "codex";

const SHELL_NAME_RE =/^-?(?:zsh|bash|sh|dash|ksh|fish|pwsh|powershell|cmd)(?:\.exe)?$/i;
// Programs a shell or a console host keeps beside the agent that hold no user
// work: the powerlevel10k git status daemon and the Windows console hosts.
const HELPER_NAME_RE = /^(?:gitstatusd(?:-[\w.-]+)?|conhost\.exe|openconsole\.exe)$/i;
// The shell Claude Code's Bash tool runs every command in. Any process under
// it is something the agent ran for the user.
const CLAUDE_TOOL_SHELL_RE = /shell-snapshots[\\/]snapshot-/i;
// A login shell running a command string (`bash -lc "npm run dev"`) is how
// agents run tool commands. Launchers like `npm exec` use a plain `sh -c`.
const LOGIN_COMMAND_SHELL_RE = /^\s*\S*(?:zsh|bash|sh|dash|ksh|fish)(?:\.exe)?\s+(?:-\w*l\w*c\w*|-\w*c\w*l\w*|--login\s+-\w*c)\b/i;
// Claude Code's PowerShell tool on Windows: `cmd.exe /d /s /c ""…\chcp.com"
// 65001 >nul & "…\pwsh.exe" …"`. The code page switch is what tells it apart
// from the `cmd /c npx …` an MCP server is started with, which must not count.
const WINDOWS_POWERSHELL_TOOL_RE = /chcp(?:\.com)?"?\s+65001\b[\s\S]*\b(?:pwsh|powershell)(?:\.exe)?\b/i;
// npm-installed CLIs on Windows run as `node …\@scope\pkg\cli.js`.
// Antigravity's `agy` is one native binary with no npm package: only its
// exact name counts (runtimeFromProcessCommand).
const PACKAGE_PATHS: Record<Exclude<AgentHibernationRuntime, "antigravity" | "omp">, RegExp> = {
  claude: /[\\/]@anthropic-ai[\\/]claude-code[\\/]/i,
  codex: /[\\/]@openai[\\/]codex[\\/]/i,
  grok: /[\\/]@xai-official[\\/]grok[\\/]/i,
  pi: /[\\/]@(?:mariozechner|earendil-works)[\\/]pi-coding-agent[\\/]/i,
};

/**
 * Collapse a command line into whitespace-separated tokens even when a path
 * was quoted because it contains spaces (Windows command lines usually are).
 */
export function normalizeCommandForMatch(command: string): string {
  const tokens: string[] = [];
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(command)) !== null) {
    const token = match[1] ?? match[2] ?? match[3] ?? "";
    if (token) tokens.push(token.replace(/\s+/g, "_"));
  }
  return tokens.join(" ");
}

function executableName(command: string): string {
  const first = normalizeCommandForMatch(command).split(" ", 1)[0] ?? "";
  return first.split(/[\\/]/).pop()?.toLowerCase() ?? "";
}

export function commandRunsAgent(command: string, runtime: AgentHibernationRuntime): boolean {
  const normalized = normalizeCommandForMatch(command);
  if (!normalized) return false;
  if (SHELL_NAME_RE.test(executableName(command))) return false;
  // agy is a native binary: the process itself is named agy. A script that
  // only carries the name (`node tools/agy.js`) is some other program.
  if (runtime === "antigravity") return executableName(command).replace(/\.exe$/, "") === "agy";
  if (runtime === "omp") return runtimeFromProcessCommand(normalized) === "omp";
  if (runtimeFromProcessCommand(normalized) === runtime) return true;
  if (runtime !== "pi" && commandRunsNativeCli(runtime, normalized)) return true;
  const name = executableName(command).replace(/\.exe$/, "");
  return (name === "node" || name === "bun") && PACKAGE_PATHS[runtime].test(normalized);
}

// A path ending in agy (`/opt/bash tools/agy`): agy itself, whatever the
// flattened listing's first word looks like.
const AGY_PATH_RE = /[\\/]agy(?:\.exe)?(?=\s|$)/i;

/**
 * A process that may be agy itself: a path to agy, or an agy word in
 * anything but a shell that typed it (`zsh -ic agy`).
 */
function mayBeAgy(command: string): boolean {
  return AGY_PATH_RE.test(command) || (MAYBE_AGY_RE.test(command) && !isShellProcess(command));
}

function isHelperProcess(command: string): boolean {
  return HELPER_NAME_RE.test(executableName(command));
}

function isShellProcess(command: string): boolean {
  return SHELL_NAME_RE.test(executableName(command));
}

export function isToolShell(command: string): boolean {
  return (
    CLAUDE_TOOL_SHELL_RE.test(command) ||
    LOGIN_COMMAND_SHELL_RE.test(command) ||
    WINDOWS_POWERSHELL_TOOL_RE.test(command)
  );
}

// A path as /proc/<pid>/exe reads it, without the mark a file replaced or
// removed since the process started carries (Codex updates itself).
function splitExecutable(path: string): { dir: string; name: string } | null {
  const clean = path.replace(/ \(deleted\)$/, "");
  const slash = clean.lastIndexOf("/");
  if (!clean.startsWith("/") || slash < 0) return null;
  return { dir: clean.slice(0, slash), name: clean.slice(slash + 1) };
}

/**
 * Is `entry`, under the Codex agent `agentPid`, one of Codex's own helpers
 * (CODEX_OWN_HELPER_NAMES)? Proved, not named: the file it runs, as the
 * kernel reports it rather than its command line, is the helper's, in the
 * same folder as the Codex executable of its parent, which is the agent or a
 * Codex under it (npm's wrapper runs the native binary as a child). A listing
 * without executables (`ps`: macOS, Windows, an unreadable /proc) proves
 * nothing, and such a process is judged like any other child.
 */
function isCodexOwnHelper(
  entry: CensusProcess,
  agentPid: number,
  byPid: ReadonlyMap<number, CensusProcess>,
  underAgent: ReadonlySet<number>,
): boolean {
  if (!CODEX_OWN_HELPER_NAMES.has(executableName(entry.command))) return false;
  const parent = codexParent(entry, agentPid, byPid, underAgent);
  if (!parent) return false;
  const own = entry.executable ? splitExecutable(entry.executable) : null;
  const codex = parent.executable ? splitExecutable(parent.executable) : null;
  return (
    own !== null &&
    codex !== null &&
    CODEX_OWN_HELPER_NAMES.has(own.name) &&
    own.name === executableName(entry.command) &&
    codex.name === CODEX_EXECUTABLE_NAME &&
    own.dir === codex.dir
  );
}

// The Codex that started `entry`: the agent, or a Codex under it.
function codexParent(
  entry: CensusProcess,
  agentPid: number,
  byPid: ReadonlyMap<number, CensusProcess>,
  underAgent: ReadonlySet<number>,
): CensusProcess | null {
  const parent = byPid.get(entry.parentPid);
  if (!parent) return null;
  return parent.pid === agentPid || (underAgent.has(parent.pid) && commandRunsAgent(parent.command, "codex")) ? parent : null;
}

/**
 * Is `entry` a server Codex started itself (an MCP server from its
 * configuration, its code mode host) rather than a command it ran for work?
 * Codex runs every tool command, background terminal and `!` command in a
 * session of its own, off the pane's terminal. Its servers stay in its
 * session, each in a process group of its own. It starts them when the
 * session opens, which can be the first message, long after boot. A shell is
 * never taken for one.
 *
 * This rests on that one Codex behaviour, seen with Codex 0.174 on Linux
 * (tool commands: session id == pid; servers and the code mode host: Codex's
 * session id, process group id == pid): servers get no session of their own,
 * commands do. There is no age limit, since a server opens with a session's
 * first message, and the server is not matched against Codex's configuration:
 * that lives in the user's config.toml, its profiles, the account's Codex
 * home and Codara's `-c` overrides, whose env tables can hold tokens, and the
 * census reads none of them. A Codex that ran a command able to outlive its
 * turn in its own session, in a group of its own but without a session of
 * its own, would have that command pass here at any age. The "codex layout"
 * checks in scripts/test-agent-hibernation-census.cjs pin both sides; change
 * them with this proof.
 */
function isCodexOwnServer(
  entry: CensusProcess,
  agentPid: number,
  byPid: ReadonlyMap<number, CensusProcess>,
  underAgent: ReadonlySet<number>,
): boolean {
  const parent = codexParent(entry, agentPid, byPid, underAgent);
  return (
    parent !== null &&
    typeof entry.sessionId === "number" &&
    entry.sessionId === parent.sessionId &&
    entry.processGroupId === entry.pid &&
    !isShellProcess(entry.command)
  );
}

/**
 * Is `entry` part of one of Codex's own servers (`servers`, proved above it):
 * a process the server started with itself, in its process group and its
 * session, within CODEX_SERVER_START_WINDOW_MS of the server's own start and
 * within START_SLACK_MS of its own parent's? The tree is judged from the top
 * down, so every step between it and the server passed the same test.
 */
function startedWithCodexServer(
  entry: CensusProcess,
  servers: ReadonlyMap<number, CensusProcess>,
  byPid: ReadonlyMap<number, CensusProcess>,
): boolean {
  const parent = byPid.get(entry.parentPid);
  const seen = new Set<number>();
  let server: CensusProcess | undefined;
  for (let cursor = parent; cursor && !seen.has(cursor.pid); cursor = byPid.get(cursor.parentPid)) {
    seen.add(cursor.pid);
    server = servers.get(cursor.pid);
    if (server) break;
  }
  return (
    server !== undefined &&
    parent !== undefined &&
    server.startMs !== null &&
    parent.startMs !== null &&
    entry.startMs !== null &&
    entry.processGroupId === server.pid &&
    entry.sessionId === server.sessionId &&
    entry.startMs >= server.startMs - START_SLACK_MS &&
    entry.startMs <= server.startMs + CODEX_SERVER_START_WINDOW_MS &&
    entry.startMs >= parent.startMs - START_SLACK_MS &&
    entry.startMs <= parent.startMs + START_SLACK_MS
  );
}

/**
 * The pids whose executables the census needs to prove Codex's own helpers
 * in the pane's tree under `rootPid`: each process named like one, and its
 * parent. Empty for other agents.
 */
export function codexHelperProbePids(
  processes: readonly CensusProcess[],
  rootPid: number,
  runtime: AgentHibernationRuntime,
): number[] {
  if (runtime !== "codex") return [];
  const children = new Map<number, CensusProcess[]>();
  for (const entry of processes) {
    const list = children.get(entry.parentPid) ?? [];
    list.push(entry);
    children.set(entry.parentPid, list);
  }
  const pids = new Set<number>();
  const seen = new Set<number>([rootPid]);
  const queue = [rootPid];
  while (queue.length > 0) {
    for (const child of children.get(queue.shift()!) ?? []) {
      if (seen.has(child.pid)) continue;
      seen.add(child.pid);
      queue.push(child.pid);
      if (CODEX_OWN_HELPER_NAMES.has(executableName(child.command))) {
        pids.add(child.pid);
        pids.add(child.parentPid);
      }
    }
  }
  return [...pids].sort((a, b) => a - b);
}

// What a refusal names: the program and its age, never its arguments, which
// can carry tokens and end up in the log.
function describeProcess(entry: CensusProcess, agentStart: number | null): string {
  const name = executableName(entry.command) || "?";
  let age = "";
  if (entry.startMs !== null && agentStart !== null) {
    const seconds = Math.round((entry.startMs - agentStart) / 1000);
    age = ` ${seconds < 0 ? "-" : "+"}${Math.abs(seconds)}s`;
  }
  return `${entry.pid} ${name}${age}`;
}

const GITSTATUS_DAEMON_RE = /^gitstatusd(?:-[\w.-]+)?$/;
const POSIX_SHELL_NAME_RE =/^-?(?:zsh|bash|sh|dash|ksh|fish)$/;
const LOGIN_OR_INTERACTIVE_FLAG_RE = /^(?:-[il]+|--login|--interactive)$/;

/**
 * An interactive shell that runs nothing it was given: a POSIX shell with at
 * most login and interactive flags (and the rc file bash takes through
 * --rcfile, as Codara's bash integration starts it), no script and no -c.
 */
export function isBareShellCommand(command: string): boolean {
  const words = command.trim().split(/\s+/);
  if (!POSIX_SHELL_NAME_RE.test(words[0]?.split("/").pop() ?? "")) return false;
  for (let index = 1; index < words.length; index += 1) {
    const word = words[index];
    if (LOGIN_OR_INTERACTIVE_FLAG_RE.test(word)) continue;
    // One word: a path with a space in it reads as a script after it.
    if ((word === "--rcfile" || word === "--init-file") && index + 1 < words.length && !words[index + 1].startsWith("-")) {
      index += 1;
      continue;
    }
    return false;
  }
  return true;
}

type PromptHelperProof = { ok: true; pids: number[] } | { ok: false; detail: string };

/**
 * May the processes `holders`, which hold the pane's terminal from outside
 * its tree, end with the pane? Only when each one is a prompt theme's own
 * worker (PROMPT_HELPER_START_WINDOW_MS): a copy of the pane's shell, which
 * runs nothing (isBareShellCommand), with the shell's exact command line, in
 * its session, started within the window after it, and with nothing under it
 * but more such copies and known helpers (HELPER_NAME_RE); or a process under
 * one. And every copy is in the process group of a gitstatusd that runs
 * under one of them: gitstatus forks its copies from one short-lived
 * subshell, so they and the daemon share that subshell's group, which
 * nothing else is in and which is not the pane shell's. Or it is in the
 * group of powerlevel10k's async worker, proved by the named pipe the worker
 * reads (see below). Copies of the shell alone say nothing about who made
 * them, and start times read from the listing are whole seconds, too coarse
 * to tell a loop an rc file put in the background from the theme's workers.
 * Anything unknown refuses: a session, group or worker pipe the listing does
 * not carry (`ps`: macOS, Windows, a Linux /proc that could not be read), a
 * start time, a process that left the listing.
 */
function provePromptHelpers(
  holders: readonly number[],
  shell: CensusProcess,
  byPid: ReadonlyMap<number, CensusProcess>,
  children: ReadonlyMap<number, readonly CensusProcess[]>,
): PromptHelperProof {
  // Named by pid, program and age from the pane's shell, never by arguments.
  const refuse = (pid: number, why: string): PromptHelperProof => {
    const entry = byPid.get(pid);
    return { ok: false, detail: `${entry ? describeProcess(entry, shell.startMs) : pid}: ${why}` };
  };
  const bareShell = isBareShellCommand(shell.command);
  // Why `entry` is not a copy of the pane's shell made while it loaded, or null when it is.
  const notHelperShell = (entry: CensusProcess): string | null => {
    if (entry.command !== shell.command) return "not the pane's shell";
    if (!bareShell) return "the pane's shell runs a command";
    if (typeof entry.sessionId !== "number" || typeof shell.sessionId !== "number") return "session unknown";
    if (entry.sessionId !== shell.sessionId) return "another session";
    if (entry.startMs === null || shell.startMs === null) return "start unknown";
    if (entry.startMs < shell.startMs - START_SLACK_MS || entry.startMs > shell.startMs + PROMPT_HELPER_START_WINDOW_MS) {
      return "started apart from the pane's shell";
    }
    return null;
  };

  const accepted = new Set<number>();
  // The process groups gitstatusd runs in, under an accepted copy (null: unknown).
  const daemonGroups = new Set<number | null>();
  // Everything under an accepted copy: more copies or known helpers only.
  const checkBelow = (pid: number): PromptHelperProof | null => {
    for (const child of children.get(pid) ?? []) {
      if (accepted.has(child.pid)) continue;
      // The theme's async worker runs each request in a process substitution
      // and leaves the last one unreaped while the shell sits idle: a zombie,
      // which runs nothing and holds no memory. Only a childless one passes.
      if (child.zombie === true && (children.get(child.pid)?.length ?? 0) === 0) {
        accepted.add(child.pid);
        continue;
      }
      if (isHelperProcess(child.command)) {
        if (GITSTATUS_DAEMON_RE.test(executableName(child.command))) daemonGroups.add(child.processGroupId ?? null);
      } else if (notHelperShell(child) !== null) {
        return refuse(child.pid, "under a prompt helper");
      }
      accepted.add(child.pid);
      const below = checkBelow(child.pid);
      if (below) return below;
    }
    return null;
  };

  for (const pid of holders) {
    if (accepted.has(pid)) continue;
    const holder = byPid.get(pid);
    if (!holder) return refuse(pid, "not listed");
    // The highest copy of the shell above it: the worker the theme forked.
    let top = holder;
    const seen = new Set<number>([holder.pid]);
    for (
      let parent = byPid.get(top.parentPid);
      parent && parent.pid !== shell.pid && !seen.has(parent.pid) && notHelperShell(parent) === null;
    ) {
      seen.add(parent.pid);
      top = parent;
      parent = byPid.get(top.parentPid);
    }
    const why = notHelperShell(top);
    if (why) return refuse(holder.pid, why);
    accepted.add(top.pid);
    const below = checkBelow(top.pid);
    if (below) return below;
    if (!accepted.has(pid)) return refuse(pid, "not a prompt helper");
  }
  // powerlevel10k's async worker and its keepalive: two copies of the shell
  // forked by a process substitution the theme put in a group of its own
  // (`setopt monitor`), which then execs `true` and exits. Its group is
  // neither the shell's nor gitstatus's, its leader is gone, and exactly one
  // copy in it reads this shell's worker pipe (P10K_WORKER_FIFO_RE). That
  // pipe is the evidence a loop an rc file put in the background lacks: job
  // control makes such a loop the leader of its own group, and nothing gave
  // it this shell's worker pipe. A listing without the pipe (macOS, Windows,
  // an unreadable /proc) leaves the copies to the checks below, which refuse.
  const workerGroups = new Set<number>();
  if (typeof shell.processGroupId === "number") {
    const readers = new Map<number, number>();
    for (const pid of accepted) {
      const entry = byPid.get(pid);
      const group = entry?.processGroupId;
      const fifo = entry?.stdinFifo ? P10K_WORKER_FIFO_RE.exec(entry.stdinFifo) : null;
      if (typeof group === "number" && fifo && Number(fifo[1]) === shell.pid) readers.set(group, (readers.get(group) ?? 0) + 1);
    }
    for (const [group, count] of readers) {
      if (count === 1 && group !== shell.processGroupId && !daemonGroups.has(group) && !byPid.has(group)) workerGroups.add(group);
    }
  }
  if (daemonGroups.size === 0 && workerGroups.size === 0) return refuse(holders[0], "no git status daemon under it");
  // A loop of builtins an rc file put in the background is a childless copy
  // like gitstatus's watcher, but job control gave it its own group, or the
  // shell's.
  for (const pid of accepted) {
    const group = byPid.get(pid)?.processGroupId;
    if (
      typeof group !== "number" ||
      typeof shell.processGroupId !== "number" ||
      group === shell.processGroupId ||
      !(daemonGroups.has(group) || workerGroups.has(group))
    ) {
      return refuse(pid, "not in the git status daemon's process group");
    }
  }
  for (const entry of byPid.values()) {
    const group = entry.processGroupId;
    if (typeof group !== "number" || accepted.has(entry.pid)) continue;
    if (daemonGroups.has(group)) return refuse(entry.pid, "in the git status daemon's process group");
    if (workerGroups.has(group)) return refuse(entry.pid, "in the prompt worker's process group");
  }
  return { ok: true, pids: [...accepted].sort((a, b) => a - b) };
}

/**
 * Decide whether the tree under `rootPid` (the pane's shell) holds nothing
 * but the idle agent. Pure: the caller supplies one consistent listing.
 */
export function classifyPaneProcessTree(
  processes: readonly CensusProcess[],
  rootPid: number,
  runtime: AgentHibernationRuntime,
  options: {
    bootWindowMs?: number;
    // Every process holding the pane's terminal: its POSIX tty, or on
    // Windows its console. One that is not in the tree under the pane's
    // shell (a job whose parent exited) still uses the pane and dies with
    // it, so the pane stays awake, unless it is proved to be the prompt
    // theme's own worker (provePromptHelpers). A list without the pane's
    // shell in it is not a real answer.
    terminalPids?: readonly number[] | null;
  } = {},
): CensusVerdict {
  const bootWindowMs = options.bootWindowMs ?? AGENT_BOOT_WINDOW_MS;
  const byPid = new Map<number, CensusProcess>();
  const children = new Map<number, CensusProcess[]>();
  for (const entry of processes) {
    byPid.set(entry.pid, entry);
    const list = children.get(entry.parentPid) ?? [];
    list.push(entry);
    children.set(entry.parentPid, list);
  }
  if (!byPid.has(rootPid)) {
    return { ok: false, reason: "process-list-unavailable", detail: "pane shell not listed" };
  }
  // An agy that replaced the pane's shell (`exec agy`) is not the one the
  // proof would read: the search below starts under the root. A shell that
  // only typed it (`zsh -ic agy`) is fine.
  if (runtime === "antigravity" && mayBeAgy(byPid.get(rootPid)!.command)) {
    return { ok: false, reason: "other-processes", detail: "agy is the pane's own process" };
  }

  // Breadth-first so the shallowest agent process wins: an agent's own MCP
  // servers can carry agent-looking names, the agent itself never sits below
  // one of them.
  const depth = new Map<number, number>([[rootPid, 0]]);
  const queue: number[] = [rootPid];
  const tree: CensusProcess[] = [];
  let agent: CensusProcess | null = null;
  while (queue.length > 0) {
    const pid = queue.shift()!;
    for (const child of children.get(pid) ?? []) {
      if (depth.has(child.pid)) continue;
      depth.set(child.pid, (depth.get(pid) ?? 0) + 1);
      tree.push(child);
      queue.push(child.pid);
      if (!agent && commandRunsAgent(child.command, runtime)) agent = child;
    }
  }
  if (!agent) return { ok: false, reason: "no-agent-process" };
  if (options.terminalPids && !options.terminalPids.includes(rootPid)) {
    return { ok: false, reason: "process-list-unavailable", detail: "terminal holders without the pane shell" };
  }
  const outsideHolders = (options.terminalPids ?? []).filter((pid) => pid !== rootPid && !depth.has(pid));
  let note: string | undefined;
  if (outsideHolders.length > 0) {
    const helpers = provePromptHelpers(outsideHolders, byPid.get(rootPid)!, byPid, children);
    if (!helpers.ok) return { ok: false, reason: "other-processes", detail: `terminal holder ${helpers.detail}` };
    note = `prompt helpers ${helpers.pids.map((pid) => `${pid} ${executableName(byPid.get(pid)?.command ?? "") || "?"}`).join(", ")}`;
  }
  if (agent.startMs === null) {
    return { ok: false, reason: "process-list-unavailable", detail: "agent start time unknown" };
  }

  // The launcher chain from the pane's shell down to the agent.
  const chain = new Set<number>();
  for (let cursor: number | undefined = agent.parentPid; cursor !== undefined && cursor !== rootPid; ) {
    if (chain.has(cursor)) break;
    chain.add(cursor);
    cursor = byPid.get(cursor)?.parentPid;
  }
  const underAgent = new Set<number>();
  const mark = (pid: number): void => {
    for (const child of children.get(pid) ?? []) {
      if (underAgent.has(child.pid)) continue;
      underAgent.add(child.pid);
      mark(child.pid);
    }
  };
  mark(agent.pid);

  const agentStart = agent.startMs;
  const codexHelpers: CensusProcess[] = [];
  const codexServers = new Map<number, CensusProcess>();
  for (const entry of tree) {
    if (entry.pid === agent.pid) continue;
    // Antigravity's proof (antigravity-presence.ts) is read off one agy
    // process: a second one would be stopped unchecked, whenever it started.
    // MAYBE_AGY_RE: unquoted spaces in its path too; a false match only keeps
    // a pane awake. In the launcher chain, the shells that typed it may name it.
    if (runtime === "antigravity" && (chain.has(entry.pid) ? mayBeAgy(entry.command) : MAYBE_AGY_RE.test(entry.command))) {
      return { ok: false, reason: "other-processes", detail: `second agy ${describeProcess(entry, agentStart)}` };
    }
    if (chain.has(entry.pid)) continue;
    if (underAgent.has(entry.pid)) {
      if (isToolShell(entry.command)) {
        return { ok: false, reason: "other-processes", detail: `tool shell ${describeProcess(entry, agentStart)}` };
      }
      // Codara's own MCP server holds no user work and starts no process, but
      // Claude Code connects it lazily, often a minute or more after boot.
      // Only the server itself is exempt from the clock: anything under it is
      // judged like any other child.
      if (commandRunsCodaraMcpServer(entry.command)) continue;
      // The same for Codex's own helper and servers, proved by the file the
      // helper runs or by where Codex started them. What they started with
      // themselves goes with them; anything later is judged on its own.
      if (runtime === "codex") {
        const late = entry.startMs === null || entry.startMs > agentStart + bootWindowMs;
        if (isCodexOwnHelper(entry, agent.pid, byPid, underAgent) || isCodexOwnServer(entry, agent.pid, byPid, underAgent)) {
          codexServers.set(entry.pid, entry);
          if (late) codexHelpers.push(entry);
          continue;
        }
        if (startedWithCodexServer(entry, codexServers, byPid)) {
          if (late) codexHelpers.push(entry);
          continue;
        }
      }
      if (entry.startMs === null) {
        return { ok: false, reason: "process-list-unavailable", detail: `start of ${entry.pid} unknown` };
      }
      if (entry.startMs < agentStart - START_SLACK_MS || entry.startMs > agentStart + bootWindowMs) {
        return { ok: false, reason: "other-processes", detail: `late child ${describeProcess(entry, agentStart)}` };
      }
      // A tool shell can exec its command and lose its recognizable name
      // during the boot window. It still owns a separate terminal session.
      if ((runtime === "codex" || runtime === "claude") && entry.parentPid === agent.pid &&
          entry.sessionId === entry.pid && entry.processGroupId === entry.pid) {
        return { ok: false, reason: "other-processes", detail: `background command ${describeProcess(entry, agentStart)}` };
      }
      continue;
    }
    // Beside the agent: only helpers that hold no user work may be there, or
    // a shell whose own children are all such helpers.
    if (isHelperProcess(entry.command)) continue;
    if (isShellProcess(entry.command) && onlyHelpersBelow(entry.pid, children)) continue;
    return { ok: false, reason: "other-processes", detail: `sibling ${describeProcess(entry, agentStart)}` };
  }
  if (codexHelpers.length > 0) {
    const helpers = `codex helpers ${codexHelpers.map((entry) => describeProcess(entry, agentStart)).join(", ")}`;
    note = note ? `${note}; ${helpers}` : helpers;
  }
  let memoryBytes: number | null = 0;
  for (const entry of [byPid.get(rootPid)!, ...tree]) {
    const bytes = entry.memoryBytes;
    if (typeof bytes !== "number" || !Number.isFinite(bytes) || bytes < 0) {
      memoryBytes = null;
      break;
    }
    memoryBytes += bytes;
  }
  return {
    ok: true,
    agentPid: agent.pid,
    members: tree.length,
    memoryBytes,
    pids: [rootPid, ...tree.map((entry) => entry.pid)],
    ...(note ? { note } : {}),
  };
}

function onlyHelpersBelow(pid: number, children: Map<number, CensusProcess[]>): boolean {
  for (const child of children.get(pid) ?? []) {
    if (!isHelperProcess(child.command)) return false;
    if (!onlyHelpersBelow(child.pid, children)) return false;
  }
  return true;
}

// ── Listing ─────────────────────────────────────────────────────────────────

const execFileAsync = promisify(execFile);
// Get-CimInstance needs a PowerShell start plus a WMI query; on a busy
// Windows machine that alone can take a few seconds. Hibernation is never in
// a hurry, so it waits longer than the account-switch listing does.
const WINDOWS_LIST_TIMEOUT_MS = 15_000;
const WINDOWS_LIST_MAX_BYTES = 8 * 1024 * 1024;

/** `/Date(1760000000000)/` (Windows PowerShell 5) or an ISO stamp (pwsh 7). */
export function parseWindowsCreationDate(value: unknown): number | null {
  if (typeof value !== "string" || !value) return null;
  const legacy = /^\/Date\((-?\d+)(?:[+-]\d{4})?\)\/$/.exec(value);
  if (legacy) {
    const ms = Number(legacy[1]);
    return Number.isFinite(ms) && ms > 0 ? ms : null;
  }
  const ms = Date.parse(value);
  return Number.isFinite(ms) && ms > 0 ? ms : null;
}

export function parseWindowsCensusList(output: string): CensusProcess[] | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(output);
  } catch {
    return null;
  }
  const rows = Array.isArray(parsed) ? parsed : parsed ? [parsed] : [];
  const out: CensusProcess[] = [];
  for (const row of rows) {
    if (!row || typeof row !== "object") continue;
    const record = row as Record<string, unknown>;
    const pid = Number(record.ProcessId);
    const parentPid = Number(record.ParentProcessId);
    if (!Number.isSafeInteger(pid) || pid <= 0 || !Number.isSafeInteger(parentPid) || parentPid < 0) {
      continue;
    }
    const workingSet = Number(record.WorkingSetSize);
    out.push({
      pid,
      parentPid,
      memoryBytes: Number.isFinite(workingSet) && workingSet >= 0 && record.WorkingSetSize !== null ? workingSet : null,
      startMs: parseWindowsCreationDate(record.CreationDate),
      // Protected processes report no command line; fall back to the image
      // name so the classifier still sees what it is.
      command:
        typeof record.CommandLine === "string" && record.CommandLine
          ? record.CommandLine
          : typeof record.Name === "string"
            ? record.Name
            : "",
    });
  }
  return out;
}

async function listWindowsCensus(): Promise<CensusProcess[] | null> {
  try {
    const { stdout } = await execFileAsync(
      "powershell.exe",
      [
        "-NoLogo",
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        [
          "Get-CimInstance Win32_Process",
          "Select-Object ProcessId,ParentProcessId,CreationDate,CommandLine,Name,WorkingSetSize",
          "ConvertTo-Json -Compress",
        ].join(" | "),
      ],
      {
        encoding: "utf8",
        timeout: WINDOWS_LIST_TIMEOUT_MS,
        maxBuffer: WINDOWS_LIST_MAX_BYTES,
        windowsHide: true,
      },
    );
    return parseWindowsCensusList(stdout);
  } catch {
    return null;
  }
}

/**
 * Every process holding the pane's terminal, for the census. POSIX: the
 * processes whose controlling terminal is the pane's tty. Windows: the
 * processes attached to the pane's console, which is what node-pty's kill
 * stops (it kills the whole console process list, or closes the console
 * under them). Null when that cannot be read; the caller then refuses.
 */
export function listPaneTerminalPids(
  pane: { pid: number; ttyPath: string | null },
  platform: NodeJS.Platform = process.platform,
): Promise<number[] | null> {
  return platform === "win32" ? listConsolePids(pane.pid) : listTerminalPids(pane.ttyPath, platform);
}

/**
 * The answer of node-pty's console-list agent: the pids attached to the
 * console, minus the agent itself (it attaches to the console to ask).
 * Null for anything that is not a list of pids.
 */
export function consolePidsFromAgentMessage(message: unknown, agentPid: number | undefined): number[] | null {
  const list = (message as { consoleProcessList?: unknown } | null)?.consoleProcessList;
  if (!Array.isArray(list) || list.length === 0) return null;
  const pids: number[] = [];
  for (const value of list) {
    if (!Number.isSafeInteger(value) || (value as number) <= 0) return null;
    if (value !== agentPid) pids.push(value as number);
  }
  return pids;
}

const CONSOLE_LIST_TIMEOUT_MS = 8_000;

/**
 * Windows: the pids attached to the console of the pane whose shell is
 * `shellPid`, read by node-pty's own console-list agent (the helper its kill
 * uses), forked here so a failure or timeout answers null instead of the
 * shell alone.
 */
export function listConsolePids(shellPid: number, agentScript?: string): Promise<number[] | null> {
  if (!Number.isSafeInteger(shellPid) || shellPid <= 0) return Promise.resolve(null);
  let script: string;
  try {
    // `agentScript` is for tests: a stand-in agent that answers like node-pty's.
    script =
      agentScript ??
      join(dirname(createRequire(__filename).resolve("node-pty/package.json")), "lib", "conpty_console_list_agent.js");
  } catch {
    return Promise.resolve(null);
  }
  return new Promise((resolve) => {
    let settled = false;
    let child: ReturnType<typeof fork> | null = null;
    const finish = (value: number[] | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        child?.kill();
      } catch {
        /* already gone */
      }
      resolve(value);
    };
    const timer = setTimeout(() => finish(null), CONSOLE_LIST_TIMEOUT_MS);
    try {
      child = fork(script, [String(shellPid)], { stdio: ["ignore", "ignore", "ignore", "ipc"] });
    } catch {
      finish(null);
      return;
    }
    const agentPid = child.pid;
    child.on("message", (message) => finish(consolePidsFromAgentMessage(message, agentPid)));
    child.on("error", () => finish(null));
    // The helper sends its answer and exits at once; "exit" can come before
    // that message is read, so it waits a moment before giving up on it.
    child.on("exit", () => setTimeout(() => finish(null), 250));
  });
}

/**
 * POSIX: the pids whose controlling terminal is exactly `ttyPath`. Null when
 * that cannot be read, including a pane whose terminal is unknown; the caller
 * then refuses to stop the pane.
 */
export async function listTerminalPids(
  ttyPath: string | null,
  platform: NodeJS.Platform = process.platform,
): Promise<number[] | null> {
  if (platform === "win32") return null;
  if (!ttyPath) return null;
  try {
    const { stdout } = await execFileAsync("ps", ["-t", ttyPath, "-o", "pid="], {
      encoding: "utf8",
      timeout: 5_000,
      maxBuffer: 256 * 1024,
      windowsHide: true,
    });
    const pids: number[] = [];
    for (const line of stdout.split(/\r?\n/)) {
      const pid = Number(line.trim());
      if (line.trim() && Number.isSafeInteger(pid) && pid > 0) pids.push(pid);
    }
    return pids;
  } catch {
    return null;
  }
}

/**
 * Linux: for each of `pids` whose standard input is a named pipe named like a
 * prompt worker's (P10K_WORKER_FIFO_RE), the pipe's path as /proc shows it
 * (ending in " (deleted)" once its name was removed). A pid whose input is
 * anything else, or could not be read, is left out: the census then has no
 * evidence for it and refuses as before. Elsewhere: empty. Only such a name is
 * followed to check its type: following any other input (a file on a hung
 * network mount) could block.
 */
export async function readStandardInputFifos(
  pids: readonly number[],
  options: {
    platform?: NodeJS.Platform;
    readlink?: (path: string) => Promise<string>;
    isFifo?: (path: string) => Promise<boolean>;
  } = {},
): Promise<Map<number, string>> {
  const found = new Map<number, string>();
  if ((options.platform ?? process.platform) !== "linux") return found;
  const readlink = options.readlink ?? ((path: string) => fsp.readlink(path));
  const isFifo = options.isFifo ?? (async (path: string) => (await fsp.stat(path)).isFIFO());
  await Promise.all(
    [...new Set(pids)]
      .filter((pid) => Number.isSafeInteger(pid) && pid > 0)
      .map(async (pid) => {
        const fd = `/proc/${pid}/fd/0`;
        try {
          const target = await readlink(fd);
          // An anonymous pipe reads `pipe:[inode]`: no name to judge.
          if (!target.startsWith("/") || !P10K_WORKER_FIFO_RE.test(target)) return;
          if (await isFifo(fd)) found.set(pid, target);
        } catch {
          /* exited, or not ours to read: no evidence */
        }
      }),
  );
  return found;
}

/**
 * Linux: the file each of `pids` runs, from /proc/<pid>/exe. A pid that could
 * not be read (exited, not ours) is left out, and the census then has no
 * evidence for it. Elsewhere: empty.
 */
export async function readExecutables(
  pids: readonly number[],
  options: { platform?: NodeJS.Platform; readlink?: (path: string) => Promise<string> } = {},
): Promise<Map<number, string>> {
  const found = new Map<number, string>();
  if ((options.platform ?? process.platform) !== "linux") return found;
  const readlink = options.readlink ?? ((path: string) => fsp.readlink(path));
  await Promise.all(
    [...new Set(pids)]
      .filter((pid) => Number.isSafeInteger(pid) && pid > 0)
      .map(async (pid) => {
        try {
          const target = await readlink(`/proc/${pid}/exe`);
          if (target.startsWith("/")) found.set(pid, target);
        } catch {
          /* exited, or not ours to read: no evidence */
        }
      }),
  );
  return found;
}

/** `processes` with the executables read for some of them. */
export function withExecutables(processes: readonly CensusProcess[], executables: ReadonlyMap<number, string>): CensusProcess[] {
  return processes.map((entry) => (executables.has(entry.pid) ? { ...entry, executable: executables.get(entry.pid) } : entry));
}

/** `processes` with the standard-input pipes read for some of them. */
export function withStandardInputs(processes: readonly CensusProcess[], fifos: ReadonlyMap<number, string>): CensusProcess[] {
  return processes.map((entry) => (fifos.has(entry.pid) ? { ...entry, stdinFifo: fifos.get(entry.pid) } : entry));
}

// ── Memory of the pane's tree (POSIX) ───────────────────────────────────────
// The POSIX listing has no memory column, so the sleep reads it for the few
// processes it is about to stop. Linux: each one's proportional set size of
// anonymous and shared memory (smaps_rollup "Pss_Anon" + "Pss_Shmem"). Pss
// splits pages the processes share (heap pages a fork shares) instead of
// counting them once per process, and file-backed pages (the node binary,
// its libraries) are left out: they stay in the page cache after the stop,
// so they are not given back. Older kernels: the whole Pss; then the status
// file's RssAnon + RssShmem, then VmRSS. Elsewhere: `ps -o rss`.

/** Kilobytes in a /proc line such as "Pss:  123456 kB"; null when absent. */
export function procKbField(text: string, field: string): number | null {
  const match = new RegExp(`^${field}:\\s+(\\d+)\\s+kB`, "m").exec(text);
  const kb = match ? Number(match[1]) : NaN;
  return Number.isFinite(kb) && kb >= 0 ? kb : null;
}

/** Sum of `ps -o pid=,rss=` rows (kB) for the listed pids; null when a row is unreadable. */
export function parsePsRss(output: string): number | null {
  let kb = 0;
  for (const line of output.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const match = /^\s*(\d+)\s+(\d+)\s*$/.exec(line);
    if (!match) return null;
    kb += Number(match[2]);
  }
  return kb * 1024;
}

// Kilobytes the stop gives back, from one /proc file's text; null when the
// file has none of the fields.
function freedKb(file: "smaps_rollup" | "status", text: string): number | null {
  const sum = (a: string, b: string): number | null => {
    const first = procKbField(text, a);
    return first === null ? null : first + (procKbField(text, b) ?? 0);
  };
  if (file === "smaps_rollup") return sum("Pss_Anon", "Pss_Shmem") ?? procKbField(text, "Pss");
  return sum("RssAnon", "RssShmem") ?? procKbField(text, "VmRSS");
}

async function linuxProcessMemoryBytes(pid: number, read: (path: string) => Promise<string>): Promise<number | null> {
  for (const file of ["smaps_rollup", "status"] as const) {
    try {
      const kb = freedKb(file, await read(`/proc/${pid}/${file}`));
      // A kernel thread or zombie has no memory lines: it holds nothing.
      if (kb !== null) return kb * 1024;
      if (file === "status") return 0;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null)?.code;
      // Gone since the listing: it holds nothing any more.
      if (code === "ENOENT" || code === "ESRCH") return 0;
    }
  }
  return null;
}

/**
 * What the processes `pids` hold in memory, in bytes; null when it cannot be
 * read for every one of them (never a partial sum presented as the whole).
 */
export async function readTreeMemoryBytes(
  pids: readonly number[],
  options: { platform?: NodeJS.Platform; read?: (path: string) => Promise<string> } = {},
): Promise<number | null> {
  const unique = [...new Set(pids)].filter((pid) => Number.isSafeInteger(pid) && pid > 0);
  if (unique.length === 0) return null;
  const platform = options.platform ?? process.platform;
  if (platform === "win32") return null;
  if (platform === "linux") {
    const read = options.read ?? (async (path: string) => (await readProcFile(path)).toString("utf8"));
    const sizes = await Promise.all(unique.map((pid) => linuxProcessMemoryBytes(pid, read)));
    return sizes.some((size) => size === null) ? null : sizes.reduce<number>((sum, size) => sum + (size ?? 0), 0);
  }
  try {
    const { stdout } = await execFileAsync("ps", ["-o", "pid=,rss=", "-p", unique.join(",")], {
      encoding: "utf8",
      timeout: 5_000,
      maxBuffer: 256 * 1024,
    });
    return parsePsRss(stdout);
  } catch (error) {
    // `ps -p` exits 1 when none of the pids is left: nothing is held.
    const code = (error as { code?: unknown }).code;
    const stdout = (error as { stdout?: unknown }).stdout;
    return code === 1 && typeof stdout === "string" && !stdout.trim() ? 0 : null;
  }
}

/** Every process on the machine with start time and command, or null. */
export async function listCensusProcesses(): Promise<CensusProcess[] | null> {
  if (process.platform === "win32") return listWindowsCensus();
  // A fresh listing: the decision stops processes, so it never reuses one.
  const listed = await listProcessesWithCommands(0);
  if (!listed) return null;
  return listed.map((entry) => ({
    pid: entry.pid,
    parentPid: entry.parentPid,
    startMs: processStartMs(entry.startedAt),
    command: entry.command,
    sessionId: entry.sessionId ?? null,
    processGroupId: entry.processGroupId ?? null,
    ...(entry.zombie ? { zombie: true } : {}),
  }));
}

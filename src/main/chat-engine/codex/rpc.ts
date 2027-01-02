// Framing and failure rules follow T3 Code's effect-codex-app-server package
// (packages/effect-codex-app-server/src/protocol.ts), MIT, (c) T3 Tools Inc.
import { execFile, spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { endsThere, type AgentMachine, type MachineChild } from "../machine";
import type { RequestId } from "./protocol";

/** Codex answered, and refused. What was asked did not happen. */
export class CodexRequestError extends Error {
  constructor(readonly method: string, readonly code: number, message: string) {
    super(message);
  }
}

/** Written, never answered: the process died or went silent. */
export class CodexUnansweredError extends Error {}

export interface CodexRpcHandlers {
  notification(method: string, params: unknown): void;
  request(id: RequestId, method: string, params: unknown): void;
  /** Once, after the process has exited and its output has drained. */
  exit(info: { code: number | null; signal: NodeJS.Signals | null }): void;
  log(message: string): void;
}

const MAX_LINE_CHARS = 128 * 1024 * 1024;
const REQUEST_TIMEOUT_MS = 120_000;
const STDERR_TAIL_CHARS = 4_000;
const GRACE_MS = 5_000;
const TERM_MS = 2_000;
const CENSUS_DELAY_MS = 500;

/**
 * An npm install on Windows is a batch shim, and cmd.exe rewrites the quoted
 * TOML in Studio's launch flags. Its script runs under node directly instead.
 */
export function codexCommand(binary: string, args: string[]): { file: string; args: string[] } {
  if (process.platform !== "win32" || !/\.(cmd|bat|ps1)$/i.test(binary)) return { file: binary, args };
  const dir = dirname(binary);
  const script = join(dir, "node_modules", "@openai", "codex", "bin", "codex.js");
  if (!existsSync(script)) throw new Error("Studio could not find the Codex program behind this npm shortcut. Reinstall Codex, then try again.");
  const node = join(dir, "node.exe");
  return { file: existsSync(node) ? node : "node.exe", args: [script, ...args] };
}

interface ProcessEntry { pid: number; ppid: number; started: string }

function run(file: string, args: string[]): Promise<string> {
  return new Promise(resolve => {
    execFile(file, args, { timeout: 5_000, maxBuffer: 16 * 1024 * 1024, windowsHide: true }, (_error, stdout) => resolve(stdout ?? ""));
  });
}

async function listProcesses(): Promise<ProcessEntry[]> {
  const output = await run("ps", ["-axo", "pid=,ppid=,lstart="]);
  return output.split("\n").flatMap(line => {
    const match = /^\s*(\d+)\s+(\d+)\s+(.+?)\s*$/.exec(line);
    return match ? [{ pid: Number(match[1]), ppid: Number(match[2]), started: match[3] }] : [];
  });
}

async function descendants(root: number): Promise<ProcessEntry[]> {
  const all = await listProcesses();
  const found: ProcessEntry[] = [];
  const parents = new Set([root]);
  for (let grew = true; grew;) {
    grew = false;
    for (const entry of all) {
      if (!parents.has(entry.ppid) || parents.has(entry.pid)) continue;
      parents.add(entry.pid);
      found.push(entry);
      grew = true;
    }
  }
  return found;
}

// The start time tells a survivor from a stranger that took over its pid.
async function survivors(entries: ProcessEntry[]): Promise<ProcessEntry[]> {
  if (entries.length === 0) return [];
  const alive = new Set((await listProcesses()).map(entry => `${entry.pid} ${entry.started}`));
  return entries.filter(entry => alive.has(`${entry.pid} ${entry.started}`));
}

function signal(pid: number, name: NodeJS.Signals): void {
  try { process.kill(pid, name); } catch { /* already gone */ }
}

const wait = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

async function reap(entries: ProcessEntry[]): Promise<void> {
  let left = await survivors(entries);
  for (const entry of left) signal(entry.pid, "SIGTERM");
  for (let tries = 0; left.length > 0 && tries < 40; tries++) {
    await wait(50);
    left = await survivors(left);
    if (tries === 20) for (const entry of left) signal(entry.pid, "SIGKILL");
  }
}

/** One `codex app-server` child, spoken to in JSON lines over stdio. */
export class CodexRpc {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly pending = new Map<RequestId, { method: string; resolve(value: unknown): void; reject(error: Error): void; timer: NodeJS.Timeout }>();
  private readonly exited: Promise<void>;
  private nextId = 1;
  private buffered: string[] = [];
  private bufferedChars = 0;
  private stderrTail = "";
  private gone = false;
  private closing: Promise<void> | null = null;
  private census: NodeJS.Timeout | null = null;
  private owned: ProcessEntry[] = [];
  private reaped: Promise<void> = Promise.resolve();

  constructor(options: { binary: string; args: string[]; cwd: string; env: NodeJS.ProcessEnv; machine?: AgentMachine }, private readonly handlers: CodexRpcHandlers) {
    const command = codexCommand(options.binary, options.args);
    this.child = options.machine ? options.machine.spawn(command, options) : spawn(command.file, command.args, {
      cwd: options.cwd, env: options.env, windowsHide: true, stdio: ["pipe", "pipe", "pipe"],
      // Its own group, so a crash can be followed by a kill of what it left.
      detached: process.platform !== "win32",
    });
    this.child.stdout.setEncoding("utf8");
    this.child.stderr.setEncoding("utf8");
    this.child.stdout.on("data", (chunk: string) => this.read(chunk));
    this.child.stderr.on("data", (chunk: string) => { this.stderrTail = (this.stderrTail + chunk).slice(-STDERR_TAIL_CHARS); });
    this.child.stdin.on("error", () => { /* the exit handler reports it */ });
    this.exited = new Promise(resolve => {
      const finish = (code: number | null, name: NodeJS.Signals | null) => {
        if (this.gone) return;
        this.gone = true;
        for (const [id, entry] of this.pending) this.settle(id, () => entry.reject(new CodexUnansweredError(`Codex stopped before it answered ${entry.method}.`)));
        if (this.census) clearTimeout(this.census);
        this.killGroup("SIGKILL");
        if (!this.closing) this.reaped = reap(this.owned);
        this.handlers.exit({ code, signal: name });
        resolve();
      };
      this.child.once("error", error => {
        this.stderrTail = error.message;
        finish(null, null);
      });
      this.child.once("exit", (code, name) => {
        // A grandchild can hold stdout open, so "close" alone may never come.
        const timer = setTimeout(() => finish(code, name), 500);
        this.child.once("close", () => { clearTimeout(timer); finish(code, name); });
      });
    });
  }

  get pid(): number | undefined {
    return this.child.pid;
  }

  /** For a failed start, where Codex explains itself only on stderr. */
  startupError(): string {
    const lines = this.stderrTail.replace(/\x1b\[[0-9;]*m/g, "").split("\n").map(line => line.trim()).filter(Boolean);
    return lines.find(line => /^error\b/i.test(line)) ?? lines.at(-1) ?? "";
  }

  request<T>(method: string, params: unknown, timeoutMs = REQUEST_TIMEOUT_MS): Promise<T> {
    if (this.gone || this.closing) return Promise.reject(new Error("Codex is not running."));
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.settle(id, () => reject(new CodexUnansweredError(`Codex did not answer ${method} in time.`)));
      }, timeoutMs);
      this.pending.set(id, { method, resolve: resolve as (value: unknown) => void, reject, timer });
      this.write({ id, method, params });
    });
  }

  notify(method: string): void {
    this.write({ method });
  }

  respond(id: RequestId, result: unknown): void {
    this.write({ id, result });
  }

  refuse(id: RequestId, message: string): void {
    this.write({ id, error: { code: -32601, message } });
  }

  /** Resolves once the process and everything it started have exited. */
  close(): Promise<void> {
    return this.closing ??= this.end();
  }

  private async end(): Promise<void> {
    const endThere = endsThere(this.child);
    if (endThere) {
      await endThere(() => this.child.stdin.end());
      return this.exited;
    }
    const pid = this.child.pid;
    if (pid === undefined) return this.exited;
    if (process.platform === "win32") {
      this.child.stdin.end();
      if (!await this.exitsWithin(GRACE_MS)) await run("taskkill", ["/T", "/F", "/PID", String(pid)]);
      return this.exited;
    }
    const owned = this.gone ? [] : await descendants(pid);
    // The end of its input is the app-server's own signal to save and leave.
    this.child.stdin.end();
    if (!await this.exitsWithin(GRACE_MS)) {
      this.handlers.log("codex app-server ignored the end of its input; terminating it");
      signal(pid, "SIGTERM");
      if (!await this.exitsWithin(TERM_MS)) signal(pid, "SIGKILL");
    }
    await this.exited;
    await this.reaped;
    await reap(owned);
  }

  /**
   * Commands run in groups of their own, and lose their parent when Codex
   * dies. Only a look taken while it lives can find them afterwards.
   */
  watchChildren(): void {
    if (endsThere(this.child)) return (this.child as MachineChild).watchChildren();
    const pid = this.child.pid;
    if (process.platform === "win32" || pid === undefined || this.gone || this.closing) return;
    if (this.census) clearTimeout(this.census);
    this.census = setTimeout(() => {
      this.census = null;
      void descendants(pid).then(found => { if (!this.gone) this.owned = found; });
    }, CENSUS_DELAY_MS);
    this.census.unref();
  }

  private exitsWithin(ms: number): Promise<boolean> {
    let timer: NodeJS.Timeout;
    return Promise.race([
      this.exited.then(() => true),
      new Promise<boolean>(resolve => { timer = setTimeout(() => resolve(false), ms); }),
    ]).finally(() => clearTimeout(timer));
  }

  private killGroup(name: NodeJS.Signals): void {
    if (process.platform !== "win32" && this.child.pid !== undefined) signal(-this.child.pid, name);
  }

  private settle(id: RequestId, done: () => void): void {
    const entry = this.pending.get(id);
    if (!entry) return;
    clearTimeout(entry.timer);
    this.pending.delete(id);
    done();
  }

  private write(message: object): void {
    if (this.gone || !this.child.stdin.writable) return;
    this.child.stdin.write(`${JSON.stringify(message)}\n`);
  }

  private read(chunk: string): void {
    let start = 0;
    for (let end = chunk.indexOf("\n"); end >= 0; end = chunk.indexOf("\n", start)) {
      this.buffered.push(chunk.slice(start, end));
      const line = this.buffered.join("");
      this.buffered = [];
      this.bufferedChars = 0;
      start = end + 1;
      if (line.trim()) this.receive(line);
    }
    if (start >= chunk.length) return;
    this.buffered.push(chunk.slice(start));
    this.bufferedChars += chunk.length - start;
    if (this.bufferedChars > MAX_LINE_CHARS) {
      this.handlers.log("codex app-server sent an oversized message; stopping it");
      this.buffered = [];
      this.bufferedChars = 0;
      this.child.kill("SIGKILL");
    }
  }

  private receive(line: string): void {
    let message: { id?: RequestId; method?: unknown; params?: unknown; result?: unknown; error?: { code?: number; message?: string } };
    try {
      message = JSON.parse(line);
    } catch {
      this.handlers.log("codex app-server wrote a line that is not JSON; ignored");
      return;
    }
    if (typeof message !== "object" || message === null) return;
    if (typeof message.method === "string") {
      // One bad event must not take the session down with it.
      try {
        if (message.id === undefined) this.handlers.notification(message.method, message.params);
        else this.handlers.request(message.id, message.method, message.params);
      } catch (error) {
        this.handlers.log(`codex ${message.method} could not be handled: ${error instanceof Error ? error.name : "error"}`);
        if (message.id !== undefined) this.refuse(message.id, "The client could not handle this request.");
      }
      return;
    }
    const id = message.id;
    const entry = id === undefined ? undefined : this.pending.get(id);
    if (id === undefined || !entry) return;
    const { error } = message;
    this.settle(id, () => error
      ? entry.reject(new CodexRequestError(entry.method, error.code ?? 0, error.message ?? "Codex refused the request."))
      : entry.resolve(message.result));
  }
}

import { execFile, spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync } from "node:fs";
import { open } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import {
  aliveProcesses, captureOwnedProcessTree, type OwnedProcessIdentity,
} from "../../owned-process-tree";
import { endsThere, machineOutput, type AgentMachine } from "../machine";

export interface AgentCommand { file: string; args: string[] }

export interface AgentProcessHandlers {
  message(value: Record<string, unknown>): void;
  /** Once, after the process has exited and its output has drained. */
  exit(info: { code: number | null; signal: NodeJS.Signals | null }): void;
  log(message: string): void;
}

/** The process ended before the bytes were handed to it. */
export class AgentNotRunningError extends Error {}

const NEWLINE = 0x0a;
// A resumed history repeats every picture and tool result, one line each.
const MAX_LINE_BYTES = 128 * 1024 * 1024;
const GRACE_MS = 5_000;
const TERM_MS = 2_000;
const STDERR_TAIL_CHARS = 4_000;

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * How to start an installed CLI. A script with a `node` beside it runs under
 * that node, because the app's own PATH may hold another version or none. On
 * Windows an npm shim is a batch file, which spawn cannot start; `npmScript`
 * is the program behind it, below the shim's node_modules.
 */
export async function agentCommand(binary: string, args: string[], npmScript?: string): Promise<AgentCommand> {
  // Of another machine, where its own PATH finds it.
  if (!isAbsolute(binary)) return { file: binary, args };
  const dir = dirname(binary);
  if (process.platform === "win32") {
    if (!/\.(cmd|bat|ps1)$/i.test(binary)) return { file: binary, args };
    const script = npmScript && join(dir, "node_modules", ...npmScript.split("/"));
    if (!script || !existsSync(script)) throw new Error("Studio could not find the program behind this shortcut. Reinstall it, then try again.");
    const node = join(dir, "node.exe");
    return { file: existsSync(node) ? node : "node.exe", args: [script, ...args] };
  }
  const node = join(dir, "node");
  if (!existsSync(node)) return { file: binary, args };
  const file = await open(binary, "r");
  try {
    const { buffer, bytesRead } = await file.read(Buffer.alloc(64), 0, 64, 0);
    return /^#!\s*\/usr\/bin\/env\s+node\r?\n/.test(buffer.toString("utf8", 0, bytesRead))
      ? { file: node, args: [binary, ...args] } : { file: binary, args };
  } finally {
    await file.close();
  }
}

/** The output of a short informational run, or null when it could not run. */
export function agentOutput(command: AgentCommand, env: NodeJS.ProcessEnv, machine?: AgentMachine): Promise<string | null> {
  if (machine) return machineOutput(machine, command, env);
  return new Promise((resolve) => {
    const child = execFile(command.file, command.args, { env, timeout: 30_000, maxBuffer: 1024 * 1024, windowsHide: true },
      (error, stdout, stderr) => resolve(error ? null : `${stdout}\n${stderr}`));
    child.stdin?.end();
  });
}

/** "1.2.3" from a --version line, compared by its first three numbers. */
export function versionAtLeast(output: string, minimum: string): boolean {
  const found = /(\d+)\.(\d+)\.(\d+)/.exec(output);
  if (!found) return false;
  const wanted = minimum.split(".").map(Number);
  for (let index = 0; index < 3; index++) {
    const difference = Number(found[index + 1]) - wanted[index];
    if (difference !== 0) return difference > 0;
  }
  return true;
}

/**
 * One agent process, spoken to in JSON lines over stdio. Lines are split on
 * LF alone: Node's readline also splits on U+2028 and U+2029, which JSON
 * strings may contain.
 */
export class AgentProcess {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly exited: Promise<void>;
  private pending: Buffer[] = [];
  private pendingBytes = 0;
  private skipping = false;
  private stderrTail = "";
  private gone = false;
  private closing: Promise<void> | null = null;

  constructor(command: AgentCommand, options: { cwd: string; env: NodeJS.ProcessEnv; machine?: AgentMachine }, private readonly handlers: AgentProcessHandlers) {
    this.child = options.machine ? options.machine.spawn(command, options) : spawn(command.file, command.args, {
      cwd: options.cwd, env: options.env, windowsHide: true, stdio: ["pipe", "pipe", "pipe"],
      // Its own group, so a crash can be followed by a kill of what it left.
      detached: process.platform !== "win32",
    });
    this.child.stdout.on("data", (chunk: Buffer) => this.read(chunk));
    this.child.stderr.setEncoding("utf8");
    this.child.stderr.on("data", (chunk: string) => { this.stderrTail = (this.stderrTail + chunk).slice(-STDERR_TAIL_CHARS); });
    this.child.stdin.on("error", () => { /* the exit handler reports it */ });
    this.exited = new Promise((resolve) => {
      const finish = (code: number | null, signal: NodeJS.Signals | null) => {
        if (this.gone) return;
        this.gone = true;
        this.signalGroup("SIGKILL");
        this.handlers.exit({ code, signal });
        resolve();
      };
      this.child.once("error", (error) => {
        this.stderrTail = error.message;
        if (this.child.pid === undefined) finish(null, null);
      });
      this.child.once("exit", (code, signal) => {
        // A grandchild can hold stdout open, so "close" alone may never come.
        const timer = setTimeout(() => finish(code, signal), 500);
        this.child.once("close", () => { clearTimeout(timer); finish(code, signal); });
      });
    });
  }

  get pid(): number | undefined { return this.child.pid; }
  get running(): boolean { return !this.gone && !this.closing; }

  /** For a failed start, where a CLI explains itself only on stderr. Shown to the user, never logged. */
  startupError(): string {
    const lines = this.stderrTail.replace(/\x1b\[[0-9;]*m/g, "").split("\n").map((line) => line.trim()).filter(Boolean);
    return lines.find((line) => /^error\b/i.test(line)) ?? lines.at(-1) ?? "";
  }

  write(message: Record<string, unknown>): void {
    if (!this.running || !this.child.stdin.writable) throw new AgentNotRunningError("The agent is not running.");
    this.child.stdin.write(`${JSON.stringify(message)}\n`);
  }

  private read(chunk: Buffer): void {
    let start = 0;
    for (;;) {
      const end = chunk.indexOf(NEWLINE, start);
      const part = chunk.subarray(start, end < 0 ? undefined : end);
      if (!this.skipping && part.length) {
        this.pendingBytes += part.length;
        if (this.pendingBytes > MAX_LINE_BYTES) {
          this.skipping = true;
          this.pending = [];
          this.handlers.log("The agent sent an oversized message, which was skipped.");
        } else this.pending.push(part);
      }
      if (end < 0) return;
      const line = this.pending.length === 1 ? this.pending[0] : Buffer.concat(this.pending);
      this.pending = [];
      this.pendingBytes = 0;
      this.skipping = false;
      if (line.length) this.receive(line);
      start = end + 1;
    }
  }

  private receive(line: Buffer): void {
    let value: unknown;
    try {
      value = JSON.parse(line.toString("utf8"));
    } catch {
      // Some CLIs print a banner or a warning on stdout.
      return;
    }
    if (!isRecord(value)) return;
    try {
      this.handlers.message(value);
    } catch (error) {
      // One update Studio cannot read must not end the conversation.
      this.handlers.log(`An agent message could not be read: ${error instanceof Error ? error.name : "error"}`);
    }
  }

  private signalGroup(signal: NodeJS.Signals): void {
    if (process.platform === "win32" || !this.child.pid) return;
    try { process.kill(-this.child.pid, signal); } catch { /* nothing left in it */ }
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
    if (this.gone || !this.child.pid) return this.exited;
    // Taken first: once the parent is gone nothing ties its children to it.
    let members: readonly OwnedProcessIdentity[] = captureOwnedProcessTree(this.child.pid)?.members ?? [];
    this.child.stdin.end();
    await Promise.race([this.exited, wait(GRACE_MS)]);
    if (!this.gone) {
      members = [...members, ...(captureOwnedProcessTree(this.child.pid)?.members ?? [])];
      if (process.platform === "win32") {
        await new Promise<void>((resolve) => execFile("taskkill", ["/pid", String(this.child.pid), "/T", "/F"], { windowsHide: true }, () => resolve()));
      } else {
        this.child.kill("SIGTERM");
        await Promise.race([this.exited, wait(TERM_MS)]);
        if (!this.gone) this.child.kill("SIGKILL");
      }
    }
    await this.exited;
    for (let attempt = 0; attempt < 20; attempt++) {
      const left = aliveProcesses(members);
      if (left.length === 0) return;
      for (const { pid } of left) {
        try { process.kill(pid, attempt < 5 ? "SIGTERM" : "SIGKILL"); } catch { /* just exited */ }
      }
      await wait(100);
    }
    this.handlers.log("A process the agent started did not exit.");
  }
}

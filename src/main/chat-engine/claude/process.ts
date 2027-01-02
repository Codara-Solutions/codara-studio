import { spawn as nodeSpawn, execFile, type ChildProcess, type SpawnOptions } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { captureOwnedProcessTree, isOwnedProcessTreeAlive, signalOwnedProcessTree, type OwnedProcessTree } from "../../owned-process-tree";
import { endsThere } from "../machine";

export type SpawnClaude = (command: string, args: string[], options: SpawnOptions) => ChildProcess;

const EXIT_MS = 5_000;
const TERM_MS = 2_000;
const KILL_MS = 3_000;
const STDERR_CHARS = 2_000;

/**
 * npm's Windows shims cannot be started without a shell, and a shell would
 * read the arguments again. The program they start sits beside them.
 */
export function claudeExecutable(binary: string, platform = process.platform): string | null {
  if (platform !== "win32" || !/\.(cmd|bat|ps1)$/i.test(binary)) return binary;
  const real = join(dirname(binary), "node_modules", "@anthropic-ai", "claude-code", "bin", "claude.exe");
  return existsSync(real) ? real : null;
}

async function until(done: () => boolean, ms: number): Promise<boolean> {
  const end = Date.now() + ms;
  while (!done()) {
    if (Date.now() >= end) return false;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return true;
}

/** The `claude` process, and everything it started, from launch to gone. */
export class ClaudeProcess {
  readonly exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  gone = false;
  private stderr = "";

  constructor(readonly child: ChildProcess) {
    this.exited = new Promise((resolve) => {
      const finish = (code: number | null, signal: NodeJS.Signals | null) => {
        this.gone = true;
        resolve({ code, signal });
      };
      child.once("exit", finish);
      child.once("error", (error) => {
        this.stderr ||= error.message;
        // A process that did start still reports its own exit.
        if (child.pid === undefined) finish(null, null);
      });
    });
    // Writing to a process that just died must not take Studio down.
    child.stdin?.on("error", () => undefined);
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string) => { this.stderr = (this.stderr + chunk).slice(-STDERR_CHARS); });
  }

  /** The last thing Claude said on stderr, for a process that would not start. */
  lastError(): string | undefined {
    return this.stderr.trim().split("\n").at(-1)?.slice(0, 300) || undefined;
  }

  /**
   * `letGo` asks Claude to end by itself, so it saves the session. Resolves
   * once it and every process it started are gone; rejects if one survives.
   */
  async end(letGo: () => void): Promise<void> {
    const endThere = endsThere(this.child);
    if (endThere) return endThere(letGo);
    const pid = this.child.pid;
    // Its children lose their parent when it exits, so they are named first.
    const tree: OwnedProcessTree | null = pid && !this.gone ? captureOwnedProcessTree(pid) : null;
    letGo();
    if (!(await until(() => this.gone, EXIT_MS))) {
      this.child.kill("SIGTERM");
      if (!(await until(() => this.gone, TERM_MS))) await this.kill(pid);
    }
    if (!(await until(() => this.gone, KILL_MS))) throw new Error("Claude Code did not exit.");
    if (!isOwnedProcessTreeAlive(tree)) return;
    signalOwnedProcessTree(tree, "SIGTERM");
    if (await until(() => !isOwnedProcessTreeAlive(tree), TERM_MS)) return;
    signalOwnedProcessTree(tree, "SIGKILL");
    if (!(await until(() => !isOwnedProcessTreeAlive(tree), KILL_MS))) {
      throw new Error("Something Claude Code started is still running.");
    }
  }

  private async kill(pid: number | undefined): Promise<void> {
    if (process.platform !== "win32" || !pid) {
      this.child.kill("SIGKILL");
      return;
    }
    await new Promise<void>((resolve) => {
      execFile("taskkill", ["/T", "/F", "/PID", String(pid)], { timeout: KILL_MS, windowsHide: true }, () => resolve());
    });
  }
}

export const spawnClaude: SpawnClaude = (command, args, options) => nodeSpawn(command, args, options);

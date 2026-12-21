import { spawn, execFile } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import type { NotebookRunResult } from "@shared/notebook-execution";
import { notebookWorker } from "./notebook-worker";

function pythonExecutable(): string {
  let candidates = process.platform === "darwin"
    ? ["/opt/homebrew/bin/python3", "/usr/local/bin/python3", "/usr/bin/python3"]
    : ["/usr/bin/python3", "/usr/local/bin/python3", "/opt/homebrew/bin/python3"];
  if (process.platform === "win32") {
    candidates = [];
    // python.org installs into one of these locations. Never search the
    // notebook directory, inherited PATH, or a kernelspec for executables.
    for (const root of [process.env.ProgramFiles, process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA, "Programs", "Python")]) {
      if (!root || !existsSync(root)) continue;
      for (const entry of readdirSync(root).filter(name => /^Python3\d+$/.test(name))
        .sort((a, b) => Number(b.slice(7)) - Number(a.slice(7)))) {
        candidates.push(join(root, entry, "python.exe"));
      }
    }
  }
  const python = candidates.find(candidate => existsSync(candidate));
  if (!python) throw new Error("Python 3 was not found. Install Python 3 to run notebook cells.");
  return python;
}

export class NotebookKernel {
  private readonly child;
  private pending?: { resolve: (value: NotebookRunResult) => void; reject: (error: Error) => void };
  private buffer = "";
  private stopped = false;

  constructor(private readonly cwd: string, private readonly onStop: () => void) {
    const python = pythonExecutable();
    const env: NodeJS.ProcessEnv = process.platform === "win32"
      ? { SystemRoot: process.env.SystemRoot, PATH: join(process.env.SystemRoot!, "System32") }
      : { PATH: "/usr/bin:/bin", LANG: "C.UTF-8" };
    this.child = spawn(python, ["-I", "-u", "-X", "utf8", "-c", notebookWorker], {
      cwd: dirname(python), env, windowsHide: true, detached: process.platform !== "win32",
      stdio: ["pipe", "pipe", "ignore"],
    });
    this.child.once("error", () => this.stop("Could not start Python 3."));
    this.child.once("exit", () => this.stop("The Python kernel exited."));
    this.child.stdin.on("error", () => this.stop("The Python kernel disconnected."));
    this.child.stdout.setEncoding("utf8");
    this.child.stdout.on("data", (chunk: string) => {
      this.buffer += chunk;
      if (this.buffer.length > 2_000_000) return this.stop("Python output exceeded the limit.");
      if (!this.buffer.endsWith("\n")) return;
      try {
        const reply: NotebookRunResult = JSON.parse(this.buffer);
        if (!this.pending || !Array.isArray(reply.outputs) || !Number.isSafeInteger(reply.executionCount) || typeof reply.failed !== "boolean") {
          throw new Error();
        }
        this.pending.resolve(reply);
        this.pending = undefined;
        this.buffer = "";
      } catch {
        this.stop("The Python kernel returned an invalid response.");
      }
    });
  }

  run(code: string): Promise<NotebookRunResult> {
    if (this.stopped || this.pending) return Promise.reject(new Error("The Python kernel is unavailable."));
    return new Promise((resolve, reject) => {
      this.pending = { resolve, reject };
      this.child.stdin.write(JSON.stringify({ cwd: this.cwd, code }) + "\n");
    });
  }

  stop(reason = "The Python kernel was stopped."): void {
    if (this.stopped) return;
    this.stopped = true;
    const pid = this.child.pid;
    if (pid) {
      if (process.platform === "win32") {
        if (this.child.exitCode === null && this.child.signalCode === null) {
          execFile(join(process.env.SystemRoot!, "System32", "taskkill.exe"), ["/T", "/F", "/PID", String(pid)], { windowsHide: true }, error => {
            if (error) this.child.kill();
          });
        }
      } else {
        try { process.kill(-pid, "SIGKILL"); } catch { /* The process group already exited. */ }
      }
    }
    this.child.stdin.destroy();
    this.child.stdout.destroy();
    this.pending?.reject(new Error(reason));
    this.pending = undefined;
    this.buffer = "";
    this.onStop();
  }
}

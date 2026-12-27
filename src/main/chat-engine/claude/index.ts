import { execFile } from "node:child_process";
import type { ChatDriver } from "../driver";
import { claudeExecutable, spawnClaude, type SpawnClaude } from "./process";
import { ClaudeSession } from "./session";

/** The oldest Claude Code this driver was run against. */
export const MINIMUM_CLAUDE_VERSION = "2.1.316";

function isOlder(version: string, minimum: string): boolean {
  const [have, need] = [version, minimum].map((value) => value.split(".").map(Number));
  const at = need.findIndex((part, index) => part !== have[index]);
  return at >= 0 && have[at] < need[at];
}

function versionOf(binary: string, env: NodeJS.ProcessEnv): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(binary, ["--version"], { env, timeout: 15_000, windowsHide: true }, (error, stdout) => {
      resolve(error ? null : /^(\d+\.\d+\.\d+)/.exec(stdout.trim())?.[1] ?? null);
    });
  });
}

export function createClaudeDriver(spawn: SpawnClaude = spawnClaude): ChatDriver {
  return {
    runtime: "claude",
    async unsupported(binary, env) {
      const executable = claudeExecutable(binary);
      if (!executable) return "Chat needs Claude Code's own program, and only an npm command for it was found. Install Claude Code with its own installer.";
      const version = await versionOf(executable, env);
      if (!version) return "Claude Code did not start. Run `claude` in a terminal to see why.";
      return isOlder(version, MINIMUM_CLAUDE_VERSION)
        ? `Chat needs Claude Code ${MINIMUM_CLAUDE_VERSION} or newer. This is ${version}. Run \`claude update\`, then try again.` : null;
    },
    async open(context) {
      const session = new ClaudeSession(context, spawn);
      await session.open();
      return session;
    },
  };
}

export const claudeDriver = createClaudeDriver();

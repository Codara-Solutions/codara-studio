import { spawn } from "node:child_process";
import { createHmac, randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { open, readFile, readlink, type FileHandle } from "node:fs/promises";
import { release } from "node:os";
import { agentStepLine } from "@shared/agent-step";
import type { PaneChatInfoTarget } from "@shared/pane-chat-info";
import type { PaneChatTask, PaneChatTaskStop } from "@shared/pane-chat-tasks";
import type { BackgroundTaskHint } from "./agent-background-work";
import { redactCredentials } from "./diagnostics/redact";
import { directLinuxChildren, parseProcStat } from "./owned-process-tree";
import { inspectPaneChatTasks } from "./pane-chat";
import { terminalAgentTaskHints } from "./terminal-agent-notify";

const STALE = "This task is no longer available in this chat.";
const REFUSED = "Studio couldn’t stop this task. Check it in Terminal.";
const key = randomBytes(32);
const [major, minor] = release().split(".").map(Number);
const canSignal = process.platform === "linux" && (major > 6 || major === 6 && minor >= 9) && existsSync("/usr/bin/python3");

interface Shell {
  id: string;
  pid: number;
  startTicks: number;
  handle: FileHandle;
}

function taskHandle(identity: string, hint: BackgroundTaskHint, shell?: Shell): string {
  return createHmac("sha256", key)
    .update(JSON.stringify([identity, hint.id, hint.kind, hint.since, shell?.pid, shell?.startTicks]))
    .digest("hex");
}

// Match complete NUL-delimited entries. No other variable is decoded or kept.
function matches(bytes: Buffer, name: string, value: string): boolean {
  const marker = Buffer.from(name + "=" + value + "\0");
  const at = bytes.indexOf(marker);
  return at === 0 || at > 0 && bytes[at - 1] === 0;
}

async function codexCall(dir: string, sessionId: string, ids: string[]): Promise<string | undefined> {
  const env = await readFile(dir + "/environ");
  try {
    if (!matches(env, "CODEX_THREAD_ID", sessionId)) return;
    const calls = ids.filter(id => matches(env, "CODEX_TOOL_CALL_ID", id));
    return calls.length === 1 ? calls[0] : undefined;
  } finally {
    env.fill(0);
  }
}

async function claudeCall(dir: string, sessionId: string, ids: string[]): Promise<string | undefined> {
  const [out, err, executable] = await Promise.all(["/fd/1", "/fd/2", "/exe"].map(path => readlink(dir + path)));
  if (out !== err || !/\/(?:bash|zsh|sh|dash)$/.test(executable) ||
      out.split("/").at(-5) !== "claude-" + process.getuid?.()) return;
  // Claude redirects both streams of its tool shell to one task file.
  // Never open that file or use the path supplied in a hook.
  return ids.find(id => out.endsWith("/" + sessionId + "/tasks/" + id + ".output"));
}

// A job must lead a private session under the verified foreground agent.
// This excludes the pane's shell, agent, siblings, servers in the agent's
// session and grandchildren of any MCP process.
async function identify(
  target: PaneChatInfoTarget, parent: number, pid: number, ids: string[],
): Promise<Shell | null> {
  const handle = await open("/proc/" + pid, "r");
  let keep = false;
  try {
    const dir = "/proc/self/fd/" + handle.fd;
    const stat = parseProcStat(await readFile(dir + "/stat", "utf8"));
    if (!stat || stat.zombie || !stat.startTicks || stat.parentPid !== parent || stat.processGroupId !== pid ||
        stat.sessionId !== pid || await readlink(dir + "/fd/0") !== "/dev/null") return null;
    const id = target.runtime === "claude"
      ? await claudeCall(dir, target.sessionId!, ids)
      : await codexCall(dir, target.sessionId!, ids);
    if (!id) return null;
    keep = true;
    return { id, pid, startTicks: stat.startTicks, handle };
  } finally {
    if (!keep) await handle.close();
  }
}

async function findShells(target: PaneChatInfoTarget, pid: number, ids: string[]): Promise<Shell[]> {
  if (!ids.length || process.platform !== "linux") return [];
  const children = await directLinuxChildren(pid);
  if (!children || children.length > 128) return [];
  const results = await Promise.all(children.map(child => identify(target, pid, child, ids).catch(() => null)));
  return results.filter((shell): shell is Shell => !!shell);
}

function hints(target: PaneChatInfoTarget): BackgroundTaskHint[] {
  return terminalAgentTaskHints(target.paneId, target.runtime, target.sessionId!)
    .filter(hint => /^[\w-]{1,128}$/.test(hint.id));
}

function present(identity: string, hint: BackgroundTaskHint, shell?: Shell): PaneChatTask {
  const canStop = !!shell && canSignal;
  const source = hint.terminal ? "Codex terminal " + hint.terminal : "Claude Code " + hint.kind + " " + redactCredentials(hint.id);
  const action = canStop ? "" : hint.terminal ? " Check /ps in Terminal." : " Manage it with /tasks in Terminal.";
  return {
    id: taskHandle(identity, hint, shell),
    kind: hint.kind,
    label: agentStepLine(redactCredentials(hint.label ?? "")) || source,
    startedAt: hint.since,
    detail: source + "." + action,
    canStop,
  };
}

async function visitTasks(
  target: PaneChatInfoTarget, visit: (task: PaneChatTask, shell?: Shell) => void,
): Promise<void> {
  if (!target?.sessionId || !target.identity || !["codex", "claude"].includes(target.runtime) || !hints(target).length) return;
  let parent = 0;
  await inspectPaneChatTasks(target, pid => { parent = pid; });
  if (!parent) return;
  const ids = hints(target).filter(h => h.kind === "shell").map(h => h.id);
  const shells = await findShells(target, parent, ids);
  try {
    // The conversation can switch or a hook can clear a task while the
    // kernel is being queried. The last check and handoff are synchronous.
    await inspectPaneChatTasks(target, pid => {
      if (parent !== pid) return;
      for (const hint of hints(target)) {
        const matches = shells.filter(shell => shell.id === hint.id);
        const shell = hint.kind === "shell" && matches.length === 1 ? matches[0] : undefined;
        if (hint.kind === "shell" && !shell) continue;
        visit(present(target.identity, hint, shell), shell);
      }
    });
  } finally {
    await Promise.all(shells.map(shell => shell.handle.close()));
  }
}

// Linux 6.9 accepts PIDFD_SIGNAL_PROCESS_GROUP (4) with a pinned /proc
// directory. Even a PID recycled after the last check cannot redirect it.
// Node has no pidfd_send_signal binding. Pass only the handle to Python.
function terminate(shell: Shell): Promise<string | null> {
  return new Promise(resolve => {
    const child = spawn("/usr/bin/python3", [
      "-IS", "-c", "import signal\nsignal.pidfd_send_signal(3, signal.SIGTERM, None, 4)",
    ], { env: {}, stdio: ["ignore", "ignore", "ignore", shell.handle.fd], timeout: 2000 });
    child.on("error", () => resolve(REFUSED));
    child.on("exit", code => resolve(code === 0 ? null : REFUSED));
  });
}

export async function readPaneChatTasks(target: PaneChatInfoTarget): Promise<PaneChatTask[]> {
  const tasks: PaneChatTask[] = [];
  try {
    await visitTasks(target, task => tasks.push(task));
    return tasks;
  } catch {
    return [];
  }
}

export async function stopPaneChatTask(target: PaneChatTaskStop): Promise<string | null> {
  if (typeof target?.taskId !== "string" || !/^[a-f0-9]{64}$/.test(target.taskId)) return STALE;
  let result: Promise<string | null> | undefined;
  try {
    await visitTasks(target, (task, shell) => {
      if (!result && task.id === target.taskId && task.canStop && shell) result = terminate(shell);
    });
    return await (result ?? STALE);
  } catch {
    return REFUSED;
  }
}

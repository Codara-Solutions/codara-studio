import { runtimeFromProcessCommand } from "@shared/agent-patterns";
import type { PaneAgentChild } from "@shared/pane-agent";
import type { OwnedProcessIdentity } from "./owned-process-tree";
import { processStartMs } from "./owned-process-tree";

// Shell commands, MCP servers, version probes and login helpers are not
// delegates. A launcher may start another copy of the exact same command.
function worker(command: string) {
  const words = command.trim().split(/\s+/, 128);
  const program = words[0].split("/").pop() ?? "";
  const script = /^(node(js)?|python3?|bun)$/.test(program);
  const cli = (words[script ? 1 : 0] ?? "").split("/").pop() ?? "";
  if (!/^(?:claude(?:-bare)?|codex(?:-(?:x86_64|aarch64)-[\w-]+)?|grok|pi|omp|agy)(?:\.[cm]?js)?$/.test(cli)) return;
  const runtime = runtimeFromProcessCommand(cli);
  const args = words.slice(script ? 2 : 1);
  if (!runtime || args.some(arg => ["-h", "--help", "--version"].includes(arg))) return;
  const printing = args.some(arg => arg === "--print" || arg === "-p");
  switch (runtime) {
    case "claude": if (!printing && cli !== "claude-bare") return; break;
    case "codex": if (!["exec", "e", "review"].includes(args[0])) return; break;
    case "omp":
    case "pi": if (!printing) return; break;
    case "grok": if (!printing && !args.includes("--single")) return; break;
    case "antigravity": if (!printing && !args.includes("--output-format")) return; break;
  }
  // Only short, known display names may reach a renderer. A command line
  // can contain a whole private prompt and arbitrary environment values.
  const flag = (name: string) => {
    const index = args.indexOf(name);
    return index < 0 ? args.find(arg => arg.startsWith(name + "="))?.slice(name.length + 1) : args[index + 1];
  };
  const id = flag("--model") ?? "";
  const model = /^(?:claude-)?(?:fable|opus|sonnet|haiku)(?:-[0-9.]+)*$/i.test(id) ||
    /^(?:gpt|gemini|grok)-[0-9.]+(?:-(?:astra|sol|terra|hydrogen|pro|flash))?$/i.test(id) ? id : "";
  const effort = flag("--effort") ?? flag("--thinking") ?? "";
  return { runtime, model: [model, /^(minimal|low|medium|high|xhigh|max)$/.test(effort) ? effort : ""].filter(Boolean).join(" · ") };
}

export function processAgents(descendants: OwnedProcessIdentity[]): PaneAgentChild[] {
  const agents = new Map<number, PaneAgentChild>();
  for (const proc of descendants) {
    const task = worker(proc.command);
    if (!task) continue;
    const startedAt = processStartMs(proc.startedAt) ?? undefined;
    agents.set(proc.pid, {
      id: "process-" + proc.pid + "-" + startedAt, ...task, startedAt, status: "working",
      title: "Command-line task", summary: "Running inside the parent terminal.",
    });
  }
  const visible: PaneAgentChild[] = [];
  for (const proc of descendants) {
    const task = agents.get(proc.pid);
    if (task && agents.get(proc.parentPid)?.runtime !== task.runtime) visible.push(task);
  }
  return visible;
}

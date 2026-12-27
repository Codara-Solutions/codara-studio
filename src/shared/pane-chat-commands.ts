import type { PublicAgentRuntime } from "./agent-patterns";

const descriptions = {
  model: "Change model",
  fast: "Turn fast mode on or off",
  effort: "Set reasoning effort",
  thinking: "Set thinking level",
  context: "Inspect context usage",
  usage: "Check usage and limits",
  status: "Show session status",
  diff: "Review file changes",
  permissions: "Review permissions",
  session: "Show session details",
  settings: "Open settings",
  hotkeys: "Show keyboard shortcuts",
  help: "Browse commands and shortcuts",
};

// Only local, interactive commands. The CLI owns its full list, including
// skills, commands that start billed turns and actions that can change files.
const commands: Record<PublicAgentRuntime, (keyof typeof descriptions)[]> = {
  claude: ["model", "effort", "context", "usage", "status", "permissions", "diff"],
  codex: ["model", "fast", "status", "permissions", "diff"],
  grok: ["model", "effort", "context", "usage", "settings", "help"],
  omp: ["model", "effort", "session", "settings", "usage"],
  pi: ["model", "thinking", "session", "settings", "hotkeys"],
  antigravity: ["model", "effort", "context", "usage", "permissions", "diff"],
};

export function paneChatCommands(runtime: PublicAgentRuntime) {
  const options = commands[runtime].map((name) => ({
    text: "/" + name,
    description: runtime === "codex" && name === "model" ? "Change model and reasoning effort" : descriptions[name],
  }));
  return [...options, { text: "/", description: "Browse all commands in Terminal" }];
}

export function paneChatEffort(runtime: PublicAgentRuntime) {
  return runtime === "codex" ? "/model" : runtime === "pi" ? "/thinking" : "/effort";
}

/** Unlisted commands are handed to the native prompt without Enter. Leave
 * absolute paths and slashes in the body of a message alone. */
export function paneChatDelivery(runtime: PublicAgentRuntime, text: string): "message" | "command" | "prefill" {
  if (text === "/") return "prefill";
  const match = /^\/([^\s/]+)(?=\s|$)/.exec(text);
  if (!match) return "message";
  if (!commands[runtime].some((name) => name === match[1])) return "prefill";
  if (match[0] === text) return "command";
  return /^\/(?:model|effort|thinking)(?: [\w-][\w.:/+=-]*)+$/.test(text) ? "command" : "prefill";
}

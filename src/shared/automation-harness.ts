import type { AgentEffortLevel, AutomationHarness, LoomWorkerConfig } from "./types";

export const HARNESS_LABELS: Record<AutomationHarness, string> = {
  claude: "Claude Code",
  codex: "Codex",
  grok: "Grok",
  pi: "Pi CLI",
  antigravity: "Antigravity",
};

export function harnessEfforts(harness: AutomationHarness): AgentEffortLevel[] {
  if (harness === "grok") return ["low", "medium", "high"];
  if (harness === "pi") return ["minimal", "low", "medium", "high", "xhigh", "max"];
  return ["low", "medium", "high", "xhigh", "max"];
}

export function nativeWorkerProblem(
  worker: Partial<LoomWorkerConfig>,
  access?: string,
  blockedTools?: string[],
): string | null {
  const { harness, model, effort } = worker;
  if (typeof harness !== "string" || !Object.hasOwn(HARNESS_LABELS, harness)) return "Choose an automation harness.";
  // The model must stay a single literal argument even for npm's Windows shims.
  if (typeof model !== "string" || !/^[a-z0-9][a-z0-9._/@+\[\]-]{0,199}$/i.test(model)) {
    return "Enter the model ID as it appears in the CLI.";
  }
  if (!effort || !harnessEfforts(harness).includes(effort)) return "Choose an effort supported by this harness.";
  if ((access && access !== "full") || blockedTools?.length) {
    return "This worker restricts tools. Keep its bundled runner to enforce those restrictions.";
  }
  return null;
}

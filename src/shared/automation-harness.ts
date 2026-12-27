import type { AgentEffortLevel, AutomationHarness, LoomWorkerConfig, PiAutomationModel } from "./types";

export const HARNESS_LABELS: Record<AutomationHarness, string> = {
  claude: "Claude Code",
  codex: "Codex",
  grok: "Grok",
  pi: "Pi CLI",
  omp: "Oh My Pi",
  antigravity: "Antigravity",
};

export function harnessEfforts(harness: AutomationHarness): AgentEffortLevel[] {
  if (harness === "grok") return ["low", "medium", "high"];
  if (harness === "pi" || harness === "omp") return ["minimal", "low", "medium", "high", "xhigh", "max"];
  return ["low", "medium", "high", "xhigh", "max"];
}

// Pi also accepts fuzzy and case-insensitive matches. A legacy bare ID may
// only resolve to a single provider, with the original spelling intact.
export function resolvePiModel<T extends Pick<PiAutomationModel, "id" | "provider">>(models: T[], model: string): T | undefined {
  const requested = (m: T) => model.includes("/") ? model : m.provider + "/" + model;
  const matches = models.filter((m) => m.id.toLowerCase() === requested(m).toLowerCase());
  return matches.length === 1 && matches[0].id === requested(matches[0]) ? matches[0] : undefined;
}

export function nativeWorkerProblem(
  worker: Partial<LoomWorkerConfig>,
  access?: string,
  blockedTools?: string[],
): string | null {
  const { harness, model, effort } = worker;
  if (typeof harness !== "string" || !Object.hasOwn(HARNESS_LABELS, harness)) return "Choose an automation harness.";
  // The model must stay a single literal argument even for npm's Windows shims.
  const pattern = harness === "pi" || harness === "omp" ? /^[a-z0-9][a-z0-9._/@+:\[\]-]{0,199}$/i : /^[a-z0-9][a-z0-9._/@+\[\]-]{0,199}$/i;
  if (typeof model !== "string" || !pattern.test(model)) {
    return "Enter the model ID as it appears in the CLI.";
  }
  if (!effort || !harnessEfforts(harness).includes(effort)) return "Choose an effort supported by this harness.";
  if ((access && access !== "full") || blockedTools?.length) {
    return "This worker restricts tools. Keep its bundled runner to enforce those restrictions.";
  }
  return null;
}

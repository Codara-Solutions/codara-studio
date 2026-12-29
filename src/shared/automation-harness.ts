import type { AgentEffortLevel, AutomationHarness, PiAutomationModel } from "./types";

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

/** A model ID safe as a single literal argument, even for npm's Windows shims. */
export function isCliModelId(harness: AutomationHarness, model: string): boolean {
  const pattern = harness === "pi" || harness === "omp" ? /^[a-z0-9][a-z0-9._/@+:\[\]-]{0,199}$/i : /^[a-z0-9][a-z0-9._/@+\[\]-]{0,199}$/i;
  return pattern.test(model);
}

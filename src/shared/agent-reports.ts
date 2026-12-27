// What happens when an agent finds a problem in Studio (Settings, Privacy and
// the Welcome step). The choice and its words live here so both screens and
// main can never disagree about what a mode means. It governs problem reports
// only: feedback an agent writes is always shown before it is sent.

export const AGENT_REPORT_MODES = ["never", "ask", "auto"] as const;
export type AgentReportMode = (typeof AGENT_REPORT_MODES)[number];

export const DEFAULT_AGENT_REPORT_MODE: AgentReportMode = "ask";

/** Problem report questions Studio shows in one UTC day, all agents together. */
export const AGENT_REPORT_QUESTIONS_PER_DAY = 3;

export const AGENT_REPORT_CONTENTS =
  "A report has a problem category, a short description limited to common Studio words, your Studio version and your operating system. It has no files, transcripts or installation ID.";

export const AGENT_REPORT_OPTIONS: ReadonlyArray<{ value: AgentReportMode; label: string; hint: string }> = [
  { value: "never", label: "Never send", hint: "Studio sends no problem reports and does not ask you about them." },
  {
    value: "ask",
    label: "Ask me every time",
    hint: `Studio shows you the exact report and sends it only if you press Send. It asks at most ${AGENT_REPORT_QUESTIONS_PER_DAY} times a day.`,
  },
  { value: "auto", label: "Send automatically", hint: "Studio sends problem reports to Codara without asking you." },
];

/**
 * The saved mode, or the one a file from before it means. The two switches it
 * replaced were autoReportStudioIssues, whose true is the only old value that
 * sent these reports unasked, and askBeforeAgentFeedback, which covered
 * written feedback only and is ignored.
 */
export function normalizeAgentReportMode(value: unknown, legacyAutomatic?: unknown): AgentReportMode {
  if (value === undefined && legacyAutomatic === true) return "auto";
  return AGENT_REPORT_MODES.find((mode) => mode === value) ?? DEFAULT_AGENT_REPORT_MODE;
}

export function isOnboardingServiceUnavailable(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /No handler registered for ['"]onboarding:[^'"]+['"]/.test(message);
}

export interface OnboardingProgress {
  version: 1;
  /** "setup" while the first run is under way, so it opens again after a quit. */
  step: "welcome" | "setup";
  dismissed: boolean;
}

export type SetupToolId =
  | "claude" | "codex" | "grok" | "antigravity" | "pi" | "omp"
  | "git" | "python" | "node";
export interface SetupTool {
  id: SetupToolId;
  label: string;
  detail: string;
  /** The official setup guide. */
  url: string;
  /** Agents come first; "more" agents are optional extras. */
  group: "agent" | "more" | "project";
  /** The account an agent signs in with. */
  account?: string;
}
export const SETUP_TOOLS: readonly SetupTool[] = [
  {
    id: "claude",
    label: "Claude Code",
    detail: "Anthropic's coding agent, for a paid Claude plan.",
    url: "https://code.claude.com/docs/en/setup",
    group: "agent",
    account: "Claude",
  },
  {
    id: "codex",
    label: "Codex",
    detail: "OpenAI's coding agent, for your ChatGPT account.",
    url: "https://learn.chatgpt.com/docs/codex/cli",
    group: "agent",
    account: "ChatGPT",
  },
  {
    id: "grok",
    label: "Grok",
    detail: "xAI's coding agent, for your Grok account.",
    url: "https://docs.grok.com/build/overview",
    group: "agent",
    account: "Grok",
  },
  {
    id: "antigravity",
    label: "Antigravity",
    detail: "Google's coding agent, for your Google account.",
    url: "https://antigravity.google/docs/cli/getting-started",
    group: "agent",
    account: "Google",
  },
  {
    id: "pi",
    label: "Pi",
    detail: "An open source agent that works with many model providers.",
    url: "https://pi.dev/",
    group: "more",
  },
  {
    id: "omp",
    label: "Oh My Pi",
    detail: "A community build of Pi with more tools included.",
    url: "https://github.com/can1357/oh-my-pi#install",
    group: "more",
  },
  {
    id: "git",
    label: "Git",
    detail: "Saves checkpoints and powers source control and project branches.",
    url: "https://git-scm.com/downloads",
    group: "project",
  },
  {
    id: "python",
    label: "Python 3",
    detail: "Lets Codara follow Claude Code activity through its local hooks.",
    url: "https://www.python.org/downloads/",
    group: "project",
  },
  {
    id: "node",
    label: "Node.js",
    detail: "Runs JavaScript projects and their tools.",
    url: "https://nodejs.org/en/download",
    group: "project",
  },
];
export interface SetupToolStatus {
  id: SetupToolId;
  installed: boolean;
  version: string | null;
  /** Where an agent is that fails its version check. Studio does not install over it. */
  notStarting: string | null;
  /** Exactly what main runs, shown for review. Null when only the guide applies. */
  installCommand: string | null;
  /** Where the command comes from, in plain words. */
  source: string | null;
  help: string;
}
export interface SetupInstallStatus {
  tool: SetupToolId;
  state: "running" | "succeeded" | "failed";
  /** One plain sentence for the person. */
  message: string;
  /** The installer's own output. */
  output: string;
}
export interface SetupSnapshot {
  tools: SetupToolStatus[];
  install: SetupInstallStatus | null;
}

export function normalizeOnboardingProgress(
  value: unknown,
): OnboardingProgress {
  const input = value as Partial<OnboardingProgress> | null;
  return {
    version: 1,
    // The steps of the older, longer guide read as "welcome": whoever left it
    // halfway already has a workspace and is not asked again.
    step: input?.version === 1 && input.step === "setup" ? "setup" : "welcome",
    dismissed: input?.version === 1 && input.dismissed === true,
  };
}

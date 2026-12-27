export const ONBOARDING_STEPS = [
  "welcome",
  "tools",
  "account",
  "workspace",
  "tour",
  "ready",
] as const;
export type OnboardingStep = (typeof ONBOARDING_STEPS)[number];

export function isOnboardingServiceUnavailable(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /No handler registered for ['"]onboarding:[^'"]+['"]/.test(message);
}

export interface OnboardingProgress {
  version: 1;
  step: OnboardingStep;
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
    step:
      input?.version === 1 &&
      ONBOARDING_STEPS.includes(input.step as OnboardingStep)
        ? input.step!
        : "welcome",
    dismissed: input?.version === 1 && input.dismissed === true,
  };
}

export type StudioTourFeature =
  | "chat"
  | "terminal"
  | "browser"
  | "files"
  | "automations"
  | "whiteboard";
export const STUDIO_TOUR: ReadonlyArray<{
  id: StudioTourFeature;
  label: string;
  title: string;
  detail: string;
  task: string;
}> = [
  {
    id: "chat",
    label: "Chat",
    title: "Start with an idea",
    detail:
      "Choose Claude Code, Codex, Grok, Pi or Antigravity. Chat and Terminal show the same local agent session, so you can switch views as you work.",
    task: "Choose Chat and start an installed agent. Ask it to explain the project and suggest a small first improvement.",
  },
  {
    id: "terminal",
    label: "Terminal",
    title: "A place for commands and agents",
    detail:
      "A terminal runs commands on your computer inside the project folder. Use separate tabs for your app, tests, and agents. Split panes to keep them side by side.",
    task: "Open a terminal and try git --version. Later, use the + menu in the tab bar to start Claude Code or Codex. Keep a development server running here while you preview it.",
  },
  {
    id: "browser",
    label: "Browser",
    title: "See what you are building",
    detail:
      "The built-in browser keeps websites and your running app beside the code. It does not start a development server for you.",
    task: "Open the browser and enter a URL. For a local app, start its development server in a terminal, then paste the localhost address it prints. Use the inspector to point out something to change.",
  },
  {
    id: "files",
    label: "Files & Git",
    title: "Stay close to the changes",
    detail:
      "The Explorer shows files in the active workspace. Open a file to edit it. Source control shows changes you can review before making a Git commit. Copy branches isolate experiments.",
    task: "Choose a file in the Explorer to read it. After an agent makes a change, inspect its diff in source control before committing. A workspace is a folder, not automatically a Git repository.",
  },
  {
    id: "automations",
    label: "Automations",
    title: "Good work, on repeat",
    detail:
      "Save repeatable workflows and run them manually, on a schedule, or from Git events. Runs let you follow progress and inspect the result.",
    task: "Open Automations and look around. Start with a manual workflow before enabling a schedule. Agent work uses your connected account and its limits.",
  },
  {
    id: "whiteboard",
    label: "Whiteboard",
    title: "Give your ideas some space",
    detail:
      "Use a whiteboard to sketch a flow or organize an idea alongside your code and conversations. Tabs and split panes let you arrange the studio around your task.",
    task: "Open a whiteboard and sketch your first idea. You can return to this guide anytime from Settings > General.",
  },
];

// The one list of Settings pages: their order and grouping in the nav, their
// titles, and which ids a `spark:open-settings` event may deep-link to with
// `detail.section`. A page added here fails the typecheck until SettingsNav
// draws its icon and SettingsDialog renders it. Only the lazily split dialog
// may import this file at runtime; the startup bundle passes ids through
// unchecked (scripts/test-settings-registry.cjs checks).

interface SettingsPageGroup {
  label: string;
  pages: ReadonlyArray<{
    id: string;
    /** Nav label and page title. Specs click these by exact name. */
    title: string;
    /** One line under the title. */
    description: string;
  }>;
}

export const SETTINGS_PAGE_GROUPS = [
  {
    label: "App",
    pages: [
      { id: "general", title: "General", description: "Getting started, the window and sleep." },
      { id: "appearance", title: "Appearance", description: "The theme, and the glass of menus and dialogs." },
      { id: "privacy", title: "Privacy", description: "Choose what your agents can share with Codara." },
      { id: "notifications", title: "Notifications", description: "How you hear that a run or an agent needs you or is done." },
      { id: "keybindings", title: "Keybindings", description: "Click a shortcut to record a new key combination. Changes apply immediately." },
    ],
  },
  {
    label: "Workspace",
    pages: [
      { id: "editor", title: "Editor", description: "How files open, and how the editor edits, saves and suggests." },
      { id: "terminal", title: "Terminal", description: "The shell new terminals open with, and how much output they keep." },
      { id: "quick-commands", title: "Quick commands", description: "Shell commands and agent prompts you run in one click." },
      { id: "git", title: "Git", description: "Commit messages, background fetch, pull request alerts and worktrees." },
      { id: "browser", title: "Browser", description: "Links, idle tabs, zoom and agents in your own Chrome or Firefox." },
      { id: "shared-pages", title: "Shared pages", description: "Pages you shared from the editor as links, and when they expire." },
    ],
  },
  {
    label: "Agents and models",
    pages: [
      { id: "agents", title: "Accounts", description: "Agent sign-ins and usage limits." },
      { id: "sessions", title: "Sessions", description: "Search, resume and clean up your past agent sessions, and choose what comes back after a restart." },
      { id: "runs", title: "Runs", description: "Every saved run on this computer, across all workspaces." },
    ],
  },
  {
    label: "System",
    pages: [
      { id: "machines", title: "Machines", description: "This computer and the ones you reach over SSH: their load, and the agents running there." },
      { id: "remote-access", title: "Remote access", description: "Reach this computer from the Codara phone app." },
      { id: "about", title: "About", description: "Version, platform, updates and diagnostics." },
    ],
  },
] as const satisfies ReadonlyArray<SettingsPageGroup>;

export type SettingsPageMeta = (typeof SETTINGS_PAGE_GROUPS)[number]["pages"][number];
export type SettingsTab = SettingsPageMeta["id"];

export const SETTINGS_PAGES: ReadonlyArray<SettingsPageMeta> = SETTINGS_PAGE_GROUPS.flatMap(
  (group): ReadonlyArray<SettingsPageMeta> => group.pages,
);

const PAGES_BY_ID: ReadonlyMap<unknown, SettingsPageMeta> = new Map(
  SETTINGS_PAGES.map((page) => [page.id, page]),
);

export function isSettingsTab(value: unknown): value is SettingsTab {
  return PAGES_BY_ID.has(value);
}

export function settingsPage(tab: SettingsTab): SettingsPageMeta {
  return PAGES_BY_ID.get(tab)!;
}

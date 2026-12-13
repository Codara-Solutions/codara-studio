// Where every Settings page lives in the nav, what it is called at the top of
// its page, and the settings search index. The search index names rows by
// the exact title they render with (their data-setting-anchor), so a result
// can scroll to its row; keywords add the words people search with that the
// title itself does not contain. scripts/test-settings-search.cjs fails when
// a page renders a row this index does not name, or the index names a row
// no page renders, so the two cannot drift apart.

import type { CapabilityTab } from "../capabilities/model";
import { COMMANDS, type CommandId } from "../../shortcuts/commands";
import type { PreferenceToggleId } from "./setting-toggles";

export type SettingsTab =
  | "general"
  | "appearance"
  | "notifications"
  | "editor"
  | "terminal"
  | "quick-commands"
  | "git"
  | "browser"
  | "shared-pages"
  | "api"
  | "agents"
  | "sessions"
  | "machines"
  | "remote-access"
  | "keybindings"
  | "runs"
  | "about";

export interface SettingsTabMeta {
  id: SettingsTab;
  /** Nav label, the same words as the page title. Specs click these by exact name. */
  label: string;
  /** Page title shown in the dialog's top bar. */
  title: string;
  /** One line under the title. */
  description: string;
}

export const SETTINGS_TABS: ReadonlyArray<SettingsTabMeta> = [
  {
    id: "general",
    label: "General",
    title: "General",
    description: "Getting started, the window and sleep.",
  },
  {
    id: "appearance",
    label: "Appearance",
    title: "Appearance",
    description: "The theme, and the glass of menus and dialogs.",
  },
  {
    id: "notifications",
    label: "Notifications",
    title: "Notifications",
    description: "How you hear that a run or an agent needs you or is done.",
  },
  {
    id: "editor",
    label: "Editor",
    title: "Editor",
    description: "How files open, and how the editor edits, saves and suggests.",
  },
  {
    id: "terminal",
    label: "Terminal",
    title: "Terminal",
    description: "The shell new terminals open with, and how much output they keep.",
  },
  {
    id: "quick-commands",
    label: "Quick commands",
    title: "Quick commands",
    description: "Shell commands and agent prompts you run in one click.",
  },
  {
    id: "git",
    label: "Git",
    title: "Git",
    description: "Background fetch, pull request alerts and worktrees.",
  },
  {
    id: "browser",
    label: "Browser",
    title: "Browser",
    description: "Where links open, and agents in your own Chrome or Firefox.",
  },
  {
    id: "shared-pages",
    label: "Shared pages",
    title: "Shared pages",
    description: "Pages you shared from the editor as links, and when they expire.",
  },
  {
    id: "api",
    label: "API and model",
    title: "API and model",
    description: "Your OpenRouter key and the models behind inline edits and commit messages.",
  },
  {
    id: "agents",
    label: "Accounts",
    title: "Accounts",
    description: "Agent sign-ins and usage limits.",
  },
  {
    id: "sessions",
    label: "Sessions",
    title: "Sessions",
    description: "Search, resume and clean up your past agent sessions, and choose what comes back after a restart.",
  },
  {
    id: "machines",
    label: "Machines",
    title: "Machines",
    description: "This computer and the ones you reach over SSH: their load, and the agents running there.",
  },
  {
    id: "remote-access",
    label: "Remote access",
    title: "Remote access",
    description: "Reach this computer from the Codara phone app.",
  },
  {
    id: "keybindings",
    label: "Keybindings",
    title: "Keybindings",
    description: "Click a shortcut to record a new key combination. Changes apply immediately.",
  },
  {
    id: "runs",
    label: "Runs",
    title: "Runs",
    description: "Every saved run on this computer, across all workspaces.",
  },
  {
    id: "about",
    label: "About",
    title: "About",
    description: "Version, platform, updates and diagnostics.",
  },
];

export const SETTINGS_NAV_GROUPS: ReadonlyArray<{
  label: string;
  tabs: ReadonlyArray<SettingsTab>;
}> = [
  { label: "App", tabs: ["general", "appearance", "notifications", "keybindings"] },
  { label: "Workspace", tabs: ["editor", "terminal", "quick-commands", "git", "browser", "shared-pages"] },
  { label: "Agents and models", tabs: ["agents", "api", "sessions", "runs"] },
  { label: "System", tabs: ["machines", "remote-access", "about"] },
];

export function tabMeta(tab: SettingsTab): SettingsTabMeta {
  return SETTINGS_TABS.find((entry) => entry.id === tab) ?? SETTINGS_TABS[0];
}

/** Settings found outside the dialog: the Capability Center's own pages. */
export const CAPABILITY_PAGE_LABEL: Record<CapabilityTab, string> = {
  mcp: "MCP servers",
  skills: "Skills",
  profiles: "Profiles",
  memory: "Memory",
  workers: "Worker models",
  policy: "Behavior",
};

/** An on/off setting a search result can flip in place. */
export type SettingsToggleId = PreferenceToggleId | "fastMode";

export interface SettingsSearchEntry {
  /** The page that shows it; "capabilities" is the Capability Center. */
  tab: SettingsTab | "capabilities";
  /** The row or section title, exactly as rendered (its data-setting-anchor). */
  title: string;
  /** Shown instead of the title when the title alone is only a group name. */
  label?: string;
  /** One line under the result saying what the setting does. */
  desc: string;
  /** The section the row sits in, shown as the result's context. */
  section?: string;
  keywords?: string;
  /** The disclosure row that must open before this row exists. */
  reveal?: string;
  /** The Capability Center page, for entries with tab "capabilities". */
  capabilityTab?: CapabilityTab;
  /** The result carries a switch that flips the setting in place. */
  toggle?: SettingsToggleId;
  /** A keyboard shortcut of the Keybindings page. */
  shortcut?: boolean;
}

export const SETTINGS_SEARCH_INDEX: ReadonlyArray<SettingsSearchEntry> = [
  { tab: "general", title: "Setup and guided tour", desc: "Set up local tools, connect an account and take the tour.", section: "Getting started", keywords: "onboarding tour welcome install guide help" },
  { tab: "general", title: "Feature tips", desc: "Now and then, a short tip about a feature you have not tried.", section: "Getting started", keywords: "tips hints tour discover learn help dont show tips disable turn off" },
  { tab: "general", title: "Tips you have seen", desc: "Let tips you already saw come back.", section: "Getting started", keywords: "tips reset again show hints" },
  { tab: "appearance", title: "Theme", desc: "The colors of the whole app, dark or light.", section: "Theme", keywords: "dark light mode colors palette appearance dracula catppuccin github rose pine one dark graphite daylight" },
  { tab: "appearance", title: "Liquid glass", desc: "Translucent glass for menus, popovers, toasts and dialogs.", section: "Glass", keywords: "transparency translucent frosted blur opaque glass solid", toggle: "glassEffects" },
  { tab: "appearance", title: "Fine-tune glass", desc: "Tint, blur, refraction and fringe of the glass material.", section: "Glass", keywords: "tint blur refraction chromatic fringe tuning strength sliders adjust" },
  { tab: "appearance", title: "Tint", label: "Glass tint", desc: "How tinted the glass is. Lower is clearer.", section: "Glass", keywords: "glass veil clear opacity slider", reveal: "Fine-tune glass" },
  { tab: "appearance", title: "Blur", label: "Glass blur", desc: "Frost behind floating surfaces.", section: "Glass", keywords: "glass frost blurry slider", reveal: "Fine-tune glass" },
  { tab: "appearance", title: "Refraction", label: "Glass refraction", desc: "How much menu edges bend light.", section: "Glass", keywords: "glass bend lens edge slider", reveal: "Fine-tune glass" },
  { tab: "appearance", title: "Fringe", label: "Glass fringe", desc: "Color split along the edge of the glass.", section: "Glass", keywords: "glass chroma chromatic aberration rainbow slider", reveal: "Fine-tune glass" },
  { tab: "general", title: "Keep running in the background", desc: "Closing the window hides to the tray so automations keep running.", section: "Window", keywords: "tray quit close minimize automations background", toggle: "keepRunningInBackground" },
  { tab: "browser", title: "Open local dev servers automatically", desc: "Open a preview tab when a dev server starts.", section: "Links", keywords: "browser preview localhost vite next url port", toggle: "autoOpenPreview" },
  { tab: "browser", title: "Open links in", desc: "Open clicked links in your default browser or a Codara browser tab.", section: "Links", keywords: "link url external system browser default chrome firefox safari web" },
  { tab: "browser", title: "Default zoom", desc: "The level a new browser tab opens at, and a reset goes back to.", section: "Zoom", keywords: "zoom page size scale bigger smaller text magnify percent 90 100 110 125 ctrl 0 reset web" },
  { tab: "browser", title: "A zoom applies to", desc: "Keep a zoom with its tab, or with the whole site in every tab.", section: "Zoom", keywords: "zoom page site domain tab per remember scale magnify web" },
  { tab: "browser", title: "Ask where terminal links open", desc: "A plain click on a terminal link offers Codara browser, default browser or copy.", section: "Links", keywords: "terminal link url click menu popover copy browser ctrl cmd hyperlink", toggle: "terminalLinkMenu" },
  { tab: "general", title: "Draw with the graphics card (hardware acceleration)", desc: "Smoother animated pages, video and canvases in the browser, and smoother drawing in Codara, after a restart. On Linux with native Wayland only; elsewhere it is already on.", section: "Window", keywords: "gpu graphics card hardware acceleration wayland render rendering slow laggy smooth cpu driver performance browser animation video canvas" },
  { tab: "general", title: "Workspace switch badge", desc: "Show the workspace and branch after a switch.", section: "Window", keywords: "hud overlay workspace name branch duration" },
  { tab: "general", title: "Keep awake", desc: "Keep the computer from sleeping while agents work, always, or never.", section: "Sleep", keywords: "awake sleep caffeinate caffeine amphetamine insomnia power suspend idle standby hibernate prevent stay on agents working long runs" },
  { tab: "general", title: "Keep awake with the lid closed", desc: "On a Linux laptop, a closed lid does not suspend it while Codara keeps it awake.", section: "Sleep", keywords: "lid laptop closed clamshell suspend sleep linux systemd logind inhibit" },
  { tab: "git", title: "Let agents create and remove worktrees", desc: "Agents may create worktrees and remove merged ones.", section: "Worktrees", keywords: "worktree branch git agent claude codex cora merged remove", toggle: "agentWorktreesEnabled" },
  { tab: "git", title: "Let agents remove worktrees I created", desc: "Agents may also remove merged worktrees you created.", section: "Worktrees", keywords: "worktree branch git agent delete merged", toggle: "agentsMayRemoveUserWorktrees" },
  { tab: "git", title: "Remove merged worktrees on their own", desc: "A worktree goes once its work is merged and nothing is left in it or using it.", section: "Worktrees", keywords: "worktree branch git merged remove clean up cleanup automatic clutter rail", toggle: "worktreeAutoRemoveMerged" },
  { tab: "general", title: "Middle-click to close tabs", desc: "Close a tab with the middle mouse button.", section: "Window", keywords: "mouse wheel button middle click", toggle: "closeTabsOnMiddleClick" },
  { tab: "browser", title: "Chrome extension", desc: "Let agents use tabs you share from your own browser.", keywords: "chrome edge brave chromium browser extension logged in signed in session tab agent" },
  { tab: "browser", title: "Keep agents in your Chrome", desc: "Agents use your own Chrome in a tab group. Tools that open a separate Chrome window are off in Codara.", section: "Chrome extension", keywords: "chrome devtools mcp playwright puppeteer automated test software separate window profile tab group browser agent plugin" },
  { tab: "browser", title: "Show the agent on your pages", desc: "A pointer in the agent's colour, its name and a Stop button on the tabs it uses in your browser.", section: "Chrome extension", keywords: "cursor pointer overlay stop pill agent working chrome extension presence" },
  { tab: "browser", title: "Glow around the page", desc: "A thin edge in the agent's colour while it works in your browser.", section: "Chrome extension", keywords: "glow border edge outline highlight agent chrome extension presence" },
  { tab: "browser", title: "Connect a browser", desc: "Add the extension, pair it and share a tab, one step at a time.", section: "Chrome extension", keywords: "chrome edge brave firefox install add load unpacked developer mode pair code allow extension folder share tab steps setup" },
  { tab: "browser", title: "Link status", desc: "Where browsers connect, and pairing requests.", section: "Chrome extension", keywords: "chrome port loopback pairing allow deny code" },
  { tab: "browser", title: "Paired browsers", desc: "Browsers connected to Codara and the tabs they share.", section: "Chrome extension", keywords: "chrome edge brave disconnect revoke unpair shared tabs update reload extension version" },
  { tab: "browser", title: "Agent activity in your browser", desc: "What agents did in your browser's tabs.", section: "Chrome extension", keywords: "chrome log audit history agent actions" },
  { tab: "notifications", title: "In-app toast", desc: "A card in the top right while the app is focused.", section: "In the app", keywords: "alert popup notify notification", toggle: "notifyInApp" },
  { tab: "notifications", title: "Toast duration", desc: "How long a toast stays on screen.", section: "In the app", keywords: "seconds timeout stay notification" },
  { tab: "notifications", title: "Native OS notification", desc: "A system notification when the window is in the background.", section: "On your computer", keywords: "system notification center alert desktop", toggle: "notifyNative" },
  { tab: "notifications", title: "Sound", desc: "A short chime: one for needs you, one for done, one for failed.", section: "On your computer", keywords: "chime audio mute sound notification", toggle: "notifySound" },
  { tab: "notifications", title: "Dock badge and taskbar flash", desc: "The macOS dock badge or Windows taskbar flash.", section: "On your computer", keywords: "os-specific cues macos windows badge", toggle: "notifyOsCues" },
  { tab: "notifications", title: "Answers from your phone", desc: "Your outside assistant may type your reply into a waiting session.", section: "From your phone", keywords: "relay answer phone assistant bot reply mobile", toggle: "relayPhoneAnswers" },
  { tab: "notifications", title: "Assistant name", desc: "Only answers this assistant sends are typed in.", section: "From your phone", keywords: "relay answer phone assistant bot sender name" },
  { tab: "git", title: "Fetch remotes in the background", desc: "Keep ahead and behind counts current.", section: "Remotes", keywords: "auto-fetch autofetch pull ahead behind network", toggle: "gitAutoFetchEnabled" },
  { tab: "git", title: "Fetch interval", desc: "How often remotes are fetched.", section: "Remotes", keywords: "minutes cadence auto-fetch" },
  { tab: "git", title: "Notify me when teammates push", desc: "One quiet alert per repository when others push.", section: "Alerts", keywords: "github push alert gh notification", toggle: "notifyTeammatePushes" },
  { tab: "git", title: "Notify me when a pull request is opened", desc: "A notification for new pull requests.", section: "Alerts", keywords: "github pr review notification", toggle: "notifyPullRequests" },
  { tab: "git", title: "Notify me when CI fails on my pull request", desc: "An alert when a check fails on your branch's pull request.", section: "Alerts", keywords: "github ci checks actions failed failing build notification fix with agent", toggle: "notifyCiFailures" },
  { tab: "git", title: "Watch pull requests and tell agents when CI fails", desc: "Pull request and checks on each row; the agent on a failing branch is told to fix it.", section: "Alerts", keywords: "github pr ci checks agent fix-ci worktree watch rail", toggle: "watchPullRequests" },
  { tab: "git", title: "Instant git triggers", desc: "Pushes reach automations in seconds through the GitHub App.", section: "Remotes", keywords: "github app webhook install push automations" },
  { tab: "git", title: "Custom webhook receiver", desc: "Your own receiver for GitHub push webhooks.", section: "Remotes", keywords: "github webhook url receiver push hook", reveal: "Remotes advanced" },
  { tab: "git", title: "Worktree setup file", desc: "What every new worktree gets: copied files, linked folders, a setup command.", section: "Worktrees", keywords: "worktree worktreeinclude .env copy link node_modules install setup codara worktree.json terminals" },
  { tab: "git", title: "Copy-branch setup command", desc: "Your own command for new worktrees, after the repository's.", section: "Worktrees", keywords: "worktree pnpm npm install setup", reveal: "Worktrees advanced" },
  { tab: "git", title: "Agent worktrees: also regenerable", desc: "Ignored files an agent may delete with a merged worktree.", section: "Worktrees", keywords: "worktree ignored gitignore cache build regenerable", reveal: "Worktrees advanced" },
  { tab: "editor", title: "Vim mode", desc: "Modal editing in the file editor.", section: "Editing", keywords: "modal keys vi", toggle: "vimMode" },
  { tab: "editor", title: "Word wrap", desc: "Wrap long lines in the file editor, or scroll sideways.", section: "Editing", keywords: "wrap lines horizontal scroll alt z" },
  { tab: "editor", title: "Editor theme", desc: "Syntax colors in the file editor.", section: "Editing", keywords: "syntax colors highlighting" },
  { tab: "editor", title: "Autosave", desc: "Save the active file after you stop typing.", section: "Saving", keywords: "save automatically auto-save", toggle: "autosaveEnabled" },
  { tab: "editor", title: "Autosave delay", desc: "How long after typing the file is saved.", section: "Saving", keywords: "save wait seconds" },
  { tab: "editor", title: "Custom delay", label: "Custom autosave delay", desc: "Fine-tune the wait before an autosave.", section: "Saving", keywords: "autosave save wait slider", reveal: "Autosave advanced" },
  { tab: "editor", title: "Inline AI autocomplete", desc: "Ghost-text suggestions as you type.", section: "Inline AI", keywords: "ghost text completion suggestions copilot", toggle: "inlineAutocompleteEnabled" },
  { tab: "editor", title: "Suggestion timing", desc: "How soon a suggestion is requested.", section: "Inline AI", keywords: "delay wait live autocomplete" },
  { tab: "editor", title: "Custom wait", label: "Custom suggestion wait", desc: "How long a pause in typing lasts before a suggestion.", section: "Inline AI", keywords: "autocomplete delay slider", reveal: "Inline AI advanced" },
  { tab: "editor", title: "Search your whole computer", desc: "Quick Open also lists matching files from your home folder, and opens any path you type.", section: "Quick Open", keywords: "ctrl+p cmd+p go to file find anywhere home folder outside workspace path", toggle: "quickOpenAnywhere" },
  { tab: "editor", title: "Remember the view per file", desc: "A file opens again with the mode, zoom and place it was left with.", section: "Opening files", keywords: "reopen restore keep preview edit zoom scroll mode viewer pdf image markdown", toggle: "rememberFileViews" },
  { tab: "editor", title: "Markdown and HTML open in", desc: "Preview or Edit, the first time the file opens.", section: "Opening files", keywords: "markdown md html svg preview edit default mode open rendered source" },
  { tab: "terminal", title: "Default shell", desc: "The shell new terminals open with.", section: "Shell and output", keywords: "zsh bash fish powershell pwsh cmd terminal" },
  { tab: "terminal", title: "Scrollback lines", desc: "Lines of output each terminal keeps.", section: "Shell and output", keywords: "buffer memory history scroll" },
  { tab: "terminal", title: "Let programs copy to the clipboard", desc: "tmux, Neovim and SSH sessions can copy to this computer's clipboard.", section: "Shell and output", keywords: "osc 52 osc52 copy paste yank tmux neovim nvim vim ssh remote clipboard" },
  { tab: "terminal", title: "Clear saved terminal output", desc: "Delete the terminal output Codara saved on this computer.", section: "Shell and output", keywords: "delete erase scrollback history secrets privacy restore saved" },
  { tab: "terminal", title: "Resource overview", desc: "Live terminals and the output they buffer.", keywords: "memory streams parked live resources" },
  { tab: "terminal", title: "Live terminals", desc: "How many terminals are running.", section: "Resource overview", keywords: "count running pty" },
  { tab: "terminal", title: "Visible streams", desc: "Terminals drawing on screen right now.", section: "Resource overview", keywords: "attached streams" },
  { tab: "terminal", title: "Parked or headless", desc: "Terminals running without a visible pane.", section: "Resource overview", keywords: "detached hidden background" },
  { tab: "terminal", title: "Buffered output", desc: "Output held in memory for all terminals.", section: "Resource overview", keywords: "memory bytes buffer" },
  { tab: "terminal", title: "Run panes", desc: "When worker panes close.", section: "Resource overview", keywords: "worker panes close lifecycle run terminal" },
  { tab: "quick-commands", title: "Saved commands", label: "Quick commands", desc: "Shell commands and agent prompts you run in one click.", keywords: "quick command snippet saved script prompt macro favorite run button play add edit delete reorder branch cwd variables" },
  { tab: "quick-commands", title: "Right-click in a terminal", desc: "Copy or paste, or open the menu with your quick commands.", section: "Terminal", keywords: "context menu mouse right click shift copy paste quick commands" },
  { tab: "api", title: "OpenRouter API key", desc: "The key behind inline edits and OpenRouter models.", section: "OpenRouter", keywords: "key token openrouter secret" },
  { tab: "api", title: "Inline edit and commit model", desc: "The OpenRouter model for inline edits.", section: "OpenRouter", keywords: "model gemini autocomplete" },
  { tab: "api", title: "Models for workers", desc: "Verified OpenRouter models for automation workers.", section: "OpenRouter", keywords: "model picker openrouter favorite" },
  { tab: "api", title: "Commit message model", desc: "The model that drafts commit messages.", section: "Git commit messages", keywords: "commit draft model git" },
  { tab: "agents", title: "Add account", desc: "Sign in to Claude, ChatGPT, xAI or Google.", keywords: "new sign in login another account connect claude codex grok antigravity" },
  { tab: "agents", title: "Usage forecast", desc: "Say whether a limit runs out before it resets.", section: "Usage", keywords: "usage limit forecast predict run out reset quota title bar", toggle: "usageForecast" },
  { tab: "agents", title: "How switching works", desc: "What a switch moves, and which sessions follow.", keywords: "switch account active use change sessions" },
  { tab: "agents", title: "Anthropic", label: "Anthropic accounts", desc: "Claude accounts for Claude Code.", keywords: "claude code claude login account email limits switch system own login" },
  { tab: "agents", title: "OpenAI", label: "OpenAI accounts", desc: "ChatGPT accounts for Codex.", keywords: "codex chatgpt codex login account email limits switch system own login" },
  { tab: "agents", title: "xAI", label: "xAI accounts", desc: "SuperGrok accounts for Grok.", keywords: "grok supergrok grok login account email switch system own login" },
  { tab: "agents", title: "Pi providers", desc: "Browse models and manage custom providers in Pi’s models.json.", keywords: "pi models custom provider refresh discover remove disconnect" },
  { tab: "agents", title: "Antigravity", label: "Antigravity (Google)", desc: "Google sign-in and usage limits for Antigravity.", keywords: "agy gemini account login quotas switch" },
  { tab: "agents", title: "Pi session account", desc: "Select a connected subscription for Pi sessions.", keywords: "pi chatgpt codex grok xai provider account" },
  { tab: "agents", title: "Switching accounts", desc: "What open Claude sessions do after a switch.", keywords: "claude switch account session another account prompt ask dialog" },
  { tab: "agents", title: "Continue Claude sessions after a switch", desc: "Open Claude Code sessions carry on with the new account instead of asking.", section: "Switching accounts", keywords: "claude code session belongs to another account prompt dialog ask switch login continue background agent", toggle: "claudeSkipAccountPrompt" },
  { tab: "agents", title: "Other terminals", desc: "How claude in other terminal apps picks its account.", keywords: "claude terminal outside other apps iterm windows terminal shell" },
  { tab: "agents", title: "Use the Active Claude account in other terminals", desc: "Typing claude in any other terminal app uses the Active Claude account.", section: "Other terminals", keywords: "claude code terminal iterm shell zsh bash fish powershell outside follow active account login startup file" },
  { tab: "agents", title: "Usage limits", desc: "Re-read every account's limits now.", section: "Limits and runtime", keywords: "quota rate limit refresh" },
  { tab: "agents", title: "Fast mode", desc: "Use faster Codex models for automation workers at a higher price.", section: "Limits and runtime", keywords: "speed faster priority service tier premium lightning flash", toggle: "fastMode" },
  { tab: "agents", title: "Pi runtime", desc: "Install Pi for local sessions and account tools.", section: "Limits and runtime", keywords: "pi install version" },
  { tab: "agents", title: "Claude Extra Usage", desc: "Paid usage on top of a Pro or Max plan.", section: "Limits and runtime", keywords: "billing extra usage overage api key cost" },
  { tab: "agents", title: "Agent tools", desc: "Versions and updates for Claude Code, Codex, Grok, Pi and Antigravity.", keywords: "update upgrade new version cli command line claude code codex grok pi installer check" },
  { tab: "agents", title: "Update automatically", desc: "Update supported installed tools when their sessions end.", section: "Agent tools", keywords: "auto update upgrade cli version claude codex grok automatic", toggle: "agentCliAutoUpdate" },
  { tab: "agents", title: "Claude Code", label: "Claude Code version", desc: "The installed Claude Code and its updates.", section: "Agent tools", keywords: "claude update upgrade version cli" },
  { tab: "agents", title: "Codex", label: "Codex version", desc: "The installed Codex and its updates.", section: "Agent tools", keywords: "codex openai update upgrade version cli" },
  { tab: "agents", title: "Grok", label: "Grok version", desc: "The installed Grok and its updates.", section: "Agent tools", keywords: "grok xai update upgrade version cli" },
  { tab: "agents", title: "Pi", label: "Pi version", desc: "The installed Pi CLI and its updates.", section: "Agent tools", keywords: "pi version update" },
  { tab: "agents", title: "Antigravity", label: "Antigravity version", desc: "The installed Antigravity CLI and its updates.", section: "Agent tools", keywords: "antigravity agy version update" },
  { tab: "agents", title: "Startup flags", desc: "Extra flags for each agent CLI Codara starts, per launch only.", keywords: "launch arguments args flags options command line cli startup claude code codex grok pi" },
  { tab: "agents", title: "Connect to Chrome", desc: "Start Claude Code with --chrome, its link to your Chrome.", section: "Startup flags", keywords: "chrome browser extension --chrome claude in chrome connect" },
  { tab: "agents", title: "Claude Code flags", desc: "Extra flags each time Claude Code starts in a terminal.", section: "Startup flags", keywords: "claude launch arguments args options model verbose" },
  { tab: "agents", title: "Codex flags", desc: "Extra flags each time Codex starts in a terminal.", section: "Startup flags", keywords: "codex launch arguments args options search model openai" },
  { tab: "agents", title: "Grok flags", desc: "Extra flags each time Grok starts in a terminal.", section: "Startup flags", keywords: "grok launch arguments args options xai" },
  { tab: "agents", title: "Pi flags", desc: "Extra flags each time Pi starts in a terminal.", section: "Startup flags", keywords: "pi launch arguments args options thinking model" },
  { tab: "agents", title: "Antigravity flags", desc: "Extra flags each time Antigravity (agy) starts in a terminal.", section: "Startup flags", keywords: "antigravity agy google gemini launch arguments args options mode effort model" },
  { tab: "agents", title: "Let agents open terminals in any workspace", desc: "One switch that lets agents open terminals in any workspace without asking; the saved workspace pairs fold away.", section: "Workspaces", keywords: "all any everywhere toggle cross workspace terminal agent allow always revoke permission grant coordinator worker pane" },
  { tab: "agents", title: "Tabs agents did not open", desc: "Workspaces whose agents may close, or move (split and unsplit), your tabs without asking.", section: "Workspaces", keywords: "tab close split unsplit agent allow always revoke permission grant codara_tab link" },
  { tab: "agents", title: "Capability Center", desc: "MCP servers, skills, profiles, memory and worker models.", section: "Tools", keywords: "mcp servers skills memory profiles worker models tools" },
  { tab: "capabilities", title: "Always verify edits with a worker", desc: "Every change goes through a worker and a verifier.", section: "Behavior", capabilityTab: "policy", keywords: "cora verify verifier review edits" },
  { tab: "capabilities", title: "Auto-compact context at", desc: "Context limits for the legacy runner and its workers.", section: "Behavior", capabilityTab: "policy", keywords: "compaction compact context window limit tokens percent summarize" },
  { tab: "capabilities", title: "How Cora reaches models", desc: "Sign-ins, OpenRouter or Subcloud first, or every model as picked.", section: "Behavior", capabilityTab: "policy", keywords: "route order routing openrouter subcloud sign-in subscription account fallback key" },
  { tab: "capabilities", title: "Mention available MCP servers in worker prompts", desc: "Workers learn the MCP servers configured for their CLI.", section: "Behavior", capabilityTab: "policy", keywords: "mcp worker prompt tools" },
  { tab: "capabilities", title: "Mention available skills in worker prompts", desc: "Workers learn which skills exist.", section: "Behavior", capabilityTab: "policy", keywords: "skills worker prompt" },
  { tab: "capabilities", title: "Codara tools in other apps", desc: "Add the codara-studio MCP server to your global Claude Code and Codex config.", section: "Behavior", capabilityTab: "policy", keywords: "mcp global claude code codex config outside" },
  { tab: "capabilities", title: "MCP servers", desc: "Connect your CLI and review tools available to legacy jobs.", capabilityTab: "mcp", keywords: "mcp tools server database browser" },
  { tab: "capabilities", title: "Skills", desc: "Instructions an agent loads when a task needs them.", capabilityTab: "skills", keywords: "skill instructions checklist" },
  { tab: "capabilities", title: "Profiles", desc: "Instructions and memory for legacy jobs.", capabilityTab: "profiles", keywords: "cora profile persona instructions" },
  { tab: "capabilities", title: "Memory", desc: "Notes the legacy runner keeps between jobs.", capabilityTab: "memory", keywords: "remember memories notes" },
  { tab: "capabilities", title: "Worker models", desc: "Worker models available to the legacy runner.", capabilityTab: "workers", keywords: "models worker roster switch on" },
  { tab: "sessions", title: "Resume running agent sessions when Codara reopens", desc: "Bring back agent sessions after a restart.", section: "Restore", keywords: "restore relaunch restart resume reopen", toggle: "restoreAgentSessions" },
  { tab: "sessions", title: "Keep terminal output across restarts", desc: "Show each pane's earlier output after Codara reopens.", section: "Restore", keywords: "scrollback history output restore restart relaunch update crash terminal", toggle: "restoreTerminalOutput" },
  { tab: "sessions", title: "Let idle agents sleep", desc: "Stop finished terminal agents (Claude Code, Codex, Grok, Pi, Antigravity) you are not typing in to save memory. Press Resume in a pane to bring its agent back.", section: "Idle agents", keywords: "claude codex grok pi antigravity agy hibernate hibernation sleep sleeping memory ram idle background suspend keep running pin keep awake wake resume minutes timeout" },
  { tab: "sessions", title: "Idle agents per workspace", desc: "Keep a workspace's agents running, or give it its own idle time.", section: "Idle agents", keywords: "hibernate hibernation workspace exception never exclude keep running project own time" },
  { tab: "sessions", title: "Shorter idle time when memory is low", desc: "Idle agents stop sooner while this computer is low on memory.", section: "Idle agents", keywords: "hibernate hibernation memory ram low pressure full swap agents sooner", toggle: "agentHibernationSoonerWhenLow" },
  { tab: "sessions", title: "Catch-up panel", desc: "Under the file tree: what your agents asked and finished since you last pressed Got it.", section: "Catch-up", keywords: "catch up catchup away back missed questions asked finished read acknowledge got it explorer agents reports", toggle: "catchUpPanel" },
  { tab: "sessions", title: "Search agent sessions", desc: "Keep a local index of past agent sessions to search what was said.", section: "Agent session search", keywords: "session search history find past conversations transcripts index full text claude codex grok pi cora" },
  { tab: "sessions", title: "Keep sessions the agent removed", desc: "Keep the indexed text of sessions an agent tool deleted, to find and read.", section: "Agent session search", keywords: "kept copy retention deleted removed 30 days cleanup forget history archive" },
  { tab: "sessions", title: "Agents to include", desc: "Which agents' sessions are indexed.", section: "Agent session search", keywords: "claude codex grok pi cora agents filter index" },
  { tab: "sessions", title: "What agents can search", desc: "Whether the agent tool sees its own project's sessions or every session.", section: "Agent session search", keywords: "codara_session_search mcp tool agent privacy project scope" },
  { tab: "sessions", title: "Session index", desc: "Its size on disk, and Rebuild index.", section: "Agent session search", keywords: "index rebuild size disk storage sqlite reindex" },
  { tab: "sessions", title: "Delete session index", desc: "Delete the index and turn agent session search off.", section: "Agent session search", keywords: "index delete remove clear wipe disk storage sqlite turn off privacy" },
  { tab: "sessions", title: "Agent sessions", desc: "Find, resume and delete Claude and Codex sessions.", keywords: "history transcripts delete claude codex conversations" },
  { tab: "machines", title: "Keep agents running on SSH machines", desc: "Agents on SSH machines run in tmux there and survive a quit or a lost connection.", section: "Agents on machines", keywords: "ssh remote machine server tmux persist keep running disconnect home server laptop compute host key fingerprint", toggle: "machinesEnabled" },
  { tab: "machines", title: "Machines", desc: "This computer and your SSH hosts: CPU, memory, disk, load, installed CLIs and running agents.", keywords: "ssh remote server host computer compute cpu ram memory disk load tailscale codara cloud box agents running" },
  { tab: "remote-access", title: "Allow remote access", desc: "Pair the Codara phone app with this computer.", section: "Connection", keywords: "phone mobile app pair qr" },
  { tab: "remote-access", title: "Pair a new device", desc: "Show a code to pair another phone.", section: "Connection", keywords: "phone mobile qr code pairing" },
  { tab: "remote-access", title: "Paired devices", desc: "Phones that can reach this computer.", keywords: "revoke phone device mobile" },
  { tab: "shared-pages", title: "Shared pages", desc: "Copy, extend or delete the links you shared.", keywords: "share link url publish expire expiry delete html markdown report page" },
  { tab: "keybindings", title: "Keybindings", desc: "Record new shortcuts for any command.", keywords: "shortcuts keyboard hotkeys keys" },
  { tab: "keybindings", title: "Reset all shortcuts", desc: "Put every changed shortcut back to its default keys.", section: "Reset", keywords: "restore default keys keyboard shortcuts hotkeys clear" },
  { tab: "runs", title: "All runs", desc: "Every saved run on this computer.", keywords: "history delete open runs" },
  { tab: "about", title: "Version", desc: "The Codara Studio build you are running.", section: "Details", keywords: "about build release" },
  { tab: "about", title: "Platform", desc: "The operating system Codara runs on.", section: "Details", keywords: "os macos windows linux" },
  { tab: "about", title: "App ID", desc: "The application identifier.", section: "Details", keywords: "bundle identifier" },
  { tab: "about", title: "Software update", desc: "Check for a newer version.", section: "Details", keywords: "check for updates upgrade new version" },
  { tab: "about", title: "Earlier versions", desc: "Space freed from versions an update replaced.", section: "Details", keywords: "cleanup old versions disk" },
  { tab: "about", title: "Ask before an agent sends feedback", desc: "See the text an agent wants to send to Codara before it goes.", section: "Feedback", keywords: "feedback agent permission confirm approval", toggle: "askBeforeAgentFeedback" },
  { tab: "about", title: "Feedback admin token", desc: "For Codara staff: lets your agents read and manage feedback.", section: "Feedback", keywords: "feedback admin token staff list delete" },
  { tab: "about", title: "Send feedback", desc: "Tell Codara about a bug or an idea.", section: "Feedback", keywords: "feedback bug report idea suggestion contact support" },
  { tab: "about", title: "Freezes and crashes", desc: "How often Codara froze or crashed lately.", section: "Diagnostics", keywords: "hang hung unresponsive not responding crash dump minidump watchdog black box" },
  { tab: "about", title: "Export diagnostics", desc: "Save a redacted zip of logs and crash records for a bug report.", section: "Diagnostics", keywords: "logs bug report support zip export crash freeze debug" },
];

// Words people search a command by that neither its label nor its id
// contains ("palette" for the jump palette). Kept here, not in the command
// registry, so the registry's shape stays the keyboard dispatcher's own.
const SHORTCUT_KEYWORDS: Partial<Record<CommandId, string>> = {
  "jump.open": "palette switcher go to navigate find search",
  "agents.openPinned": "pin pinned number digit agent session open jump alt",
  "workspace.selectByIndex": "number digit switch shift",
  "workspace.back": "previous history navigate",
  "workspace.forward": "next history navigate",
  "quickCommands.open": "palette snippet saved script prompt run",
  "review.open": "review notes diff comments agent",
  "worktrees.cleanup": "prune remove delete disk space merged stale",
  "terminal.copyContext": "copy output agent context",
};

// Every command on the Keybindings page, derived from the command registry
// so a new command is searchable without an entry here.
const SHORTCUT_ENTRIES: ReadonlyArray<SettingsSearchEntry> = COMMANDS.map((command) => ({
  tab: "keybindings" as const,
  title: command.label,
  desc: command.fixed ? "A built-in keyboard shortcut." : "Keyboard shortcut. Record a new key combination.",
  section: command.group,
  keywords: [
    "shortcut keyboard hotkey key",
    command.id.replace(/([a-z])([A-Z])/g, "$1 $2").replace(/\./g, " "),
    SHORTCUT_KEYWORDS[command.id] ?? "",
  ].join(" ").trim(),
  shortcut: true,
}));

export function allSettingsSearchEntries(): ReadonlyArray<SettingsSearchEntry> {
  return [...SETTINGS_SEARCH_INDEX, ...SHORTCUT_ENTRIES];
}

/** The page and section a result lives on, for its breadcrumb. */
export function entryLocation(entry: SettingsSearchEntry): string[] {
  if (entry.tab === "capabilities") {
    const page = entry.capabilityTab ? CAPABILITY_PAGE_LABEL[entry.capabilityTab] : undefined;
    return ["Capability Center", ...(page && page !== entry.title ? [page] : [])];
  }
  return [tabMeta(entry.tab).title, ...(entry.section ? [entry.section] : [])];
}

// ── Matching ──────────────────────────────────────────────────────────────
//
// Every query word must match a word of the entry, in any order: exactly, as
// the start of a word, inside a longer word, through a synonym, or with a
// small typo. Filler words ("the", "how", "to") may match nothing. Results
// rank by where the words matched (the title counts most) and how well.

const STOP_WORDS = new Set([
  "a", "an", "and", "are", "can", "do", "does", "for", "how", "i", "in", "is",
  "it", "me", "my", "of", "on", "or", "set", "the", "to", "turn", "what",
  "when", "where", "with",
]);

// Words people search with that name the same thing as an indexed word.
const SYNONYMS: Record<string, ReadonlyArray<string>> = {
  alert: ["notification", "notify"],
  alerts: ["notification", "notify"],
  appearance: ["theme"],
  beep: ["sound"],
  colour: ["color", "colors"],
  colours: ["color", "colors"],
  compaction: ["compact"],
  dark: ["theme"],
  hotkey: ["shortcut", "keybindings"],
  hotkeys: ["shortcut", "keybindings"],
  keyboard: ["shortcut", "keybindings"],
  light: ["theme"],
  login: ["account", "sign"],
  logout: ["account"],
  mobile: ["phone", "remote"],
  notifications: ["notification", "notify"],
  password: ["key"],
  shortcut: ["keybindings", "shortcut"],
  shortcuts: ["keybindings", "shortcut"],
  signin: ["sign", "account"],
  speed: ["fast"],
  translucent: ["glass"],
  transparency: ["glass"],
  transparent: ["glass"],
  upgrade: ["update"],
};

const FIELD_WEIGHTS = {
  title: 10,
  keywords: 5,
  section: 4,
  page: 3,
  desc: 2.5,
} as const;
type Field = keyof typeof FIELD_WEIGHTS;

function fold(text: string): string {
  return text.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();
}

function words(text: string): string[] {
  return fold(text).split(/[^a-z0-9]+/).filter(Boolean);
}

/** Optimal string alignment distance, cut off early past `max`. */
function editDistance(a: string, b: string, max: number): number {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  const rows: number[][] = [];
  for (let i = 0; i <= a.length; i += 1) {
    rows.push(new Array<number>(b.length + 1).fill(0));
    rows[i][0] = i;
  }
  for (let j = 0; j <= b.length; j += 1) rows[0][j] = j;
  for (let i = 1; i <= a.length; i += 1) {
    let rowMin = Number.POSITIVE_INFINITY;
    for (let j = 1; j <= b.length; j += 1) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      let value = Math.min(rows[i - 1][j] + 1, rows[i][j - 1] + 1, rows[i - 1][j - 1] + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        value = Math.min(value, rows[i - 2][j - 2] + 1);
      }
      rows[i][j] = value;
      rowMin = Math.min(rowMin, value);
    }
    if (rowMin > max) return max + 1;
  }
  return rows[a.length][b.length];
}

function typoBudget(term: string): number {
  if (term.length >= 8) return 2;
  if (term.length >= 4) return 1;
  return 0;
}

type MatchKind = "exact" | "prefix" | "inner" | "typo";

interface WordMatch {
  kind: MatchKind;
  quality: number;
  /** Matched span inside the word, for highlighting. */
  start: number;
  end: number;
}

function matchWord(term: string, word: string): WordMatch | null {
  if (word === term) return { kind: "exact", quality: 1, start: 0, end: word.length };
  if (word.startsWith(term)) {
    return { kind: "prefix", quality: term.length === 1 ? 0.5 : 0.85, start: 0, end: term.length };
  }
  if (term.length >= 3) {
    const at = word.indexOf(term);
    if (at > 0) return { kind: "inner", quality: 0.6, start: at, end: at + term.length };
  }
  // A typo keeps its first letter: without that, "glas" would find "flash".
  const budget = term[0] === word[0] ? typoBudget(term) : 0;
  if (budget > 0) {
    if (editDistance(term, word, budget) <= budget) {
      return { kind: "typo", quality: 0.55, start: 0, end: word.length };
    }
    // A typo in a word still being typed: "notifc" against "notification".
    if (
      term.length >= 5 &&
      word.length > term.length &&
      editDistance(term, word.slice(0, term.length), budget) <= budget
    ) {
      return { kind: "typo", quality: 0.45, start: 0, end: term.length };
    }
  }
  return null;
}

interface QueryTerm {
  text: string;
  optional: boolean;
  alternatives: ReadonlyArray<string>;
}

function parseQuery(query: string): QueryTerm[] {
  const seen = new Set<string>();
  const terms = words(query).filter((term) => {
    if (seen.has(term)) return false;
    seen.add(term);
    return true;
  });
  const allStop = terms.every((term) => STOP_WORDS.has(term));
  return terms.map((text) => ({
    text,
    optional: !allStop && STOP_WORDS.has(text),
    alternatives: SYNONYMS[text] ?? [],
  }));
}

/** How well a term matches a word, synonyms included, or 0. */
function termQuality(term: QueryTerm, word: string): number {
  const direct = matchWord(term.text, word)?.quality ?? 0;
  let best = direct;
  for (const alternative of term.alternatives) {
    const viaSynonym = (matchWord(alternative, word)?.quality ?? 0) * 0.8;
    if (viaSynonym > best) best = viaSynonym;
  }
  return best;
}

function entryFields(entry: SettingsSearchEntry): Record<Field, string> {
  const location = entryLocation(entry);
  return {
    title: `${entry.label ?? ""} ${entry.title}`,
    keywords: entry.keywords ?? "",
    section: location.slice(1).join(" "),
    page: location[0] ?? "",
    desc: entry.desc,
  };
}

export interface SettingsSearchHit {
  entry: SettingsSearchEntry;
  score: number;
}

export function rankSettings(
  query: string,
  entries: ReadonlyArray<SettingsSearchEntry> = allSettingsSearchEntries(),
): SettingsSearchHit[] {
  const terms = parseQuery(query);
  if (terms.length === 0) return [];
  const phrase = words(query).join(" ");
  const hits: Array<SettingsSearchHit & { order: number }> = [];
  entries.forEach((entry, order) => {
    const fields = entryFields(entry);
    const fieldWords = (Object.keys(fields) as Field[]).map((field) => ({
      weight: FIELD_WEIGHTS[field],
      words: words(fields[field]),
      // "middleclick" finds "Middle-click", "autofetch" finds "auto-fetch".
      joined: words(fields[field]).join(""),
    }));
    let score = 0;
    for (const term of terms) {
      let best = 0;
      for (const field of fieldWords) {
        for (const word of field.words) {
          const quality = termQuality(term, word) * field.weight;
          if (quality > best) best = quality;
        }
        if (term.text.length >= 5 && field.joined.includes(term.text)) {
          best = Math.max(best, 0.5 * field.weight);
        }
      }
      if (best === 0 && !term.optional) return;
      score += best;
    }
    const title = words(entry.label ?? entry.title).join(" ");
    if (phrase && title === phrase) score += 20;
    else if (phrase && title.startsWith(phrase)) score += 12;
    else if (phrase && title.includes(phrase)) score += 6;
    // A setting outranks a shortcut that matches as well, and a row folded
    // under another ranks below the row that unfolds it.
    if (entry.shortcut) score *= 0.85;
    if (entry.reveal) score *= 0.6;
    hits.push({ entry, score, order });
  });
  hits.sort((a, b) => b.score - a.score || a.order - b.order);
  return hits.map(({ entry, score }) => ({ entry, score }));
}

export function searchSettings(query: string): SettingsSearchEntry[] {
  return rankSettings(query).map((hit) => hit.entry);
}

/**
 * The spans of `text` a query matched, as [start, end) pairs in order, for
 * marking a result's title and description.
 */
export function matchRanges(text: string, query: string): Array<[number, number]> {
  const terms = parseQuery(query);
  if (terms.length === 0) return [];
  const lower = text.toLowerCase();
  const ranges: Array<[number, number]> = [];
  const wordPattern = /[a-z0-9]+/g;
  let found: RegExpExecArray | null;
  while ((found = wordPattern.exec(lower))) {
    const word = found[0];
    let span: [number, number] | null = null;
    for (const term of terms) {
      const direct = matchWord(term.text, word);
      // A filler word marks only itself, never every word it begins.
      if (term.optional && direct?.kind !== "exact") continue;
      if (direct && (!span || direct.end - direct.start > span[1] - span[0])) {
        span = [direct.start, direct.end];
      }
      if (!span && term.alternatives.some((alternative) => matchWord(alternative, word))) {
        span = [0, word.length];
      }
    }
    if (span) ranges.push([found.index + span[0], found.index + span[1]]);
  }
  return ranges;
}

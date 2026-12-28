import { promises as fs } from "node:fs";
import { join } from "node:path";
import {
  APP_THEME_IDS,
  DEFAULT_AGENT_WORKTREE_LIMIT,
  DEFAULT_AUTOSAVE_DELAY_MS,
  DEFAULT_GIT_AUTO_FETCH_INTERVAL_MINUTES,
  DEFAULT_TOAST_DURATION_MS,
  DEFAULT_WORKSPACE_SWITCH_HUD_MS,
  MAX_WORKSPACE_SWITCH_HUD_MS,
  DEFAULT_INLINE_AUTOCOMPLETE_DELAY_MS,
  DEFAULT_NOTIFICATION_CHANNELS,
  DEFAULT_PREFERENCES,
  EDITOR_THEME_IDS,
  EDITOR_WORD_WRAP_VALUES,
  LEGACY_DEFAULT_INLINE_AUTOCOMPLETE_MODEL_IDS,
  LINK_OPEN_TARGETS,
  MARKDOWN_STYLES,
  READER_BACKGROUNDS,
  MARKUP_OPEN_MODES,
  type AppPreferences,
  type EditorThemeId,
  type EditorWordWrap,
  type LinkOpenTarget,
  type MarkupOpenMode,
  type NotificationChannelsPref,
  type PrefKey,
  type ThemePref,
} from "@shared/types";
import { normalizeBrowserDefaultZoom, normalizeBrowserZoomScope } from "@shared/browser-zoom";
import { normalizeKeepAwakeMode } from "@shared/keep-awake";
import { normalizePiSessionProfileId } from "@shared/pi-session-account";
import { normalizeQuickCommands, normalizeTerminalRightClick } from "@shared/quick-commands";
import { normalizeAgentHibernationMinutes, normalizeAgentHibernationWorkspaces } from "@shared/agent-hibernation";
import { RELAY_SENDER_MAX_CHARS } from "@shared/session-relay";
import { normalizeSessionSearchPreferences } from "@shared/session-search";
import { normalizeAgentReportMode } from "@shared/agent-reports";
import { normalizeForecastIdeas } from "@shared/usage-forecast";
import { normalizeRepository } from "@shared/pull-request-watch";
import { writeFileAtomic } from "./fs-atomic";
import { codaraHome } from "./codara-home";
import { readRegularFileSync } from "./read-regular-file-sync";

// Per-user UI preferences (theme + future toggles like vim mode, inline-AI
// model id, etc.). Lives next to spark-state.json / spark-settings.json so
// the existing migration in spark-home.ts covers it implicitly.
const PREFS_FILE = "spark-preferences.json";
// The startup reads skip a pipe, a device or a runaway file (defaults instead).
const PREFS_SYNC_MAX_BYTES = 16 * 1024 * 1024;

let cache: AppPreferences | null = null;
// Separate cache for getPreferenceSync(): the sync reader is invoked before
// app.whenReady() so it cannot share the async cache (which is populated by
// loadPreferences() during IPC init). Once filled it is reused across calls
// in the same process, so a single boot only pays one fs.readFileSync.
let syncCache: AppPreferences | null = null;
let writing: Promise<void> = Promise.resolve();

function prefsPath(): string {
  return join(codaraHome(), PREFS_FILE);
}

function isEditorThemeId(value: unknown): value is EditorThemeId {
  return typeof value === "string" && (EDITOR_THEME_IDS as readonly string[]).includes(value);
}

function normalizeTheme(value: unknown): ThemePref {
  if (typeof value !== "string") return DEFAULT_PREFERENCES.theme;
  if ((APP_THEME_IDS as readonly string[]).includes(value)) return value as ThemePref;
  // Legacy / removed light themes (incl. the pre-rename spark-daylight and
  // cora-daylight ids) collapse to the flagship light palette.
  if (
    value === "light" ||
    value === "spark-light" ||
    value === "spark-daylight" ||
    value === "cora-daylight" ||
    value === "paper-lantern" ||
    value === "frosted-glass" ||
    value === "sage-terminal" ||
    value === "solar-flare"
  ) {
    return "codara-daylight";
  }
  // Legacy / removed dark themes (incl. the pre-rename spark-classic and
  // cora-classic ids and retired Gruvbox / Solarized / Rosé Pine / Everforest /
  // Kanagawa) collapse to Codara Classic.
  if (
    value === "dark" ||
    value === "system" ||
    value === "spark-dark" ||
    value === "spark-classic" ||
    value === "cora-classic" ||
    value === "github-dark" ||
    value === "tokyo-night" ||
    value === "nord" ||
    value === "monokai" ||
    value === "gruvbox-dark" ||
    value === "solarized-dark" ||
    value === "rose-pine" ||
    value === "everforest" ||
    value === "kanagawa-wave" ||
    value === "ember-forge" ||
    value === "midnight-bloom" ||
    value === "aurora-circuit" ||
    value === "cobalt-harbor" ||
    value === "neon-orchard" ||
    value === "velvet-dusk"
  ) {
    return "codara-classic";
  }
  return DEFAULT_PREFERENCES.theme;
}

function normalizeKeybindings(value: unknown): AppPreferences["keybindings"] {
  if (!value || typeof value !== "object") return {};
  const src = value as Record<string, unknown>;
  const out: AppPreferences["keybindings"] = {};
  for (const [key, raw] of Object.entries(src)) {
    if (raw === null) {
      out[key] = null;
    } else if (typeof raw === "string" && raw.trim()) {
      out[key] = raw;
    }
    // Anything else (numbers, objects, etc.) is silently dropped; the
    // renderer falls back to defaults for that command.
  }
  return out;
}

// Before numbered pins, workspace.selectByIndex owned the digit keys that
// agents.openPinned now opens pins with. Someone who had unbound it wanted
// nothing on those keys, so the new command starts unbound for them. Only a
// file from before the change is read this way (keybindingsPinsMigrated):
// unbinding the workspace keys later leaves the pins alone.
function migratePinnedKeys(
  keybindings: AppPreferences["keybindings"],
  legacy: boolean,
): AppPreferences["keybindings"] {
  if (!legacy || keybindings["workspace.selectByIndex"] !== null) return keybindings;
  if (Object.prototype.hasOwnProperty.call(keybindings, "agents.openPinned")) return keybindings;
  return { ...keybindings, "agents.openPinned": null };
}

// Liquid-glass tuning percentages: 0 to 200% of the design default. 200 is also
// the ceiling the veil can take before color-mix percentages would exceed
// 100% in styles.css.
function normalizeGlassPct(value: unknown, fallback: number | undefined): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback ?? 100;
  return Math.max(0, Math.min(200, Math.round(value)));
}

function normalizeAutosaveDelay(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return DEFAULT_AUTOSAVE_DELAY_MS;
  }
  return Math.max(250, Math.min(10_000, Math.round(value)));
}

// Auto-fetch cadence in minutes, clamped 1 to 60 (the presets are 1/3/5/15 but
// a hand-edited file may hold any value in range).
function normalizeAutoFetchInterval(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return DEFAULT_GIT_AUTO_FETCH_INTERVAL_MINUTES;
  }
  return Math.max(1, Math.min(60, Math.round(value)));
}

function normalizeInlineDelay(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return DEFAULT_INLINE_AUTOCOMPLETE_DELAY_MS;
  }
  return Math.max(0, Math.min(2_000, Math.round(value)));
}

// Normalize the four-channel notification preferences. Reads the new
// `notificationChannels` blob if present, otherwise falls back to the
// legacy `notifications: { enabled, sounds }` shape from older prefs
// files. Unknown / missing channels resolve to true (on by default) so
// users who skip a Codara version that introduces a new channel get the
// channel auto-enabled instead of silently disabled.
function normalizeNotificationChannels(
  value: unknown,
  legacy: unknown,
): NotificationChannelsPref {
  const defaults = DEFAULT_NOTIFICATION_CHANNELS;
  // Legacy shape: `notifications: { enabled, sounds }`. If `enabled` is
  // explicitly false, the user had alerts switched off; carry that into
  // all four new channels. If `sounds` is explicitly false, keep the
  // sound channel off but leave the rest on.
  let legacyEnabledAll: boolean | undefined;
  let legacySoundsOnly: boolean | undefined;
  if (legacy && typeof legacy === "object") {
    const src = legacy as Record<string, unknown>;
    if (typeof src.enabled === "boolean") legacyEnabledAll = src.enabled;
    if (typeof src.sounds === "boolean") legacySoundsOnly = src.sounds;
  }

  const base: NotificationChannelsPref = legacyEnabledAll === false
    ? { inApp: false, native: false, sound: false, osCues: false }
    : { ...defaults };
  if (legacySoundsOnly === false && legacyEnabledAll !== false) {
    base.sound = false;
  }

  if (!value || typeof value !== "object") {
    return base;
  }
  const src = value as Record<string, unknown>;
  return {
    inApp: typeof src.inApp === "boolean" ? src.inApp : base.inApp,
    native: typeof src.native === "boolean" ? src.native : base.native,
    sound: typeof src.sound === "boolean" ? src.sound : base.sound,
    osCues: typeof src.osCues === "boolean" ? src.osCues : base.osCues,
  };
}

// Validate a string→string preference map (per-repo copy-branch setup
// commands, native CLI display names): string keys → non-empty string values.
// Anything malformed is dropped so a hand-edited prefs file cannot inject
// non-strings.
function normalizeStringMap(value: unknown): Record<string, string> {
  if (!value || typeof value !== "object") return {};
  const out: Record<string, string> = {};
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (typeof key === "string" && key.trim() && typeof entry === "string" && entry.trim()) {
      out[key] = entry;
    }
  }
  return out;
}

// Per-repo pattern lists: string keys to non-empty trimmed strings, bounded
// so a hand-edited file cannot grow every removal check without limit.
function normalizeStringListMap(value: unknown): Record<string, string[]> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const out: Record<string, string[]> = {};
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (!key.trim() || !Array.isArray(entry)) continue;
    const items = entry
      .filter((item): item is string => typeof item === "string")
      .map((item) => item.trim())
      .filter((item) => item.length > 0 && item.length <= 200)
      .slice(0, 50);
    if (items.length > 0) out[key] = items;
  }
  return out;
}

// `fromDisk`: the input is the file as saved, maybe by an older version, so
// the one-time migrations of old values apply.
function normalize(
  input: Partial<AppPreferences> | null | undefined,
  opts: { fromDisk?: boolean } = {},
): AppPreferences {
  const src = input && typeof input === "object" ? input : {};
  const rawInlineModel =
    typeof src.inlineAutocompleteModelId === "string" ? src.inlineAutocompleteModelId.trim() : "";
  const inlineModel =
    opts.fromDisk &&
    (LEGACY_DEFAULT_INLINE_AUTOCOMPLETE_MODEL_IDS as readonly string[]).includes(rawInlineModel)
      ? DEFAULT_PREFERENCES.inlineAutocompleteModelId
      : rawInlineModel || DEFAULT_PREFERENCES.inlineAutocompleteModelId;
  return {
    theme: normalizeTheme(src.theme),
    vimMode: typeof src.vimMode === "boolean" ? src.vimMode : DEFAULT_PREFERENCES.vimMode,
    editorWordWrap: (EDITOR_WORD_WRAP_VALUES as readonly unknown[]).includes(src.editorWordWrap)
      ? (src.editorWordWrap as EditorWordWrap)
      : DEFAULT_PREFERENCES.editorWordWrap,
    editorTheme: isEditorThemeId(src.editorTheme)
      ? src.editorTheme
      : DEFAULT_PREFERENCES.editorTheme,
    autosaveEnabled:
      typeof src.autosaveEnabled === "boolean"
        ? src.autosaveEnabled
        : DEFAULT_PREFERENCES.autosaveEnabled,
    autosaveDelayMs: normalizeAutosaveDelay(src.autosaveDelayMs),
    inlineAutocompleteEnabled:
      typeof src.inlineAutocompleteEnabled === "boolean"
        ? src.inlineAutocompleteEnabled
        : DEFAULT_PREFERENCES.inlineAutocompleteEnabled,
    inlineAutocompleteDelayMs: normalizeInlineDelay(src.inlineAutocompleteDelayMs),
    inlineAutocompleteModelId: inlineModel,
    ...(typeof src.coraChatModel === "string" && src.coraChatModel.trim()
      ? { coraChatModel: src.coraChatModel.trim() }
      : {}),
    keybindings: migratePinnedKeys(
      normalizeKeybindings(src.keybindings),
      opts.fromDisk === true && src.keybindingsPinsMigrated !== true,
    ),
    keybindingsPinsMigrated: true,
    closeTabsOnMiddleClick:
      typeof src.closeTabsOnMiddleClick === "boolean"
        ? src.closeTabsOnMiddleClick
        : DEFAULT_PREFERENCES.closeTabsOnMiddleClick,
    notificationChannels: normalizeNotificationChannels(
      src.notificationChannels,
      (src as Record<string, unknown>).notifications,
    ),
    notificationsDnd:
      typeof src.notificationsDnd === "boolean"
        ? src.notificationsDnd
        : DEFAULT_PREFERENCES.notificationsDnd,
    selectedWorkspaceIconOnly: src.selectedWorkspaceIconOnly === true,
    glassEffects:
      typeof src.glassEffects === "boolean"
        ? src.glassEffects
        : DEFAULT_PREFERENCES.glassEffects,
    glassVeil: normalizeGlassPct(src.glassVeil, DEFAULT_PREFERENCES.glassVeil),
    glassBlur: normalizeGlassPct(src.glassBlur, DEFAULT_PREFERENCES.glassBlur),
    glassRefraction: normalizeGlassPct(
      src.glassRefraction,
      DEFAULT_PREFERENCES.glassRefraction,
    ),
    glassChroma: normalizeGlassPct(src.glassChroma, DEFAULT_PREFERENCES.glassChroma),
    keepRunningInBackground:
      typeof src.keepRunningInBackground === "boolean"
        ? src.keepRunningInBackground
        : DEFAULT_PREFERENCES.keepRunningInBackground,
    piSessionProfileId: normalizePiSessionProfileId(src.piSessionProfileId),
    // Opt-in while experimental.
    structuredChat: src.structuredChat !== false,
    agentCliAutoUpdate:
      typeof src.agentCliAutoUpdate === "boolean"
        ? src.agentCliAutoUpdate
        : DEFAULT_PREFERENCES.agentCliAutoUpdate,
    // Opt-in: only a stored true draws with the graphics card on native Wayland.
    waylandHardwareAcceleration: src.waylandHardwareAcceleration === true,
    browserCpuHintDismissed: src.browserCpuHintDismissed === true,
    claudeFollowsActiveAccount:
      typeof src.claudeFollowsActiveAccount === "boolean"
        ? src.claudeFollowsActiveAccount
        : DEFAULT_PREFERENCES.claudeFollowsActiveAccount,
    claudeSkipAccountPrompt:
      typeof src.claudeSkipAccountPrompt === "boolean"
        ? src.claudeSkipAccountPrompt
        : DEFAULT_PREFERENCES.claudeSkipAccountPrompt,
    keepAwakeMode: normalizeKeepAwakeMode(src.keepAwakeMode),
    keepAwakeScreenOn:
      typeof src.keepAwakeScreenOn === "boolean"
        ? src.keepAwakeScreenOn
        : DEFAULT_PREFERENCES.keepAwakeScreenOn,
    keepAwakeLidClosed:
      typeof src.keepAwakeLidClosed === "boolean"
        ? src.keepAwakeLidClosed
        : DEFAULT_PREFERENCES.keepAwakeLidClosed,
    keepAgentsInYourChrome:
      typeof src.keepAgentsInYourChrome === "boolean"
        ? src.keepAgentsInYourChrome
        : DEFAULT_PREFERENCES.keepAgentsInYourChrome,
    chatVisualsNetwork: src.chatVisualsNetwork === "block" ? "block" : "allow",
    // A value counts only if the user chose it: see usageForecastChosen.
    usageForecast:
      src.usageForecastChosen === true && typeof src.usageForecast === "boolean"
        ? src.usageForecast
        : DEFAULT_PREFERENCES.usageForecast,
    ...(src.usageForecastChosen === true ? { usageForecastChosen: true } : {}),
    ...(src.usageForecastIdeas !== undefined
      ? { usageForecastIdeas: normalizeForecastIdeas(src.usageForecastIdeas) }
      : {}),
    autoOpenPreview:
      typeof src.autoOpenPreview === "boolean"
        ? src.autoOpenPreview
        : DEFAULT_PREFERENCES.autoOpenPreview,
    linkOpenTarget: (LINK_OPEN_TARGETS as readonly unknown[]).includes(src.linkOpenTarget)
      ? (src.linkOpenTarget as LinkOpenTarget)
      : DEFAULT_PREFERENCES.linkOpenTarget,
    browserDefaultZoom: normalizeBrowserDefaultZoom(src.browserDefaultZoom),
    browserZoomScope: normalizeBrowserZoomScope(src.browserZoomScope),
    terminalLinkMenu:
      typeof src.terminalLinkMenu === "boolean"
        ? src.terminalLinkMenu
        : DEFAULT_PREFERENCES.terminalLinkMenu,
    quickOpenAnywhere:
      typeof src.quickOpenAnywhere === "boolean"
        ? src.quickOpenAnywhere
        : DEFAULT_PREFERENCES.quickOpenAnywhere,
    rememberFileViews:
      typeof src.rememberFileViews === "boolean"
        ? src.rememberFileViews
        : DEFAULT_PREFERENCES.rememberFileViews,
    markupOpenMode: (MARKUP_OPEN_MODES as readonly unknown[]).includes(src.markupOpenMode)
      ? (src.markupOpenMode as MarkupOpenMode)
      : DEFAULT_PREFERENCES.markupOpenMode,
    markdownStyle: MARKDOWN_STYLES.find(style => style === src.markdownStyle) ?? DEFAULT_PREFERENCES.markdownStyle,
    readerBackground: READER_BACKGROUNDS.find(value => value === src.readerBackground) ?? DEFAULT_PREFERENCES.readerBackground,
    copyBranchSetupCommandByRepo: normalizeStringMap(
      src.copyBranchSetupCommandByRepo,
    ),
    quickCommands: normalizeQuickCommands(src.quickCommands),
    terminalRightClick: normalizeTerminalRightClick(src.terminalRightClick),
    agentWorktreesEnabled:
      typeof src.agentWorktreesEnabled === "boolean"
        ? src.agentWorktreesEnabled
        : DEFAULT_PREFERENCES.agentWorktreesEnabled,
    agentWorktreeLimit:
      typeof src.agentWorktreeLimit === "number" &&
      Number.isSafeInteger(src.agentWorktreeLimit) &&
      src.agentWorktreeLimit >= 0
        ? src.agentWorktreeLimit
        : DEFAULT_AGENT_WORKTREE_LIMIT,
    agentsMayRemoveUserWorktrees:
      typeof src.agentsMayRemoveUserWorktrees === "boolean"
        ? src.agentsMayRemoveUserWorktrees
        : DEFAULT_PREFERENCES.agentsMayRemoveUserWorktrees,
    // The replaced switches are not written back: an older Studio reads their
    // absence as its defaults, which ask first and report nothing on their own.
    agentProblemReports: normalizeAgentReportMode(
      src.agentProblemReports,
      (src as Record<string, unknown>).autoReportStudioIssues,
    ),
    worktreeAutoRemoveMerged:
      typeof src.worktreeAutoRemoveMerged === "boolean"
        ? src.worktreeAutoRemoveMerged
        : DEFAULT_PREFERENCES.worktreeAutoRemoveMerged,
    agentWorktreeRegenerableIgnoredByRepo: normalizeStringListMap(
      src.agentWorktreeRegenerableIgnoredByRepo,
    ),
    // Opt-in: relaunches only resume agent sessions when the user enabled the
    // Settings toggle. Absent/invalid values fall back to the default (off),
    // which preserves the fresh-shell behavior for existing preference files.
    restoreAgentSessions:
      typeof src.restoreAgentSessions === "boolean"
        ? src.restoreAgentSessions
        : DEFAULT_PREFERENCES.restoreAgentSessions,
    restoreTerminalOutput:
      typeof src.restoreTerminalOutput === "boolean"
        ? src.restoreTerminalOutput
        : DEFAULT_PREFERENCES.restoreTerminalOutput,
    // On unless the person switched it off: a missing or invalid value is on.
    catchUpPanel:
      typeof src.catchUpPanel === "boolean" ? src.catchUpPanel : DEFAULT_PREFERENCES.catchUpPanel,
    // Agent hibernation: one of the Settings presets (0 = off); anything else
    // falls back to the default.
    agentHibernationMinutes: normalizeAgentHibernationMinutes(src.agentHibernationMinutes),
    agentHibernationWorkspaces: normalizeAgentHibernationWorkspaces(src.agentHibernationWorkspaces),
    agentHibernationSoonerWhenLow:
      typeof src.agentHibernationSoonerWhenLow === "boolean"
        ? src.agentHibernationSoonerWhenLow
        : DEFAULT_PREFERENCES.agentHibernationSoonerWhenLow,
    // Opt-in: only a stored true types phone answers in without Send.
    relayPhoneAnswers: src.relayPhoneAnswers === true,
    relayAnswerAssistant:
      typeof src.relayAnswerAssistant === "string"
        ? src.relayAnswerAssistant.slice(0, RELAY_SENDER_MAX_CHARS)
        : DEFAULT_PREFERENCES.relayAnswerAssistant,
    // Opt-in: the phone Remote Access listener. Off for absent/invalid
    // values, so an existing preference file never turns a network listener
    // on by surprise.
    remoteAccessEnabled:
      typeof src.remoteAccessEnabled === "boolean"
        ? src.remoteAccessEnabled
        : DEFAULT_PREFERENCES.remoteAccessEnabled,
    // A value counts only if the user chose it: see machinesEnabledChosen.
    machinesEnabled:
      src.machinesEnabledChosen === true && typeof src.machinesEnabled === "boolean"
        ? src.machinesEnabled
        : DEFAULT_PREFERENCES.machinesEnabled,
    ...(src.machinesEnabledChosen === true ? { machinesEnabledChosen: true } : {}),
    // Background auto-fetch + teammate-push alerts. Absent keys resolve to the
    // defaults (on / 3 min / on) so existing preference files pick the
    // feature up on upgrade.
    gitAutoFetchEnabled:
      typeof src.gitAutoFetchEnabled === "boolean"
        ? src.gitAutoFetchEnabled
        : DEFAULT_PREFERENCES.gitAutoFetchEnabled,
    githubLiveEvents: src.githubLiveEventsChosen === true && src.githubLiveEvents === true,
    ...(src.githubLiveEventsChosen === true ? { githubLiveEventsChosen: true } : {}),
    gitAutoFetchIntervalMinutes: normalizeAutoFetchInterval(src.gitAutoFetchIntervalMinutes),
    notifyTeammatePushes:
      typeof src.notifyTeammatePushes === "boolean"
        ? src.notifyTeammatePushes
        : DEFAULT_PREFERENCES.notifyTeammatePushes,
    notifyPullRequests:
      typeof src.notifyPullRequests === "boolean"
        ? src.notifyPullRequests
        : DEFAULT_PREFERENCES.notifyPullRequests,
    notifyCiFailures:
      typeof src.notifyCiFailures === "boolean"
        ? src.notifyCiFailures
        : DEFAULT_PREFERENCES.notifyCiFailures,
    watchPullRequests:
      typeof src.watchPullRequests === "boolean"
        ? src.watchPullRequests
        : DEFAULT_PREFERENCES.watchPullRequests,
    pullRequestWatchOffRepos: normalizeRepositoryList(src.pullRequestWatchOffRepos),
    toastDurationMs: normalizeToastDuration(src.toastDurationMs),
    workspaceSwitchHudMs: normalizeWorkspaceSwitchHud(src.workspaceSwitchHudMs),
    sessionSearch: normalizeSessionSearchPreferences(src.sessionSearch),
  };
}

// owner/name entries, lowercase and unique; anything else is dropped.
function normalizeRepositoryList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const out = new Set<string>();
  for (const item of value) {
    const repository = normalizeRepository(item);
    if (repository) out.add(repository);
    if (out.size >= 200) break;
  }
  return [...out];
}

// Workspace-switch badge on-screen time: 0 (off) to 10s.
function normalizeWorkspaceSwitchHud(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return DEFAULT_WORKSPACE_SWITCH_HUD_MS;
  }
  return Math.max(0, Math.min(MAX_WORKSPACE_SWITCH_HUD_MS, Math.round(value)));
}

// Toast on-screen time: 0 (sticky) or 1s to 60s.
function normalizeToastDuration(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return DEFAULT_TOAST_DURATION_MS;
  }
  if (value <= 0) return 0;
  return Math.max(1_000, Math.min(60_000, Math.round(value)));
}

async function readFromDisk(): Promise<AppPreferences> {
  try {
    const raw = await fs.readFile(prefsPath(), "utf8");
    return normalize(JSON.parse(raw) as Partial<AppPreferences>, {
      fromDisk: true,
    });
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return { ...DEFAULT_PREFERENCES };
    }
    console.error("[preferences] failed to read, starting with defaults:", err);
    return { ...DEFAULT_PREFERENCES };
  }
}

async function writeToDisk(prefs: AppPreferences): Promise<void> {
  await writeFileAtomic(prefsPath(), JSON.stringify(prefs, null, 2));
}

let loading: Promise<AppPreferences> | null = null;

export async function loadPreferences(): Promise<AppPreferences> {
  if (cache) return cache;
  // One read for every early caller, and a value set while it was in flight
  // wins over what it read: a second read landing late would otherwise put
  // the old value back in the cache, and the next save would write it.
  loading ??= readFromDisk()
    .then((read) => {
      cache ??= read;
      return cache;
    })
    .finally(() => {
      loading = null;
    });
  return loading;
}

/** Settings, Accounts, "Continue Claude sessions after a switch": on unless
 * the person turned it off. Every launch path reads it here. */
export async function claudeSkipAccountPrompt(): Promise<boolean> {
  const preferences = await loadPreferences().catch(() => null);
  return preferences?.claudeSkipAccountPrompt !== false;
}

type PreferenceListener = (key: PrefKey, prefs: AppPreferences) => void;
const preferenceListeners = new Set<PreferenceListener>();

// Main-process reactions to a change, whichever path wrote it (the
// preferences:set IPC, the agent socket's app.prefs.set). Called once the
// cache holds the new value, before the disk write settles.
export function onPreferenceChange(listener: PreferenceListener): () => void {
  preferenceListeners.add(listener);
  return () => {
    preferenceListeners.delete(listener);
  };
}

export async function setPreference<K extends PrefKey>(
  key: K,
  value: AppPreferences[K],
): Promise<AppPreferences> {
  const current = await loadPreferences();
  const next = normalize({
    ...current,
    [key]: value,
    ...(key === "machinesEnabled" ? { machinesEnabledChosen: true } : {}),
    ...(key === "githubLiveEvents" ? { githubLiveEventsChosen: true } : {}),
    ...(key === "usageForecast" ? { usageForecastChosen: true } : {}),
  });
  cache = next;
  for (const listener of preferenceListeners) {
    try {
      listener(key, next);
    } catch (err) {
      console.error("[preferences] change listener failed:", err);
    }
  }
  // Dual-handle: the awaited `write` rejects to the IPC caller on disk
  // failure so the renderer knows the toggle never persisted, while `writing`
  // swallows the rejection so the queue chain survives for later saves.
  const write = writing.then(() => writeToDisk(next));
  writing = write.catch((err) => {
    console.error("[preferences] write failed:", err);
  });
  await write;
  return next;
}

export async function flushPreferences(): Promise<void> {
  await writing;
}

function readFromDiskSync(): AppPreferences {
  try {
    const raw = readRegularFileSync(prefsPath(), PREFS_SYNC_MAX_BYTES);
    return normalize(JSON.parse(raw) as Partial<AppPreferences>, {
      fromDisk: true,
    });
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return { ...DEFAULT_PREFERENCES };
    }
    console.error("[preferences] sync read failed, using defaults:", err);
    return { ...DEFAULT_PREFERENCES };
  }
}

// Synchronously read a single preference. Used before app.whenReady() to
// honour flags that must be known during process startup (e.g. whether to
// start the Remote Access relay). Falls back to the default for the key
// when the prefs file is absent (first launch) or unparseable.
export function getPreferenceSync<K extends PrefKey>(key: K): AppPreferences[K] {
  if (!syncCache) {
    syncCache = readFromDiskSync();
  }
  const value = syncCache[key];
  return value === undefined ? DEFAULT_PREFERENCES[key] : value;
}

// Synchronously read a single preference straight from disk, leaving the
// getPreferenceSync cache alone: for the startup switches, which run before
// the Codara home's legacy migration and so must not pin what later reads see.
export function readPreferenceFromDiskSync<K extends PrefKey>(key: K): AppPreferences[K] {
  const value = readFromDiskSync()[key];
  return value === undefined ? DEFAULT_PREFERENCES[key] : value;
}

// Synchronously read a single preference from the LIVE async cache, the same
// `cache` that loadPreferences() fills and setPreference() updates on every
// toggle. Unlike getPreferenceSync (whose separate syncCache never invalidates
// after the first read), this reflects in-session changes immediately. Returns
// the default when the cache hasn't been warmed yet (call loadPreferences()
// during boot to warm it) so callers always get a sensible value.
export function getPreferenceCached<K extends PrefKey>(key: K): AppPreferences[K] {
  if (!cache) return DEFAULT_PREFERENCES[key];
  const value = cache[key];
  return value === undefined ? DEFAULT_PREFERENCES[key] : value;
}

// Which browser tabs may sleep, and the words the tabs view uses for them.
// Dependency-free so scripts/test-browser-pane.cjs bundles this file as is.
//
// A sleeping tab has no page process: its webview is removed and comes back
// with the same history and scroll position when the tab is shown again or an
// agent calls it. The page's own state is lost, so a tab someone is using
// never sleeps. A logged-out tab would lose its temporary session too.

export const AUTO_SLEEP_AFTER_MS = 30 * 60_000;

// An agent that acted this recently is still using the tab.
export const AGENT_ACTIVE_MS = 10 * 60_000;

export type SleepBlocker = "visible" | "isolated" | "recording" | "agent" | "media" | "edited" | "download" | "dialog" | "devtools";

export interface SleepCandidate {
  id: string;
  asleep: boolean;
  visible: boolean;
  /** When the tab left the screen, opened or finished playing or recording. */
  lastSeenAt: number;
  isolated: boolean;
  recording: boolean;
  playing: boolean;
  edited: boolean;
  downloading: boolean;
  /** A page dialog waits for an answer. */
  dialog: boolean;
  /** Its developer tools are open. */
  devTools: boolean;
  /** When an agent last acted on the tab, or null. */
  agentActiveAt: number | null;
}

export function sleepBlocker(tab: SleepCandidate, now: number): SleepBlocker | null {
  if (tab.visible) return "visible";
  if (tab.recording) return "recording";
  if (tab.playing) return "media";
  if (tab.edited) return "edited";
  if (tab.downloading) return "download";
  if (tab.dialog) return "dialog";
  if (tab.devTools) return "devtools";
  if (tab.agentActiveAt !== null && now - tab.agentActiveAt < AGENT_ACTIVE_MS) return "agent";
  if (tab.isolated) return "isolated";
  return null;
}

/**
 * Whether Chromium may slow the tab once it is hidden: timers run once a
 * second and nothing is drawn. Its messages still arrive, so hot reload works.
 */
export function mayThrottle(tab: SleepCandidate, now: number): boolean {
  if (tab.recording || tab.playing || tab.devTools) return false;
  return tab.agentActiveAt === null || now - tab.agentActiveAt >= AGENT_ACTIVE_MS;
}

/**
 * When a hidden tab next needs a look: an agent's hold on it ends, or it is
 * due to sleep. Anything else that changes the answer arrives as an event.
 */
export function nextCheckAt(tab: SleepCandidate, now: number, afterMs: number): number | null {
  if (tab.asleep) return null;
  const agentEnds = tab.agentActiveAt === null ? 0 : tab.agentActiveAt + AGENT_ACTIVE_MS;
  if (agentEnds > now) return agentEnds;
  if (!afterMs || sleepBlocker(tab, now)) return null;
  return Math.max(now, Math.max(tab.lastSeenAt, tab.agentActiveAt ?? 0) + afterMs);
}

export function sleepBlockerText(blocker: SleepBlocker): string {
  switch (blocker) {
    case "visible":
      return "This tab is on screen";
    case "recording":
      return "This tab is recording";
    case "media":
      return "This tab is playing media";
    case "edited":
      return "This page may have unsaved edits";
    case "download":
      return "This tab is downloading a file";
    case "dialog":
      return "This page is waiting for an answer";
    case "devtools":
      return "This tab's developer tools are open";
    case "agent":
      return "An agent used this tab recently";
    case "isolated":
      return "A logged-out tab would lose its session";
  }
}

/** The awake tabs auto-sleep puts to sleep now. */
export function tabsToAutoSleep(
  tabs: readonly SleepCandidate[],
  now: number,
  options: { enabled: boolean; afterMs?: number },
): string[] {
  if (!options.enabled) return [];
  const afterMs = options.afterMs ?? AUTO_SLEEP_AFTER_MS;
  return tabs
    .filter((tab) => {
      const lastUse = Math.max(tab.lastSeenAt, tab.agentActiveAt ?? 0);
      return !tab.asleep && now - lastUse >= afterMs && sleepBlocker(tab, now) === null;
    })
    .map((tab) => tab.id);
}

export function formatMemory(bytes: number | null | undefined): string {
  if (bytes === null || bytes === undefined || !Number.isFinite(bytes)) return "";
  const mb = bytes / (1024 * 1024);
  if (mb >= 1024) return `${(mb / 1024).toFixed(1)} GB`;
  return `${Math.max(0, Math.round(mb))} MB`;
}

export function formatAsleepFor(ms: number): string {
  const minutes = Math.floor(Math.max(0, ms) / 60_000);
  if (minutes < 1) return "asleep";
  if (minutes < 60) return `asleep ${minutes} min`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `asleep ${hours} h`;
  return `asleep ${Math.floor(hours / 24)} d`;
}

// Full screen fills the Codara window first; F11 there takes the whole
// display. Esc, the button and F11 on the whole display all leave.
export type FullScreenMode = "off" | "window" | "display";

export function nextFullScreenMode(mode: FullScreenMode, input: "F11" | "Escape" | "button"): FullScreenMode {
  if (input === "Escape") return "off";
  if (input === "button") return mode === "off" ? "window" : "off";
  if (mode === "off") return "window";
  if (mode === "window") return "display";
  return "off";
}

/** "localhost:5173/dashboard" for the second line of a tab row. */
export function shortUrl(url: string): string {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return url;
    const path = parsed.pathname === "/" ? "" : parsed.pathname;
    return `${parsed.host}${path}`;
  } catch {
    return url;
  }
}

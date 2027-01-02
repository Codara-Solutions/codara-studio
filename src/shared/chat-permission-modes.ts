import type { ChatPermissionMode } from "./chat-engine";

// The permission modes of the agents that have a fixed list. Main offers them in
// a running chat, and the home page before one has started. Oh My Pi and
// Antigravity name theirs only once they run.

export const CLAUDE_PERMISSION_MODES: ChatPermissionMode[] = [
  { id: "default", label: "Ask first", description: "Asks before it changes files or runs commands." },
  { id: "acceptEdits", label: "Accept edits", description: "Changes files without asking. Still asks before most commands." },
  { id: "plan", label: "Plan", description: "Reads and plans. Changes nothing until you approve the plan." },
  { id: "auto", label: "Auto", description: "Claude checks each action itself and asks only when one looks risky." },
  { id: "dontAsk", label: "Don't ask", description: "Refuses whatever your settings do not already allow." },
  { id: "bypassPermissions", label: "Bypass permissions", description: "Does everything without asking.", dangerous: true },
];

/**
 * The mode a new Claude chat starts in when the user chose none: the one of
 * their own Claude settings, else Auto where the model has it.
 */
export function claudeStartMode(autoMode: boolean, own?: string): string {
  return own ?? (autoMode ? "auto" : "default");
}

export const CODEX_PERMISSION_MODES: ChatPermissionMode[] = [
  { id: "read-only", label: "Read only", description: "Asks before it edits files or uses the internet." },
  { id: "auto", label: "Default", description: "Works in the project. Asks before anything outside it." },
  { id: "auto-review", label: "Approve for me", description: "Like Default, but Codex reviews its own requests and asks only when unsure." },
  { id: "plan", label: "Plan", description: "Explores and proposes a plan before it changes anything." },
  { id: "full-access", label: "Full access", description: "Edits any file and uses the internet without asking.", dangerous: true },
];

export const GROK_PERMISSION_MODES: ChatPermissionMode[] = [
  { id: "default", label: "Ask", description: "Grok asks before it runs commands or edits files.", isDefault: true },
  { id: "plan", label: "Plan", description: "Grok reads and plans, and changes nothing until you accept the plan." },
  { id: "always-approve", label: "Always approve", description: "Grok runs commands and edits files without asking.", dangerous: true },
];

/**
 * Antigravity names its other modes itself. Its CLI has this one only as a
 * flag for the whole process, so in Chat Studio answers its requests instead.
 */
export const ANTIGRAVITY_BYPASS_MODE: ChatPermissionMode = {
  id: "bypassPermissions", label: "Bypass permissions", description: "Does everything without asking.", dangerous: true,
};

export const PI_PERMISSION_MODES: ChatPermissionMode[] = [
  { id: "full", label: "Full access", description: "Pi runs commands and edits files without asking, as it does in a terminal.", dangerous: true, isDefault: true },
  { id: "edits", label: "Accept edits", description: "Pi edits files freely and asks before anything else that changes something." },
  { id: "ask", label: "Ask", description: "Pi asks before it runs commands or edits files." },
];

/** Claude calls its first model "Default (recommended)" and names a family without its version; the description has both. */
export function claudeModelLabel(label: string, description = ""): string {
  const current = /\(currently ([^)]+)\)/.exec(description)?.[1];
  if (current && /^default\b/i.test(label)) return current;
  const version = /^([A-Z][a-z]+) [\d.]+(?= ·)/.exec(description);
  return version?.[1] === label ? version[0] : label;
}

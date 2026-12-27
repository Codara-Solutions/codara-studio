import { isSafeSessionId } from "@shared/session-search";

// Server-owned remote terminal launch profiles. Kept in a tiny leaf module so
// studio-terminal-share.ts can validate renderer inventory profiles without
// pulling rpc.ts or terminal-launch.ts into the eager main process bundle.
export type RemoteTerminalProfile =
  | "shell"
  | "claude"
  | "codex"
  | "grok"
  | "omp"
  | "pi"
  | "antigravity";

const REMOTE_TERMINAL_PROFILES: readonly string[] = [
  "shell",
  "claude",
  "codex",
  "grok",
  "omp",
  "pi",
  "antigravity",
] satisfies readonly RemoteTerminalProfile[];

export function isRemoteTerminalProfile(value: unknown): value is RemoteTerminalProfile {
  return typeof value === "string" && REMOTE_TERMINAL_PROFILES.includes(value);
}

/** `continue` is Codara's word for agy's latest conversation, never a session a phone may name. */
export function isRemotelyResumable(profile: RemoteTerminalProfile | undefined, sessionId: unknown): sessionId is string {
  if (!profile || profile === "shell" || !isSafeSessionId(sessionId)) return false;
  return !(profile === "antigravity" && sessionId === "continue");
}

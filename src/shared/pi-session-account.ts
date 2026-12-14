import type { PiSubscriptionProfileConnection } from "./types";

export const PI_PROVIDERS_ONLY = "personal";

/** A pinned profile already supplies --model and limits provider cycling. */
export function piSessionModelRefusal(id: string | null | undefined): string | null {
  return id && id !== PI_PROVIDERS_ONLY ? "Omit model for a Pi session with a pinned Studio account." : null;
}

export function normalizePiSessionProfileId(value: unknown): string {
  return typeof value === "string" && (value === PI_PROVIDERS_ONLY || /^[a-f0-9-]{36}$/.test(value))
    ? value : "";
}

// Main independently verifies the managed login's identity and expiry at launch.
export function piSessionAccountAvailable(
  profile: Pick<PiSubscriptionProfileConnection, "provider" | "connected" | "expired" | "canRefresh" | "coraHalf" |
    "builtIn" | "cliProfileId" | "terminal">,
): boolean {
  if (profile.provider === "anthropic") {
    return (profile.coraHalf === "own" || profile.coraHalf === "linked") &&
      profile.connected && (!profile.expired || profile.canRefresh);
  }
  if (profile.provider !== "openai-codex" && profile.provider !== "xai") return false;
  if (profile.coraHalf === "none") {
    return !!profile.cliProfileId && profile.cliProfileId !== "personal" && !profile.builtIn &&
      !!profile.terminal?.connected && !profile.terminal.expired;
  }
  return profile.connected && (!profile.expired || profile.canRefresh);
}

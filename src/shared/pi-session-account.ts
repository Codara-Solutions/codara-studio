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

// Only an existing Pi grant may be selected. A terminal-only login, an
// expired one-time copy or a Google CLI credential is never a Pi grant.
export function piSessionAccountAvailable(
  profile: Pick<PiSubscriptionProfileConnection, "provider" | "connected" | "expired" | "canRefresh" | "coraHalf">,
): boolean {
  return (profile.provider === "openai-codex" || profile.provider === "xai") &&
    profile.coraHalf !== "none" && profile.connected && (!profile.expired || profile.canRefresh);
}

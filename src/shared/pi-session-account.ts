import type { PiSubscriptionProfileConnection } from "./types";

// Only an existing Pi grant may be selected. A terminal-only login, an
// expired one-time copy or a Google CLI credential is never a Pi grant.
export function piSessionAccountAvailable(
  profile: Pick<PiSubscriptionProfileConnection, "provider" | "connected" | "expired" | "canRefresh" | "coraHalf">,
): boolean {
  return (profile.provider === "openai-codex" || profile.provider === "xai") &&
    profile.coraHalf !== "none" && profile.connected && (!profile.expired || profile.canRefresh);
}

import type { PiSubscriptionProfileConnection } from "./types";

/** Why new sessions cannot use this account, or null when they can. */
export function accountBlocked(profile: PiSubscriptionProfileConnection, cliLabel: string): string | null {
  if (profile.builtIn === true) {
    const { terminal } = profile;
    const usable = Boolean(terminal?.connected) && !(terminal?.expired && !terminal.canRefresh);
    return usable ? null : `Your ${cliLabel} login is signed out`;
  }
  const signedIn = profile.coraHalf !== "none" && profile.connected && !(profile.expired && !profile.canRefresh);
  if (!signedIn || profile.error) return "Needs a new sign-in. Reconnect it in Accounts.";
  return profile.cliProfileId ? null : `Share it with ${cliLabel} in Accounts first`;
}

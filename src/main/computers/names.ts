import { hostname } from "node:os";

/** Names come from other computers: no control or direction characters, and short. */
export function cleanName(value: unknown, fallback = "Computer"): string {
  const name = typeof value === "string" ? value.replace(/\s+/g, " ").replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, "").trim().slice(0, 80) : "";
  return name || fallback;
}

/** What this computer calls itself to another. */
export const ownName = (): string => cleanName(hostname().replace(/\.(?:local|lan|home)$/i, ""));

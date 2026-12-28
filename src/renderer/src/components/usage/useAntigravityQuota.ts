import { useSyncExternalStore } from "react";
import type { AntigravityAccount, AntigravityQuota } from "@shared/antigravity-account";
import { RESET_REREAD_GRACE_MS } from "../usage-reset-timer";

const POLL_MS = 5 * 60_000;
const RETRY_MS = 60_000;

/** An account as shown. `staleSince` is set when the last limits read failed
 * and the quotas are still those of the good read at that time. */
export type ShownAntigravityAccount = AntigravityAccount & { staleSince?: number };

let account: ShownAntigravityAccount | null = null;
let lastGood: { email: string; quotas: AntigravityQuota[]; at: number } | null = null;
let pending: Promise<AntigravityAccount> | null = null;
let timer: number | undefined;
const listeners = new Set<() => void>();

/** Keeps the last good quotas through a failed limits read, only for the same
 * known login and only until each window resets. */
function settle(value: AntigravityAccount, now: number): ShownAntigravityAccount {
  if (value.state === "unknown") return value;
  if (value.state !== "signed-in" || !value.email) {
    lastGood = null;
    return value;
  }
  if (value.quotas.length > 0) {
    lastGood = { email: value.email, quotas: value.quotas, at: now };
    return value;
  }
  if (lastGood?.email !== value.email) lastGood = null;
  const quotas = lastGood?.quotas.filter(({ resetAt }) => resetAt !== undefined && resetAt > now) ?? [];
  return lastGood && quotas.length > 0 ? { ...value, quotas, staleSince: lastGood.at } : value;
}

function nextRead(value: AntigravityAccount, now: number): number {
  if (value.state === "unknown") return RETRY_MS;
  if (value.state !== "signed-in") return POLL_MS;
  // The login answered but its limits did not.
  if (value.quotas.length === 0) return RETRY_MS;
  // Ignore past resets even when the CLI is late to roll a window over.
  let soonest = Infinity;
  for (const { resetAt } of value.quotas) {
    if (resetAt && resetAt > now) soonest = Math.min(soonest, resetAt - now);
  }
  return soonest <= POLL_MS ? soonest + RESET_REREAD_GRACE_MS : POLL_MS;
}

/** Antigravity also sells Claude and GPT models with limits of their own.
 * Codara shows only the Gemini ones, everywhere. */
function geminiOnly(value: AntigravityAccount): AntigravityAccount {
  return value.state === "signed-in"
    ? { ...value, quotas: value.quotas.filter(({ group }) => /\bgemini\b/i.test(group)) }
    : value;
}

// Accounts also calls this after a login change. A probe that started before
// the switch must never restore the previous account's limits.
export async function readAntigravityQuota(): Promise<AntigravityAccount> {
  window.clearTimeout(timer);
  const read = window.spark.antigravity.account().then(geminiOnly).catch((): AntigravityAccount => ({ state: "unknown" }));
  pending = read;
  const value = await read;
  if (pending === read) {
    pending = null;
    account = settle(value, Date.now());
    if (listeners.size) timer = window.setTimeout(refresh, nextRead(value, Date.now()));
    for (const notify of listeners) notify();
  }
  return value;
}

function refresh(): void {
  if (!pending) void readAntigravityQuota();
}

function subscribe(notify: () => void) {
  listeners.add(notify);
  if (listeners.size === 1) refresh();
  return () => {
    listeners.delete(notify);
    if (listeners.size === 0) window.clearTimeout(timer);
  };
}

/** The status bar and Usage page share a single read and reset timer. */
export function useAntigravityQuota() {
  return { account: useSyncExternalStore(subscribe, () => account), refresh };
}

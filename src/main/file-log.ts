// Tiny persistent main-process logger for lifecycle/recovery diagnostics.
//
// Packaged builds have no visible main-process console, and the dev console
// scrolls away — so when the app "dies after sleep" or a session restore
// silently downgrades, there is no evidence trail to debug from. Events worth
// keeping (suspend/resume, renderer recovery, boot watchdog, restore decisions)
// go through logMain() and land in <codaraHome>/logs/main.log with timestamps.
//
// Deliberately minimal: fire-and-forget, append-only, serialized through one
// promise chain, size-capped with a single .1 rotation. Never throws.

import { appendFileSync, promises as fs } from "node:fs";
import { join } from "node:path";
import { codaraHome } from "./codara-home";
import { recordBreadcrumb } from "./diagnostics/breadcrumbs";

const MAX_LOG_BYTES = 1_000_000;

let chain: Promise<void> = Promise.resolve();
let dirEnsured = false;

function logPath(): string {
  return join(codaraHome(), "logs", "main.log");
}

export function mainLogPath(): string {
  return logPath();
}

/**
 * Appends at once, outside the chain, for the last steps of a quit: after
 * them Node is torn down and a queued write never lands. No rotation.
 */
export function logMainSync(category: string, message: string): void {
  try {
    appendFileSync(logPath(), `${new Date().toISOString()} [${category}] ${message}\n`, "utf8");
  } catch {
    /* best-effort, like logMain */
  }
}

/** Resolves once every line logged so far is on disk (or failed to land). */
export function flushMainLog(): Promise<void> {
  return chain;
}

export function logMain(category: string, message: string): void {
  const line = `${new Date().toISOString()} [${category}] ${message}\n`;
  // Every logged event is notable by definition; the black box keeps the
  // last ones for freeze records and the diagnostics export.
  recordBreadcrumb(category, message);
  // Mirror to the console so dev runs still see everything in one place.
  console.log(`[${category}] ${message}`);
  chain = chain
    .then(async () => {
      const path = logPath();
      if (!dirEnsured) {
        await fs.mkdir(join(codaraHome(), "logs"), { recursive: true });
        dirEnsured = true;
      }
      try {
        const stat = await fs.stat(path).catch(() => null);
        if (stat && stat.size > MAX_LOG_BYTES) {
          await fs.rename(path, `${path}.1`).catch(() => undefined);
        }
      } catch {
        /* rotation is best-effort */
      }
      await fs.appendFile(path, line, "utf8");
    })
    .catch(() => undefined);
}

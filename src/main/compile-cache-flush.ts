// After first paint, in boot.js. Kept apart from compile-cache.ts, which the
// thin entry (compile-cache-entry.ts) bundles: a module both bundles import
// would become a shared chunk loaded ahead of the cache.

import { readdirSync, rmSync } from "node:fs";
import * as nodeModule from "node:module";
import { basename, dirname, join } from "node:path";

const VERSION_FOLDER = /^(electron|node)-[A-Za-z0-9._-]+$/;

/** Removes the caches other Electron versions left; they are never read again. */
export function pruneOtherCompileCaches(root: string, keep: string): string[] {
  const removed: string[] = [];
  let names: string[];
  try {
    names = readdirSync(root);
  } catch {
    return removed;
  }
  for (const name of names) {
    if (name === keep || !VERSION_FOLDER.test(name)) continue;
    try {
      rmSync(join(root, name), { recursive: true, force: true });
      removed.push(name);
    } catch {
      /* in use or already gone: the next start tries again */
    }
  }
  return removed;
}

type CompileCacheModule = {
  flushCompileCache?: () => void;
  getCompileCacheDir?: () => string | undefined;
};

/**
 * Writes what V8 compiled so far (Node only writes it at exit otherwise, and
 * a crash or a forced quit loses it), then drops the caches of other Electron
 * versions next to this one.
 */
export function afterFirstPaintCompileCache(): void {
  const cache = nodeModule as CompileCacheModule;
  const dir = cache.getCompileCacheDir?.();
  if (!dir) return;
  try {
    cache.flushCompileCache?.();
  } catch {
    /* best effort */
  }
  // Node adds its own subfolder (Node version, arch, user) under the
  // electron-<version> folder compile-cache.ts passed it.
  const versionDir = VERSION_FOLDER.test(basename(dir)) ? dir : dirname(dir);
  if (VERSION_FOLDER.test(basename(versionDir))) pruneOtherCompileCaches(dirname(versionDir), basename(versionDir));
}

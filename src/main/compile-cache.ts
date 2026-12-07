// V8's compile cache for main (compile-cache-entry.ts turns it on before
// boot.js loads). The cache holds code main runs, so it lives only in a folder this user
// owns and nobody else can write to. With no such folder the cache stays off:
// never a shared temporary folder, where another account could plant code.

import { chmodSync, lstatSync, mkdirSync } from "node:fs";
import * as nodeModule from "node:module";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";

function isSameOrInside(candidate: string, root: string): boolean {
  const rel = relative(resolve(root), resolve(candidate));
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

/**
 * The OS cache folder for V8's compile cache (one subfolder per Electron
 * version is added by enableMainCompileCache). Kept outside codaraHome() so
 * enabling the cache before boot can never create the Codara home ahead of
 * ensureCodaraHomeSync()'s legacy migration; null when it would land there or
 * the cache is switched off.
 */
export function resolveCompileCacheDir(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  home: string = homedir(),
): string | null {
  if (env.CODARA_COMPILE_CACHE === "0") return null;
  let dir: string;
  if (platform === "darwin") {
    dir = join(home, "Library", "Caches", "codara-studio", "v8-compile-cache");
  } else if (platform === "win32") {
    const base = env.LOCALAPPDATA?.trim() || join(home, "AppData", "Local");
    dir = join(base, "codara-studio", "Cache", "v8-compile-cache");
  } else {
    const xdg = env.XDG_CACHE_HOME?.trim();
    dir = join(xdg && isAbsolute(xdg) ? xdg : join(home, ".cache"), "codara-studio", "v8-compile-cache");
  }
  const codaraRoots = [
    join(home, ".codarastudio"),
    env.CODARA_HOME_DIR?.trim(),
    env.SPARK_HOME_DIR?.trim(),
    env.SPARK_USER_DATA_DIR?.trim(),
  ].filter((value): value is string => Boolean(value));
  if (codaraRoots.some((root) => isSameOrInside(dir, root))) return null;
  return dir;
}

/**
 * Creates the folder (mode 0700) and checks it is a real folder (not a link)
 * this user owns; one of ours that others could write to is made 0700 again.
 * Windows has no such mode bits; its per-user AppData folder is private.
 */
export function privateCacheDir(dir: string, platform: NodeJS.Platform = process.platform): boolean {
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const stat = lstatSync(dir);
    if (!stat.isDirectory()) return false;
    if (platform === "win32") return true;
    const uid = process.getuid?.();
    if (uid !== undefined && stat.uid !== uid) return false;
    if ((stat.mode & 0o077) !== 0) {
      chmodSync(dir, 0o700);
      if ((lstatSync(dir).mode & 0o077) !== 0) return false;
    }
    return true;
  } catch {
    return false;
  }
}

/** The subfolder for this Electron (or plain Node) build. */
export function compileCacheVersion(versions: NodeJS.ProcessVersions = process.versions): string {
  const name = versions.electron ? `electron-${versions.electron}` : `node-${versions.node}`;
  return name.replace(/[^A-Za-z0-9._-]/g, "_");
}

type CompileCacheModule = {
  enableCompileCache?: (cacheDir: string) => { status?: number; directory?: string } | undefined;
  getCompileCacheDir?: () => string | undefined;
};

/** Turns the cache on. Returns the folder in use, or null when it stays off. */
export function enableMainCompileCache(env: NodeJS.ProcessEnv = process.env): string | null {
  const root = resolveCompileCacheDir(env);
  if (!root) return null;
  const enable = (nodeModule as CompileCacheModule).enableCompileCache;
  if (typeof enable !== "function") return null;
  const dir = join(root, compileCacheVersion());
  if (!privateCacheDir(root) || !privateCacheDir(dir)) return null;
  try {
    enable(dir);
    return (nodeModule as CompileCacheModule).getCompileCacheDir?.() ? dir : null;
  } catch {
    // Best effort: a cache that cannot open never blocks the start.
    return null;
  }
}

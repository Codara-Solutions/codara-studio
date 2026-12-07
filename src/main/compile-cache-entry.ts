import * as nodeModule from "node:module";
import { homedir, tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";

function isSameOrInside(candidate: string, root: string): boolean {
  const rel = relative(resolve(root), resolve(candidate));
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

/**
 * OS-scoped directory for Node's V8 compile cache. Kept strictly outside
 * codaraHome() so enabling the cache before main boot can never create the
 * Codara home directory ahead of ensureCodaraHomeSync()'s legacy migration.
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
    const base = xdg || join(home, ".cache") || tmpdir();
    dir = join(base, "codara-studio", "v8-compile-cache");
  }
  const codaraRoots = [
    join(home, ".codarastudio"),
    env.CODARA_HOME_DIR?.trim(),
    env.SPARK_HOME_DIR?.trim(),
    env.SPARK_USER_DATA_DIR?.trim(),
  ].filter((value): value is string => Boolean(value));
  for (const root of codaraRoots) {
    if (isSameOrInside(dir, root)) {
      return join(tmpdir(), "codara-studio-v8-compile-cache");
    }
  }
  return dir;
}

export function enableMainCompileCache(): void {
  const dir = resolveCompileCacheDir();
  if (!dir) return;
  const enable = (nodeModule as { enableCompileCache?: (cacheDir: string) => unknown }).enableCompileCache;
  if (typeof enable !== "function") return;
  try {
    enable(dir);
  } catch {
    // Best-effort startup speedup; never block boot if the cache dir is read-only.
  }
}

enableMainCompileCache();
// Indirect path keeps Rollup from merging boot.js back into index.js so the
// compile cache above is active before V8 compiles the main bundle.
const mainBootModule = "./boot.js";
require(mainBootModule);

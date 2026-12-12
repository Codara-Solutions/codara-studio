// The folders opened in the Explorer, per workspace folder, kept across a
// restart. Renderer-local presentation state, so it lives in localStorage
// beside the attached folders' heights (`spark.explorer.externalFolderHeights`)
// and each workspace's tab layout. Bounded on both axes: the folders touched
// least recently go first, and so do the workspace folders.

export const OPEN_FOLDERS_KEY = "spark.explorer.openFolders";
export const MAX_ROOTS = 40;
export const MAX_FOLDERS_PER_ROOT = 200;

export type OpenFolderStorage = Pick<Storage, "getItem" | "setItem">;

export interface OpenFolders {
  /** The folders remembered open under `root`, or undefined before any choice. */
  get(root: string): ReadonlySet<string> | undefined;
  set(root: string, path: string, open: boolean): void;
  /** Drops folders that no longer exist; saves only when one was remembered. */
  forget(root: string, paths: Iterable<string>): void;
}

export function readOpenFolders(storage: OpenFolderStorage | null): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>();
  let parsed: unknown = null;
  try {
    parsed = JSON.parse(storage?.getItem(OPEN_FOLDERS_KEY) ?? "null");
  } catch {
    return out;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return out;
  for (const [root, list] of Object.entries(parsed)) {
    if (!Array.isArray(list)) continue;
    const paths = list.filter((path): path is string => typeof path === "string" && path.length > 0);
    if (paths.length > 0) out.set(root, new Set(paths.slice(-MAX_FOLDERS_PER_ROOT)));
  }
  while (out.size > MAX_ROOTS) out.delete(out.keys().next().value as string);
  return out;
}

export function createOpenFolders(storage: () => OpenFolderStorage | null): OpenFolders {
  let roots: Map<string, Set<string>> | null = null;
  const all = () => (roots ??= readOpenFolders(storage()));

  const save = () => {
    const out: Record<string, string[]> = {};
    for (const [root, paths] of all()) if (paths.size > 0) out[root] = Array.from(paths);
    try {
      storage()?.setItem(OPEN_FOLDERS_KEY, JSON.stringify(out));
    } catch {
      // Storage may be full or unavailable; the folders then fold on restart.
    }
  };

  return {
    get: (root) => all().get(root),
    set(root, path, open) {
      // The root itself is always shown open and never read back.
      if (path === root) return;
      const map = all();
      const paths = map.get(root) ?? new Set<string>();
      // Re-inserting moves the root and the folder to the newest end.
      map.delete(root);
      map.set(root, paths);
      paths.delete(path);
      if (open) paths.add(path);
      while (paths.size > MAX_FOLDERS_PER_ROOT) paths.delete(paths.values().next().value as string);
      while (map.size > MAX_ROOTS) map.delete(map.keys().next().value as string);
      save();
    },
    forget(root, gone) {
      const paths = all().get(root);
      if (!paths) return;
      let changed = false;
      for (const path of gone) if (paths.delete(path)) changed = true;
      if (changed) save();
    },
  };
}

export const explorerOpenFolders = createOpenFolders(() => {
  try {
    return localStorage;
  } catch {
    return null;
  }
});

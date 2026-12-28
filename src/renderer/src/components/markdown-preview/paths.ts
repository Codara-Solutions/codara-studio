// Path arithmetic for the pictures of a Markdown preview. The renderer has no
// node:path, so these helpers are lexical and work on POSIX and Windows paths
// alike (separators are normalized to "/").

function normalizeSlashes(p: string): string {
  return p.replace(/\\/g, "/");
}

const WINDOWS_DRIVE = /^[a-zA-Z]:\//;

export function isAbsoluteFsPath(p: string): boolean {
  const n = normalizeSlashes(p);
  return n.startsWith("/") || WINDOWS_DRIVE.test(n);
}

export function dirnameOf(p: string): string {
  const n = normalizeSlashes(p);
  const slash = n.lastIndexOf("/");
  if (slash < 0) return "";
  if (slash === 0) return "/";
  if (slash === 2 && WINDOWS_DRIVE.test(n)) return n.slice(0, 3);
  return n.slice(0, slash);
}

// Collapses "." and ".." segments of an absolute path. A ".." above the root
// stays at the root, as the OS would resolve it.
function normalizeAbsolute(p: string): string {
  const n = normalizeSlashes(p);
  const drive = WINDOWS_DRIVE.test(n) ? n.slice(0, 2) : "";
  const rest = drive ? n.slice(2) : n;
  const out: string[] = [];
  for (const seg of rest.split("/")) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") out.pop();
    else out.push(seg);
  }
  return `${drive}/${out.join("/")}`;
}

export function resolveFrom(baseDir: string, ref: string): string {
  const n = normalizeSlashes(ref);
  if (isAbsoluteFsPath(n)) return normalizeAbsolute(n);
  return normalizeAbsolute(`${normalizeSlashes(baseDir)}/${n}`);
}

function comparable(p: string): string {
  const n = normalizeAbsolute(p);
  // Windows paths compare without case, like the file system does.
  return WINDOWS_DRIVE.test(n) ? n.toLowerCase() : n;
}

function isInsideDir(root: string, target: string): boolean {
  const r = comparable(root).replace(/\/+$/, "");
  const t = comparable(target);
  return t === r || t.startsWith(`${r}/`) || r === "";
}

// Where a document's local pictures may be: its own folder and the workspace it
// is in. A file outside every workspace shows them from its own folder only.
export function allowedRootsFor(path: string, workspaceRoots: readonly string[]): string[] {
  if (!isAbsoluteFsPath(path)) return [];
  const roots = [dirnameOf(path)];
  const workspace = workspaceRoots
    .filter((root) => isAbsoluteFsPath(root) && isInsideDir(root, path))
    .sort((a, b) => b.length - a.length)[0];
  if (workspace) roots.push(workspace);
  return roots;
}

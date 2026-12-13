import { constants, promises as fs } from "node:fs";
import path from "node:path";
import { previewKindForPath, sniffPreviewContent } from "@shared/preview-kind";
import { resultPath, type ResultFile } from "@shared/session-results";
import { checkOpenFile } from "./open-file";
import { isSecretFileOnDisk } from "./secret-file-check";

export function inside(root: string, target: string): boolean {
  const rel = path.relative(root, target);
  return rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel);
}

export function localFolder(folder: unknown): folder is string {
  return typeof folder === "string" && path.isAbsolute(folder) && !/^[/\\]{2}/.test(folder);
}

/** Only main supplies roots. A transcript can name a file and the renderer
 * can narrow its base to a subfolder, but neither can authorize a directory. */
export async function sessionResultFile(
  root: string, cwd: unknown, name: unknown, preview: boolean, assertReadable: (file: string) => Promise<void>,
  pane?: { root: string; cwd: string },
): Promise<ResultFile | null> {
  if (typeof name !== "string" || !resultPath(name) || !localFolder(root)) return null;
  const requested = cwd ?? root;
  if (!localFolder(requested) || !inside(root, requested) && !(pane && inside(pane.root, requested)) ||
      path.sep === "/" && (name.includes("\\") || /^[a-z]:/i.test(name))) return null;
  const base = pane && path.resolve(requested) === path.resolve(root) ? pane.cwd : requested;
  const target = path.resolve(base, name);
  const scope = inside(root, target) ? root : pane?.root;
  if (!localFolder(scope) || !inside(scope, target)) return null;
  try {
    const [folder, real] = await Promise.all([fs.realpath(scope), fs.realpath(target)]);
    if (!inside(folder, real) || !resultPath(path.relative(folder, real))) return null;
    // The active folder itself can be inside .git or a credential store.
    if (scope !== root && (!resultPath(target) || !resultPath(real))) return null;
    await assertReadable(real);
    if (await isSecretFileOnDisk(target)) return null;
    const check = await checkOpenFile(real, undefined);
    if (!check.ok || check.real !== real) return null;
    const result: ResultFile = { path: real };
    const image = previewKindForPath(real) === "image";
    if (!preview || !image && !/\.(?:mdx?|txt|html?|log|csv|json)$/i.test(real)) return result;
    const file = await fs.open(real, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const info = await file.stat();
      if (!info.isFile() || await fs.realpath(real) !== real) return null;
      if (image && info.size > 4 * 1024 * 1024) return result;
      const buffer = Buffer.alloc(image ? info.size : Math.min(info.size, 4096));
      const { bytesRead } = await file.read(buffer);
      const bytes = buffer.subarray(0, bytesRead);
      if (!image) result.excerpt = bytes.toString("utf8") + (bytesRead < info.size ? "…" : "");
      else if (sniffPreviewContent(bytes)?.kinds.includes("image")) {
        const ext = path.extname(real).slice(1).toLowerCase();
        result.image = `data:image/${ext === "jpg" ? "jpeg" : ext};base64,${bytes.toString("base64")}`;
      }
    } finally {
      await file.close();
    }
    return result;
  } catch {
    return null;
  }
}

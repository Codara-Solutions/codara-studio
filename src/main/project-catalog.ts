import { lstat, mkdir, open, readdir, readlink, realpath } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { ProjectCatalog, ProjectDocuments, ProjectResult, TeamProject } from "@shared/project-catalog";
import { codaraHome } from "./codara-home";
import { runGit } from "./git-exec";

function label(value: unknown): string {
  if (typeof value !== "string" || !value.trim() || value.length > 1024 || /[\x00-\x1f\x7f]/.test(value)) {
    throw new Error("Invalid project field");
  }
  return value;
}

function local(value: unknown): string {
  const path = label(value);
  if (!isAbsolute(path) || /^[/\\]{2}/.test(path) || path.split(/[/\\]/).includes("..") || resolve(path) === dirname(resolve(path))) {
    throw new Error("Expected an absolute local folder");
  }
  return resolve(path);
}

function parseProject(item: Record<string, unknown>): TeamProject {
  const project: TeamProject = { name: label(item.name), folder: local(item.folder) };
  if (item.documents !== undefined) project.documents = local(item.documents);
  if (item.provider !== undefined || item.scope !== undefined) {
    project.provider = label(item.provider);
    project.scope = label(item.scope);
    if (!/^[\w.-]+$/.test(project.provider) || !/^[\p{L}\p{N}_./:@-]+$/u.test(project.scope)) throw new Error("Invalid scope");
  }
  if (item.repository !== undefined) {
    const url = new URL(label(item.repository));
    if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash || url.pathname === "/") {
      throw new Error("Expected an HTTPS Git remote without credentials");
    }
    project.repository = url.href;
  }
  if (item.create === true) project.create = true;
  return project;
}

// Only the user's own manifests can bind local paths to remote destinations.
async function readManifest(name: "projects.json" | "document-links.json") {
  const path = join(codaraHome(), name);
  const info = await lstat(path);
  if (!info.isFile() || info.size > 512 * 1024) throw new Error("Invalid catalog file");
  const file = await open(path, "r");
  try {
    const current = await file.stat();
    if (current.ino !== info.ino || current.dev !== info.dev || current.size > 512 * 1024) throw new Error("Catalog changed");
    const data = JSON.parse(await file.readFile("utf8"));
    if (data.version !== 1) throw new Error("Invalid version");
    return data;
  } finally {
    await file.close();
  }
}

export async function projectCatalog(): Promise<ProjectCatalog> {
  try {
    const data = await readManifest("projects.json");
    if (!Array.isArray(data.projects) || data.projects.length > 500) throw new Error("Invalid catalog");
    const projects: TeamProject[] = data.projects.map(parseProject);
    const folders = projects.map(({ folder }) => process.platform === "win32" ? folder.toLowerCase() : folder);
    if (new Set(folders).size !== folders.length) throw new Error("Duplicate folder");
    return { projects };
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT"
      ? { projects: [] }
      : { projects: [], error: "Check projects.json in your Studio data folder. Each project needs a unique absolute folder." };
  }
}

function entryAt(path: string) {
  return lstat(path).catch((error) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
}

async function directory(path: string): Promise<boolean> {
  const info = await lstat(path);
  return info.isDirectory() && relative(path, await realpath(path)) === "";
}

async function matchesRepository(project: TeamProject): Promise<boolean> {
  if (!project.repository) return true;
  if (!await directory(join(project.folder, ".git"))) return false;
  const { stdout } = await runGit(project.folder, ["--git-dir=.git", "config", "--local", "--get-all", "remote.origin.url"]);
  return stdout.trim() === project.repository;
}

function contains(parent: string, folder: string): boolean {
  const path = relative(parent, folder);
  return path !== ".." && !path.startsWith(`..${sep}`) && !isAbsolute(path);
}

function documentRoot(item: Record<string, unknown>) {
  const folder = local(item.folder);
  const address = label(item.url);
  // Only direct library paths. Sharing links may embed a token in the path.
  if (!/^https:\/\/[a-z0-9-]+\.sharepoint\.com\//i.test(address) || /[?#\\]/.test(address)) {
    throw new Error("Invalid SharePoint URL");
  }
  const segments = address.split("/").slice(3);
  if (segments.at(-1) === "") segments.pop();
  const names = segments.map(decodeURIComponent);
  if (!names.length || names.some((name) =>
    !name || name === "." || name === ".." || /[:/\\\x00-\x1f]/.test(name) || /^_layouts$|\.aspx$/i.test(name)
  )) throw new Error("Expected a SharePoint library path");
  const url = new URL(address);
  url.pathname = "/" + names.map(encodeURIComponent).join("/") + "/";
  return { folder, url };
}

export async function documentLink(path: string): Promise<string | null> {
  try {
    const data = await readManifest("document-links.json");
    if (!Array.isArray(data.roots) || !data.roots.length || data.roots.length > 500) return null;
    const roots: ReturnType<typeof documentRoot>[] = data.roots.map(documentRoot);
    // Configured roots are canonical paths. Resolve just the selected entry,
    // without probing unrelated mounts or opening any document.
    const target = await realpath(local(path));
    const [match, other] = roots.filter(({ folder }) => contains(folder, target))
      .sort((a, b) => b.folder.length - a.folder.length);
    if (!match || match.folder.length === other?.folder.length) return null;
    const { folder, url } = match;
    const suffix = relative(folder, target);
    const info = await lstat(target);
    if (!suffix) return info.isDirectory() ? url.href : null;
    if (!info.isFile() && !info.isDirectory()) return null;
    const names = suffix.split(sep);
    if (names.some((name) => name.includes("\\"))) return null;
    url.pathname += names.map(encodeURIComponent).join("/");
    if (info.isFile() && /\.(?:doc[xm]?|xls[xmb]?|ppt[xm]?|pps[xm]?)$/i.test(target)) url.search = "?web=1";
    return url.href;
  } catch {
    return null;
  }
}

export async function projectContext(cwd: string, agentCwd = cwd): Promise<TeamProject | null> {
  try {
    const { projects } = await projectCatalog();
    const root = local(cwd);
    const current = local(agentCwd);
    if (!contains(root, current)) return null;
    // The nearest entry wins even if it has no memory or fails verification.
    const project = projects.filter(({ folder }) => contains(folder, current))
      .sort((a, b) => b.folder.length - a.folder.length)[0];
    if (!project) return null;
    const workspace = projects.find(({ folder }) => relative(folder, root) === "");
    if (workspace !== project) {
      if (workspace?.repository) return null;
      // An unscoped hub may contain a declared client folder. Do not
      // switch between two client scopes by walking into a subdirectory.
      if (!project.repository && (workspace?.scope || relative(project.folder, current))) return null;
    }

    for (const folder of new Set([root, current, project.folder])) {
      if (!await directory(folder)) return null;
    }
    // A Git boundary anywhere else on the path (including a worktree
    // pointer) makes the workspace or agent belong to a different checkout.
    const top = contains(root, project.folder) ? root : project.folder;
    for (let dir = current; ; dir = dirname(dir)) {
      const expectedCheckout = project.repository && relative(project.folder, dir) === "";
      if (!expectedCheckout && await entryAt(join(dir, ".git"))) return null;
      if (!relative(top, dir)) break;
    }
    if (await matchesRepository(project)) return project;
  } catch { /* Missing or replaced folders have no binding. */ }
  return null;
}

// Resolve only direct entries in a configured folder. A matching name alone
// cannot establish that an attached root and a shortcut are the same folder.
export async function projectDocuments(cwd: string): Promise<ProjectDocuments | null> {
  const { projects } = await projectCatalog();
  if (typeof cwd !== "string" || !isAbsolute(cwd)) return null;
  const project = projects.find(({ folder }) => !relative(folder, cwd));
  if (!project?.documents) return null;
  const { folder, documents } = project;
  const available = await directory(documents).catch(() => false);
  const result = { documents, available };
  if (!await directory(folder).catch(() => false)) return result;
  if (available && !relative(dirname(documents), folder)) return { ...result, shortcut: join(cwd, basename(documents)) };
  for (const entry of await readdir(folder, { withFileTypes: true }).catch(() => [])) {
    if (!entry.isSymbolicLink()) continue;
    const shortcut = join(cwd, entry.name);
    const target = await realpath(shortcut).catch(async () => {
      const link = await readlink(shortcut).catch(() => null);
      return link && resolve(folder, link);
    });
    if (target && !relative(documents, target)) return { ...result, shortcut };
  }
  return result;
}

export async function prepareProject(selection: TeamProject, confirm?: string, attach = false): Promise<ProjectResult> {
  const { projects } = await projectCatalog();
  const project = projects.find((item) => item.folder === selection?.folder);
  if (!project || JSON.stringify(project) !== JSON.stringify(selection)) {
    return { error: "The project list changed. Reopen it to review the current details." };
  }
  const { folder, documents, repository } = project;
  const parent = dirname(folder);
  try {
    if (!await directory(parent)) return { error: "Choose a local parent folder without shortcuts." };
    if (attach && documents && !await directory(documents).catch(() => false)) {
      return { error: "Documents are unavailable. Reconnect the drive or uncheck Documents to continue." };
    }
    const exists = await entryAt(folder);
    const action = exists ? "open" : repository ? "clone" : "create";
    if (!exists && !repository && !project.create) return { error: "The project folder is missing. Check its location." };
    if (exists && (!await directory(folder) || !await matchesRepository(project).catch(() => false))) {
      return { error: "The folder is a shortcut, a file or a different checkout. Check its location." };
    }
    if (!confirm) return { project, action };
    if (action !== confirm) return { error: "The folder changed. Select the project again." };
    if (!exists) {
      for (const entry of projects) {
        if (!entry.documents) continue;
        if (contains(entry.documents, folder)) return { error: "Choose a folder outside shared documents." };
      }
      if (repository) {
        await runGit(parent, ["-c", "protocol.allow=never", "-c", "protocol.https.allow=always",
          "clone", "--no-recurse-submodules", "--", repository, folder], { timeout: 120_000 });
      } else {
        await mkdir(folder);
      }
    }
    return { project, action };
  } catch {
    return { error: "Could not open the project. Check the parent folder and your access to the repository." };
  }
}

import { lstat, mkdir, open, realpath } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { ProjectCatalog, ProjectResult, TeamProject } from "@shared/project-catalog";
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

// A per-user opt-in. Never use a manifest from the checkout or accept a
// renderer-supplied path, URL or shell command for provisioning.
export async function projectCatalog(): Promise<ProjectCatalog> {
  const path = join(codaraHome(), "projects.json");
  try {
    const info = await lstat(path);
    if (!info.isFile() || info.size > 512 * 1024) throw new Error("Invalid catalog file");
    const file = await open(path, "r");
    try {
      const current = await file.stat();
      if (current.ino !== info.ino || current.dev !== info.dev || current.size > 512 * 1024) throw new Error("Catalog changed");
      const data = JSON.parse(await file.readFile("utf8"));
      if (data.version !== 1 || !Array.isArray(data.projects) || data.projects.length > 500) throw new Error("Invalid catalog");
      const projects: TeamProject[] = data.projects.map(parseProject);
      const folders = projects.map(({ folder }) => process.platform === "win32" ? folder.toLowerCase() : folder);
      if (new Set(folders).size !== folders.length) throw new Error("Duplicate folder");
      return { projects };
    } finally {
      await file.close();
    }
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT"
      ? { projects: [] }
      : { projects: [], error: "Check projects.json in your Studio data folder. Each project needs a unique absolute folder." };
  }
}

async function directory(path: string): Promise<boolean> {
  const info = await lstat(path);
  return info.isDirectory() && relative(path, await realpath(path)) === "";
}

async function matchesRepository(project: TeamProject): Promise<boolean> {
  if (!project.repository) return true;
  const { stdout } = await runGit(project.folder, ["config", "--local", "--get", "remote.origin.url"]);
  return stdout.trim() === project.repository && await directory(join(project.folder, ".git"));
}

export async function projectContext(cwd: string, agentCwd?: string): Promise<TeamProject | null> {
  try {
    const { projects } = await projectCatalog();
    const project = projects.find((item) => relative(item.folder, cwd) === "");
    if (!project || !await directory(project.folder)) return null;
    if (agentCwd !== undefined) {
      const current = await realpath(agentCwd);
      const containing = projects.filter(({ folder }) => {
        const path = relative(folder, current);
        return path !== ".." && !path.startsWith(`..${sep}`) && !isAbsolute(path);
      });
      if (!containing.includes(project) || containing.some(({ folder }) => folder.length > project.folder.length)) return null;
      // A repository inside a shared project folder has its own memory.
      for (let dir = current; relative(project.folder, dir); dir = dirname(dir)) {
        if (await lstat(join(dir, ".git")).catch((error) => {
          if (error.code !== "ENOENT") throw error;
          return null;
        })) return null;
      }
    }
    if (await matchesRepository(project)) return project;
  } catch { /* Missing or replaced folders have no binding. */ }
  return null;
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
    const exists = await lstat(folder).catch((e) => {
      if (e.code === "ENOENT") return null;
      throw e;
    });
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
        const path = relative(entry.documents, folder);
        if (!isAbsolute(path) && path !== ".." && !path.startsWith(".." + sep)) return { error: "Choose a folder outside shared documents." };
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

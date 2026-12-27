import { constants, promises as fs } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { PaneChatTarget } from "@shared/pane-chat";
import type { PaneChatDiscovery, PaneChatDiscoveryTarget, PaneChatEntry } from "@shared/pane-chat-discovery";
import { ompAgentDir } from "./omp-session-paths";
import { processCwds } from "./pi-session-tracker";
import { hibernationSessionInfo, sessionResourceHomes } from "./pty-manager";
import { foregroundProcessGroup } from "./terminal-foreground";

type Runtime = PaneChatTarget["runtime"];
type Homes = NonNullable<ReturnType<typeof sessionResourceHomes>> & { omp?: string };
type Scope = PaneChatEntry["scope"];
type Root = { path: string; scope: Scope; kind: PaneChatEntry["kind"]; standalone?: boolean };

const MAX_ENTRIES = 500;
const MAX_VISITS = 3000;
const MAX_DEPTH = 5;
const MAX_HEADER = 16 * 1024;
const NAME = /^[\p{L}\p{N}_][\p{L}\p{N}_.:-]{0,127}$/u;

async function ancestors(cwd: string, home: string): Promise<string[]> {
  const dirs: string[] = [];
  for (let dir = cwd; dir !== home && dirname(dir) !== dir && dirs.length < 32; dir = dirname(dir)) {
    dirs.push(dir);
    try {
      await fs.lstat(join(dir, ".git"));
      return dirs;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  // With no repository boundary, don't inherit arbitrary parent commands.
  return [cwd];
}

function resourceRoots(runtime: Runtime, dirs: string[], homes: Homes): Root[] {
  const roots: Root[] = [];
  const { home } = homes;
  function skills(scope: Scope, base: string, standalone = false) {
    roots.push({ path: join(base, "skills"), scope, kind: "skill", standalone });
  }
  function commands(scope: Scope, base: string, folder = "commands") {
    roots.push({ path: join(base, folder), scope, kind: "command" });
  }
  function both(scope: Scope, base: string) {
    skills(scope, base);
    commands(scope, base);
  }
  switch (runtime) {
    case "claude": {
      // Personal skills beat project skills, and skills beat legacy commands.
      const user = homes.claude || join(home, ".claude");
      skills("user", user);
      for (const dir of dirs) skills("project", join(dir, ".claude"));
      commands("user", user);
      for (const dir of dirs) commands("project", join(dir, ".claude"));
      break;
    }
    case "codex": {
      const user = homes.codex || join(home, ".codex");
      for (const dir of dirs) skills("project", join(dir, ".agents"));
      skills("user", join(home, ".agents"));
      skills("user", user);
      commands("user", user, "prompts");
      break;
    }
    case "grok":
      for (const dir of dirs) {
        for (const folder of [".grok", ".agents", ".claude"]) both("project", join(dir, folder));
        skills("project", join(dir, ".cursor"));
      }
      both("user", homes.grok || join(home, ".grok"));
      both("user", join(home, ".agents"));
      both("user", join(home, ".claude"));
      skills("user", join(home, ".cursor"));
      break;
    case "omp": {
      const user = homes.omp || homes.pi || join(home, ".omp", "agent");
      for (const dir of dirs) {
        both("project", join(dir, ".omp"));
        skills("project", join(dir, ".agents"));
      }
      both("user", user);
      commands("user", user, "prompts");
      skills("user", join(home, ".agents"));
      break;
    }
    case "pi": {
      const user = homes.pi || join(home, ".pi", "agent");
      skills("project", join(dirs[0], ".pi"), true);
      for (const dir of dirs) skills("project", join(dir, ".agents"));
      commands("project", join(dirs[0], ".pi"), "prompts");
      skills("user", user, true);
      skills("user", join(home, ".agents"));
      commands("user", user, "prompts");
      break;
    }
    case "antigravity":
      for (const dir of dirs) {
        for (const folder of [".agents", ".agent", "_agents", "_agent"]) skills("project", join(dir, folder));
      }
      for (const folder of ["config", "antigravity-cli", ""]) skills("user", join(home, ".gemini", folder));
      break;
  }
  // A managed agent launched in the home folder must not rediscover a
  // different account's personal config as a project.
  return dirs[0] === home || dirname(dirs[0]) === dirs[0] ? roots.filter(root => root.scope === "user") : roots;
}

function prefix(runtime: Runtime, kind: PaneChatEntry["kind"]): string {
  if (runtime === "codex") return kind === "skill" ? "$" : "/prompts:";
  if ((runtime === "pi" || runtime === "omp") && kind === "skill") return "/skill:";
  return "/";
}

// A pipe, device or very large prompt in a checkout must never stall discovery.
// Only frontmatter crosses into the menu. In particular a command body may
// contain shell substitutions and references to private data.
async function header(path: string) {
  const file = await fs.open(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  try {
    if (!(await file.stat()).isFile()) return null;
    const { bytesRead, buffer } = await file.read(Buffer.alloc(MAX_HEADER), 0, MAX_HEADER, 0);
    const text = buffer.toString("utf8", 0, bytesRead);
    if (!/^\uFEFF?---\r?\n/.test(text)) return { hidden: false };
    const block = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(text);
    if (!block) return null;
    // Quoted keys, inline comments and folded names can also override a
    // built-in. Keep scalar values as text and reject alias expansion.
    const { parse } = await import("yaml");
    const data = parse(block[1], { schema: "failsafe", maxAliasCount: 0, logLevel: "error" });
    const name = typeof data?.name === "string" ? data.name.trim() : undefined;
    const description = typeof data?.description === "string" ? data.description.replace(/\s+/g, " ").trim() : "";
    const invocable = data?.["user-invocable"];
    return { name, description, hidden: typeof invocable === "string" && /^false$/i.test(invocable) };
  } finally {
    await file.close();
  }
}

function inside(base: string, path: string): boolean {
  const rel = relative(base, path);
  return !isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + sep);
}

// Shell integration can switch account homes between PTY creation and CLI
// launch. Only these paths from the verified foreground process may escape.
async function processHomes(pid: number, paneId: string): Promise<Homes | null> {
  if (process.platform !== "linux") return sessionResourceHomes(paneId) ?? null;
  const env = await fs.readFile("/proc/" + pid + "/environ", "utf8");
  const fields = env.split("\0");
  if (!fields.includes("SPARK_PANE_ID=" + paneId)) return null;
  const path = (key: string) => fields.find(field => field.startsWith(key + "="))?.slice(key.length + 1);
  const home = path("HOME");
  return home ? { home, claude: path("CLAUDE_CONFIG_DIR"), codex: path("CODEX_HOME"),
    grok: path("GROK_HOME"), pi: path("PI_CODING_AGENT_DIR"),
    omp: ompAgentDir({ PI_CODING_AGENT_DIR: path("PI_CODING_AGENT_DIR"), PI_CONFIG_DIR: path("PI_CONFIG_DIR"),
      OMP_PROFILE: path("OMP_PROFILE"), PI_PROFILE: path("PI_PROFILE") }, home) } : null;
}

async function scan({ paneId, runtime }: PaneChatTarget) {
  const pane = hibernationSessionInfo(paneId);
  if (!pane || pane.remote) return null;
  const pid = await foregroundProcessGroup(pane.pid);
  if (!pid || pid === pane.pid) return null;
  const homes = await processHomes(pid, paneId);
  if (!homes || !isAbsolute(homes.home)) return null;
  const cwd = (await processCwds([pid]))?.get(pid);
  if (!cwd || !isAbsolute(cwd)) return null;
  const home = await fs.realpath(homes.home).catch(() => resolve(homes.home));
  const dirs = await ancestors(await fs.realpath(cwd), home);
  const project = dirs[dirs.length - 1];
  const entries = new Map<string, PaneChatEntry>();
  const hidden = new Set<string>();
  const commands = new Set<string>();
  let incomplete = false;
  let visits = 0;

  async function checkedPath(root: Root, path: string): Promise<string | null> {
    // Managed account roots and personal skill installs are often symlinks.
    // A repository link cannot delegate the scan to an unrelated folder.
    const real = await fs.realpath(path);
    if (root.scope === "project" && !inside(project, real)) {
      incomplete = true;
      return null;
    }
    return real;
  }

  async function add(root: Root, path: string, fallback: string, link: boolean) {
    const { scope, kind } = root;
    const sigil = prefix(runtime, kind);
    if (sigil === "/") commands.add("/" + fallback.toLowerCase());
    try {
      const file = link ? await checkedPath(root, path) : path;
      if (!file) return;
      const metadata = await header(file);
      if (!metadata) {
        incomplete = true;
        return;
      }
      const name = (kind === "skill" && metadata.name) || fallback;
      if (!NAME.test(name)) return;
      const insertText = sigil + name;
      commands.add(insertText.toLowerCase());
      if (metadata.hidden) hidden.add(insertText);
      if (hidden.has(insertText) || entries.has(insertText)) return;
      if (kind === "skill" && (runtime === "pi" || runtime === "omp" || runtime === "codex") && !metadata.description) return;
      const description = (metadata.description ?? "").replace(/[\p{Cc}\p{Cf}]/gu, "").slice(0, 400);
      entries.set(insertText, { name, description, insertText, scope, kind });
    } catch {
      incomplete = true;
    }
  }

  async function walk(root: Root, path: string, depth: number, namespace = ""): Promise<void> {
    if (visits >= MAX_VISITS || entries.size >= MAX_ENTRIES || depth > MAX_DEPTH) {
      incomplete = true;
      return;
    }
    try {
      const real = await checkedPath(root, path);
      if (!real) return;
      if (root.kind === "skill" && depth > 0) {
        const skill = join(real, "SKILL.md");
        const stat = await fs.lstat(skill).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== "ENOENT") throw error;
          return null;
        });
        if (stat) {
          if (stat.isFile() || stat.isSymbolicLink()) await add(root, skill, basename(path), stat.isSymbolicLink());
          else incomplete = true;
          return;
        }
        if (runtime !== "pi" && runtime !== "omp" && runtime !== "codex") return;
      }
      const children = await fs.opendir(real);
      for await (const child of children) {
        if (++visits > MAX_VISITS || entries.size >= MAX_ENTRIES) {
          incomplete = true;
          break;
        }
        const { name } = child;
        if ((name.startsWith(".") && !(name === ".system" && runtime === "codex" && root.scope === "user")) ||
            name === "node_modules") continue;
        const next = join(real, name);
        const info = child.isSymbolicLink() ? await fs.stat(next).catch(() => null) : child;
        if (info?.isDirectory() && (root.kind === "skill" || runtime === "claude")) {
          await walk(root, next, depth + 1, namespace + name + ":");
        } else if (name.endsWith(".md") && (root.kind === "command" || (root.standalone && depth === 0))) {
          if (info?.isFile()) await add(root, next, namespace + name.slice(0, -3), child.isSymbolicLink());
          else incomplete = true;
        }
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") incomplete = true;
    }
  }

  for (const root of resourceRoots(runtime, dirs, { ...homes, home })) {
    if (isAbsolute(root.path)) await walk(root, root.path, 0);
    else incomplete = true;
  }
  if ((await processCwds([pid]))?.get(pid) !== cwd) return null;
  return { entries, commands, incomplete };
}

export async function discoverPaneChat(
  target: PaneChatDiscoveryTarget, verify: (target: PaneChatDiscoveryTarget) => Promise<boolean>,
): Promise<PaneChatDiscovery> {
  const unknown = { entries: [], ownReport: true };
  try {
    if (!await verify(target)) return unknown;
    const found = await scan(target);
    if (!found || !await verify(target)) return unknown;
    return {
      entries: [...found.entries.values()].sort((a, b) => a.name.localeCompare(b.name)),
      ownReport: replaceable(target.runtime, "/report") && taken("/report", found),
    };
  } catch {
    return unknown;
  }
}

function replaceable(runtime: Runtime, command: string): boolean {
  return command.startsWith("/") && (runtime !== "codex" || command.startsWith("/prompts:"));
}

function taken(command: string, found: Awaited<ReturnType<typeof scan>>): boolean {
  return !found || found.incomplete || found.commands.has(command.toLowerCase());
}

/** A custom command can replace a built-in even when absent from the menu.
 * Check again at send time. An incomplete scan means prefill only. */
export async function paneChatCommandCollision(target: PaneChatTarget, text: string): Promise<boolean> {
  const command = text.trim().split(/\s+/, 1)[0];
  return replaceable(target.runtime, command) && taken(command, await scan(target).catch(() => null));
}

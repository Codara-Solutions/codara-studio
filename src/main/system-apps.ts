import { readdir, readFile, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import type { SystemQuitRequest, SystemQuitResult, SystemQuitTarget } from "@shared/types";
import { runMetricCommand } from "./system-metrics-commands";

// Other apps by the name a person knows them by, for the System activity
// popover, and quitting one of them. macOS lists the session's apps with
// their helpers (lsappinfo), Linux has desktop entries, and Windows only its
// process names. Quitting is macOS only: it is the one system where an app
// can be asked by process to quit as its own Quit would, and where the
// process can be proven to still be that app.

// ── macOS ───────────────────────────────────────────────────────────────────

const LSAPPINFO = "/usr/bin/lsappinfo";
const DIRECTORY_REREAD_MS = 5_000;
const MACOS = "macOS";

/** One app or helper as `lsappinfo list` reports it. */
export interface MacApp {
  asn: string;
  name: string;
  bundleId: string | null;
  bundlePath: string | null;
  pid: number;
  /** "Foreground" (in the Dock), "UIElement" (menu bar, no Dock) or "BackgroundOnly". */
  type: string;
  /** When it checked in, to the second: with the pid it names one launch. */
  startedAt: string;
  parentAsn: string | null;
  /** Every process the system accounts to this app. */
  members: number[];
}

// Some apps carry invisible direction marks in their names.
const cleanName = (name: string) => name.replace(/[\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, "").trim();

export function parseLsappinfo(output: string): MacApp[] {
  const apps: MacApp[] = [];
  for (const block of output.split(/^(?=\s*\d+\) ")/m)) {
    const head = /^\s*\d+\) "(.*)" (ASN:0x[0-9a-f]+-0x[0-9a-f]+):/.exec(block);
    const pid = Number(/^\s*pid = (\d+)/m.exec(block)?.[1]);
    if (!head || !(pid > 0)) continue;
    apps.push({
      asn: head[2],
      name: cleanName(head[1]),
      bundleId: /^\s*bundleID="(.*)"\s*$/m.exec(block)?.[1] ?? null,
      bundlePath: /^\s*bundle path="(.*)"\s*$/m.exec(block)?.[1] ?? null,
      pid,
      type: /^\s*pid = .*?\btype="(\w+)"/m.exec(block)?.[1] ?? "",
      startedAt: /^\s*checkin time = .*?(\d{4}\/\d\d\/\d\d \d\d:\d\d:\d\d)/m.exec(block)?.[1] ?? "",
      parentAsn: /^\s*parentASN=".*" (ASN:0x[0-9a-f]+-0x[0-9a-f]+):/m.exec(block)?.[1] ?? null,
      members: (/^\s*coalition: \d+\s+\{([\d ]+)\}/m.exec(block)?.[1] ?? "").split(" ").filter(Boolean).map(Number),
    });
  }
  return apps;
}

/** "/Applications/Google Chrome.app" for any executable in it, however deep the helper. */
export function outermostBundle(path: string): string | null {
  return /^(.*?\/[^/]+\.app)(?:\/|$)/.exec(path)?.[1] ?? null;
}

const isSystemBundle = (path: string) => /^\/(?:System\/Library|usr)\//.test(path);
const isSystemPath = (path: string) => /^\/(?:System|usr\/libexec|usr\/sbin|sbin|Library\/Apple)\//.test(path);
const isService = (path: string) => /\.(?:xpc|appex)\//.test(path);

function bundleName(bundle: string, listed: string | undefined): string {
  const name = cleanName(basename(bundle, ".app"));
  // "zoom.us", "com.example.Thing": the file has no real name, the app does.
  return listed && /^\S+\.\S+$/.test(name) ? listed : name;
}

export interface QuitGuard {
  selfPid: number;
  /** Codara's own ancestors: quitting one of them would take Codara with it. */
  ancestors: ReadonlySet<number>;
  /** Folders whose apps without a Dock icon may still be asked to quit. */
  appFolders: readonly string[];
}

export function ancestorsOf(pid: number, parentOf: ReadonlyMap<number, number>): Set<number> {
  const ancestors = new Set<number>();
  for (let current = parentOf.get(pid); current && current > 0 && !ancestors.has(current); current = parentOf.get(current)) {
    ancestors.add(current);
  }
  return ancestors;
}

/** Whether an app is one the user opened and may ask to quit: never Codara, what runs it, or the system's. */
export function mayQuit(app: MacApp, apps: readonly MacApp[], guard: QuitGuard): boolean {
  const { bundlePath } = app;
  if (!bundlePath || !app.startedAt || outermostBundle(bundlePath) !== bundlePath) return false;
  if (isSystemBundle(bundlePath) || bundlePath.startsWith("/Library/")) return false;
  if (app.pid === guard.selfPid || guard.ancestors.has(app.pid)) return false;
  // A second Codara, and in development any Electron started the same way.
  const self = apps.find((entry) => entry.pid === guard.selfPid);
  if (!self || self.bundlePath === bundlePath || (self.bundleId !== null && self.bundleId === app.bundleId)) return false;
  if (/codara/i.test(`${app.bundleId} ${basename(bundlePath)}`)) return false;
  if (app.type === "Foreground") return true;
  return app.type === "UIElement" && guard.appFolders.some((folder) => bundlePath.startsWith(`${folder}/`));
}

function macAppFolders(): string[] {
  // The end-to-end test's own small app. Read from the environment, not from
  // e2e-background.ts, which needs Electron: the samplers run without it.
  const own = process.env.SPARK_E2E_BACKGROUND === "1" ? process.env.CODARA_E2E_APPS_DIR : undefined;
  return ["/Applications", join(homedir(), "Applications"), ...(own ? [own] : [])];
}

export interface AppIdentity {
  name: string;
  quit: SystemQuitTarget | null;
}

interface ListedProcess {
  pid: number;
  ppid: number;
  uid?: number | null;
  /** The executable's path. */
  startKey: string;
}

/** The session's apps by process, read again only when an app or a helper it has not seen appears. */
export class MacAppDirectory {
  private apps: MacApp[] = [];
  private owners = new Map<number, MacApp>();
  private byPid = new Map<number, MacApp>();
  private byBundle = new Map<string, MacApp[]>();
  private seen = new Set<string>();
  private readAt = -Infinity;
  private guard: QuitGuard;

  constructor(
    private readonly options: {
      selfPid: number;
      uid: number;
      now: () => number;
      read?: () => Promise<string | null>;
      appFolders?: readonly string[];
    },
  ) {
    this.guard = { selfPid: options.selfPid, ancestors: new Set(), appFolders: options.appFolders ?? macAppFolders() };
  }

  async update(processes: readonly ListedProcess[]): Promise<void> {
    this.guard = {
      ...this.guard,
      ancestors: ancestorsOf(this.options.selfPid, new Map(processes.map((entry) => [entry.pid, entry.ppid]))),
    };
    const now = this.options.now();
    if (now - this.readAt < DIRECTORY_REREAD_MS) return;
    const listed = processes.filter(({ startKey }) => isService(startKey) || /^.*?\.app\/Contents\/MacOS\/[^/]+$/.test(startKey));
    const keys = listed.map((entry) => `${entry.pid}:${entry.startKey}`);
    if (keys.every((key) => this.seen.has(key))) return;
    this.readAt = now;
    const output = await (this.options.read ?? (() => runMetricCommand(LSAPPINFO, ["list"])))();
    if (!output) return;
    this.seen = new Set(keys);
    this.index(parseLsappinfo(output));
  }

  private index(apps: MacApp[]): void {
    this.apps = apps;
    this.byPid = new Map(apps.map((app) => [app.pid, app]));
    this.byBundle = new Map();
    this.owners = new Map();
    const byAsn = new Map(apps.map((app) => [app.asn, app]));
    const isApp = (app: MacApp) => app.bundlePath !== null && outermostBundle(app.bundlePath) === app.bundlePath;
    for (const app of apps) {
      if (!isApp(app) || !app.bundlePath) continue;
      this.byBundle.set(app.bundlePath, [...(this.byBundle.get(app.bundlePath) ?? []), app]);
      for (const pid of app.members) this.owners.set(pid, app);
    }
    // A web view's processes are launched by the system; their parent links
    // lead back to the app when no account names them.
    for (const app of apps) {
      if (this.owners.has(app.pid)) continue;
      let current: MacApp | undefined = app;
      for (let depth = 0; current && depth < 6; depth += 1) {
        const owner: MacApp | undefined = this.owners.get(current.pid) ?? (isApp(current) ? current : undefined);
        if (owner) {
          this.owners.set(app.pid, owner);
          break;
        }
        current = current.parentAsn ? byAsn.get(current.parentAsn) : undefined;
      }
    }
  }

  of(entry: ListedProcess): AppIdentity | null {
    const path = entry.startKey;
    const own = outermostBundle(path);
    const bundle =
      own && !isSystemBundle(own) ? own : isService(path) ? (this.owners.get(entry.pid)?.bundlePath ?? null) : null;
    if (bundle && !isSystemBundle(bundle)) {
      const app = this.byBundle.get(bundle)?.find((candidate) => candidate.pid === entry.pid);
      const mine = entry.uid === this.options.uid;
      return {
        name: bundleName(bundle, this.byBundle.get(bundle)?.[0]?.name),
        quit: app && mine && mayQuit(app, this.apps, this.guard) ? { pid: app.pid, startedAt: app.startedAt } : null,
      };
    }
    return isSystemPath(path) ? { name: MACOS, quit: null } : null;
  }

  /** What the system calls a helper ("Safari Web Content") in place of its bundle id. */
  serviceName(pid: number, path: string): string | null {
    if (!isService(path)) return null;
    const listed = this.byPid.get(pid)?.name;
    return listed && !/^com\./.test(listed) ? listed : basename(path).replace(/^com\.apple\.(?:WebKit\.)?/, "");
  }
}

// ── Quitting ────────────────────────────────────────────────────────────────

/** `ps -axo pid=,ppid=,uid=,comm=` */
export function parseMacOwners(output: string): Required<ListedProcess>[] {
  return output.split("\n").flatMap((line) => {
    const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.+?)\s*$/.exec(line);
    return match ? [{ pid: Number(match[1]), ppid: Number(match[2]), uid: Number(match[3]), startKey: match[4] }] : [];
  });
}

export function validQuitRequest(input: unknown): SystemQuitRequest | null {
  const value = (typeof input === "object" && input !== null ? input : {}) as Partial<SystemQuitRequest>;
  if (!Number.isSafeInteger(value.pid) || (value.pid as number) <= 1) return null;
  if (typeof value.startedAt !== "string" || !value.startedAt || value.startedAt.length > 64) return null;
  if (typeof value.name !== "string" || !value.name || value.name.length > 256) return null;
  return { pid: value.pid as number, startedAt: value.startedAt, name: value.name };
}

/** Judges a request against what runs now, not what the popover last drew. */
export function judgeQuit(
  request: SystemQuitRequest,
  now: { apps: readonly MacApp[]; processes: readonly Required<ListedProcess>[]; selfPid: number; uid: number; appFolders: readonly string[] },
): { ok: true; app: MacApp } | { ok: false; reason: "gone" | "refused" } {
  const app = now.apps.find((entry) => entry.pid === request.pid);
  const running = now.processes.find((entry) => entry.pid === request.pid);
  if (!app?.bundlePath || !running || app.startedAt !== request.startedAt) return { ok: false, reason: "gone" };
  if (outermostBundle(running.startKey) !== app.bundlePath || bundleName(app.bundlePath, app.name) !== request.name) {
    return { ok: false, reason: "gone" };
  }
  const guard: QuitGuard = {
    selfPid: now.selfPid,
    ancestors: ancestorsOf(now.selfPid, new Map(now.processes.map((entry) => [entry.pid, entry.ppid]))),
    appFolders: now.appFolders,
  };
  return running.uid === now.uid && mayQuit(app, now.apps, guard) ? { ok: true, app } : { ok: false, reason: "refused" };
}

// NSRunningApplication.terminate is the app's own Quit: it may ask to save,
// and may stay. It takes the process, not a name, so the last check and the
// request are about the same launch.
const QUIT_SCRIPT = `ObjC.import("AppKit");
function run([pid, id, path]) {
  const app = $.NSRunningApplication.runningApplicationWithProcessIdentifier(Number(pid));
  if (app.isNil()) return "gone";
  const same = id ? ObjC.unwrap(app.bundleIdentifier) === id : ObjC.unwrap(app.bundleURL.path) === path;
  if (!same) return "gone";
  return app.terminate ? "asked" : "failed";
}`;

export async function quitApp(input: unknown): Promise<SystemQuitResult> {
  const request = validQuitRequest(input);
  if (!request || process.platform !== "darwin") return { ok: false, reason: "refused" };
  const [apps, processes] = await Promise.all([
    runMetricCommand(LSAPPINFO, ["list"]),
    runMetricCommand("/bin/ps", ["-axo", "pid=,ppid=,uid=,comm="]),
  ]);
  if (!apps || !processes) return { ok: false, reason: "failed" };
  const judged = judgeQuit(request, {
    apps: parseLsappinfo(apps),
    processes: parseMacOwners(processes),
    selfPid: process.pid,
    uid: process.getuid?.() ?? -1,
    appFolders: macAppFolders(),
  });
  if (!judged.ok) return judged;
  const { pid, bundleId, bundlePath } = judged.app;
  const answer = await runMetricCommand("/usr/bin/osascript", [
    "-l", "JavaScript", "-e", QUIT_SCRIPT, String(pid), bundleId ?? "", bundlePath ?? "",
  ]);
  if (answer?.trim() === "asked") return { ok: true };
  return { ok: false, reason: answer?.trim() === "gone" ? "gone" : "failed" };
}

// ── Linux and Windows names ─────────────────────────────────────────────────

const SHARED_BIN = /^(?:\/usr(?:\/local)?)?\/(?:s?bin|games)$|^\/snap\/bin$|\/\.local\/bin$/;
const LAUNCHERS = /^(?:env|flatpak|snap|sh|bash|gtk-launch|xdg-open|gapplication|node|electron|java|mono|wine|python[0-9.]*|perl|ruby)$/;

/** Name and program of a desktop entry; null when it is hidden or starts through a launcher. */
export function parseDesktopEntry(text: string): { name: string; command: string } | null {
  const section = text.split(/^\[/m).find((part) => part.startsWith("Desktop Entry]")) ?? "";
  const field = (key: string) => new RegExp(`^${key}\\s*=\\s*(.*?)\\s*$`, "m").exec(section)?.[1];
  const name = field("Name");
  if (!name || field("NoDisplay") === "true" || field("Hidden") === "true") return null;
  const words = (field("Exec") ?? "").match(/"[^"]+"|\S+/g)?.map((word) => word.replace(/"/g, "")) ?? [];
  const command = words.find((word) => word !== "env" && !/^\w+=/.test(word));
  return command && !LAUNCHERS.test(basename(command)) ? { name, command } : null;
}

export function linuxDesktopFolders(env: NodeJS.ProcessEnv = process.env): string[] {
  const shared = (env.XDG_DATA_DIRS || "/usr/local/share:/usr/share").split(":").filter(Boolean);
  return [env.XDG_DATA_HOME || join(homedir(), ".local/share"), ...shared].map((folder) => join(folder, "applications"));
}

/**
 * Real names by program, and by the folder a program is installed in alone:
 * /usr/bin/google-chrome-stable is a link into /opt/google/chrome, where the
 * process that runs is called chrome.
 */
export async function readDesktopNames(folders: readonly string[]): Promise<Map<string, string>> {
  const names = new Map<string, string>();
  // Several entries can start one program (LibreOffice Writer, Calc): the
  // shortest name is the one that covers them.
  const add = (key: string, name: string) => {
    const known = names.get(key);
    if (!known || name.length < known.length) names.set(key, name);
  };
  for (const folder of folders) {
    const files = await readdir(folder).catch(() => [] as string[]);
    await Promise.all(
      files.filter((file) => file.endsWith(".desktop")).map(async (file) => {
        const entry = parseDesktopEntry(await readFile(join(folder, file), "utf8").catch(() => ""));
        if (!entry) return;
        add(basename(entry.command), entry.name);
        const path = entry.command.startsWith("/") ? entry.command : join("/usr/bin", entry.command);
        const home = dirname(await realpath(path).catch(() => path));
        if (!SHARED_BIN.test(home)) add(home, entry.name);
      }),
    );
  }
  return names;
}

export function desktopNameOf(names: ReadonlyMap<string, string>, executable: string, program: string): string | null {
  const file = basename(executable);
  if (LAUNCHERS.test(file)) return null;
  return (executable.startsWith("/") ? names.get(dirname(executable)) : undefined) ?? names.get(file) ?? names.get(program) ?? null;
}

// Windows' counters carry only the program's file name.
const WINDOWS_NAMES: Record<string, string> = {
  chrome: "Google Chrome",
  code: "Visual Studio Code",
  discord: "Discord",
  explorer: "File Explorer",
  firefox: "Firefox",
  msedge: "Microsoft Edge",
  "ms-teams": "Microsoft Teams",
  msedgewebview2: "Microsoft Edge WebView",
  olk: "Outlook",
  outlook: "Outlook",
  slack: "Slack",
  spotify: "Spotify",
  winword: "Microsoft Word",
  excel: "Microsoft Excel",
};

export function windowsAppName(program: string): string | null {
  return WINDOWS_NAMES[program.toLowerCase()] ?? null;
}

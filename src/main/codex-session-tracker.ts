import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import { dirname, join, relative } from "node:path";
import { runtimeFromProcessCommand, type PublicAgentRuntime } from "@shared/agent-patterns";
import { processesUnder } from "./owned-process-tree";
import { resolveCodexTranscriptPath, resolveCodexHomePaths, pathIsInsideCodexHome } from "./orchestration/codex-home";
import { extractSessionUuid, isInteractiveCodexSource, readRolloutHeader } from "./orchestration/codex-sessions";
import { latestSessionStart, recordSessionStart, type SessionStartRecord } from "./agent-session-registry";

interface ProcessEntry { pid: number; parentPid: number; command: string }
export interface CodexTrackedPane {
  paneId: string;
  pid: number;
  generationId: string;
  inputRevision?: number;
  agentRevision?: number;
  nativeCodexProfileId?: string;
}

// The outer CLI owns the pane. Its child agents must not replace its session.
export function agentProcessForPane(rootPid: number, processes: readonly ProcessEntry[]): {
  pid: number; runtime: PublicAgentRuntime;
} | null {
  let level = [rootPid];
  const seen = new Set<number>();
  while (level.length > 0) {
    const next: number[] = [];
    for (const pid of level) {
      if (seen.has(pid)) continue;
      seen.add(pid);
      const process = processes.find((entry) => entry.pid === pid);
      const runtime = process ? runtimeFromProcessCommand(process.command) : null;
      if (runtime === "codex") {
        // npm's launcher stays alive while the native child owns the rollout.
        // Only unwrap the official launcher, not an agent's arbitrary workers.
        const executable = process?.command.trim().split(/\s+/)[0].split(/[\\/]/).pop();
        const wrapped = process && /^(?:node|nodejs)(?:\.exe)?$/.test(executable ?? "") && /[\\/]@openai[\\/]codex[\\/]bin[\\/]codex\.js(?:["']|\s|$)/.test(process.command)
          ? processes.find((entry) => entry.parentPid === pid && runtimeFromProcessCommand(entry.command) === "codex")
          : undefined;
        if (wrapped) { next.push(wrapped.pid); continue; }
        return { pid, runtime };
      }
      if (runtime) return { pid, runtime };
      next.push(...processes.filter((entry) => entry.parentPid === pid).map((entry) => entry.pid));
    }
    level = next;
  }
  return null;
}

export function codexProcessForPane(rootPid: number, processes: readonly ProcessEntry[]): number | null {
  const agent = agentProcessForPane(rootPid, processes);
  return agent?.runtime === "codex" ? agent.pid : null;
}

type FileMatch = (path: string) => unknown;

export function parseCodexOpenFiles(output: string, match: FileMatch = extractSessionUuid): Map<number, string[]> {
  const result = new Map<number, string[]>();
  let pid = 0;
  for (const field of output.split(/\r?\n/)) {
    if (/^p\d+$/.test(field)) pid = Number(field.slice(1));
    else if (pid && field.startsWith("n") && match(field.slice(1))) {
      const paths = result.get(pid) ?? [];
      if (!paths.includes(field.slice(1))) paths.push(field.slice(1));
      result.set(pid, paths);
    }
  }
  return result;
}

// Linux names every open file under /proc/<pid>/fd, so no lsof is needed.
async function procOpenRollouts(pids: number[], match: FileMatch): Promise<Map<number, string[]>> {
  const result = new Map<number, string[]>();
  await Promise.all(pids.map(async (pid) => {
    const descriptors = await fs.readdir(`/proc/${pid}/fd`).catch(() => [] as string[]);
    const targets = await Promise.all(descriptors.map((fd) => fs.readlink(`/proc/${pid}/fd/${fd}`).catch(() => "")));
    const paths = [...new Set(targets.filter((target) => target.startsWith("/") && match(target)))];
    if (paths.length > 0) result.set(pid, paths);
  }));
  return result;
}

export async function openRollouts(pids: number[], match: FileMatch = extractSessionUuid): Promise<Map<number, string[]> | null> {
  if (pids.length === 0) return new Map();
  if (process.platform === "win32") return null;
  if (process.platform === "linux") return procOpenRollouts(pids, match);
  return new Promise((resolve) => {
    execFile(process.platform === "darwin" ? "/usr/sbin/lsof" : "lsof",
      ["-nP", "-a", "-p", pids.join(","), "-Fpn"],
      { timeout: 1500, maxBuffer: 2 * 1024 * 1024, windowsHide: true },
      (error, stdout) => resolve(error ? null : parseCodexOpenFiles(stdout, match)));
  });
}

type OpenChild = { id: string; name: string; transcriptPath: string };
type OpenSession = { sessionId: string; transcriptPath: string; cwd: string };

// Codex keeps finished children open for follow-ups. Its on-disk family tree
// still names evicted agents, so only consider files held by this pane's CLI.
const residents = new Map<string, {
  session: OpenSession; children: OpenChild[]; requested: boolean; paths: string[];
}>();

export function openCodexChildren(paneId: string, sessionId: string, transcriptPath?: string): readonly OpenChild[] {
  const snapshot = residents.get(paneId);
  if (!snapshot || snapshot.session.sessionId !== sessionId || snapshot.session.transcriptPath !== transcriptPath) return [];
  snapshot.requested = true;
  return snapshot.children;
}

export async function sessionFromOpenRollouts(paths: readonly string[], explicitHome?: string): Promise<OpenSession | null> {
  return (await inspectRollouts(paths, explicitHome))?.session ?? null;
}

async function inspectRollouts(paths: readonly string[], explicitHome?: string) {
  const agents = new Map<string, { parent: string; name: string; transcriptPath: string }>();
  const candidates = await Promise.all(paths.map(async (path) => {
    let handle: Awaited<ReturnType<typeof fs.open>> | undefined;
    try {
      // lsof supplies the actual file, including custom CODEX_HOME locations.
      // Validate the date-bucket shape and metadata before adopting its ID.
      if (!/[\\/]sessions[\\/]\d{4}[\\/]\d{2}[\\/]\d{2}[\\/]rollout-/.test(path)) return null;
      let home = path;
      for (let i = 0; i < 5; i++) home = dirname(home);
      resolveCodexTranscriptPath(path, home, { requireExisting: true });
      let transcriptPath = path;
      if (explicitHome) {
        const { sessionsRoot } = resolveCodexHomePaths(explicitHome);
        const realRoot = await fs.realpath(sessionsRoot);
        const realPath = await fs.realpath(path);
        if (!pathIsInsideCodexHome(realRoot, realPath)) return null;
        // macOS reports /private/var through lsof even when CODEX_HOME uses
        // /var. Persist the selected home's spelling for the resume probe.
        transcriptPath = resolveCodexTranscriptPath(join(sessionsRoot, relative(realRoot, realPath)), explicitHome);
      }
      handle = await fs.open(path, "r");
      const entry = await readRolloutHeader(handle) as {
        type?: string; payload?: { source?: unknown; originator?: unknown; cwd?: unknown; id?: string };
      } | null;
      const meta = entry?.payload;
      const sessionId = extractSessionUuid(path);
      if (entry?.type !== "session_meta" || typeof meta?.cwd !== "string" || !meta.cwd || !sessionId ||
          meta.id?.toLowerCase() !== sessionId.toLowerCase()) return null;
      if (!isInteractiveCodexSource(meta.source, meta.originator)) {
        const source = meta.source as { subagent?: { thread_spawn?: { parent_thread_id?: string; agent_path?: string } } };
        const spawn = source?.subagent?.thread_spawn;
        const path = spawn?.agent_path;
        if (typeof path === "string" && /^\/root\/[\w./-]{1,128}$/.test(path) && typeof spawn?.parent_thread_id === "string") {
          agents.set(sessionId, { parent: spawn.parent_thread_id, name: path.slice(6), transcriptPath });
        }
        return null;
      }
      const stat = await handle.stat();
      return { sessionId, transcriptPath, cwd: meta.cwd as string, modified: stat.mtimeMs };
    } catch {
      return null;
    } finally {
      await handle?.close().catch(() => undefined);
    }
  }));
  // Codex can retain a previous conversation's descriptor after /resume.
  // Only files held by this process compete, never another pane's transcript.
  const found = candidates.filter((entry) => entry !== null).sort((a, b) => b.modified - a.modified)[0];
  if (!found) return null;
  const session = { sessionId: found.sessionId, transcriptPath: found.transcriptPath, cwd: found.cwd };
  const children: OpenChild[] = [];
  const parents = new Set([session.sessionId]);
  for (const parent of parents) {
    for (const [id, agent] of agents) {
      if (agent.parent !== parent || parents.has(id)) continue;
      children.push({ id, name: agent.name, transcriptPath: agent.transcriptPath });
      parents.add(id);
    }
  }
  return { session, children };
}

// A Codex whose session was found keeps it until /resume, which opens
// another rollout. Idle panes keep the long interval to avoid an lsof
// on every refresh. Input can switch only the pane it landed in.
const FOUND_RECHECK_MS = 60_000;

export function createCodexSessionTracker(deps: {
  panes: () => CodexTrackedPane[];
  codexHome?: () => string;
  processes?: (rootPids: number[]) => Promise<readonly ProcessEntry[] | null>;
  files?: (pids: number[]) => Promise<Map<number, string[]> | null>;
  latest?: (paneId: string) => SessionStartRecord | null;
  record?: (record: SessionStartRecord) => void;
  now?: () => number;
}) {
  const observed = new Map<string, CodexTrackedPane>();
  // Codex pid -> when its session was last found from its open files.
  const foundAt = new Map<number, number>();
  const clock = deps.now ?? Date.now;
  let pending: Promise<void> | null = null;
  let timer: NodeJS.Timeout | null = null;
  let revision = 0;
  const latest = deps.latest ?? latestSessionStart;
  const record = deps.record ?? recordSessionStart;
  // `force` reads every Codex's open files now, past the found back-off: the
  // shutdown snapshot must hold the session a /resume just switched to.
  const refresh = (force = false): Promise<void> => {
    if (pending) {
      if (!force) return pending;
      // After the running read, unless shutdown gave up on it meanwhile.
      const calledRevision = revision;
      return pending.then(() => (revision === calledRevision ? refresh(true) : undefined));
    }
    const startedRevision = revision;
    pending = (async () => {
      const panes = deps.panes();
      if (panes.length === 0 && observed.size === 0) return;
      const roots = panes.map((pane) => pane.pid);
      const processes = await (deps.processes ?? ((pids: number[]) => processesUnder(pids, 2000)))(roots);
      if (!processes) return;
      const live = panes.map((pane) => ({ pane, pid: codexProcessForPane(pane.pid, processes) }));
      const livePids = new Set(live.flatMap(({ pid }) => pid ? [pid] : []));
      for (const pid of foundAt.keys()) if (!livePids.has(pid)) foundAt.delete(pid);
      const startedAt = clock();
      const checkChildren = new Set<number>();
      const probe = live.flatMap(({ pane, pid }) => {
        if (!pid) return [];
        const prior = observed.get(pane.paneId);
        const age = startedAt - (foundAt.get(pid) ?? -Infinity);
        if (force || prior?.generationId !== pane.generationId || prior.inputRevision !== pane.inputRevision ||
            prior.agentRevision !== pane.agentRevision || age >= FOUND_RECHECK_MS) return [pid];
        const snapshot = residents.get(pane.paneId);
        if (!snapshot?.requested || !snapshot.children.length || age < 6_000) return [];
        checkChildren.add(pid);
        return [pid];
      });
      const files = await (deps.files ?? openRollouts)(probe);
      if (revision !== startedRevision) return;
      for (const { pane, pid } of live) {
        if (!pid || !files || !probe.includes(pid)) continue;
        const paths = files.get(pid) ?? [];
        const prior = residents.get(pane.paneId);
        // A visible list needs only a descriptor check until the set changes.
        if (checkChildren.has(pid) && prior && prior.paths.length === paths.length &&
            paths.every(path => prior.paths.includes(path))) {
          prior.requested = false;
          continue;
        }
        const snapshot = await inspectRollouts(paths, deps.codexHome?.());
        const session = snapshot?.session;
        if (revision !== startedRevision) return;
        if (!snapshot || !session || !deps.panes().some((now) => now.paneId === pane.paneId && now.generationId === pane.generationId)) {
          residents.delete(pane.paneId);
          continue;
        }
        if (snapshot.children.length) residents.set(pane.paneId, { ...snapshot, requested: false, paths: [...paths] });
        else residents.delete(pane.paneId);
        foundAt.set(pid, startedAt);
        observed.set(pane.paneId, pane);
        const previous = latest(pane.paneId);
        if (previous?.runtime === "codex" && previous.sessionId === session.sessionId &&
            previous.transcriptPath === session.transcriptPath && previous.active === true && !previous.restoreOnBoot) continue;
        record({ ...session, paneId: pane.paneId, runtime: "codex", active: true,
          nativeCodexProfileId: pane.nativeCodexProfileId, source: "process",
          timestamp: new Date().toISOString() });
      }
      for (const paneId of observed.keys()) {
        if (live.some((entry) => entry.pane.paneId === paneId && entry.pid !== null)) continue;
        observed.delete(paneId);
        residents.delete(paneId);
        const previous = latest(paneId);
        if (previous?.runtime === "codex" && previous.active === true) {
          const { restoreOnBoot: _, ...persisted } = previous;
          record({ ...persisted, active: false, timestamp: new Date().toISOString() });
        }
      }
    })().catch(() => undefined).finally(() => { pending = null; });
    return pending;
  };
  return {
    refresh: () => refresh(),
    start() { if (!timer) { timer = setInterval(() => { void refresh(); }, 3000); timer.unref(); } },
    stop() { if (timer) clearInterval(timer); timer = null; revision += 1; },
    async flush() {
      if (timer) clearInterval(timer);
      timer = null;
      let deadline: NodeJS.Timeout | undefined;
      await Promise.race([refresh(true), new Promise<void>((resolve) => { deadline = setTimeout(resolve, 1000); })]);
      if (deadline) clearTimeout(deadline);
      // A slow process listing must not outlive the shutdown snapshot and
      // mark sessions inactive after shutdown kills their PTYs.
      revision += 1;
    },
  };
}

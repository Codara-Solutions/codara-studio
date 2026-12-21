import { constants, promises as fs } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join } from "node:path";
import { latestSessionStart, recordSessionStart } from "./agent-session-registry";
import { agentProcessForPane, openRollouts, type CodexTrackedPane } from "./codex-session-tracker";
import { processesUnder } from "./owned-process-tree";
import { ompSessionBucket, ompSessionsDir } from "./omp-session-paths";
export { ompAgentDir } from "./omp-session-paths";

const SESSION_NAME = /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z_([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})\.jsonl$/i;
type Binding = { sessionId: string; cwd: string; transcriptPath: string };

// OMP keeps the writer open for the life of a file session, including a
// resumed one. Workers may own other files in the same project.
export function ompOpenFiles(pids: number[]) {
  return openRollouts(pids, path => SESSION_NAME.test(basename(path)));
}

export async function ompOpenSession(paths: readonly string[], root = ompSessionsDir()): Promise<Binding | null> {
  if (!paths.length) return null;
  const realRoot = await fs.realpath(root).catch(() => null);
  if (!realRoot) return null;
  const matches: Binding[] = [];
  for (const path of new Set(paths)) {
    const id = SESSION_NAME.exec(basename(path))?.[1];
    if (!id) continue;
    const real = await fs.realpath(path).catch(() => null);
    if (!real || dirname(dirname(real)) !== realRoot || basename(real) !== basename(path)) continue;
    const handle = await fs.open(real, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(() => null);
    if (!handle) continue;
    try {
      if (!(await handle.stat()).isFile()) continue;
      const { buffer, bytesRead } = await handle.read(Buffer.alloc(65536), 0, 65536, 0);
      const lines = buffer.toString("utf8", 0, bytesRead).split("\n", 3);
      const first = JSON.parse(lines[0]);
      const header = first.type === "title" ? JSON.parse(lines[1]) : first;
      if (header.type === "session" && header.id === id && typeof header.cwd === "string" && isAbsolute(header.cwd)) {
        matches.push({ sessionId: id, cwd: header.cwd, transcriptPath: real });
      }
    } catch {
      // Partial or malformed headers cannot establish a pane's identity.
    } finally {
      await handle.close();
    }
  }
  return matches.length === 1 ? matches[0] : null;
}

export async function findOmpSessionFile(cwd: string, sessionId: string, root = ompSessionsDir()): Promise<string | null> {
  const canonical = await fs.realpath(cwd).catch(() => cwd);
  const [home, temp] = await Promise.all([homedir(), tmpdir()].map(base => fs.realpath(base).catch(() => base)));
  const dir = ompSessionBucket(canonical, root, home, temp);
  const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
  const paths = entries.filter(entry => entry.isFile() && SESSION_NAME.exec(entry.name)?.[1] === sessionId)
    .map(entry => join(dir, entry.name));
  const binding = await ompOpenSession(paths, root);
  return binding && (binding.cwd === cwd || await fs.realpath(binding.cwd).catch(() => null) === canonical)
    ? binding.transcriptPath : null;
}

export function createOmpSessionTracker(deps: {
  panes: () => CodexTrackedPane[];
  processes?: typeof processesUnder;
  files?: typeof ompOpenFiles;
  sessionsDir?: () => string;
  latest?: typeof latestSessionStart;
  record?: typeof recordSessionStart;
}) {
  const observed = new Set<string>();
  const latest = deps.latest ?? latestSessionStart;
  const record = deps.record ?? recordSessionStart;
  let generation = 0;
  let pending: Promise<void> | undefined;
  let timer: NodeJS.Timeout | undefined;
  async function poll(epoch: number) {
    const panes = deps.panes();
    if (!panes.length && !observed.size) return;
    const tree = await (deps.processes ?? processesUnder)(panes.map(pane => pane.pid), 2000);
    if (!tree) return;
    const live = panes.flatMap(pane => {
      const agent = agentProcessForPane(pane.pid, tree);
      return agent?.runtime === "omp" ? [{ pane, pid: agent.pid }] : [];
    });
    const files = await (deps.files ?? ompOpenFiles)(live.map(entry => entry.pid));
    if (!files || epoch !== generation) return;
    const root = deps.sessionsDir?.() ?? ompSessionsDir();
    const bound = new Set<string>();
    for (const { pane, pid } of live) {
      const binding = await ompOpenSession(files.get(pid) ?? [], root);
      if (epoch !== generation) return;
      if (!binding || !deps.panes().some(now => now.paneId === pane.paneId && now.generationId === pane.generationId)) continue;
      observed.add(pane.paneId);
      bound.add(pane.paneId);
      const last = latest(pane.paneId);
      if (last?.runtime === "omp" && last.active && !last.restoreOnBoot &&
          last.sessionId === binding.sessionId && last.transcriptPath === binding.transcriptPath) continue;
      record({ ...binding, paneId: pane.paneId, runtime: "omp", active: true, source: "process", timestamp: new Date().toISOString() });
    }
    for (const paneId of observed) {
      if (bound.has(paneId)) continue;
      observed.delete(paneId);
      const last = latest(paneId);
      if (last?.runtime === "omp" && last.active) {
        const { restoreOnBoot: _, ...persisted } = last;
        record({ ...persisted, active: false, timestamp: new Date().toISOString() });
      }
    }
  }
  const refresh = () => pending ??= poll(generation).catch(() => undefined).finally(() => { pending = undefined; });
  const stop = () => { clearInterval(timer); timer = undefined; generation++; };
  return {
    refresh, stop,
    start() { timer ??= setInterval(() => { void refresh(); }, 3000); timer.unref(); },
    async flush() {
      clearInterval(timer);
      timer = undefined;
      let timeout: NodeJS.Timeout | undefined;
      await Promise.race([refresh(), new Promise<void>(done => { timeout = setTimeout(done, 1000); })]);
      clearTimeout(timeout);
      generation++;
    },
  };
}

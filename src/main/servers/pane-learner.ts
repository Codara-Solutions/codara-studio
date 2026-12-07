// Learns dev servers started in terminal panes: the user's own shell, one an
// agent opened with codara_terminal_create, or an agent CLI's pane whose own
// shell tool started one. When a local URL shows up in a pane's output and
// the process listening on that port runs in that same pane, the keeper
// remembers how to start it again (command, folder, port, URL), and a pane an
// agent created passes from the agent's run to the workspace, so that agent
// ending or restarting no longer closes it.
//
// The command comes from the shell's own report (OSC 633;E, sent by zsh and
// PowerShell) when there is one, and otherwise from the listening process's
// command line (bash sends no report, and an agent's tool runs no prompt).

import { runtimeFromCommandLine, runtimeFromProcessCommand } from "@shared/agent-patterns";

import { completeLines, findLocalUrls, shellReports } from "./detect";

export interface LearnerPane {
  paneId: string;
  workspaceId: string;
  cwd?: string;
  /** "shell" for a plain shell, else the agent CLI the pane was opened for. */
  profile?: string;
}

/** Who listens on a port: its process, and the pane that process runs in (null for none). */
export interface PortHolder {
  pid: number;
  paneId: string | null;
}

export interface PaneLearnerDeps {
  listPanes(): Promise<LearnerPane[]>;
  tap(paneId: string, listener: (chunk: string | Buffer) => void): () => void;
  sessionCwd(paneId: string): string | null;
  /** The pane's latest output, for a pane the learner starts watching late. */
  recentOutput(paneId: string): string;
  isKeeperSession(paneId: string): boolean;
  portAnswers(port: number): Promise<boolean>;
  /** Undefined when the platform cannot tell. */
  portHolder(port: number): Promise<PortHolder | undefined>;
  /** A process's command line as one shell line, and its working folder. */
  processCommand(pid: number): Promise<{ command: string; cwd: string | null } | null>;
  learn(input: {
    workspaceId: string;
    paneId: string;
    command: string;
    cwd: string;
    url: string;
    port: number;
    pid: number | null;
    source: "agent" | "user";
  }): Promise<string | null>;
  /** Created through terminal.create: hand it to the workspace and report true. */
  adoptAgentPane(paneId: string): boolean;
  sleep(ms: number): Promise<void>;
}

const SCAN_KEEP = 4_096;
const READY_PROBES = 12;
const READY_PROBE_MS = 250;
const MAX_SEEN_PORTS = 32;
// A command finished (OSC 133;D or 633;D): what it printed no longer runs.
const COMMAND_DONE_G = /\x1b\](?:133|633);D(?:;|\x07|\x1b\\)/g;
const OSC_OPEN_BYTES = Buffer.from([0x1b, 0x5d]);

function hasAsciiWordIgnoreCase(buf: Buffer, lower: string): boolean {
  const n = lower.length;
  const end = buf.length - n;
  if (end < 0) return false;
  const firstLo = lower.charCodeAt(0);
  const firstHi = firstLo - 32;
  for (let i = 0; i <= end; i += 1) {
    const b = buf[i];
    if (b !== firstLo && b !== firstHi) continue;
    let matched = true;
    for (let j = 1; j < n; j += 1) {
      const c = buf[i + j] | 0x20;
      if (c !== lower.charCodeAt(j)) {
        matched = false;
        break;
      }
    }
    if (matched) return true;
  }
  return false;
}

// Fast raw-Buffer prefilter so binary/spinner floods with no URL or OSC marker
// bytes skip TextDecoder UTF-8 decoding and string allocations altogether.
function rawChunkMayCarrySignal(buf: Buffer): boolean {
  const len = buf.length;
  if (len === 0) return false;
  if (buf.indexOf(0x3a) !== -1) return true; // ':'
  if (buf.indexOf(0x2f) !== -1) return true; // '/'
  if (buf.indexOf(OSC_OPEN_BYTES) !== -1) return true; // ESC ]
  if (buf[len - 1] === 0x1b) return true; // possible split ESC ]
  if (hasAsciiWordIgnoreCase(buf, "http")) return true;
  if (hasAsciiWordIgnoreCase(buf, "localhost")) return true;
  return false;
}

function lastMatchIndex(text: string, pattern: RegExp): number {
  let index = -1;
  for (const match of text.matchAll(pattern)) index = match.index ?? index;
  return index;
}

interface Watched {
  workspaceId: string;
  /** The pane was opened for an agent CLI. */
  agentPane: boolean;
  cwd: string | null;
  /** The command line the shell last reported, unless it started an agent CLI. */
  command: string | null;
  /** The shell's last report was an agent CLI. */
  agentCommand: boolean;
  /** Ports already learned or found to be another process's, since the last command. */
  seen: Set<number>;
  pending: boolean;
  /**
   * A "://" arrived that no scan has covered yet. Agent CLIs redraw their
   * screens many times a second; only output that can hold a URL is scanned.
   */
  urlPending: boolean;
  carry: string;
  scan: string;
  decoder: TextDecoder | null;
  utf8Carry: boolean;
  off: () => void;
}

export function createPaneLearner(deps: PaneLearnerDeps) {
  const watched = new Map<string, Watched>();

  async function confirm(paneId: string, pane: Watched, url: string, port: number): Promise<void> {
    const reported = pane.agentCommand ? null : pane.command;
    for (let attempt = 0; attempt < READY_PROBES; attempt += 1) {
      if (watched.get(paneId) !== pane) return;
      if (await deps.portAnswers(port).catch(() => false)) {
        const holder = await deps.portHolder(port).catch(() => undefined);
        // A URL an agent or a log merely printed belongs to some other process.
        if (holder && holder.paneId !== paneId) return;
        // Without knowing the listener, only a shell's own report ties the
        // URL to this pane, and an agent pane never makes one.
        if (!holder && (!reported || pane.agentPane)) return;
        let command = reported;
        let cwd = pane.cwd ?? deps.sessionCwd(paneId);
        if (!command && holder) {
          const info = await deps.processCommand(holder.pid).catch(() => null);
          if (!info) return;
          // An agent CLI listening itself (the login callback `codex login`
          // prints, say) is not a server to start again.
          if (runtimeFromProcessCommand(info.command) || runtimeFromCommandLine(info.command)) return;
          command = info.command;
          cwd = info.cwd ?? cwd;
        }
        if (!command || !cwd) return;
        const adopted = deps.adoptAgentPane(paneId);
        await deps.learn({
          workspaceId: pane.workspaceId,
          paneId,
          command,
          cwd,
          url,
          port,
          pid: holder?.pid ?? null,
          source: adopted || pane.agentPane || pane.agentCommand ? "agent" : "user",
        });
        return;
      }
      await deps.sleep(READY_PROBE_MS);
    }
    // Never answered: a later mention may come once it does.
    pane.seen.delete(port);
    pane.urlPending = true;
  }

  function onChunk(paneId: string, pane: Watched, rawChunk: string | Buffer): void {
    let chunk: string;
    if (typeof rawChunk === "string") {
      chunk = rawChunk;
    } else {
      if (rawChunk.length === 0) return;
      const mustDecode =
        pane.utf8Carry ||
        pane.carry.length > 0 ||
        pane.urlPending ||
        pane.scan.endsWith(":") ||
        pane.scan.endsWith(":/") ||
        rawChunkMayCarrySignal(rawChunk);
      if (!mustDecode) return;
      pane.decoder ??= new TextDecoder();
      chunk = pane.decoder.decode(rawChunk, { stream: true });
      pane.utf8Carry = rawChunk[rawChunk.length - 1] >= 0x80;
    }
    if (chunk.length === 0) return;
    const hasCarry = pane.carry.length > 0;
    let text: string;
    let hasOsc: boolean;
    if (!hasCarry && !chunk.includes("\x1b]") && !chunk.endsWith("\x1b")) {
      text = chunk;
      hasOsc = false;
    } else {
      text = hasCarry ? pane.carry + chunk : chunk;
      // An OSC report (or its opening ESC) split across chunks waits for its terminator.
      const open = text.lastIndexOf("\x1b]");
      if (open >= 0 && !/[\x07]|\x1b\\/.test(text.slice(open + 2))) {
        pane.carry = text.slice(open).slice(-SCAN_KEEP);
        text = text.slice(0, open);
      } else if (text.endsWith("\x1b")) {
        pane.carry = "\x1b";
        text = text.slice(0, -1);
      } else {
        pane.carry = "";
      }
      hasOsc = text.includes("\x1b]");
    }
    if ((pane.scan.slice(-2) + text).includes("://")) pane.urlPending = true;
    if (hasOsc) {
      const reports = shellReports(text);
      if (reports.cwds.length) pane.cwd = reports.cwds[reports.cwds.length - 1];
      const started = text.lastIndexOf("\x1b]633;E;");
      const done = lastMatchIndex(text, COMMAND_DONE_G);
      if (done > started) {
        pane.command = null;
        pane.agentCommand = false;
        pane.seen.clear();
        pane.scan = text.slice(done).slice(-SCAN_KEEP);
      } else if (reports.commands.length) {
        const command = reports.commands[reports.commands.length - 1];
        // An agent CLI typed in a shell prints URLs of servers it did not start.
        pane.agentCommand = runtimeFromCommandLine(command) !== null;
        pane.command = pane.agentCommand ? null : command;
        pane.seen.clear();
        pane.scan = text.slice(Math.max(started, 0)).slice(-SCAN_KEEP);
      } else {
        pane.scan += text;
        if (pane.scan.length > SCAN_KEEP * 2) pane.scan = pane.scan.slice(-SCAN_KEEP);
      }
    } else {
      pane.scan += text;
      if (pane.scan.length > SCAN_KEEP * 2) pane.scan = pane.scan.slice(-SCAN_KEEP);
    }
    if (pane.pending || !pane.urlPending) return;
    if (pane.scan.length > SCAN_KEEP) pane.scan = pane.scan.slice(-SCAN_KEEP);
    const complete = completeLines(pane.scan);
    const unseen = findLocalUrls(complete).filter((found) => !pane.seen.has(found.port));
    // Scanned again with the next output while a URL waits behind the one
    // confirmed now or on a line that has not ended.
    pane.urlPending = unseen.length > 1 || pane.scan.slice(complete.length).includes("://");
    const next = unseen[0];
    if (!next) return;
    if (pane.seen.size >= MAX_SEEN_PORTS) pane.seen.clear();
    pane.seen.add(next.port);
    pane.pending = true;
    void confirm(paneId, pane, next.url, next.port)
      .catch(() => undefined)
      .finally(() => {
        pane.pending = false;
      });
  }

  /** Watches new panes and lets go of closed ones. */
  async function sync(): Promise<void> {
    const panes = await deps.listPanes();
    const live = new Set<string>();
    for (const pane of panes) {
      if (deps.isKeeperSession(pane.paneId)) continue;
      live.add(pane.paneId);
      if (watched.has(pane.paneId)) continue;
      const entry: Watched = {
        workspaceId: pane.workspaceId,
        agentPane: !!pane.profile && pane.profile !== "shell",
        cwd: pane.cwd ?? null,
        command: null,
        agentCommand: false,
        seen: new Set(),
        pending: false,
        urlPending: false,
        carry: "",
        scan: "",
        decoder: null,
        utf8Carry: false,
        off: () => undefined,
      };
      watched.set(pane.paneId, entry);
      entry.off = deps.tap(pane.paneId, (chunk) => onChunk(pane.paneId, entry, chunk));
      const recent = deps.recentOutput(pane.paneId);
      if (recent) onChunk(pane.paneId, entry, recent);
    }
    for (const [paneId, entry] of watched) {
      if (live.has(paneId)) continue;
      entry.off();
      watched.delete(paneId);
    }
  }

  function dispose(): void {
    for (const entry of watched.values()) entry.off();
    watched.clear();
  }

  return { sync, dispose, watchedCount: () => watched.size };
}

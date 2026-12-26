import { randomUUID } from "node:crypto";
import {
  GUEST_SESSION_AGENTS,
  GUEST_SESSION_MAX_OFFSET,
  GUEST_SESSION_PAGE,
  GUEST_SESSION_QUERY_MAX,
  type GuestSessionAgent,
  type GuestSessionFailure,
  type GuestSessionPage,
  type GuestSessionPreview,
  type GuestSessionRef,
  type GuestSessionResult,
  type GuestSessionRow,
} from "@shared/guest-sessions";
import { parseRemotePath, type RemoteHostConfig } from "@shared/remote";
import { isSafeSessionId } from "@shared/session-search";
import { plainTerminalText } from "@shared/terminal-text";
import type { Workspace } from "@shared/types";
import { CREDENTIAL_RULES, redactCredentials } from "../diagnostics/redact";
import type { ExecOptions, ExecResult } from "./connections";
import { GUEST_SESSION_PROBE } from "./guest-session-probe";
import { execScript } from "./remote-agents";

// Past sessions of an SSH workspace. The guest searches its own transcripts
// (guest-session-probe.ts) and answers one bounded page. This side keeps no
// row, search or session id, and never logs one: errors become a fixed reason,
// because a message could quote the guest.
//
// The renderer names a workspace and a guest digest, never a host, folder or
// session id. A resume is checked on the guest again, and its command waits
// here under a single-use ticket until the new pane claims it on the same
// verified host.

interface GuestConnection {
  readonly host: RemoteHostConfig;
  readonly verifiedHostKey?: string;
  exec(command: string, opts: ExecOptions): Promise<ExecResult>;
}

export interface GuestSessionDeps {
  workspace(id: string): Workspace | undefined;
  /** The host's connection when it is already open. Never dials. */
  connection(hostId: string): Promise<GuestConnection | null>;
  now?: () => number;
}

interface Route {
  conn: GuestConnection;
  cwd: string;
  path: string;
  hostKey: string;
  current(): boolean;
}

export interface GuestStartup {
  command: string;
  hostKey: string;
}

interface Ticket extends GuestStartup {
  workspaceId: string;
  cwd: string;
  expires: number;
}

interface DeleteTicket extends GuestSessionRef {
  connection: WeakRef<GuestConnection>;
  workspaceId: string;
  hostKey: string;
  cwd: string;
  version: string;
  expires: number;
}

const MARK = "\n@@codara-sessions\n";
const TICKET_MS = 60_000;
const MAX_ACTIVE = 4;
// Double quotes only: execScript's single quotes then survive every login
// shell, fish included. The program and the request both arrive on stdin, so
// neither shows in the guest's process list.
const COMMAND = execScript(
  'command -v python3 >/dev/null 2>&1 || exit 127; exec python3 -I -S -c "import json,sys;exec(json.loads(sys.stdin.buffer.readline().decode()))"',
);

const RESUME: Record<GuestSessionAgent, (id: string) => string> = {
  pi: (id) => `pi --session ${id}`,
  omp: (id) => `omp --resume ${id}`,
  claude: (id) => `claude --dangerously-skip-permissions --resume ${id}`,
  codex: (id) => `codex resume ${id} --yolo`,
  grok: (id) => `grok --yolo --resume ${id}`,
};

class Refused extends Error {
  constructor(readonly reason: GuestSessionFailure) {
    super(reason);
  }
}

function isAgent(value: unknown): value is GuestSessionAgent {
  return (GUEST_SESSION_AGENTS as readonly unknown[]).includes(value);
}

function isKey(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
}

function text(value: unknown, max: number): string {
  if (typeof value !== "string") throw new Refused("failed");
  return redactCredentials(plainTerminalText(value)).slice(0, max);
}

function reference(raw: unknown): GuestSessionRef {
  const ref = raw as Partial<GuestSessionRef> | null;
  if (!isAgent(ref?.agent) || !isKey(ref?.key)) throw new Refused("failed");
  return { agent: ref.agent, key: ref.key };
}

export function createGuestSessions(deps: GuestSessionDeps) {
  const now = deps.now ?? Date.now;
  const tickets = new Map<string, Ticket>();
  const deletions = new Map<string, DeleteTicket>();
  const removing = new Set<string>();
  const launching = new Map<string, number>();
  let active = 0;

  async function route(workspaceId: unknown): Promise<Route> {
    if (typeof workspaceId !== "string" || !workspaceId) throw new Refused("failed");
    const ws = deps.workspace(workspaceId);
    const parts = ws?.remote && parseRemotePath(ws.cwd);
    if (!ws || !parts || parts.hostId !== ws.remote?.hostId || /[\x00-\x1f\x7f]/.test(parts.path)) {
      throw new Refused("failed");
    }
    const cwd = ws.cwd;
    const conn = await deps.connection(parts.hostId);
    const hostKey = conn?.verifiedHostKey;
    if (!conn || !hostKey || conn.host.id !== parts.hostId) throw new Refused("offline");
    return {
      conn, hostKey, cwd, path: parts.path,
      current: () => {
        const latest = deps.workspace(workspaceId);
        return latest?.cwd === cwd && latest.remote?.hostId === parts.hostId && conn.verifiedHostKey === hostKey;
      },
    };
  }

  async function ask(to: Route, request: object): Promise<Record<string, unknown>> {
    if (active >= MAX_ACTIVE) throw new Refused("failed");
    active += 1;
    try {
      const result = await to.conn.exec(COMMAND, {
        stdin: `${JSON.stringify(GUEST_SESSION_PROBE)}\n${JSON.stringify({ ...request, cwd: to.path, redact: CREDENTIAL_RULES })}\n`,
        timeoutMs: 15_000, maxBuffer: 512 * 1024, quiet: true, stillAttached: to.current,
      });
      if (!to.current()) throw new Refused("offline");
      if (result.code === 127) throw new Refused("python");
      if (result.code === 3) throw new Refused("gone");
      if (result.code === 4) throw new Refused("busy");
      if (result.code === 5) throw new Refused("linked");
      if (result.code === 6) throw new Refused("unreadable");
      const at = result.stdout.lastIndexOf(MARK);
      if (result.code !== 0 || at < 0) throw new Refused("failed");
      const answer: unknown = JSON.parse(result.stdout.slice(at + MARK.length));
      if (!answer || typeof answer !== "object") throw new Refused("failed");
      return answer as Record<string, unknown>;
    } finally {
      active -= 1;
    }
  }

  async function answer<T>(run: () => Promise<T>): Promise<GuestSessionResult<T>> {
    try {
      return { ok: true, value: await run() };
    } catch (error) {
      return { ok: false, reason: error instanceof Refused ? error.reason : "failed" };
    }
  }

  function row(raw: unknown, workspaceId: string, to: Route): GuestSessionRow {
    const item = raw as (Partial<GuestSessionRow> & { version?: unknown }) | null;
    const { agent, key } = reference(item);
    if (!Number.isSafeInteger(item?.at)) throw new Refused("failed");
    let deleteTicket: string | undefined;
    if ((agent === "pi" || agent === "omp") && isKey(item?.version)) {
      if (deletions.size >= 512) deletions.delete(deletions.keys().next().value!);
      deleteTicket = randomUUID();
      deletions.set(deleteTicket, {
        workspaceId, agent, key, version: item.version, cwd: to.cwd, hostKey: to.hostKey,
        connection: new WeakRef(to.conn), expires: now() + 10 * TICKET_MS,
      });
    }
    return {
      deleteTicket,
      agent, key, at: item!.at!, title: text(item!.title, 160),
      snippet: item!.snippet === null ? null : text(item!.snippet, 300),
    };
  }

  return {
    list: (workspaceId: unknown, query: unknown, offset: unknown, agents: unknown = []) => answer(async (): Promise<GuestSessionPage> => {
      if (typeof query !== "string" || query.length > GUEST_SESSION_QUERY_MAX ||
          !Array.isArray(agents) || agents.length > GUEST_SESSION_AGENTS.length || !agents.every(isAgent) ||
          !Number.isSafeInteger(offset) || Number(offset) < 0 || Number(offset) > GUEST_SESSION_MAX_OFFSET) {
        throw new Refused("failed");
      }
      const to = await route(workspaceId);
      const raw = await ask(to, { op: "list", query, agents, offset, limit: GUEST_SESSION_PAGE });
      if (!Array.isArray(raw.rows) || raw.rows.length > GUEST_SESSION_PAGE) throw new Refused("failed");
      return {
        rows: raw.rows.map((item) => row(item, workspaceId as string, to)),
        more: raw.more === true && Number(offset) + GUEST_SESSION_PAGE <= GUEST_SESSION_MAX_OFFSET,
        partial: raw.partial === true,
      };
    }),

    remove: (workspaceId: unknown, ref: unknown) => answer(async (): Promise<true> => {
      const { agent, key } = reference(ref);
      const id = (ref as GuestSessionRow).deleteTicket;
      const ticket = id && deletions.get(id);
      if (id) deletions.delete(id);
      if (!ticket || ticket.key !== key || ticket.agent !== agent || ticket.workspaceId !== workspaceId ||
          ticket.expires <= now()) throw new Refused("gone");
      const to = await route(workspaceId);
      if (ticket.cwd !== to.cwd || ticket.hostKey !== to.hostKey || ticket.connection.deref() !== to.conn ||
          !to.current()) throw new Refused("gone");
      if (removing.has(key) || (launching.get(key) ?? 0) > now()) throw new Refused("busy");
      removing.add(key);
      try {
        const raw = await ask(to, { op: "remove", agent, key, version: ticket.version });
        if (raw.removed !== ticket.version) throw new Refused("unknown");
        return true;
      } catch (error) {
        // A dropped reply could mean the unlink succeeded. Never replay it.
        if (error instanceof Refused && ["gone", "busy", "linked", "unreadable", "python"].includes(error.reason)) throw error;
        throw new Refused("unknown");
      } finally {
        removing.delete(key);
      }
    }),

    preview: (workspaceId: unknown, ref: unknown) => answer(async (): Promise<GuestSessionPreview> => {
      const raw = await ask(await route(workspaceId), { op: "preview", ...reference(ref) });
      if (!Array.isArray(raw.messages) || raw.messages.length > 12) throw new Refused("failed");
      return {
        messages: raw.messages.map((item) => {
          if (item?.role !== "user" && item?.role !== "assistant") throw new Refused("failed");
          return { role: item.role, text: text(item.text, 4000) };
        }),
        earlier: raw.earlier === true,
      };
    }),

    /** Checks the choice on the guest and answers the ticket its new pane claims. */
    resume: (workspaceId: unknown, ref: unknown) => answer(async (): Promise<string> => {
      const { agent, key } = reference(ref);
      const to = await route(workspaceId);
      if (removing.has(key)) throw new Refused("busy");
      // The CLI is invisible to the guest before its pane claims the ticket
      // and the shell actually starts it.
      for (const [k, until] of launching) if (until <= now()) launching.delete(k);
      launching.set(key, now() + 2 * TICKET_MS);
      const raw = await ask(to, { op: "resolve", agent, key });
      if (raw.agent !== agent || !isSafeSessionId(raw.id)) throw new Refused("failed");
      for (const [id, ticket] of tickets) if (ticket.expires <= now()) tickets.delete(id);
      if (tickets.size >= 16) throw new Refused("failed");
      const id = randomUUID();
      tickets.set(id, {
        command: RESUME[agent](raw.id), hostKey: to.hostKey, cwd: to.cwd,
        workspaceId: workspaceId as string, expires: now() + TICKET_MS,
      });
      return id;
    }),

    /** Works once. A pane that cannot claim its session must not start another. */
    claim(id: string, workspaceId: string | undefined, cwd: string, hostKey: string | undefined): GuestStartup {
      const ticket = tickets.get(id);
      tickets.delete(id);
      const ws = ticket && deps.workspace(ticket.workspaceId);
      if (!ticket || ticket.expires <= now() || ticket.workspaceId !== workspaceId || ticket.cwd !== cwd ||
          ws?.cwd !== cwd || !hostKey || ticket.hostKey !== hostKey) {
        throw new Error("Choose this session again from Start a session.");
      }
      return { command: ticket.command, hostKey };
    },
  };
}

export type GuestSessions = ReturnType<typeof createGuestSessions>;

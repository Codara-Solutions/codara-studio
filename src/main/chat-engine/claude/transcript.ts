import { randomUUID } from "node:crypto";
import { createReadStream, promises as fsp } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import type { SessionStoreEntry } from "@anthropic-ai/claude-agent-sdk";
import { encodeCwdForClaudeProjects } from "../../orchestration/claude-paths";
import { assertCodaraOwnedWrite, outsideWriteCapability } from "../../outside-write-guard";

const BRANCH_WRITE = outsideWriteCapability("a copy of a Claude conversation the user branched or rewound in Chat");

/** One row of a Claude Code transcript that Chat can use. */
export interface TranscriptEntry {
  type: string;
  subtype?: string;
  uuid: string;
  parentUuid?: string | null;
  /** Where a compacted conversation continues from. */
  logicalParentUuid?: string | null;
  isSidechain?: boolean;
  isMeta?: boolean;
  isCompactSummary?: boolean;
  /** Of a `compact_boundary` row. */
  compactMetadata?: { preTokens?: number; postTokens?: number };
  isVisibleInTranscriptOnly?: boolean;
  isApiErrorMessage?: boolean;
  error?: string;
  origin?: { kind?: string };
  timestamp?: string;
  /** Of a `system` row, such as what a local command printed. */
  content?: unknown;
  /** Of an `assistant` row: the effort it was written with. */
  effort?: unknown;
  message?: { id?: string; model?: string; role?: string; content?: unknown; usage?: Record<string, unknown> };
  attachment?: { type?: string; prompt?: unknown; source_uuid?: string; commandMode?: string };
  toolUseResult?: unknown;
}

export interface Transcript {
  /** The rows of the current conversation, oldest first. */
  entries: TranscriptEntry[];
  title?: string;
}

const configDir = (env: NodeJS.ProcessEnv) =>
  env.CLAUDE_CONFIG_DIR?.trim() || join(env.HOME || env.USERPROFILE || homedir(), ".claude");

/** Where Claude keeps the session, or null before its first message. */
export async function transcriptPath(env: NodeJS.ProcessEnv, cwd: string, sessionId: string): Promise<string | null> {
  // The id becomes a file name, so it must not lead to another folder.
  if (!/^[\w-]+$/.test(sessionId)) return null;
  const projects = join(configDir(env), "projects");
  const name = `${sessionId}.jsonl`;
  const real = await fsp.realpath(cwd).catch(() => cwd);
  const others = await fsp.readdir(projects).catch(() => []);
  // Claude shortens long folder names, and a session may have moved folders.
  for (const folder of new Set([encodeCwdForClaudeProjects(real), encodeCwdForClaudeProjects(resolve(cwd)), ...others])) {
    const path = join(projects, folder, name);
    if (await fsp.stat(path).then((stat) => stat.isFile(), () => false)) return path;
  }
  return null;
}

async function* rows(path: string): AsyncGenerator<Record<string, unknown>> {
  const input = createReadStream(path, "utf8");
  try {
    for await (const line of createInterface({ input, crlfDelay: Infinity })) {
      if (!line) continue;
      try {
        const row: unknown = JSON.parse(line);
        if (row && typeof row === "object") yield row as Record<string, unknown>;
      } catch {
        // A line cut off by a crash. Claude skips it too.
      }
    }
  } finally {
    // A reader that stops early would leave the file open.
    input.destroy();
  }
}

const isMessage = (entry: TranscriptEntry) => entry.type === "user" || entry.type === "assistant";

export function toolIds(content: unknown, type: "tool_use" | "tool_result"): string[] {
  if (!Array.isArray(content)) return [];
  return content.flatMap((block: { type?: string; id?: string; tool_use_id?: string }) => {
    const id = block?.type === type ? (type === "tool_use" ? block.id : block.tool_use_id) : undefined;
    return typeof id === "string" ? [id] : [];
  });
}

/**
 * Transcripts are append-only trees: a rewind leaves the dropped rows behind.
 * The conversation is the path from the newest message to the root. Tools that
 * ran side by side hang next to that path, so their rows are added to it.
 */
function currentConversation(all: TranscriptEntry[]): TranscriptEntry[] {
  const byId = new Map(all.map((entry) => [entry.uuid, entry]));
  const chain = new Set<string>();
  let at = [...all].reverse().find((entry) => isMessage(entry) && !entry.isSidechain);
  while (at && !chain.has(at.uuid)) {
    chain.add(at.uuid);
    at = byId.get(at.parentUuid ?? at.logicalParentUuid ?? "");
  }
  const messages = new Set<string>();
  for (const entry of all) if (entry.type === "assistant" && chain.has(entry.uuid) && entry.message?.id) messages.add(entry.message.id);
  const tools = new Set<string>();
  for (const entry of all) {
    if (entry.type !== "assistant" || entry.isSidechain || !messages.has(entry.message?.id ?? "")) continue;
    chain.add(entry.uuid);
    for (const id of toolIds(entry.message?.content, "tool_use")) tools.add(id);
  }
  return all.filter((entry) => chain.has(entry.uuid) ||
    (entry.type === "user" && !entry.isSidechain && toolIds(entry.message?.content, "tool_result").some((id) => tools.has(id))));
}

function slim(row: Record<string, unknown>): TranscriptEntry {
  const entry = row as unknown as TranscriptEntry;
  if (isMessage(entry) || entry.attachment?.type === "queued_command" || entry.subtype === "local_command" || entry.subtype === "compact_boundary") return entry;
  // Kept only as a link; prompts and environment notes are most of a transcript.
  const { type, subtype, uuid, parentUuid, logicalParentUuid, isSidechain, timestamp } = entry;
  return { type, subtype, uuid, parentUuid, logicalParentUuid, isSidechain, timestamp };
}

export async function readTranscript(path: string): Promise<Transcript> {
  const all: TranscriptEntry[] = [];
  let title: string | undefined;
  let custom = false;
  for await (const row of rows(path)) {
    if (row.type === "custom-title" && typeof row.customTitle === "string") {
      title = row.customTitle;
      custom = true;
    } else if (row.type === "ai-title" && typeof row.aiTitle === "string" && !custom) title = row.aiTitle;
    else if (typeof row.uuid === "string") all.push(slim(row));
  }
  return { entries: currentConversation(all), ...(title ? { title } : {}) };
}

/** The transcripts of the session's subagents, by the tool call that started each. */
export async function subagentTranscripts(path: string): Promise<Map<string, string>> {
  const folder = join(path.replace(/\.jsonl$/, ""), "subagents");
  const found = new Map<string, string>();
  for (const name of await fsp.readdir(folder).catch(() => [])) {
    if (!name.endsWith(".meta.json")) continue;
    try {
      const { toolUseId } = JSON.parse(await fsp.readFile(join(folder, name), "utf8")) as { toolUseId?: unknown };
      if (typeof toolUseId === "string") found.set(toolUseId, join(folder, name.replace(/\.meta\.json$/, ".jsonl")));
    } catch {
      // Its row then shows the report without the steps.
    }
  }
  return found;
}

export async function readSubagent(path: string): Promise<TranscriptEntry[]> {
  const entries: TranscriptEntry[] = [];
  try {
    for await (const row of rows(path)) if (typeof row.uuid === "string") entries.push(slim(row));
  } catch {
    // Removed since it was listed.
  }
  return entries;
}

/** Whether a model answered with this row, and not Claude Code itself. */
export const isAnswer = ({ type, message }: TranscriptEntry): boolean => type === "assistant" && isModel(message?.model);

export const isModel = (model: unknown): model is string => typeof model === "string" && !!model && !model.startsWith("<");

export const effortOf = ({ effort }: TranscriptEntry): string | null => (typeof effort === "string" && effort ? effort : null);

/** The effort a subagent really runs at, null when its model has none, undefined before its first saved answer. */
export async function subagentEffort(path: string, agentId: string): Promise<string | null | undefined> {
  if (!/^[\w-]+$/.test(agentId)) return undefined;
  try {
    for await (const row of rows(join(path.replace(/\.jsonl$/, ""), "subagents", `agent-${agentId}.jsonl`))) {
      const entry = row as unknown as TranscriptEntry;
      if (isAnswer(entry)) return effortOf(entry);
    }
  } catch {
    // Not written yet.
  }
  return undefined;
}

/** Copies the conversation up to and including `lastEntry` into a session of its own. */
export async function branchTranscript(path: string, sessionId: string, lastEntry?: string): Promise<string> {
  const { forkSession } = await import("@anthropic-ai/claude-agent-sdk");
  const all: SessionStoreEntry[] = [];
  for await (const row of rows(path)) all.push(row as SessionStoreEntry);
  let copy: SessionStoreEntry[] = [];
  const { sessionId: id } = await forkSession(sessionId, {
    // Without a store the SDK would use the Claude home of Studio's own process.
    sessionStore: { load: async (key) => (key.subpath ? null : all), append: async (_key, entries) => { copy = copy.concat(entries); } },
    ...(lastEntry ? { upToMessageId: lastEntry } : {}),
  });
  const target = join(dirname(path), `${id}.jsonl`);
  assertCodaraOwnedWrite(target, BRANCH_WRITE);
  const draft = join(dirname(path), `.${id}.${randomUUID()}.tmp`);
  try {
    await fsp.writeFile(draft, copy.map((entry) => `${JSON.stringify(entry)}\n`).join(""), { mode: 0o600, flag: "wx" });
    await fsp.rename(draft, target);
  } finally {
    await fsp.rm(draft, { force: true });
  }
  return id;
}

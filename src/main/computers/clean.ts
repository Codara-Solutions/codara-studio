import { isAbsolute as isPosix } from "node:path/posix";
import { isAbsolute as isWindows } from "node:path/win32";
import { AGENT_SESSION_RUNTIMES, type AgentSessionRuntime } from "@shared/agent-sessions";
import { parseChatCard } from "@shared/chat-cards";
import type {
  ChatCapabilities, ChatEvent, ChatEventEnvelope, ChatFileChange, ChatImage, ChatInput, ChatItem, ChatQueued, ChatRequest,
  ChatSnapshot,
} from "@shared/chat-engine";
import type { ChatVisual } from "@shared/chat-visuals";
import type { ComputerAccess, ComputerOverview } from "@shared/computers";
import { isDialable } from "./addresses";
import { cleanName } from "./names";
import type { HelloReply } from "./protocol";

// Everything another computer sends, rebuilt from the fields the contract
// names before the window sees it. That computer may have been taken over, and
// the Chat view trusts its own main process.

type Raw = Record<string, unknown>;

const LIMITS = { items: 5_000, list: 2_000, id: 512, line: 4_096, text: 2_000_000, picture: 6 * 1024 * 1024, depth: 200_000 };

const raw = (value: unknown): Raw => (value !== null && typeof value === "object" && !Array.isArray(value) ? value as Raw : {});
const list = (value: unknown, max = LIMITS.list): unknown[] => (Array.isArray(value) ? value.slice(0, max) : []);
const text = (value: unknown, max = LIMITS.text): string => (typeof value === "string" ? value.slice(0, max) : "");
const id = (value: unknown): string => text(value, LIMITS.id);
const line = (value: unknown): string => text(value, LIMITS.line);
/** Never past what a date can hold: the view formats times, and that throws. */
const number = (value: unknown): number => (typeof value === "number" && Math.abs(value) <= 8.64e15 ? value : 0);
const oneOf = <const T extends string>(value: unknown, allowed: readonly T[], fallback: T): T =>
  (allowed.includes(value as T) ? value as T : fallback);

/** Leaves out what is absent, so an optional field stays absent. */
function optional<K extends string, T>(key: K, value: unknown, clean: (value: unknown) => T): { [name in K]?: T } {
  return value === undefined || value === null ? {} : { [key]: clean(value) } as { [name in K]?: T };
}
const isTrue = (value: unknown): boolean => value === true;

const runtime = (value: unknown): AgentSessionRuntime => oneOf(value, AGENT_SESSION_RUNTIMES, "claude");

const isRuntime = (value: unknown): value is AgentSessionRuntime => AGENT_SESSION_RUNTIMES.includes(value as AgentSessionRuntime);

const STATES = ["starting", "idle", "working", "waiting", "closing", "closed", "failed"] as const;
const STATUSES = ["running", "done", "error", "declined", "stopped"] as const;

const PICTURE = /^data:image\/(?:png|jpeg|gif|webp);base64,[A-Za-z0-9+/=]*$/;

function picture(value: unknown): ChatImage {
  const { id: key, name, mime, url } = raw(value);
  // Only pictures it sent along: a web address would tell its owner who looks.
  const shown = typeof url === "string" && url.length <= LIMITS.picture && PICTURE.test(url);
  return { id: id(key), name: cleanName(name, "Picture"), mime: id(mime), ...(shown ? { url: url as string } : {}) };
}

function change(value: unknown): ChatFileChange {
  const { path, kind, movedTo, diff, added, removed } = raw(value);
  return {
    path: line(path), kind: oneOf(kind, ["add", "update", "delete", "move"], "update"),
    ...optional("movedTo", movedTo, line), ...optional("diff", diff, text), ...optional("added", added, number), ...optional("removed", removed, number),
  };
}
const changes = (value: unknown): ChatFileChange[] => list(value).map(change);

function card(value: unknown): ChatVisual | null {
  const { id: key, title, at, kind, card: shown } = raw(value);
  if (kind !== "card") return null;
  const { type, ...fields } = raw(shown);
  // Galleries and comparisons name files that are not on this computer.
  if (type === "gallery" || type === "compare") return null;
  const parsed = parseChatCard({ title, ...asCall(type, fields) });
  return parsed.ok ? { id: id(key), title: parsed.title, at: number(at), kind: "card", card: parsed.card } : null;
}

/** A card as the call that made it, which is what its parser checks. */
function asCall(type: unknown, card: Raw): Raw {
  if (type === "numbers") return { ...raw(card.answer), type };
  if (type === "table") return { ...card, type, rows: list(card.rows).map((cells) => ({ cells })) };
  if (type !== "chart") return { ...card, type };
  const series = list(card.series).map(raw);
  return {
    type: card.chart, columns: series.map(({ name }) => name), ...optional("unit", card.unit, id),
    rows: list(card.x).map((label, index) => ({ label, values: series.map(({ values }) => list(values)[index]) })),
  };
}

export function cleanItem(value: unknown): ChatItem | null {
  const item = raw(value);
  const base = {
    id: id(item.id), turnId: item.turnId === null || item.turnId === undefined ? null : id(item.turnId), at: number(item.at),
    ...optional("parentId", item.parentId, id), ...(isRuntime(item.past) ? { past: item.past } : {}),
  };
  if (!base.id) return null;
  switch (item.type) {
    case "user": return {
      ...base, type: "user", text: text(item.text), delivery: oneOf(item.delivery, ["sending", "accepted", "uncertain", "failed"], "accepted"),
      ...optional("images", item.images, (images) => list(images, 50).map(picture)),
      ...optional("files", item.files, (files) => list(files, 200).map(line)),
      ...optional("clientId", item.clientId, id), ...optional("steered", item.steered, isTrue), ...optional("timeUnknown", item.timeUnknown, isTrue),
    };
    case "assistant":
    case "reasoning": return { ...base, type: item.type, text: text(item.text), streaming: item.streaming === true };
    case "tool": return {
      ...base, type: "tool", kind: oneOf(item.kind, ["command", "read", "edit", "search", "web", "mcp", "subagent", "tool"], "tool"),
      title: text(item.title), status: oneOf(item.status, STATUSES, "done"),
      ...optional("detail", item.detail, text), ...optional("output", item.output, text), ...optional("exitCode", item.exitCode, number),
      ...optional("endedAt", item.endedAt, number), ...optional("changes", item.changes, changes),
      ...optional("mcp", item.mcp, (mcp) => ({ server: line(raw(mcp).server), tool: line(raw(mcp).tool) })),
      ...optional("background", item.background, isTrue), ...optional("resumedAt", item.resumedAt, number),
      ...optional("outputTruncated", item.outputTruncated, isTrue),
      ...optional("agent", item.agent, (agent) => {
        const { runtime: kind, model, task } = raw(agent);
        return { ...optional("runtime", kind, runtime), ...optional("model", model, line), ...optional("task", task, text) };
      }),
    };
    case "todo": return {
      ...base, type: "todo",
      steps: list(item.steps, 500).map((step) => ({ text: line(raw(step).text), status: oneOf(raw(step).status, ["pending", "running", "done"], "pending") })),
    };
    case "plan": return {
      ...base, type: "plan", text: text(item.text), streaming: item.streaming === true,
      state: oneOf(item.state, ["proposed", "accepted", "rejected"], "proposed"),
    };
    case "visual": {
      const shown = card(item.visual);
      return shown ? { ...base, type: "visual", visual: shown } : {
        ...base, type: "notice", level: "info", text: `“${cleanName(raw(item.visual).title, "A visual")}” can be seen on the other computer only.`,
      };
    }
    case "compact": return {
      ...base, type: "compact", status: oneOf(item.status, ["running", "done", "error"], "done"),
      ...optional("tokensBefore", item.tokensBefore, number), ...optional("tokensAfter", item.tokensAfter, number),
    };
    case "agent-switch": return isRuntime(item.from) && isRuntime(item.to) ? { ...base, type: "agent-switch", from: item.from, to: item.to } : null;
    case "notice": return {
      ...base, type: "notice", level: oneOf(item.level, ["info", "warning", "error"], "info"), text: text(item.text),
      ...optional("limit", item.limit, (limit) => ({ label: line(raw(limit).label), ...optional("resetsAt", raw(limit).resetsAt, number) })),
      ...optional("canRetry", item.canRetry, isTrue),
    };
    default: return null;
  }
}

export const cleanItems = (value: unknown): ChatItem[] => list(value, LIMITS.items).flatMap((item) => cleanItem(item) ?? []);

/**
 * The form reads it as any MCP server's own words: unknown shapes are its
 * normal case. Without `pattern`, which can be written to never finish. A
 * field may have that name, and is an object.
 */
function schema(value: unknown): unknown {
  const text = JSON.stringify(value, (key, entry) => (key === "pattern" && typeof entry === "string" ? undefined : entry));
  return text.length <= LIMITS.depth ? JSON.parse(text) : undefined;
}

function request(value: unknown): ChatRequest | null {
  const it = raw(value);
  const base = { id: id(it.id), turnId: it.turnId == null ? null : id(it.turnId), at: number(it.at), ...optional("itemId", it.itemId, id) };
  if (!base.id) return null;
  switch (it.type) {
    case "approval": return {
      ...base, type: "approval", kind: oneOf(it.kind, ["command", "edit", "permission", "tool"], "tool"), title: text(it.title),
      ...optional("detail", it.detail, text), ...optional("reason", it.reason, text), ...optional("cwd", it.cwd, line),
      ...optional("changes", it.changes, changes),
      options: list(it.options, 50).map((option) => ({
        id: id(raw(option).id), label: line(raw(option).label), role: oneOf(raw(option).role, ["allow", "allow-always", "deny", "stop"], "allow"),
      })),
    };
    case "question": return {
      ...base, type: "question", ...(it.fromAgent === true ? { fromAgent: true as const } : {}), questions: list(it.questions, 50).map((entry) => {
        const question = raw(entry);
        return {
          id: id(question.id), text: text(question.text), multiple: question.multiple === true, allowOther: question.allowOther === true,
          ...optional("header", question.header, line), ...optional("secret", question.secret, isTrue),
          options: list(question.options, 100).map((option) => ({
            id: id(raw(option).id), label: line(raw(option).label), ...optional("description", raw(option).description, line),
          })),
        };
      }),
    };
    case "plan": return {
      ...base, type: "plan", text: text(it.text),
      options: list(it.options, 50).map((option) => ({ id: id(raw(option).id), label: line(raw(option).label), role: oneOf(raw(option).role, ["allow", "deny"], "allow") })),
    };
    case "elicitation": return {
      ...base, type: "elicitation", server: line(it.server), message: text(it.message), ...optional("url", it.url, line),
      ...optional("schema", it.schema, schema),
    };
    default: return null;
  }
}

function capabilities(value: unknown): ChatCapabilities {
  const it = raw(value);
  return {
    images: it.images === true, steer: it.steer === true, rewind: it.rewind === true, compact: it.compact === true, fastMode: it.fastMode === true,
    modelChange: it.modelChange === true, effortChange: it.effortChange === true, ...optional("stopBackground", it.stopBackground, isTrue),
    files: false, fork: false, mcpApps: false,
    permissionModes: list(it.permissionModes, 50).map((mode) => ({
      id: id(raw(mode).id), label: line(raw(mode).label), ...optional("description", raw(mode).description, line),
      ...optional("dangerous", raw(mode).dangerous, isTrue), ...optional("isDefault", raw(mode).isDefault, isTrue),
    })),
  };
}

const settings = (value: unknown): ChatSnapshot["settings"] => {
  const { model, effort, fastMode, permissionMode } = raw(value);
  return { ...optional("model", model, id), ...optional("effort", effort, id), ...optional("fastMode", fastMode, isTrue), ...optional("permissionMode", permissionMode, id) };
};

const queue = (value: unknown): ChatQueued[] => list(value, 100).map((entry) => {
  const it = raw(entry);
  return { id: id(it.id), text: text(it.text), imageCount: number(it.imageCount), at: number(it.at), ...optional("skill", it.skill, skill) };
});
const skill = (value: unknown): NonNullable<ChatInput["skill"]> => ({ name: id(raw(value).name), ...optional("path", raw(value).path, line) });

/** The fields a patch may hold, each cleaned the same way as in a snapshot. */
const PATCH: { [K in keyof Extract<ChatEvent, { type: "patch" }>["patch"]]-?: (value: unknown) => ChatSnapshot[K] } = {
  state: (value) => oneOf(value, STATES, "failed"),
  error: (value) => (value == null ? undefined : text(value)),
  nativeSessionId: (value) => (value == null ? null : id(value)),
  title: (value) => (value == null ? null : cleanName(value, "") || null),
  capabilities,
  settings,
  models: (value) => list(value, 500).map((entry) => {
    const it = raw(entry);
    return {
      id: id(it.id), label: line(it.label), ...optional("description", it.description, line),
      efforts: list(it.efforts, 50).map((effort) => ({ id: id(raw(effort).id), label: line(raw(effort).label) })),
      ...optional("defaultEffort", it.defaultEffort, id), ...optional("fastMode", it.fastMode, isTrue), ...optional("images", it.images, isTrue),
      ...optional("isDefault", it.isDefault, isTrue), ...optional("autoMode", it.autoMode, isTrue),
    };
  }),
  commands: (value) => (value == null ? undefined : list(value).map((entry) => {
    const it = raw(entry);
    return {
      name: id(it.name), kind: oneOf(it.kind, ["command", "skill"], "command"), ...optional("description", it.description, line),
      ...optional("hint", it.hint, line), ...optional("path", it.path, line),
      ...optional("scope", it.scope, (scope) => oneOf(scope, ["project", "user", "system"], "system")),
    };
  })),
  usage: (value) => {
    const { contextTokens, contextWindow, inputTokens, outputTokens, limits } = raw(value);
    return {
      ...optional("contextTokens", contextTokens, number), ...optional("contextWindow", contextWindow, number),
      ...optional("inputTokens", inputTokens, number), ...optional("outputTokens", outputTokens, number),
      ...optional("limits", limits, (all) => list(all, 20).map((entry) => ({
        label: line(raw(entry).label), usedPercent: number(raw(entry).usedPercent), ...optional("resetsAt", raw(entry).resetsAt, number),
      }))),
    };
  },
  queue,
  queueHeld: isTrue,
  continuesAt: (value) => number(value) || null,
  untold: isTrue,
  earlier: isTrue,
};

function patch(value: unknown): Extract<ChatEvent, { type: "patch" }>["patch"] {
  const given = raw(value);
  return Object.fromEntries(Object.entries(PATCH).filter(([key]) => Object.hasOwn(given, key)).map(([key, clean]) => [key, clean(given[key])]));
}

export function cleanSnapshot(value: unknown): ChatSnapshot | null {
  const it = raw(value);
  if (!id(it.id)) return null;
  return {
    state: "idle", nativeSessionId: null, title: null, capabilities: capabilities(null), settings: {}, models: [], usage: {}, queue: [], earlier: false,
    ...patch(it),
    id: id(it.id), runtime: runtime(it.runtime), paneId: null, cwd: line(it.cwd),
    turnId: it.turnId == null ? null : id(it.turnId), ...optional("turnStartedAt", it.turnStartedAt, number),
    items: cleanItems(it.items), requests: list(it.requests, 100).flatMap((entry) => request(entry) ?? []),
    ...optional("turns", it.turns, (turns) => Object.fromEntries(Object.entries(raw(turns)).slice(-200).map(([key, entry]) => [id(key), {
      startedAt: number(raw(entry).startedAt), status: oneOf(raw(entry).status, ["running", "done", "error", "stopped"], "done"),
      ...optional("endedAt", raw(entry).endedAt, number),
    }]))),
    seq: number(it.seq),
  };
}

export function cleanEnvelope(value: unknown): ChatEventEnvelope | null {
  const envelope = raw(value);
  const event = cleanEvent(raw(envelope.event));
  return id(envelope.id) && event ? { id: id(envelope.id), seq: number(envelope.seq), event } : null;
}

/** Null leaves a gap, and the view reads the chat again. */
function cleanEvent(event: Raw): ChatEvent | null {
  switch (event.type) {
    case "item": {
      const item = cleanItem(event.item);
      return item && { type: "item", item, ...optional("known", event.known, isTrue) };
    }
    case "delta": return { type: "delta", itemId: id(event.itemId), text: text(event.text) };
    case "remove-items": return { type: "remove-items", ids: list(event.ids, LIMITS.items).map(id) };
    case "request": {
      const asked = request(event.request);
      return asked && { type: "request", request: asked };
    }
    case "request-closed": return { type: "request-closed", id: id(event.id) };
    case "turn-started": return { type: "turn-started", turnId: id(event.turnId), at: number(event.at) };
    case "turn-ended": return {
      type: "turn-ended", turnId: id(event.turnId), status: oneOf(event.status, ["done", "error", "stopped"], "done"), ...optional("at", event.at, number),
    };
    case "patch": return { type: "patch", patch: patch(event.patch) };
    default: return null;
  }
}

/** A message given back to the composer. */
export function cleanInput(value: unknown): ChatInput {
  const { text: words, images, skill: used } = raw(value);
  return {
    text: text(words), ...optional("skill", used, skill),
    ...optional("images", images, (all) => list(all, 50).map((entry) => ({
      name: cleanName(raw(entry).name, "Picture"), mime: oneOf(raw(entry).mime, ["image/png", "image/jpeg", "image/gif", "image/webp"], "image/png"),
      bytes: new Uint8Array(Buffer.from(text(raw(entry).data, LIMITS.text * 10), "base64")),
    }))),
  };
}

export const cleanAccess = (value: unknown): ComputerAccess => (value === "full" ? "full" : "chat");

const isFolder = (value: string) => isPosix(value) || isWindows(value);

export function cleanOverview(value: unknown): ComputerOverview {
  const { workspaces, chats, agents } = raw(value);
  return {
    workspaces: list(workspaces, 200).map((entry) => {
      const folder = line(raw(entry).folder);
      return { id: id(raw(entry).id), name: cleanName(raw(entry).name, "Workspace"), folder: isFolder(folder) ? cleanLine(folder) : "" };
    }),
    chats: list(chats, 500).map((entry) => {
      const it = raw(entry);
      return {
        key: id(it.key), workspaceId: id(it.workspaceId), runtime: runtime(it.runtime), title: PATCH.title(it.title),
        state: oneOf(it.state, [...STATES, "resting"], "resting"), requests: number(it.requests),
      };
    }),
    agents: list(agents, 20).map((entry) => ({ runtime: runtime(raw(entry).runtime), ...optional("problem", raw(entry).problem, (words) => cleanLine(line(words)).slice(0, 300)) })),
  };
}

/** For a folder or a sentence: longer than a name, still one harmless line. */
const cleanLine = (value: string): string => value.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, "");

export function cleanError(value: unknown): string {
  return cleanLine(text(value, 1_000)).trim() || "That computer could not do that. Try again.";
}

export function cleanHello(value: unknown): HelloReply {
  const { protocol, name, access, server, addresses } = raw(value);
  return {
    protocol: number(protocol), name: cleanName(name), access: cleanAccess(access), server: server === true,
    addresses: list(addresses, 8).map(id).filter(isEndpoint),
  };
}

/** "address:port", and never one outside the local network or Tailscale. */
export function isEndpoint(value: string): boolean {
  const [, address, port] = /^([^:]+):(\d{1,5})$/.exec(value) ?? [];
  return !!address && isDialable(address) && Number(port) > 0 && Number(port) < 65_536;
}

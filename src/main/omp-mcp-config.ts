import { basename, dirname, join, resolve } from "node:path";
import type { McpServerConfig } from "./mcp-toml";
import { ompAgentDir } from "./omp-session-paths";

// Oh My Pi's own mcp.json, checked against omp 19.8.6. It looks like Claude's
// file but differs where a copy can go wrong: remote servers are "http" or
// "sse" (never "streamable-http"), an unknown type starts an empty stdio
// server, and env and header values are resolved rather than passed through. A
// value starting with "!" runs as a shell command, a value naming a set
// environment variable becomes that variable, and an empty one is dropped.

type JsonRecord = Record<string, unknown>;

const OMP_CONFIG_NAMES = ["mcp.json", ".mcp.json"];
const STDIO_FIELDS = ["command", "args", "env", "cwd"];
const REMOTE_FIELDS = ["url", "headers"];
const LOGIN_FIELDS = ["auth", "oauth"];
const REMOTE_TYPES = new Set(["http", "sse", "streamable-http", "streamable_http", "streamablehttp"]);
// Fields of another agent's entry that Oh My Pi has an equivalent for.
const COPIED_JSON_FIELDS = new Set([
  "type", "command", "args", "env", "url", "serverUrl", "headers", "enabled", "disabled", "cwd",
]);
const COPIED_TOML_FIELDS = new Set([
  "command", "args", "env", "env_vars", "cwd", "url", "http_headers", "env_http_headers", "bearer_token_env_var",
  "enabled",
]);

/** The user files Oh My Pi reads, its own first. It only ever writes the first. */
export function ompUserMcpPaths(): string[] {
  return OMP_CONFIG_NAMES.map((name) => join(ompAgentDir(), name));
}

export function ompWorkspaceMcpPaths(cwd: string): string[] {
  return OMP_CONFIG_NAMES.map((name) => join(cwd, ".omp", name));
}

/** Whether `path` is a file Oh My Pi loads at `scope`, so no other file can pass as one. */
export function isOmpMcpPath(path: string, scope: "user" | "workspace"): boolean {
  if (scope === "user") return ompUserMcpPaths().includes(path);
  return resolve(path) === path && OMP_CONFIG_NAMES.includes(basename(path)) && basename(dirname(path)) === ".omp";
}

function isRecord(value: unknown): value is JsonRecord {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function stringEntries(value: unknown): Record<string, string> | undefined {
  if (!isRecord(value)) return undefined;
  return Object.fromEntries(Object.entries(value).filter((entry): entry is [string, string] => typeof entry[1] === "string"));
}

function nameSet(value: unknown): Set<string> {
  return new Set(Array.isArray(value) ? value.filter((name): name is string => typeof name === "string") : []);
}

/** Oh My Pi reads `mcpServers` only; the `mcp_servers` spelling is ignored. */
export function ompMcpServers(config: JsonRecord): JsonRecord | null {
  return isRecord(config.mcpServers) ? config.mcpServers : null;
}

/** `disabledServers` in the user mcp.json turns a name off wherever it is defined. */
export function ompDeniesServer(userConfig: JsonRecord | null, name: string): boolean {
  return nameSet(userConfig?.disabledServers).has(name);
}

export function ompListsServer(userConfig: JsonRecord | null, name: string): boolean {
  return ompDeniesServer(userConfig, name) || nameSet(userConfig?.enabledServers).has(name);
}

function entryEnabled(value: unknown): boolean | undefined {
  if (typeof value === "boolean") return value;
  if (typeof value !== "string") return undefined;
  const text = value.toLowerCase();
  if (text === "false" || text === "0") return false;
  return text === "true" || text === "1" ? true : undefined;
}

/** One entry the way Oh My Pi loads it, or why it cannot. */
export function readOmpMcpEntry(name: string, raw: unknown): { server: McpServerConfig } | { problem: string } {
  if (!isRecord(raw)) return { problem: "Oh My Pi needs an object for each server." };
  const command = typeof raw.command === "string" && raw.command ? raw.command : undefined;
  const url = typeof raw.url === "string" && raw.url ? raw.url : undefined;
  if (command && url) return { problem: "This entry sets both a command and a URL. Oh My Pi needs exactly one." };
  const type = raw.type ?? (command ? "stdio" : url ? "http" : "stdio");
  if (type !== "stdio" && type !== "http" && type !== "sse") {
    return { problem: `Oh My Pi does not support the server type ${JSON.stringify(type)}. Use stdio, http or sse.` };
  }
  if (type === "stdio" ? !command : !url) {
    return { problem: `Oh My Pi needs a ${type === "stdio" ? "command" : "URL"} for this ${type} server.` };
  }
  const enabled = entryEnabled(raw.enabled);
  const shared = enabled === undefined ? {} : { enabled };
  if (type !== "stdio") {
    const headers = stringEntries(raw.headers);
    return { server: { name, url, type, ...(headers ? { headers } : {}), ...shared } };
  }
  if (raw.args !== undefined && (!Array.isArray(raw.args) || raw.args.some((arg) => typeof arg !== "string"))) {
    return { problem: "The arguments of this entry are not all text." };
  }
  const env = stringEntries(raw.env);
  return {
    server: {
      name,
      command,
      type,
      ...(raw.args ? { args: raw.args as string[] } : {}),
      ...(env ? { env } : {}),
      ...(typeof raw.cwd === "string" && raw.cwd ? { cwd: raw.cwd } : {}),
      ...shared,
    },
  };
}

/** Why Oh My Pi does not load a readable entry, or null when it does. */
export function ompTurnedOff(server: McpServerConfig, userConfig: JsonRecord | null): string | null {
  if (ompDeniesServer(userConfig, server.name)) return "Turned off in Oh My Pi (disabledServers). Turn it on there.";
  if (server.enabled === false && !nameSet(userConfig?.enabledServers).has(server.name)) {
    return "Turned off in Oh My Pi (enabled = false). Turn it on there.";
  }
  return null;
}

/** What an entry holds beyond the edit form. A save keeps all of it. */
export function ompKeptFields(raw: unknown): string[] {
  if (!isRecord(raw)) return [];
  const shown = new Set(["type", "command", "args", "env", "url", "headers"]);
  const kept = Object.keys(raw).filter((field) => !shown.has(field) && !(field === "enabled" && entryEnabled(raw.enabled) !== false));
  for (const field of ["env", "headers"]) {
    const values = raw[field];
    if (isRecord(values)) {
      kept.push(...Object.keys(values).filter((key) => typeof values[key] !== "string").map((key) => `${field}.${key}`));
    }
  }
  return kept;
}

function serverValues(server: McpServerConfig): Array<[string, string]> {
  return Object.entries((server.url ? server.headers : server.env) ?? {});
}

function serverTexts(server: McpServerConfig): string[] {
  return [server.command, server.url, ...(server.args ?? []), ...serverValues(server).map(([, value]) => value)]
    .filter((text): text is string => typeof text === "string");
}

/** Why an entry cannot leave Oh My Pi without losing something, or null. */
export function ompOnlyReason(raw: unknown, server: McpServerConfig): string | null {
  const kept = ompKeptFields(raw);
  if (kept.length > 0) {
    return `This entry uses Oh My Pi settings another agent would lose: ${kept.join(", ")}. Keep it in Oh My Pi.`;
  }
  const command = serverValues(server).find(([, value]) => value.startsWith("!"));
  if (command) return `Oh My Pi runs a command to get ${command[0]}, which other agents do not do. Keep it in Oh My Pi.`;
  const indirect = serverValues(server).find(([, value]) => process.env[value]);
  if (indirect) return `Oh My Pi reads ${indirect[0]} from an environment variable. Other agents would use the variable name as text.`;
  if (serverTexts(server).some((text) => /\$\{[^}]*:-/.test(text))) {
    return "This entry uses ${VAR:-default}, which not every agent expands. Keep it in Oh My Pi.";
  }
  return null;
}

/** Why another agent's entry cannot be written for Oh My Pi unchanged, or null. */
export function ompCopyProblem(raw: unknown, format: "json" | "toml"): string | null {
  if (!isRecord(raw)) return "Its definition could not be read.";
  const known = format === "json" ? COPIED_JSON_FIELDS : COPIED_TOML_FIELDS;
  const lost = Object.keys(raw).filter((field) => !known.has(field));
  if (lost.length > 0) return `Oh My Pi has no matching setting for ${lost.join(", ")}, so the copy would lose it.`;
  if (raw.command && (raw.url || raw.serverUrl)) return "It sets both a command and a URL. Oh My Pi needs exactly one.";
  const misplaced = raw.command ? raw.headers : raw.env;
  if (isRecord(misplaced) && Object.keys(misplaced).length > 0) {
    return `Oh My Pi has no ${raw.command ? "headers for a command" : "environment for a URL"}, so the copy would lose them.`;
  }
  if (format === "json") {
    const type = raw.type === undefined ? undefined : String(raw.type).toLowerCase();
    if (type !== undefined && (raw.command ? type !== "stdio" : !REMOTE_TYPES.has(type))) {
      return `Oh My Pi does not support the server type ${JSON.stringify(raw.type)} here. Use stdio, http or sse.`;
    }
    const texts = [
      ...(Array.isArray(raw.args) ? raw.args : raw.args === undefined ? [] : [null]),
      ...[raw.env, raw.headers].flatMap((map) => (map === undefined ? [] : isRecord(map) ? Object.values(map) : [null])),
    ];
    if (texts.some((text) => typeof text !== "string")) return "Some of its values are not text, so the copy would lose them.";
  } else if (Array.isArray(raw.env_vars) && raw.env_vars.some((entry) => typeof entry !== "string")) {
    return "It uses env_vars options Oh My Pi does not have, so the copy would lose them.";
  }
  return null;
}

function valueProblem(name: string, value: string, env: NodeJS.ProcessEnv): string | null {
  if (!value) return `Oh My Pi leaves out empty values, so ${name} would not be set. Give it a value or remove it.`;
  if (value.startsWith("!")) {
    return `Oh My Pi would run the value of ${name} as a command because it starts with "!". Add it in Oh My Pi's mcp.json if you want that.`;
  }
  if (env[value]) {
    return `The value of ${name} is also the name of an environment variable, and Oh My Pi would send that variable instead. Write it as \${${value}} if you want that.`;
  }
  return null;
}

/**
 * The JSON to store for `server`. An edit starts from the stored entry, so
 * every field the form does not show survives, and values already there are
 * not judged again. Throws when Oh My Pi would read the result differently.
 */
export function renderOmpMcpEntry(
  server: McpServerConfig,
  previous: unknown,
  env: NodeJS.ProcessEnv = process.env,
): JsonRecord {
  const before = isRecord(previous) ? previous : null;
  const remote = Boolean(server.url);
  const valuesField = remote ? "headers" : "env";
  const oldValues = before && isRecord(before[valuesField]) ? before[valuesField] : {};
  const oldTexts = new Set(before ? [before.command, before.url, ...(Array.isArray(before.args) ? before.args : []), ...Object.values(oldValues)] : []);
  for (const [name, value] of serverValues(server)) {
    const problem = oldValues[name] === value ? null : valueProblem(name, value, env);
    if (problem) throw new Error(problem);
  }
  if (serverTexts(server).some((text) => /\$\{env:/.test(text) && !oldTexts.has(text))) {
    throw new Error("Oh My Pi does not expand ${env:VAR}. Write it as ${VAR}.");
  }
  if (!remote && before && LOGIN_FIELDS.some((field) => before[field] !== undefined)) {
    throw new Error("This server has an Oh My Pi login (auth or oauth) that a command cannot use. Remove the login in Oh My Pi first.");
  }

  const next: JsonRecord = { ...before, type: remote ? (server.type === "sse" ? "sse" : "http") : "stdio" };
  const removed = remote ? STDIO_FIELDS : REMOTE_FIELDS;
  const lost = ompKeptFields(before).filter((key) => removed.includes(key.split(".")[0]));
  if (lost.length) throw new Error(`Switching transport would discard ${lost.join(", ")}. Change it in Oh My Pi first.`);
  for (const field of removed) delete next[field];
  if (remote) next.url = server.url;
  else {
    next.command = server.command;
    if (server.args?.length) next.args = server.args;
    else delete next.args;
    if (!before && server.cwd) next.cwd = server.cwd;
  }
  const hidden = Object.entries(oldValues).filter(([, value]) => typeof value !== "string");
  const values = { ...Object.fromEntries(hidden), ...Object.fromEntries(serverValues(server)) };
  if (Object.keys(values).length > 0) next[valuesField] = values;
  else delete next[valuesField];
  if (!before && server.enabled === false) next.enabled = false;
  return next;
}

/**
 * The entry with Oh My Pi's own value rules applied, for a connection test.
 * Studio never runs a "!" command or reuses an Oh My Pi login to do it.
 */
export function resolveOmpMcpEntryForTest(
  name: string,
  raw: unknown,
  env: NodeJS.ProcessEnv = process.env,
): { server: McpServerConfig } | { problem: string } {
  const read = readOmpMcpEntry(name, raw);
  if ("problem" in read) return read;
  if (isRecord(raw) && LOGIN_FIELDS.some((field) => raw[field] !== undefined)) {
    return { problem: "This server signs in through Oh My Pi, so Studio cannot test it. Test it in Oh My Pi." };
  }
  const expand = (text: string) =>
    text.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/g, (match, variable: string, fallback?: string) =>
      env[variable] ?? fallback ?? match);
  const { server } = read;
  if ([...serverTexts(server), server.cwd].some((value) => value?.includes("${env:"))) {
    return { problem: "Oh My Pi does not expand ${env:VAR}. Use ${VAR} before testing." };
  }
  const values: Record<string, string> = {};
  for (const [key, stored] of serverValues(server)) {
    const value = expand(stored);
    if (value.startsWith("!")) {
      return { problem: `Oh My Pi runs a command to get ${key}, so Studio cannot test this server. Test it in Oh My Pi.` };
    }
    const resolved = env[value] || value;
    if (resolved) values[key] = resolved;
  }
  return {
    server: {
      ...server,
      ...(server.command ? { command: expand(server.command), env: values } : { headers: values }),
      ...(server.args ? { args: server.args.map(expand) } : {}),
      ...(server.url ? { url: expand(server.url) } : {}),
      ...(server.cwd ? { cwd: expand(server.cwd) } : {}),
    },
  };
}

import type {
  AgentMcpTransport,
  AgentAssetInventoryItem,
  AgentAssetRuntime,
  TerminalAgentRuntime,
  AgentMcpServerDetail,
  AgentMcpTarget,
  AgentSyncResult,
} from "@shared/types";

export type CapabilityTab = "mcp" | "skills";

export const CAPABILITY_TABS: { id: CapabilityTab; label: string }[] = [
  { id: "mcp", label: "MCP servers" },
  { id: "skills", label: "Skills" },
];

export function isCapabilityTab(value: unknown): value is CapabilityTab {
  return CAPABILITY_TABS.some((tab) => tab.id === value);
}

export type CapabilityKind = "mcp" | "skill";
export type RuntimeColumn = AgentAssetRuntime;
export type CliRuntime = TerminalAgentRuntime;

export const CLI_RUNTIMES: CliRuntime[] = ["claude", "codex", "grok", "pi", "omp", "antigravity"];
export const RUNTIME_COLUMNS: RuntimeColumn[] = ["codara", ...CLI_RUNTIMES, "shared"];
export const PAGE_SIZE = 40;

/**
 * The agents that get a column: the installed ones. Null while that is not
 * known yet. Finding none at all is also what a failed lookup reports, so it
 * keeps every column rather than leave a table nothing can be added from.
 */
export function runtimeColumns(installed: readonly CliRuntime[] | null): readonly CliRuntime[] | null {
  if (installed === null) return null;
  const found = CLI_RUNTIMES.filter((runtime) => installed.includes(runtime));
  return found.length > 0 ? found : CLI_RUNTIMES;
}

export const RUNTIME_LABEL: Record<RuntimeColumn, string> = {
  codara: "Codara",
  claude: "Claude",
  codex: "Codex",
  grok: "Grok",
  pi: "Pi",
  omp: "Oh My Pi",
  antigravity: "Antigravity",
  shared: "Shared",
};
// What the user calls the external tools. RUNTIME_LABEL names the config
// column (and reads right in "Removed X from Claude"); this names the app.
export const CLI_LABEL: Record<CliRuntime, string> = {
  claude: "Claude CLI",
  codex: "Codex CLI",
  grok: "Grok Build",
  pi: "Pi",
  omp: "Oh My Pi",
  antigravity: "Antigravity",
};

export function cliName(runtime: CliRuntime): string {
  const label = CLI_LABEL[runtime];
  return runtime === "claude" || runtime === "codex" ? `the ${label}` : label;
}

// codara-studio ships inside Codara itself. It stays at the top of the MCP list
// with its own install controls and is hidden from the discovered inventory so
// it never reads as a third-party connector. The retired names are earlier
// copies of the same server: a workspace config can still hold one, and Pi
// drops all five by name, so a row with live-looking switches would be a lie.
// Mirrors RESERVED_MCP_SERVER_NAMES in src/main/orchestration/pi-mcp-config.ts,
// which the renderer cannot import (main-process module); scripts/test-pi-mcp-
// config.cjs asserts the two lists stay identical.
export const RESERVED_MCP_NAMES = new Set([
  "codara-studio",
  "spark-preview",
  "cora-preview",
  "spark-orchestrator",
  "cora-orchestrator",
]);

export const MCP_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export interface NameGroup {
  kind: CapabilityKind;
  name: string;
  sessionKey: string;
  installs: Record<RuntimeColumn, AgentAssetInventoryItem[]>;
  // Prefer the primary definition for editing when several files contain the same name.
  any: AgentAssetInventoryItem;
  // MCP only: the copies do not all describe the same server.
  differs: boolean;
}

export interface Pair {
  key: string;
  value: string;
}

// One other copy of a server being edited: the same name in another config
// file. The form offers to update it too, ticked when it matched.
export interface EditorCopy {
  id: string;
  targetId: string;
  runtime: RuntimeColumn;
  path: string;
  selected: boolean;
  matched: boolean;
}

// The add/edit form. `replaceId` is the asset id being edited, which the save
// removes when the name or the destination file changed, so an edit moves an
// entry instead of forking it.
export interface EditorState {
  mode: "add" | "edit";
  replaceId: string | null;
  originalName: string;
  name: string;
  transport: AgentMcpTransport;
  command: string;
  argsText: string;
  env: Pair[];
  url: string;
  headers: Pair[];
  // Edit: the file this copy lives in (changing it moves the entry), and the
  // other copies of the same name. An add always lands in Codara's own list.
  targetId: string;
  copies: EditorCopy[];
  // Edit: the arguments as stored, which one line per argument cannot always
  // show, and the fields of an Oh My Pi entry the form does not have.
  savedArgs?: string[];
  keptFields?: string[];
}

export type StatusTone = "ok" | "error" | "info";
export interface StatusMessage {
  tone: StatusTone;
  text: string;
}

export function ok(text: string): StatusMessage {
  return { tone: "ok", text };
}
export function failure(text: string): StatusMessage {
  return { tone: "error", text };
}
export function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

// The CLIs that load an item's file. Older main processes did not send
// readBy, so the runtime column stands in for it.
export function itemReadBy(item: AgentAssetInventoryItem): CliRuntime[] {
  if (item.readBy) return item.readBy;
  if (item.runtime === "codara") return [];
  if (item.runtime === "shared") return ["claude", "codex"];
  return [item.runtime];
}

export function groupByName(items: AgentAssetInventoryItem[], kind: CapabilityKind): NameGroup[] {
  const map = new Map<string, NameGroup>();
  for (const item of items) {
    const key = `${kind}:${item.name.toLowerCase()}`;
    let group = map.get(key);
    if (!group) {
      group = {
        kind,
        name: item.name,
        sessionKey: item.sessionKey,
        installs: { codara: [], claude: [], codex: [], grok: [], pi: [], omp: [], antigravity: [], shared: [] },
        any: item,
        differs: false,
      };
      map.set(key, group);
    }
    group.installs[item.runtime].push(item);
    if ((item.piDefinition && !group.any.piDefinition) || (kind === "skill" && item.syncable && !group.any.syncable)) group.any = item;
  }
  for (const group of map.values()) {
    if (kind !== "mcp") continue;
    const summaries = new Set(
      RUNTIME_COLUMNS.flatMap((rt) => group.installs[rt])
        .map((item) => item.mcpSummary)
        .filter((summary): summary is string => Boolean(summary)),
    );
    group.differs = summaries.size > 1;
  }
  return [...map.values()].sort((a, b) => a.name.localeCompare(b.name));
}

export function groupItems(group: NameGroup): AgentAssetInventoryItem[] {
  return RUNTIME_COLUMNS.flatMap((rt) => group.installs[rt]);
}

export function filterGroups(groups: NameGroup[], search: string): NameGroup[] {
  const query = search.trim().toLowerCase();
  if (!query) return groups;
  return groups.filter((group) => {
    const haystack = [
      group.name,
      group.any.mcpSummary ?? "",
      group.any.skillDescription ?? "",
      ...groupItems(group).map((item) => item.path),
    ]
      .join(" ")
      .toLowerCase();
    return haystack.includes(query);
  });
}

// How one CLI column sees a group: it loads a copy, a copy sits in its config
// but the CLI does not load that file, a copy can be added, or it cannot.
export type CliState =
  | { kind: "reads"; items: AgentAssetInventoryItem[] }
  | { kind: "unread"; items: AgentAssetInventoryItem[]; reason: string }
  | { kind: "ready" }
  | { kind: "blocked"; reason: string };

export function cliState(group: NameGroup, cli: CliRuntime): CliState {
  const items = groupItems(group);
  const reading = items.filter((item) => itemReadBy(item).includes(cli));
  if (reading.length > 0) return { kind: "reads", items: reading };
  const parked = group.installs[cli];
  if (parked.length > 0) {
    return {
      kind: "unread",
      items: parked,
      reason: parked.find((item) => item.readByNote)?.readByNote ?? `${CLI_LABEL[cli]} does not load this file.`,
    };
  }
  if (group.kind === "skill" && cli === "omp" && !group.any.skillDescription) {
    return { kind: "blocked", reason: "Oh My Pi requires a description in SKILL.md." };
  }
  if (group.kind === "mcp" && (cli === "pi" || cli === "omp" || cli === "antigravity") && group.any.scope === "workspace") {
    return { kind: "blocked", reason: "Save a private copy before adding a workspace server to every workspace." };
  }
  if (cli === "antigravity" && group.any.mcpTransport === "sse") {
    return { kind: "blocked", reason: "Antigravity supports stdio and HTTP servers." };
  }
  if (!group.any.syncable) {
    return {
      kind: "blocked",
      reason: group.any.compatibilityReason ?? `This entry cannot be copied to ${CLI_LABEL[cli]}.`,
    };
  }
  // An entry pinned to one runtime cannot be copied into another.
  const only = group.any.compatibility;
  if (only !== "both" && only !== "unknown" && only !== cli) {
    return {
      kind: "blocked",
      reason: group.any.compatibilityReason ?? `This entry does not work under ${CLI_LABEL[cli]}.`,
    };
  }
  if (cli === "grok" && group.any.mcpTransport !== "stdio" && group.any.compatibilityReason?.includes("headers")) {
    return { kind: "blocked", reason: group.any.compatibilityReason };
  }
  return { kind: "ready" };
}

/**
 * The agents without a column that alone hold this entry. Its row then has no
 * tick anywhere, so it has to say where the entry lives.
 */
export function missingHolders(group: NameGroup, columns: readonly CliRuntime[]): CliRuntime[] {
  const items = groupItems(group);
  if (items.some((item) => itemReadBy(item).some((runtime) => columns.includes(runtime)))) return [];
  const holders = CLI_RUNTIMES.filter((runtime) => group.installs[runtime].length > 0);
  const elsewhere = items.some((item) => item.runtime === "codara" || item.runtime === "shared");
  return elsewhere || holders.some((runtime) => columns.includes(runtime)) ? [] : holders;
}

export function pairsFrom(record?: Record<string, string>): Pair[] {
  if (!record) return [];
  return Object.entries(record).map(([key, value]) => ({ key, value }));
}

export function pairsToRecord(pairs: Pair[]): Record<string, string> | undefined {
  const out: Record<string, string> = {};
  for (const pair of pairs) {
    const key = pair.key.trim();
    if (!key) continue;
    out[key] = pair.value;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export function splitArgs(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

// Values under these names are credentials, so the form masks them until the
// user asks to see one. Shapes of well-known tokens are masked whatever the
// name.
const SECRET_KEY_PATTERN = /token|key|secret|password|passwd|authorization|cookie|credential|bearer/i;
const SECRET_VALUE_PATTERN = /^(?:Bearer\s+|Basic\s+)?(?:sk-|sk_|pk_live|rk_live|ghp_|gho_|ghu_|ghs_|github_pat_|glpat-|xox[abposr]-|AKIA|AIza|ya29\.|eyJ)/;

export function isSecretPair(pair: Pair): boolean {
  return SECRET_KEY_PATTERN.test(pair.key) || SECRET_VALUE_PATTERN.test(pair.value.trim());
}

export function codaraTarget(targets: AgentMcpTarget[]): AgentMcpTarget | undefined {
  return targets.find((target) => target.runtime === "codara");
}

export function blankEditor(targets: AgentMcpTarget[]): EditorState {
  return {
    mode: "add",
    replaceId: null,
    originalName: "",
    name: "",
    transport: "stdio",
    command: "",
    argsText: "",
    env: [],
    url: "",
    headers: [],
    targetId: codaraTarget(targets)?.id ?? "",
    copies: [],
  };
}

export function editorFromDetail(
  detail: AgentMcpServerDetail,
  copies: EditorCopy[],
): EditorState {
  return {
    mode: "edit",
    replaceId: detail.id,
    originalName: detail.name,
    name: detail.name,
    transport: detail.transport,
    command: detail.command ?? "",
    argsText: (detail.args ?? []).join("\n"),
    env: pairsFrom(detail.env),
    url: detail.url ?? "",
    headers: pairsFrom(detail.headers),
    targetId: detail.targetId,
    copies,
    savedArgs: detail.args,
    keptFields: detail.keptFields,
  };
}

export function editorDraft(editor: EditorState) {
  const remote = editor.transport !== "stdio";
  const untouched = editor.savedArgs && editor.argsText === editor.savedArgs.join("\n");
  return {
    name: editor.name.trim(),
    transport: editor.transport,
    command: remote ? undefined : editor.command.trim(),
    args: remote ? undefined : untouched ? editor.savedArgs : splitArgs(editor.argsText),
    env: remote ? undefined : pairsToRecord(editor.env),
    url: remote ? editor.url.trim() : undefined,
    headers: remote ? pairsToRecord(editor.headers) : undefined,
  };
}

// A new server stays in Studio until the user adds it to a CLI.
export function editorDestinations(
  _editor: EditorState,
  targets: AgentMcpTarget[],
): { targets: AgentMcpTarget[]; problem: string | null } {
  const target = codaraTarget(targets);
  return target
    ? { targets: [target], problem: null }
    : { targets: [], problem: "Codara's own server list is not available. Restart Codara and try again." };
}

// Mirrors the main-process rules so the user sees the problem before a write is
// attempted. The main process stays the authority.
export function validateEditor(editor: EditorState): string | null {
  const name = editor.name.trim();
  if (!name) return "Name is required.";
  // Oh My Pi allows names Studio does not offer; an edit may keep one.
  if (!MCP_NAME_PATTERN.test(name) && !(editor.targetId.startsWith("omp:") && name === editor.originalName)) {
    return "Name may use letters, digits, dot, underscore and hyphen, and must start with a letter or digit.";
  }
  if (RESERVED_MCP_NAMES.has(name.toLowerCase())) return `${name} is reserved for Codara's built-in server.`;
  if (editor.mode === "edit" && !editor.targetId) return "Choose where to save this server.";
  if (editor.transport === "stdio") {
    if (!editor.command.trim()) return "Command is required for a stdio server.";
    return null;
  }
  const url = editor.url.trim();
  if (!url) return `URL is required for an ${editor.transport === "sse" ? "SSE" : "HTTP"} server.`;
  if (!/^https?:\/\//i.test(url)) return "URL must start with http:// or https://.";
  return null;
}

// A target id is `${runtime}:${scope}:${path}`; the path itself may hold colons
// on Windows, so split on the first two only.
export function describeUnlistedTarget(id: string): AgentMcpTarget {
  const first = id.indexOf(":");
  const second = id.indexOf(":", first + 1);
  const path = second === -1 ? id : id.slice(second + 1);
  return {
    id,
    runtime: "shared",
    scope: "user",
    path,
    label: "Current location",
    format: path.toLowerCase().endsWith(".json") ? "json" : "toml",
  };
}

export interface SyncSummary {
  tone: StatusTone;
  headline: string;
  lines: string[];
}

export function summarizeSync(result: AgentSyncResult): SyncSummary {
  const lines: string[] = [];
  const list = (label: string, names: string[]) => {
    if (names.length > 0) lines.push(`${label}: ${names.join(", ")}`);
  };
  list("MCP servers to Claude", result.mcp.toClaude);
  list("MCP servers to Codex", result.mcp.toCodex);
  list("MCP servers repaired in Grok", result.mcp.toGrok ?? []);
  list("Skills to Claude", result.skills.toClaude);
  list("Skills to Codex", result.skills.toCodex);
  const count =
    result.mcp.toClaude.length + result.mcp.toCodex.length + (result.mcp.toGrok?.length ?? 0) +
    result.skills.toClaude.length + result.skills.toCodex.length;
  const errors = [...result.mcp.errors, ...result.skills.errors];
  const notes = [...result.mcp.skipped, ...result.skills.skipped];
  const verb = result.dryRun ? "would copy" : "copied";
  let headline: string;
  if (count === 0) {
    headline = result.dryRun
      ? "Nothing to copy. Claude and Codex already share every entry that can be shared."
      : "Nothing copied. Claude and Codex already share every entry that can be shared.";
  } else {
    headline = `Sync ${verb} ${count} ${count === 1 ? "entry" : "entries"}.`;
  }
  for (const error of errors) lines.push(`Problem: ${error}`);
  for (const note of notes) lines.push(note);
  return { tone: errors.length > 0 ? "error" : "ok", headline, lines };
}

export function syncCount(result: AgentSyncResult): number {
  return (
    result.mcp.toClaude.length + result.mcp.toCodex.length + result.skills.toClaude.length +
    result.skills.toCodex.length
  );
}

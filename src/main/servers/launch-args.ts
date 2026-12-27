// Extra startup arguments per agent runtime, from Settings. They ride on the
// command line of each launch Codara makes (and of a `claude`, `codex`,
// `grok`, `pi` or `agy` typed in a Codara pane, through the args files the pane
// functions read), never in ~/.claude, ~/.codex, ~/.grok or any CLI config.
// The text is split into argv here, once: nothing a user types is ever run
// by a shell, and anything that would need one is refused.

import { promises as fs, readFileSync } from "node:fs";
import { join } from "node:path";

import {
  LAUNCH_ARG_RUNTIMES,
  type LaunchArgRuntime,
  type LaunchArgsCheck,
  type LaunchArgsSettings,
} from "../../shared/servers";
import { codaraHome } from "../codara-home";
import { writeFileAtomic } from "../fs-atomic";

const FILE = "agent-launch-args.json";
const MAX_CHARS = 1_000;
const MAX_ARGS = 40;

/**
 * Flags Codara itself sets on a launch (its hooks, its tool server, the
 * session it resumes or tracks). A user copy would break that launch.
 */
const RESERVED: Record<LaunchArgRuntime, readonly string[]> = {
  claude: ["--settings", "--mcp-config", "--strict-mcp-config", "--session-id", "--resume", "-r", "--continue", "-c", "--print", "-p", "--output-format", "--input-format"],
  codex: ["resume", "exec"],
  grok: ["--session-id", "-s", "--resume", "-r", "--continue", "-c", "--single", "-p", "--output-format"],
  omp: ["--session-id", "--restore", "--fork", "--profile", "--session-dir", "--no-session", "--resume", "-r", "--continue", "-c", "--print", "-p", "--mode", "--mcp-config"],
  pi: ["--session", "--resume", "-r", "--continue", "-c", "--print", "-p", "--mode"],
  // agy is checked against an allowlist instead (ANTIGRAVITY_FLAGS below).
  antigravity: [],
};
/**
 * The only agy flags Settings may add (`agy --help`, 1.5.13), and whether
 * each takes a value. agy parses flags the Go way: `-flag` is `--flag` and
 * the first plain word starts a subcommand (`acp`, `remote-control`), so a
 * value is written `--name=value` and no separate word is ever let through,
 * whatever agy's own flag types turn out to be. Codara starts agy only for
 * the person at the keyboard: print, stream, prompt, resume, settings and
 * remote flags stay out.
 */
const ANTIGRAVITY_FLAGS: ReadonlyMap<string, boolean> = new Map([
  ["mode", true],
  ["model", true],
  ["effort", true],
  ["agent", true],
  ["add-dir", true],
  ["project", true],
  ["log-file", true],
  ["new-project", false],
  ["sandbox", false],
  ["dangerously-skip-permissions", false],
]);

function checkAntigravityArgs(argv: readonly string[]): void {
  const allowed = [...ANTIGRAVITY_FLAGS].map(([name, value]) => (value ? `--${name}=...` : `--${name}`)).join(", ");
  for (const arg of argv) {
    // Windows PowerShell 5.1 passes a " inside an argument unescaped, and a
    // trailing \ escapes the closing quote: either would split the argument.
    if (arg.includes('"') || arg.endsWith("\\")) {
      throw new LaunchArgsError(`${arg.split("=")[0]}: a value cannot contain " or end with \\.`);
    }
    const match = /^--?([a-z][a-z-]*)(?:=([\s\S]*))?$/.exec(arg);
    const takesValue = match ? ANTIGRAVITY_FLAGS.get(match[1]) : undefined;
    if (!match || takesValue === undefined) {
      const shown = arg.startsWith("-") ? arg.split("=")[0] : `"${arg}"`;
      throw new LaunchArgsError(`${shown} cannot be added for Antigravity. Allowed: ${allowed}.`);
    }
    const [, name, inline] = match;
    if (!takesValue && inline !== undefined) throw new LaunchArgsError(`--${name} takes no value.`);
    if (takesValue && !inline) throw new LaunchArgsError(`Write --${name}=value, with the value after =.`);
  }
}
/**
 * Options that take every following word as another value. The Settings
 * flags sit right before what the user types after the command, so the
 * spaced form would swallow a typed prompt; the --opt=value form ends the
 * option at its one value in both Commander (claude) and clap (codex).
 */
const VARIADIC: Record<LaunchArgRuntime, readonly string[]> = {
  claude: ["--add-dir", "--allowedTools", "--allowed-tools", "--disallowedTools", "--disallowed-tools", "--tools", "--betas", "--file"],
  codex: ["-i", "--image"],
  grok: [],
  omp: [],
  pi: [],
  antigravity: [],
};
// Codex takes config overrides as -c key=value; Codara's own keys stay its own.
const CODEX_RESERVED_KEYS = /^\s*(?:mcp_servers\s*\.\s*(?:codara-studio\b|"codara-studio"|'codara-studio')|notify\s*=|tui\s*\.\s*notifications\s*=)/;

export class LaunchArgsError extends Error {}

/** Splits what the user typed into argv: quotes group, nothing expands, shell syntax is refused. */
export function splitLaunchArgs(text: string): string[] {
  if (/[\r\n\0]/.test(text)) throw new LaunchArgsError("Use one line; new lines are not allowed.");
  const out: string[] = [];
  let token = "";
  let started = false;
  let quote: "'" | '"' | null = null;
  for (const char of text) {
    if (quote) {
      if (char === quote) {
        quote = null;
        continue;
      }
      if (quote === '"' && (char === "$" || char === "`")) {
        throw new LaunchArgsError(`${char} is not allowed: arguments are passed as typed, never expanded.`);
      }
      token += char;
      continue;
    }
    if (/\s/.test(char)) {
      if (started) out.push(token);
      token = "";
      started = false;
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      started = true;
      continue;
    }
    if (";&|<>`$(){}\\".includes(char)) {
      throw new LaunchArgsError(`${char} is shell syntax, which launch arguments cannot use. Quote a value that contains it.`);
    }
    token += char;
    started = true;
  }
  if (quote) throw new LaunchArgsError("A quote is not closed.");
  if (started) out.push(token);
  return out;
}

export function checkLaunchArgs(runtime: LaunchArgRuntime, text: string): LaunchArgsCheck {
  try {
    if (text.length > MAX_CHARS) throw new LaunchArgsError(`Keep it under ${MAX_CHARS} characters.`);
    const argv = splitLaunchArgs(text);
    if (argv.length > MAX_ARGS) throw new LaunchArgsError(`At most ${MAX_ARGS} arguments.`);
    if (argv.length && !argv[0].startsWith("-")) {
      throw new LaunchArgsError(`Start with a flag, such as --verbose. "${argv[0]}" would be read as a prompt or a command.`);
    }
    if (runtime === "antigravity") checkAntigravityArgs(argv);
    for (let index = 0; index < argv.length; index += 1) {
      const arg = argv[index];
      const flag = arg.includes("=") && arg.startsWith("--") ? arg.slice(0, arg.indexOf("=")) : arg;
      if (RESERVED[runtime].includes(flag)) {
        throw new LaunchArgsError(`${flag} is set by Codara for each launch and cannot be added here.`);
      }
      if (VARIADIC[runtime].includes(arg)) {
        const example = `${arg.startsWith("--") ? arg : "--image"}=${argv[index + 1] ?? "value"}`;
        throw new LaunchArgsError(`Write ${arg} as ${example}, one value per flag. With a space it would also take the prompt typed after the command as a value.`);
      }
      if (runtime === "codex" && (arg === "-c" || arg === "--config")) {
        const value = argv[index + 1] ?? "";
        if (CODEX_RESERVED_KEYS.test(value)) throw new LaunchArgsError(`${value.split("=")[0]} is set by Codara for each launch.`);
      }
      if (runtime === "codex" && arg.startsWith("--config=") && CODEX_RESERVED_KEYS.test(arg.slice("--config=".length))) {
        throw new LaunchArgsError("That config key is set by Codara for each launch.");
      }
    }
    return { ok: true, argv, error: null };
  } catch (error) {
    return { ok: false, argv: [], error: error instanceof Error ? error.message : String(error) };
  }
}

function settingsPath(): string {
  return join(codaraHome(), FILE);
}

function clean(raw: unknown): LaunchArgsSettings {
  const value = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const args: LaunchArgsSettings["args"] = {};
  const given = value.args && typeof value.args === "object" ? (value.args as Record<string, unknown>) : {};
  for (const runtime of LAUNCH_ARG_RUNTIMES) {
    const text = given[runtime];
    if (typeof text === "string" && text.trim()) args[runtime] = text.trim();
  }
  return { args, claudeChrome: value.claudeChrome === true };
}

let cached: { at: number; settings: LaunchArgsSettings } | null = null;
const CACHE_MS = 2_000;

export function readLaunchArgsSettings(): LaunchArgsSettings {
  const now = Date.now();
  if (cached && now - cached.at < CACHE_MS) return cached.settings;
  let settings: LaunchArgsSettings;
  try {
    settings = clean(JSON.parse(readFileSync(settingsPath(), "utf8")));
  } catch {
    settings = { args: {}, claudeChrome: false };
  }
  cached = { at: now, settings };
  return settings;
}

/** The arguments a launch of this runtime gets from Settings; invalid text adds nothing. */
export function extraLaunchArgs(runtime: LaunchArgRuntime, settings = readLaunchArgsSettings()): string[] {
  const text = settings.args[runtime] ?? "";
  const checked = text ? checkLaunchArgs(runtime, text) : { ok: true, argv: [] as string[], error: null };
  const argv = checked.ok ? [...checked.argv] : [];
  if (runtime === "claude" && settings.claudeChrome && !argv.includes("--chrome") && !argv.includes("--no-chrome")) {
    argv.push("--chrome");
  }
  return argv;
}

const SKIPS_PERMISSIONS = /^--?(?:dangerously-(?:skip-permissions|bypass-approvals-and-sandbox)|yolo|always-approve|approve-for-me|full-auto)(?:=|$)|\bbypassPermissions$|\bdanger-full-access\b/;
const ANTIGRAVITY_OTHER_MODE = /^--?mode=(?!(?:default|accept-edits|auto|plan)$)/;

/** Whether the user's own flags let this agent act without asking, whichever mode Studio starts it in. */
export function launchArgsSkipPermissions(runtime: LaunchArgRuntime, settings = readLaunchArgsSettings()): boolean {
  return extraLaunchArgs(runtime, settings).some((arg) =>
    SKIPS_PERMISSIONS.test(arg) || (runtime === "antigravity" && ANTIGRAVITY_OTHER_MODE.test(arg)));
}

let writes: Promise<unknown> = Promise.resolve();

/** Saves after checking every runtime's text; the first problem is refused with its message. */
export function saveLaunchArgsSettings(next: LaunchArgsSettings): Promise<LaunchArgsSettings> {
  const settings = clean(next);
  for (const runtime of LAUNCH_ARG_RUNTIMES) {
    const text = settings.args[runtime];
    if (!text) continue;
    const checked = checkLaunchArgs(runtime, text);
    if (!checked.ok) return Promise.reject(new LaunchArgsError(`${runtime}: ${checked.error}`));
  }
  const write = writes.catch(() => undefined).then(async () => {
    await fs.mkdir(codaraHome(), { recursive: true });
    await writeFileAtomic(settingsPath(), `${JSON.stringify({ version: 1, ...settings }, null, 2)}\n`);
    cached = { at: Date.now(), settings };
    return settings;
  });
  writes = write;
  return write;
}

/** Test seam. */
export function resetLaunchArgsCacheForTests(): void {
  cached = null;
}

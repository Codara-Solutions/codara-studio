import { readFile, realpath, stat } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import type {
  ChatMode,
  CoraExecutionPolicy,
  PiSubscriptionProvider,
  ProjectPolicyMode,
} from "@shared/types";
import { familyForModelId, familyForSubscription } from "../../shared/agent-families";
import {
  compactAtOverrideTokens,
  normalizeAutoCompactPercent,
  resolveCompactAtTokens,
} from "@shared/context-compaction";
import { isRemotePath } from "@shared/remote";
import { sanitizeAppImageChildEnv, sanitizeElectronViteDevEnv, sanitizeNpmRunScriptEnv } from "../env-sanitize";

export const CODARA_PI_PACKAGE = "@earendil-works/pi-coding-agent";
/**
 * The Pi build bundled with the app. Codara's main process uses it as a
 * library (credential storage, sign-in flows, the model catalog); Cora's
 * sessions run the Pi the user installed.
 */
export const CODARA_PI_VERSION = "1.7.0";
/**
 * The oldest installed Pi Cora runs on. Its RPC mode, command-line flags and
 * the extension events Cora's extensions use are unchanged through 1.7, apart
 * from before_agent_start runs without a prompt, which the extension handles.
 */
export const CODARA_PI_MIN_VERSION = "0.85.1";
/**
 * What Settings' Install button installs: the tested minor line, never npm's
 * latest. A user who updates Pi themselves still runs that build; the
 * launcher falls back to the bundled Pi when it cannot start.
 */
export const CODARA_PI_INSTALL_SPEC = `${CODARA_PI_PACKAGE}@~${CODARA_PI_VERSION}`;
/** How the user installs, and later updates, Pi themselves. */
export const PI_INSTALL_COMMAND = `npm install -g ${CODARA_PI_INSTALL_SPEC}`;
/** Vendored Pi extension that registers the provider-native web_search tool.
 * It is a normal dependency of this repo, never the user's own pi packages. */
export const CODARA_PI_WEB_SEARCH_PACKAGE = "pi-web-search";
export const CLAUDE_SUBSCRIPTION_SYSTEM_PROMPT =
  "You are Claude Code, Anthropic's official CLI for Claude.";

/**
 * Context tokens at which Cora's Pi sessions compact. Pi's own trigger sits at
 * contextWindow - 16384, which is ~984k on the 1M-window models; Codara wants
 * a far smaller working context. The launcher stamps the effective value into
 * CODARA_PI_COMPACT_AT_TOKENS for every manager and worker plan, and the
 * bundled extension (resources/pi-cora/compaction.ts) is the enforcement
 * point.
 *
 * The number itself lives in @shared/context-compaction so the renderer's
 * context meter measures against the same ceiling. The extension keeps a third
 * copy because resources/ cannot import from src;
 * scripts/test-pi-cora-extension.cjs asserts all three agree.
 */
export { DEFAULT_PI_COMPACT_AT_TOKENS } from "@shared/context-compaction";

/** Read the user's compaction override. Absurd values (0, negative, NaN) fall
 *  back to the default rather than disabling compaction. */
export function resolvePiCompactAtTokens(
  baseEnv: NodeJS.ProcessEnv = process.env,
): number {
  return resolveCompactAtTokens(baseEnv.CODARA_PI_COMPACT_AT_TOKENS);
}

export type { PiSubscriptionProvider };
export type PiProvider = PiSubscriptionProvider | "openrouter";
export type PiManagerMode = "talk" | "execute" | "automation";
export type PiThinkingLevel =
  | "off"
  | "minimal"
  | "low"
  | "medium"
  | "high"
  | "xhigh"
  | "max";

export interface PiRuntimeLocation {
  packageRoot: string;
  packageJsonPath: string;
  entrypoint: string;
  version: string;
  /** Whether this is the user's own install or the build bundled with the
   *  app. Absent means unknown and is never retried on another build. */
  source?: "user" | "bundled";
}

export interface PiSubscriptionAuthStatus {
  provider: PiSubscriptionProvider;
  type: "oauth";
  expiresAt: number | null;
  expired: boolean;
  canRefresh: boolean;
}

export interface PiManagerLaunchOptions {
  runtime: PiRuntimeLocation;
  provider: PiProvider;
  /** OpenRouter is the one metered API provider accepted here. The key is
   * process-local and never written into a Pi auth store or launch artifact. */
  apiKey?: string;
  configDir: string;
  /** Opaque account profile whose private configDir was selected. */
  accountProfileId?: string;
  sessionDir: string;
  sessionId: string;
  runId: string;
  mode: PiManagerMode;
  /** Original composer mode. Auto uses the execute roster but a distinct
   * system contract so conversational turns do not enter the completion
   * protocol. */
  chatMode?: ChatMode;
  executionPolicy?: CoraExecutionPolicy;
  cwd: string;
  bridgePath: string;
  extensionPaths: readonly string[];
  /** Mode-600 JSON roster of user MCP servers assigned to this session's scope.
   * Both this and mcpSdkDir must be present or the bridge stays dormant. */
  mcpConfigPath?: string;
  /** Directory holding the MCP SDK's CJS client build. The extension requires
   * it by absolute path because a packaged extension cannot resolve bare
   * specifiers from inside app.asar. */
  mcpSdkDir?: string;
  /** Exact skill folders (or skill .md files) the session loads. When set on a
   * trusted launch, Pi's own skill discovery is turned off and only these
   * load, so a skill switched off in the Capability Center stays off and
   * Claude's and Codex's skill folders reach Pi. Undefined keeps Pi's
   * default discovery. Untrusted launches never load skills. */
  skillPaths?: readonly string[];
  processExecutable?: string;
  model?: string;
  thinking?: PiThinkingLevel;
  sessionName?: string;
  /** Repository policy/resource discovery mode. Missing preserves legacy trusted behavior. */
  projectPolicyMode?: ProjectPolicyMode;
  /**
   * Internal worker-only seam. Untrusted managers have no native Pi tools;
   * workers keep the native file tools so the bundled tool_call fence can
   * contain them. Never set this for a manager session.
   */
  retainBuiltinToolsForUntrustedWorker?: boolean;
  codaraHomeDir?: string;
  /**
   * The composer's fast-mode toggle (AppSettings.openAiFastMode), already
   * narrowed to whether this provider and model can run fast. Only Codex
   * does: the bundled extension applies OpenAI's priority tier per request.
   * Defaults to off so a missing setting can never silently buy the pricier
   * mode.
   */
  fastMode?: boolean;
  /** AppSettings.coraAutoCompactPercent. null or absent is Auto. */
  autoCompactPercent?: number | null;
  baseEnv?: NodeJS.ProcessEnv;
}

export interface PiManagerLaunchPlan {
  command: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  provider: PiProvider;
  /** Opaque account profile that owns this process; no credential material. */
  accountProfileId?: string;
  model: string;
  thinking: PiThinkingLevel;
  sessionId: string;
  executionPolicy: CoraExecutionPolicy;
  projectPolicyMode: ProjectPolicyMode;
  /** Set only when a roster was handed over, so the caller can delete the file
   * when the session ends. */
  mcpConfigPath: string | null;
  /** Process-local revocation handle for an untrusted Pi socket claim. Never
   * serialized or exposed to the renderer. */
  agentSocketCapabilityId?: string;
  /** Absolute lease boundary for the process-local socket claim. Main-only;
   * a live Pi process must be rotated instead of reusing an expired lease. */
  agentSocketCapabilityExpiresAt?: number;
  /** Which Pi build this plan runs, so a failed start on the user's install
   *  can be retried on the bundled one. */
  runtimeSource?: "user" | "bundled";
  runtimeVersion?: string;
}

const DEFAULT_MODELS: Record<PiProvider, string> = {
  // Never make the premium tier an implicit fallback. Callers that passed the
  // user's explicit Fable selection keep it; missing model choices land on
  // Opus so the Settings gate cannot be bypassed by a provider default.
  anthropic: "claude-opus-5",
  "openai-codex": "gpt-5.6-sol",
  xai: "grok-4.6",
  openrouter: "openrouter/auto",
};

const API_CREDENTIAL_NAMES = new Set([
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_OAUTH_TOKEN",
  "OPENAI_API_KEY",
  "AZURE_OPENAI_API_KEY",
  "AZURE_OPENAI_AD_TOKEN",
  "OPENROUTER_API_KEY",
  "AI_GATEWAY_API_KEY",
  "AWS_ACCESS_KEY_ID",
  "AWS_SECRET_ACCESS_KEY",
  "AWS_SESSION_TOKEN",
  "AWS_BEARER_TOKEN_BEDROCK",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function assertSafeSegment(value: string, label: string): void {
  if (!nonEmptyString(value) || value.length > 200 ||
      !/^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/.test(value)) {
    throw new Error(`${label} must use Pi's safe session-id character set`);
  }
}

function validateProviderModel(provider: PiProvider, model: string): void {
  if (provider === "openrouter") {
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*\/[A-Za-z0-9][A-Za-z0-9._/:+-]*$/.test(model)) {
      throw new Error(`OpenRouter model id must use the provider/model form: ${model}`);
    }
    return;
  }
  const family = familyForModelId(model);
  if (!family || familyForSubscription(provider).runtime !== family) {
    throw new Error(`Model ${model} is not compatible with Pi provider ${provider}`);
  }
}

/**
 * Locate the exact Pi build Codara was tested against. Search roots are
 * node_modules directories, allowing callers to provide both development and
 * app.asar.unpacked locations without this pure module importing Electron.
 */
export async function resolvePinnedPiRuntime(
  nodeModulesRoots: readonly string[],
): Promise<PiRuntimeLocation> {
  const mismatches: string[] = [];
  for (const root of nodeModulesRoots) {
    const packageRoot = join(resolve(root), "@earendil-works", "pi-coding-agent");
    const packageJsonPath = join(packageRoot, "package.json");
    let manifest: unknown;
    try {
      manifest = JSON.parse(await readFile(packageJsonPath, "utf8"));
    } catch {
      continue;
    }
    if (!isRecord(manifest) || manifest.name !== CODARA_PI_PACKAGE) continue;
    if (manifest.version !== CODARA_PI_VERSION) {
      mismatches.push(`${packageJsonPath} (${String(manifest.version)})`);
      continue;
    }
    const bin = isRecord(manifest.bin) ? manifest.bin.pi : null;
    if (!nonEmptyString(bin)) throw new Error(`Pinned Pi package has no pi executable: ${packageJsonPath}`);
    const entrypoint = join(packageRoot, bin);
    const entryStat = await stat(entrypoint).catch(() => null);
    if (!entryStat?.isFile()) throw new Error(`Pinned Pi executable is missing: ${entrypoint}`);
    return {
      packageRoot,
      packageJsonPath,
      entrypoint,
      version: CODARA_PI_VERSION,
      source: "bundled",
    };
  }
  const detail = mismatches.length ? ` Version mismatches: ${mismatches.join(", ")}.` : "";
  throw new Error(`Codara's pinned Pi runtime ${CODARA_PI_VERSION} is not installed.${detail}`);
}

/** Compare two Pi versions by major, minor and patch; a pre-release tag is ignored. */
export function comparePiVersions(a: string, b: string): number {
  const parts = (version: string): number[] =>
    version
      .trim()
      .replace(/^v/, "")
      .split(/[-+]/)[0]
      .split(".")
      .slice(0, 3)
      .map((part) => Number.parseInt(part, 10) || 0);
  const left = parts(a);
  const right = parts(b);
  for (let index = 0; index < 3; index += 1) {
    const delta = (left[index] ?? 0) - (right[index] ?? 0);
    if (delta !== 0) return delta < 0 ? -1 : 1;
  }
  return 0;
}

/**
 * Locate the Pi the user installed, among candidate package roots (the
 * package a `pi` executable links into, or npm's global layout beside it).
 * Any version from CODARA_PI_MIN_VERSION up runs Cora; updating it is the
 * user's call.
 */
export async function resolveInstalledPiRuntime(
  packageRoots: readonly string[],
): Promise<PiRuntimeLocation> {
  const tooOld: string[] = [];
  for (const root of packageRoots) {
    const packageRoot = resolve(root);
    const packageJsonPath = join(packageRoot, "package.json");
    let manifest: unknown;
    try {
      manifest = JSON.parse(await readFile(packageJsonPath, "utf8"));
    } catch {
      continue;
    }
    if (!isRecord(manifest) || manifest.name !== CODARA_PI_PACKAGE) continue;
    if (!nonEmptyString(manifest.version)) continue;
    if (comparePiVersions(manifest.version, CODARA_PI_MIN_VERSION) < 0) {
      tooOld.push(manifest.version);
      continue;
    }
    const bin = isRecord(manifest.bin) ? manifest.bin.pi : null;
    if (!nonEmptyString(bin)) continue;
    const entrypoint = join(packageRoot, bin);
    const entryStat = await stat(entrypoint).catch(() => null);
    if (!entryStat?.isFile()) continue;
    return { packageRoot, packageJsonPath, entrypoint, version: manifest.version, source: "user" };
  }
  if (tooOld.length > 0) {
    throw new Error(
      `Pi ${tooOld[0]} is installed, but Cora needs Pi ${CODARA_PI_MIN_VERSION} or newer. Update it with: ${PI_INSTALL_COMMAND}`,
    );
  }
  throw new Error(
    `Pi is not installed. Install it from Codara's account settings, or run: ${PI_INSTALL_COMMAND}`,
  );
}

/**
 * The package roots a `pi` executable can belong to: the package its link
 * resolves into (npm, pnpm and bun link global binaries), then npm's global
 * layouts beside a shim that is not a link (`<prefix>/bin/pi` and Windows'
 * `<prefix>\pi.cmd`).
 */
export async function piPackageRootsForBinary(binary: string): Promise<string[]> {
  const roots: string[] = [];
  const real = await realpath(binary).catch(() => binary);
  let dir = dirname(real);
  for (let depth = 0; depth < 6; depth += 1) {
    const manifest = await readFile(join(dir, "package.json"), "utf8")
      .then((raw) => JSON.parse(raw) as unknown)
      .catch(() => null);
    if (isRecord(manifest) && manifest.name === CODARA_PI_PACKAGE) {
      roots.push(dir);
      break;
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  const shimDir = dirname(resolve(binary));
  roots.push(join(dirname(shimDir), "lib", "node_modules", "@earendil-works", "pi-coding-agent"));
  roots.push(join(shimDir, "node_modules", "@earendil-works", "pi-coding-agent"));
  return [...new Set(roots.map((root) => resolve(root)))];
}

/**
 * Locate a file inside the `@earendil-works/pi-ai` build that the pinned Pi
 * actually uses, following Node's own lookup order: pi-coding-agent's private
 * node_modules first, then every ancestor's node_modules. The layout differs
 * between environments — a dev install nests pi-ai under pi-coding-agent when
 * another dependency pins an older copy at the top level, while
 * electron-builder re-hoists the production graph so the packaged app carries
 * a single top-level copy — and pi-ai's `exports` map forbids resolving deep
 * paths through import(), so the search is done by hand.
 */
export async function resolvePiAiModulePath(
  packageRoot: string,
  ...segments: readonly string[]
): Promise<string> {
  const searched: string[] = [];
  let dir = resolve(packageRoot);
  for (;;) {
    const candidate = join(dir, "node_modules", "@earendil-works", "pi-ai", ...segments);
    searched.push(candidate);
    const found = await stat(candidate).catch(() => null);
    if (found?.isFile()) return candidate;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  throw new Error(
    `Pinned Pi does not ship ${join("@earendil-works", "pi-ai", ...segments)}. Searched: ${searched.join(", ")}`,
  );
}

/**
 * Locate the vendored pi-web-search extension entry, reading the package's own
 * `pi` manifest instead of hardcoding its layout. Returns null rather than
 * throwing: web search is an enhancement, so a build without the package must
 * still launch a session.
 */
export async function resolvePiWebSearchExtension(
  nodeModulesRoots: readonly string[],
): Promise<string | null> {
  for (const root of nodeModulesRoots) {
    const packageRoot = join(resolve(root), CODARA_PI_WEB_SEARCH_PACKAGE);
    let manifest: unknown;
    try {
      manifest = JSON.parse(await readFile(join(packageRoot, "package.json"), "utf8"));
    } catch {
      continue;
    }
    if (!isRecord(manifest) || manifest.name !== CODARA_PI_WEB_SEARCH_PACKAGE) continue;
    const piManifest = isRecord(manifest.pi) ? manifest.pi : null;
    const declared = Array.isArray(piManifest?.extensions) ? piManifest.extensions : [];
    for (const entry of declared) {
      if (!nonEmptyString(entry)) continue;
      const entryPath = resolve(packageRoot, entry);
      const entryStat = await stat(entryPath).catch(() => null);
      if (entryStat?.isFile()) return entryPath;
    }
  }
  return null;
}

/**
 * Validate that Pi will authenticate through an OAuth subscription record. The
 * returned object deliberately contains no access or refresh token.
 */
export async function inspectPiSubscriptionAuth(
  authFilePath: string,
  provider: PiSubscriptionProvider,
  now = Date.now(),
): Promise<PiSubscriptionAuthStatus> {
  const authStat = await stat(authFilePath);
  if (process.platform !== "win32" && (authStat.mode & 0o077) !== 0) {
    throw new Error("Pi subscription auth must not be readable by group or other users");
  }
  const parsed: unknown = JSON.parse(await readFile(authFilePath, "utf8"));
  if (!isRecord(parsed)) throw new Error("Pi auth store must contain a JSON object");
  const record = parsed[provider];
  if (!isRecord(record) || record.type !== "oauth") {
    throw new Error(`Pi provider ${provider} is not authenticated with OAuth`);
  }
  if (!nonEmptyString(record.access)) {
    throw new Error(`Pi provider ${provider} has no OAuth access token`);
  }
  const expiresAt = typeof record.expires === "number" && Number.isFinite(record.expires)
    ? record.expires
    : null;
  return {
    provider,
    type: "oauth",
    expiresAt,
    expired: expiresAt !== null && expiresAt <= now,
    canRefresh: nonEmptyString(record.refresh),
  };
}

/**
 * Pi's own provider retry budget for every Cora process. Pi's default (3
 * retries from 2s, about 14s in all) is shorter than a typical provider
 * overload burst, which then parked the run. Six retries back off for about
 * two minutes; the longest single sleep (64s) stays under the worker's
 * provider-failure grace in agent-liveness.ts, and Pi emits auto_retry_start
 * before each sleep, so liveness sees progress throughout.
 */
export const CODARA_PI_RETRY_SETTINGS = {
  enabled: true,
  maxRetries: 6,
  baseDelayMs: 2_000,
} as const;

/**
 * Pi's "streaming" cache warming (its default before 1.5.1): idle between
 * runs spends nothing; during an active run Pi re-sends the cached prompt
 * only when it expects the warm to save more than it costs (a long tool
 * call). Each warm is counted in the run's Costs (pi-turn.ts,
 * pi-worker-usage.ts).
 */
export const CODARA_PI_CACHE_WARMING = "streaming";

/**
 * Merge Codara's keys into the settings.json of an isolated Pi agent dir and
 * return the result, leaving every other key as it was. `shellPath` is set
 * only when one was resolved, so a path the user wrote by hand survives.
 */
export function mergeCodaraPiAgentSettings(
  existing: unknown,
  options: { shellPath?: string | null } = {},
): Record<string, unknown> {
  const base = isRecord(existing) ? { ...existing } : {};
  const retry = isRecord(base.retry) ? base.retry : {};
  base.retry = { ...retry, ...CODARA_PI_RETRY_SETTINGS };
  // Pi 1.5.1 made "idle" the default: it also re-sends a cached prompt
  // between runs, for up to 30 minutes. Cora's manager sits idle for minutes
  // while workers run, and on OpenRouter each warm is a charge the user never
  // asked for, so Codara keeps "streaming": nothing between runs, cost-aware
  // warms only during a run.
  if (typeof base.cacheWarming !== "string") base.cacheWarming = CODARA_PI_CACHE_WARMING;
  if (options.shellPath) base.shellPath = options.shellPath;
  return base;
}

/**
 * Where Git for Windows' bash.exe may live, best first. Pi itself only checks
 * %ProgramFiles%\Git and then any bash.exe on PATH, which misses user-scope
 * installs (winget, scoop) and can land on System32\bash.exe, the WSL
 * launcher, which runs Cora's commands in Linux against /mnt/c paths.
 * `gitExecutable` is the git.exe found on PATH, when there is one.
 */
export function windowsGitBashCandidates(
  env: NodeJS.ProcessEnv,
  gitExecutable?: string | null,
): string[] {
  const win = (...parts: string[]): string => parts.join("\\");
  const candidates: string[] = [];
  for (const root of [env.ProgramFiles, env.ProgramW6432, env["ProgramFiles(x86)"]]) {
    if (root) candidates.push(win(root, "Git", "bin", "bash.exe"));
  }
  if (env.LOCALAPPDATA) candidates.push(win(env.LOCALAPPDATA, "Programs", "Git", "bin", "bash.exe"));
  const scoop = env.SCOOP || (env.USERPROFILE ? win(env.USERPROFILE, "scoop") : "");
  if (scoop) candidates.push(win(scoop, "apps", "git", "current", "bin", "bash.exe"));
  if (gitExecutable) {
    // <git root>\cmd\git.exe or <git root>\mingw64\bin\git.exe
    const segments = gitExecutable.split(/[\\/]/);
    for (const depth of [2, 3]) {
      if (segments.length > depth) {
        candidates.push(win(...segments.slice(0, segments.length - depth), "bin", "bash.exe"));
      }
    }
  }
  return [...new Set(candidates)];
}

/**
 * Strip every API-key override before launching Pi. OAuth is read only from
 * Codara's isolated, mode-600 auth store; inheriting a shell API key would
 * silently turn a subscription experiment into metered API usage.
 */
export function buildPiSubscriptionEnvironment(
  baseEnv: NodeJS.ProcessEnv,
  configDir: string,
  sessionDir: string,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (typeof value !== "string") continue;
    const upper = key.toUpperCase();
    if (API_CREDENTIAL_NAMES.has(upper) || upper.endsWith("_API_KEY") || upper.endsWith("_API_KEY_FILE") ||
      upper.startsWith("CODARA_PI_") || upper === "SPARK_AGENT_SOCKET" ||
      upper === "SPARK_AGENT_TOKEN" || upper === "SPARK_AGENT_CAPABILITY" ||
      upper === "SPARK_MCP_MODE" || upper === "SPARK_RUN_ID" ||
      upper === "SPARK_AUTOMATION_ID" || upper === "SPARK_NODE_ID") continue;
    env[key] = value;
  }
  // Pi's bash tool hands its own env to every command it runs in the user's
  // project, so a dev app's wiring would reach their builds and test runs.
  sanitizeElectronViteDevEnv(env);
  sanitizeNpmRunScriptEnv(env);
  sanitizeAppImageChildEnv(env);
  env.ELECTRON_RUN_AS_NODE = "1";
  env.PI_CODING_AGENT_DIR = resolve(configDir);
  env.PI_CODING_AGENT_SESSION_DIR = resolve(sessionDir);
  // Pi 1.7 dropped install telemetry and this variable with it; a user's own
  // Pi older than that still reads it.
  env.PI_TELEMETRY = "0";
  // pi-web-search reads an optional search-model override from this path and
  // otherwise defaults to $HOME/.pi, the user's own pi installation. Pin it
  // inside Codara's isolated agent dir: no file exists there, so the extension
  // searches with the session's own model and Codara never reads ~/.pi.
  env.PI_WEB_SEARCH_CONFIG = join(resolve(configDir), "web-search.json");
  return env;
}

/** Build the deterministic RPC launch used by the experimental Cora backend. */
export function buildPiManagerLaunchPlan(options: PiManagerLaunchOptions): PiManagerLaunchPlan {
  // An ssh:// workspace path resolves to a nonsense local directory and the
  // spawn then fails with a misleading ENOENT.
  if (isRemotePath(options.cwd)) {
    throw new Error(
      "Cora runs on local folders only for now. Open a local clone of this project, or use a terminal agent on the SSH host.",
    );
  }
  assertSafeSegment(options.sessionId, "Pi session id");
  assertSafeSegment(options.runId, "Codara run id");
  const model = options.model?.trim() || DEFAULT_MODELS[options.provider];
  validateProviderModel(options.provider, model);
  const thinking = options.thinking ?? "high";
  const executionPolicy: CoraExecutionPolicy =
    options.executionPolicy === "deep" ? "deep" : "fast";
  const projectPolicyMode: ProjectPolicyMode =
    options.projectPolicyMode === "untrusted-pull-request"
      ? "untrusted-pull-request"
      : "trusted";
  const extensionPaths = options.extensionPaths.map((value) => resolve(value));
  if (extensionPaths.length === 0) throw new Error("Cora's Pi backend requires a bundled extension");

  const args = [
    options.runtime.entrypoint,
    "--mode",
    "rpc",
    projectPolicyMode === "untrusted-pull-request"
      ? "--no-approve"
      : "--approve",
    "--provider",
    options.provider,
    "--model",
    model,
    "--thinking",
    thinking,
    "--session-id",
    options.sessionId,
    "--session-dir",
    resolve(options.sessionDir),
    "--no-extensions",
  ];
  if (
    projectPolicyMode === "untrusted-pull-request" &&
    !options.retainBuiltinToolsForUntrustedWorker
  ) {
    args.push(
      "--no-builtin-tools",
      "--no-context-files",
      "--no-skills",
      "--no-prompt-templates",
      "--no-themes",
    );
  } else if (projectPolicyMode === "untrusted-pull-request") {
    args.push(
      "--no-context-files",
      "--no-skills",
      "--no-prompt-templates",
      "--no-themes",
    );
  } else if (options.skillPaths) {
    // --skill paths stay additive under --no-skills, which is what makes the
    // explicit list authoritative.
    args.push("--no-skills");
    for (const skillPath of options.skillPaths) args.push("--skill", resolve(skillPath));
  }
  if (options.sessionName?.trim()) args.push("--name", options.sessionName.trim());
  if (options.provider === "anthropic") {
    args.push("--system-prompt", CLAUDE_SUBSCRIPTION_SYSTEM_PROMPT);
  }
  for (const extensionPath of extensionPaths) args.push("--extension", extensionPath);

  const env = buildPiSubscriptionEnvironment(
    options.baseEnv ?? process.env,
    options.configDir,
    options.sessionDir,
  );
  if (options.provider === "openrouter") {
    const apiKey = options.apiKey?.trim();
    if (!apiKey) throw new Error("OpenRouter API key is not configured");
    env.OPENROUTER_API_KEY = apiKey;
  }
  env.SPARK_MCP_MODE = options.mode;
  env.SPARK_RUN_ID = options.runId;
  env.CODARA_PI_CHAT_MODE = options.chatMode ?? options.mode;
  env.CODARA_PI_EXECUTION_POLICY = executionPolicy;
  env.CODARA_PI_PROJECT_POLICY = projectPolicyMode;
  env.CODARA_PI_BRIDGE_PATH = resolve(options.bridgePath);
  // Every Cora Pi process (manager and worker) flows through this builder, so
  // the compaction trigger is stamped once here rather than at each call site.
  // buildPiSubscriptionEnvironment drops CODARA_PI_* from the inherited
  // environment, which makes this the only source the extension can read.
  // Worker launchers replace this with the tool-round pause mode.
  env.CODARA_PI_HOST_COMPACTION = "settled";
  env.CODARA_PI_COMPACT_AT_TOKENS = String(
    resolvePiCompactAtTokens(options.baseEnv ?? process.env),
  );
  // The extension prices the percentage off the window Pi reports for the
  // model it actually runs, so a 1M and a 200k model each get their own limit.
  // A developer token override in the base environment outranks it.
  const autoCompactPercent = normalizeAutoCompactPercent(options.autoCompactPercent);
  if (
    autoCompactPercent !== null &&
    compactAtOverrideTokens((options.baseEnv ?? process.env).CODARA_PI_COMPACT_AT_TOKENS) === null
  ) {
    env.CODARA_PI_COMPACT_PERCENT = String(autoCompactPercent);
  }
  // Fast-mode policy inputs. The extension's before_provider_request hook is
  // the only seam Pi 0.85.1 gives us for the request body, and it needs to
  // know which provider this process talks to and whether Settings enabled
  // fast mode. Only a Codex process carries the flag: Claude always runs at
  // standard speed, and OpenRouter's upstream pricing for a fast tier is
  // unknown to Codara.
  env.CODARA_PI_PROVIDER = options.provider;
  // A Claude process asks Studio to renew its login (the bundled extension's
  // anthropic-refresh.ts), so it names the account it runs as. An imported-PR
  // process does too: its scoped capability lists that one method.
  if (options.provider === "anthropic" && options.accountProfileId) {
    env.CODARA_PI_ACCOUNT_PROFILE_ID = options.accountProfileId;
  }
  if (options.fastMode === true && options.provider === "openai-codex") {
    env.CODARA_PI_FAST_MODE = "1";
  }
  // Both names or neither: a half-configured bridge would leave the extension
  // unable to load the SDK and would surface as a session-start failure.
  const mcpEnabled =
    projectPolicyMode === "trusted" &&
    Boolean(options.mcpConfigPath && options.mcpSdkDir);
  if (mcpEnabled) {
    env.CODARA_PI_MCP_CONFIG = resolve(options.mcpConfigPath!);
    env.CODARA_PI_MCP_SDK_DIR = resolve(options.mcpSdkDir!);
  }
  if (options.codaraHomeDir) env.CODARA_HOME_DIR = resolve(options.codaraHomeDir);

  return {
    command: options.processExecutable || process.execPath,
    args,
    cwd: resolve(options.cwd),
    env,
    provider: options.provider,
    ...(options.accountProfileId
      ? { accountProfileId: options.accountProfileId }
      : {}),
    model,
    thinking,
    sessionId: options.sessionId,
    executionPolicy,
    projectPolicyMode,
    mcpConfigPath: mcpEnabled ? resolve(options.mcpConfigPath!) : null,
    ...(options.runtime.source ? { runtimeSource: options.runtime.source } : {}),
    runtimeVersion: options.runtime.version,
  };
}

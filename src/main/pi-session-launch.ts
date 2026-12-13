import { access, constants, mkdtemp, open, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import type { ShellInfo } from "@shared/types";
import { PI_PROVIDERS_ONLY, piSessionAccountAvailable, piSessionModelRefusal } from "@shared/pi-session-account";
import { formatManualAgentStartup } from "./manual-agent-startup";
import { terminalPiGrant } from "./pi-terminal-grant";
import { piAgentDir, piSessionBucket } from "./pi-session-tracker";
import {
  codaraPiAccountRootDir, inspectPiAccountProfileAuthStore, piAccountCredentialIdentityFingerprint,
  piAccountProfilePaths, type PiAccountProfileAuthStatus,
} from "./orchestration/pi-account-auth-store";
import type { PiAccountProfile } from "./orchestration/pi-account-profiles";

type JsonObject = Record<string, unknown>;
const isRecord = (value: unknown): value is JsonObject => !!value && typeof value === "object" && !Array.isArray(value);
const unavailable = "The selected Pi account is unavailable. Reconnect or select a different account in Settings > Accounts.";

async function readConfig(path: string) {
  const info = await stat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return null;
  });
  if (!info) return undefined;
  if (!info.isFile() || info.size > 8 * 1024 * 1024) throw new Error("Check Pi’s configuration files and retry.");
  return readFile(path, "utf8");
}

async function readObject(path: string): Promise<JsonObject | undefined> {
  try {
    const text = await readConfig(path);
    if (text === undefined) return undefined;
    const value: unknown = JSON.parse(text.replace(/^\uFEFF/, ""));
    if (isRecord(value)) return value;
  } catch {
    // JSON.parse can quote credentials from the input.
  }
  throw new Error("Cannot read Pi’s account or model configuration. Check your Pi files and retry.");
}

async function studioGrant(profile: PiAccountProfile, state: PiAccountProfileAuthStatus) {
  const { id, provider } = profile;
  if (profile.identityFingerprint && state.accountFingerprint !== profile.identityFingerprint) return null;
  if (state.canRefresh && (state.expiresAt ?? 0) <= Date.now() + 10 * 60_000) {
    const { refreshPiSubscriptionProfileCredential } = await import("./orchestration/pi-subscription-auth");
    await refreshPiSubscriptionProfileCredential(id, provider);
  }
  const { authFile } = piAccountProfilePaths(codaraPiAccountRootDir(), id);
  const grant = (await readObject(authFile))?.[provider];
  if (!isRecord(grant) || grant.type !== "oauth" || typeof grant.access !== "string" || !grant.access ||
      typeof grant.expires !== "number" || !Number.isFinite(grant.expires) || grant.expires <= Date.now()) return null;
  // A concurrent reconnect must not switch the selected account's billing.
  if (state.accountFingerprint && piAccountCredentialIdentityFingerprint(provider, grant) !== state.accountFingerprint) return null;
  const { type, access, accountId, expires } = grant;
  return { type, access, accountId, expires, refresh: "" };
}

function localCredentials(stored: JsonObject): JsonObject {
  const result: JsonObject = Object.create(null);
  for (const [provider, value] of Object.entries(stored)) {
    if (!isRecord(value)) continue;
    if (value.type === "api_key") result[provider] = value;
    if (value.type === "oauth" && provider !== "anthropic") {
      // Retain provider-specific fields (for example Google's DPoP key).
      // A temporary copy must never rotate a personal account's refresh token.
      result[provider] = { ...value, refresh: "", refreshToken: undefined, refresh_token: undefined };
    }
  }
  return result;
}

async function copyResources(dir: string, home: string, pinned: boolean) {
  const folders = process.platform === "win32" ? [] : pinned ? ["extensions"] : ["extensions", "skills", "prompts", "themes"];
  for (const folder of folders) {
    const source = join(home, folder);
    const installed = await stat(source).catch((e: NodeJS.ErrnoException) => {
      if (e.code !== "ENOENT") throw e;
      return null;
    });
    if (installed?.isDirectory()) await symlink(source, join(dir, folder), "dir");
  }
  if (pinned) return;
  for (const file of ["settings.json", "keybindings.json", "mcp.json", "AGENTS.override.md", "AGENTS.md", "AGENTS.MD",
    "CLAUDE.md", "CLAUDE.MD", "SYSTEM.md", "APPEND_SYSTEM.md"]) {
    const content = await readConfig(join(home, file));
    if (content !== undefined) await writeFile(join(dir, file), content, { flag: "wx", mode: 0o600 });
  }
}

export async function piLoginArgs(id: string, cwd: string, inspect = inspectPiAccountProfileAuthStore) {
  if (id === PI_PROVIDERS_ONLY) return null;
  const { snapshot, statuses } = await inspect();
  // Pi has one credential per provider. An inactive account is never a
  // substitute for a missing or disconnected active one.
  const candidates = snapshot.profiles.flatMap<{ profile: PiAccountProfile; state?: PiAccountProfileAuthStatus }>((profile) => {
    if (profile.id !== (id || snapshot.defaults[profile.provider])) return [];
    const state = statuses.find((p) => p.profileId === profile.id);
    if (profile.cora === "none" && profile.cli?.kind === "managed" && profile.identityFingerprint &&
        (profile.provider === "openai-codex" || profile.provider === "xai")) return [{ profile, state: undefined }];
    return state && profile.provider === state.provider && piSessionAccountAvailable({ ...state, coraHalf: profile.cora })
      ? [{ profile, state }] : [];
  });
  if (!candidates.length) {
    if (id) throw new Error(unavailable);
    return null;
  }

  const home = piAgentDir();
  const personal = id ? {} : await readObject(join(home, "auth.json")) ?? {};
  const models = id ? undefined : await readObject(join(home, "models.json"));
  const providers = isRecord(models?.providers) ? models.providers : {};
  const auth = localCredentials(personal);
  const added: string[] = [];
  for (const { profile, state } of candidates) {
    const { provider } = profile;
    // Pi's own login wins, and an overridden provider could route a Studio
    // grant to a different endpoint. Copy exactly the models we checked.
    if (!id && (Object.hasOwn(personal, provider) || Object.hasOwn(providers, provider) ||
        (provider === "xai" && process.env.XAI_API_KEY))) continue;
    const grant = await (state ? studioGrant(profile, state) : terminalPiGrant(profile)).catch(() => null);
    if (grant) {
      auth[provider] = grant;
      added.push(provider);
    }
  }
  if (!added.length) {
    if (id) throw new Error(unavailable);
    return null;
  }

  // Pi's /login, /logout and /settings may write to the agent directory.
  // The pane gets a private snapshot. Only the original store can refresh.
  const dir = await mkdtemp(join(tmpdir(), "studio-pi-"));
  const release = () => rm(dir, { recursive: true, force: true }).catch(() => undefined);
  try {
    await writeFile(join(dir, "auth.json"), JSON.stringify(auth), { flag: "wx", mode: 0o600 });
    if (models) await writeFile(join(dir, "models.json"), JSON.stringify(models), { flag: "wx", mode: 0o600 });
    await copyResources(dir, home, Boolean(id));
    const args = ["--session-dir", piSessionBucket(cwd, home)];
    if (id) {
      // --models controls cycling only. Resume must honor the explicit pin too.
      const provider = added[0];
      const model = provider === "xai" ? "grok-4.7" : "gpt-6.1-sol";
      args.push("--model", provider + "/" + model, "--models", provider + "/*");
    }
    return { dir, args, release, added };
  } catch (error) {
    await release();
    throw error;
  }
}

async function executable(file: string) {
  try {
    await access(file, constants.X_OK);
    return (await stat(file)).isFile();
  } catch {
    return false;
  }
}

async function piProgram(binary: string | null) {
  if (!binary || !isAbsolute(binary) || !(await executable(binary))) {
    throw new Error("Cannot find Pi. Install the Pi CLI and try again.");
  }
  // An npm shim may need the Node version it was installed with. Shell
  // wrappers and native builds still need to run as executables.
  const node = join(dirname(binary), "node");
  if (await executable(node)) {
    const file = await open(binary, "r");
    try {
      const { buffer } = await file.read(Buffer.alloc(64), 0, 64, 0);
      if (/^#!\s*\/usr\/bin\/env\s+node\r?\n/.test(buffer.toString())) return [node, binary];
    } finally {
      await file.close();
    }
  }
  return [binary];
}

export async function piSessionLaunch(
  id: string, cwd: string, family: ShellInfo["family"], userArgs: string[], extra: string[], binary: string | null,
) {
  const posix = ["bash", "zsh", "sh", "fish"].includes(family);
  const pinned = !!id && id !== PI_PROVIDERS_ONLY;
  if (pinned && !posix) throw new Error("Use a local bash, zsh, sh or fish shell for a Studio Pi account.");
  const modelRefusal = userArgs[0] === "--model" && piSessionModelRefusal(id);
  if (modelRefusal) throw new Error(modelRefusal);
  if (pinned && extra.some((arg) => arg === "--" || /^--(?:agent-dir|session-dir|models?|provider|api-key)(?:=|$)/.test(arg))) {
    throw new Error("Remove account or model overrides and -- from Pi startup flags before using a Studio Pi account.");
  }
  const program = await piProgram(binary);
  if (!posix) {
    return {
      command: formatManualAgentStartup({ runtime: "pi", childArgv: [...program, ...extra, ...userArgs] }, program[0], family),
    };
  }
  const custom = extra.some((arg) => /^--(?:agent-dir|session-dir|api-key)(?:=|$)/.test(arg));
  const login = posix && !custom ? await piLoginArgs(id, cwd) : null;
  const argv = ["env"];
  if (login) {
    // Shell profiles can reintroduce credentials after Studio cleans its env.
    const keys = new Set(pinned ? [
      "OPENAI_BASE_URL", "XAI_BASE_URL", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_OAUTH_TOKEN",
      "ANTHROPIC_BASE_URL", "COPILOT_GITHUB_TOKEN", "HF_TOKEN", "AWS_ACCESS_KEY_ID",
      "AWS_SECRET_ACCESS_KEY", "AWS_SESSION_TOKEN", "AWS_BEARER_TOKEN_BEDROCK",
      ...Object.keys(process.env).filter((k) => /^\w+_API_KEY(_FILE)?$/i.test(k)),
      ..."OPENAI XAI ANTHROPIC GEMINI GOOGLE GOOGLE_CLOUD OPENROUTER AZURE_OPENAI MISTRAL DEEPSEEK GROQ".split(" ")
        .map((provider) => provider + "_API_KEY"),
    ] : []);
    if (login.added.includes("xai")) {
      keys.add("XAI_BASE_URL");
      keys.add("XAI_API_KEY");
    }
    for (const key of keys) argv.push("-u", key);
    argv.push("PI_CODING_AGENT_DIR=" + login.dir);
  }
  if ((id || custom) && extra.includes("--extension")) argv.push("SPARK_PI_ISOLATED=1");
  argv.push(...program, ...(login?.args ?? []), ...extra, ...userArgs);
  return {
    command: formatManualAgentStartup({ runtime: "pi", childArgv: argv }, "/usr/bin/env", family),
    agentDir: login?.dir,
    release: login?.release,
  };
}

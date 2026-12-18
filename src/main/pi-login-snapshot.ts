import { readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { createPiSessionDirectory } from "./pi-session-directories";
import { join } from "node:path";
import { PI_PROVIDERS_ONLY, piSessionAccountAvailable } from "@shared/pi-session-account";
import { activePiGoogleDir } from "./pi-google-profile";
import { codaraHomeDir } from "./orchestration/codara-managed-cli-roots";
import { terminalPiGrant } from "./pi-terminal-grant";
import { piAgentDir, piSessionBucket } from "./pi-session-tracker";
import {
  codaraPiAccountRootDir, type PiAccountAuthInspection, piAccountCredentialIdentityFingerprint,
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

export async function readObject(path: string): Promise<JsonObject | undefined> {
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

type Refresh = (id: string, provider: PiAccountProfile["provider"]) => Promise<unknown>;

async function studioGrant(profile: PiAccountProfile, state: PiAccountProfileAuthStatus, refresh?: Refresh) {
  const { id, provider } = profile;
  // Pi's Anthropic OAuth grants are opaque. The account ID is bound to
  // the Pi profile at sign-in, never inferred from another CLI's login.
  if (provider === "anthropic") {
    if (!profile.identityFingerprint || (state.accountFingerprint && state.accountFingerprint !== profile.identityFingerprint)) return null;
  } else if (profile.identityFingerprint && state.accountFingerprint !== profile.identityFingerprint) return null;
  if (refresh && state.canRefresh && (state.expiresAt ?? 0) <= Date.now() + 10 * 60_000) {
    await refresh(id, provider);
  }
  const { authFile } = piAccountProfilePaths(codaraPiAccountRootDir(), id);
  const grant = (await readObject(authFile))?.[provider];
  if (!isRecord(grant) || grant.type !== "oauth" || typeof grant.access !== "string" || !grant.access ||
      typeof grant.expires !== "number" || !Number.isFinite(grant.expires) || grant.expires <= Date.now()) return null;
  // A concurrent reconnect must not switch the selected account's billing.
  if (provider !== "anthropic" && state.accountFingerprint && piAccountCredentialIdentityFingerprint(provider, grant) !== state.accountFingerprint) return null;
  const { type, access, accountId, expires } = grant;
  return { type, access, accountId, expires, refresh: "" };
}

function localCredentials(stored: JsonObject): JsonObject {
  const result: JsonObject = Object.create(null);
  for (const [provider, value] of Object.entries(stored)) {
    if (!isRecord(value)) continue;
    if (value.type === "api_key") result[provider] = value;
    if (value.type === "oauth") {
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

type Inspection = Pick<PiAccountAuthInspection, "snapshot" | "statuses">;

function selectedProfiles(id: string, { snapshot, statuses }: Inspection) {
  // Pi has one credential per provider. An inactive account is never a
  // substitute for a missing or disconnected active one.
  return snapshot.profiles.flatMap<{ profile: PiAccountProfile; state?: PiAccountProfileAuthStatus }>((profile) => {
    if (profile.id !== (id || snapshot.defaults[profile.provider])) return [];
    const state = statuses.find((p) => p.profileId === profile.id);
    if (profile.cora === "none" && profile.cli?.kind === "managed" && profile.identityFingerprint &&
        (profile.provider === "openai-codex" || profile.provider === "xai")) return [{ profile, state: undefined }];
    return state && profile.provider === state.provider && piSessionAccountAvailable({ ...state, coraHalf: profile.cora })
      ? [{ profile, state }] : [];
  });
}

export async function currentPiGrant(provider: string, inspection: Inspection) {
  const match = selectedProfiles("", inspection).find(({ profile }) => profile.provider === provider);
  if (!match?.profile.identityFingerprint) return null;
  return match.state ? studioGrant(match.profile, match.state) : terminalPiGrant(match.profile);
}

export async function preparePiLogin(
  id: string, cwd: string, inspect: () => Promise<Inspection>, options: { refresh?: Refresh; follow?: boolean } = {},
) {
  if (id === PI_PROVIDERS_ONLY) return null;
  const follow = !id && options.follow;
  const candidates = selectedProfiles(id, await inspect());
  const google = follow && await activePiGoogleDir(codaraHomeDir());
  if (!candidates.length && !google) {
    if (id) throw new Error(unavailable);
    return null;
  }

  const home = piAgentDir();
  const personal = id ? {} : await readObject(join(home, "auth.json")) ?? {};
  const models = id ? undefined : await readObject(join(home, "models.json"));
  const providers = isRecord(models?.providers) ? models.providers : {};
  const auth = localCredentials(personal);
  const added: string[] = [];
  // An empty slot keeps a missing extension from using an old token.
  const slot = { type: "oauth", studioFollow: true, access: "", refresh: "", expires: Date.UTC(9999, 0, 1) };
  const ultra = "google-ai-ultra";
  if (google && !Object.hasOwn(providers, ultra) &&
      !(isRecord(personal[ultra]) && personal[ultra].type === "api_key")) {
    const credential = (await readObject(join(google, "auth.json")))?.[ultra];
    if (isRecord(credential) && credential.type === "oauth" && credential.access && credential.dpopKey) {
      auth[ultra] = slot;
      added.push(ultra);
    }
  }
  for (const { profile, state } of candidates) {
    const { provider } = profile;
    // Never redirect a Studio grant to a custom endpoint or replace an explicit API key.
    const local = personal[provider];
    if (follow && !profile.identityFingerprint) continue;
    if (!id && provider === "anthropic" && (!follow || process.env.ANTHROPIC_API_KEY ||
        process.env.ANTHROPIC_BASE_URL || process.env.ANTHROPIC_AUTH_TOKEN || process.env.ANTHROPIC_OAUTH_TOKEN)) continue;
    if (!id && (Object.hasOwn(providers, provider) || (provider === "xai" && process.env.XAI_API_KEY))) continue;
    if (local && !(follow && isRecord(local) && local.type === "oauth")) continue;
    const grant = await (state ? studioGrant(profile, state, options.refresh) : terminalPiGrant(profile)).catch(() => null);
    if (grant) {
      auth[provider] = follow ? slot : grant;
      added.push(provider);
    }
  }
  if (!added.length) {
    if (id) throw new Error(unavailable);
    return null;
  }

  // Pi's /login, /logout and /settings may write to the agent directory.
  // The pane gets a private snapshot. Only the original store can refresh.
  const dir = await createPiSessionDirectory(codaraHomeDir());
  const release = () => rm(dir, { recursive: true, force: true }).catch(() => undefined);
  try {
    await writeFile(join(dir, "auth.json"), JSON.stringify(auth), { flag: "wx", mode: 0o600 });
    if (models) await writeFile(join(dir, "models.json"), JSON.stringify(models), { flag: "wx", mode: 0o600 });
    await copyResources(dir, home, Boolean(id));
    const args = ["--session-dir", piSessionBucket(cwd, home)];
    if (id) {
      // --models controls cycling only. Resume must honor the explicit pin too.
      const provider = added[0];
      if (provider === "anthropic") args.push("--provider", provider);
      else args.push("--model", provider + "/" + (provider === "xai" ? "grok-4.7" : "gpt-6.1-sol"));
      args.push("--models", provider + "/*");
    }
    return { dir, args, release, added };
  } catch (error) {
    await release();
    throw error;
  }
}

import { realpath } from "node:fs/promises";
import { relative } from "node:path";
import {
  canonicalFromCodexFile, codexAccountIdFromAccessToken,
} from "./orchestration/account-adapters/codex-credential-codec";
import {
  canonicalFromGrokFile, GROK_AUTH_SLOT_KEY, GROK_OIDC_ISSUER, grokAuthSlot, grokPiRecordFromCanonical, XAI_OAUTH_CLIENT_ID,
} from "./orchestration/account-adapters/grok-credential-codec";
import { codaraHomeDir } from "./orchestration/codara-managed-cli-roots";
import {
  codaraCodexCliAccountRootDir, codexCliManagedProfilePaths, isCodexCliManagedProfileId,
} from "./orchestration/codex-cli-account-profiles";
import {
  codaraGrokCliAccountRootDir, grokCliManagedProfilePaths, isGrokCliManagedProfileId,
} from "./orchestration/grok-cli-account-profiles";
import {
  jwtNumericClaim, jwtSubjectClaim, nativeCliAccountFingerprint, NATIVE_CLI_CREDENTIAL_MAX_BYTES,
} from "./orchestration/native-cli-account-identity";
import { readPrivateJsonFile } from "./orchestration/native-cli-atomic-file";
import type { PiAccountProfile } from "./orchestration/pi-account-profiles";

type TerminalPiGrant = { type: "oauth"; access: string; expires: number; accountId?: string; refresh: "" };

async function managedLogin(authFile: string): Promise<Record<string, unknown> | null> {
  // The account directory itself could be a link into a System home.
  const root = codaraHomeDir();
  const resolved = await Promise.all([realpath(root), realpath(authFile)]).catch(() => null);
  if (!resolved || relative(...resolved) !== relative(root, authFile)) return null;
  const read = await readPrivateJsonFile(authFile, NATIVE_CLI_CREDENTIAL_MAX_BYTES);
  if (read.kind !== "value" || !read.value || typeof read.value !== "object" || Array.isArray(read.value)) return null;
  return read.value as Record<string, unknown>;
}

// The mirror can estimate expiry from file metadata. A Pi pane cannot
// refresh this copy, so require a live expiry from the access token itself.
function live(access: string, expires: number): boolean {
  const now = Date.now();
  return Number.isFinite(expires) && expires > now && jwtNumericClaim(access, "exp") !== undefined &&
    (jwtNumericClaim(access, "nbf") ?? 0) * 1000 <= now;
}

export async function terminalPiGrant(profile: PiAccountProfile): Promise<TerminalPiGrant | null> {
  const { cli, provider, identityFingerprint } = profile;
  if (profile.cora !== "none" || cli?.kind !== "managed" || !identityFingerprint) return null;
  const id = cli.profileId;

  if (provider === "openai-codex" && isCodexCliManagedProfileId(id)) {
    const raw = await managedLogin(codexCliManagedProfilePaths(codaraCodexCliAccountRootDir(), id).authFile);
    if (!raw || raw.OPENAI_API_KEY || (raw.auth_mode !== undefined && raw.auth_mode !== "chatgpt")) return null;
    const grant = canonicalFromCodexFile(raw);
    if (!grant || !live(grant.access, grant.expiresAt)) return null;
    // Codex can retain an old account_id alongside a newly replaced JWT.
    const accountId = codexAccountIdFromAccessToken(grant.access);
    if (!accountId || accountId !== grant.extra?.accountId ||
        nativeCliAccountFingerprint(accountId) !== identityFingerprint) return null;
    return { type: "oauth", access: grant.access, expires: grant.expiresAt, accountId, refresh: "" };
  }

  if (provider === "xai" && isGrokCliManagedProfileId(id)) {
    const raw = await managedLogin(grokCliManagedProfilePaths(codaraGrokCliAccountRootDir(), id).authFile);
    const found = grokAuthSlot(raw);
    if (found?.slotKey !== GROK_AUTH_SLOT_KEY) return null;
    const { slot } = found;
    if (slot.auth_mode !== "oidc" ||
        (slot.oidc_issuer !== undefined && slot.oidc_issuer !== GROK_OIDC_ISSUER) ||
        (slot.oidc_client_id !== undefined && slot.oidc_client_id !== XAI_OAUTH_CLIENT_ID)) return null;
    const grant = canonicalFromGrokFile(raw);
    if (!grant) return null;
    const subject = jwtSubjectClaim(grant.access);
    if (!subject || nativeCliAccountFingerprint(subject) !== identityFingerprint ||
        (slot.user_id !== undefined && slot.user_id !== subject) ||
        (slot.principal_id !== undefined && slot.principal_id !== subject)) return null;
    const { access, expires } = grokPiRecordFromCanonical(grant);
    if (live(access, expires)) return { type: "oauth", access, expires, refresh: "" };
  }
  return null;
}

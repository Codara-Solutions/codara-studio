import { mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ShellInfo } from "@shared/types";
import { piSessionAccountAvailable } from "@shared/pi-session-account";
import { formatManualAgentStartup } from "./manual-agent-startup";
import { piAgentDir, piSessionBucket } from "./pi-session-tracker";
import { inspectPiAccountProfileAuthStore, piAccountProfilePaths, codaraPiAccountRootDir } from "./orchestration/pi-account-auth-store";

export async function piLoginArgs(id: string, cwd: string, inspect = inspectPiAccountProfileAuthStore) {
  if (!id) return null;
  const { snapshot, statuses } = await inspect();
  const profile = snapshot.profiles.find((p) => p.id === id);
  const state = statuses.find((p) => p.profileId === id);
  if (!profile || !state || profile.provider !== state.provider ||
      !piSessionAccountAvailable({ ...state, coraHalf: profile.cora })) {
    throw new Error("The selected Pi account is unavailable. Reconnect or select a different account in Settings > Accounts.");
  }
  const provider = profile.provider;
  const { authFile } = piAccountProfilePaths(codaraPiAccountRootDir(), id);
  if (state.canRefresh && (state.expiresAt ?? 0) <= Date.now() + 10 * 60_000) {
    const { refreshPiSubscriptionProfileCredential } = await import("./orchestration/pi-subscription-auth");
    await refreshPiSubscriptionProfileCredential(id, provider);
  }
  const grant = JSON.parse(await readFile(authFile, "utf8"))[provider];
  if (grant?.type !== "oauth" || typeof grant.access !== "string" || !grant.access ||
      !Number.isFinite(grant.expires) || grant.expires <= Date.now()) {
    throw new Error("Reconnect this subscription in Settings > Accounts before starting Pi.");
  }
  // Pi's /login and /logout write to its agent directory. Give the pane only
  // a short-lived access grant. Studio retains the sole refresh credential.
  const dir = await mkdtemp(join(tmpdir(), "studio-pi-"));
  const release = () => rm(dir, { recursive: true, force: true }).catch(() => undefined);
  try {
    const { type, access, accountId, expires } = grant;
    // Pi requires a string for refresh, even on an access-only grant.
    await writeFile(join(dir, "auth.json"), JSON.stringify({ [provider]: { type, access, accountId, expires, refresh: "" } }),
      { flag: "wx", mode: 0o600 });
    // Keep the user's local tool guards when moving auth into an isolated
    // profile. Link only Pi's auto-discovered extensions, never its settings
    // or credentials. Pi still honors --no-extensions at launch.
    const extensions = join(piAgentDir(), "extensions");
    const installed = await stat(extensions).catch((e: NodeJS.ErrnoException) => {
      if (e.code !== "ENOENT") throw e;
      return null;
    });
    if (installed?.isDirectory() && process.platform !== "win32") {
      await symlink(extensions, join(dir, "extensions"), "dir");
    }
    // --models controls cycling only. A resumed conversation would otherwise
    // restore its previous provider, even if it billed a different account.
    const model = provider === "xai" ? "grok-4.7" : "gpt-6.1-sol";
    const args = ["--session-dir", piSessionBucket(cwd, piAgentDir()),
      "--model", provider + "/" + model, "--models", provider + "/*"];
    return { dir, args, release };
  } catch (error) {
    await release();
    throw error;
  }
}

export async function piSessionLaunch(
  id: string, cwd: string, family: ShellInfo["family"], userArgs: string[], extra: string[], binary: string | null,
) {
  const posix = ["bash", "zsh", "sh", "fish"].includes(family);
  if (id && !posix) throw new Error("Use a local bash, zsh, sh or fish shell for a Studio Pi account.");
  if (id && extra.some((arg) => arg === "--" || /^--(?:agent-dir|session-dir|models?|provider|api-key)(?:=|$)/.test(arg))) {
    throw new Error("Remove account or model overrides and -- from Pi startup flags before using a Studio Pi account.");
  }
  const program: string[] = [];
  if (binary) {
    program.push(binary);
  } else {
    const { resolveCodaraPiLibrary, electronAsNodeInterpreter } = await import("./orchestration/pi-runtime-electron");
    const runtime = await resolveCodaraPiLibrary();
    program.push("ELECTRON_RUN_AS_NODE=1", electronAsNodeInterpreter(), runtime.entrypoint);
  }
  const login = await piLoginArgs(id, cwd);
  const argv = ["env"];
  if (login) {
    // Shell profiles can reintroduce credentials after Studio cleans its env.
    const keys = new Set([
      "OPENAI_BASE_URL", "XAI_BASE_URL", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_OAUTH_TOKEN",
      "ANTHROPIC_BASE_URL", "COPILOT_GITHUB_TOKEN", "HF_TOKEN", "AWS_ACCESS_KEY_ID",
      "AWS_SECRET_ACCESS_KEY", "AWS_SESSION_TOKEN", "AWS_BEARER_TOKEN_BEDROCK",
      ...Object.keys(process.env).filter((k) => /^\w+_API_KEY(_FILE)?$/i.test(k)),
      ..."OPENAI XAI ANTHROPIC GEMINI GOOGLE GOOGLE_CLOUD OPENROUTER AZURE_OPENAI MISTRAL DEEPSEEK GROQ".split(" ")
        .map((provider) => provider + "_API_KEY"),
    ]);
    for (const key of keys) argv.push("-u", key);
    // This works on Pi releases predating --agent-dir as well.
    argv.push("PI_CODING_AGENT_DIR=" + login.dir);
  }
  argv.push(...program, ...(login?.args ?? []), ...extra, ...userArgs);
  return {
    command: formatManualAgentStartup({ runtime: "pi", childArgv: argv }, "/usr/bin/env", family),
    release: login?.release,
  };
}

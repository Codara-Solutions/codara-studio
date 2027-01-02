import { access, constants, open, stat } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import type { ShellInfo } from "@shared/types";
import { PI_PROVIDERS_ONLY, piSessionModelRefusal } from "@shared/pi-session-account";
import { formatManualAgentStartup } from "./manual-agent-startup";
import { inspectPiAccountProfileAuthStore } from "./orchestration/pi-account-auth-store";
import { preparePiLogin } from "./pi-login-snapshot";

export function piLoginArgs(id: string, cwd: string, inspect = inspectPiAccountProfileAuthStore, follow = false) {
  return preparePiLogin(id, cwd, inspect, {
    follow,
    async refresh(id, provider) {
      const { refreshPiSubscriptionProfileCredential } = await import("./orchestration/pi-subscription-auth");
      await refreshPiSubscriptionProfileCredential(id, provider);
    },
  });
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

function refuseOverrides(id: string, userArgs: string[], extra: string[]): void {
  const modelRefusal = userArgs[0] === "--model" && piSessionModelRefusal(id);
  if (modelRefusal) throw new Error(modelRefusal);
  if (id && id !== PI_PROVIDERS_ONLY && extra.some((arg) => arg === "--" || /^--(?:agent-dir|session-dir|models?|provider|api-key)(?:=|$)/.test(arg))) {
    throw new Error("Remove account or model overrides and -- from Pi startup flags before using a Studio Pi account.");
  }
}

/**
 * What a Pi launch adds to its environment and command line for the selected
 * account. `release` removes the temporary login once that Pi has exited.
 */
export async function piLaunchLogin(id: string, cwd: string, userArgs: string[], extra: string[]) {
  const pinned = !!id && id !== PI_PROVIDERS_ONLY;
  refuseOverrides(id, userArgs, extra);
  const custom = extra.some((arg) => /^--(?:agent-dir|session-dir|api-key)(?:=|$)/.test(arg));
  const follow = !id && extra.includes("--extension");
  const login = !custom ? await piLoginArgs(id, cwd, undefined, follow) : null;
  const unset = new Set<string>();
  const set: Record<string, string> = {};
  if (login) {
    // Shell profiles can reintroduce credentials after Studio cleans its env.
    if (pinned) {
      for (const key of [
        "OPENAI_BASE_URL", "XAI_BASE_URL", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_OAUTH_TOKEN",
        "ANTHROPIC_BASE_URL", "COPILOT_GITHUB_TOKEN", "HF_TOKEN", "AWS_ACCESS_KEY_ID",
        "AWS_SECRET_ACCESS_KEY", "AWS_SESSION_TOKEN", "AWS_BEARER_TOKEN_BEDROCK",
        ...Object.keys(process.env).filter((k) => /^\w+_API_KEY(_FILE)?$/i.test(k)),
        ..."OPENAI XAI ANTHROPIC GEMINI GOOGLE GOOGLE_CLOUD OPENROUTER AZURE_OPENAI MISTRAL DEEPSEEK GROQ".split(" ")
          .map((provider) => provider + "_API_KEY"),
      ]) unset.add(key);
    }
    if (login.added.includes("anthropic")) {
      for (const key of ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_OAUTH_TOKEN", "ANTHROPIC_BASE_URL"]) unset.add(key);
    }
    if (login.added.includes("xai")) {
      unset.add("XAI_BASE_URL");
      unset.add("XAI_API_KEY");
    }
    set.PI_CODING_AGENT_DIR = login.dir;
    if (follow) set.SPARK_PI_FOLLOW_PROVIDERS = login.added.join(",");
  }
  if ((id || custom) && extra.includes("--extension")) set.SPARK_PI_ISOLATED = "1";
  return { unset: [...unset], set, args: login?.args ?? [], agentDir: login?.dir, release: login?.release };
}

export async function piSessionLaunch(
  id: string, cwd: string, family: ShellInfo["family"], userArgs: string[], extra: string[], binary: string | null,
) {
  const posix = ["bash", "zsh", "sh", "fish"].includes(family);
  if (id && id !== PI_PROVIDERS_ONLY && !posix) throw new Error("Use a local bash, zsh, sh or fish shell for a Studio Pi account.");
  // Before Pi is looked for: a missing Pi must not hide what is wrong with the flags.
  refuseOverrides(id, userArgs, extra);
  if (!posix) {
    const program = await piProgram(binary);
    return {
      command: formatManualAgentStartup({ runtime: "pi", childArgv: [...program, ...extra, ...userArgs] }, program[0], family),
    };
  }
  const program = await piProgram(binary);
  const login = await piLaunchLogin(id, cwd, userArgs, extra);
  const argv = [
    "env",
    ...login.unset.flatMap((key) => ["-u", key]),
    ...Object.entries(login.set).map(([key, value]) => `${key}=${value}`),
    ...program, ...login.args, ...extra, ...userArgs,
  ];
  return {
    command: formatManualAgentStartup({ runtime: "pi", childArgv: argv }, "/usr/bin/env", family),
    agentDir: login.agentDir,
    release: login.release,
  };
}

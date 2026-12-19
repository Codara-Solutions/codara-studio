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
  const follow = !id && extra.includes("--extension");
  const login = !custom ? await piLoginArgs(id, cwd, undefined, follow) : null;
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
    if (login.added.includes("anthropic")) {
      for (const key of ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_OAUTH_TOKEN", "ANTHROPIC_BASE_URL"]) keys.add(key);
    }
    if (login.added.includes("xai")) {
      keys.add("XAI_BASE_URL");
      keys.add("XAI_API_KEY");
    }
    for (const key of keys) argv.push("-u", key);
    argv.push("PI_CODING_AGENT_DIR=" + login.dir);
    if (follow) argv.push("SPARK_PI_FOLLOW_PROVIDERS=" + login.added.join(","));
  }
  if ((id || custom) && extra.includes("--extension")) argv.push("SPARK_PI_ISOLATED=1");
  argv.push(...program, ...(login?.args ?? []), ...extra, ...userArgs);
  return {
    command: formatManualAgentStartup({ runtime: "pi", childArgv: argv }, "/usr/bin/env", family),
    agentDir: login?.dir,
    release: login?.release,
  };
}

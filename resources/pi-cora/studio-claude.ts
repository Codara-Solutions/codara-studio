import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

// Pi runs outside Electron. Keep these routes in step with
// CLAUDE_CLI_CREDENTIAL_OVERRIDE_ENV_NAMES in claude-cli-profile-environment.ts.
function ownLogin(key: string): boolean {
  return /^ANTHROPIC_(API_KEY|AUTH_TOKEN|OAUTH_TOKEN|BASE_URL|CUSTOM_HEADERS)$/.test(key)
    || /^ANTHROPIC_(AWS|BEDROCK|MANTLE|FOUNDRY|VERTEX)_/.test(key)
    || /^CLAUDE_CODE_(OAUTH_|HOST_|PROVIDER_MANAGED_BY_HOST|SKIP_.*_AUTH)/.test(key)
    || /^CLAUDE_CODE_USE_(ANTHROPIC_AWS|BEDROCK|VERTEX|FOUNDRY|MANTLE)$/.test(key)
    || /^(CLAUDE_SECURESTORAGE_CONFIG_DIR|CLAUDE_LOCAL_OAUTH_API_BASE)$/.test(key)
    || /^(USE_LOCAL_OAUTH|USE_STAGING_OAUTH|AWS_BEARER_TOKEN_BEDROCK)$/.test(key);
}

// Pi can outlive a switch. Read the same pointer as the shell on each call,
// accepting only the fixed live slot. No path or other env var comes from it.
export function followClaude(home: string, env: NodeJS.ProcessEnv): void {
  if (env.SPARK_FOLLOW_ACTIVE_ACCOUNT !== "1" || !isAbsolute(home) ||
      (env.CODARA_HOME_DIR && env.CODARA_HOME_DIR !== home)) return;
  const live = join(home, "claude-cli", "live", "home").normalize("NFC");
  const personal = env.SPARK_PERSONAL_CLAUDE_CONFIG_DIR;
  const current = env.CLAUDE_CONFIG_DIR;
  if (env.SPARK_CLAUDE_ACCOUNT_DIALOG_SET === "1") {
    if (env.CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG === "1") delete env.CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG;
    delete env.SPARK_CLAUDE_ACCOUNT_DIALOG_SET;
  }
  if (current && current !== live && current !== personal) return;
  if (Object.keys(env).some((key) => env[key] && ownLogin(key))) return;
  let lines: string[];
  try {
    lines = readFileSync(join(home, "shell", "active-cli-env"), "utf8").split(/\r?\n/);
  } catch {
    return;
  }
  if (!/^codara-active-cli-env [12] \d+$/.test(lines[0])) return;
  const selectors = lines.filter((line) => line.startsWith("CLAUDE_CONFIG_DIR="));
  if (!selectors.length) {
    if (personal) env.CLAUDE_CONFIG_DIR = personal;
    else delete env.CLAUDE_CONFIG_DIR;
  } else if (selectors.length === 1 && selectors[0] === `CLAUDE_CONFIG_DIR=${live}`) {
    env.CLAUDE_CONFIG_DIR = live;
    if (lines.includes("CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG=1")) env.CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG ??= "1";
  }
}

// User commands only. Each installed CLI owns its conversation and sign-in.
export function registerStudioClaude(pi: ExtensionAPI, home: string): void {
  if (process.platform === "win32" || process.env.SPARK_PI_ISOLATED === "1") return;
  try {
    if (JSON.parse(readFileSync(join(home, "spark-preferences.json"), "utf8")).piSessionProfileId) return;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") return;
  }
  registerNativeCommand(pi, home, "claude", "Claude Code");
  registerNativeCommand(pi, home, "agy", "Antigravity");
}

function registerNativeCommand(pi: ExtensionAPI, home: string, command: "claude" | "agy", name: string) {
  pi.registerCommand(command, {
    description: `Open ${name} here. Exit ${name} to return to this Pi session.`,
    handler: async (args, ctx) => {
      if (!ctx.hasUI || !process.stdin.isTTY || !process.stdout.isTTY || !ctx.isIdle()) {
        ctx.ui.notify(`Use /${command} from an idle Pi terminal.`, "warning");
        return;
      }
      const resume = command === "claude" && args.trim() === "resume";
      if (args.trim() && !resume) {
        const usage = command === "claude" ? "/claude or /claude resume" : "/agy";
        ctx.ui.notify(`Use ${usage}, then write your message in ${name}.`, "info");
        return;
      }
      const env = { ...process.env };
      delete env.PI_CODING_AGENT_DIR;
      if (command === "claude") followClaude(home, env);
      const result = await ctx.ui.custom<number | null>((tui, _theme, _keys, done) => {
        tui.stop();
        let code: number | null = null;
        try {
          process.stdout.write("\x1b[2J\x1b[H");
          const child = spawnSync(command, resume ? ["--resume"] : [], {
            cwd: ctx.cwd, stdio: "inherit", env,
          });
          code = (child.error as NodeJS.ErrnoException | undefined)?.code === "ENOENT" ? 127 : child.status;
        } finally {
          tui.start();
          tui.requestRender(true);
          done(code);
        }
        return { render: () => [], invalidate: () => {} };
      });
      if (result === 127) ctx.ui.notify(`${name} (${command}) was not found on PATH.`, "warning");
      else if (result !== 0) ctx.ui.notify(`${name} closed early. Your Pi session is still here.`, "warning");
    },
  });
}

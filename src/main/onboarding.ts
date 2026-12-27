import { spawn } from "node:child_process";
import { promises as fs } from "node:fs";
import { homedir } from "node:os";
import { join, win32 } from "node:path";
import {
  SETUP_TOOLS,
  normalizeOnboardingProgress,
  type SetupToolId,
  type SetupSnapshot,
  type SetupInstallStatus,
} from "@shared/onboarding";
import { resolveBinary, clearResolverCache } from "./binary-resolver";
import { getEnrichedEnv, refreshEnrichedPath } from "./path-reconstruction";
import { codaraHome } from "./codara-home";
import { writeFileAtomic } from "./fs-atomic";

export async function loadOnboardingProgress() {
  try {
    return normalizeOnboardingProgress(
      JSON.parse(
        await fs.readFile(join(codaraHome(), "onboarding.json"), "utf8"),
      ),
    );
  } catch (error) {
    if (
      (error as NodeJS.ErrnoException).code !== "ENOENT" &&
      !(error instanceof SyntaxError)
    )
      throw error;
    return normalizeOnboardingProgress(null);
  }
}

export async function saveOnboardingProgress(value: unknown) {
  const progress = normalizeOnboardingProgress(value);
  await fs.mkdir(codaraHome(), { recursive: true });
  await writeFileAtomic(
    join(codaraHome(), "onboarding.json"),
    JSON.stringify(progress),
  );
  return progress;
}

interface Command {
  executable: string;
  args: string[];
  display: string;
  /** Added to the enriched environment. */
  env?: Record<string, string>;
  /** The arguments are one command line already quoted for cmd.exe. */
  verbatim?: boolean;
}
interface SetupPlan extends Command {
  source: string;
}
interface SetupDependencies {
  platform: NodeJS.Platform;
  resolve: (name: string) => Promise<string | null>;
  refresh: () => Promise<void>;
  run: (
    command: Command,
    timeout: number,
    onOutput?: (output: string) => void,
  ) => Promise<string>;
}

export async function runSetupCommand(
  command: Command,
  timeout: number,
  onOutput?: (output: string) => void,
  onStart?: (pid: number) => void,
): Promise<string> {
  const env = await getEnrichedEnv();
  return new Promise((resolve, reject) => {
    const child = spawn(command.executable, command.args, {
      cwd: homedir(),
      env: command.env ? { ...env, ...command.env } : env,
      windowsHide: true,
      // cmd.exe needs its quoted command intact; Node's argv escaping is for executables.
      windowsVerbatimArguments: process.platform === "win32" && (command.verbatim ?? /(?:^|[\\/])cmd\.exe$/i.test(command.executable)),
      stdio: ["ignore", "pipe", "pipe"],
      detached: process.platform !== "win32",
    });
    if (child.pid) onStart?.(child.pid);
    let output = "";
    let timedOut = false;
    const append = (chunk: Buffer) => {
      output = (
        output + chunk.toString("utf8").replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")
      ).slice(-12_000);
      onOutput?.(output);
    };
    child.stdout.on("data", append);
    child.stderr.on("data", append);
    const timer = setTimeout(() => {
      timedOut = true;
      if (process.platform === "win32" && child.pid) {
        const killer = spawn(
          "taskkill.exe",
          ["/PID", String(child.pid), "/T", "/F"],
          { windowsHide: true, stdio: "ignore" },
        );
        killer.on("error", () => child.kill());
        killer.on("close", (code) => {
          if (code !== 0) child.kill();
        });
      } else {
        try {
          if (child.pid) process.kill(-child.pid, "SIGKILL");
        } catch {
          child.kill("SIGKILL");
        }
      }
    }, timeout);
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (timedOut)
        reject(
          new Error(
            "The command took too long. Check the installer, then recheck your tools.",
          ),
        );
      else if (code !== 0)
        reject(new Error(output.trim() || `Command exited with code ${code}.`));
      else resolve(output.trim());
    });
  });
}

type VendorAgentId = "claude" | "codex" | "grok" | "antigravity" | "pi" | "omp";

/**
 * The only installers Studio runs for agents: each vendor's own documented
 * command, fixed here so no caller can supply one. The vendors' native
 * installs need neither Homebrew nor npm and go in the user's home.
 */
const VENDOR_INSTALLERS: Record<VendorAgentId, { vendor: string; posix: string; windows: string }> = {
  claude: {
    vendor: "Anthropic",
    posix: "curl -fsSL https://claude.ai/install.sh | bash",
    windows: "irm https://claude.ai/install.ps1 | iex",
  },
  codex: {
    vendor: "OpenAI",
    posix: "curl -fsSL https://chatgpt.com/codex/install.sh | sh",
    windows: "irm https://chatgpt.com/codex/install.ps1 | iex",
  },
  grok: {
    vendor: "xAI",
    posix: "curl -fsSL https://x.ai/cli/unified/install.sh | bash",
    windows: "irm https://x.ai/cli/unified/install.ps1 | iex",
  },
  antigravity: {
    vendor: "Google",
    posix: "curl -fsSL https://antigravity.google/cli/install.sh | bash",
    windows: "irm https://antigravity.google/cli/install.ps1 | iex",
  },
  pi: {
    vendor: "Pi",
    posix: "curl -fsSL https://pi.dev/install.sh | sh",
    windows: "irm https://pi.dev/install.ps1 | iex",
  },
  omp: {
    vendor: "Oh My Pi",
    posix: "curl -fsSL https://omp.sh/install | sh",
    windows: "irm https://omp.sh/install.ps1 | iex",
  },
};

/** What went wrong, in words that say what to do next. */
export function explainInstallFailure(label: string, raw: string): string {
  if (/took too long/i.test(raw)) return `Installing ${label} took too long, so Studio stopped it.`;
  if (/no space left|ENOSPC|not enough space|disk (?:is )?full/i.test(raw))
    return "This computer is out of disk space. Free some up, then try again.";
  if (/checksum|sha-?(?:256|512)|signature/i.test(raw) && /mismatch|not match|fail|invalid|refus/i.test(raw))
    return "The download did not pass the installer's security check, so nothing was installed. Try again in a moment.";
  if (/unsupported|(?:not|only) support(?:ed|s)/i.test(raw)) return `${label} does not support this computer. The official guide lists what it needs.`;
  if (/could ?n.t resolve|could not (?:resolve|connect)|connection (?:refused|reset|timed out)|network|ENOTFOUND|ETIMEDOUT|remote name|curl: \(\d+\)|failed to (?:download|fetch)/i.test(raw))
    return "Studio could not download the installer. Check your internet connection, then try again.";
  if (/permission denied|EACCES|EPERM|access is denied|sudo:/i.test(raw))
    return `The installer was not allowed to change a folder it needs. The official guide explains how to fix this.`;
  return `The ${label} installer stopped before it finished.`;
}

export function createSetupService(deps: SetupDependencies) {
  let install: SetupInstallStatus | null = null;
  let checking: Promise<SetupSnapshot> | null = null;

  async function vendorPlan(id: VendorAgentId): Promise<SetupPlan | null> {
    const { vendor, posix, windows } = VENDOR_INSTALLERS[id];
    const display = deps.platform === "win32" ? windows : posix;
    const source = `${vendor}'s official installer, from ${new URL(/https:\S+/.exec(display)![0]).hostname}`;
    if (deps.platform === "win32") {
      return {
        // Never a powershell.exe found on PATH or in the working folder.
        executable: win32.join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
        args: ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", display],
        display,
        source,
      };
    }
    const [bash, curl] = await Promise.all([deps.resolve("bash"), deps.resolve("curl")]);
    if (!bash || !curl) return null;
    // Without pipefail a failed download feeds the shell nothing and reports success.
    return { executable: bash, args: ["-o", "pipefail", "-c", display], display, source };
  }

  async function plan(id: SetupToolId): Promise<SetupPlan | null> {
    if (id !== "git" && id !== "python" && id !== "node") return vendorPlan(id);
    if (deps.platform === "win32") {
      const winget = await deps.resolve("winget");
      if (!winget) return null;
      const packages = {
        git: "Git.Git",
        python: "Python.Python.3.13",
        node: "OpenJS.NodeJS.LTS",
      };
      const args = [
        "install",
        "--id",
        packages[id],
        "--exact",
        "--source",
        "winget",
        "--accept-source-agreements",
        "--accept-package-agreements",
        "--silent",
        "--disable-interactivity",
      ];
      return { executable: winget, args, display: `winget ${args.join(" ")}`, source: "WinGet, Microsoft's package manager" };
    }
    if (deps.platform === "darwin") {
      const brew = await deps.resolve("brew");
      if (!brew) return null;
      const args = ["install", id];
      return { executable: brew, args, display: `brew ${args.join(" ")}`, source: "Homebrew" };
    }
    return null;
  }

  async function probe(id: SetupToolId, timeout = 8_000): Promise<string | null> {
    // Match the interpreter used by hook-installer, including Windows Store stubs.
    const name =
      id === "python" ? (deps.platform === "win32" ? "python" : "python3")
        : id === "antigravity" ? "agy" : id;
    const executable = await deps.resolve(name);
    if (!executable) return null;
    const command =
      deps.platform === "win32" && /\.(cmd|bat)$/i.test(executable)
        ? {
            executable: "cmd.exe",
            args: ["/d", "/s", "/c", '""' + executable + '" --version"'],
            display: `${name} --version`,
          }
        : { executable, args: ["--version"], display: `${name} --version` };
    try {
      const output = await deps.run(command, timeout);
      if (id === "python" && !/^Python 3\./m.test(output)) return null;
      if (id === "node" && !/^v\d+\./m.test(output)) return null;
      return (
        output
          .split(/\r?\n/)
          .find((line) => line.trim())
          ?.slice(0, 160) ?? null
      );
    } catch {
      return null;
    }
  }

  function check(): Promise<SetupSnapshot> {
    if (checking) return checking;
    checking = (async () => {
      await deps.refresh();
      const tools = await Promise.all(
        SETUP_TOOLS.map(async ({ id }) => {
          const [version, command] = await Promise.all([probe(id), plan(id)]);
          return {
            id,
            installed: version !== null,
            version,
            installCommand: command?.display ?? null,
            source: command?.source ?? null,
            help: command
              ? "This downloads software to your computer. The installer may ask for operating system permission."
              : deps.platform !== "win32" && id in VENDOR_INSTALLERS
                ? "The installer needs curl and bash. Install them, or follow the official guide."
                : "Follow the official guide, then come back here.",
          };
        }),
      );
      return { tools, install: install ? { ...install } : null };
    })().finally(() => {
      checking = null;
    });
    return checking;
  }

  async function installTool(value: unknown): Promise<SetupInstallStatus> {
    if (!SETUP_TOOLS.some(({ id }) => id === value))
      throw new Error("Unknown setup tool.");
    if (install?.state === "running")
      throw new Error("Another installer is already running.");
    const id = value as SetupToolId;
    const { label } = SETUP_TOOLS.find((tool) => tool.id === id)!;
    const status: SetupInstallStatus = { tool: id, state: "running", message: "Checking your computer…", output: "" };
    install = status;
    const finish = (state: "succeeded" | "failed", message: string) => {
      Object.assign(status, { state, message });
      return { ...status };
    };
    try {
      await deps.refresh();
      if (await probe(id)) return finish("succeeded", `${label} was already installed.`);
      const command = await plan(id);
      if (!command) return finish("failed", "Studio cannot install this here. Follow the official guide, then try again.");
      status.message = `Downloading and installing ${label}…`;
      await deps.run(command, 10 * 60_000, (output) => {
        status.output = output;
      });
      status.message = `Checking that ${label} works…`;
      await deps.refresh();
      // The first start of a new binary can wait for the system's malware scan.
      if (!(await probe(id, 30_000)))
        return finish("failed", `The installer finished, but Studio cannot start ${label} yet. Try again, or follow the official guide.`);
      return finish("succeeded", `${label} is installed.`);
    } catch (error) {
      status.output = (error as Error).message.slice(-12_000);
      return finish("failed", explainInstallFailure(label, status.output));
    }
  }

  return {
    check,
    installTool,
    installStatus: () => (install ? { ...install } : null),
  };
}

export const setupService = createSetupService({
  platform: process.platform,
  resolve: resolveBinary,
  run: runSetupCommand,
  refresh: async () => {
    await refreshEnrichedPath();
    clearResolverCache();
  },
});

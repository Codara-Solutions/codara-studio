import { app } from "electron";
import { execFile } from "node:child_process";
import { join } from "node:path";
import { promisify } from "node:util";
import { harnessEfforts, nativeWorkerProblem, resolvePiModel } from "@shared/automation-harness";
import { PI_PROVIDERS_ONLY } from "@shared/pi-session-account";
import type { AgentEffortLevel, PiAutomationModel } from "@shared/types";
import { resolveBundledResourcePath } from "../bundled-resources";
import { codaraHome } from "../codara-home";
import { processEnvWithoutElectronViteDev, sanitizeNestedAgentEnv } from "../env-sanitize";
import { injectEnrichedPath } from "../path-reconstruction";
import { piLoginArgs } from "../pi-session-launch";
import { piAgentDir } from "../pi-session-tracker";
import { loadPreferences } from "../preferences-store";
import { unpackedPath } from "../session-loss-relaunch";

// Run in the installed package, never inside Electron main or the workspace.
// This is the snapshot behind Pi's get_available_models. The default on-disk
// store can create files even on a read, so supply a read-only cache instead.
const READ_MODELS = `
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { getAgentDir } from "./dist/config.js";
import { ReadOnlyAuthStorage } from "./dist/core/auth-storage.js";
import { ModelRuntime } from "./dist/core/model-runtime.js";
import { getSupportedThinkingLevels } from "@earendil-works/pi-ai";
const cache = await readFile(join(getAgentDir(), "models-store.json"), "utf8")
  .then(JSON.parse, error => {
    if (error.code !== "ENOENT") throw error;
    return {};
  });
const runtime = await ModelRuntime.create({
  credentials: new ReadOnlyAuthStorage(), allowModelNetwork: false,
  modelsStore: { read: async provider => cache[provider] },
});
if (runtime.getError()) throw new Error("Cannot read Pi models");
const rows = runtime.getAvailableSnapshot().map(m => ({
  provider: m.provider, id: m.id, name: m.name, efforts: getSupportedThinkingLevels(m),
}));
process.stdout.write(JSON.stringify(rows));
`;

async function readModels(
  binary: string, packageRoot: string, env: NodeJS.ProcessEnv, signal?: AbortSignal,
): Promise<PiAutomationModel[]> {
  try {
    const { stdout } = await promisify(execFile)(binary, [
      "--permission", "--allow-fs-read=*", "--input-type=module", "-e", READ_MODELS,
    ], { cwd: packageRoot, env, signal, timeout: 15_000, maxBuffer: 4 * 1024 * 1024, windowsHide: true });
    const rows: PiAutomationModel[] = JSON.parse(stdout);
    return rows.flatMap(({ id, provider, name, efforts }) => {
      const model = provider + "/" + id;
      if (!id || !provider || nativeWorkerProblem({ harness: "pi", model, effort: "medium" })) return [];
      return [{ id: model, provider, name: name || id, efforts: harnessEfforts("pi").filter((e) => efforts.includes(e)) }];
    });
  } catch {
    // Errors parsing auth.json or models.json can quote credentials.
    signal?.throwIfAborted();
    throw new Error("Cannot read the installed Pi model list. Check your Pi version and provider settings.");
  }
}

async function withPiCatalog<T>(
  cwd: string, signal: AbortSignal | undefined,
  use: (models: PiAutomationModel[], binary: string, argv: string[], env: NodeJS.ProcessEnv) => Promise<T>,
): Promise<T> {
  signal?.throwIfAborted();
  const { resolveUserPiRuntime, electronAsNodeInterpreter } = await import("./pi-runtime-electron");
  const runtime = await resolveUserPiRuntime();
  const binary = electronAsNodeInterpreter();
  const id = (await loadPreferences()).piSessionProfileId ?? "";
  const pinned = !!id && id !== PI_PROVIDERS_ONLY;
  const login = await piLoginArgs(id, cwd, undefined, true);
  try {
    if (pinned && login?.added.length !== 1) throw new Error("The selected Pi account is unavailable.");
    const env = processEnvWithoutElectronViteDev();
    sanitizeNestedAgentEnv(env as Record<string, string>);
    injectEnrichedPath(env as Record<string, string>);
    for (const key of Object.keys(env)) {
      if (/^(SPARK_(RUN|MCP|PANE|AGENT|HOOK|PI)_|CODARA_PI_|NODE_OPTIONS$|NODE_PATH$)/i.test(key) ||
          (pinned && /(_API_KEY(_FILE)?|_BASE_URL|ANTHROPIC_(AUTH|OAUTH)_TOKEN)$/i.test(key))) delete env[key];
    }
    env.ELECTRON_RUN_AS_NODE = "1";
    env.PI_OFFLINE = "1";
    // A relative override must resolve identically for the probe and CLI.
    env.PI_CODING_AGENT_DIR = login?.dir ?? piAgentDir(env);
    const argv = [runtime.entrypoint, "--no-extensions"];
    if (login) {
      // Preserve the session directory, but never Pi's interactive default
      // model or cycling list. The saved model must match the pinned provider.
      const session = login.args.indexOf("--session-dir");
      if (session !== -1) argv.push("--session-dir", login.args[session + 1]);
      if (login.added.includes("xai")) {
        delete env.XAI_API_KEY;
        delete env.XAI_BASE_URL;
      }
      if (!id) {
        env.SPARK_HOME_DIR = codaraHome();
        env.CODARA_HOME_DIR = env.SPARK_HOME_DIR;
        env.SPARK_PI_FOLLOW_PROVIDERS = login.added.join(",");
        env.SPARK_PI_LAUNCHER = unpackedPath(join(app.getAppPath(), "out", "shell-integration", "pi-launch.cjs"));
        argv.push("--extension", resolveBundledResourcePath("pi-cora", "studio-accounts.ts"));
      }
    }
    const models = await readModels(binary, runtime.packageRoot, env, signal);
    return await use(pinned ? models.filter((m) => m.provider === login?.added[0]) : models, binary, argv, env);
  } finally {
    await login?.release();
  }
}

export async function listPiAutomationModels(): Promise<PiAutomationModel[]> {
  return withPiCatalog(codaraHome(), undefined, async (models) => models);
}

export async function runPiAutomation<T>(
  cwd: string, model: string, effort: AgentEffortLevel, signal: AbortSignal,
  execute: (binary: string, argv: string[], env: NodeJS.ProcessEnv) => Promise<T>,
): Promise<T> {
  return withPiCatalog(cwd, signal, async (models, binary, argv, env) => {
    const selected = resolvePiModel(models, model);
    if (!selected) {
      throw new Error("Choose an available provider and model for this Pi worker.");
    }
    if (selected.efforts.length ? !selected.efforts.includes(effort) : effort !== "medium") {
      throw new Error("Choose an effort supported by this Pi model.");
    }
    argv.push("--provider", selected.provider, "--model", selected.id);
    if (selected.efforts.length) argv.push("--thinking", effort);
    return execute(binary, [...argv, "--print"], env);
  });
}

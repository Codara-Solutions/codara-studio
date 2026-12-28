import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { harnessEfforts, isCliModelId } from "@shared/automation-harness";
import { PI_PROVIDERS_ONLY } from "@shared/pi-session-account";
import type { PiAutomationModel } from "@shared/types";
import { codaraHome } from "../codara-home";
import { processEnvWithoutElectronViteDev, sanitizeNestedAgentEnv } from "../env-sanitize";
import { injectEnrichedPath } from "../path-reconstruction";
import { piLoginArgs } from "../pi-session-launch";
import { piAgentDir } from "../pi-session-tracker";
import { loadPreferences } from "../preferences-store";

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
  binary: string, packageRoot: string, env: NodeJS.ProcessEnv,
): Promise<PiAutomationModel[]> {
  try {
    const { stdout } = await promisify(execFile)(binary, [
      "--permission", "--allow-fs-read=*", "--input-type=module", "-e", READ_MODELS,
    ], { cwd: packageRoot, env, timeout: 15_000, maxBuffer: 4 * 1024 * 1024, windowsHide: true });
    const rows: PiAutomationModel[] = JSON.parse(stdout);
    return rows.flatMap(({ id, provider, name, efforts }) => {
      const model = provider + "/" + id;
      if (!id || !provider || !isCliModelId("pi", model)) return [];
      return [{ id: model, provider, name: name || id, efforts: harnessEfforts("pi").filter((e) => efforts.includes(e)) }];
    });
  } catch {
    // Errors parsing auth.json or models.json can quote credentials.
    throw new Error("Cannot read the installed Pi model list. Check your Pi version and provider settings.");
  }
}

export async function listPiAutomationModels(): Promise<PiAutomationModel[]> {
  const { resolveUserPiRuntime, electronAsNodeInterpreter } = await import("./pi-runtime-electron");
  const runtime = await resolveUserPiRuntime();
  const binary = electronAsNodeInterpreter();
  const id = (await loadPreferences()).piSessionProfileId ?? "";
  const pinned = !!id && id !== PI_PROVIDERS_ONLY;
  const login = await piLoginArgs(id, codaraHome(), undefined, true);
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
    env.PI_CODING_AGENT_DIR = login?.dir ?? piAgentDir(env);
    if (login?.added.includes("xai")) {
      delete env.XAI_API_KEY;
      delete env.XAI_BASE_URL;
    }
    const models = await readModels(binary, runtime.packageRoot, env);
    return pinned ? models.filter((m) => m.provider === login?.added[0]) : models;
  } finally {
    await login?.release();
  }
}

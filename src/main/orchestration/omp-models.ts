import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { harnessEfforts, nativeWorkerProblem } from "@shared/automation-harness";
import type { AgentEffortLevel, PiAutomationModel } from "@shared/types";
import { resolveBinary } from "../binary-resolver";
import { processEnvWithoutElectronViteDev } from "../env-sanitize";
import { injectEnrichedPath } from "../path-reconstruction";

function parseModels(text: string): PiAutomationModel[] {
  const { models } = JSON.parse(text);
  if (!Array.isArray(models)) throw new Error("Invalid model list");
  return models.flatMap((row) => {
    if (row?.kind !== "chat" || typeof row.id !== "string" || !row.id ||
        typeof row.provider !== "string" || !/^[a-z0-9][a-z0-9._-]*$/i.test(row.provider)) return [];
    const id = row.provider + "/" + row.id;
    if (nativeWorkerProblem({ harness: "omp", model: id, effort: "medium" })) return [];
    const efforts = harnessEfforts("omp").filter(effort => Array.isArray(row.thinking) && row.thinking.includes(effort));
    return [{ id, provider: row.provider, name: typeof row.name === "string" && row.name || row.id, efforts }];
  });
}

export async function listOmpModels(signal?: AbortSignal): Promise<PiAutomationModel[]> {
  const binary = await resolveBinary("omp");
  if (!binary) throw new Error("Install Oh My Pi (omp) to list its models.");
  const env = processEnvWithoutElectronViteDev();
  injectEnrichedPath(env as Record<string, string>);
  delete env.NODE_OPTIONS;
  delete env.BUN_OPTIONS;
  // The models subcommand disables command-backed credentials for ls. A neutral
  // project and --no-extensions also exclude workspace settings and plugin code.
  const cwd = await mkdtemp(join(tmpdir(), "codara-omp-catalog-"));
  try {
    const argv = ["models", "ls", "--kind", "chat", "--json", "--no-extensions"];
    const shim = process.platform === "win32" && /\.(cmd|bat)$/i.test(binary);
    if (shim) env.CODARA_OMP_BINARY = binary;
    const { stdout } = await promisify(execFile)(shim ? env.ComSpec || "cmd.exe" : binary,
      shim ? ["/d", "/v:off", "/s", "/c", `""%CODARA_OMP_BINARY%" ${argv.join(" ")}"`] : argv,
      { cwd, env, signal, encoding: "utf8", timeout: 20_000, maxBuffer: 8 * 1024 * 1024,
        windowsHide: true, windowsVerbatimArguments: shim });
    return parseModels(stdout);
  } catch {
    signal?.throwIfAborted();
    // CLI diagnostics can include values from the user's provider configuration.
    throw new Error("Cannot read the Oh My Pi model list. Check the installed CLI and its provider settings.");
  } finally {
    await rm(cwd, { force: true, recursive: true });
  }
}

export function ompAutomationArgs(models: PiAutomationModel[], id: string, effort: AgentEffortLevel): string[] {
  const selected = models.find(model => model.id === id);
  if (!selected) throw new Error("Choose an available provider and model for this Oh My Pi worker.");
  if (selected.efforts.length ? !selected.efforts.includes(effort) : effort !== "medium") {
    throw new Error("Choose an effort supported by this Oh My Pi model.");
  }
  return ["--model", id, ...(selected.efforts.length ? ["--thinking", effort] : []), "--no-session", "--print"];
}

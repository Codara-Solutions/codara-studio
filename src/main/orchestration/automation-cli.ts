import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { isAbsolute } from "node:path";
import { HARNESS_LABELS, nativeWorkerProblem } from "@shared/automation-harness";
import { redactSecrets } from "@shared/git-fix";
import type { AutomationHarness, WorkerTask } from "@shared/types";
import { resolveBinary } from "../binary-resolver";
import { processEnvWithoutElectronViteDev, sanitizeNestedAgentEnv } from "../env-sanitize";
import { injectEnrichedPath } from "../path-reconstruction";
import { acquireNativeClaudeProfileLease, notifyNativeClaudeProfileLeaseReleased, resolveNewNativeClaudeProfile } from "./native-claude-profile-runtime";
import { acquireNativeCodexProfileLease, notifyNativeCodexProfileLeaseReleased, resolveNewNativeCodexProfile } from "./native-codex-profile-runtime";
import { acquireNativeGrokProfileLease, notifyNativeGrokProfileLeaseReleased, resolveNewNativeGrokProfile } from "./native-grok-profile-runtime";
import { killPrecheckTree } from "./automation-precheck";

const MAX_OUTPUT = 2 * 1024 * 1024;

function argumentsFor(harness: Exclude<AutomationHarness, "pi" | "omp">, model: string, effort: string): string[] {
  const options = ["--model", model, "--effort", effort];
  switch (harness) {
    case "claude": return [...options, "--output-format", "json", "--print"];
    case "grok": return [...options, "--output-format", "json", "--single"];
    case "codex": return ["exec", "--model", model, "-c", `model_reasoning_effort=${effort}`, "-"];
    case "antigravity": return [...options, "--input-format", "stream-json", "--output-format", "stream-json"];
  }
}

function parseReply(harness: AutomationHarness, text: string): { summary: string; costUsd?: number } {
  if (harness === "pi" || harness === "omp" || harness === "codex") return { summary: text };
  try {
    if (harness === "antigravity") {
      // Only the final result is an answer. Tool events can contain arbitrary workspace text.
      const last = JSON.parse(text.split("\n").at(-1)!);
      if (last.event === "result") {
        const { status, error, response } = last.result;
        if (status !== "SUCCESS") throw new Error(error || "Antigravity reported a failure.");
        if (typeof response === "string") return { summary: response };
      }
    } else {
      const result = JSON.parse(text);
      if (result.is_error || result.subtype !== "success") throw new Error(result.result || "The CLI reported a failure.");
      if (typeof result.result === "string") return { summary: result.result, costUsd: result.total_cost_usd };
    }
  } catch (error) {
    // A JSON parse error may include part of a tool event.
    if (!(error instanceof SyntaxError)) throw error;
  }
  throw new Error(`${HARNESS_LABELS[harness]} returned an invalid result.`);
}

export async function runAutomationCli(
  task: WorkerTask,
  cwd: string,
  signal: AbortSignal,
): Promise<{ summary: string; costUsd?: number }> {
  const { automationHarness: harness, modelHint: model, effortHint: effort } = task;
  const problem = nativeWorkerProblem({ harness, model, effort }, task.accessHint, task.blockedToolsHint);
  if (problem || !harness || !model || !effort) throw new Error(problem ?? "Incomplete worker configuration.");
  if (!isAbsolute(cwd)) throw new Error("The automation needs a workspace folder.");
  if (harness === "pi") {
    const { runPiAutomation } = await import("./pi-automation");
    return runPiAutomation(cwd, model, effort, signal, (binary, argv, env) =>
      execute(binary, "pi", harness, argv, task.description, env, cwd, signal));
  }
  const name = harness === "antigravity" ? "agy" : harness;
  const binary = await resolveBinary(name);
  let env = processEnvWithoutElectronViteDev();
  sanitizeNestedAgentEnv(env as Record<string, string>);
  injectEnrichedPath(env as Record<string, string>);
  for (const key of Object.keys(env)) {
    if (/^SPARK_(RUN|MCP|PANE|AGENT|HOOK)_/.test(key)) delete env[key];
  }
  if (!binary) throw new Error(`Install ${HARNESS_LABELS[harness]} (${name}) to run this automation.`);
  if (harness === "omp") {
    const { listOmpModels, ompAutomationArgs } = await import("./omp-models");
    const argv = ompAutomationArgs(await listOmpModels(signal), model, effort);
    return execute(binary, name, harness, argv, task.description, env, cwd, signal);
  }
  const argv = argumentsFor(harness, model, effort);
  // Keep the profile in use until the CLI exits. Two attempts of the same
  // worker can overlap while a cancelled process is shutting down.
  const owner = "automation:" + randomUUID();
  let release: (() => void) | undefined;
  if (harness === "claude") {
    const profile = await resolveNewNativeClaudeProfile(env);
    env = profile.env;
    const unlock = acquireNativeClaudeProfileLease(profile.profileId, owner);
    release = () => { unlock(); notifyNativeClaudeProfileLeaseReleased(profile.profileId); };
  } else if (harness === "codex") {
    const profile = await resolveNewNativeCodexProfile(env);
    env = profile.env;
    const unlock = await acquireNativeCodexProfileLease(profile.profileId, owner);
    release = () => { unlock(); notifyNativeCodexProfileLeaseReleased(profile.profileId); };
  } else if (harness === "grok") {
    const profile = await resolveNewNativeGrokProfile(env);
    env = profile.env;
    const unlock = acquireNativeGrokProfileLease(profile.profileId, owner);
    release = () => { unlock(); notifyNativeGrokProfileLeaseReleased(profile.profileId); };
  }
  try {
    return await execute(binary, name, harness, argv, task.description, env, cwd, signal);
  } finally {
    release?.();
  }
}

async function execute(
  binary: string, name: string, harness: AutomationHarness, argv: string[], description: string,
  env: NodeJS.ProcessEnv, cwd: string, signal: AbortSignal,
): Promise<{ summary: string; costUsd?: number }> {
  // Only the resolved npm shim and validated, single-word options enter cmd.
  // All CLIs receive the actual request through stdin, including on Windows.
  const shim = process.platform === "win32" && /\.(cmd|bat)$/i.test(binary);
  if (shim) env.CODARA_AUTOMATION_BINARY = binary;
  const prompt = harness === "antigravity"
    ? JSON.stringify({ event: "user", message: { content: description } }) + "\n"
    : description;
  signal.throwIfAborted();
  const text = await new Promise<string>((resolve, reject) => {
    const child = spawn(
      shim ? env.ComSpec || "cmd.exe" : binary,
      shim ? ["/d", "/v:off", "/s", "/c", `""%CODARA_AUTOMATION_BINARY%" ${argv.join(" ")}"`] : argv,
      { cwd, env, windowsHide: true, detached: process.platform !== "win32", windowsVerbatimArguments: shim },
    );
    let stdout = "";
    let stderr = "";
    const stop = (): void => {
      killPrecheckTree(child, process.platform, undefined, true);
      child.stdout.destroy();
      child.stderr.destroy();
    };
    signal.addEventListener("abort", stop, { once: true });
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      stdout = (stdout + chunk).slice(-MAX_OUTPUT);
    });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      stderr = (stderr + chunk).slice(-4096);
    });
    let launchError: Error | undefined;
    child.on("error", (error) => { launchError = error; });
    child.on("close", (code, cause) => {
      signal.removeEventListener("abort", stop);
      if (signal.aborted) reject(new Error("Worker stopped."));
      else if (launchError) reject(launchError);
      else if (code !== 0) reject(new Error(`${name} exited with ${cause ?? code}. ${redactSecrets(stderr.trim())}`));
      else resolve(stdout.trim());
    });
    // An early command-line error closes stdin before the prompt drains.
    child.stdin.on("error", () => undefined);
    child.stdin.end(prompt);
  });
  const reply = parseReply(harness, text);
  if (!reply.summary.trim()) throw new Error(`${name} returned no answer.`);
  return { ...reply, summary: redactSecrets(reply.summary.trim()) };
}

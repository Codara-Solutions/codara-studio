import { execFile } from "node:child_process";
import { homedir } from "node:os";
import { isAbsolute } from "node:path";
import type { AntigravityAccount, AntigravityModel, AntigravityQuota } from "@shared/antigravity-account";
import { findBinaryOutsideNpm } from "./binary-resolver";
import { processEnvWithoutElectronViteDev, sanitizeNestedAgentEnv } from "./env-sanitize";

type Probe = (binary: string, args: string[]) => Promise<{ code: number | null; output: string }>;

const probe: Probe = (binary, args) => new Promise((resolve) => {
  const env = processEnvWithoutElectronViteDev();
  sanitizeNestedAgentEnv(env as Record<string, string>);
  const child = execFile(binary, args, {
    cwd: homedir(), env, timeout: 8500, maxBuffer: 128 * 1024, windowsHide: true,
  }, (error, stdout, stderr) => {
    resolve({
      code: error ? typeof error.code === "number" ? error.code : null : 0,
      output: args[0] === "login" ? stdout + "\n" + stderr : stdout,
    });
  });
  child.stdin?.end();
});

// `agy models` prints progress on stderr and tab-separated choices on
// stdout. Only return IDs both a session and a scheduled task can launch.
export async function inspectAntigravityModels(binary: string | null, run = probe): Promise<AntigravityModel[]> {
  if (!binary || !isAbsolute(binary)) return [];
  const result = await run(binary, ["models"]);
  if (result.code !== 0) return [];
  const rows = new Map<string, AntigravityModel>();
  for (const line of result.output.split(/\r?\n/)) {
    const [id, label, extra] = line.split("\t").map(part => part.trim());
    if (extra !== undefined || !id || !label || rows.has(id) || /^id$/i.test(id)) continue;
    if (!/^[a-z0-9][a-z0-9._+/-]{0,127}$/i.test(id) || !/^[\w .+()[\]/:-]{1,128}$/.test(label)) continue;
    rows.set(id, { id, label });
  }
  return [...rows.values()];
}

let pendingModels: Promise<AntigravityModel[]> | undefined;
export function antigravityModels(): Promise<AntigravityModel[]> {
  const discover = async () => {
    const binary = process.env.SPARK_E2E_BACKGROUND === "1" ? process.env.CODARA_E2E_BIN_AGY
      : (await findBinaryOutsideNpm("agy"))?.path;
    return inspectAntigravityModels(binary || null);
  };
  return pendingModels ??= discover().catch(() => []).finally(() => { pendingModels = undefined; });
}

// Keep command output, conversation identifiers and arbitrary provider text
// off IPC. A quota endpoint failure does not invalidate a local login.
export function accountQuotas(raw: string): AntigravityQuota[] {
  const result: AntigravityQuota[] = [];
  let groups: unknown;
  try { groups = JSON.parse(raw)?.command?.data?.groups; } catch { return []; }
  if (!Array.isArray(groups)) return [];
  for (const group of groups.slice(0, 8)) {
    if (typeof group?.name !== "string" || !/^[\w .+()-]{1,60}$/.test(group.name) || !Array.isArray(group.buckets)) continue;
    for (const bucket of group.buckets.slice(0, 8)) {
      const remaining = bucket?.remaining_fraction;
      if (!Number.isFinite(remaining) || remaining < 0 || remaining > 1) continue;
      const window = bucket.window === "weekly" ? "weekly" : bucket.window === "5h" ? "five-hour" : null;
      if (!window) continue;
      const reset = typeof bucket.reset_time === "string" ? Date.parse(bucket.reset_time) : NaN;
      result.push({ group: group.name, window, remaining, ...(Number.isFinite(reset) ? { resetAt: reset } : {}) });
    }
  }
  return result;
}

export async function inspectAntigravityAccount(binary: string | null, run = probe): Promise<AntigravityAccount> {
  if (!binary) return { state: "missing" };
  if (!isAbsolute(binary)) return { state: "unknown" };
  const status = await run(binary, ["login", "--status"]);
  if (status.code === 1 && !/unknown (flag|option)|not defined|unrecognized/i.test(status.output)) return { state: "signed-out" };
  if (status.code !== 0) return { state: "unknown" };
  const email = /Signed in as ([^\s@<>]{1,80}@[^\s@<>]{1,150}) \(/i.exec(status.output)?.[1];
  const usage = await run(binary, ["usage", "--json"]).catch(() => null);
  const quotas = usage?.code === 0 ? accountQuotas(usage.output) : [];
  return { state: "signed-in", ...(email ? { email } : {}), quotas };
}

let pending: Promise<AntigravityAccount> | undefined;
export function antigravityAccount(): Promise<AntigravityAccount> {
  if (process.env.SPARK_E2E_BACKGROUND === "1") {
    return inspectAntigravityAccount(process.env.CODARA_E2E_BIN_AGY || null);
  }
  return pending ??= findBinaryOutsideNpm("agy")
    .then((binary) => inspectAntigravityAccount(binary?.path ?? null))
    .catch((): AntigravityAccount => ({ state: "unknown" }))
    .finally(() => { pending = undefined; });
}

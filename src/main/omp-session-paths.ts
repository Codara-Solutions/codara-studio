import { existsSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";

function profileSuffix(env: NodeJS.ProcessEnv): string[] {
  const name = (env.OMP_PROFILE ?? env.PI_PROFILE)?.trim();
  return name && name !== "default" && /^[a-z0-9][a-z0-9._-]{0,63}$/.test(name) ? ["profiles", name] : [];
}

export function ompAgentDir(env: NodeJS.ProcessEnv = process.env, home = homedir()): string {
  const profile = profileSuffix(env);
  if (!profile.length && env.PI_CODING_AGENT_DIR) return resolve(env.PI_CODING_AGENT_DIR);
  return join(home, env.PI_CONFIG_DIR || ".omp", ...profile, "agent");
}

export function ompSessionsDir(env: NodeJS.ProcessEnv = process.env, home = homedir()): string {
  const agentDir = ompAgentDir(env, home);
  const profile = profileSuffix(env);
  if ((process.platform === "linux" || process.platform === "darwin") && env.XDG_DATA_HOME &&
      agentDir === join(home, env.PI_CONFIG_DIR || ".omp", ...profile, "agent")) {
    const data = join(env.XDG_DATA_HOME, "omp", ...profile);
    if (existsSync(data)) return join(data, "sessions");
  }
  return join(agentDir, "sessions");
}

export function ompSessionBucket(cwd: string, root: string, home = homedir(), temp = tmpdir()): string {
  for (const [base, prefix] of [[temp, "-tmp"], [home, "-"]]) {
    const rel = relative(base, cwd);
    if (rel === ".." || rel.startsWith(".." + sep) || isAbsolute(rel)) continue;
    const encoded = rel.replace(/[/\\:]/g, "-");
    return join(root, prefix + (encoded && prefix === "-tmp" ? "-" : "") + encoded);
  }
  return join(root, "--" + resolve(cwd).replace(/^[/\\]/, "").replace(/[/\\:]/g, "-") + "--");
}

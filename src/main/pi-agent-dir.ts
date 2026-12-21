import { homedir } from "node:os";
import { join, resolve } from "node:path";

/** The agent directory a Studio pane's `pi` uses, unless its shell overrides it. */
export function piAgentDir(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.PI_CODING_AGENT_DIR?.trim();
  if (override) return resolve(override.replace(/^~(?=$|[\\/])/, homedir()));
  return join(homedir(), ".pi", "agent");
}

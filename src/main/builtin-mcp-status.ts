import type { SparkBuiltinMcpStatus } from "@shared/types";
import { installedAgentTools } from "./agent-cli-updates";
import { getSparkBuiltinStatus } from "./mcp-installer";

/**
 * The built-in Studio tools switches. Availability comes from the lookup that
 * picks the Capability Center's columns, never the cached runtime detection:
 * a CLI installed while Studio runs would get a column with a dead switch.
 */
export async function readBuiltinMcpStatus(): Promise<SparkBuiltinMcpStatus[]> {
  const installed = new Set(await installedAgentTools());
  return getSparkBuiltinStatus({
    claudeRuntimeAvailable: installed.has("claude"),
    codexRuntimeAvailable: installed.has("codex"),
    grokRuntimeAvailable: installed.has("grok"),
    piRuntimeAvailable: installed.has("pi"),
    ompRuntimeAvailable: installed.has("omp"),
    antigravityRuntimeAvailable: installed.has("antigravity"),
  });
}

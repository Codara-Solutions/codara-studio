import { readFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { activeMcpBridgeConfig, registerMcpBridge } from "./mcp-bridge";

// OMP accepts the Pi extension API but owns its own providers, auth and MCP files.
export default function ompStudioTools(pi: ExtensionAPI): void {
  const home = process.env.SPARK_HOME_DIR;
  if (!home || !isAbsolute(home) || process.env.CODARA_PI_PROJECT_POLICY) return;
  const configPath = join(home, "integrations", "omp", "studio.json");
  let sdkDir: string;
  try {
    sdkDir = JSON.parse(readFileSync(configPath, "utf8")).sdkDir;
  } catch {
    return;
  }
  if (typeof sdkDir !== "string" || !isAbsolute(sdkDir)) return;
  const config = activeMcpBridgeConfig({ CODARA_PI_MCP_CONFIG: configPath, CODARA_PI_MCP_SDK_DIR: sdkDir });
  if (config?.audience === "studio") registerMcpBridge(pi, config);
}

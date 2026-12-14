import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerStudioAccounts } from "./studio-accounts";
import { registerStudioClaude } from "./studio-claude";
import { activeMcpBridgeConfig, registerMcpBridge } from "./mcp-bridge";

// Manager, worker and policy extensions belong to the automation runtime.
export default function studioTools(pi: ExtensionAPI): void {
  const home = process.env.SPARK_HOME_DIR;
  if (!home || process.env.CODARA_PI_PROJECT_POLICY === "untrusted-pull-request") return;
  registerStudioAccounts(pi);
  registerStudioClaude(pi, home);
  const configPath = join(home, "integrations", "pi", "studio.json");
  let sdkDir: string;
  try {
    sdkDir = JSON.parse(readFileSync(configPath, "utf8")).sdkDir;
  } catch {
    return;
  }
  if (typeof sdkDir !== "string" || !sdkDir) return;
  const config = activeMcpBridgeConfig({ CODARA_PI_MCP_CONFIG: configPath, CODARA_PI_MCP_SDK_DIR: sdkDir });
  if (config) registerMcpBridge(pi, config);
}

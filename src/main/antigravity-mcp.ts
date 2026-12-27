import { promises as fs } from "node:fs";
import { dirname } from "node:path";
import type { SparkBuiltinActionResult } from "@shared/types";
import { parseJsonConfig, withConfigFileLock, writeConfigFileAtomic } from "./config-file-io";
import type { OutsideWriteCapability } from "./outside-write-guard";
import { codaraStudioServerSpec, globalInstallBlockedReason, SPARK_BUILTIN_SERVER_NAME as SERVER_NAME } from "./mcp-installer";

// agy reads an on-disk configuration. Only an explicit switch in the MCP
// dialog may edit that file, and a user-owned entry always wins.
export async function setAntigravityBuiltin(
  path: string,
  install: boolean,
  outsideWrite: OutsideWriteCapability,
): Promise<SparkBuiltinActionResult> {
  if (install && await globalInstallBlockedReason()) {
    return { ok: false, error: "Use a permanent Studio installation to register Antigravity's server." };
  }
  return withConfigFileLock(path, async () => {
    let parsed: { mcpServers?: Record<string, { _sparkManaged?: boolean }> };
    try {
      parsed = parseJsonConfig(await fs.readFile(path, "utf8"));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") return { ok: false, error: "Cannot read Antigravity's MCP settings." };
      if (!install) return { ok: true };
      parsed = {};
    }
    const object = (value: unknown) => value && typeof value === "object" && !Array.isArray(value);
    if (parsed.mcpServers !== undefined && !object(parsed.mcpServers)) {
      return { ok: false, error: "Antigravity's MCP settings are not a server map." };
    }
    const servers = parsed.mcpServers ??= {};
    if (Object.hasOwn(servers, SERVER_NAME) && servers[SERVER_NAME]?._sparkManaged !== true) {
      return { ok: false, error: "Your own Antigravity entry is preserved. Edit it in Antigravity." };
    }
    if (!install && !servers[SERVER_NAME]) return { ok: true };
    if (install) servers[SERVER_NAME] = { ...codaraStudioServerSpec("studio"), _sparkManaged: true };
    else delete servers[SERVER_NAME];
    await fs.mkdir(dirname(path), { mode: 0o700, recursive: true });
    await writeConfigFileAtomic(path, JSON.stringify(parsed, null, 2) + "\n", { mode: 0o600, outsideWrite });
    return { ok: true };
  });
}

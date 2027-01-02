import type { ChatEngineRuntime } from "@shared/chat-engine";
import { probeRuntimeAuth } from "../agent-runtimes";
import { installedAgentTools } from "../agent-cli-updates";
import { nativeCliAccounts } from "../orchestration/native-cli-accounts";

const HAS_ACCOUNTS = new Set<ChatEngineRuntime>(["claude", "codex", "grok"]);

/**
 * Installed, and not known to be signed out: neither the CLI's own login nor
 * an account in Studio. Pi, Oh My Pi and Antigravity do not say, so they are
 * offered. No CLI runs for this.
 */
export async function agentsToContinueWith(): Promise<ChatEngineRuntime[]> {
  const installed: ChatEngineRuntime[] = await installedAgentTools();
  const signedOut = await Promise.all(installed.map(async (runtime) => {
    if (!HAS_ACCOUNTS.has(runtime)) return false;
    const kind = runtime as "claude" | "codex" | "grok";
    if ((await probeRuntimeAuth(kind)).authenticated !== false) return false;
    const { runtimes: [accounts] } = await nativeCliAccounts.inspect(kind).catch(() => ({ runtimes: [] }));
    return !!accounts && !accounts.unavailable && !accounts.profiles.some((profile) => profile.connected);
  }));
  return installed.filter((_, index) => !signedOut[index]);
}

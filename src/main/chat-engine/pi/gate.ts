import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { machineTempFile, type AgentMachine } from "../machine";

/** Marks the gate's own question among those of the user's extensions. */
export const APPROVAL_TITLE = "codara-studio-approval:";
export const ALLOW = "allow";

/**
 * Pi runs every tool without asking, so Studio adds an extension that asks
 * first. It holds no rules: the driver decides by the chat's permission mode.
 * An answer that never comes blocks the tool.
 */
const SOURCE = `export default function codaraStudioGate(pi) {
  pi.on("tool_call", async (event, ctx) => {
    let answer;
    try {
      const title = ${JSON.stringify(APPROVAL_TITLE)} + JSON.stringify({ toolCallId: event.toolCallId, tool: event.toolName, input: event.input });
      answer = await ctx.ui.select(title, [${JSON.stringify(ALLOW)}, "deny"]);
    } catch {}
    if (answer === ${JSON.stringify(ALLOW)}) return;
    const reason = typeof answer === "string" && answer.startsWith("deny:") ? answer.slice(5) : "";
    return { block: true, reason: reason || "The user did not allow this." };
  });
}
`;

export interface Gate { file: string; remove(): Promise<void> }

/** Kept in a folder of its own for as long as Pi runs: Pi reads it again when it changes session. */
export async function writeGate(machine?: AgentMachine): Promise<Gate> {
  if (machine) return machineTempFile(machine, "gate.mjs", SOURCE);
  const dir = await mkdtemp(join(tmpdir(), "codara-pi-chat-"));
  await chmod(dir, 0o700);
  const file = join(dir, "gate.mjs");
  await writeFile(file, SOURCE, { mode: 0o600 });
  return { file, remove: () => rm(dir, { recursive: true, force: true }) };
}

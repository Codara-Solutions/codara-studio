import type { ChatCapabilities, ChatInput } from "@shared/chat-engine";
import type { ChatDriver, ChatDriverContext, ChatDriverSession } from "../driver";
import { agentCommand, agentOutput, versionAtLeast, type AgentCommand } from "../acp/agent-process";
import { AcpSession } from "../acp/session";
import { toolView, type AcpTool, type ToolView } from "../acp/tools";
import { filled, number, record, type Json } from "../acp/values";

const MINIMUM_VERSION = "19.0.0";
const HIDDEN_TOOLS = new Set(["todo", "ask"]);

class OmpSession extends AcpSession {
  protected readonly name = "Oh My Pi";
  protected readonly signIn = "Oh My Pi has no model it can use. Run `omp` in a terminal and sign in, then try again.";

  protected command(): Promise<AgentCommand> {
    return agentCommand(this.context.binary, ["acp", ...this.context.launchArgs]);
  }

  protected features(): ChatCapabilities {
    const agent = record(this.initialized.agentCapabilities);
    return {
      images: record(agent.promptCapabilities).image === true, files: true,
      steer: record(record(this.initialized._meta).steering).supported === true,
      fork: record(agent.sessionCapabilities).fork !== undefined, rewind: false, compact: true, fastMode: false,
      modelChange: !!this.option("model"), effortChange: !!this.option("thought_level"),
      permissionModes: this.modes.available, mcpApps: false,
    };
  }

  protected setupAnswered(): void {
    // Without a sign-in OMP still opens a session, one that can answer nothing.
    if (!this.option("model")?.values.length) throw new Error(this.signIn);
  }

  protected isSkill(command: Json): boolean { return filled(command.name)?.startsWith("skill:") === true; }

  protected describe(tool: AcpTool): ToolView | null {
    if (HIDDEN_TOOLS.has(tool.name)) return null;
    // The content repeats the command above its output; the raw result does not.
    return toolView(tool.kind === "execute" ? { ...tool, content: [] } : tool);
  }

  protected agentNotification(method: string, params: Json): void {
    if (!this.working) return;
    if (method === "_omp/compaction/start") this.compactItem("running");
    else if (method === "_omp/compaction/end") this.compactItem(params.aborted === true || filled(params.errorMessage) ? "error" : "done", number(params.tokensBefore));
  }

  /** A second prompt would cancel the turn, so a message joins it through OMP's own method. */
  async steer(input: ChatInput, clientId: string): Promise<void> {
    if (!this.working) throw new Error("Oh My Pi has already finished.");
    const { outcome } = await this.client.request("_session/steering", { sessionId: this.sessionId, prompt: this.promptBlocks(input) });
    if (outcome !== "injected") throw new Error("Oh My Pi could not add this message to the running turn.");
    this.sentUser({ input, clientId }, this.turnId ?? "", true);
  }

  async compact(): Promise<void> {
    await this.prompt([{ type: "text", text: "/compact" }], null, true);
  }

  async fork(itemId?: string): Promise<{ nativeSessionId: string }> {
    if (itemId !== undefined && this.nextTurnUser(itemId) >= 0) throw new Error("Oh My Pi can only branch from the end of the conversation.");
    const id = filled((await this.client.request("session/fork", { ...this.sessionParams(), sessionId: this.sessionId })).sessionId);
    if (!id) throw new Error("Oh My Pi did not branch the conversation.");
    await this.client.request("session/close", { sessionId: id });
    return { nativeSessionId: id };
  }
}

export const ompDriver: ChatDriver = {
  runtime: "omp",
  async unsupported(binary, env) {
    const version = await agentOutput(await agentCommand(binary, ["--version"]), env);
    if (version === null) return "Studio could not start Oh My Pi.";
    return versionAtLeast(version, MINIMUM_VERSION) ? null : "This version of Oh My Pi is too old for Chat. Update it, then try again.";
  },
  open(context: ChatDriverContext): Promise<ChatDriverSession> {
    return new OmpSession(context).start();
  },
};

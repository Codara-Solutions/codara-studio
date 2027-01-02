// The steering and resume rules follow T3 Code's AntigravityAdapter
// (apps/server/src/orchestration-v2/Adapters/AntigravityAdapter.ts), MIT, (c) T3 Tools Inc.
import { ANTIGRAVITY_BYPASS_MODE as BYPASS } from "@shared/chat-permission-modes";
import type { ChatCapabilities, ChatInput, ChatSettings } from "@shared/chat-engine";
import type { ChatDriver, ChatDriverContext, ChatDriverSession } from "../driver";
import {
  aliveProcesses, descendantProcessesWithCommands, type OwnedProcessIdentity,
} from "../../owned-process-tree";
import { inspectAntigravityAccount } from "../../antigravity-account";
import { agentCommand, agentOutput, versionAtLeast, type AgentCommand } from "../acp/agent-process";
import { AcpSession, type Scope } from "../acp/session";
import { contentText, toolView, type AcpTool, type ToolView } from "../acp/tools";
import { filled, record, records, text, type Json } from "../acp/values";

// Earlier releases queued a message sent during a turn instead of steering it.
const MINIMUM_VERSION = "1.5.0";
const COMMAND_RESULT = /^Command [^\n]*\n\n(?:Command output:\n)?/;
const SPAWN = "invoke_subagent";
const QUESTION = "ask_question";
// How it names a tool of a server the client marked eager. A server name with
// an underscore cannot be told from the tool's, so that call keeps its title.
const DIRECT_MCP = /^mcp_([^_]+)_([^_].*)$/;
const SAID_ERROR = /^\s*\u26a0\s*agent executor error: (?:generating and executing: )?([\s\S]*)$/;

class AntigravitySession extends AcpSession {
  protected readonly name = "Antigravity";
  protected readonly signIn = "Antigravity is not signed in. Run `agy` in a terminal and sign in, then try again.";
  // Antigravity ends a turn this way only when its quota is used up.
  protected get refusal(): string { return "You have reached your Antigravity quota for this period."; }
  private bypass = false;
  private readonly daemons = new Map<string, OwnedProcessIdentity[]>();

  protected command(): Promise<AgentCommand> {
    return agentCommand(this.context.binary, [...this.context.launchArgs, "acp"]);
  }

  protected mcpServers(): Json[] {
    const server = this.context.mcpServer;
    // The pane's identity and socket token reach the server through Antigravity's
    // own environment. They stay out of here: it may keep what a client sends.
    return server ? [{ ...server, env: Object.entries(server.env).map(([name, value]) => ({ name, value })) }] : [];
  }

  /** Otherwise the model has to look the tools up first, and does not know that it can. Releases before 1.5.26 skip this. */
  protected sessionMeta(): Json | undefined {
    const server = this.context.mcpServer;
    return server && { antigravity: { eagerMcpServers: [server.name] } };
  }

  protected features(): ChatCapabilities {
    const agent = record(this.initialized.agentCapabilities);
    return {
      images: record(agent.promptCapabilities).image === true, files: true, steer: true,
      fork: record(agent.sessionCapabilities).fork !== undefined, rewind: false, compact: true, fastMode: false,
      modelChange: !!this.option("model"), effortChange: !!this.option("thought_level"),
      permissionModes: this.modes.available.length ? [...this.modes.available, BYPASS] : [], mcpApps: false, stopBackground: true,
    };
  }

  protected currentSettings(): ChatSettings {
    return { ...super.currentSettings(), ...(this.bypass ? { permissionMode: BYPASS.id } : {}) };
  }

  protected async setPermissionMode(mode: string): Promise<void> {
    // Off before Antigravity answers, and left off if it refuses: the chat then asks.
    this.bypass = false;
    try {
      await super.setPermissionMode(mode === BYPASS.id ? "default" : mode);
      this.bypass = mode === BYPASS.id;
    } catch (error) {
      this.refresh();
      throw error;
    }
  }

  protected allowsUnasked(tool: AcpTool | undefined): boolean {
    return this.bypass && tool?.name !== QUESTION;
  }

  protected async limitReset(): Promise<number | null> {
    const account = await inspectAntigravityAccount(this.context.binary);
    const quotas = account.state === "signed-in" ? account.quotas : [];
    const gemini = /^gemini/i.test(this.settings.model ?? "gemini");
    const resets = quotas.flatMap(({ group, remaining, resetAt }) => remaining < 0.005 && resetAt && /gemini/i.test(group) === gemini ? [resetAt] : []);
    return resets.length ? Math.max(...resets) : null;
  }

  protected saidError(said: string): string | null {
    const error = SAID_ERROR.exec(said)?.[1].trim();
    return error ? `Antigravity: ${error}` : null;
  }

  protected describe(tool: AcpTool): ToolView | null {
    if (tool.name === SPAWN) {
      const prompt = filled(tool.input.Prompt);
      const model = filled(tool.input.Model);
      const output = contentText(tool.content);
      return {
        kind: "subagent", title: filled(tool.input.Role) ?? "Subagent", ...(prompt ? { detail: prompt } : {}), ...(output ? { output } : {}),
        // "inherit" and no model at all both mean the chat's own, which Antigravity does not repeat here.
        agent: { runtime: "antigravity", ...(model && model !== "inherit" ? { model } : {}) },
      };
    }
    if (tool.name === QUESTION) return null;
    if (tool.name === "update_steps") {
      const steps = records(tool.input.steps).flatMap((step) => {
        const title = filled(step.title);
        return title ? [{ text: title, status: step.status === "in_progress" ? "running" as const : step.status === "pending" ? "pending" as const : "done" as const }] : [];
      });
      if (steps.length) this.todo(steps);
      return null;
    }
    const view = toolView(tool);
    const server = filled(tool.input.ServerName);
    const name = filled(tool.input.ToolName);
    if (tool.name === "call_mcp_tool" && server && name) {
      return { ...view, kind: "mcp", title: `${server}: ${name}`, mcp: { server, tool: name, arguments: tool.input.Arguments } };
    }
    const direct = DIRECT_MCP.exec(tool.name);
    if (direct) return { ...view, kind: "mcp", title: `${direct[1]}: ${direct[2]}`, mcp: { server: direct[1], tool: direct[2], arguments: tool.input } };
    if (view.kind === "command") {
      if (view.output) view.output = view.output.replace(COMMAND_RESULT, "");
      // A daemon's call stays open for as long as it runs.
      if (tool.input.IsDaemon === true && tool.output === undefined) view.background = true;
    }
    return view;
  }

  /**
   * A subagent's calls carry its conversation before their own id, and nothing
   * says which call started that conversation. With one candidate there is no
   * doubt; with several, its steps stay in the chat instead of below a guess.
   */
  protected callScope(call: Json): Scope {
    const key = /^([^:]+):./.exec(text(call.toolCallId) ?? "")?.[1];
    if (!key || this.unplaced.has(key)) return this.main;
    const known = this.childScope(key);
    if (known) return known;
    const starts = [this.main, ...this.placed.values()].flatMap((scope) => [...scope.tools.values()])
      .filter((state) => state.tool.name === SPAWN && state.status === "running" && ![...this.placed.values()].some((scope) => scope.parentId === state.itemId));
    if (starts.length !== 1) {
      this.unplaced.add(key);
      return this.main;
    }
    this.openChild(key, starts[0]);
    const scope = this.childScope(key)!;
    this.placed.set(key, scope);
    return scope;
  }
  private readonly placed = new Map<string, Scope>();
  private readonly unplaced = new Set<string>();

  /** The call returns once the subagent has begun. The turn stays open until it is done, so its row does too. */
  protected toolUpdate(update: Json, at: number, scope: Scope = this.callScope(update)): void {
    const starts = (filled(update.name) ?? scope.tools.get(text(update.toolCallId) ?? "")?.tool.name) === SPAWN;
    super.toolUpdate(starts && update.status === "completed" && this.prompted ? { ...update, status: "in_progress" } : update, at, scope);
  }

  /** A second prompt joins the running turn: the first one ends, and this one owns the rest. */
  async steer(input: ChatInput, clientId: string): Promise<void> {
    if (!this.working) throw new Error("Antigravity has already finished.");
    await this.prompt(this.promptBlocks(input), { input, clientId });
  }

  async compact(): Promise<void> {
    await this.prompt([{ type: "text", text: "/compact" }], null, true);
  }

  async fork(itemId?: string): Promise<{ nativeSessionId: string }> {
    const params: Json = { ...this.sessionParams(), sessionId: this.sessionId };
    if (itemId !== undefined && this.nextTurnUser(itemId) >= 0) {
      const messageId = this.users[this.userOf(itemId)].replyId;
      if (!messageId) throw new Error("Antigravity can only branch after one of its answers.");
      params._meta = { ...record(params._meta), jetbrains: { air: { fork: { messageId } } } };
    }
    const id = filled((await this.client.request("session/fork", params)).sessionId);
    if (!id) throw new Error("Antigravity did not branch the conversation.");
    await this.client.request("session/close", { sessionId: id });
    return { nativeSessionId: id };
  }

  protected endTurn(outcome: "done" | "error" | "stopped"): void {
    super.endTurn(outcome);
    this.placed.clear();
    this.unplaced.clear();
    for (const { call, title } of this.leftRunningCalls()) if (!this.daemons.has(call)) void this.findDaemon(call, title);
  }

  /** Antigravity does not always say when a daemon ends, so its processes are watched instead. */
  private async findDaemon(call: string, command: string): Promise<void> {
    const root = this.client.process.pid;
    const below = root ? await descendantProcessesWithCommands(root) : null;
    if (!root || !below) return;
    const pids = new Set(below.filter((entry) => entry.command.includes(command)).map((entry) => entry.pid));
    const found = below.filter((entry) => pids.has(entry.pid));
    if (found.length) this.daemons.set(call, found);
  }

  /** Antigravity has no request for this, so the daemon's own processes are ended. */
  protected async endLeftRunning(call: string): Promise<void> {
    const title = this.leftRunningCalls().find((entry) => entry.call === call)?.title;
    if (title !== undefined && !this.daemons.has(call)) await this.findDaemon(call, title);
    const processes = this.daemons.get(call);
    if (!processes) throw new Error("Antigravity's process for this command was not found. Close the chat to end it.");
    for (const signal of ["SIGTERM", "SIGKILL"] as const) {
      for (const { pid } of aliveProcesses(processes)) {
        try { process.kill(pid, signal); } catch { /* it has just ended */ }
      }
      for (let tries = 0; tries < 20 && aliveProcesses(processes).length > 0; tries++) await new Promise((resolve) => setTimeout(resolve, 100));
    }
    if (aliveProcesses(processes).length > 0) throw new Error("This command did not stop.");
    this.daemons.delete(call);
    this.leftRunningEnded(call, "stopped");
  }

  background(): { id: string; title: string }[] {
    for (const [call, processes] of this.daemons) {
      if (aliveProcesses(processes).length > 0) continue;
      this.daemons.delete(call);
      this.leftRunningEnded(call, "stopped");
    }
    // One whose process was not found is still named: better than to end it silently.
    return super.background();
  }
}

export const antigravityDriver: ChatDriver = {
  runtime: "antigravity",
  async unsupported(binary, env) {
    const version = await agentOutput(await agentCommand(binary, ["--version"]), env);
    if (version === null) return "Studio could not start Antigravity.";
    return versionAtLeast(version, MINIMUM_VERSION) ? null : "This version of Antigravity is too old for Chat. Update it, then try again.";
  },
  open(context: ChatDriverContext): Promise<ChatDriverSession> {
    return new AntigravitySession(context).start();
  },
};

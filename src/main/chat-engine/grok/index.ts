import type {
  ChatCapabilities, ChatInput, ChatModel, ChatQuestion, ChatSettings,
} from "@shared/chat-engine";
import type { ChatDriver, ChatDriverContext, ChatDriverSession } from "../driver";
import { agentCommand, agentOutput, type AgentCommand } from "../acp/agent-process";
import type { AcpRequestId } from "../acp/client";
import { answered } from "../acp/forms";
import { AcpSession, type Scope, type ToolState } from "../acp/session";
import { contentText, toolView, type AcpTool, type ToolView } from "../acp/tools";
import { filled, number, record, records, text, type Json } from "../acp/values";

const ALWAYS_APPROVE = "always-approve";
const COMPACT_TIMEOUT_MS = 10 * 60_000;
// Shown as a list, a question or a plan instead.
const HIDDEN_TOOLS = new Set(["todo_write", "ask_user_question", "enter_plan_mode", "exit_plan_mode"]);
const REMINDER = /\s*<system-reminder>[\s\S]*?<\/system-reminder>/g;
const SPAWN = "spawn_subagent";
const SPAWNED = /^subagent_id: (\S+)$/m;
const INTERJECTION = /^The user sent a message while you were working:\n<user_query>\n([\s\S]*?)\n<\/user_query>[\s\S]*$/;

interface GrokAgent {
  id: string;
  description?: string;
  model?: string;
  call?: ToolState;
  end?: { status: "done" | "error" | "stopped"; output?: string; at?: number };
}

const PERMISSION_MODES = [
  { id: "default", label: "Ask", description: "Grok asks before it runs commands or edits files.", isDefault: true },
  { id: "plan", label: "Plan", description: "Grok reads and plans, and changes nothing until you accept the plan." },
  { id: ALWAYS_APPROVE, label: "Always approve", description: "Grok runs commands and edits files without asking.", dangerous: true },
];

/**
 * Grok's own additions to ACP are its `_x.ai/` methods. They are not in the
 * protocol, so each is used only for what `grok agent stdio` answered to.
 */
class GrokSession extends AcpSession {
  protected readonly name = "Grok";
  protected readonly signIn = "Grok is not signed in. Run `grok login` in a terminal, then try again.";
  // Grok ends the turn, and a message added to it then could be left unread.
  protected readonly goesOnWhenRefused = false;
  private alwaysApprove = this.context.request.settings?.permissionMode === ALWAYS_APPROVE;
  private modelDetails = new Map<string, Json>();
  /** Grok names a background command by a task id once it has started. */
  private readonly tasks = new Map<string, string>();
  /** Grok announces a subagent apart from the call that started it. */
  private readonly agents = new Map<string, GrokAgent>();
  private readonly stopping = new Set<string>();
  private plans = 0;

  protected command(): Promise<AgentCommand> {
    // Without --no-leader the config can hand the session to a shared process
    // that outlives this chat and would keep writing to it.
    return agentCommand(this.context.binary, [...this.context.launchArgs, "agent", "--no-leader", "stdio"]);
  }

  protected features(): ChatCapabilities {
    const prompt = record(record(this.initialized.agentCapabilities).promptCapabilities);
    return {
      images: prompt.image === true, files: true, steer: true, fork: true, rewind: true, compact: true, fastMode: false,
      modelChange: !!this.option("model"), effortChange: [...this.modelDetails.values()].some((model) => model.supportsReasoningEffort === true),
      permissionModes: PERMISSION_MODES, mcpApps: false, stopBackground: true,
    };
  }

  protected sessionMeta(): Json { return { yoloMode: this.alwaysApprove }; }

  protected setupAnswered(setup: Json): void {
    this.modelDetails = new Map(records(record(setup.models).availableModels).flatMap((model) => {
      const id = filled(model.modelId);
      return id ? [[id, record(model._meta)] as const] : [];
    }));
  }

  protected listModels(): ChatModel[] {
    return super.listModels().map((model) => {
      const details = this.modelDetails.get(model.id);
      const levels = details?.supportsReasoningEffort === true ? records(details.reasoningEfforts) : [];
      const efforts = levels.flatMap((level) => {
        const id = filled(level.value) ?? filled(level.id);
        return id ? [{ id, label: filled(level.label) ?? id }] : [];
      });
      const usual = levels.find((level) => level.default === true);
      return { ...model, efforts, ...(usual ? { defaultEffort: filled(usual.value) ?? filled(usual.id) } : {}) };
    });
  }

  protected currentSettings(): ChatSettings {
    const mode = this.modes.current === "plan" ? "plan" : "default";
    return { ...super.currentSettings(), permissionMode: this.alwaysApprove ? ALWAYS_APPROVE : mode };
  }

  protected async setPermissionMode(mode: string): Promise<void> {
    const approve = mode === ALWAYS_APPROVE;
    if (approve !== this.alwaysApprove) {
      // Only session setup takes this switch, and setup would end a running turn.
      if (this.working) throw new Error("Wait for Grok to finish, or stop it, before you change this.");
      const before = this.alwaysApprove;
      this.alwaysApprove = approve;
      try {
        await this.client.request("session/resume", { ...this.sessionParams(), sessionId: this.sessionId });
      } catch (error) {
        this.alwaysApprove = before;
        throw error;
      }
    }
    await super.setPermissionMode(approve ? "default" : mode);
  }

  protected promptAnswered(result: Json): void {
    const meta = record(result._meta);
    this.reportUsage({
      contextTokens: number(meta.totalTokens) || undefined, contextWindow: number(this.modelDetails.get(this.settings.model ?? "")?.totalContextTokens),
      inputTokens: number(meta.inputTokens), outputTokens: number(meta.outputTokens),
    });
  }

  protected userText(value: string): { text: string; steered: boolean } {
    const added = INTERJECTION.exec(value);
    return { text: (added?.[1] ?? value).replace(REMINDER, ""), steered: !!added };
  }

  protected describe(tool: AcpTool): ToolView | null {
    if (tool.name === SPAWN || tool.input.variant === "Task") return this.describeAgent(tool);
    if (HIDDEN_TOOLS.has(tool.name)) return null;
    const raw = record(tool.output);
    // A resumed session stores the output as bytes.
    const bytes = Array.isArray(raw.output) ? Buffer.from(raw.output.filter((byte): byte is number => typeof byte === "number")).toString("utf8") : null;
    const view = toolView(bytes === null ? tool : { ...tool, output: { ...raw, output: bytes } });
    // Until the command prints, its description stands where output will be.
    if (view.kind === "command" && tool.output === undefined && contentText(tool.content) === text(tool.input.description)) delete view.output;
    if (raw.type === "BackgroundTaskStarted") {
      delete view.output;
      view.background = true;
    }
    return view;
  }

  // ---- Subagents ---------------------------------------------------------

  private describeAgent(tool: AcpTool): ToolView {
    const raw = record(tool.output);
    // A resumed session tells of the subagent before the call, so only the result links the two.
    const id = filled(raw.subagent_id) ?? SPAWNED.exec(text(raw.text) ?? "")?.[1];
    const agent = [...this.agents.values()].find((entry) => entry.call?.tool === tool) ?? (id ? this.agents.get(id) : undefined);
    const failed = raw.error !== undefined ? filled(raw.message) : undefined;
    const output = agent?.end?.output ?? text(raw.output) ?? failed;
    const type = filled(tool.input.subagent_type);
    return {
      kind: "subagent", title: filled(tool.input.description) ?? "Subagent",
      ...(type ? { detail: type } : {}), ...(output ? { output } : {}),
      agent: { runtime: "grok", ...(agent?.model ? { model: agent.model } : {}) },
      ...(raw.type === "Text" && id && !agent?.end ? { background: true } : {}),
    };
  }

  protected toolUpdate(update: Json, at: number, scope: Scope = this.main): void {
    super.toolUpdate(update, at, scope);
    const call = scope.tools.get(text(update.toolCallId) ?? "");
    const id = filled(record(call?.tool.output ?? update.rawOutput).subagent_id) ?? SPAWNED.exec(text(record(update.rawOutput).text) ?? "")?.[1];
    const agent = id ? this.agents.get(id) : undefined;
    if (agent && call) agent.call = call;
  }

  private agentSpawned(update: Json, scope: Scope): void {
    const id = filled(update.subagent_id);
    const session = filled(update.child_session_id);
    if (!id) return;
    const agent: GrokAgent = { id, description: filled(update.description), model: filled(update.model) };
    this.agents.set(id, agent);
    const from = this.childScope(text(update.parent_session_id)) ?? scope;
    const taken = new Set([...this.agents.values()].map((entry) => entry.call));
    const free = [...from.tools.values()].filter((call) => call.tool.name === SPAWN && call.status === "running" && !taken.has(call));
    const call = free.find((entry) => filled(entry.tool.input.description) === agent.description) ?? (free.length === 1 ? free[0] : undefined);
    if (!call) return;
    agent.call = call;
    if (session) this.openChild(session, call);
    this.showTool(call);
  }

  private agentFinished(update: Json, at: number | undefined): void {
    const agent = this.agents.get(text(update.subagent_id) ?? "");
    if (!agent) return;
    const status = update.status === "completed" ? "done" : update.status === "cancelled" ? "stopped" : "error";
    const output = filled(update.output) ?? filled(update.error);
    agent.end = { status, ...(output ? { output } : {}), at };
    this.closeChild(text(update.child_session_id) ?? "", status);
    if (agent.call) this.leftRunningEnded(this.callKey(agent.call), status, { output }, at);
  }

  protected callScope(call: Json): Scope {
    return this.childScope(text(record(call._meta)["x.ai/requestingSessionId"])) ?? this.main;
  }

  protected async endLeftRunning(key: string): Promise<void> {
    const agent = [...this.agents.values()].find((entry) => entry.call && this.callKey(entry.call) === key);
    const task = [...this.tasks].find(([, call]) => call === key)?.[0];
    if (!agent && !task) throw new Error("Grok has not named this work yet. Try again in a moment.");
    this.stopping.add(key);
    try {
      const answer = agent
        ? await this.client.request("_x.ai/subagent/cancel", { sessionId: this.sessionId, subagentId: agent.id })
        : await this.client.request("_x.ai/task/kill", { sessionId: this.sessionId, taskId: task });
      const { outcome } = record(answer.result ?? answer);
      const said = text(outcome) ?? text(record(outcome).kind);
      // A cancelled subagent still reports its end; a killed command need not.
      if (said === "killed" || said === "not_found") this.leftRunningEnded(key, "stopped");
      else if (!agent && this.leftRunningCalls().some((entry) => entry.call === key)) throw new Error("Grok could not stop this command.");
    } finally {
      this.stopping.delete(key);
    }
  }

  // ---- Extensions --------------------------------------------------------

  protected agentRequest(id: AcpRequestId, method: string, params: Json): boolean {
    if (method === "_x.ai/ask_user_question") this.askQuestions(id, params);
    else if (method === "_x.ai/exit_plan_mode") this.askPlan(id, params);
    else return false;
    return true;
  }

  private askQuestions(id: AcpRequestId, params: Json): void {
    const asked = records(params.questions).filter((question) => filled(question.question));
    const cancelled = { outcome: "cancelled" };
    if (asked.length === 0) return this.client.reply(id, cancelled);
    const questions = asked.map((question, index): ChatQuestion => ({
      id: `q${index}`, text: question.question as string, multiple: question.multiSelect === true, allowOther: true,
      ...(filled(question.header) ? { header: question.header as string } : {}),
      options: records(question.options).flatMap((option) => {
        const label = filled(option.label);
        return label ? [{ id: label, label, ...(filled(option.description) ? { description: option.description as string } : {}) }] : [];
      }),
    }));
    this.ask(id, { type: "question", questions }, (response) => {
      if (response.type !== "question" || response.declined || !answered(response.answers)) return cancelled;
      // Grok looks an answer up by the words of its question.
      return { outcome: "accepted", answers: Object.fromEntries(questions.flatMap((question) => {
        const given = (response.answers[question.id] ?? []).filter((answer) => answer.trim());
        return given.length ? [[question.text, given]] : [];
      })) };
    }, cancelled);
  }

  private askPlan(id: AcpRequestId, params: Json): void {
    const plan = filled(params.planContent) ?? "Grok did not write its plan down.";
    const itemId = `plan:${filled(params.toolCallId) ?? this.plans}:${this.plans++}`;
    const { turnId } = this;
    const at = Date.now();
    const show = (state: "proposed" | "accepted" | "rejected") =>
      this.emitItem({ id: itemId, type: "plan", turnId, at, text: plan, streaming: false, state });
    show("proposed");
    this.ask(id, {
      type: "plan", text: plan, itemId,
      options: [{ id: "approve", label: "Start work", role: "allow" }, { id: "revise", label: "Keep planning", role: "deny" }],
    }, (response) => {
      if (response.type !== "plan") return { outcome: "cancelled" };
      show(response.optionId === "approve" ? "accepted" : "rejected");
      if (response.optionId === "approve") return { outcome: "approved" };
      return { outcome: "cancelled", ...(response.message?.trim() ? { feedback: response.message } : {}) };
    }, { outcome: "cancelled" });
  }

  protected agentNotification(method: string, params: Json, scope: Scope): void {
    const update = record(params.update);
    // A resumed session repeats these under the other name.
    if (method === "_x.ai/session_notification" || (this.replaying && method === "_x.ai/session/update")) {
      if (update.sessionUpdate === "subagent_spawned") return this.agentSpawned(update, scope);
      if (update.sessionUpdate === "subagent_finished") return this.agentFinished(update, number(record(params._meta).agentTimestampMs));
    }
    if (scope !== this.main) return;
    if (method === "_x.ai/task_backgrounded") {
      const task = filled(update.task_id);
      const call = filled(update.tool_call_id);
      if (task && call) this.tasks.set(task, call);
      return;
    }
    if (method !== "_x.ai/session_notification") return;
    switch (update.sessionUpdate) {
      case "background_tasks":
        for (const task of records(update.tasks)) {
          const call = this.tasks.get(text(task.task_id) ?? "");
          if (!call || task.status === "running") continue;
          const exitCode = number(task.exit_code);
          // Grok reports a command it was told to end as failed.
          const stopped = this.stopping.delete(call);
          this.leftRunningEnded(call, stopped ? "stopped" : task.status === "completed" ? (exitCode ? "error" : "done") : task.status === "failed" ? "error" : "stopped", stopped ? {} : { exitCode });
        }
        return;
      case "turn_completed":
        return this.wokenTurnEnded();
      case "auto_compact_started":
        if (this.working) this.compactItem("running");
        return;
      case "auto_compact_completed":
        if (this.working) this.compactItem("done", number(update.tokens_before), number(update.tokens_after));
        return;
      case "auto_compact_failed":
      case "auto_compact_cancelled":
        if (this.working) this.compactItem("error");
        return;
    }
  }

  async steer(input: ChatInput, clientId: string): Promise<void> {
    if (!this.working) throw new Error("Grok has already finished.");
    const blocks = this.promptBlocks({ ...input, files: undefined });
    const files = (input.files ?? []).map((file) => `\nAttached: ${file}`).join("");
    const message = blocks.filter((block) => block.type === "text").map((block) => block.text).join("") + files;
    await this.client.request("_x.ai/interject", {
      sessionId: this.sessionId, text: message, interjectionId: clientId,
      content: [{ type: "text", text: message }, ...blocks.filter((block) => block.type === "image")],
    });
    this.sentUser({ input, clientId }, this.turnId ?? "", true);
  }

  async compact(): Promise<void> {
    await this.asTurn(async () => {
      this.compactItem("running");
      await this.client.request("_x.ai/compact_conversation", { sessionId: this.sessionId }, COMPACT_TIMEOUT_MS);
    });
  }

  /** Grok counts prompts its own way, so the message is found by its words, from the newest back. */
  private async promptIndex(sessionId: string, userIndex: number): Promise<number> {
    const answer = await this.client.request("_x.ai/rewind/points", { sessionId });
    const points = records(answer.rewind_points ?? record(answer.result).rewind_points);
    const clean = (value: string) => value.replace(/\s+/g, " ").trim();
    let next = points.length - 1;
    for (let index = this.users.length - 1; index >= userIndex; index--) {
      const said = clean(this.users[index].text);
      for (let at = next; at >= 0; at--) {
        const preview = clean(text(points[at].prompt_preview) ?? "").replace(/(?:\.\.\.|\u2026)$/, "");
        const found = number(points[at].prompt_index);
        if (found === undefined || (preview ? !said.startsWith(preview) : said !== "")) continue;
        if (index === userIndex) return found;
        next = at - 1;
        break;
      }
    }
    throw new Error("Grok cannot go back to this message.");
  }

  private async rewindTo(sessionId: string, targetPromptIndex: number): Promise<void> {
    const answer = await this.client.request("_x.ai/rewind/execute", {
      sessionId, targetPromptIndex, force: true, mode: "conversation_only",
    });
    const outcome = "success" in answer ? answer : record(answer.result);
    if (outcome.success !== true) throw new Error(`Grok could not go back: ${filled(outcome.error) ?? "it gave no reason"}.`);
  }

  async rewind(itemId: string): Promise<ChatInput> {
    const index = this.userOf(itemId);
    if (index < 0) throw new Error("Grok no longer has this message.");
    await this.rewindTo(this.sessionId, await this.promptIndex(this.sessionId, index));
    const [user] = this.users.splice(index);
    return { text: user.text, ...(user.images ? { images: user.images } : {}), ...(user.files ? { files: user.files } : {}) };
  }

  async fork(itemId?: string): Promise<{ nativeSessionId: string }> {
    const { cwd } = this.context.request;
    const next = itemId === undefined ? -1 : this.nextTurnUser(itemId);
    const target = next < 0 ? null : await this.promptIndex(this.sessionId, next);
    const answer = await this.client.request("_x.ai/session/fork", { sourceSessionId: this.sessionId, sourceCwd: cwd, newCwd: cwd });
    const forked = filled(answer.newSessionId) ?? filled(record(answer.result).newSessionId);
    if (!forked) throw new Error("Grok did not branch the conversation.");
    if (target !== null) {
      await this.client.request("session/resume", { ...this.sessionParams(), sessionId: forked });
      await this.rewindTo(forked, target);
      await this.client.request("session/close", { sessionId: forked });
    }
    return { nativeSessionId: forked };
  }
}

export const grokDriver: ChatDriver = {
  runtime: "grok",
  async unsupported(binary, env) {
    const help = await agentOutput(await agentCommand(binary, ["agent", "--help"]), env);
    if (help === null) return "Studio could not start Grok.";
    return /^\s+stdio\b/m.test(help) && help.includes("--no-leader") ? null : "This version of Grok is too old for Chat. Update Grok, then try again.";
  },
  open(context: ChatDriverContext): Promise<ChatDriverSession> {
    return new GrokSession(context).start();
  },
};

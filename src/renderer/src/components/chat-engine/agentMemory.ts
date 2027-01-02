import {
  effortLabel, NO_CHAT_CAPABILITIES, type ChatCapabilities, type ChatCommand, type ChatEngineRuntime, type ChatModel, type ChatPermissionMode, type ChatSettings,
  type ChatSnapshot,
} from "@shared/chat-engine";
import {
  CLAUDE_PERMISSION_MODES, CODEX_PERMISSION_MODES, GROK_PERMISSION_MODES, PI_PERMISSION_MODES, claudeModelLabel, claudeStartMode,
} from "@shared/chat-permission-modes";
import { SESSION_SEARCH_AGENT_LABEL } from "@shared/session-search";
import { workerModelLabel } from "../../lib/worker-model-label";

// What each agent offered the last time it ran in Chat, so Home can show its
// models, modes and commands without starting it, and what the user chose
// there last.

export interface AgentMemory {
  cwd: string;
  models: ChatModel[];
  capabilities: ChatCapabilities;
  commands: ChatCommand[];
}

const KEY = "codara.chat.agent.";
const CHOSEN = "codara.home.chosen";
const MAX_COMMANDS = 300;

function read(key: string): unknown {
  try {
    return JSON.parse(window.localStorage.getItem(key) ?? "null");
  } catch {
    return null;
  }
}

function write(key: string, value: unknown): void {
  try {
    window.localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Full or blocked storage only costs the memory of it.
  }
}

export function rememberAgent({ runtime, cwd, models, capabilities, commands }: ChatSnapshot): void {
  if (!models.length) return;
  names.delete(runtime);
  write(KEY + runtime, {
    cwd, models, capabilities,
    commands: (commands ?? []).slice(0, MAX_COMMANDS).map((command) => ({
      ...command, ...(command.description ? { description: command.description.slice(0, 160) } : {}),
    })),
  } satisfies AgentMemory);
}

function recall(runtime: ChatEngineRuntime): AgentMemory | null {
  const saved = read(KEY + runtime) as Partial<AgentMemory> | null;
  if (!saved || !Array.isArray(saved.models) || !Array.isArray(saved.capabilities?.permissionModes)) return null;
  const models = saved.models.filter((model) => typeof model?.id === "string" && typeof model.label === "string" && Array.isArray(model.efforts))
    .map((model) => (runtime === "claude" ? { ...model, label: claudeModelLabel(model.label, model.description) } : model));
  const commands = (Array.isArray(saved.commands) ? saved.commands : []).filter((command) => typeof command?.name === "string");
  return { cwd: String(saved.cwd), models, commands, capabilities: { ...NO_CHAT_CAPABILITIES, ...saved.capabilities } };
}

// Kept, as the subagent list draws every second and what is saved can be long.
const names = new Map<ChatEngineRuntime, Map<string, string>>();

function modelName(runtime: ChatEngineRuntime, model: string): string {
  let known = names.get(runtime);
  if (!known) names.set(runtime, known = new Map(recall(runtime)?.models.map(({ id, label }) => [id, label])));
  const name = model.replace(/^.*\//, "");
  return known.get(model) ?? (/^(claude|gpt)-/i.test(name) ? workerModelLabel(name, name) : model);
}

/** "Claude Opus 5.6 · Medium": who does the work, with what is known of its model and effort. */
export function agentEngine(runtime: ChatEngineRuntime, model?: string | null, effort?: string): string {
  // A refused start may name an agent that does not exist.
  const agent = SESSION_SEARCH_AGENT_LABEL[runtime] ?? "Agent";
  const name = model && model !== "default" ? modelName(runtime, model) : "";
  // Some models carry the agent's own name.
  const engine = !name ? agent : name.toLowerCase().startsWith(agent.toLowerCase()) ? name : `${agent} ${name}`;
  return effort ? `${engine} · ${effortLabel(effort)}` : engine;
}

const MODES: Partial<Record<ChatEngineRuntime, ChatPermissionMode[]>> = {
  codex: CODEX_PERMISSION_MODES,
  grok: GROK_PERMISSION_MODES,
  pi: PI_PERMISSION_MODES,
};

/** As the chat will start (claude/session.ts). A model nothing has listed yet is taken to have Auto. */
function claudeModes(model: ChatModel | undefined, ownMode?: string): ChatPermissionMode[] {
  const auto = model?.autoMode !== false;
  const start = claudeStartMode(auto, ownMode);
  return CLAUDE_PERMISSION_MODES.filter((mode) => auto || mode.id !== "auto")
    .map((mode) => (mode.id === start ? { ...mode, isDefault: true } : mode));
}

/** The snapshot of a chat that has not started, for the composer's pickers. */
export function agentPreview(
  runtime: ChatEngineRuntime, cwd: string, settings: ChatSettings, listed: ChatModel[], ownMode?: string,
): ChatSnapshot {
  const known = recall(runtime);
  const models = known?.models.length ? known.models : listed;
  return {
    id: "", runtime, paneId: null, cwd, nativeSessionId: null, title: null, state: "idle", turnId: null,
    settings, models, usage: {}, items: [], requests: [], queue: [], earlier: false, seq: 0,
    // Another project's own commands are not this one's.
    ...(known ? { commands: known.commands.filter((command) => command.scope !== "project" || known.cwd === cwd) } : {}),
    capabilities: {
      ...(known?.capabilities ?? {
        ...NO_CHAT_CAPABILITIES, images: true, modelChange: models.length > 0, effortChange: models.some((model) => model.efforts.length > 0),
        permissionModes: MODES[runtime] ?? [],
      }),
      ...(runtime === "claude" ? {
        permissionModes: claudeModes(models.find((model) => (settings.model ? model.id === settings.model : model.isDefault)), ownMode),
      } : {}),
      // These act on a conversation, and there is none yet.
      files: true, steer: false, fork: false, rewind: false, compact: false,
    },
  };
}

const STARRED = "codara.chat.starred-models";

/** The models the user starred, by agent: they come first in the model menu. */
function starred(): Record<string, string[]> {
  const saved = read(STARRED);
  return saved && typeof saved === "object" ? saved as Record<string, string[]> : {};
}

export function starredModels(runtime: string): string[] {
  const ids = starred()[runtime];
  return Array.isArray(ids) ? ids : [];
}

export function starModel(runtime: string, model: string, on: boolean): string[] {
  const ids = [...starredModels(runtime).filter((id) => id !== model), ...(on ? [model] : [])];
  write(STARRED, { ...starred(), [runtime]: ids });
  return ids;
}

interface Chosen { agent?: string; settings: Record<string, ChatSettings> }

const DEFAULTS = "codara.chat.default-models";

/** What the user set new chats of an agent to start with. */
export type ModelDefault = Pick<ChatSettings, "model" | "effort" | "fastMode">;

function defaults(): Record<string, ModelDefault> {
  const saved = read(DEFAULTS);
  return saved && typeof saved === "object" ? saved as Record<string, ModelDefault> : {};
}

export function modelDefault(runtime: string): ModelDefault | null {
  const saved = defaults()[runtime];
  return typeof saved?.model === "string" ? saved : null;
}

export function setModelDefault(runtime: string, next: ModelDefault | null): void {
  const { [runtime]: _old, ...rest } = defaults();
  write(DEFAULTS, next ? { ...rest, [runtime]: next } : rest);
}

function lastChosen(): Chosen {
  const saved = read(CHOSEN) as Partial<Chosen> | null;
  return {
    ...(typeof saved?.agent === "string" ? { agent: saved.agent } : {}),
    settings: saved?.settings && typeof saved.settings === "object" ? saved.settings : {},
  };
}

/** What the next chat of each agent starts with: the last choices, with the user's default model over them. */
export function chosenAgent(): Chosen {
  const chosen = lastChosen();
  const settings = { ...chosen.settings };
  for (const agent of Object.keys(defaults())) {
    const usual = modelDefault(agent);
    if (!usual) continue;
    // The default is a whole: an effort or speed chosen since for another model is not part of it.
    const { model: _model, effort: _effort, fastMode: _fast, ...rest } = settings[agent] ?? {};
    settings[agent] = { ...rest, ...usual };
  }
  return { ...chosen, settings };
}

/** A choice made in a chat is what the next chat of this agent starts with. Plan is for one task. */
export function rememberChosenSettings(agent: ChatEngineRuntime, next: ChatSettings): void {
  const { permissionMode, ...rest } = next;
  const kept = permissionMode && permissionMode !== "plan" ? { ...rest, permissionMode } : rest;
  if (!Object.keys(kept).length) return;
  const chosen = lastChosen();
  write(CHOSEN, { ...chosen, settings: { ...chosen.settings, [agent]: { ...chosen.settings[agent], ...kept } } } satisfies Chosen);
}

export function rememberChosenAgent(agent: ChatEngineRuntime, settings: ChatSettings): void {
  write(CHOSEN, { agent, settings: { ...lastChosen().settings, [agent]: settings } } satisfies Chosen);
}

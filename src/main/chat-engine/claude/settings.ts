// Limit windows and the credit rule follow T3 Code
// (apps/server/src/orchestration-v2/Adapters/ClaudeAdapter.ts), MIT, (c) T3 Tools Inc.
import type { ModelInfo, PermissionMode, SDKRateLimitInfo, SlashCommand } from "@anthropic-ai/claude-agent-sdk";
import type { ChatCommand, ChatLimit, ChatModel, ChatPermissionMode, ChatUsage } from "@shared/chat-engine";

const EFFORTS: Record<string, string> = { low: "Low", medium: "Medium", high: "High", xhigh: "Extra high", max: "Max" };

export function toModels(models: ModelInfo[]): ChatModel[] {
  return models.map((model) => ({
    id: model.value, label: model.displayName, images: true,
    ...(model.description ? { description: model.description } : {}),
    efforts: (model.supportsEffort ? model.supportedEffortLevels ?? [] : []).map((id) => ({ id, label: EFFORTS[id] ?? id })),
    ...(model.supportsFastMode ? { fastMode: true } : {}),
    ...(model.value === "default" ? { isDefault: true } : {}),
  }));
}

/** Claude reports the model it runs; the list may offer it under one or more aliases, `chosen` among them. */
export function modelId(models: ModelInfo[], running: string, chosen?: string): string {
  const same = models.filter((model) => model.value === running || model.resolvedModel === running);
  return (same.find((model) => model.value === chosen) ?? same.find((model) => model.value === "default") ?? same[0])?.value ?? running;
}

const MODES: Record<PermissionMode, ChatPermissionMode> = {
  default: { id: "default", label: "Ask first", description: "Asks before it changes files or runs commands." },
  acceptEdits: { id: "acceptEdits", label: "Accept edits", description: "Changes files without asking. Still asks before most commands." },
  plan: { id: "plan", label: "Plan", description: "Reads and plans. Changes nothing until you approve the plan." },
  auto: { id: "auto", label: "Auto", description: "Claude checks each action itself and asks only when one looks risky." },
  dontAsk: { id: "dontAsk", label: "Don't ask", description: "Refuses whatever your settings do not already allow." },
  bypassPermissions: { id: "bypassPermissions", label: "Bypass permissions", description: "Does everything without asking.", dangerous: true },
};

export const isPermissionMode = (id: string): id is PermissionMode => Object.hasOwn(MODES, id);

/** `usual` is the mode the user's own settings start with, when it is known. */
export function permissionModes(model: ModelInfo | undefined, usual?: string): ChatPermissionMode[] {
  return Object.values(MODES).filter((mode) => mode.id !== "auto" || model?.supportsAutoMode === true)
    .map((mode) => (mode.id === usual ? { ...mode, isDefault: true } : mode));
}

function scope(command: SlashCommand & { source?: unknown }): Pick<ChatCommand, "scope"> {
  if (command.builtin) return { scope: "system" };
  return command.source === "project" || command.source === "user" ? { scope: command.source } : {};
}

/** `terminalOnly` commands draw on a terminal, which Chat does not have. */
export function toCommands(commands: SlashCommand[], skills: ReadonlySet<string>, terminalOnly: ReadonlySet<string>): ChatCommand[] {
  return commands.filter(({ name }) => !terminalOnly.has(name) && !name.startsWith("__")).map((command) => ({
    name: command.name, kind: skills.has(command.name) ? "skill" : "command", ...scope(command),
    ...(command.description ? { description: command.description } : {}), ...(command.argumentHint ? { hint: command.argumentHint } : {}),
  }));
}

// ---- Limits ----------------------------------------------------------------

const WINDOWS: Record<string, string> = {
  five_hour: "5-hour limit", seven_day: "Weekly limit", seven_day_opus: "Weekly Opus limit", seven_day_sonnet: "Weekly Sonnet limit",
  seven_day_overage_included: "Weekly model limit", overage: "Extra usage",
};

const resetTime = (seconds: unknown) => (typeof seconds === "number" && seconds > 0 && seconds < 8.64e12 ? { resetsAt: seconds * 1000 } : {});

export type Limits = NonNullable<ChatUsage["limits"]>;

export function limitUsage(info: SDKRateLimitInfo): Limits[number] | null {
  const label = WINDOWS[info.rateLimitType ?? ""];
  if (!label || typeof info.utilization !== "number") return null;
  return { label, usedPercent: Math.round(info.utilization * 100), ...resetTime(info.resetsAt) };
}

/** The limit that stopped Claude, or null when waiting would not help. */
export function reachedLimit(info: Partial<SDKRateLimitInfo> | undefined): ChatLimit | null {
  if (info?.status !== "rejected" || info.errorCode === "credits_required") return null;
  if (info.rateLimitType === "overage" && info.overageDisabledReason) return null;
  return { label: WINDOWS[info.rateLimitType ?? ""] ?? "Usage limit", ...resetTime(info.resetsAt) };
}

/** The plan's own numbers, as `/usage` shows them. */
export function planLimits(limits: Record<string, unknown> | null | undefined): Limits {
  return Object.entries(WINDOWS).flatMap(([key, label]) => {
    const window = limits?.[key] as { utilization?: number | null; resets_at?: string | null } | null | undefined;
    if (typeof window?.utilization !== "number") return [];
    const at = Date.parse(window.resets_at ?? "");
    return [{ label, usedPercent: Math.round(window.utilization), ...(Number.isFinite(at) ? { resetsAt: at } : {}) }];
  });
}

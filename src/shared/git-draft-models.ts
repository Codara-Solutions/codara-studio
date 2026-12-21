import { validSessionModel } from "./agent-sessions";

export const GIT_AGENTS = {
  codex: "Codex",
  claude: "Claude Code",
  antigravity: "Antigravity",
} as const;
export type GitAgent = keyof typeof GIT_AGENTS;
export interface GitDraftModel {
  runtime: GitAgent;
  id?: string;
  label: string;
}

export function gitModelKey({ runtime, id }: GitDraftModel): string {
  return id ? runtime + ":" + id : runtime;
}

export function normalizeGitSelection(raw: unknown): string {
  const value = typeof raw === "string" ? raw.trim() : "";
  for (const runtime of Object.keys(GIT_AGENTS) as GitAgent[]) {
    if (value === runtime || (value.startsWith(runtime + ":") &&
        validSessionModel(runtime, value.slice(runtime.length + 1)))) return value;
  }
  // Old settings stored bare ids. Keep the family so upgrades follow the
  // account's newest version until the user pins an exact model.
  if (/^(claude-|gpt-)[\w.-]+$/.test(value) && value.length <= 128) return value;
  // OpenRouter and Grok were explicit choices with no subscription route now.
  // Keeping them matches no model, so drafts stay local instead of moving the
  // diff to a provider the user never picked.
  if (value === "openrouter" || (/^grok-[\w.-]+$/.test(value) && value.length <= 128)) return value;
  return "auto";
}

export function resolveGitModel(selection: string, models: GitDraftModel[]): GitDraftModel | undefined {
  const value = normalizeGitSelection(selection);
  const preferred = (runtime: GitAgent, tier: RegExp) =>
    models.find(row => row.runtime === runtime && row.id && tier.test(row.id)) ??
    models.find(row => row.runtime === runtime && !row.id);
  if (value === "auto") {
    return preferred("codex", /-(luna|mini)$/i) ?? preferred("claude", /^claude-haiku-/i) ??
      preferred("antigravity", /flash/i);
  }
  const family = /^(claude-\w+)-/.exec(value)?.[1];
  if (family) return preferred("claude", new RegExp("^" + family + "-"));
  if (value.startsWith("gpt-")) {
    const tier = /-(\w+)$/.exec(value)?.[1];
    return preferred("codex", tier ? new RegExp("-" + tier + "$") : /^gpt-[\d.]+$/);
  }
  // Never send the diff to a different provider when a pin disappears.
  return models.find(row => gitModelKey(row) === value);
}

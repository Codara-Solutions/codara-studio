import {
  AGENT_FAMILIES,
  familyForModelId,
  subscriptionForModelId,
  type PiSubscriptionProvider,
} from "./agent-families";
import { CODEX_MODEL_CATALOG } from "./model-catalog";
import type {
  AgentEffortLevel,
  ChatBackendKind,
  ChatMode,
  PiCatalogModel,
} from "./types";

// Per-model option used in the model picker. Each row is either a "real" id
// the backend understands directly (e.g. "claude-opus-5", "gpt-5.6-sol") or a
// virtual id with the `:1m` suffix that the composer decomposes into the
// base model id plus chat1mContext=true on pick. The backend never sees a
// `:1m` id.
export interface ChatModelOption {
  id: string;
  label: string;
  backend: ChatBackendKind;
  effortLevels?: AgentEffortLevel[];
  isOneMillion?: boolean;
  /** Deliberate sort position within a group; see MODEL_RANK / TIER_RANK. */
  rank?: number;
}

export interface ChatBackendGroup {
  /**
   * Unique per rendered group. Distinct from `backend` because Cora now runs
   * only on Pi, and that single backend is split into two groups by vendor, so
   * `backend` is no longer unique across the list.
   */
  key: string;
  backend: ChatBackendKind;
  /**
   * The harness heading, rendered ONCE above every consecutive group that
   * shares it. All rows run on Pi, so this reads "Cora · Pi" for the whole
   * menu and `label` below only says which vendor the model comes from.
   * Without this split the vendor names looked like separate backends.
   */
  section: string;
  /** The vendor the models come from, e.g. "OpenAI" or "Anthropic". */
  label: string;
  models: ChatModelOption[];
}

const ONEM_SUFFIX = ":1m" as const;

/** Every row runs on Pi, so the whole menu sits under one harness heading. */
const PI_SECTION = "Cora · Pi";

// Master effort list, the fallback for any model that doesn't pin a
// narrower set of its own.
export const ALL_EFFORTS: AgentEffortLevel[] = [
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
];

// Curated rows. PI_MODELS seeds the picker and is merged with whatever the
// live catalog reports.
const PI_MODELS: ChatModelOption[] = [
  ...CODEX_MODEL_CATALOG.map(({ id, label, effortLevels }): ChatModelOption => ({
    id,
    label,
    backend: "pi",
    effortLevels,
  })),
  // Curated so the picker offers GPT-6.2 even before (or without) the live
  // catalog, which Pi's bundled data before 1.6 predates. Efforts are the ones
  // OpenAI's Codex model list serves for both (low to max; Studio has no
  // "ultra"), and the API rejects "none":
  // https://developers.openai.com/api/docs/guides/reasoning
  {
    id: "gpt-6.2-sol",
    label: "GPT-6.2 Sol",
    backend: "pi",
    effortLevels: ["low", "medium", "high", "xhigh", "max"],
  },
  {
    id: "gpt-6.2-astra",
    label: "GPT-6.2 Astra",
    backend: "pi",
    effortLevels: ["low", "medium", "high", "xhigh", "max"],
  },
  {
    id: "claude-fable-5",
    label: "Claude Fable 5",
    backend: "pi",
    effortLevels: ["low", "medium", "high", "xhigh", "max"],
  },
  // Curated so a Claude-only user has an affordable default before the live
  // catalog lands (and offline): with Fable alone, the spend guard in
  // defaultChatModel had nothing to choose but the premium tier.
  {
    id: "claude-opus-5",
    label: "Claude Opus 5",
    backend: "pi",
    effortLevels: ["low", "medium", "high", "xhigh", "max"],
  },
  {
    id: "claude-sonnet-5",
    label: "Claude Sonnet 5",
    backend: "pi",
    effortLevels: ["low", "medium", "high", "xhigh", "max"],
  },
  {
    id: "grok-4.6",
    label: "Grok 4.6",
    backend: "pi",
    effortLevels: ["low", "medium", "high"],
  },
];

// ── Ordering ────────────────────────────────────────────────────────────────
//
// Rows render as a bare name: no blurb, no tier card. Order is the only signal
// the list gives, which makes it the thing worth getting right, so it is a
// deliberate rank rather than whatever sequence Pi's API happened to emit.
// Ranking on this table (not on arrival order) is also what keeps the list
// stable between catalog refreshes.
//
// Models discovered from the live catalog have no curated row at all, so the
// match is on the BASE id (version digits and any `:1m` suffix already
// stripped) and anything unrecognized sorts last, a model that shipped after
// this build is still selectable, just not promoted above the known lineup.

// Premium sits at the TOP of its vendor group: Fable is the strongest Claude
// model, so it leads the Anthropic list.
//
// This ordering used to double as the safeguard that a fresh chat never opens
// on the premium tier, by ranking premium dead last. That was always a fragile
// way to express it, because the ordering also has to serve presentation. The
// guarantee now lives in defaultChatModel() as an explicit rule, which is both
// stronger (it holds no matter how these ranks are tuned, and no matter which
// group ends up first) and honest about being a spend guard rather than taste.
const TIER_RANK = {
  latest: 0,
  recommended: 1,
  premium: 2,
  flagship: 3,
  balanced: 4,
  fast: 5,
  unknown: 6,
} as const;

// Every GPT-6 Sol and Astra is "latest"; sortByRank orders them newest
// generation first, then Sol before Astra as in Codex's own model list.
const MODEL_RANK: Array<{ match: RegExp; rank: number }> = [
  { match: /^gpt-6(\.\d+)?-(sol|astra)$/i, rank: TIER_RANK.latest },
  { match: /^gpt-5\.6-sol$/i, rank: TIER_RANK.recommended },
  { match: /fable/i, rank: TIER_RANK.premium },
  { match: /opus/i, rank: TIER_RANK.flagship },
  { match: /^grok-4\.6/i, rank: TIER_RANK.flagship },
  { match: /^grok-4\.5/i, rank: TIER_RANK.flagship },
  { match: /^grok-build/i, rank: TIER_RANK.balanced },
  { match: /^grok-/i, rank: TIER_RANK.balanced },
  { match: /^gpt-5\.6-terra$/i, rank: TIER_RANK.balanced },
  { match: /sonnet/i, rank: TIER_RANK.balanced },
  { match: /^gpt-5\.6-luna$/i, rank: TIER_RANK.fast },
  { match: /haiku/i, rank: TIER_RANK.fast },
];

function modelRankFor(id: string): number {
  const base = decomposeModelId(id).baseId;
  return MODEL_RANK.find(({ match }) => match.test(base))?.rank ?? TIER_RANK.unknown;
}

/** Give a row its sort position if it does not already pin one. */
function withModelRank(option: ChatModelOption): ChatModelOption {
  return { ...option, rank: option.rank ?? modelRankFor(option.id) };
}

export const DEFAULT_CHAT_BACKEND: ChatBackendKind = "pi";
export const DEFAULT_CHAT_MODEL = "gpt-5.6-sol";
export const DEFAULT_CHAT_MODE: ChatMode = "auto";
export const DEFAULT_CHAT_EFFORT: AgentEffortLevel = "medium";

export const EFFORT_LABELS: Record<AgentEffortLevel, string> = {
  minimal: "Minimal",
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "xHigh",
  max: "Max",
};

const EFFORT_ORDER: AgentEffortLevel[] = [
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
];

export function nextEffort(
  current: AgentEffortLevel | undefined,
  allowed: AgentEffortLevel[],
): AgentEffortLevel {
  if (allowed.length === 0) return current ?? "medium";
  const idx = current ? allowed.indexOf(current) : -1;
  return allowed[(idx + 1) % allowed.length];
}

export function clampEffort(
  current: AgentEffortLevel | undefined,
  allowed: AgentEffortLevel[],
): AgentEffortLevel | undefined {
  if (allowed.length === 0) return undefined;
  if (current && allowed.includes(current)) return current;
  const target = current ? EFFORT_ORDER.indexOf(current) : EFFORT_ORDER.indexOf("medium");
  let best = allowed[0];
  let bestDist = Infinity;
  for (const lvl of allowed) {
    const d = Math.abs(EFFORT_ORDER.indexOf(lvl) - target);
    if (d < bestDist) {
      bestDist = d;
      best = lvl;
    }
  }
  return best;
}

// Build the visible groups for the model dropdown. Cora runs on one Pi harness
// for both subscription providers and the user's verified OpenRouter models.
export function buildVisibleGroups({
  piCatalog = [],
  openRouterModels = [],
  allGenerations = false,
}: {
  /** Models Pi reports as usable by the connected subscriptions right now.
   * Merged under the curated rows so a model released after this build is
   * selectable without a code change. */
  piCatalog?: PiCatalogModel[];
  /** User-verified OpenRouter favorites from Settings. */
  openRouterModels?: string[];
  /** Every model the subscriptions serve, not only the current lineup
   * (the picker's Edit list, where the user chooses what to show). */
  allGenerations?: boolean;
}): ChatBackendGroup[] {
  const groups: ChatBackendGroup[] = [];
  // Pi is bundled and version-pinned with Studio. OAuth readiness is checked
  // at launch so the picker can expose the experimental backend without
  // pretending it is one of the native worker CLIs.
  // Pi spans both providers, so each side is trimmed against its own rule and
  // the survivors are then re-read in the ORIGINAL row order. Concatenating the
  // two filtered lists instead would reorder the group before its deliberate
  // presentation sort.
  const piMerged = mergePiModels(PI_MODELS, piCatalog);
  const modelsFor = (family: "claude" | "codex" | "grok") => {
    const all = piMerged.filter((model) => familyForModelId(decomposeModelId(model.id).baseId) === family);
    return allGenerations
      ? all
      : keepCurrentGeneration(all, family === "codex" ? "openai" : family === "claude" ? "anthropic" : "xai");
  };
  // Split by model family rather than listing one flat model collection.
  // OpenAI leads the picker while the default is resolved independently.
  groups.push({
    key: "pi-openai",
    backend: "pi",
    section: PI_SECTION,
    label: AGENT_FAMILIES.codex.vendorLabel,
    models: sortByRank(modelsFor("codex")),
  });
  groups.push({
    key: "pi-anthropic",
    backend: "pi",
    section: PI_SECTION,
    label: AGENT_FAMILIES.claude.vendorLabel,
    models: sortByRank(modelsFor("claude")),
  });
  groups.push({
    key: "pi-xai",
    backend: "pi",
    section: PI_SECTION,
    label: AGENT_FAMILIES.grok.vendorLabel,
    models: sortByRank(modelsFor("grok")),
  });
  const openRouterRows = [...new Set(openRouterModels.map((id) => id.trim()).filter(Boolean))]
    .map((id) => withModelRank({
      id,
      label: id,
      backend: "pi" as const,
    }));
  if (openRouterRows.length > 0) {
    groups.push({
      key: "pi-openrouter",
      backend: "pi",
      section: "OpenRouter API",
      label: "OpenRouter",
      models: sortByRank(openRouterRows),
    });
  }
  return groups;
}

/**
 * Union Pi's live catalog under the curated Pi rows.
 *
 * Curated rows win on presentation and ordering — they carry the labels,
 * badges, descriptions and hand-tuned effort ladders — so they stay exactly
 * where they are. Anything Pi reports that isn't already covered is appended
 * as a plain row using the vendor's own name. That is the whole point: the day
 * a new model ships, it is selectable, and a nicer curated entry can follow
 * later without blocking the user in the meantime.
 *
 * Dynamic rows deliberately do NOT pin effortLevels: they fall through to
 * effortsFor()'s ALL_EFFORTS, matching findOptionInCatalog (which only knows
 * the static rows and so also yields ALL_EFFORTS for a selected dynamic model).
 * Pi passes an unmapped level through to the provider rather than rejecting
 * it, so over-offering a level is harmless — whereas deriving a narrowed
 * ladder here silently escalated a picked effort (e.g. "high" → "xhigh" on
 * claude-opus-5, whose thinking map only lists xhigh/max).
 */
function mergeCatalogModels(
  curated: ChatModelOption[],
  catalog: PiCatalogModel[],
  provider: PiCatalogModel["provider"] | null,
  backend: ChatBackendKind,
): ChatModelOption[] {
  const scoped = provider === null ? catalog : catalog.filter((m) => m.provider === provider);
  if (scoped.length === 0) return curated;
  // Compare on the base id so a curated `:1m` row still suppresses the plain
  // dynamic row for the same underlying model.
  const covered = new Set(curated.map((option) => decomposeModelId(option.id).baseId));
  const extras: ChatModelOption[] = [];
  for (const model of scoped) {
    if (covered.has(model.id)) continue;
    covered.add(model.id);
    // A discovered model arrives with only these three fields, so it has no
    // sort position of its own; withModelRank gives it a deterministic one.
    extras.push(withModelRank({ id: model.id, label: model.label, backend }));
  }
  return extras.length > 0 ? [...curated, ...extras] : curated;
}

/**
 * Order a group deliberately instead of inheriting whatever order the vendor
 * catalog happened to emit. Rank comes from MODEL_RANK, so the latest model
 * leads its vendor group and the rest descend by capability. Ties break on
 * the OpenAI generation, newest first (by label, "GPT-6 Astra" would sort
 * above "GPT-6.2 Astra"), then Sol before Astra, then on label so the list
 * cannot reshuffle between refreshes.
 */
function sortByRank(models: ChatModelOption[]): ChatModelOption[] {
  return [...models].sort((a, b) => {
    const rankA = a.rank ?? modelRankFor(a.id);
    const rankB = b.rank ?? modelRankFor(b.id);
    if (rankA !== rankB) return rankA - rankB;
    const baseA = decomposeModelId(a.id).baseId;
    const baseB = decomposeModelId(b.id).baseId;
    const generationA = codexGeneration(baseA);
    const generationB = codexGeneration(baseB);
    if (generationA && generationB) {
      const newer = compareVersions(generationB, generationA);
      if (newer !== 0) return newer;
      const family = codexFamilyOrder(baseA) - codexFamilyOrder(baseB);
      if (family !== 0) return family;
    }
    return a.label.localeCompare(b.label);
  });
}

const CODEX_FAMILY_ORDER = ["sol", "astra", "terra", "luna"];

function codexFamilyOrder(baseId: string): number {
  const index = CODEX_FAMILY_ORDER.findIndex((family) => baseId.toLowerCase().endsWith(`-${family}`));
  return index < 0 ? CODEX_FAMILY_ORDER.length : index;
}

/** The Pi group spans both providers, so it takes the catalog unscoped. */
function mergePiModels(
  curated: ChatModelOption[],
  catalog: PiCatalogModel[],
): ChatModelOption[] {
  return mergeCatalogModels(curated, catalog, null, "pi");
}

// ---------------------------------------------------------------------------
// Current-generation filter
//
// The live catalog carries every model a provider still serves, including long
// superseded ones (gpt-5.3-codex-spark, claude-opus-4-1). The picker should
// offer the current lineup only. This is expressed as a RULE rather than a list
// of ids, so newly discovered models appear without a picker update.
//
// The two providers need different rules because they version differently:
//   * OpenAI keeps the supported variants from the shared catalog alongside
//     the two newest live generations. Discovering Astra does not retire Sol,
//     Terra, or Luna; those remain supported elsewhere in the app too. Two,
//     so a release (6.2) does not take away the generation a user picked
//     yesterday (6.1) or reset a saved pick of it.
//   * Anthropic ships tiers on independent cadences (Sonnet 5 alongside Opus
//     4.8), so keep the newest release of each tier instead. Anchoring to a
//     single highest version would delete a whole tier the moment one tier
//     moved ahead — including offline, where the curated rows are all we have.
// ---------------------------------------------------------------------------

/** OpenAI generations the default lineup shows, newest first. */
const CURRENT_OPENAI_GENERATIONS = 2;

/** Small/cheap tiers Cora does not offer as a chat model. */
const MINOR_TIER_PATTERN = /haiku|mini|spark/i;

/** Numeric version embedded in a model id, most significant first. */
function versionOf(id: string): number[] {
  const numbers = id.match(/\d+/g);
  return numbers ? numbers.map(Number) : [];
}

function compareVersions(a: number[], b: number[]): number {
  for (let i = 0; i < Math.max(a.length, b.length); i += 1) {
    const diff = (a[i] ?? -1) - (b[i] ?? -1);
    if (diff !== 0) return diff;
  }
  return 0;
}

/** Anthropic tier: the word between "claude-" and the version ("opus", "sonnet"). */
function claudeTier(baseId: string): string | null {
  const match = /^claude-([a-z]+)/i.exec(baseId);
  return match ? match[1].toLowerCase() : null;
}

/** OpenAI generation: the leading major.minor ("gpt-5.6-sol" -> [5, 6]). */
function codexGeneration(baseId: string): number[] | null {
  const match = /^gpt-(\d+)(?:\.(\d+))?/i.exec(baseId);
  if (!match) return null;
  return match[2] === undefined ? [Number(match[1])] : [Number(match[1]), Number(match[2])];
}

/**
 * Reduce a group to the current lineup. Anything whose id does not parse is
 * KEPT — an unrecognized id is far more likely to be a brand-new naming scheme
 * than something stale, and silently hiding a just-released model is exactly
 * the failure this whole mechanism exists to prevent.
 */
function keepCurrentGeneration(
  models: ChatModelOption[],
  provider: "anthropic" | "openai" | "xai",
): ChatModelOption[] {
  if (models.length === 0) return models;
  if (provider === "xai") {
    return models.filter(
      (model) => decomposeModelId(model.id).baseId.toLowerCase() === "grok-4.6",
    );
  }

  if (provider === "openai") {
    const generations: number[][] = [];
    for (const model of models) {
      const generation = codexGeneration(decomposeModelId(model.id).baseId);
      if (generation && !generations.some((seen) => compareVersions(seen, generation) === 0)) {
        generations.push(generation);
      }
    }
    if (generations.length === 0) return models;
    const current = generations.sort((a, b) => compareVersions(b, a)).slice(0, CURRENT_OPENAI_GENERATIONS);
    return models.filter((model) => {
      const baseId = decomposeModelId(model.id).baseId;
      if (MINOR_TIER_PATTERN.test(baseId)) return false;
      if (CODEX_MODEL_CATALOG.some((entry) => entry.id === baseId)) return true;
      const generation = codexGeneration(baseId);
      return generation === null || current.some((kept) => compareVersions(generation, kept) === 0);
    });
  }

  // Anthropic: newest release per tier.
  const newestByTier = new Map<string, number[]>();
  for (const model of models) {
    const baseId = decomposeModelId(model.id).baseId;
    const tier = claudeTier(baseId);
    if (!tier || MINOR_TIER_PATTERN.test(baseId)) continue;
    const version = versionOf(baseId);
    const best = newestByTier.get(tier);
    if (!best || compareVersions(version, best) > 0) newestByTier.set(tier, version);
  }
  const survives = (model: ChatModelOption): boolean => {
    const baseId = decomposeModelId(model.id).baseId;
    if (MINOR_TIER_PATTERN.test(baseId)) return false;
    const tier = claudeTier(baseId);
    if (!tier) return true;
    const best = newestByTier.get(tier);
    return !best || compareVersions(versionOf(baseId), best) === 0;
  };

  // Order matters beyond tidiness: the first row of the Claude group is the
  // default chat model. A superseded row is therefore REPLACED IN PLACE by its
  // successor rather than dropped — otherwise retiring Opus 4.8 would silently
  // promote whatever sat below it (Sonnet) to the default, and strand the new
  // Opus at the bottom of the list.
  const ordered: ChatModelOption[] = [];
  const placed = new Set<string>();
  for (const model of models) {
    if (survives(model)) {
      if (!placed.has(model.id)) {
        placed.add(model.id);
        ordered.push(model);
      }
      continue;
    }
    const tier = claudeTier(decomposeModelId(model.id).baseId);
    if (!tier) continue;
    const successor = models.find(
      (candidate) =>
        !placed.has(candidate.id) &&
        survives(candidate) &&
        claudeTier(decomposeModelId(candidate.id).baseId) === tier,
    );
    if (successor) {
      placed.add(successor.id);
      ordered.push(successor);
    }
  }
  return ordered;
}

// isAvailable / labelFor lived here to gate and name the Claude Code and Codex
// CLI groups from runtime diagnostics. Cora runs only on Pi now, so there is no
// runtime to gate: the groups are model families, not harnesses.

// Decompose a virtual model id into the real backend id + the chat1mContext
// flag. The composer calls this when the picker fires onPick so the existing
// backend payload (chatModel, chat1mContext) is preserved unchanged.
export function decomposeModelId(id: string): {
  baseId: string;
  oneMillion: boolean;
} {
  if (id.endsWith(ONEM_SUFFIX)) {
    return { baseId: id.slice(0, -ONEM_SUFFIX.length), oneMillion: true };
  }
  return { baseId: id, oneMillion: false };
}

// Inverse of decompose. Used to figure out which dropdown row to highlight
// given the run's current (chatModel, chat1mContext) state.
export function composeModelId(baseId: string, oneMillion: boolean): string {
  return oneMillion ? `${baseId}${ONEM_SUFFIX}` : baseId;
}

/** Rows the picker must never auto-select on the user's behalf. */
function isPremiumTier(option: ChatModelOption): boolean {
  return modelRankFor(option.id) === TIER_RANK.premium;
}

/**
 * The model a brand-new chat opens on.
 *
 * The rule this enforces: never the premium tier. Premium is materially more
 * expensive, so it is something the user opts into, never something a fresh
 * chat lands on because it happened to sort first or because it was the only
 * row in the leading group. Previously this was implied by ranking premium
 * last, which broke the moment the ordering was tuned for presentation.
 *
 * Prefers the configured default even when a newer model leads the picker.
 * When that row is unavailable, scans groups for the first non-premium row.
 * Falls back to the first row only when every available model is premium.
 *
 * `usableProviders`, when given, narrows every step to models whose
 * subscription is connected: a Claude-only user must not open on Sol and fail
 * at launch. Rows with no subscription (OpenRouter) count as usable. When the
 * narrowing leaves nothing (no account at all), the unfiltered rule applies,
 * and undefined keeps it outright, so callers that do not know account state
 * (the phone projection) are unchanged.
 */
export function defaultChatModel(
  groups: ChatBackendGroup[],
  usableProviders?: ReadonlySet<PiSubscriptionProvider>,
): ChatModelOption | null {
  if (usableProviders) {
    const usable = (model: ChatModelOption): boolean => {
      const provider = subscriptionForModelId(decomposeModelId(model.id).baseId);
      return provider === null || usableProviders.has(provider);
    };
    const narrowed = groups
      .map((group) => ({ ...group, models: group.models.filter(usable) }))
      .filter((group) => group.models.length > 0);
    if (narrowed.length > 0) return defaultChatModel(narrowed);
  }
  for (const group of groups) {
    const configuredDefault = group.models.find(
      (model) => decomposeModelId(model.id).baseId === DEFAULT_CHAT_MODEL,
    );
    if (configuredDefault) return configuredDefault;
  }
  for (const group of groups) {
    const affordable = group.models.find((model) => !isPremiumTier(model));
    if (affordable) return affordable;
  }
  return groups.find((group) => group.models.length > 0)?.models[0] ?? null;
}

/** Use a saved explicit choice only while the current picker still offers it. */
export function resolvePreferredChatModel(
  groups: ChatBackendGroup[],
  preferredModel: string | undefined,
  usableProviders?: ReadonlySet<PiSubscriptionProvider>,
): ChatModelOption | null {
  // An explicit saved pick wins even over account state: the user chose it,
  // and a failed launch then explains itself with a connect action.
  if (preferredModel) {
    for (const group of groups) {
      const preferred = group.models.find(
        (model) => decomposeModelId(model.id).baseId === preferredModel,
      );
      if (preferred) return preferred;
    }
  }
  return defaultChatModel(groups, usableProviders);
}

/** The subscription a picker row needs, or null when it needs none. */
export function subscriptionForChatModel(model: ChatModelOption): PiSubscriptionProvider | null {
  return subscriptionForModelId(decomposeModelId(model.id).baseId);
}

// The effort cycle for a model: its pinned list when it has one, otherwise
// the full ladder (curated rows pin; models discovered from the live catalog
// don't, and Pi passes an unmapped level straight through to the provider).
export function effortsFor(option: ChatModelOption | null): AgentEffortLevel[] {
  if (!option) return ALL_EFFORTS;
  if (option.effortLevels && option.effortLevels.length > 0) return option.effortLevels;
  return ALL_EFFORTS;
}

// Find a model in the STATIC catalog, ignoring availability. Used by the
// composer to derive effort levels for the current selection. A model
// discovered from the live catalog has no curated row, so this returns null
// for it; the caller should treat that as "use ALL_EFFORTS".
export function findOptionInCatalog(
  backend: ChatBackendKind,
  modelId: string,
  oneMillion: boolean,
): ChatModelOption | null {
  if (backend !== "pi") return null;
  const compoundId = composeModelId(modelId, oneMillion);
  return PI_MODELS.find((m) => m.id === compoundId) ?? null;
}

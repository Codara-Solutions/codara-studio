// USD per million text tokens, checked 2026-12-21. Usage estimates the
// standard API equivalent when the transcript has no reported cost. Use the
// shortest cache retention where the transcript doesn't distinguish it.
// Prices stay offline, including the fallback to the shipped Pi catalog.

import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type { WorkerRuntime } from "@shared/types";
import type { UsagePriceRate, UsageProviderKind, UsageTokenTotals } from "@shared/usage-analytics";

export interface ModelPrice {
  /** USD per 1M input tokens (the prompt). */
  input: number;
  /** USD per 1M output tokens (the completion). */
  output: number;
  /**
   * USD per 1M cache-read input tokens. Optional — only meaningful for models
   * that report a separate cached-prompt rate (Anthropic Sonnet/Opus/Haiku do;
   * many open-weights models don't bill caching separately). When omitted we
   * fall back to billing cached reads at the normal `input` rate.
   */
  cacheRead?: number;
  /**
   * USD per 1M cache-WRITE input tokens (billed separately by some models);
   * when omitted, cache-creation tokens are billed at the plain `input` rate.
   */
  cacheWrite?: number;
}

// NEAR AI uses namespaced model IDs. Pi and OMP can also include the route.
// https://near.ai/pricing
// https://near.ai/models/deepseek-ai/DeepSeek-V4.1-Flash-1214-abliterated
// https://near.ai/models/moonshotai/kimi-k3.1-pro-abliterated
const NEAR_AI_PRICES: Record<string, ModelPrice> = {
  "deepseek-ai/deepseek-v4.1-flash-1214-abliterated": { input: 0.3, output: 1.2, cacheRead: 0.006 },
  "moonshotai/kimi-k3.1-pro-abliterated": { input: 2, output: 10, cacheRead: 0.2 },
};

// Standard base rates. Long-context prices apply per request in the Usage scan.
export const MODEL_PRICES: Record<string, ModelPrice> = {
  ...NEAR_AI_PRICES,
  ...Object.fromEntries(Object.entries(NEAR_AI_PRICES).map(([id, price]) => [`nearai/${id}`, price])),

  // https://platform.claude.com/docs/en/about-claude/pricing
  // Five-minute writes. Cache reads differ even within one generation.
  "anthropic/claude-opus-5-6": { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 },
  "anthropic/claude-opus-5-5": { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 },
  "anthropic/claude-opus-5": { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
  "anthropic/claude-opus-4-8": { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
  "anthropic/claude-opus-4-7": { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
  "anthropic/claude-opus-4-6": { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
  "anthropic/claude-opus-4-5": { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
  "anthropic/claude-opus-4-1": { input: 15, output: 75, cacheRead: 1.5, cacheWrite: 18.75 },
  "anthropic/claude-opus-4": { input: 15, output: 75, cacheRead: 1.5, cacheWrite: 18.75 },
  "anthropic/claude-fable-5": { input: 10, output: 50, cacheRead: 1, cacheWrite: 12.5 },
  "anthropic/claude-fable-5-1": { input: 10, output: 50, cacheRead: 0.25, cacheWrite: 12.5 },
  "anthropic/claude-fable-5-2": { input: 8, output: 40, cacheRead: 0.2, cacheWrite: 10 },
  "anthropic/claude-mythos-5-2": { input: 8, output: 40, cacheRead: 0.2, cacheWrite: 10 },
  "anthropic/claude-sonnet-5-6": { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 },
  "anthropic/claude-sonnet-5-5": { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 },
  "anthropic/claude-sonnet-5": { input: 2, output: 10, cacheRead: 0.2, cacheWrite: 2.5 },
  "anthropic/claude-sonnet-4-6": { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
  "anthropic/claude-sonnet-4-5": { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
  "anthropic/claude-sonnet-4": { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
  "anthropic/claude-haiku-5-5": { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125 },
  "anthropic/claude-haiku-4-5": { input: 1, output: 5, cacheRead: 0.1, cacheWrite: 1.25 },

  // https://developers.openai.com/api/docs/pricing
  // https://developers.openai.com/api/docs/models/gpt-6.3-astra
  // Standard short context, 30-minute cache writes.
  "openai/gpt-6.3-astra": { input: 8, output: 40, cacheRead: 0.4, cacheWrite: 10 },
  "openai/gpt-6.2-astra": { input: 8, output: 40, cacheRead: 0.4, cacheWrite: 10 },
  "openai/gpt-6.2-sol": { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 },
  "openai/gpt-6.1-sol": { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 },
  "openai/gpt-6.1-terra": { input: 1, output: 5, cacheRead: 0.05, cacheWrite: 1.25 },
  "openai/gpt-6-astra": { input: 10, output: 50, cacheRead: 1, cacheWrite: 12.5 },
  "openai/gpt-6-sol": { input: 2, output: 10, cacheRead: 0.2, cacheWrite: 2.5 },
  "openai/gpt-6-luna": { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125 },

  // https://developers.openai.com/api/docs/models/gpt-5.6-sol
  // https://developers.openai.com/api/docs/models/gpt-5.6-terra
  // https://developers.openai.com/api/docs/models/gpt-5.6-luna
  // Sol: Pi 1.7.0 lists 4 / 20. Its later catalogs disagree by route: OpenRouter,
  // Vercel and Radius moved to 5 / 30 or more in December 2026, OpenAI did not.
  "openai/gpt-5.6-sol": { input: 5, output: 30, cacheRead: 0.5, cacheWrite: 6.25 },
  "openai/gpt-5.6-terra": { input: 2, output: 12, cacheRead: 0.2, cacheWrite: 2.5 },
  "openai/gpt-5.6-luna": { input: 0.2, output: 1.2, cacheRead: 0.02, cacheWrite: 0.25 },
  "openai/gpt-5.5": { input: 5, output: 30, cacheRead: 0.5 },
  "openai/gpt-5.4": { input: 2.5, output: 15, cacheRead: 0.25 },
  "openai/gpt-5.4-mini": { input: 0.75, output: 4.5, cacheRead: 0.075 },
  "openai/gpt-5.3-codex": { input: 1.75, output: 14, cacheRead: 0.175 },
  "openai/gpt-4o": { input: 2.5, output: 10, cacheRead: 1.25 },
  "openai/gpt-4o-mini": { input: 0.15, output: 0.6, cacheRead: 0.075 },

  // https://aistudio.google.com/docs/pricing
  // Carbon: Pi 1.7.0 still lists 2 / 10. Pi 1.8.0 and later list 4 / 20.
  "google/gemini-4-carbon": { input: 4, output: 20, cacheRead: 0.2 },
  "google/gemini-4-neon": { input: 3, output: 15, cacheRead: 0.15 },
  "google/gemini-4-hydrogen": { input: 1.5, output: 7.5, cacheRead: 0.075 },
  "google/gemini-helium": { input: 1.5, output: 7.5, cacheRead: 0.075 },
  "google/gemini-2.5-pro": { input: 1.25, output: 10, cacheRead: 0.125 },
  "google/gemini-2.5-flash": { input: 0.3, output: 2.5, cacheRead: 0.03 },
  "google/gemini-3.5-flash": { input: 1.5, output: 9, cacheRead: 0.15 },
  "google/gemini-3.1-flash-lite": { input: 0.25, output: 1.5, cacheRead: 0.025 },

  // https://docs.grok.com/developers/models/grok-4.7
  "x-ai/grok-4.7": { input: 2, output: 6, cacheRead: 0.5 },
  "x-ai/grok-4.6": { input: 2, output: 6, cacheRead: 0.5 },
  "x-ai/grok-4.5": { input: 2, output: 6, cacheRead: 0.3 },
  "x-ai/grok-4.3": { input: 1.25, output: 2.5, cacheRead: 0.2 },
  // Retired model: https://modelinfo.dev/models/grok-4-0709
  "x-ai/grok-4": { input: 3, output: 15, cacheRead: 0.75 },
};

// Shape of a provider `response.usage` block. We accept several common field
// names because every provider spells them differently (input_tokens vs
// prompt_tokens, cache_read_input_tokens vs prompt_tokens_details.cached_tokens)
// and callers hand us whatever their transport produced.
export interface ModelUsage {
  prompt_tokens?: number;
  completion_tokens?: number;
  input_tokens?: number;
  output_tokens?: number;
  cache_read_input_tokens?: number;
  prompt_tokens_details?: {
    cached_tokens?: number;
  };
  cache_creation_input_tokens?: number;
  total_tokens?: number;
}

function numberOr(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function pickCacheReadTokens(usage: ModelUsage): number | undefined {
  if (typeof usage.cache_read_input_tokens === "number") return usage.cache_read_input_tokens;
  const cached = usage.prompt_tokens_details?.cached_tokens;
  if (typeof cached === "number") return cached;
  return undefined;
}

// Map a worker runtime (+ optional model hint) to a MODEL_PRICES key. Workers
// run inside the Claude Code / Codex CLIs, so we never see a clean
// vendor-prefixed slug for them — only a runtime tag and, sometimes, a
// Codara-internal model hint like `claude-sonnet-4-6@medium`. This bridges that
// gap by reconstructing the provider-prefixed slug the price table is keyed on.
//
//   claude -> `anthropic/<base>` (base defaults to 'claude-opus-4-8')
//   codex  -> `openai/<base>`    (base defaults to 'gpt-5.6-sol')
//
// Any `@<effort>` suffix on the hint is stripped first. We return the fully
// reconstructed key only when it exists in MODEL_PRICES; failing that we retry
// the provider-prefixed *default* base; otherwise undefined (unknown runtimes
// like 'shell'/'manual', or a hint we can't price). Callers treat an
// undefined/zero result as "untracked", not an error.
export function priceKeyForWorker(
  runtime: WorkerRuntime,
  modelHint?: string,
): string | undefined {
  let provider: string;
  let defaultBase: string;
  if (runtime === "claude") {
    provider = "anthropic";
    defaultBase = "claude-opus-5";
  } else if (runtime === "codex") {
    provider = "openai";
    defaultBase = "gpt-5.6-sol";
  } else {
    // 'shell' / 'manual' workers don't bill against a model — nothing to price.
    return undefined;
  }

  // run-store stores hints like 'claude-sonnet-4-6@medium'; the `@effort`
  // suffix is a Codara-internal marker, not part of any vendor model id.
  const base = (modelHint ?? "").trim().replace(/@.+$/, "") || defaultBase;

  const key = `${provider}/${base}`;
  if (MODEL_PRICES[key]) return key;
  // Hint didn't resolve (typo, retired model, or a model we don't list) — fall
  // back to the provider's default base so a known runtime still gets a price.
  const defaultKey = `${provider}/${defaultBase}`;
  if (MODEL_PRICES[defaultKey]) return defaultKey;
  return undefined;
}

// Models the Usage scan must never price, however the table is keyed. Bare
// family names are genuinely ambiguous across generations (which "opus"?), and
// `<synthetic>` marks locally generated CLI messages that were never billed —
// reporting those as unpriced beats guessing a generation and inventing spend.
// Bare family names are ambiguous and stay unpriced. Claude Code's
// `<synthetic>` placeholder and the `claude-test` fixture model were never
// billed, so they price at zero rather than being flagged as unknown.
const UNPRICEABLE_USAGE_MODELS = new Set(["opus", "sonnet", "haiku", "fable"]);
const FREE_USAGE_MODELS = new Set(["<synthetic>", "synthetic", "claude-test"]);
const FREE_RATE: UsagePriceRate = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

// Vendor prefixes inferred from the model id itself. The Usage scan reads raw
// transcript model names, which are bare (`claude-opus-5`, `gpt-5.6-sol`) while
// MODEL_PRICES is keyed on `vendor/model` — and Cora sessions mix vendors in one
// provider, so the provider kind alone cannot decide this.
const USAGE_MODEL_VENDORS: ReadonlyArray<readonly [RegExp, string]> = [
  [/^claude/, "anthropic"],
  [/^(gpt|o[0-9]|codex)/, "openai"],
  [/^gemini/, "google"],
  [/^grok/, "x-ai"],
  [/^glm/, "z-ai"],
  [/^deepseek-/, "deepseek"],
  [/^minimax-/, "minimax"],
  [/^kimi-/, "moonshotai"],
  [/^(mistral|codestral|devstral|magistral)-/, "mistral"],
];

// Vendor used when the model id gives nothing away — the harness the transcript
// came from is the next best signal (Cora runs mostly on the Codex backend).
const USAGE_PROVIDER_VENDORS: Partial<Record<UsageProviderKind, string>> = {
  claude: "anthropic",
  codex: "openai",
  grok: "x-ai",
  antigravity: "google",
  cora: "openai",
};

const VENDOR_ALIASES = new Map([
  ["openai-codex", "openai"],
  ["codex", "openai"],
  ["claude", "anthropic"],
  ["google-antigravity", "google"],
  ["antigravity", "google"],
  ["google-gemini-cli", "google"],
  ["xai", "x-ai"],
  ["grok", "x-ai"],
  ["zai", "z-ai"],
]);

interface CatalogRate extends ModelPrice {
  tiers?: Array<ModelPrice & { inputTokensAbove: number }>;
}

function validRate(value: ModelPrice): boolean {
  return (
    Number.isFinite(value?.input) && value.input > 0 &&
    Number.isFinite(value.output) && value.output > 0 &&
    [value.cacheRead, value.cacheWrite].every(
      (n) => n === undefined || (Number.isFinite(n) && n >= 0),
    )
  );
}

/** App roots whose node_modules can hold the bundled Pi catalog. Electron sets
 * process.defaultApp on the main thread only, so the scan worker is handed
 * the main thread's answer (usePriceCatalogRoots). */
export function priceCatalogRoots(): string[] {
  return process.resourcesPath && !process.defaultApp
    ? ["app.asar", "app.asar.unpacked"].map((dir) => join(process.resourcesPath, dir))
    : [process.cwd()];
}

let catalogRoots: string[] | undefined;

export function usePriceCatalogRoots(roots: string[]): void {
  catalogRoots = roots;
  bundledPrices = undefined;
}

// The scan runs in an eval worker without a module path. Read just the pinned
// Pi package's provider data (never CLI configs or credentials). npm can nest
// pi-ai below pi-coding-agent or hoist it to the app's dependency root.
function readBundledPrices() {
  const prices = new Map<string, CatalogRate>();
  const byModel = new Map<string, string | null>();
  for (const root of catalogRoots ?? priceCatalogRoots()) {
    const modules = join(root, "node_modules");
    for (const base of [join(modules, "@earendil-works", "pi-coding-agent", "node_modules"), modules]) {
      const dir = join(base, "@earendil-works", "pi-ai", "dist", "providers", "data");
      let files: string[];
      try {
        files = readdirSync(dir);
      } catch {
        continue;
      }
      for (const file of files) {
        if (!file.endsWith(".json")) continue;
        const provider = file.slice(0, -5);
        const vendor = VENDOR_ALIASES.get(provider) ?? provider;
        // Subscription catalogs can carry zero placeholders, or different
        // rates from the API whose equivalent we're estimating.
        if (provider === "openai-codex") continue;
        try {
          type Row = { id: string; cost: CatalogRate };
          const data: Record<string, Record<string, Row>> = JSON.parse(readFileSync(join(dir, file), "utf8"));
          for (const api of Object.values(data)) {
            for (const [kind, row] of Object.entries(api)) {
              if (!kind.startsWith("chat:") || !validRate(row?.cost)) continue;
              const id = row.id.toLowerCase();
              const key = `${vendor}/${id}`;
              prices.set(key, row.cost);
              // Pi transcripts can omit the route, even for namespaced ids
              // like qwen/qwen3-coder. Never pick among competing routes.
              const prior = byModel.get(id);
              byModel.set(id, prior === undefined || prior === key ? key : null);
            }
          }
        } catch {
          // A missing or malformed provider must not break other providers.
        }
      }
      if (prices.size > 0) return { prices, byModel };
    }
  }
  return { prices, byModel };
}

let bundledPrices: ReturnType<typeof readBundledPrices> | undefined;

function catalogPrice(key: string, prompt: number): ModelPrice | undefined {
  bundledPrices ??= readBundledPrices();
  const price = bundledPrices.prices.get(key);
  if (!price) return undefined;
  let selected: ModelPrice = price;
  let threshold = 0;
  if (Array.isArray(price.tiers)) {
    for (const tier of price.tiers) {
      if (validRate(tier) && prompt > tier.inputTokensAbove && tier.inputTokensAbove > threshold) {
        selected = tier;
        threshold = tier.inputTokensAbove;
      }
    }
  }
  // Pi uses zero when a cache dimension has no separate rate.
  return {
    input: selected.input,
    output: selected.output,
    cacheRead: selected.cacheRead || selected.input,
    cacheWrite: selected.cacheWrite || selected.input,
  };
}

function usageRate(key: string, prompt: number): UsagePriceRate | null {
  const price = MODEL_PRICES[key] ?? catalogPrice(key, prompt);
  if (!price) return null;
  let { input, output, cacheRead = input, cacheWrite = input } = price;
  // The whole request changes tier once the prompt exceeds the threshold.
  if (key === "anthropic/claude-haiku-5-5" && prompt > 100_000) {
    return { input: 0.5, output: 2.5, cacheRead: 0.05, cacheWrite: 0.625 };
  }
  if (MODEL_PRICES[key]) {
    const longGpt = prompt > 272_000 && /^openai\/gpt-(6|5\.6-|5\.[45]$)/.test(key);
    const longGemini = prompt > 200_000 && key === "google/gemini-2.5-pro";
    const longGrok = prompt > 200_000 && /^x-ai\/grok-4\./.test(key);
    if (longGpt || longGemini || longGrok) {
      input *= 2;
      cacheRead *= 2;
      cacheWrite *= 2;
      output *= longGrok ? 2 : 1.5;
    }
  }
  return { input, output, cacheRead, cacheWrite };
}

/** Normalize transport decorations only. Even point releases can have
 * different rates, so unknown versions stay unpriced. */
export function lookupUsagePrice(
  model: string,
  provider: UsageProviderKind | "pi" | "omp" | "grok" | "antigravity",
  totals?: UsageTokenTotals,
): UsagePriceRate | null {
  const id = model.trim().toLowerCase()
    .replace(/^models\/(gemini-)/, "$1")
    .replace(/\[\d+[km]\]/g, "")
    .replace(/@(minimal|low|medium|high|xhigh|max|off)$/, "")
    .replace(/:(nitro|floor|thinking|high|medium|low|xhigh|max)$/, "")
    .replace(/^(?:[\w-]+\.)?anthropic\.(claude-[\w.-]+)-v\d+:\d+$/, "anthropic/$1");
  const slash = id.indexOf("/");
  const bare = id.slice(slash + 1);
  if (!bare || UNPRICEABLE_USAGE_MODELS.has(bare)) return null;
  if (FREE_USAGE_MODELS.has(bare)) return FREE_RATE;

  const providerVendors: Partial<Record<typeof provider, string>> = USAGE_PROVIDER_VENDORS;
  const prefix = slash < 0 ? "" : id.slice(0, slash);
  const vendor = slash < 0
    ? USAGE_MODEL_VENDORS.find(([pattern]) => pattern.test(bare))?.[1] ?? providerVendors[provider]
    : VENDOR_ALIASES.get(prefix) ?? prefix;
  const prompt = totals
    ? totals.uncachedInputTokens + totals.cachedInputTokens + totals.cacheCreationTokens
    : 0;
  if (vendor) {
    const key = `${vendor}/${bare}`;
    // Try exact snapshots before the undated id, then dotted Claude versions.
    const base = key.replace(/-(?:\d{6,8}|\d{4}-\d{2}-\d{2})$/, "")
      .replace(/^(anthropic\/claude-\w+-\d+)\.(\d+)$/, "$1-$2");
    const rate = usageRate(key, prompt) ?? (key === base ? null : usageRate(base, prompt));
    if (rate) return rate;
  }
  if (provider === "antigravity") {
    // `agy models` ids end in the effort. An exact row above always wins.
    const plain = id.replace(/-(minimal|low|medium|high|xhigh|max)$/, "");
    if (plain !== id) return lookupUsagePrice(plain, provider, totals);
  }
  if (provider !== "pi" && provider !== "omp" && provider !== "cora") return null;
  bundledPrices ??= readBundledPrices();
  const route = bundledPrices.byModel.get(id);
  return route ? usageRate(route, prompt) : null;
}

// Estimate a single worker attempt's USD cost from the price table.
//
// COARSE ESTIMATE — NOT A BILLING SOURCE. Worker token usage isn't captured
// live (the work happens inside the Claude Code / Codex CLIs, out of band of
// the manager loop), so unless a `usage` block is handed in we can only
// multiply the table rate by caller-supplied token *guesses*. Treat the
// result the same way the rest of this file treats its prices: a directional
// number for the UI, drifting and approximate, never a ledger entry.
//
// When `usage` is present we price its measured input/output/cacheRead
// counts. Otherwise we fall back to `estimatedInputTokens`/`estimatedOutputTokens`
// (whatever defaults the caller chose). Unknown/unpriceable workers return 0.
// Never throws.
export function estimateWorkerCostUsd(input: {
  runtime: WorkerRuntime;
  modelHint?: string;
  usage?: ModelUsage | null;
  estimatedInputTokens?: number;
  estimatedOutputTokens?: number;
}): number {
  const key = priceKeyForWorker(input.runtime, input.modelHint);
  if (!key) return 0;
  const price = MODEL_PRICES[key];
  if (!price) return 0;

  let total: number;
  if (input.usage) {
    // Cached input leaves the full-rate count only when the model has its own
    // cacheRead rate; otherwise the hit would be billed at both rates.
    const usage = input.usage;
    const inputTokens = numberOr(usage.input_tokens, numberOr(usage.prompt_tokens, 0));
    const outputTokens = numberOr(usage.output_tokens, numberOr(usage.completion_tokens, 0));
    const cacheReadTokens = pickCacheReadTokens(usage);
    const billedInputTokens =
      cacheReadTokens !== undefined && price.cacheRead !== undefined
        ? Math.max(0, inputTokens - cacheReadTokens)
        : inputTokens;
    const cacheReadCost =
      cacheReadTokens !== undefined && price.cacheRead !== undefined
        ? (cacheReadTokens / 1_000_000) * price.cacheRead
        : 0;
    const inputCost = (billedInputTokens / 1_000_000) * price.input;
    const outputCost = (outputTokens / 1_000_000) * price.output;
    total = inputCost + outputCost + cacheReadCost;
  } else {
    // No measured usage — fall back to the caller's token estimates times the
    // table rate. No cache-read term: an estimate can't know the cache hit.
    const inputTokens = numberOr(input.estimatedInputTokens, 0);
    const outputTokens = numberOr(input.estimatedOutputTokens, 0);
    const inputCost = (inputTokens / 1_000_000) * price.input;
    const outputCost = (outputTokens / 1_000_000) * price.output;
    total = inputCost + outputCost;
  }

  // Round to 6 decimals: far below any figure the UI shows, yet a 100-call
  // aggregate stays accurate to four decimals.
  return Number.isFinite(total) ? Math.round(total * 1_000_000) / 1_000_000 : 0;
}

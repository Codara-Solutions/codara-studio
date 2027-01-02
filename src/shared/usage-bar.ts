/** Which of a plan's limits the status bar shows for each provider. */
export type UsageBarLimits = "both" | "five-hour" | "weekly" | "closest";

const CHOICES: readonly unknown[] = ["both", "five-hour", "weekly", "closest"] satisfies UsageBarLimits[];

export function normalizeUsageBarLimits(value: unknown): UsageBarLimits {
  return CHOICES.includes(value) ? (value as UsageBarLimits) : "both";
}

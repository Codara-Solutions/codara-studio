export type Json = Record<string, unknown>;

/** What an agent sends is checked field by field: a malformed part counts as absent. */
export const record = (value: unknown): Json =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? value as Json : {};
export const records = (value: unknown): Json[] =>
  Array.isArray(value) ? value.filter((entry): entry is Json => typeof entry === "object" && entry !== null && !Array.isArray(entry)) : [];
export const text = (value: unknown): string | undefined => typeof value === "string" ? value : undefined;
export const number = (value: unknown): number | undefined => typeof value === "number" && Number.isFinite(value) ? value : undefined;
export const filled = (value: unknown): string | undefined => typeof value === "string" && value.trim() ? value : undefined;

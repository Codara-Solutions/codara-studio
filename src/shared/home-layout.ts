// The home page's widgets as saved per user (AppPreferences.homeLayout). Pure:
// main normalizes what is saved and the page normalizes what it reads.

export const HOME_WIDGET_KINDS = ["limits", "activity", "usage", "weather", "status", "sessions", "agents", "custom"] as const;
export type HomeWidgetKind = (typeof HOME_WIDGET_KINDS)[number];
export type HomeWidgetSize = "small" | "wide";

export const HOME_LIMIT_PROVIDERS = ["anthropic", "openai-codex", "xai", "antigravity"] as const;
export type HomeLimitProvider = (typeof HOME_LIMIT_PROVIDERS)[number];

export const HOME_STATUS_SERVICES = ["claude", "openai", "github"] as const;
export type HomeStatusService = (typeof HOME_STATUS_SERVICES)[number];

export interface HomePlace {
  name: string;
  /** Region and country, to tell two cities of one name apart. */
  region?: string;
  latitude: number;
  longitude: number;
}

export interface HomeWidgetSettings {
  /** limits */
  provider?: HomeLimitProvider;
  /** weather */
  place?: HomePlace;
  unit?: "celsius" | "fahrenheit";
  /** status */
  services?: HomeStatusService[];
  /** custom: a page of its own for a sandboxed frame, and the only hosts it may ask to reach. */
  title?: string;
  html?: string;
  hosts?: string[];
}

export interface HomeWidget {
  id: string;
  kind: HomeWidgetKind;
  size: HomeWidgetSize;
  settings?: HomeWidgetSettings;
}

export interface HomeLayout {
  version: 1;
  items: HomeWidget[];
}

export const MAX_HOME_WIDGETS = 40;
const MAX_CUSTOM_HTML = 200_000;
const MAX_CUSTOM_HOSTS = 20;
const ID = /^[a-z0-9][a-z0-9:_-]{0,79}$/i;
const HOST = /^(?=.{1,253}$)[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/;

function word(value: unknown, max: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const text = value.replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, max);
  return text || undefined;
}

export function normalizeHomePlace(value: unknown): HomePlace | null {
  if (!value || typeof value !== "object") return null;
  const { name, region, latitude, longitude } = value as Record<string, unknown>;
  const label = word(name, 100);
  if (!label || typeof latitude !== "number" || typeof longitude !== "number") return null;
  if (!(Math.abs(latitude) <= 90) || !(Math.abs(longitude) <= 180)) return null;
  const area = word(region, 120);
  return { name: label, ...(area ? { region: area } : {}), latitude, longitude };
}

function settingsFor(kind: HomeWidgetKind, value: unknown): HomeWidgetSettings | null {
  const raw = (value && typeof value === "object" ? value : {}) as Record<string, unknown>;
  if (kind === "limits") {
    const provider = HOME_LIMIT_PROVIDERS.find((id) => id === raw.provider);
    return provider ? { provider } : null;
  }
  if (kind === "weather") {
    const place = normalizeHomePlace(raw.place);
    return {
      ...(place ? { place } : {}),
      ...(raw.unit === "celsius" || raw.unit === "fahrenheit" ? { unit: raw.unit } : {}),
    };
  }
  if (kind === "status") {
    if (!Array.isArray(raw.services)) return {};
    return { services: HOME_STATUS_SERVICES.filter((id) => (raw.services as unknown[]).includes(id)) };
  }
  if (kind === "custom") {
    if (typeof raw.html !== "string" || raw.html.length > MAX_CUSTOM_HTML) return null;
    const hosts = (Array.isArray(raw.hosts) ? raw.hosts : [])
      .flatMap((host) => (typeof host === "string" && HOST.test(host.toLowerCase()) ? [host.toLowerCase()] : []));
    return {
      title: word(raw.title, 80) ?? "Widget",
      html: raw.html,
      hosts: [...new Set(hosts)].slice(0, MAX_CUSTOM_HOSTS),
    };
  }
  return {};
}

/** Null means the user never changed the page, so it follows the accounts that are connected. */
export function normalizeHomeLayout(value: unknown): HomeLayout | null {
  if (!value || typeof value !== "object" || !Array.isArray((value as Partial<HomeLayout>).items)) return null;
  const seen = new Set<string>();
  const items: HomeWidget[] = [];
  for (const entry of (value as { items: unknown[] }).items) {
    if (items.length >= MAX_HOME_WIDGETS) break;
    if (!entry || typeof entry !== "object") continue;
    const { id, kind, size, settings } = entry as Record<string, unknown>;
    const known = HOME_WIDGET_KINDS.find((name) => name === kind);
    if (!known || typeof id !== "string" || !ID.test(id) || seen.has(id)) continue;
    const clean = settingsFor(known, settings);
    if (!clean) continue;
    seen.add(id);
    items.push({
      id, kind: known, size: size === "wide" ? "wide" : "small",
      ...(Object.keys(clean).length > 0 ? { settings: clean } : {}),
    });
  }
  return { version: 1, items };
}

export function defaultHomeItems(connected: readonly HomeLimitProvider[]): HomeWidget[] {
  return [
    ...HOME_LIMIT_PROVIDERS.filter((provider) => connected.includes(provider))
      .map((provider): HomeWidget => ({ id: `limits-${provider}`, kind: "limits", size: "small", settings: { provider } })),
    { id: "activity", kind: "activity", size: "small" },
    { id: "usage", kind: "usage", size: "small" },
    { id: "weather", kind: "weather", size: "small" },
    { id: "status", kind: "status", size: "small" },
  ];
}

export function moveHomeItem(items: readonly HomeWidget[], id: string, to: number): HomeWidget[] {
  const from = items.findIndex((item) => item.id === id);
  const next = [...items];
  if (from < 0) return next;
  const [item] = next.splice(from, 1);
  next.splice(Math.max(0, Math.min(next.length, to)), 0, item);
  return next;
}

export function newHomeItemId(items: readonly HomeWidget[], base: string): string {
  if (!items.some((item) => item.id === base)) return base;
  let count = 2;
  while (items.some((item) => item.id === `${base}-${count}`)) count += 1;
  return `${base}-${count}`;
}

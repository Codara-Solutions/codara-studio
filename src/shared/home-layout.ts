// The home page's widgets, saved for each project on its own
// (AppPreferences.homeLayouts). Pure: main normalizes what is saved and the page normalizes what it reads.

import { CUSTOM_WIDGET_ID } from "./home-custom";

export const HOME_WIDGET_KINDS = ["limits", "activity", "usage", "status", "sessions", "agents", "custom"] as const;
export type HomeWidgetKind = (typeof HOME_WIDGET_KINDS)[number];
export type HomeWidgetSize = "small" | "wide";

export const HOME_LIMIT_PROVIDERS = ["anthropic", "openai-codex", "xai", "antigravity"] as const;
export type HomeLimitProvider = (typeof HOME_LIMIT_PROVIDERS)[number];

export const HOME_STATUS_SERVICES = ["claude", "openai", "github"] as const;
export type HomeStatusService = (typeof HOME_STATUS_SERVICES)[number];

export interface HomeWidgetSettings {
  /** limits */
  provider?: HomeLimitProvider;
  /** status */
  services?: HomeStatusService[];
  /** custom: its id in the library, which has its name and page. */
  widget?: string;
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

/** By homePageKey. A page that is not in it was never changed. */
export type HomeLayouts = Record<string, HomeLayout>;

export const MAX_HOME_WIDGETS = 40;
/** Past this the pages changed longest ago go: a removed workspace leaves its page behind. */
export const MAX_HOME_LAYOUTS = 200;
const ID = /^[a-z0-9][a-z0-9:_-]{0,79}$/i;

function settingsFor(kind: HomeWidgetKind, value: unknown): HomeWidgetSettings | null {
  const raw = (value && typeof value === "object" ? value : {}) as Record<string, unknown>;
  if (kind === "limits") {
    const provider = HOME_LIMIT_PROVIDERS.find((id) => id === raw.provider);
    return provider ? { provider } : null;
  }
  if (kind === "status") {
    if (!Array.isArray(raw.services)) return {};
    return { services: HOME_STATUS_SERVICES.filter((id) => (raw.services as unknown[]).includes(id)) };
  }
  if (kind === "custom") {
    return typeof raw.widget === "string" && CUSTOM_WIDGET_ID.test(raw.widget) ? { widget: raw.widget } : null;
  }
  return {};
}

/** Null means the user never changed this page, so it follows the accounts that are connected. */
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

/** Whose page a workspace shows: its folder's, and for a worktree that of the project it came from. */
export function homePageKey(workspace: { cwd: string; copyBranch?: { repoCwd: string } } | null): string {
  const folder = workspace?.copyBranch?.repoCwd ?? workspace?.cwd ?? "";
  return (folder.length > 1 ? folder.replace(/[\\/]+$/, "") : folder) || "/";
}

export function normalizeHomeLayouts(value: unknown): HomeLayouts {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  return Object.fromEntries(Object.entries(value).flatMap(([key, saved]): [string, HomeLayout][] => {
    const layout = key.length > 0 && key.length <= 4096 ? normalizeHomeLayout(saved) : null;
    return layout ? [[key, layout]] : [];
  }).slice(-MAX_HOME_LAYOUTS));
}

/** With one page changed, or back to the default for null. The latest change is last. */
export function withHomeLayout(layouts: HomeLayouts, key: string, layout: HomeLayout | null): HomeLayouts {
  const { [key]: _before, ...others } = layouts;
  return layout ? { ...others, [key]: layout } : others;
}

/** What a page the user never changed shows: the user's own default, or Studio's. */
export function defaultHomeItems(connected: readonly HomeLimitProvider[], own: HomeLayout | null = null): HomeWidget[] {
  if (own) return own.items;
  return [
    { id: "activity", kind: "activity", size: "wide" },
    ...HOME_LIMIT_PROVIDERS.filter((provider) => connected.includes(provider))
      .map((provider): HomeWidget => ({ id: `limits-${provider}`, kind: "limits", size: "small", settings: { provider } })),
    { id: "usage", kind: "usage", size: "small" },
  ];
}

/** One page with this library widget added; null when it is there already or the page is full. */
export function showCustomWidget(layouts: HomeLayouts, key: string, widget: string, own: HomeLayout | null = null): HomeLayouts | null {
  const items = layouts[key]?.items ?? defaultHomeItems(HOME_LIMIT_PROVIDERS, own);
  if (items.length >= MAX_HOME_WIDGETS || items.some((item) => item.settings?.widget === widget)) return null;
  const item: HomeWidget = { id: newHomeItemId(items, `custom-${widget}`), kind: "custom", size: "small", settings: { widget } };
  return withHomeLayout(layouts, key, { version: 1, items: [...items, item] });
}

export function moveHomeItem(items: readonly HomeWidget[], id: string, to: number): HomeWidget[] {
  const from = items.findIndex((item) => item.id === id);
  const next = [...items];
  if (from < 0) return next;
  const [item] = next.splice(from, 1);
  next.splice(Math.max(0, Math.min(next.length, to)), 0, item);
  return next;
}

export interface HomeSpotCard {
  size: HomeWidgetSize;
  height: number;
}

/** The middle of each card, laid out as the page's grid does it: in order, a wide card in a row of its own. */
export function homeCardSpots(cards: readonly HomeSpotCard[], { columns, width, gap }: { columns: number; width: number; gap: number }): { x: number; y: number }[] {
  const cell = (width - gap * (columns - 1)) / columns;
  const spots: { x: number; y: number }[] = [];
  let top = 0;
  for (let at = 0; at < cards.length;) {
    let count = 1;
    if (cards[at].size === "small") while (count < columns && cards[at + count]?.size === "small") count += 1;
    const row = cards.slice(at, at + count);
    const height = Math.max(...row.map((card) => card.height));
    row.forEach((card, column) => spots.push({ x: card.size === "wide" ? width / 2 : column * (cell + gap) + cell / 2, y: top + height / 2 }));
    top += height + gap;
    at += count;
  }
  return spots;
}

/** Where a card held with its middle at `held` goes: the place whose middle is nearest. The answer depends on
 * nothing but the point, so cards of two sizes cannot trade places back and forth under a still pointer. */
export function homeDropIndex(others: readonly HomeSpotCard[], card: HomeSpotCard, grid: { columns: number; width: number; gap: number }, held: { x: number; y: number }): number {
  let best = 0;
  let nearest = Infinity;
  for (let to = 0; to <= others.length; to += 1) {
    const spot = homeCardSpots([...others.slice(0, to), card, ...others.slice(to)], grid)[to];
    const far = Math.hypot(spot.x - held.x, spot.y - held.y);
    if (far < nearest - 0.5) [best, nearest] = [to, far];
  }
  return best;
}

export function newHomeItemId(items: readonly HomeWidget[], base: string): string {
  if (!items.some((item) => item.id === base)) return base;
  let count = 2;
  while (items.some((item) => item.id === `${base}-${count}`)) count += 1;
  return `${base}-${count}`;
}

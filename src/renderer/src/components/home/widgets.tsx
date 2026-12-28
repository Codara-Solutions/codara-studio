import type { ComponentType } from "react";
import type { HomeLimitProvider, HomeWidget, HomeWidgetKind, HomeWidgetSettings } from "@shared/home-layout";
import type { CustomWidget as SavedWidget } from "@shared/home-custom";
import type { CardIcon } from "./card";
import CustomWidget from "./CustomWidget";
import LimitsWidget, { LIMIT_NAMES } from "./LimitsWidget";
import { AgentsWidget, SessionsWidget } from "./SessionWidgets";
import StatusWidget, { StatusSettings } from "./StatusWidget";
import { ActivityWidget, UsageWidget } from "./UsageWidgets";
import WeatherWidget, { WeatherSettings } from "./WeatherWidget";

// Every kind of widget the page knows. A saved widget names its kind; the
// saved layout is src/shared/home-layout.ts.

export interface WidgetProps {
  item: HomeWidget;
  /** The workspace on screen; null for none or one on an SSH host. */
  workspaceCwd: string | null;
  /** A picture in the library, which must not change anything. */
  preview?: boolean;
  /** Opens the widget's settings in place of it. */
  settings: () => void;
}

export interface WidgetSettingsProps {
  value: HomeWidgetSettings;
  change: (next: HomeWidgetSettings) => void;
  close: () => void;
}

export interface WidgetKind {
  title: (item: HomeWidget, custom: readonly SavedWidget[] | null) => string;
  icon: CardIcon;
  component: ComponentType<WidgetProps>;
  settings?: ComponentType<WidgetSettingsProps>;
  /** Two of these on one page make sense. */
  many?: true;
}

export const WIDGETS: Record<HomeWidgetKind, WidgetKind> = {
  limits: { title: (item) => `${LIMIT_NAMES[item.settings?.provider ?? "anthropic"]} limits`, icon: "limits", component: LimitsWidget },
  activity: { title: () => "Activity", icon: "activity", component: ActivityWidget },
  usage: { title: () => "Usage", icon: "usage", component: UsageWidget },
  weather: { title: () => "Weather", icon: "weather", component: WeatherWidget, settings: WeatherSettings, many: true },
  status: { title: () => "Status", icon: "status", component: StatusWidget, settings: StatusSettings },
  sessions: { title: () => "Recent sessions", icon: "sessions", component: SessionsWidget },
  agents: { title: () => "Running agents", icon: "agents", component: AgentsWidget },
  custom: { title: (item, custom) => custom?.find(({ id }) => id === item.settings?.widget)?.name ?? "Widget", icon: "custom", component: CustomWidget },
};

export interface LibraryEntry {
  key: string;
  /** What adding it puts on the page. */
  base: string;
  kind: HomeWidgetKind;
  settings?: HomeWidgetSettings;
  /** Its card, when it is on the page. */
  shown?: HomeWidget;
  /** One an agent made, which can be changed and deleted. */
  custom?: SavedWidget;
}

/** Every widget there is, in one order for all pages, with what this page shows marked. */
export function widgetLibrary(shown: readonly HomeWidget[], connected: readonly HomeLimitProvider[], custom: readonly SavedWidget[], weather?: HomeWidgetSettings): LibraryEntry[] {
  const entry = (kind: HomeWidgetKind): LibraryEntry[] => {
    const cards = shown.filter((item) => item.kind === kind).map((item): LibraryEntry => ({ key: item.id, base: item.id, kind, settings: item.settings, shown: item }));
    if (cards.length > 0 && !WIDGETS[kind].many) return cards;
    return [...cards, { key: `add-${kind}`, base: kind, kind, ...(kind === "weather" && weather && cards.length === 0 ? { settings: weather } : {}) }];
  };
  return [
    ...connected.map((provider): LibraryEntry => {
      const card = shown.find((item) => item.kind === "limits" && item.settings?.provider === provider);
      return { key: `limits-${provider}`, base: `limits-${provider}`, kind: "limits", settings: { provider }, ...(card ? { shown: card } : {}) };
    }),
    ...(["activity", "usage", "weather", "status", "sessions", "agents"] as const).flatMap(entry),
    ...custom.map((widget): LibraryEntry => {
      const card = shown.find((item) => item.settings?.widget === widget.id);
      return { key: widget.id, base: `custom-${widget.id}`, kind: "custom", settings: { widget: widget.id }, custom: widget, ...(card ? { shown: card } : {}) };
    }),
  ];
}

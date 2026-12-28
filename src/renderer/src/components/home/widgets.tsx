import type { ComponentType } from "react";
import type { HomeLimitProvider, HomeWidget, HomeWidgetKind, HomeWidgetSettings } from "@shared/home-layout";
import { Card, Quiet, type CardIcon } from "./card";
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
  /** Opens the widget's settings in place of it. */
  settings: () => void;
}

export interface WidgetSettingsProps {
  value: HomeWidgetSettings;
  change: (next: HomeWidgetSettings) => void;
  close: () => void;
}

export interface WidgetKind {
  title: (item: HomeWidget) => string;
  icon: CardIcon;
  component: ComponentType<WidgetProps>;
  settings?: ComponentType<WidgetSettingsProps>;
  /** Two of these on one page make sense. */
  many?: true;
}

/** The place a widget written for this user takes: `settings` holds its page and the hosts it may ask for. */
function CustomWidget({ item }: WidgetProps) {
  return <Card icon="custom" title={item.settings?.title ?? "Widget"}><Quiet>This version of Studio cannot show this widget.</Quiet></Card>;
}

export const WIDGETS: Record<HomeWidgetKind, WidgetKind> = {
  limits: { title: (item) => `${LIMIT_NAMES[item.settings?.provider ?? "anthropic"]} limits`, icon: "limits", component: LimitsWidget },
  activity: { title: () => "Activity", icon: "activity", component: ActivityWidget },
  usage: { title: () => "Usage", icon: "usage", component: UsageWidget },
  weather: { title: () => "Weather", icon: "weather", component: WeatherWidget, settings: WeatherSettings, many: true },
  status: { title: () => "Status", icon: "status", component: StatusWidget, settings: StatusSettings },
  sessions: { title: () => "Recent sessions", icon: "sessions", component: SessionsWidget },
  agents: { title: () => "Running agents", icon: "agents", component: AgentsWidget },
  custom: { title: (item) => item.settings?.title ?? "Widget", icon: "custom", component: CustomWidget },
};

export interface WidgetOffer { base: string; kind: HomeWidgetKind; settings?: HomeWidgetSettings }

/** What the add menu lists: whatever is not on the page yet. */
export function widgetOffers(shown: readonly HomeWidget[], connected: readonly HomeLimitProvider[]): WidgetOffer[] {
  const offers: WidgetOffer[] = [
    ...connected.map((provider): WidgetOffer => ({ base: `limits-${provider}`, kind: "limits", settings: { provider } })),
    ...(["activity", "usage", "weather", "status", "sessions", "agents"] as const).map((kind): WidgetOffer => ({ base: kind, kind })),
  ];
  return offers.filter((offer) => WIDGETS[offer.kind].many || !shown.some((item) => item.kind === offer.kind
    && (item.kind !== "limits" || item.settings?.provider === offer.settings?.provider)));
}

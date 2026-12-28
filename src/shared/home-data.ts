import type { ChatVisualFrame } from "./chat-visual-frames";
import type { VisualTheme } from "./chat-html";
import type { CustomWidget } from "./home-custom";
import type { HomeLimitProvider, HomePlace, HomeStatusService } from "./home-layout";

// What main sends the home page's widgets.

/** One limit over the past week, as percent left. */
export interface LimitWeekSeries {
  provider: HomeLimitProvider;
  windowId: string;
  label: string;
  /** Unbroken stretches of [time, percent left]. Between two nothing was read. */
  lines: [t: number, left: number][][];
  resets: number[];
}

export interface LimitWeek {
  fromMs: number;
  toMs: number;
  series: LimitWeekSeries[];
}

export type HomeAnswer<T> = { ok: true; value: T; at: number } | { ok: false; error: string };

export type WeatherLook = "clear" | "partly" | "cloudy" | "fog" | "rain" | "snow" | "storm";

export interface WeatherHour {
  /** Local time there, "14:00". */
  time: string;
  temperature: number;
  look: WeatherLook;
  night: boolean;
}

export interface Weather {
  temperature: number;
  feels: number;
  high: number;
  low: number;
  look: WeatherLook;
  words: string;
  night: boolean;
  unit: "celsius" | "fahrenheit";
  hours: WeatherHour[];
}

export interface WeatherRequest {
  latitude: number;
  longitude: number;
  unit: "celsius" | "fahrenheit";
}

export type ServicePart = "up" | "slow" | "down" | "maintenance";

export interface ServiceStatus {
  service: HomeStatusService;
  /** Absent when its status page could not be read. */
  state?: ServicePart;
  /** The page's own headline, "All Systems Operational". */
  headline?: string;
  parts: { name: string; state: ServicePart }[];
}

export interface HomeApi {
  limits(): Promise<LimitWeek>;
  places(query: string): Promise<HomeAnswer<HomePlace[]>>;
  weather(request: WeatherRequest): Promise<HomeAnswer<Weather>>;
  status(services: HomeStatusService[]): Promise<ServiceStatus[]>;
  /** Every widget agents made, by name. */
  library(): Promise<CustomWidget[]>;
  openWidget(id: string, theme: VisualTheme): Promise<ChatVisualFrame | null>;
  /** `state` is JSON. */
  saveWidgetState(id: string, state: string): Promise<boolean>;
  deleteWidget(id: string): Promise<void>;
  onLibrary(changed: () => void): () => void;
}

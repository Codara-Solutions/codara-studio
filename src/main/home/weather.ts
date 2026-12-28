import type { HomeAnswer, Weather, WeatherHour, WeatherLook, WeatherRequest } from "@shared/home-data";
import { normalizeHomePlace, type HomePlace } from "@shared/home-layout";
import { fetchJson, Kept, type FetchJson } from "./fetch-json";

// Weather from open-meteo.com, free and without a key. Asked only for a city
// the user typed; the place is never looked up from the connection.

const WEATHER_TTL_MS = 30 * 60_000;
const PLACES_TTL_MS = 24 * 60 * 60_000;
const HOURS = 24;

type Raw = Record<string, unknown>;
const record = (value: unknown): Raw => (value && typeof value === "object" ? value as Raw : {});
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const number = (value: unknown): number | null => (typeof value === "number" && Number.isFinite(value) ? value : null);

/** WMO weather codes, as Open-Meteo documents them. */
export function weatherLook(code: number): { look: WeatherLook; words: string } {
  if (code === 0) return { look: "clear", words: "Clear" };
  if (code === 1) return { look: "partly", words: "Mostly clear" };
  if (code === 2) return { look: "partly", words: "Partly cloudy" };
  if (code === 3) return { look: "cloudy", words: "Cloudy" };
  if (code === 45 || code === 48) return { look: "fog", words: "Fog" };
  if (code >= 51 && code <= 57) return { look: "rain", words: "Drizzle" };
  if (code >= 61 && code <= 67) return { look: "rain", words: "Rain" };
  if (code >= 80 && code <= 82) return { look: "rain", words: "Showers" };
  if (code >= 71 && code <= 77 || code === 85 || code === 86) return { look: "snow", words: "Snow" };
  if (code >= 95 && code <= 99) return { look: "storm", words: "Thunderstorm" };
  return { look: "cloudy", words: "Cloudy" };
}

export function parsePlaces(answer: unknown): HomePlace[] {
  return list(record(answer).results).flatMap((entry) => {
    const { name, admin1, country, latitude, longitude } = record(entry);
    const place = normalizeHomePlace({
      name, latitude, longitude,
      region: [admin1, country].filter((part) => typeof part === "string" && part && part !== name).join(", "),
    });
    return place ? [place] : [];
  }).slice(0, 6);
}

export function parseWeather(answer: unknown, unit: WeatherRequest["unit"]): Weather | null {
  const root = record(answer);
  const current = record(root.current);
  const daily = record(root.daily);
  const hourly = record(root.hourly);
  const temperature = number(current.temperature_2m);
  const code = number(current.weather_code);
  const high = number(list(daily.temperature_2m_max)[0]);
  const low = number(list(daily.temperature_2m_min)[0]);
  if (temperature === null || code === null || high === null || low === null) return null;
  // Both are local times there without an offset, so they compare as text.
  const now = typeof current.time === "string" ? current.time.slice(0, 13) : "";
  const hours: WeatherHour[] = [];
  list(hourly.time).forEach((time, index) => {
    const degrees = number(list(hourly.temperature_2m)[index]);
    const sky = number(list(hourly.weather_code)[index]);
    if (typeof time !== "string" || time.slice(0, 13) < now || degrees === null || sky === null || hours.length >= HOURS) return;
    hours.push({
      time: time.slice(11, 16), temperature: degrees, look: weatherLook(sky).look, night: list(hourly.is_day)[index] === 0,
    });
  });
  return {
    temperature, feels: number(current.apparent_temperature) ?? temperature, high, low,
    ...weatherLook(code), night: current.is_day === 0, unit, hours,
  };
}

export class WeatherReader {
  private readonly weather: Kept<Weather>;
  private readonly found: Kept<HomePlace[]>;

  constructor(private readonly fetchJsonFrom: FetchJson = fetchJson, now: () => number = Date.now) {
    this.weather = new Kept(WEATHER_TTL_MS, 24, now);
    this.found = new Kept(PLACES_TTL_MS, 50, now);
  }

  async places(query: unknown): Promise<HomeAnswer<HomePlace[]>> {
    const name = typeof query === "string" ? query.trim().slice(0, 80) : "";
    if (name.length < 2) return { ok: true, value: [], at: Date.now() };
    const search = new URLSearchParams({ name, count: "6", language: "en", format: "json" });
    try {
      const url = `https://geocoding-api.open-meteo.com/v1/search?${search}`;
      return { ok: true, ...await this.found.get(name.toLowerCase(), async () => parsePlaces(await this.fetchJsonFrom(url))) };
    } catch {
      return { ok: false, error: "Could not search for cities. Check your connection." };
    }
  }

  async at(request: unknown): Promise<HomeAnswer<Weather>> {
    const { latitude, longitude, unit: asked } = record(request);
    const place = normalizeHomePlace({ name: "place", latitude, longitude });
    if (!place) return { ok: false, error: "Choose a city first." };
    const unit = asked === "fahrenheit" ? "fahrenheit" : "celsius";
    const search = new URLSearchParams({
      // About a kilometre: enough for a city.
      latitude: place.latitude.toFixed(2), longitude: place.longitude.toFixed(2),
      current: "temperature_2m,apparent_temperature,weather_code,is_day",
      hourly: "temperature_2m,weather_code,is_day",
      daily: "temperature_2m_max,temperature_2m_min",
      forecast_days: "2", timezone: "auto", temperature_unit: unit,
    });
    try {
      return { ok: true, ...await this.weather.get(search.toString(), async () => {
        const weather = parseWeather(await this.fetchJsonFrom(`https://api.open-meteo.com/v1/forecast?${search}`), unit);
        if (!weather) throw new Error("unreadable");
        return weather;
      }) };
    } catch {
      return { ok: false, error: "Could not read the weather. It tries again by itself." };
    }
  }
}

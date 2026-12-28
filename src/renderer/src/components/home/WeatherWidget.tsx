import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { HomeAnswer, Weather, WeatherLook } from "@shared/home-data";
import type { HomePlace, HomeWidget, HomeWidgetSettings } from "@shared/home-layout";
import { Card, Figure, Quiet } from "./card";
import { useWhileVisible } from "./feeds";
import { column, Lights, rowsFor, type Panel } from "./lights";

const FAHRENHEIT = new Set(["US", "BS", "BZ", "KY", "PW", "LR", "FM", "MH"]);

function localUnit(): "celsius" | "fahrenheit" {
  try {
    return FAHRENHEIT.has(new Intl.Locale(navigator.language).maximize().region ?? "") ? "fahrenheit" : "celsius";
  } catch {
    return "celsius";
  }
}

const CLOUD = "M7.2 15.5a3.7 3.7 0 0 1-.5-7.37 5.1 5.1 0 0 1 9.8-1.05A4.25 4.25 0 0 1 16.6 15.5Z";
const RAYS = Array.from({ length: 8 }, (_, index) => index * 45);

function Sun({ x, y, r }: { x: number; y: number; r: number }) {
  return <g data-tone="sun" transform={`translate(${x} ${y})`}><circle r={r} />
    {RAYS.map((angle) => <path key={angle} d={`M0 ${-r - 1.5}v-1.6`} transform={`rotate(${angle})`} />)}</g>;
}
const Moon = ({ x, y, size }: { x: number; y: number; size: number }) => <path data-tone="moon"
  transform={`translate(${x} ${y}) scale(${size})`} d="M5.6 1.9A6 6 0 1 1-1.4-5.8 4.9 4.9 0 0 0 5.6 1.9Z" />;

function Sky({ look, night }: { look: WeatherLook; night: boolean }) {
  // What falls needs room under the cloud.
  const falls = look === "rain" || look === "snow" || look === "storm";
  return <svg className="home-sky" viewBox="0 0 24 20" aria-hidden>
    {look === "clear" && (night ? <Moon x={12} y={10} size={1.05} /> : <Sun x={12} y={10} r={3.9} />)}
    {look === "partly" && (night ? <Moon x={16.5} y={6.6} size={0.72} /> : <Sun x={16.2} y={6.6} r={2.9} />)}
    {look === "fog" && <path data-tone="fog" d="M5 5.5h11M8 9h12M4 12.5h12M8 16h9" />}
    {look !== "clear" && look !== "fog" && <path data-tone="cloud" d={CLOUD}
      transform={falls ? "translate(0 -2.4)" : look === "partly" ? "translate(-1.4 2.1)" : "translate(0 .6)"} />}
    {look === "rain" && <path data-tone="rain" d="M8.4 15.6l-1 2.8M12.4 15.6l-1 2.8M16.4 15.6l-1 2.8" />}
    {look === "snow" && <path data-tone="snow" d="M8 16v.01M12 18v.01M16 16v.01" />}
    {look === "storm" && <path data-tone="bolt" d="M13 11.6 9.8 15.8h2.3L10.9 19.4 15 14.7h-2.4Z" />}
  </svg>;
}

const degrees = (value: number) => `${Math.round(value)}°`;
const clock = (time: string) => {
  const hour = Number(time.slice(0, 2));
  return `${hour % 12 || 12} ${hour < 12 ? "AM" : "PM"}`;
};

function Hours({ weather, count }: { weather: Weather; count: number }) {
  const hours = useMemo(() => weather.hours.filter((_, index) => index % 2 === 0).slice(0, count), [weather, count]);
  const low = Math.min(...hours.map((hour) => hour.temperature));
  const span = Math.max(1, Math.max(...hours.map((hour) => hour.temperature)) - low);
  const draw = useCallback((panel: Panel) => {
    for (let x = 0; x < panel.width; x += 1) {
      const at = Math.min(hours.length - 1, Math.max(0, (x + 0.5) / panel.width * hours.length - 0.5));
      const from = hours[Math.floor(at)].temperature;
      const to = hours[Math.ceil(at)].temperature;
      const value = from + (to - from) * (at % 1);
      column(panel, x, 0, rowsFor(0.25 + 0.75 * (value - low) / span, panel.height), 0);
    }
  }, [hours, low, span]);
  if (hours.length === 0) return null;
  return <>
    <ol className="home-hours">
      {hours.map((hour) => <li key={hour.time} title={clock(hour.time)}><Sky look={hour.look} night={hour.night} />
        <b>{degrees(hour.temperature)}</b><small>{clock(hour.time)}</small></li>)}
    </ol>
    <div className="home-chart home-warmth" aria-hidden><Lights tones={["var(--accent)"]} draw={draw} /></div>
  </>;
}

export default function WeatherWidget({ item, settings: open }: { item: HomeWidget; settings: () => void }) {
  const place = item.settings?.place;
  const unit = item.settings?.unit ?? localUnit();
  const [answer, setAnswer] = useState<HomeAnswer<Weather> | null>(null);
  const [epoch, setEpoch] = useState(0);
  const again = () => setEpoch((value) => value + 1);
  useWhileVisible(again, 30 * 60_000);
  const key = place ? `${place.latitude},${place.longitude},${unit}` : null;
  const shown = useRef(key);
  useEffect(() => {
    if (!place) return;
    let current = true;
    if (shown.current !== key) setAnswer(null);
    shown.current = key;
    window.spark.home.weather({ latitude: place.latitude, longitude: place.longitude, unit })
      .catch(() => ({ ok: false, error: "Could not read the weather." }) as const)
      .then((next) => { if (current) setAnswer((last) => (!next.ok && last?.ok ? last : next)); });
    return () => { current = false; };
  }, [key, epoch]);
  if (!place) return <Card icon="weather" title="Weather">
    <div className="home-ask"><p>Choose a city to see its weather here.</p>
      <button type="button" className="spark-btn" onClick={open}>Choose a city</button></div>
  </Card>;
  const weather = answer?.ok ? answer.value : null;
  return <Card icon="weather" title={place.name} note={weather ? `H:${degrees(weather.high)} L:${degrees(weather.low)}` : undefined}>
    {weather ? <>
      <Figure value={degrees(weather.temperature)} words={`${weather.words} · Feels ${degrees(weather.feels)}`} />
      <Hours weather={weather} count={item.size === "wide" ? 12 : 7} />
    </> : answer && !answer.ok ? <Quiet retry={again}>{answer.error}</Quiet> : <Quiet>Reading the weather…</Quiet>}
  </Card>;
}

export function WeatherSettings({ value, change, close }: {
  value: HomeWidgetSettings;
  change: (next: HomeWidgetSettings) => void;
  close: () => void;
}) {
  const [query, setQuery] = useState("");
  const [answer, setAnswer] = useState<HomeAnswer<HomePlace[]> | "asking" | null>(null);
  const asked = useRef(0);
  const unit = value.unit ?? localUnit();
  const search = () => {
    const text = query.trim();
    if (!text) return;
    const turn = ++asked.current;
    setAnswer("asking");
    window.spark.home.places(text)
      .catch(() => ({ ok: false, error: "Could not search for cities." }) as const)
      .then((next) => { if (turn === asked.current) setAnswer(next); });
  };
  return <form className="home-settings" onSubmit={(event) => { event.preventDefault(); search(); }}>
    <label htmlFor="home-city">City</label>
    <div className="home-settings-row">
      <input id="home-city" className="spark-input" autoFocus autoComplete="off" maxLength={80} placeholder={value.place?.name ?? "City name"}
        value={query} onChange={(event) => { setQuery(event.target.value); setAnswer(null); asked.current += 1; }} />
      <button type="submit" className="spark-btn" disabled={!query.trim() || answer === "asking"}>Search</button>
    </div>
    <div className="home-places" role="group" aria-label="Cities found" aria-live="polite">
      {answer === "asking" ? <Quiet>Searching…</Quiet> : answer?.ok ? answer.value.length ? answer.value.map((place) => (
        <button key={`${place.latitude},${place.longitude}`} type="button" onClick={() => { change({ ...value, place }); close(); }}>
          <b>{place.name}</b> {place.region}</button>
      )) : <Quiet>No city found with that name.</Quiet> : answer ? <Quiet>{answer.error}</Quiet> : null}
    </div>
    <div className="home-settings-row">
      <div className="spark-segmented" role="group" aria-label="Temperature unit">
        {(["celsius", "fahrenheit"] as const).map((id) => <button key={id} type="button" aria-pressed={id === unit}
          className={`spark-segmented-item${id === unit ? " is-selected" : ""}`} onClick={() => change({ ...value, unit: id })}>{id === "celsius" ? "°C" : "°F"}</button>)}
      </div>
      <small>From open-meteo.com, which gets only the city.</small>
    </div>
  </form>;
}

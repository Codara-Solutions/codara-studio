import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { HomeAnswer, Weather, WeatherLook } from "@shared/home-data";
import type { HomePlace, HomeWidget, HomeWidgetSettings } from "@shared/home-layout";
import { Card, Figure, Quiet } from "./card";
import { column, Dither, type Field } from "./dither";
import { useWhileVisible } from "./feeds";

const FAHRENHEIT = new Set(["US", "BS", "BZ", "KY", "PW", "LR", "FM", "MH"]);

function localUnit(): "celsius" | "fahrenheit" {
  try {
    return FAHRENHEIT.has(new Intl.Locale(navigator.language).maximize().region ?? "") ? "fahrenheit" : "celsius";
  } catch {
    return "celsius";
  }
}

const SUN = ["......y.....", "..y......y..", ".....yyy....", "....yyyyy...", "y...yyyyy..y", "....yyyyy...", ".....yyy....", "..y......y..", "......y....."];
const MOON = ["............", "....mmm.....", "...mmm......", "..mmm.......", "..mmm.......", "..mmmm...m..", "...mmmmmm...", "....mmmm....", "............"];
const CLOUD = ["............", "....www.....", "...wwwwww...", "..wwwwwwww..", ".wwwwwwwwww.", ".wwwwwwwwww.", ".ssssssssss.", "............", "............"];
const PARTLY = [".......y....", "...y.yyy.y..", "....yyyyy...", "...wwyyyy.y.", "..wwwwyyy...", ".wwwwwwww...", ".wwwwwwwww..", ".sssssssss..", "............"];
const PARTLY_NIGHT = [".......mm...", "......mm....", ".....mmm....", "...wwmmmmm..", "..wwwwmmm...", ".wwwwwwww...", ".wwwwwwwww..", ".sssssssss..", "............"];
const FOG = ["............", "..wwwwwww...", "............", ".sssssssss..", "............", "...wwwwwwww.", "............", ".ssssssss...", "............"];
const under = (...rows: string[]) => [...CLOUD.slice(1, 7), ...rows];
const PICTURES: Record<WeatherLook, string[]> = {
  clear: SUN, partly: PARTLY, cloudy: CLOUD, fog: FOG,
  rain: under("..r..r..r...", "...r..r..r..", "............"),
  snow: under("..x...x...x.", "....x...x...", "............"),
  storm: under(".....yy.....", "....yy......", "...yy......."),
};

function Sky({ look, night }: { look: WeatherLook; night: boolean }) {
  const rows = night && look === "clear" ? MOON : night && look === "partly" ? PARTLY_NIGHT : PICTURES[look];
  return <svg className="home-sky" viewBox="0 0 12 9" shapeRendering="crispEdges" aria-hidden>
    {rows.flatMap((row, y) => [...row].map((tone, x) => (tone === "." ? null : <rect key={`${x},${y}`} data-tone={tone} x={x} y={y} width="1" height="1" />)))}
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
  const draw = useCallback((field: Field) => {
    let previous: number | null = null;
    for (let x = 0; x < field.width; x += 1) {
      const at = Math.min(hours.length - 1, Math.max(0, x / field.width * hours.length - 0.5));
      const from = hours[Math.floor(at)].temperature;
      const to = hours[Math.min(hours.length - 1, Math.ceil(at))].temperature;
      const value = from + (to - from) * (at % 1);
      const top = Math.round((1 - (0.25 + 0.75 * (value - low) / span)) * (field.height - 2));
      column(field, x, top, field.height, 0, previous);
      previous = top;
    }
  }, [hours, low, span]);
  if (hours.length === 0) return null;
  return <>
    <ol className="home-hours">
      {hours.map((hour) => <li key={hour.time} title={clock(hour.time)}><Sky look={hour.look} night={hour.night} />
        <b>{degrees(hour.temperature)}</b><small>{clock(hour.time)}</small></li>)}
    </ol>
    <div className="home-chart home-warmth" aria-hidden><Dither tones={["var(--accent)"]} draw={draw} /></div>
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

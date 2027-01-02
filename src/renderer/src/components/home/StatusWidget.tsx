import { useEffect, useState } from "react";
import type { ServicePart, ServiceStatus } from "@shared/home-data";
import { HOME_STATUS_SERVICES, type HomeStatusService, type HomeWidget, type HomeWidgetSettings } from "@shared/home-layout";
import { Card, Figure, Quiet } from "./card";
import { useWhileVisible } from "./feeds";

const NAMES: Record<HomeStatusService, string> = { claude: "Claude", openai: "OpenAI", github: "GitHub" };
const WORDS: Record<ServicePart, string> = { up: "Up", slow: "Degraded", down: "Down", maintenance: "Maintenance" };
const SMALL_PARTS = 12;

export default function StatusWidget({ item }: { item: HomeWidget }) {
  const services = item.settings?.services ?? HOME_STATUS_SERVICES;
  const key = services.join(",");
  const [answer, setAnswer] = useState<ServiceStatus[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [epoch, setEpoch] = useState(0);
  const again = () => setEpoch((value) => value + 1);
  useWhileVisible(again, 5 * 60_000);
  useEffect(() => {
    if (!key) return;
    let current = true;
    window.spark.home.status(key.split(",") as HomeStatusService[]).then(
      (next) => { if (current) { setAnswer(next); setFailed(false); } },
      () => { if (current) setFailed(true); },
    );
    return () => { current = false; };
  }, [key, epoch]);
  if (!key) return <Card icon="status" title="Status"><Quiet>No service chosen. Edit widgets to choose some.</Quiet></Card>;
  if (!answer) return <Card icon="status" title="Status"><Quiet retry={failed ? again : undefined}>{failed ? "Could not read the status pages." : "Reading the status pages…"}</Quiet></Card>;
  const shown = answer.filter(({ service }) => key.split(",").includes(service));
  const unread = shown.filter(({ state }) => state === undefined);
  const parts = shown.flatMap(({ service, parts: list, state }) => (list.length ? list : state ? [{ name: NAMES[service], state }] : [])
    .map((part) => ({ ...part, service })));
  const up = parts.filter(({ state }) => state === "up").length;
  // What is not up must never be among the ones left out.
  const ordered = [...parts.filter(({ state }) => state !== "up"), ...parts.filter(({ state }) => state === "up")];
  const limit = item.size === "wide" ? SMALL_PARTS * 2 : SMALL_PARTS;
  const listed = ordered.slice(0, ordered.length > limit ? limit - 1 : limit);
  return <Card icon="status" title="Status" note={unread.length ? `${unread.map(({ service }) => NAMES[service]).join(", ")} not reachable` : "All reachable"}>
    {parts.length ? <>
      <Figure value={`${up}/${parts.length}`} words="services up" right={shown.filter(({ state }) => state && state !== "up").map(({ service, state }) => `${NAMES[service]}: ${WORDS[state ?? "slow"].toLowerCase()}`).join(", ") || undefined} />
      <ul className="home-parts">
        {listed.map((part) => <li key={`${part.service}:${part.name}`} data-state={part.state} title={`${NAMES[part.service]}, ${part.name}: ${WORDS[part.state]}`}>
          <i aria-hidden /><span>{part.name}</span>{part.state !== "up" && <span className="spark-sr-only">: {WORDS[part.state]}</span>}</li>)}
        {ordered.length > listed.length && <li className="is-more"><span>and {ordered.length - listed.length} more</span></li>}
      </ul>
    </> : <Quiet retry={again}>Could not read the status pages.</Quiet>}
  </Card>;
}

export function StatusSettings({ value, change }: { value: HomeWidgetSettings; change: (next: HomeWidgetSettings) => void }) {
  const chosen = value.services ?? HOME_STATUS_SERVICES;
  return <fieldset className="home-settings"><legend>Services</legend>
    {HOME_STATUS_SERVICES.map((id) => <label key={id} className="home-check"><input type="checkbox" checked={chosen.includes(id)}
      onChange={(event) => change({ ...value, services: HOME_STATUS_SERVICES.filter((service) => (service === id ? event.target.checked : chosen.includes(service))) })} />
      {NAMES[id]}</label>)}
  </fieldset>;
}

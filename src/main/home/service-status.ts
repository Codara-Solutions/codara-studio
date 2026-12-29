import type { ServicePart, ServiceStatus } from "@shared/home-data";
import { HOME_STATUS_SERVICES, type HomeStatusService } from "@shared/home-layout";
import { fetchJson, Kept, type FetchJson } from "./fetch-json";

// The public status pages of the services agents depend on. All three answer
// in the Statuspage summary format.

const PAGES: Record<HomeStatusService, string> = {
  claude: "https://status.claude.com/api/v2/summary.json",
  openai: "https://status.openai.com/api/v2/summary.json",
  github: "https://www.githubstatus.com/api/v2/summary.json",
};
const TTL_MS = 5 * 60_000;
const MAX_PARTS = 60;

const STATE: Record<string, ServicePart> = {
  operational: "up", degraded_performance: "slow", partial_outage: "down", major_outage: "down", under_maintenance: "maintenance",
};
const RANK: Record<ServicePart, number> = { up: 0, maintenance: 1, slow: 2, down: 3 };

const record = (value: unknown): Record<string, unknown> => (value && typeof value === "object" ? value as Record<string, unknown> : {});

export function parseServiceStatus(service: HomeStatusService, answer: unknown): ServiceStatus | null {
  const root = record(answer);
  if (!Array.isArray(root.components)) return null;
  const parts = new Map<string, ServicePart>();
  for (const entry of root.components) {
    const { name, status, group, only_show_if_degraded: quiet } = record(entry);
    const state = typeof status === "string" && Object.hasOwn(STATE, status) ? STATE[status] : undefined;
    if (typeof name !== "string" || !name.trim() || !state || group === true) continue;
    // Statuspage puts notes such as "Visit www.example.com" among the parts.
    if (state === "up" && (quiet === true || /^visit /i.test(name))) continue;
    const label = name.trim().slice(0, 80);
    const known = parts.get(label);
    if (known === undefined || RANK[state] > RANK[known]) parts.set(label, state);
  }
  const { description, indicator } = record(root.status);
  const worst = [...parts.values()].reduce<ServicePart>((a, b) => (RANK[b] > RANK[a] ? b : a), "up");
  // The page can report an incident that touches none of its parts.
  const page: ServicePart = indicator === "major" || indicator === "critical" ? "down"
    : indicator === "minor" ? "slow" : indicator === "maintenance" ? "maintenance" : "up";
  return {
    service,
    state: RANK[page] > RANK[worst] ? page : worst,
    ...(typeof description === "string" && description ? { headline: description.slice(0, 120) } : {}),
    parts: [...parts].slice(0, MAX_PARTS).map(([name, state]) => ({ name, state })),
  };
}

export class ServiceStatusReader {
  private readonly kept: Kept<ServiceStatus>;

  constructor(private readonly fetchJsonFrom: FetchJson = fetchJson, now: () => number = Date.now) {
    this.kept = new Kept(TTL_MS, 8, now);
  }

  read(services: unknown): Promise<ServiceStatus[]> {
    const wanted = HOME_STATUS_SERVICES.filter((id) => Array.isArray(services) && services.includes(id));
    return Promise.all(wanted.map((service) => this.kept.get(service, async () => {
      const status = parseServiceStatus(service, await this.fetchJsonFrom(PAGES[service]));
      if (!status) throw new Error("unreadable");
      return status;
    }).then(({ value }) => value, (): ServiceStatus => ({ service, parts: [] }))));
  }
}

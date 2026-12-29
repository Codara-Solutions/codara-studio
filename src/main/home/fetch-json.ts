// The only way out to the network for the home page. Every address is built
// by the caller from a fixed host; a redirect, a slow answer or a large one
// is refused. Nothing about the user, the project or the accounts is sent.

const HOSTS: ReadonlySet<string> = new Set([
  "api.open-meteo.com", "geocoding-api.open-meteo.com",
  "status.claude.com", "status.openai.com", "www.githubstatus.com",
]);
const TIMEOUT_MS = 8_000;
const MAX_BYTES = 512 * 1024;

export type FetchJson = (url: string) => Promise<unknown>;

export async function fetchJson(url: string): Promise<unknown> {
  const { protocol, hostname } = new URL(url);
  if (protocol !== "https:" || !HOSTS.has(hostname)) throw new Error("This address is not allowed.");
  const response = await fetch(url, {
    redirect: "error", credentials: "omit", headers: { accept: "application/json" }, signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`${hostname} answered ${response.status}`);
  const chunks: Uint8Array[] = [];
  let size = 0;
  if (response.body) {
    for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
      size += chunk.byteLength;
      if (size > MAX_BYTES) throw new Error(`${hostname} sent too much`);
      chunks.push(chunk);
    }
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
}

/** Answers kept in memory, one request at a time for each key. */
export class Kept<T> {
  private readonly answers = new Map<string, { at: number; value: T }>();
  private readonly running = new Map<string, Promise<{ at: number; value: T }>>();

  constructor(private readonly ttlMs: number, private readonly max = 24, private readonly now: () => number = Date.now) {}

  get(key: string, load: () => Promise<T>): Promise<{ at: number; value: T }> {
    const known = this.answers.get(key);
    const age = known ? this.now() - known.at : Infinity;
    if (known && age >= 0 && age < this.ttlMs) return Promise.resolve(known);
    const running = this.running.get(key);
    if (running) return running;
    const next = load().then((value) => {
      const answer = { at: this.now(), value };
      this.answers.delete(key);
      this.answers.set(key, answer);
      if (this.answers.size > this.max) this.answers.delete(this.answers.keys().next().value!);
      return answer;
    }).finally(() => this.running.delete(key));
    this.running.set(key, next);
    return next;
  }
}

// Native Pi uses the user's agent directory. Cora's subscription store and
// Pi's own auth.json are separate, and neither is a source of proxy credentials.
import { createHmac, randomBytes } from "node:crypto";
import { promises as fs } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import type { PiProviderEdit, PiProviderList, PiProviderTarget } from "@shared/pi-providers";
import { readLimitedText } from "./agent-cli-updates/latest-version";
import { writeFileAtomic } from "./fs-atomic";
import type { IpcHandle } from "./ipc";
import { assertCodaraOwnedWrite } from "./outside-write-guard";
import { piAgentDir } from "./pi-session-tracker";

type Dict = Record<string, unknown>;
const record = (v: unknown): v is Dict => !!v && typeof v === "object" && !Array.isArray(v);
const MAX_FILE = 8 * 1024 * 1024;
const CHANGED = "Pi’s configuration changed. Review the current providers and try again.";
class PiIssue extends Error {}

// Only these messages can cross IPC. File, JSON and HTTP errors can all
// include the provider URL, authorization headers or pieces of models.json.
function message(error: unknown, fallback: string): string {
  return error instanceof PiIssue ? error.message : fallback;
}

function displayable(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 512
    && !/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]|:\/\//.test(value);
}

function models(provider: Dict): Dict[] {
  if (provider.models === undefined) return [];
  if (!Array.isArray(provider.models) || !provider.models.every(record)) {
    throw new PiIssue("Check the models array in Pi’s models.json.");
  }
  return provider.models;
}

// Mirror Pi's interpolation, but never start a shell to look up a key.
// A simple !cat of one file in the user's home needs no command execution.
async function resolveValue(value: unknown): Promise<string> {
  const unavailable = new PiIssue("Check Pi’s key or header settings. Studio never runs credential commands.");
  if (typeof value !== "string") throw unavailable;
  if (!value.startsWith("!")) {
    return value.replace(/\$(\$|!|\{[A-Za-z_]\w*\}|[A-Za-z_]\w*)/g, (_, token: string) => {
      if (token === "$" || token === "!") return token;
      const variable = process.env[token.replace(/[{}]/g, "")];
      if (!variable) throw unavailable;
      return variable;
    });
  }
  const match = /^!cat +((?:~\/|\$HOME\/|\$\{HOME\}\/|\/)[A-Za-z0-9._/-]+)$/.exec(value);
  if (!match) throw unavailable;
  const path = await fs.realpath(match[1].replace(/^(?:~|\$HOME|\$\{HOME\})\//, () => homedir() + "/"));
  const child = relative(await fs.realpath(homedir()), path);
  const stat = await fs.stat(path);
  if (isAbsolute(child) || child.startsWith(".." + sep) || !stat.isFile() || stat.size > 16384) throw unavailable;
  const key = (await fs.readFile(path, "utf8")).trim();
  if (!key || /[\r\n]/.test(key)) throw unavailable;
  return key;
}

function apiFor(provider: Dict): string | undefined {
  if (typeof provider.api === "string") return provider.api;
  const apis = new Set(models(provider).map((model) => model.api));
  const [api] = apis;
  return apis.size === 1 && typeof api === "string" ? api : undefined;
}

async function discover(provider: Dict): Promise<string[]> {
  const api = apiFor(provider);
  const anthropic = api === "anthropic-messages";
  const google = api === "google-generative-ai";
  if (typeof provider.baseUrl !== "string" ||
      !(anthropic || google || api === "openai-completions" || api === "openai-responses")) {
    throw new PiIssue("This provider needs a compatible base URL and API to list models.");
  }
  const url = new URL(provider.baseUrl);
  const local = ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
  if (url.username || url.password || !(url.protocol === "https:" || (local && url.protocol === "http:"))) {
    throw new PiIssue("Model discovery requires HTTPS or a local server.");
  }
  const base = url.pathname.replace(/\/+$/, "");
  const version = google ? "/v1beta" : "/v1";
  url.pathname = (base || version) + "/models";
  const headers = new Headers({ accept: "application/json" });
  if (anthropic) headers.set("anthropic-version", "2023-06-01");
  const key = provider.apiKey ? await resolveValue(provider.apiKey) : "";
  const secrets = [key];
  if (key) {
    if (google) headers.set("x-goog-api-key", key);
    else if (anthropic && !provider.authHeader) headers.set("x-api-key", key);
    else headers.set("authorization", "Bearer " + key);
  }
  if (record(provider.headers)) {
    for (const [name, value] of Object.entries(provider.headers)) {
      if (/^(host|connection|content-length|transfer-encoding|proxy-authorization)$/i.test(name)) continue;
      const resolved = await resolveValue(value);
      headers.set(name, resolved);
      secrets.push(resolved);
    }
  }

  const signal = AbortSignal.timeout(10_000);
  const ids = new Set<string>();
  let remaining = MAX_FILE;
  for (let page = 0; page < 32; page++) {
    const response = await fetch(url, { signal, headers, redirect: "error", credentials: "omit" });
    if (!response.ok) {
      await response.body?.cancel();
      throw new PiIssue("The provider could not list models (HTTP " + response.status + ").");
    }
    const text = await readLimitedText(response, remaining);
    remaining -= Buffer.byteLength(text);
    const body: unknown = JSON.parse(text);
    const data = record(body) ? body.data ?? body.models : body;
    if (!Array.isArray(data)) throw new PiIssue("The provider returned an unsupported model list.");
    for (const entry of data) {
      const value = record(entry) ? entry.id ?? (google ? entry.name : undefined) : entry;
      if (!displayable(value)) continue;
      const id = google ? value.replace(/^models\//, "") : value;
      if (!id || id.startsWith("-") || secrets.some((s) => id === s || (s.length >= 8 && id.includes(s)))) continue;
      ids.add(id);
      if (ids.size > 10_000) throw new PiIssue("The provider returned more than 10,000 models.");
    }
    // Only advance a cursor on the same origin. Never follow a server-supplied link.
    if (record(body) && displayable(body.nextPageToken)) url.searchParams.set("pageToken", body.nextPageToken);
    else if (record(body) && body.has_more === true && displayable(body.last_id)) url.searchParams.set("after_id", body.last_id);
    else return [...ids].sort();
  }
  throw new PiIssue("The model list has too many pages.");
}

export function registerPiProvidersIpc(handle: IpcHandle): void {
  // A file revision prevents a stale confirmation from targeting a replacement
  // provider with the same ID. The digest cannot be used to guess a stored key.
  const salt = randomBytes(32);
  const catalog = new Map<string, { discovered?: string[]; issue?: string }>();
  let revision = "";
  let editing = false;

  async function load() {
    const path = join(piAgentDir(), "models.json");
    const stat = await fs.lstat(path).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
      return null;
    });
    if (stat && (!stat.isFile() || stat.size > MAX_FILE)) {
      throw new PiIssue("Pi’s models.json must be a regular file under 8 MB.");
    }
    const raw = stat ? await fs.readFile(path, "utf8") : "{}";
    const file: unknown = JSON.parse(raw);
    if (!record(file) || (file.providers !== undefined && !record(file.providers))) {
      throw new PiIssue("Check the providers object in Pi’s models.json.");
    }
    const providers = (file.providers ?? {}) as Dict;
    const hash = createHmac("sha256", salt).update(path).update(raw).digest("hex");
    if (hash !== revision) catalog.clear();
    revision = hash;
    const list: PiProviderList = {
      revision,
      providers: Object.entries(providers).flatMap(([id, provider]) => {
        if (!displayable(id) || !record(provider)) return [];
        const configured = models(provider).map((model) => model.id).filter(displayable);
        return [{
          id, name: displayable(provider.name) ? provider.name : id,
          configured: [...new Set(configured)], ...catalog.get(id),
        }];
      }),
    };
    return { file, providers, path, raw, list };
  }

  async function list(error?: string, backup?: string): Promise<PiProviderList> {
    try {
      return { ...(await load()).list, error, backup };
    } catch (e) {
      return { revision: "", providers: [], error: message(e, "Could not read Pi’s models.json. Check the file and retry.") };
    }
  }

  async function current(input: PiProviderTarget) {
    const state = await load();
    const row = state.list.providers.find((p) => p.id === input?.id);
    const provider = state.providers[input?.id];
    if (!row || !record(provider) || input.revision !== state.list.revision) throw new PiIssue(CHANGED);
    return { ...state, provider, row };
  }

  handle("pi-providers:list", () => list());
  handle("pi-providers:refresh", async (_, input: PiProviderTarget) => {
    try {
      const { provider } = await current(input);
      try {
        const discovered = await discover(provider);
        if (input.revision === revision) catalog.set(input.id, { discovered });
      } catch (e) {
        const issue = message(e, "Could not reach the model list. Check the endpoint and credentials.");
        if (input.revision === revision) catalog.set(input.id, { issue });
      }
      return list();
    } catch (e) {
      return list(message(e, "Could not load the Pi provider."));
    }
  });
  handle("pi-providers:edit", async (_, input: PiProviderEdit & { confirmed: true }) => {
    if (editing || input?.confirmed !== true) return list("Review and confirm this change first.");
    editing = true;
    try {
      const { file, path, raw, providers, provider, row } = await current(input);
      const available = new Set(row.discovered);
      for (const id of row.configured) available.delete(id);
      if (input.action === "remove") {
        delete providers[row.id];
      } else if (input.action === "add" && Array.isArray(input.models) && input.models.length > 0
        && input.models.every((id) => available.has(id))) {
        const additions = [...new Set(input.models)].map((id) =>
          provider.api ? { id } : { id, api: apiFor(provider) });
        provider.models = [...models(provider), ...additions];
      } else {
        return list("Refresh the provider and select models from its list.");
      }

      // Never use an outside-write capability to bypass another CLI's home,
      // including a PI_CODING_AGENT_DIR that points into one through a link.
      assertCodaraOwnedWrite(path);
      const backup = "models.json." + Date.now() + "." + randomBytes(4).toString("hex") + ".bak";
      const next = JSON.stringify(file, null, 2) + "\n";
      if (Buffer.byteLength(next) > MAX_FILE) throw new PiIssue("The updated file would exceed 8 MB.");
      await writeFileAtomic(join(dirname(path), backup), raw, { mode: 0o600 });
      await current(input);
      await writeFileAtomic(path, next, { mode: 0o600 });
      if (input.action === "add" && (await load()).raw === next) {
        catalog.set(row.id, { discovered: row.discovered });
      }
      return list(undefined, backup);
    } catch (e) {
      return list(message(e, "Could not safely update Pi’s models.json. Check its location and permissions."));
    } finally {
      editing = false;
    }
  });
}

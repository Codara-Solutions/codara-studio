import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage } from "node:http";
import { join } from "node:path";
import { clipboard, safeStorage } from "electron";
import type { GitHubWebhookStatus } from "@shared/github";
import { codaraHome } from "./codara-home";
import { writeFileAtomic } from "./fs-atomic";
import { readRegularFileSync } from "./read-regular-file-sync";

const PORT = 43941;
const MAX_BYTES = 2 * 1024 * 1024;
const keyFile = () => join(codaraHome(), "github-webhooks.enc");

// Each repository gets a different signing secret, created only on Copy.
// Never overwrite unreadable keys or fall back to plaintext.
function readKeys(): Map<string, string> {
  if (process.env.CODARA_DISABLE_KEYCHAIN === "1" || !safeStorage.isEncryptionAvailable() ||
      (process.platform === "linux" && safeStorage.getSelectedStorageBackend() === "basic_text")) {
    throw new Error("No keyring");
  }
  try {
    const bytes = Buffer.from(readRegularFileSync(keyFile(), 256 * 1024), "base64");
    const keys = new Map<string, string>(JSON.parse(safeStorage.decryptString(bytes)));
    for (const value of keys.values()) {
      if (typeof value !== "string" || !/^[0-9a-f]{64}$/.test(value)) throw new Error("Invalid key");
    }
    return keys;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return new Map();
    throw error;
  }
}

interface Delivery {
  repository?: { full_name?: string };
  sender?: { login?: string };
  ref?: string;
  before?: string;
  after?: string;
  action?: string;
  pull_request?: { number?: number; title?: string; draft?: boolean; updated_at?: string;
    head?: { ref?: string; sha?: string } };
}

// Only the body is signed. Check that the event header matches its shape,
// and build links locally, as anyone with the signing secret can send data.
function toEvent(body: Delivery, type: string, key: string, id: string) {
  if (typeof body.sender?.login !== "string" || !body.sender.login || body.sender.login.length > 128) return null;
  const actor = { login: body.sender.login };
  if (type === "push" && typeof body.ref === "string" && body.ref.length <= 1024 && body.ref.startsWith("refs/heads/") &&
      [body.before, body.after].every((sha) => typeof sha === "string" && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(sha))) {
    return { type: "PushEvent", id, actor, payload: { ref: body.ref, before: body.before, head: body.after } };
  }
  const pr = body.pull_request;
  const number = pr?.number;
  if (type === "pull_request" && pr && typeof body.action === "string" && body.action.length < 64 &&
      typeof number === "number" && Number.isSafeInteger(number) && number > 0) {
    // The full PR can be megabytes. Keep only the notification fields in the queue.
    const text = (value: unknown) => typeof value === "string" ? value.slice(0, 1024) : undefined;
    return { type: "PullRequestEvent", id, actor, payload: { action: body.action,
      pull_request: { number, title: text(pr.title), draft: pr.draft === true, updated_at: text(pr.updated_at),
        head: { ref: text(pr.head?.ref), sha: text(pr.head?.sha) }, html_url: `https://github.com/${key}/pull/${number}` } } };
  }
  return null;
}

// Bind only on loopback. A team that already has an HTTPS route can forward
// GitHub's original JSON and headers. Studio never creates a tunnel or hook.
export function listenForGitHubWebhooks(
  repositories: string[],
  deliver: (key: string, event: unknown) => void,
  port = PORT,
) {
  const active = new Set(repositories);
  let stopped = false;
  let error: string | undefined;
  let keys: Map<string, string> | undefined;
  let saving = false;
  try { keys = readKeys(); }
  catch { error = "Cannot read webhook keys. Check that the system keyring is available and unlocked."; }

  async function receive(request: IncomingMessage): Promise<number> {
    const { headers } = request;
    if (request.method !== "POST" || request.url !== "/github" || headers.origin ||
        headers["content-type"]?.split(";")[0] !== "application/json") return 400;
    const id = headers["x-github-delivery"];
    const type = headers["x-github-event"];
    const signature = headers["x-hub-signature-256"];
    if (typeof id !== "string" || !/^[a-zA-Z0-9-]{1,80}$/.test(id) || typeof type !== "string" ||
        typeof signature !== "string" || !/^sha256=[a-f0-9]{64}$/.test(signature)) return 403;
    if (Number(headers["content-length"]) > MAX_BYTES) return 413;
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of request) {
      size += chunk.length;
      if (size > MAX_BYTES) return 413;
      chunks.push(chunk);
    }
    const raw = Buffer.concat(chunks);
    const body = JSON.parse(raw.toString("utf8")) as Delivery;
    const name = body?.repository?.full_name;
    if (typeof name !== "string") return 400;
    const key = name.toLowerCase();
    const secret = keys?.get(key);
    if (stopped || !active.has(key) || !secret) return 403;
    const expected = createHmac("sha256", secret).update(raw).digest();
    if (!timingSafeEqual(expected, Buffer.from(signature.slice(7), "hex"))) return 403;
    if (seen.has(signature) || seen.has(id)) return 204;
    const event = toEvent(body, type, key, id);
    if (!event && (type !== "ping" || !("zen" in body))) return 204;
    seen.add(id);
    seen.add(signature);
    while (seen.size > 2048) seen.delete(seen.values().next().value!);
    last.set(key, Date.now());
    if (event) deliver(key, event);
    return 204;
  }

  const server = createServer({ requestTimeout: 10_000, headersTimeout: 5_000 }, (request, response) => {
    void receive(request).catch(() => 400).then((status) => response.writeHead(status, { connection: "close" }).end());
  });
  server.maxConnections = 8;
  server.on("error", () => { error = `Cannot listen on port ${port}. Direct checks still work.`; });
  if (keys) server.listen(port, "127.0.0.1", () => { if (stopped) server.close(); }).unref();

  return {
    stop() {
      stopped = true;
      server.close();
      server.closeAllConnections();
      keys = undefined;
    },
    status(): GitHubWebhookStatus {
      const address = server.address();
      return {
        url: address && typeof address !== "string" ? `http://127.0.0.1:${address.port}/github` : null,
        error,
        repositories: repositories.map((key) => ({
          key, configured: !!keys?.has(key), lastDelivery: last.get(key) ?? null,
        })),
      };
    },
    async copySecret(key: string): Promise<boolean> {
      if (saving || stopped || !server.listening || !keys || !active.has(key)) return false;
      saving = true;
      try {
        const existing = keys.get(key);
        const secret = existing ?? randomBytes(32).toString("hex");
        if (!existing) {
          const next = new Map(keys).set(key, secret);
          const serialized = JSON.stringify([...next]);
          const encrypted = safeStorage.encryptString(serialized);
          if (safeStorage.decryptString(encrypted) !== serialized) return false;
          await writeFileAtomic(keyFile(), encrypted.toString("base64"), { mode: 0o600 });
          if (stopped) return false;
          keys = next;
        }
        clipboard.writeText(secret);
        return true;
      } catch {
        return false;
      } finally {
        saving = false;
      }
    },
  };
}

// A workspace change or a quick toggle must not make an old signature new.
const seen = new Set<string>();
const last = new Map<string, number>();

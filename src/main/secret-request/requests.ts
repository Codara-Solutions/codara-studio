// The secrets agents wait for. The value comes in through answer(), goes to
// the file, and is kept nowhere: what the agent, the card and the log get is
// built from the request alone.

import { randomUUID } from "node:crypto";
import type { ChatCard, ChatVisual } from "@shared/chat-visuals";
import { text } from "@shared/chat-cards";
import type { SecretAnswer } from "@shared/secret-request";
import { HIDDEN, resolveSecretFile, saveSecret, SecretFileError } from "./env-file";
import { secretValueProblem } from "./env-text";
import { openSecretIds } from "./open";

// The MCP server waits a little longer (SECRET_TIMEOUT_MS in server.js),
// which stays under Codex's 11-minute tool limit.
export const SECRET_ASK_TIMEOUT_MS = 10 * 60_000;

type SecretCard = Extract<ChatCard, { type: "secret" }>;
type Outcome = NonNullable<SecretCard["outcome"]>;

export interface SecretRequestDeps {
  workspace: string;
  show(visual: ChatVisual): Promise<unknown>;
  log(line: string): void;
  signal?: AbortSignal;
  timeoutMs?: number;
}

interface Pending {
  save(value: string): Promise<void>;
  finish(outcome: Outcome): void;
  /** A click is being handled: a second one, or the clock, waits for it. */
  busy: boolean;
  /** The wait ended meanwhile, so a failed save is not tried again. */
  late?: true;
}

const pending = new Map<string, Pending>();

function readRequest(params: Record<string, unknown>): { name: string; reason: string; file: string; link?: string } {
  const name = params.name;
  if (typeof name !== "string" || !/^[A-Za-z_][A-Za-z0-9_]{0,99}$/.test(name)) {
    throw new SecretFileError("name must be a variable name such as API_KEY.");
  }
  const reason = text(params.reason, 300, "reason");
  const file = text(params.file, 1024, "file");
  // Emoji are joined with some of them, and a reason may have lines.
  if (HIDDEN.test(reason.replace(/[\n\t\u200c\u200d\ufe0f\u{e0020}-\u{e007f}\u{e0100}-\u{e01ef}]/gu, ""))) throw new SecretFileError("reason has characters that cannot be seen.");
  if (HIDDEN.test(file)) throw new SecretFileError("file must be one line without characters that hide what it is.");
  if (params.link === undefined) return { name, reason, file };
  let url: URL | null = null;
  try {
    const link = text(params.link, 500, "link");
    if (!HIDDEN.test(link)) url = new URL(link);
  } catch {
    // Refused below.
  }
  if (url?.protocol !== "https:" || url.username || url.password) throw new SecretFileError("link must be an https address.");
  return { name, reason, file, link: url.href };
}

/** Shows the card and waits for the user. Throws for a request that cannot be shown. */
export async function requestSecret(params: Record<string, unknown>, deps: SecretRequestDeps): Promise<Record<string, unknown>> {
  const { name, reason, file, link } = readRequest(params);
  const target = await resolveSecretFile(file, deps.workspace);
  const card: SecretCard = { type: "secret", name, reason, file: target.path, shown: target.shown, outside: target.outside, ...(link ? { link } : {}) };
  const visual: ChatVisual = { id: randomUUID(), title: `Secret: ${name}`, at: Date.now(), kind: "card", card };
  const outcome = await new Promise<Outcome>((resolve, reject) => {
    const end = () => {
      const entry = pending.get(visual.id);
      if (entry?.busy) entry.late = true;
      else finish("expired");
    };
    const finish = (value: Outcome) => {
      clearTimeout(timer);
      deps.signal?.removeEventListener("abort", end);
      openSecretIds.delete(visual.id);
      if (pending.delete(visual.id)) resolve(value);
    };
    const timer = setTimeout(end, deps.timeoutMs ?? SECRET_ASK_TIMEOUT_MS);
    openSecretIds.add(visual.id);
    pending.set(visual.id, { busy: false, finish, save: (value) => saveSecret(file, deps.workspace, target, name, value) });
    deps.signal?.addEventListener("abort", end, { once: true });
    if (deps.signal?.aborted) return end();
    deps.show(visual).catch((error) => {
      reject(error);
      finish("expired");
    });
  });
  deps.log(`${name}: ${outcome}`);
  await deps.show({ ...visual, card: { ...card, outcome } }).catch(() => undefined);
  const where = { name, file: target.path };
  if (outcome === "saved") return { saved: true, ...where, note: "The value is in the file. Use it from there without printing it." };
  if (outcome === "skipped") return { saved: false, reason: "skipped", ...where, note: "The user skipped this. Do not ask again unless they bring it up." };
  return { saved: false, reason: "no_answer", ...where, note: "The user did not answer in time. Go on without it, or ask again when they are back." };
}

/** The card's answer. Null skips. Only fixed texts and paths come back, never the value. */
export async function answerSecret(id: unknown, value: unknown): Promise<SecretAnswer> {
  const entry = typeof id === "string" ? pending.get(id) : undefined;
  if (!entry) return { ok: false, gone: true, error: "The agent no longer waits for this. Nothing was saved." };
  if (entry.busy) return { ok: false, error: "Still saving." };
  if (value === null) {
    entry.finish("skipped");
    return { ok: true };
  }
  const problem = secretValueProblem(value);
  if (problem) return { ok: false, error: problem };
  entry.busy = true;
  try {
    await entry.save(value as string);
  } catch (error) {
    entry.busy = false;
    if (entry.late) entry.finish("expired");
    return { ok: false, error: error instanceof SecretFileError ? error.message : "The file could not be written." };
  }
  entry.finish("saved");
  return { ok: true };
}

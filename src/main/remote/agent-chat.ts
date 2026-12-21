import { createHash } from "node:crypto";
import { classifyCodexScreen, classifyTail, stripAnsi } from "@shared/agent-patterns";
import { REMOTE_DELIVERY_UNKNOWN as waiting, type PaneChatAction, type PaneChatSnapshot, type PaneChatTarget } from "@shared/pane-chat";
import { plainTerminalText } from "@shared/terminal-text";
import { AgentComposerScreen } from "../agent-composer-screen";
import { redactCredentials } from "../diagnostics/redact";
import type { RemoteChatSource } from "./remote-pty";
import { CHAT_PROBE } from "./chat-probe";

type Pty = Pick<typeof import("../pty-manager"), "remoteChatSource" | "inputRevision">;
type Receipt = { identity: string; conversation: string; offset: number; hash: string };
const threads = new WeakMap<RemoteChatSource, RemoteChat>();
const changed = "Studio couldn’t verify the active agent. Check Terminal.";
const digest = (s: string) => createHash("sha256").update(s).digest("hex");
const safe = (text: string) => redactCredentials(plainTerminalText(stripAnsi(text)));
const count = (n: unknown) => Number.isSafeInteger(n) && Number(n) >= 0;

export function remoteChat(pty: Pty, target: PaneChatTarget) {
  const { paneId, runtime } = target;
  const source = pty.remoteChatSource(paneId);
  if (!source || !["codex", "claude", "pi", "omp", "grok"].includes(runtime)) return;
  let thread = threads.get(source);
  if (!thread) {
    thread = new RemoteChat(pty, paneId, runtime, source);
    threads.set(source, thread);
  }
  return thread.runtime === runtime ? thread : undefined;
}

function messagesOf(rows: unknown): PaneChatSnapshot["messages"] {
  if (!Array.isArray(rows)) return [];
  return rows.slice(-32).flatMap(row => {
    if (!Array.isArray(row)) return [];
    const [role, text, time] = row;
    if ((role !== "assistant" && role !== "user") || typeof text !== "string") return [];
    const at = typeof time === "string" ? Date.parse(time) : NaN;
    return [{ role, text: safe(text).slice(0, 16000), at: Number.isFinite(at) ? at : null }];
  });
}

async function emptyBox(screen: string, width: number, height: number) {
  if (!count(width) || !count(height) || width < 24 || width > 600 || height < 4 || height > 250 ||
      screen.split("\n").length > height || /\x1b(?!\[[\d;:]*m)/.test(screen)) return false;
  const cells = new AgentComposerScreen(width, height);
  try {
    cells.write(screen.replaceAll("\n", "\r\n"));
    await cells.settled();
    return cells.read("codex", width, height) === "empty";
  } finally {
    cells.dispose();
  }
}

class RemoteChat {
  private latest?: { snapshot: PaneChatSnapshot; channel: string; input: number; key: string; conversation: string; offset: number };
  private reading?: Promise<PaneChatSnapshot>;
  private pending?: Receipt;
  private receipt?: string;
  private sending = false;
  private epoch = 0;

  constructor(private pty: Pty, private id: string, readonly runtime: PaneChatTarget["runtime"], private source: RemoteChatSource) {}

  private current(channel: string, input: number) {
    return this.pty.remoteChatSource(this.id) === this.source && this.source.channelId() === channel &&
      this.pty.inputRevision(this.id) === input;
  }

  private route(channel: string) {
    const { name, createdAt, cwd } = this.source;
    return { name, createdAt, cwd, channel, runtime: this.runtime };
  }

  private unavailable(): PaneChatSnapshot {
    const last = this.latest?.snapshot;
    if (this.latest) this.latest.channel = "";
    return {
      identity: null, activity: null, state: "stalled", messages: last?.messages ?? [],
      refusal: this.pending ? waiting : this.source.channelId() ? changed : "Disconnected. Reconnect in Terminal.",
      remote: { ...last?.remote, host: this.source.host, stale: true, updated: last?.remote?.updated ?? 0,
        question: undefined, pending: !!this.pending },
    };
  }

  read(): Promise<PaneChatSnapshot> {
    const channel = this.source.channelId();
    if (!channel || this.sending) return Promise.resolve(this.unavailable());
    const last = this.latest;
    if (!this.pending && last && this.current(last.channel, last.input) && Date.now() - last.snapshot.remote!.updated < 1100) {
      return Promise.resolve(last.snapshot);
    }
    return this.reading ??= this.refresh(channel).catch(() => this.unavailable()).finally(() => { this.reading = undefined; });
  }

  private async refresh(channel: string): Promise<PaneChatSnapshot> {
    const input = this.pty.inputRevision(this.id);
    const epoch = this.epoch;
    const valid = () => this.current(channel, input) && epoch === this.epoch;
    const last = this.latest;
    const known = !this.pending && last && this.current(last.channel, last.input) ? last.key : undefined;
    const request = { ...this.route(channel), receipt: this.pending, known };
    const result = await this.source.run(CHAT_PROBE, request, valid);
    if (!valid() || result.code !== 0) return this.unavailable();
    const raw = JSON.parse(result.stdout);
    if (last && known && raw?.unchanged === known && last.snapshot.remote) {
      last.snapshot.remote.updated = Date.now();
      return last.snapshot;
    }
    if (typeof raw?.screen !== "string" || ![raw.key, raw.identity].every(s => typeof s === "string" && /^[a-f0-9]{64}$/.test(s))) {
      return this.unavailable();
    }
    const codex = this.runtime === "codex";
    const output = safe(raw.screen).trimEnd().slice(-32000);
    const footer = output.split("\n").slice(-14).join("\n");
    const state = classifyTail(this.runtime, footer);
    const ask = state === "blocked" || codex && /Would you like to (?:run|make|allow)|Yes, proceed|Press enter to confirm/i.test(footer);
    const question = ask ? footer.split("\n").find(line => /\?|allow once|waiting for|permission/i.test(line))?.trim().slice(0, 180)
      || "Review this request in Terminal." : undefined;
    const usage = Array.isArray(raw.usage) && raw.usage.length === 2 && raw.usage.every(count)
      ? raw.usage[0].toLocaleString() + " input · " + raw.usage[1].toLocaleString() + " output tokens"
      : footer.match(/(?:context\s+\d+% (?:used|left)|\d+% context left|[↑↓]\s*[\d.,]+k? tokens|[\d.]+%\/\d+k)/i)?.[0];
    const verified = codex && typeof raw.conversation === "string" && /^[a-f0-9]{64}$/.test(raw.conversation) && count(raw.offset);
    const screenState = codex ? classifyCodexScreen(output) : state;
    const working = screenState === "working";
    const idle = verified && raw.idle === true && screenState === "idle" && !ask && await emptyBox(raw.screen, raw.width, raw.height);
    if (!valid()) return this.unavailable();
    if (verified && this.pending && raw.received === true && raw.conversation === this.pending.conversation) {
      this.receipt = this.pending.identity;
      this.pending = undefined;
    }
    const snapshot: PaneChatSnapshot = {
      messages: verified ? messagesOf(raw.messages) : [],
      identity: verified ? digest(JSON.stringify([channel, raw.identity, raw.conversation, epoch])) : null,
      state: ask ? "blocked" : working ? "working" : "idle", activity: question ?? null,
      refusal: this.pending ? waiting : ask ? "Review the request in Terminal." : working ? "Working…" :
        idle ? null : verified ? "Check the prompt in Terminal." : "Read-only. Continue in Terminal.",
      remote: { host: this.source.host, updated: Date.now(), stale: false, output, usage, question,
        pending: !!this.pending, receipt: this.receipt },
    };
    this.latest = { snapshot, channel, input, key: raw.key, conversation: raw.conversation, offset: raw.offset };
    return snapshot;
  }

  async send(action: Extract<PaneChatAction, { kind: "send" }>): Promise<string | null> {
    const last = this.latest;
    if (this.runtime !== "codex" || !last || this.pending || this.sending || !last.snapshot.identity ||
        last.snapshot.identity !== action.identity || last.snapshot.refusal || last.snapshot.state !== "idle" ||
        Date.now() - last.snapshot.remote!.updated > 8000 || !this.current(last.channel, last.input)) return changed;
    const text = typeof action.text === "string" ? action.text.trim() : "";
    if (action.images || !text || text.length > 8000 || /^[!/]/.test(text) || plainTerminalText(text) !== text || text.includes("\t")) {
      return "Use Terminal for commands, attachments and long messages.";
    }
    this.sending = true;
    this.epoch++;
    const { channel, input, key, conversation, offset } = last;
    const valid = () => this.current(channel, input) && Date.now() - last.snapshot.remote!.updated <= 8000;
    this.pending = { identity: action.identity, hash: digest(text), conversation, offset };
    try {
      const result = await this.source.run(CHAT_PROBE, { ...this.route(channel), key, send: text }, valid);
      if (result.code === 3 && valid()) {
        this.pending = undefined;
        last.channel = "";
        return changed;
      }
      return result.code === 0 && result.stdout.trim() === "submitted" && valid() ? null : waiting;
    } catch {
      return waiting;
    } finally {
      this.sending = false;
    }
  }
}

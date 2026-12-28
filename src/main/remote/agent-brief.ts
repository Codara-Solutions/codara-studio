import { classifyCodexScreen, classifyTail, stripAnsi } from "@shared/agent-patterns";
import type { PaneAgentTarget, RemoteAgentBrief } from "@shared/pane-agent";
import { plainTerminalText } from "@shared/terminal-text";
import { redactCredentials } from "../diagnostics/redact";
import type { RemoteAgentSource } from "./remote-pty";
import { AGENT_PROBE } from "./agent-probe";

type Pty = Pick<typeof import("../pty-manager"), "remoteAgentSource" | "inputRevision">;
const readers = new WeakMap<RemoteAgentSource, BriefReader>();
const safe = (text: string) => redactCredentials(plainTerminalText(stripAnsi(text)));
const count = (n: unknown): n is number => Number.isSafeInteger(n) && Number(n) >= 0;

/** Null when the pane has no agent on another machine that can be read. */
export async function readRemoteAgentBrief(
  pty: Pty, { paneId, runtime }: Pick<PaneAgentTarget, "paneId" | "runtime">,
): Promise<RemoteAgentBrief | null> {
  const source = pty.remoteAgentSource(paneId);
  if (!source || !["codex", "claude", "pi", "omp", "grok"].includes(runtime)) return null;
  let reader = readers.get(source);
  if (reader?.runtime !== runtime) {
    reader = new BriefReader(pty, paneId, runtime, source);
    readers.set(source, reader);
  }
  return reader.read();
}

function messagesOf(rows: unknown): RemoteAgentBrief["messages"] {
  if (!Array.isArray(rows)) return [];
  return rows.slice(-32).flatMap(row => {
    if (!Array.isArray(row)) return [];
    const [role, text, time] = row;
    if ((role !== "assistant" && role !== "user") || typeof text !== "string") return [];
    const at = typeof time === "string" ? Date.parse(time) : NaN;
    return [{ role, text: safe(text).slice(0, 16000), at: Number.isFinite(at) ? at : null }];
  });
}

class BriefReader {
  private latest?: { brief: RemoteAgentBrief; channel: string; input: number; key: string };
  private reading?: Promise<RemoteAgentBrief>;

  constructor(private pty: Pty, private id: string, readonly runtime: PaneAgentTarget["runtime"], private source: RemoteAgentSource) {}

  private current(channel: string, input: number) {
    return this.pty.remoteAgentSource(this.id) === this.source && this.source.channelId() === channel &&
      this.pty.inputRevision(this.id) === input;
  }

  private unavailable(): RemoteAgentBrief {
    const last = this.latest?.brief;
    if (this.latest) this.latest.channel = "";
    return { messages: [], updated: 0, ...last, state: "stalled", host: this.source.host, stale: true, question: undefined };
  }

  read(): Promise<RemoteAgentBrief> {
    const channel = this.source.channelId();
    if (!channel) return Promise.resolve(this.unavailable());
    const last = this.latest;
    if (last && this.current(last.channel, last.input) && Date.now() - last.brief.updated < 1100) {
      return Promise.resolve(last.brief);
    }
    return this.reading ??= this.refresh(channel).catch(() => this.unavailable()).finally(() => { this.reading = undefined; });
  }

  private async refresh(channel: string): Promise<RemoteAgentBrief> {
    const input = this.pty.inputRevision(this.id);
    const valid = () => this.current(channel, input);
    const last = this.latest;
    const known = last && this.current(last.channel, last.input) ? last.key : undefined;
    const { name, createdAt, cwd, host } = this.source;
    const result = await this.source.run(AGENT_PROBE, { name, createdAt, cwd, channel, runtime: this.runtime, known }, valid);
    if (!valid() || result.code !== 0) return this.unavailable();
    const raw = JSON.parse(result.stdout);
    if (last && known && raw?.unchanged === known) {
      last.brief.updated = Date.now();
      return last.brief;
    }
    if (typeof raw?.screen !== "string" || typeof raw.key !== "string" || !/^[a-f0-9]{64}$/.test(raw.key)) return this.unavailable();
    const codex = this.runtime === "codex";
    const output = safe(raw.screen).trimEnd().slice(-32000);
    const footer = output.split("\n").slice(-14).join("\n");
    const state = classifyTail(this.runtime, footer);
    const ask = state === "blocked" || codex && /Would you like to (?:run|make|allow)|Yes, proceed|Press enter to confirm/i.test(footer);
    const question = ask ? footer.split("\n").find(line => /\?|allow once|waiting for|permission/i.test(line))?.trim().slice(0, 180)
      || "Review this request in the terminal." : undefined;
    const usage = Array.isArray(raw.usage) && raw.usage.length === 2 && raw.usage.every(count)
      ? raw.usage[0].toLocaleString() + " input · " + raw.usage[1].toLocaleString() + " output tokens"
      : footer.match(/(?:context\s+\d+% (?:used|left)|\d+% context left|[↑↓]\s*[\d.,]+k? tokens|[\d.]+%\/\d+k)/i)?.[0];
    const working = (codex ? classifyCodexScreen(output) : state) === "working";
    const brief: RemoteAgentBrief = {
      host, updated: Date.now(), stale: false, output, usage, question,
      state: ask ? "blocked" : working ? "working" : "idle", messages: messagesOf(raw.messages),
    };
    this.latest = { brief, channel, input, key: raw.key };
    return brief;
  }
}

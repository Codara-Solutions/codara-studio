import { randomUUID } from "node:crypto";
import { isAbsolute } from "node:path";
import { agentStepText } from "@shared/agent-step";
import { isSessionPane } from "@shared/agent-sessions";
import { backgroundWaitOf, isAwaited, saidAwaited, type BackgroundWait } from "@shared/background-wait";
import { parseCatchUpReport } from "@shared/catch-up";
import type { ChatEvent, ChatEventEnvelope, ChatItem, ChatRequest } from "@shared/chat-engine";
import { withoutImageMarks } from "@shared/image-marks";
import { signalAgentBoardChanged } from "../agent-board-signal";
import { latestSessionStart, recordSessionStart } from "../agent-session-registry";
import {
  describeToolCall, engineAgentClosed, engineAgentOpened, noteEngineAgent, type EngineAgentEvent,
} from "../terminal-agent-notify";
import type { OpenChat } from "./engine";
import { announceChatChanged, announceSessionChat, type ChatSession, type MessageAuthor, type PaneChats } from "./studio-panes";

type ToolItem = Extract<ChatItem, { type: "tool" }>;

interface Followed {
  chat: OpenChat;
  /** Messages already reported: the engine shows one again whenever it learns more about it. */
  prompts: Set<string>;
  running: Map<string, ToolItem>;
  background: Map<string, ToolItem>;
  /** What the agent said it waits for. */
  wait: BackgroundWait | null;
  /** The last error the agent wrote in the conversation during this turn. */
  error: string | null;
  /** A message went in since the last turn ended. */
  prompted: boolean;
  /** The session the notifier was told, and the one the registry has. */
  told: string | null;
  bound: string | null;
  session: ChatSession | null;
}

const anyRuns = ({ background, wait }: Followed, now: number): boolean => [...background.values()].some((item) => isAwaited(item, wait, now));

/** Where each CLI keeps a session, for the readers that open its file. */
export type FindTranscript = (runtime: OpenChat["runtime"], sessionId: string, cwd: string) => Promise<string | null>;

/**
 * Tells the rest of Studio what happens in open chats, through the entry
 * points a terminal agent's hooks and screen feed: the notifier (rail, alerts,
 * Catch-up, quit guard, keep-awake) and the session registry (search, titles,
 * inbox). Those keep their own rules; this only translates.
 */
export class StudioChats implements PaneChats {
  private readonly chats = new Map<string, Followed>();
  private readonly panes = new Map<string, Followed>();
  /** Who wrote a message Studio sends, until the engine shows it. */
  private readonly authors = new Map<string, MessageAuthor>();

  constructor(private readonly findTranscript: FindTranscript, private readonly deps: {
    /** The user wrote in this chat, here or on the phone. */
    userWrote?(chat: OpenChat): void;
    /** Panes whose chat, open or not, soon goes on by itself after a usage limit. */
    continuing?(now: number): string[];
  } = {}) {}

  opened(chat: OpenChat): void {
    const followed: Followed = { chat, prompts: new Set(), running: new Map(), background: new Map(), wait: null, error: null, prompted: false, told: chat.nativeSessionId, bound: null, session: null };
    this.chats.set(chat.id, followed);
    announceChatChanged(chat.id);
    if (chat.paneId === null) return;
    this.panes.set(chat.paneId, followed);
    engineAgentOpened(chat.paneId, { runtime: chat.runtime, sessionId: chat.nativeSessionId, cwd: chat.current.cwd });
  }

  inPane(paneId: string): OpenChat | null {
    return this.panes.get(paneId)?.chat ?? null;
  }

  session(chat: OpenChat): ChatSession | null {
    const session = this.chats.get(chat.id)?.session ?? null;
    return session && session.sessionId === chat.nativeSessionId ? session : null;
  }

  all(): OpenChat[] {
    return [...this.chats.values()].map(({ chat }) => chat);
  }

  work(now: number): { working: number; waking: number } {
    const count = { working: 0, waking: 0 };
    const continuing = new Set(this.deps.continuing?.(now));
    for (const followed of this.chats.values()) {
      const { chat } = followed;
      if (chat.phase !== "live") continue;
      const continues = chat.paneId !== null && continuing.delete(chat.paneId);
      const running = chat.working === "working" || anyRuns(followed, now);
      if (running) count.working += 1;
      else if (chat.working === null && (continues || chat.wakesSoon(now))) count.waking += 1;
    }
    count.waking += continuing.size;
    return count;
  }

  /** Chats a quit stops in the middle of something. Work left running counts only where the agent wakes for it. */
  cutOff(now: number): OpenChat[] {
    return [...this.chats.values()].filter((followed) => followed.chat.phase === "live" &&
      (followed.chat.working !== null || followed.chat.runtime === "claude" && anyRuns(followed, now))).map(({ chat }) => chat);
  }

  async send(chat: OpenChat, text: string, author: MessageAuthor, steer = false): Promise<string | null> {
    const clientId = randomUUID();
    if (author !== "user") this.authors.set(clientId, author);
    const result = await chat.send({ text }, { clientId, steer });
    if (!result.ok) {
      this.authors.delete(clientId);
      return result.error;
    }
    return result.value.delivery === "uncertain" ? "The agent may not have received the message. It was not sent again." : null;
  }

  /** Runs inside the engine's own event, after the chat took it in: only reads. */
  event({ id, event }: ChatEventEnvelope): void {
    const followed = this.chats.get(id);
    if (!followed) return;
    const { chat } = followed;
    const paneId = chat.paneId;
    // A chat that would not close can still end after another took its pane.
    if (paneId !== null && this.panes.get(paneId) === followed) this.translate(followed, paneId, event);
    announceChatChanged(id);
    if (event.type === "patch" && event.patch.state === "closed") {
      this.chats.delete(id);
      if (paneId !== null && this.panes.get(paneId) === followed) {
        this.panes.delete(paneId);
        engineAgentClosed(paneId);
      }
    }
  }

  private translate(followed: Followed, paneId: string, event: ChatEvent): void {
    const { chat } = followed;
    const note = (entry: EngineAgentEvent) => noteEngineAgent(paneId, entry);
    switch (event.type) {
      case "item":
        return this.item(followed, note, event.item);
      case "remove-items":
        for (const gone of event.ids) {
          followed.running.delete(gone);
          if (followed.background.delete(gone)) this.background(followed, note);
        }
        return;
      case "turn-started":
        followed.error = null;
        return note({ type: "turn" });
      case "turn-ended": {
        followed.running.clear();
        // The state that follows says why the agent stopped.
        if (chat.phase === "failed" || chat.current.turnId !== null) return;
        void this.bind(followed, "stop");
        const status = chat.phase !== "live" ? "stopped" : event.status;
        const message = lastWords(chat.current.items, event.turnId);
        this.sessionTurn(followed, paneId, status, status === "error" ? followed.error ?? message : message, event.at);
        return note({ type: "turn-end", status, message, error: followed.error });
      }
      case "request":
      case "request-closed":
        if (chat.current.state === "waiting") this.waiting(followed, note);
        return;
      case "patch":
        return this.patch(followed, note, event.patch);
      case "delta":
        return;
    }
  }

  private item(followed: Followed, note: (event: EngineAgentEvent) => void, item: ChatItem): void {
    if (item.type === "user") {
      if (!item.clientId || followed.prompts.has(item.clientId)) return;
      followed.prompts.add(item.clientId);
      followed.prompted = true;
      const author = this.authors.get(item.clientId);
      this.authors.delete(item.clientId);
      const { chat } = followed;
      if (!author || author === "user") this.deps.userWrote?.(chat);
      if (!author && chat.paneId && isSessionPane(chat.paneId)) announceSessionChat({ type: "user-prompt", chat });
      note({
        type: "prompt", text: withoutImageMarks(item.text, item.images?.length ?? 0), ...(author && author !== "user" ? { author } : {}), ...(item.steered ? { steered: true } : {}),
      });
    } else if (item.type === "notice" && item.level === "error") {
      followed.error = item.text;
    } else if (item.type === "tool") {
      this.tool(followed, note, item);
    }
  }

  private tool(followed: Followed, note: (event: EngineAgentEvent) => void, item: ToolItem): void {
    const { running, background } = followed;
    const wait = backgroundWaitOf(item);
    if (wait && wait.at >= (followed.wait?.at ?? 0)) {
      followed.wait = wait;
      this.background(followed, note);
    }
    const listed = background.has(item.id);
    if (item.background && item.status === "running") {
      background.set(item.id, item);
      if (!listed) this.background(followed, note);
    } else if (background.delete(item.id)) this.background(followed, note);

    if (item.status === "running" && !item.background) {
      const known = running.has(item.id);
      running.set(item.id, item);
      if (known) return;
      const [name, input] = asCall(item);
      // The agent's own step stays the headline while its subagent works.
      note({ type: "step", tool: describeToolCall(name, input), ...(item.parentId ? {} : { step: agentStepText(name, input) }) });
    } else if (running.delete(item.id) && running.size === 0) note({ type: "step", tool: null });
  }

  // Only Claude wakes by itself when such work ends, so only there does the
  // turn's end wait for it (the notifier's background work).
  private background({ chat, background, wait }: Followed, note: (event: EngineAgentEvent) => void): void {
    if (chat.runtime !== "claude") return;
    note({ type: "background", tasks: [...background.values()].map((item) => ({
      id: item.id, type: item.kind === "subagent" ? "agent" : "shell", description: item.title,
      ...(item.kind === "command" ? { command: item.title } : {}), awaited: saidAwaited(item, wait),
    })) });
  }

  private patch(followed: Followed, note: (event: EngineAgentEvent) => void, patch: Extract<ChatEvent, { type: "patch" }>["patch"]): void {
    const { chat } = followed;
    // A new chat learns its session while it starts, before its events go out.
    const sessionId = chat.nativeSessionId;
    if (sessionId && sessionId !== followed.told) {
      followed.told = sessionId;
      note({ type: "session", sessionId });
    }
    if (patch.nativeSessionId || patch.state) void this.bind(followed);
    if (patch.title !== undefined) signalAgentBoardChanged();
    switch (patch.state) {
      case "idle":
      case "working":
        return note({ type: "state", state: patch.state });
      case "waiting":
        return this.waiting(followed, note);
      case "failed":
        if (chat.paneId) this.sessionTurn(followed, chat.paneId, "error", chat.current.error ?? "The agent stopped.");
        return note({ type: "failed", message: chat.current.error ?? "The agent stopped." });
    }
  }

  private sessionTurn(followed: Followed, paneId: string, status: "done" | "error" | "stopped", message: string | null, at = Date.now()): void {
    const resumed = !followed.prompted;
    followed.prompted = false;
    if (isSessionPane(paneId)) announceSessionChat({ type: "turn-end", chat: followed.chat, status, message, resumed, at });
  }

  private waiting({ chat }: Followed, note: (event: EngineAgentEvent) => void): void {
    const request = chat.current.requests[0];
    if (request) note({ type: "waiting", question: questionOf(request) });
  }

  /**
   * Which session the pane is in, for what Studio reads from the CLI's own
   * files. Recorded once the agent has it, and again when its file appears:
   * some CLIs write the first line only after they answered.
   */
  private async bind(followed: Followed, source?: "stop"): Promise<void> {
    const { chat } = followed;
    const { nativeSessionId: sessionId, state, cwd } = chat.current;
    const { runtime, paneId, account } = chat;
    if (!sessionId || paneId === null || chat.phase !== "live" || state === "starting") return;
    if (followed.session?.sessionId !== sessionId) {
      followed.session = { runtime, sessionId, timestamp: new Date().toISOString(), active: true };
    }
    if (runtime === "grok" || runtime === "antigravity") return;
    if (followed.bound === sessionId && source !== "stop") return;
    const first = followed.bound !== sessionId;
    const switched = first && followed.bound !== null;
    followed.bound = sessionId;
    const known = () => {
      const record = latestSessionStart(paneId);
      return record?.runtime === runtime && record.sessionId === sessionId ? record.transcriptPath : undefined;
    };
    const record = (transcriptPath: string | undefined) => recordSessionStart({
      paneId, runtime, sessionId, cwd, timestamp: new Date().toISOString(),
      source: switched ? "clear" : first ? "startup" : "stop",
      ...(transcriptPath ? { transcriptPath } : {}),
      ...(runtime === "claude" ? { nativeClaudeProfileId: account } : { active: true }),
      ...(runtime === "codex" ? { nativeCodexProfileId: account } : {}),
    });
    if (first) record(known());
    if (known()) return;
    const path = await this.findTranscript(runtime, sessionId, cwd).catch(() => null);
    if (path && this.panes.get(paneId) === followed && chat.nativeSessionId === sessionId && !known()) record(path);
  }
}

/**
 * The answer of a turn: what the agent itself said last, not a subagent. A
 * Stop hook can make it add a line after its report, and what that report
 * asked the user must not be lost with it.
 */
function lastWords(items: readonly ChatItem[], turnId: string): string | null {
  let last: string | null = null;
  for (let index = items.length - 1; index >= 0; index--) {
    const item = items[index];
    if (item.type === "user") break;
    if (item.parentId || item.turnId !== turnId) continue;
    if ((item.type !== "assistant" && item.type !== "plan") || !item.text.trim()) continue;
    const report = parseCatchUpReport(item.text);
    if (last === null) {
      last = item.text;
      if (report.needs?.length) break;
    } else if (report.structured) return report.needs?.length ? `${item.text}\n\n${last}` : last;
  }
  return last;
}

export function questionOf(request: ChatRequest): string {
  switch (request.type) {
    case "approval":
      if (request.kind === "command" && request.detail) return `Permission to run ${request.detail}`;
      return request.title.trim().endsWith("?") ? request.title : `Permission for ${request.title}`;
    case "question": return request.questions[0]?.text ?? "Has a question for you.";
    case "plan": return "A plan is ready for your review.";
    case "elicitation": return request.message || `${request.server} asks for your input.`;
  }
}

/** A tool row as the call it stands for, so its line in the rail reads as a terminal agent's. */
function asCall(item: ToolItem): [name: string, input: Record<string, unknown>] {
  const { title, detail } = item;
  switch (item.kind) {
    // Some agents give the folder where Claude describes the command.
    case "command": return ["Bash", { command: title, ...(detail && !isAbsolute(detail) ? { description: detail } : {}) }];
    case "read": return ["Read", { file_path: detail && isAbsolute(detail) ? detail : title }];
    case "edit": return ["Edit", { file_path: item.changes?.[0]?.path ?? title }];
    case "search": return ["Grep", { pattern: title }];
    case "web": return /^https?:/i.test(title) ? ["WebFetch", { url: title }] : ["WebSearch", { query: title }];
    case "mcp": return item.mcp ? [`mcp__${item.mcp.server}__${item.mcp.tool}`, {}] : [title, {}];
    case "subagent": return ["Agent", { description: title }];
    case "tool": return [title, {}];
  }
}

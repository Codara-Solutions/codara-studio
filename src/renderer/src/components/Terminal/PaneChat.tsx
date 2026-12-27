import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { mergePaneChat, type PaneChatSnapshot, type PaneChatTarget } from "@shared/pane-chat";
import { SESSION_SEARCH_AGENT_LABEL } from "@shared/session-search";
import { plainTerminalText } from "@shared/terminal-text";
import { IS_WINDOWS } from "../../shortcuts/platform";
import Markdown, { MarkdownWorkspaceContext } from "../chat/Markdown";
import CopyMessageControl from "../chat/CopyMessageControl";
import SessionAgentMark from "../session-search/SessionAgentMark";
import { shouldCollapseUserMessage } from "../chat/turn-fold";
import PaneChatTimeline, { Working } from "./PaneChatTimeline";
import { useAnswerRows } from "./InlineAnswer";
import PaneChatTasks from "./PaneChatTasks";
import { CHAT_IMAGE_BYTES, CHAT_IMAGE_LIMIT, CHAT_IMAGE_TYPES, IMAGE_LIMIT_MESSAGE, imageLabel, imageSegments, labelChatImagePaths } from "@shared/pane-chat-images";
import { Picture } from "./PaneChatImages";
import { changedImages, editImages, pasteDraftImages, type DraftImage } from "./chatImageDraft";
import PaneChatComposer, { type ComposerAction } from "./PaneChatComposer";
import { readTerminalContext } from "./terminalContext";
import { findRevealRow, TERMINAL_REVEAL_EVENT, TERMINAL_REVEAL_FLASH_MS, type TerminalRevealDetail } from "./terminalReveal";

interface Props extends PaneChatTarget {
  cwd?: string | null;
  initialDraft?: { current: string; identity?: string | null };
  open: boolean;
  visible: boolean;
  active: boolean;
  paneControls?: React.ReactNode;
  sleepCard?: React.ReactNode;
  sessionCwd?: string;
  onUserInput(): void;
  onPaneAgentView(paneId: string, view: "terminal"): void;
}

function atBottom(viewport: HTMLElement): boolean {
  return viewport.scrollHeight - viewport.clientHeight - viewport.scrollTop < 36;
}

function screen(paneId: string): string {
  const snapshot = readTerminalContext(paneId);
  return snapshot && !snapshot.fromSelection ? snapshot.output.split("\n").slice(-32).join("\n") : "";
}

const shortTime = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" });

const rewindHelp: Record<PaneChatTarget["runtime"], string> = {
  codex: "Move your last message back to the composer and remove the reply? Files stay as they are.",
  claude: "In Claude Code, choose a message. Restore only the conversation to keep your files.",
  grok: "Choose a prompt in Grok. This can remove later turns immediately. Files stay as they are. If the picker doesn’t open, use /rewind.",
  omp: "Choose an earlier message in Oh My Pi. The original conversation stays available as a branch.",
  pi: "Choose your message in Pi’s Session Tree, then No summary if asked. Pi restores the prompt for editing. If needed, use /tree.",
  antigravity: "Choose a prompt and press R in transcript mode, or select it in the chat-only picker. Avoid /rewind and /undo, which also revert files.",
};

function UserMessage({ text, pictures }: { text: string; pictures?: DraftImage[] }) {
  const [expanded, setExpanded] = useState(false);
  const collapsible = shouldCollapseUserMessage(text);
  const parts = pictures && imageSegments(text, pictures.map(item => item.at));
  return (
    <div className="pane-chat-prompt">
      <div className={collapsible && !expanded ? "cora-user-md is-collapsed" : "cora-user-md"}>
        {parts && pictures ? <div role="group" aria-label="Sent images" className="pane-picture-flow">
          {parts.map((part, i) => <React.Fragment key={i}>
            {part && <Markdown text={part} />}
            {pictures[i] && <Picture file={pictures[i].file} index={i} />}
          </React.Fragment>)}
        </div> : <Markdown text={text} />}
      </div>
      {collapsible && <button className="cora-user-more" type="button" aria-expanded={expanded}
        onClick={() => setExpanded(!expanded)}>{expanded ? "Show less" : "Show full message"}</button>}
    </div>
  );
}

interface Submission {
  prompt: string;
  identity: string;
  before: string;
  output?: string;
  pictures?: DraftImage[];
  sentAt: number;
  recordedAt?: number;
}

// Native transcripts may omit image blocks from the caption. Other
// harnesses store a generated path. Compare prose only for a pending send.
function caption(text: string) {
  return labelChatImagePaths(text).replace(/\[Image #\d+\]/g, " ")
    .replace(/\s+/g, " ").trim();
}

// The rendered article also includes timestamps and action labels. Use
// the original message for Catch-up, including text hidden behind a fold.
const messageText = new WeakMap<HTMLElement, string>();

const ChatMessage = React.memo(function ChatMessage({ message, label, photo, latest, undo }: {
  message: PaneChatSnapshot["messages"][number];
  label: string;
  photo?: Submission;
  latest?: boolean;
  undo?: React.ReactNode;
}) {
  return <article className={latest ? "is-latest" : undefined} aria-label={message.role === "user" ? "You" : label}
    ref={(node) => { if (node) messageText.set(node, photo?.prompt ?? message.text); }}>
    {message.role === "user" ? <UserMessage text={photo?.prompt ?? message.text} pictures={photo?.pictures} />
      : <Markdown text={message.text} />}
    <div className={"pane-chat-author" + (message.role === "user" ? " is-user" : "")}>
      {message.at != null && Number.isFinite(new Date(message.at).getTime()) &&
        <time dateTime={new Date(message.at).toISOString()}>{shortTime.format(message.at)}</time>}
      <CopyMessageControl text={message.text} />
      {undo}
    </div>
  </article>;
});

type Page = Pick<PaneChatSnapshot, "messages" | "turns" | "earlier">;

function joinPages(older: Page, newer: Page): Page {
  const offset = older.messages.length;
  const turns = (newer.turns ?? []).map(turn => ({
    ...turn, index: turn.index + offset,
    steps: turn.steps.map(step => step.after === undefined ? step : { ...step, after: step.after + offset }),
  }));
  return {
    earlier: older.earlier,
    messages: older.messages.concat(newer.messages),
    turns: (older.turns ?? []).concat(turns),
  };
}

interface ReadingPosition {
  pinned: boolean;
  offset: number;
  generation: number;
  prefix?: Page;
}

const latestPosition: ReadingPosition = { pinned: true, offset: 0, generation: 0 };

// Main reuses message objects only across verified transcript appends. Keep
// the rows that roll off the live page while someone is reading, including
// the old page boundary. A rewind or replacement invalidates the whole trail.
function advance(position: ReadingPosition, prior: PaneChatSnapshot | null, delta: PaneChatSnapshot | null): ReadingPosition {
  const reuse = delta?.reuse;
  if (!prior || prior.identity !== delta?.identity || !reuse || reuse.start + reuse.count !== prior.messages.length) {
    return { ...latestPosition, generation: position.generation + 1 };
  }
  if (!reuse.start) return position;
  const offset = position.offset + reuse.start;
  if (position.pinned) return { ...position, offset };
  const rows = { earlier: prior.earlier, messages: prior.messages.slice(0, reuse.start),
    turns: prior.turns?.filter(turn => turn.index < reuse.start) };
  const prefix = position.prefix ? joinPages(position.prefix, rows) : rows;
  // Match the transcript's 120-message projection cap, even if a pane is
  // left open on an old reply while another process sends many more turns.
  if (prefix.messages.length > 120) return { ...latestPosition, offset, generation: position.generation + 1 };
  return { ...position, offset, prefix };
}

// Keep one browsed page above the live tail. Only cursor numbers pile up.
const EarlierMessages = React.memo(function EarlierMessages({
  paneId, runtime, sessionId, savedCwd, revision, before, label, setPinned, log, visible,
}: PaneChatTarget & { label: string; setPinned(pinned: boolean): void; log: React.RefObject<HTMLDivElement>; visible: boolean }) {
  const [page, setPage] = useState<PaneChatSnapshot | null>(null);
  const [trail, setTrail] = useState<number[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(false);
  const end = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    if (page) end.current?.scrollIntoView({ block: "end" });
  }, [page]);
  async function load(next: number[]) {
    if (loading) return;
    setError(false);
    if (!next.length) {
      setTrail([]);
      setPage(null);
      setPinned(true);
      return;
    }
    setLoading(true);
    const result = await window.spark.paneChat.read({ paneId, runtime, sessionId, savedCwd, revision, before: next.at(-1) }).catch(() => null);
    setLoading(false);
    if (!result?.messages.length || result.revision !== revision) return setError(true);
    setPinned(false);
    setTrail(next);
    setPage(result);
  }
  const earlier = page ? page.earlier : before;
  const older = () => { if (earlier) void load([...trail.slice(-127), earlier]); };
  useEffect(() => {
    const viewport = log.current;
    if (!viewport || !visible || !earlier || loading || error) return;
    const reveal = (event: WheelEvent) => {
      if (event.deltaY < 0 && viewport.scrollTop <= 1) older();
    };
    viewport.addEventListener("wheel", reveal, { passive: true });
    return () => viewport.removeEventListener("wheel", reveal);
  });
  return <>
    {earlier && <button className="pane-chat-history" type="button" disabled={loading}
      onClick={older}>{loading ? "Loading…" : "Earlier messages"}</button>}
    {error && <small role="status">Earlier messages are unavailable for this version of the conversation.</small>}
    {page && <PaneChatTimeline key={trail.at(-1)} messages={page.messages} turns={page.turns} live={false}
      renderMessage={(message, index) => <ChatMessage key={index} label={label} message={message} />} />}
    {page && <button className="pane-chat-history" type="button" ref={end} disabled={loading}
      onClick={() => void load(trail.slice(0, -1))}>{trail.length > 1 ? "Newer messages" : "Back to latest"}</button>}
  </>;
});

function matches(turn: Submission, message: PaneChatSnapshot["messages"][number]) {
  if (message.role !== "user") return false;
  if (!turn.pictures?.length) return message.text.trim() === turn.prompt;
  if (turn.recordedAt !== undefined && message.at !== turn.recordedAt) return false;
  if (message.at && message.at < turn.sentAt - 1000) return false;
  return caption(message.text) === caption(turn.prompt);
}

// A pane can remount after a layout change. Keep a small read-only tail,
// never a draft, send permission or rewind confirmation, across that gap.
const cached = new Map<string, PaneChatSnapshot>();

function PaneChat({ paneId, runtime, sessionId, cwd, sessionCwd, initialDraft, open, visible, active, paneControls, sleepCard, onPaneAgentView, onUserInput }: Props) {
  const asleep = !!sleepCard;
  const savedCwd = asleep ? sessionCwd || cwd || undefined : undefined;
  const onTerminal = useCallback(() => onPaneAgentView(paneId, "terminal"), [paneId, onPaneAgentView]);
  const cacheKey = JSON.stringify([paneId, runtime, sessionId]);
  const current = useRef<PaneChatSnapshot | null>(null);
  const [snapshot, setSnapshot] = useState<PaneChatSnapshot | null>(null);
  const [submissions, setSubmissions] = useState<Submission[]>([]);
  const [output, setOutput] = useState("");
  const [images, setImages] = useState<DraftImage[]>([]);
  const pendingCaret = useRef<number | null>(null);
  const [sentPictures, setSentPictures] = useState<Submission[]>([]);
  const [dragging, setDragging] = useState(false);
  const [draft, setDraft] = useState(() => initialDraft?.current ?? "");
  const [error, setError] = useState("");
  const [readFailed, setReadFailed] = useState(false);
  const [refreshKey, setRefreshKey] = useState(0);
  const [operation, setOperation] = useState<"send" | "rewind" | null>(null);
  const sending = operation !== null;
  const [confirmUndo, setConfirmUndo] = useState<{ identity: string; revision: number } | null>(null);
  const [position, setPosition] = useState(latestPosition);
  const { pinned, prefix, generation } = position;
  const offset = position.offset - (prefix?.messages.length ?? 0);
  const setPinned = useCallback((value: boolean) => {
    setPosition(previous => value === previous.pinned ? previous
      : { ...previous, pinned: value, prefix: undefined, generation: previous.generation + (value ? 1 : 0) });
  }, []);
  const composer = useRef<HTMLTextAreaElement>(null);
  const selection = useRef<[number, number] | null>(null);
  const log = useRef<HTMLDivElement>(null);
  const body = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (pendingCaret.current === null) return;
    composer.current?.setSelectionRange(pendingCaret.current, pendingCaret.current);
    pendingCaret.current = null;
  }, [draft, images]);

  const [draftOwner, setDraftOwner] = useState<string | null>(initialDraft?.identity ?? null);
  useLayoutEffect(() => {
    if (initialDraft) {
      initialDraft.current = draft;
      initialDraft.identity = draftOwner;
    }
  }, [draft, draftOwner, initialDraft]);
  const request = useRef(0);
  const label = runtime === "claude" ? "Claude Code" : SESSION_SEARCH_AGENT_LABEL[runtime];
  const display = useMemo(() => prefix && snapshot ? joinPages(prefix, snapshot) : snapshot, [prefix, snapshot]);
  const messages = display?.messages ?? [];
  const working = !asleep && snapshot?.state === "working";
  const identity = asleep || readFailed || snapshot?.state === "done" ? null : snapshot?.identity;
  const changed = (draft || images.length > 0) && draftOwner && identity && draftOwner !== identity;
  const notice = error || (readFailed ? `Can’t reach ${label}. Retrying…` : snapshot?.refusal) ||
    (changed ? "The session changed. Review your draft before sending." : "");
  const ready = !notice && snapshot?.state === "idle" && !!identity && !sending;
  const canStop = visible && working && !sending && !!identity && !snapshot?.refusal;
  const fallback = !messages.length;
  const lastPrompt = messages.findLast((message) => message.role === "user");
  const imageRewind = runtime === "codex" && !!snapshot?.lastPromptHasImage;
  const chatUndo = runtime === "codex" && !imageRewind;
  const canUndo = !IS_WINDOWS && !!identity && snapshot?.state === "idle" && !notice && !sending && !draft && !images.length &&
    (runtime === "antigravity" || imageRewind || !!lastPrompt && !!snapshot.revision);
  const confirming = canUndo && !!confirmUndo && confirmUndo.identity === identity && confirmUndo.revision === snapshot.revision;
  useEffect(() => {
    if (!confirming) setConfirmUndo(null);
  }, [confirming]);

  // A new CLI often discloses its session id only after the person starts
  // typing. Keep the draft, clear the old thread and verify its owner again.
  useLayoutEffect(() => {
    current.current = cached.get(cacheKey) ?? null;
    setSnapshot(current.current);
    setPosition(latestPosition);
    setReadFailed(false);
    setError("");
    setOutput("");
    setSubmissions([]);
    setSentPictures([]);
  }, [cacheKey]);

  // The old process's identity is useful for displaying sent pictures, but
  // cannot authorize actions on the new process before its first live read.
  useLayoutEffect(() => {
    if (!asleep) return;
    request.current++;
    setDragging(false);
    if (current.current) {
      current.current = { ...current.current, state: "done", refusal: null, rewindInput: undefined };
      setSnapshot(current.current);
    }
  }, [asleep]);

  // Hidden panes still receive PTY bytes. Only a visible Chat follows its
  // transcript, with at most one read in flight and no late reply after Send.
  useEffect(() => {
    if (!visible || sending) return;
    let timer: number;
    const id = ++request.current;
    const refresh = async () => {
      const prior = current.current;
      const delta = await window.spark.paneChat.read({
        paneId, runtime, sessionId, savedCwd, revision: prior?.revision, incremental: true,
      }).catch(() => null);
      if (request.current !== id) return;
      // One read catches the last turn of a pane that slept in the background.
      // A stopped CLI may no longer have a discoverable transcript.
      if (asleep) {
        const identity = prior?.identity ?? null;
        const tail = mergePaneChat(prior, delta);
        if (tail?.messages.length ? tail.messages !== prior?.messages : !prior) {
          setPosition(previous => advance(previous, prior, delta && { ...delta, identity }));
          current.current = { messages: [], activity: null, ...tail, identity, state: "done", refusal: null, rewindInput: undefined };
          setSnapshot(current.current);
        }
        return;
      }
      // Keep the transcript and draft on a failed read, but never send
      // against the old process identity until a fresh read confirms it.
      setReadFailed(!delta);
      if (!delta) {
        timer = window.setTimeout(refresh, 1400);
        return;
      }
      const next = mergePaneChat(prior, delta);
      if (next !== prior) {
        if (next?.messages !== prior?.messages) setPosition(previous => advance(previous, prior, delta));
        current.current = next;
        setSnapshot(next);
        cached.delete(cacheKey);
        if (sessionId && next?.identity && next.revision && next.messages.length) {
          cached.set(cacheKey, { messages: next.messages, turns: next.turns, revision: next.revision, earlier: next.earlier,
            identity: null, activity: null, refusal: null, state: "done" });
          if (cached.size > 12) cached.delete(cached.keys().next().value!);
        }
      }
      // Once the transcript owns a sent message, its optimistic bubble
      // must not return if the user later removes that turn in Terminal.
      if (next?.messages.length && next.messages !== prior?.messages) {
        setSentPictures(previous => {
          const last = previous.at(-1);
          if (!last || last.recordedAt !== undefined || last.identity !== next.identity) return previous;
          const found = next.messages.findLast(message => matches(last, message));
          return found?.at ? [...previous.slice(0, -1), { ...last, recordedAt: found.at }] : previous;
        });
        setSubmissions((previous) => {
          const last = previous.at(-1);
          if (!last || !next.messages.some((m) => matches(last, m))) return previous;
          return previous.filter((turn) => turn.identity !== last.identity);
        });
      }
      // The PTY includes the agent's prompt, status line and any unsent text.
      // Only a runtime without a transcript needs that fallback.
      const text = runtime === "antigravity" && next?.identity && !next.refusal && !next.revision ? screen(paneId) : "";
      setOutput(text);
      if (next?.identity && next.state === "idle") {
        setSubmissions((previous) => {
          const last = previous.at(-1);
          if (!last || last.identity !== next.identity || last.output !== undefined || !text || last.before === text) return previous;
          // agy exposes no role transcript. Keep only the screen that changed
          // after this submission, and label it as output in the timeline.
          const lines = last.before.split("\n");
          const after = text.split("\n");
          let i = 0;
          while (i < after.length && after[i] === lines[i]) i++;
          const delta = after.slice(i).join("\n").trim();
          return delta ? [...previous.slice(0, -1), { ...last, before: "", output: delta }] : previous;
        });
      }
      timer = window.setTimeout(refresh, next?.state === "working" || !next?.identity ? 650 : 1400);
    };
    void refresh();
    return () => { request.current++; window.clearTimeout(timer); };
  }, [paneId, runtime, sessionId, visible, sending, cacheKey, asleep, savedCwd, refreshKey]);

  const wasAsleep = useRef(asleep);
  useLayoutEffect(() => {
    const woke = wasAsleep.current && !asleep;
    wasAsleep.current = asleep;
    const node = composer.current;
    if (!active || !visible || !node || document.querySelector('[aria-modal="true"]')) return;
    // A wake takes a while. It must not pull the keyboard out of a field the
    // user has moved to since Resume.
    const focused = document.activeElement;
    if (!woke || !focused || focused === document.body) {
      node.focus({ preventScroll: true });
    }
    if (selection.current) node.setSelectionRange(...selection.current);
    return () => { selection.current = [node.selectionStart, node.selectionEnd]; };
  }, [active, visible, asleep]);

  useLayoutEffect(() => {
    if (!visible) return;
    const field = composer.current;
    // On a command handoff xterm checks for focused editors before the
    // browser has blurred the hidden composer.
    return () => { if (document.activeElement === field) field?.blur(); };
  }, [visible, asleep]);

  useLayoutEffect(() => {
    const viewport = log.current;
    if (!visible || !viewport || !body.current) return;
    const follow = () => {
      if (pinned) viewport.scrollTop = viewport.scrollHeight;
      else if (atBottom(viewport)) setPinned(true);
    };
    follow();
    const observer = new ResizeObserver(follow);
    observer.observe(viewport);
    observer.observe(body.current);
    return () => observer.disconnect();
  }, [pinned, visible]);

  useEffect(() => {
    if (!visible) return;
    let flash: Animation | undefined;
    const reveal = (event: Event) => {
      const detail = (event as CustomEvent<TerminalRevealDetail>).detail;
      if (detail?.paneId !== paneId) return;
      event.stopImmediatePropagation();
      flash?.cancel();
      const nodes = [...(body.current?.querySelectorAll<HTMLElement>("article") ?? [])];
      const row = findRevealRow(nodes.map((node) => ({ text: messageText.get(node) ?? "", wrapped: false })), detail.needles, "chat");
      const match = row && nodes[row.row];
      if (!match) return detail.reply("off-screen");
      setPinned(false);
      const fold = match.closest("details");
      if (fold) fold.open = true;
      match.querySelector<HTMLButtonElement>('.cora-user-more[aria-expanded="false"]')?.click();
      match.scrollIntoView({ block: "nearest", behavior: "instant" });
      flash = match.animate([{ background: "var(--accent-glow)" }, { background: "transparent" }], TERMINAL_REVEAL_FLASH_MS);
      detail.reply("shown");
    };
    window.addEventListener(TERMINAL_REVEAL_EVENT, reveal, true);
    return () => {
      flash?.cancel();
      window.removeEventListener(TERMINAL_REVEAL_EVENT, reveal, true);
    };
  }, [visible, paneId]);

  function change(text: string, cursor?: number) {
    if (cursor !== undefined && composer.current?.value !== text) pendingCaret.current = cursor;
    if (images.length) {
      const next = changedImages(draft, images, text, cursor ?? text.length);
      if (next.draft.length !== text.length || next.caret !== cursor) pendingCaret.current = next.caret;
      setImages(next.images);
      text = next.draft;
    }
    setDraft(text);
    if (!text || !images.length || !draftOwner) setDraftOwner(text ? identity ?? draftOwner : null);
    setError("");
  }

  function attach(files: File[]) {
    if (!files.length || sending) return;
    const node = composer.current;
    const updated = editImages(draft, images, node?.selectionStart ?? draft.length, node?.selectionEnd ?? draft.length, "", files);
    if (updated.draft.length > 32_000) return setError("Shorten the message to make room for an image.");
    const batch = updated.images.map(image => image.file);
    if (batch.length > CHAT_IMAGE_LIMIT || files.some(file => !file.size || !CHAT_IMAGE_TYPES.includes(file.type)) ||
        batch.reduce((sum, file) => sum + file.size, 0) > CHAT_IMAGE_BYTES) {
      setError(IMAGE_LIMIT_MESSAGE);
      return;
    }
    setDraft(updated.draft);
    setImages(updated.images);
    pendingCaret.current = updated.caret;
    if (!draftOwner) setDraftOwner(identity ?? null);
    setError("");
    composer.current?.focus({ preventScroll: true });
  }

  function finishOperation(refusal: string | null) {
    setOperation(null);
    setError(refusal ?? "");
    // A fast reply can batch both operation updates into one render. The
    // old read was invalidated, so restart polling even in that case.
    setRefreshKey(key => key + 1);
  }

  async function submit(action: ComposerAction): Promise<string | null> {
    if (!identity || (action.kind === "stop" ? !canStop : !ready)) return "Wait for the agent to finish, then try again.";
    const message = action.kind === "send" ? action.report ?? draft : draft;
    const text = action.kind === "command" ? action.text : plainTerminalText(message).trim();
    // The report instructions count toward main's limit but are not in the draft.
    if (action.kind === "send" && action.report && text.length > 32_000) {
      const long = `Shorten the report by ${(text.length - 32_000).toLocaleString("en-US")} characters.`;
      setError(long);
      return long;
    }
    const before = action.kind === "send" && runtime === "antigravity" ? screen(paneId) : "";
    request.current++;
    setOperation("send");
    const target = { paneId, runtime, sessionId, identity };
    const pictures = action.kind === "send" && images.length ? images.map(image => ({
      file: image.file, at: plainTerminalText(draft.slice(0, image.at)).trimStart().length,
    })) : undefined;
    const sentAt = Date.now();
    let refusal: string | null;
    try {
      const bytes = pictures && await Promise.all(pictures.map(async image => new Uint8Array(await image.file.arrayBuffer())));
      refusal = await window.spark.paneChat.act(action.kind === "stop"
        ? { ...target, kind: "stop" } : action.kind === "command" ? { ...target, kind: "command", text }
        : { ...target, kind: "send", text, images: bytes, imageOffsets: pictures?.map(image => image.at) });
    } catch {
      refusal = "Delivery could not be confirmed. Check Terminal.";
    }
    finishOperation(refusal);
    if (refusal) return refusal;
    onUserInput();
    if (action.kind === "stop") return null;
    if (action.kind === "send" || !action.keepDraft) {
      setDraft("");
      if (!images.length || pictures) setDraftOwner(null);
    }
    if (action.kind === "command") {
      onTerminal();
      return null;
    }
    const turn = { identity, prompt: text, before, pictures, sentAt };
    if (pictures) {
      setImages([]);
      setSentPictures(previous => {
        const keep = [...previous.slice(-5), turn];
        let size = keep.flatMap(item => item.pictures ?? []).reduce((sum, image) => sum + image.file.size, 0);
        while (size > CHAT_IMAGE_BYTES) {
          const oldest = keep.shift()!;
          for (const image of oldest.pictures ?? []) size -= image.file.size;
        }
        return keep;
      });
    }
    setPinned(true);
    setSubmissions((previous) => [...previous.slice(-19).map(t => t.pictures ? { ...t, pictures: undefined } : t), turn]);
    return null;
  }

  async function undo() {
    if (!confirming || !confirmUndo || chatUndo && !lastPrompt) return;
    request.current++;
    setOperation("rewind");
    setConfirmUndo(null);
    const refusal = await window.spark.paneChat.act({ paneId, runtime, sessionId, ...confirmUndo, kind: "rewind" })
      .catch(() => "Couldn’t confirm the rewind. Check Terminal.");
    finishOperation(refusal);
    if (refusal) return;
    if (!chatUndo || !lastPrompt) {
      // Antigravity has no role transcript. A picker repaint isn't a
      // response to any local submission, even if the user cancels.
      if (runtime === "antigravity") setSubmissions(previous => previous.map(turn => ({ ...turn, before: "", output: turn.output ?? "" })));
      return onTerminal();
    }
    setDraft(lastPrompt.text);
    setDraftOwner(confirmUndo.identity);
    setSubmissions([]);
    setPinned(true);
    composer.current?.focus({ preventScroll: true });
  }

  async function finishRewind(input: number) {
    if (!identity || sending) return;
    const refusal = await window.spark.paneChat.act({ paneId, runtime, sessionId, identity, input, kind: "finish-rewind" })
      .catch(() => "Couldn’t confirm the active session. Check Terminal.");
    setError(refusal ?? "");
  }

  async function closeMenu() {
    if (!identity || sending) return;
    setOperation("send");
    finishOperation(await window.spark.paneChat.act({ paneId, runtime, sessionId, identity, kind: "close-menu" })
      .catch(() => "Studio couldn’t close the menu. Close it in Terminal."));
  }

  const recent = submissions.filter((turn) => turn.identity === snapshot?.identity);
  const pending = recent.at(-1);
  const recorded = pending && messages.some(message => matches(pending, message));
  const addToDraft = !identity || sending || changed || IS_WINDOWS ? undefined : (text: string) => {
    setDraft(current => current ? current + "\n\n" + text : text);
    setDraftOwner(identity);
    setConfirmUndo(null);
    requestAnimationFrame(() => {
      composer.current?.focus();
      const end = composer.current?.value.length ?? 0;
      composer.current?.setSelectionRange(end, end);
    });
  };
  // A choice never overtakes a draft or a running turn. It waits in the
  // composer, where the user sees it and sends it.
  const answers = useAnswerRows(messages, !!display?.earlier, addToDraft && (text => {
    if (ready && !draft && !images.length) return submit({ kind: "send", report: text });
    addToDraft(text);
  }));
  const showLiveWork = working && (!pending || !!recorded) && messages.some(m => m.role === "user");
  const photos = new Map<number, Submission>();
  for (const turn of sentPictures) {
    if (turn.identity !== snapshot?.identity) continue;
    const index = messages.findLastIndex(message => matches(turn, message));
    if (index >= 0) photos.set(index, turn);
  }
  const live = fallback && !!output && (!pending?.output || working);
  const undoAction = canUndo && (!pending || runtime === "antigravity") && <button type="button" className="pane-chat-undo"
    aria-expanded={confirming} onClick={() => setConfirmUndo(confirming ? null : { identity, revision: snapshot.revision ?? 0 })}>
    <svg aria-hidden="true" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor"
      strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
      <path d="M5.5 2.5 2 6l3.5 3.5M2 6h7.5a4 4 0 0 1 4 4v2"/>
    </svg>
    {chatUndo ? "Undo last turn" : "Rewind in Terminal"}
  </button>;
  // Keep the log, disclosures and draft selection on the same DOM nodes.
  return (
    <section className={"pane-chat cora-conversation" + (dragging ? " is-dropping" : "")} aria-label={label + " chat"}
      style={open ? undefined : { display: "none" }}
      onPaste={event => {
        if (asleep || IS_WINDOWS || (event.target as Element).closest(".pane-delegates")) return;
        if (pasteDraftImages(event.nativeEvent, attach)) event.stopPropagation();
      }}
      onDragOver={event => {
        if (IS_WINDOWS || !event.dataTransfer.types.includes("Files")) return;
        event.preventDefault();
        event.stopPropagation();
        event.dataTransfer.dropEffect = asleep || sending ? "none" : "copy";
        setDragging(!asleep && !sending);
      }}
      onDragLeave={event => {
        if (!(event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget))) setDragging(false);
      }}
      onDrop={event => {
        setDragging(false);
        if (IS_WINDOWS || !event.dataTransfer.files.length) return;
        event.preventDefault();
        event.stopPropagation();
        if (!asleep) attach(Array.from(event.dataTransfer.files));
      }}>
      <div className="pane-chat-log" ref={log} onScroll={(event) => {
        if (visible) setPinned(atBottom(event.currentTarget));
      }}>
        <MarkdownWorkspaceContext.Provider value={cwd || null}>
        <div ref={body} className="pane-chat-body" onClickCapture={event => {
          if ((event.target as Element).closest("summary, .chat-step-title, .chat-file-toggle")) setPinned(false);
        }}>
          {display?.earlier && <EarlierMessages key={generation} paneId={paneId} runtime={runtime} log={log} visible={visible}
            sessionId={sessionId} savedCwd={savedCwd} revision={snapshot?.revision} before={display.earlier} label={label} setPinned={setPinned} />}
          <PaneChatTimeline paneId={paneId} key={"timeline:" + snapshot?.identity} messages={messages} turns={display?.turns} live={showLiveWork}
            offset={offset} visible={visible}
            onDraft={addToDraft}
            start={snapshot?.turnStartedAt} activity={snapshot?.activity} renderMessage={(message, index) => (
            <React.Fragment key={offset + index + ":" + message.at}>
              <ChatMessage message={message} label={label} photo={photos.get(index)}
                latest={index === messages.length - 1 && !working} undo={index === messages.length - 1 && undoAction} />
              {answers.get(index)}
            </React.Fragment>
          )} />
          {!fallback && !recorded && pending && <UserMessage text={pending.prompt} pictures={pending.pictures} />}
          {fallback && runtime === "antigravity" && pending &&
            <small>Messages sent from Chat. Check Terminal for the current conversation after a rewind.</small>}
          {fallback && recent.map((turn, i) => <React.Fragment key={i}>
            <article aria-label="You"><UserMessage text={turn.prompt} pictures={turn.pictures} /></article>
            {turn.output && <article>
              <div className="pane-chat-author"><small>Terminal output</small><CopyMessageControl text={turn.output} /></div>
              <pre>{turn.output}</pre>
            </article>}
          </React.Fragment>)}
          {snapshot && !messages.length && !pending && <div className="pane-chat-empty">
            <SessionAgentMark agent={runtime} size={30} />
            <strong>{label}</strong>
            {asleep ? <span>Open Terminal to see this session’s output.</span>
              : IS_WINDOWS ? <span>Waiting for messages from Terminal.</span>
              : ready && <span>Send a message to continue this session.</span>}
          </div>}
          {live && <details className="pane-chat-output"><summary>Terminal output</summary><pre>{output}</pre></details>}
          {fallback && undoAction && <div className="pane-chat-author">{undoAction}</div>}
          {operation === "rewind" && <div className="pane-chat-progress" role="status">Opening {label}’s rewind menu…</div>}
          {visible && working && !showLiveWork && <Working start={snapshot.turnStartedAt} activity={snapshot.activity} />}
          {visible && identity && (runtime === "claude" || runtime === "codex") &&
            <PaneChatTasks key={"tasks:" + identity} paneId={paneId} identity={identity} runtime={runtime} sessionId={sessionId} onTerminal={onTerminal} />}
          {answers.get(-1)}
        </div>
        </MarkdownWorkspaceContext.Provider>
      </div>
      <footer>
        {!pinned && <button className="pane-chat-latest" type="button" onClick={() => setPinned(true)}>↓ Latest</button>}
        {confirming && <div className="pane-chat-notice" role="group" aria-label="Confirm rewind">
          <span>{imageRewind
            ? "Confirm the image and message in Codex’s rewind menu. The restored draft stays in Terminal."
            : rewindHelp[runtime]}</span>
          <button type="button" onClick={() => setConfirmUndo(null)}>Cancel</button>
          <button type="button" onClick={() => void undo()}>{chatUndo ? "Undo" : "Open in Terminal"}</button>
        </div>}
        {!asleep && notice && <div className="pane-chat-notice" role="status"><span>{notice}</span>
          {error && <button type="button" onClick={() => setError("")}>Dismiss</button>}
          {!readFailed && snapshot?.rewindInput !== undefined && <button type="button"
            onClick={() => void finishRewind(snapshot.rewindInput!)}>Terminal prompt is empty</button>}
          {!readFailed && snapshot?.menu && <button type="button" disabled={sending}
            onClick={() => void closeMenu()}>Close menu</button>}
          {changed && <button type="button" onClick={() => { setDraftOwner(identity ?? null); setError(""); }}>Use draft here</button>}
          {(!paneControls || !snapshot?.refusal) && <button type="button" onClick={onTerminal}>Open Terminal</button>}
        </div>}
        {asleep ? null : IS_WINDOWS ? draft && <div className="pane-chat-editor">
          <textarea readOnly value={draft} aria-label="Draft for Terminal" rows={3} />
          <div className="pane-chat-author">Copy draft to Terminal<CopyMessageControl text={draft} /></div>
        </div> : <PaneChatComposer paneId={paneId} sessionId={sessionId} identity={identity} visible={visible} cwd={cwd}
          paneControls={paneControls}
          revision={snapshot?.revision} onTerminal={onTerminal} composer={composer} runtime={runtime} label={label} draft={draft}
          ready={ready} working={working} canStop={canStop} sending={sending}
          images={images} addImages={attach} removeImage={index => {
            const start = images[index].at;
            const updated = editImages(draft, images, start, start + imageLabel(index).length, "");
            pendingCaret.current = updated.caret;
            setDraft(updated.draft);
            setImages(updated.images);
            if (!updated.draft) setDraftOwner(null);
            setError("");
            composer.current?.focus({ preventScroll: true });
          }}
          onChange={change}
          onEscape={confirming ? () => setConfirmUndo(null) : undefined}
          onSubmit={action => void submit(action)} />}
        {asleep ? open && sleepCard : IS_WINDOWS && <div className="pane-chat-transcript-controls">{paneControls}</div>}
      </footer>
    </section>
  );
}

export default React.memo(PaneChat);

import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { PaneChatSnapshot, PaneChatTarget } from "@shared/pane-chat";
import { SESSION_SEARCH_AGENT_LABEL } from "@shared/session-search";
import { plainTerminalText } from "@shared/terminal-text";
import { IS_WINDOWS } from "../../shortcuts/platform";
import Markdown from "../chat/Markdown";
import CopyMessageControl from "../chat/CopyMessageControl";
import SessionAgentMark from "../session-search/SessionAgentMark";
import { shouldCollapseUserMessage } from "../chat/turn-fold";
import { readTerminalContext } from "./terminalContext";
import { findRevealRow, TERMINAL_REVEAL_EVENT, type TerminalRevealDetail } from "./terminalReveal";

interface Props extends PaneChatTarget {
  initialDraft?: { current: string; identity?: string | null };
  open: boolean;
  visible: boolean;
  active: boolean;
  onUserInput(): void;
  onTerminal(): void;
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
  pi: "Choose your message in Pi’s Session Tree, then No summary if asked. Pi restores the prompt for editing. If needed, use /tree.",
  antigravity: "Choose a prompt and press R in transcript mode, or select it in the chat-only picker. Avoid /rewind and /undo, which also revert files.",
};

function UserMessage({ text }: { text: string }) {
  const [expanded, setExpanded] = useState(false);
  const collapsible = shouldCollapseUserMessage(text);
  return (
    <div className="pane-chat-prompt">
      <div className={collapsible && !expanded ? "cora-user-md is-collapsed" : "cora-user-md"}>
        <Markdown text={text} />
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
}

export default function PaneChat({ paneId, runtime, sessionId, initialDraft, open, visible, active, onTerminal, onUserInput }: Props) {
  const [snapshot, setSnapshot] = useState<PaneChatSnapshot | null>(null);
  const [submissions, setSubmissions] = useState<Submission[]>([]);
  const [output, setOutput] = useState("");
  const [draft, setDraft] = useState(() => initialDraft?.current ?? "");
  const [error, setError] = useState("");
  const [operation, setOperation] = useState<"send" | "rewind" | null>(null);
  const sending = operation !== null;
  const [confirmUndo, setConfirmUndo] = useState<{ identity: string; revision: number } | null>(null);
  const [pinned, setPinned] = useState(true);
  const composer = useRef<HTMLTextAreaElement>(null);
  const log = useRef<HTMLDivElement>(null);
  const body = useRef<HTMLDivElement>(null);
  const [draftOwner, setDraftOwner] = useState<string | null>(initialDraft?.identity ?? null);
  useLayoutEffect(() => {
    if (initialDraft) {
      initialDraft.current = draft;
      initialDraft.identity = draftOwner;
    }
  }, [draft, draftOwner, initialDraft]);
  const request = useRef(0);
  const label = runtime === "claude" ? "Claude Code" : SESSION_SEARCH_AGENT_LABEL[runtime];
  const messages = snapshot?.messages ?? [];
  const working = snapshot?.state === "working";
  const identity = snapshot?.identity;
  const changed = draft && draftOwner && identity && draftOwner !== identity;
  const notice = error || snapshot?.refusal || (changed ? "The session changed. Review your draft before sending." : "");
  const canSend = !notice && snapshot?.state === "idle" && !!identity && !!draft.trim() && !sending;
  const fallback = !messages.length;
  const lastPrompt = messages.findLast((message) => message.role === "user");
  const canUndo = !IS_WINDOWS && !!identity && snapshot?.state === "idle" && !notice && !sending && !draft &&
    (runtime === "antigravity" || !!lastPrompt && !!snapshot.revision);
  const confirming = canUndo && !!confirmUndo && confirmUndo.identity === identity && confirmUndo.revision === snapshot.revision;
  useEffect(() => {
    if (!confirming) setConfirmUndo(null);
  }, [confirming]);

  // A new CLI often discloses its session id only after the person starts
  // typing. Keep the draft, clear the old thread and verify its owner again.
  useLayoutEffect(() => {
    setSnapshot(null);
    setError("");
    setOutput("");
    setSubmissions([]);
    setPinned(true);
  }, [sessionId]);

  // Hidden panes still receive PTY bytes. Only a visible Chat follows its
  // transcript, with at most one read in flight and no late reply after Send.
  useEffect(() => {
    if (!visible || sending) return;
    let timer: number;
    let revision: number | undefined;
    const id = ++request.current;
    const refresh = async () => {
      const next = await window.spark.paneChat.read({ paneId, runtime, sessionId, revision }).catch(() => null);
      if (request.current !== id) return;
      // Once the transcript owns a sent message, its optimistic bubble
      // must not return if the user later removes that turn in Terminal.
      if (next?.messages.length) {
        setSubmissions((previous) => {
          const last = previous.at(-1);
          if (!last || !next.messages.some((m) => m.role === "user" && m.text.trim() === last.prompt)) return previous;
          return previous.filter((turn) => turn.identity !== last.identity);
        });
      }
      revision = next?.revision;
      setSnapshot((prior) => {
        if (!prior || !next || next.revision === undefined || next.revision !== prior.revision) return next;
        if (next.state === prior.state && next.identity === prior.identity && next.rewindInput === prior.rewindInput &&
          next.refusal === prior.refusal && next.activity === prior.activity) return prior;
        return { ...next, messages: prior.messages };
      });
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
  }, [paneId, runtime, sessionId, visible, sending]);

  useLayoutEffect(() => {
    if (active && visible && !document.querySelector('[aria-modal="true"]')) composer.current?.focus({ preventScroll: true });
  }, [active, visible]);

  useLayoutEffect(() => {
    const viewport = log.current;
    if (!visible || !pinned || !viewport || !body.current) return;
    const follow = () => { viewport.scrollTop = viewport.scrollHeight; };
    follow();
    const observer = new ResizeObserver(follow);
    observer.observe(viewport);
    observer.observe(body.current);
    return () => observer.disconnect();
  }, [pinned, visible]);

  useEffect(() => {
    if (!visible) return;
    const reveal = (event: Event) => {
      const detail = (event as CustomEvent<TerminalRevealDetail>).detail;
      if (detail?.paneId !== paneId) return;
      event.stopImmediatePropagation();
      const nodes = [...(body.current?.querySelectorAll<HTMLElement>("article") ?? [])];
      const row = findRevealRow(nodes.map((node) => ({ text: node.textContent ?? "", wrapped: false })), detail.needles);
      const match = row && nodes[row.row];
      if (!match) return detail.reply("off-screen");
      match.querySelector<HTMLButtonElement>('.cora-user-more[aria-expanded="false"]')?.click();
      match.scrollIntoView({ block: "center" });
      match.animate([{ background: "var(--accent-glow)" }, { background: "transparent" }], 1400);
      detail.reply("shown");
    };
    window.addEventListener(TERMINAL_REVEAL_EVENT, reveal, true);
    return () => window.removeEventListener(TERMINAL_REVEAL_EVENT, reveal, true);
  }, [visible, paneId]);

  async function submit(stop: boolean) {
    if (!identity || sending || (stop ? !working : !canSend)) return;
    const text = plainTerminalText(draft).trim();
    const before = runtime === "antigravity" ? screen(paneId) : "";
    request.current++;
    setOperation("send");
    const target = { paneId, runtime, sessionId, identity };
    const refusal = await window.spark.paneChat.act(stop ? { ...target, kind: "stop" } : { ...target, kind: "send", text })
      .catch(() => "Delivery could not be confirmed. Check Terminal.");
    setOperation(null);
    setError(refusal ?? "");
    if (refusal) return;
    onUserInput();
    if (stop) return;
    setDraft("");
    setDraftOwner(null);
    setPinned(true);
    setSubmissions((previous) => [...previous.slice(-19), { identity, prompt: text, before }]);
  }

  async function undo() {
    if (!confirming || !confirmUndo || runtime === "codex" && !lastPrompt) return;
    request.current++;
    setOperation("rewind");
    setConfirmUndo(null);
    const refusal = await window.spark.paneChat.act({ paneId, runtime, sessionId, ...confirmUndo, kind: "rewind" })
      .catch(() => "Couldn’t confirm the rewind. Check Terminal.");
    setOperation(null);
    setError(refusal ?? "");
    if (refusal) return;
    if (runtime !== "codex" || !lastPrompt) {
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

  if (!open) return null;
  const recent = submissions.filter((turn) => turn.identity === identity);
  const pending = recent.at(-1);
  const recorded = messages.some((message) => message.role === "user" && message.text.trim() === pending?.prompt);
  const live = fallback && !!output && (!pending?.output || working);
  const undoAction = canUndo && (!pending || runtime === "antigravity") && <button type="button" className="pane-chat-undo"
    aria-expanded={confirming} onClick={() => setConfirmUndo(confirming ? null : { identity, revision: snapshot.revision ?? 0 })}>
    <svg aria-hidden="true" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor"
      strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
      <path d="M5.5 2.5 2 6l3.5 3.5M2 6h7.5a4 4 0 0 1 4 4v2"/>
    </svg>
    {runtime === "codex" ? "Undo last turn" : "Rewind in Terminal"}
  </button>;
  return (
    <section className="pane-chat cora-conversation" aria-label={label + " chat"}>
      <div className="pane-chat-log" ref={log} onScroll={(event) => {
        const node = event.currentTarget;
        setPinned(node.scrollHeight - node.clientHeight - node.scrollTop < 36);
      }}>
        <div ref={body} className="pane-chat-body">
          {messages.map((message, index) => (
            <article key={index + ":" + message.at} aria-label={message.role === "user" ? "You" : label}>
              {message.role === "user" ? <UserMessage text={message.text} /> : <Markdown text={message.text} />}
              <div className={"pane-chat-author" + (message.role === "user" ? " is-user" : "")}>
                {message.at != null && Number.isFinite(new Date(message.at).getTime()) &&
                  <time dateTime={new Date(message.at).toISOString()}>{shortTime.format(message.at)}</time>}
                <CopyMessageControl text={message.text} />
                {index === messages.length - 1 && undoAction}
              </div>
            </article>
          ))}
          {!fallback && !recorded && pending && <UserMessage text={pending.prompt} />}
          {fallback && runtime === "antigravity" && pending &&
            <small>Messages sent from Chat. Check Terminal for the current conversation after a rewind.</small>}
          {fallback && recent.map((turn, i) => <React.Fragment key={i}>
            <article aria-label="You"><UserMessage text={turn.prompt} /></article>
            {turn.output && <article>
              <div className="pane-chat-author"><small>Terminal output</small><CopyMessageControl text={turn.output} /></div>
              <pre>{turn.output}</pre>
            </article>}
          </React.Fragment>)}
          {snapshot && !messages.length && !pending && <div className="pane-chat-empty">
            <SessionAgentMark agent={runtime} size={30} />
            <strong>{label}</strong>
            <span>{IS_WINDOWS ? "Waiting for messages from Terminal." : "Send a message to continue this session."}</span>
          </div>}
          {live && <details className="pane-chat-output"><summary>Terminal output</summary><pre>{output}</pre></details>}
          {fallback && undoAction && <div className="pane-chat-author">{undoAction}</div>}
          {operation === "rewind" && <div className="pane-chat-progress" role="status">Opening {label}’s rewind menu…</div>}
          {working && <div className="pane-chat-progress" role="status">{snapshot.activity || "Working…"}</div>}
        </div>
      </div>
      <footer>
        {!pinned && <button className="pane-chat-latest" type="button" onClick={() => setPinned(true)}>↓ Latest</button>}
        {confirming && <div className="pane-chat-notice" role="group" aria-label="Confirm rewind">
          <span>{rewindHelp[runtime]}</span>
          <button type="button" onClick={() => setConfirmUndo(null)}>Cancel</button>
          <button type="button" onClick={() => void undo()}>{runtime === "codex" ? "Undo" : "Open in Terminal"}</button>
        </div>}
        {notice && <div className="pane-chat-notice" role="status"><span>{notice}</span>
          {error && <button type="button" onClick={() => setError("")}>Dismiss</button>}
          {snapshot?.rewindInput !== undefined && <button type="button"
            onClick={() => void finishRewind(snapshot.rewindInput!)}>Terminal prompt is empty</button>}
          {changed && <button type="button" onClick={() => { setDraftOwner(identity ?? null); setError(""); }}>Use draft here</button>}
          <button type="button" onClick={onTerminal}>Open Terminal</button>
        </div>}
        {IS_WINDOWS ? draft && <div className="pane-chat-editor">
          <textarea readOnly value={draft} aria-label="Draft for Terminal" rows={3} />
          <div className="pane-chat-author">Copy draft to Terminal<CopyMessageControl text={draft} /></div>
        </div> : <div className="pane-chat-editor">
          <textarea data-pane-chat-composer="" ref={composer} rows={1} title="Enter to send, Shift + Enter for a new line" maxLength={32000} readOnly={sending}
            value={draft} aria-label={"Message " + label} placeholder={"Message " + label + "…"}
            onChange={(event) => {
              setDraft(event.target.value);
              setDraftOwner(identity ?? null);
              setError("");
            }}
            onKeyDown={(event) => {
              if (event.key === "Escape" && confirming) {
                event.preventDefault();
                setConfirmUndo(null);
                return;
              }
              if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing) return;
              event.preventDefault();
              if (!event.repeat) void submit(false);
            }} />
          <div className="pane-chat-controls">
            <SessionAgentMark agent={runtime} size={15} />
            <span>{label}</span>
            <button type="button" title={working ? "Stop generation" : "Send message"} aria-label={working ? "Stop generation" : "Send message"}
              disabled={working ? sending || !identity || !!snapshot?.refusal : !canSend} onClick={() => void submit(working)}>
              <svg width="18" height="18" viewBox="0 0 18 18" aria-hidden="true">
                {working ? <rect x="4" y="4" width="10" height="10" rx="2" fill="currentColor" />
                  : <path d="M9 15V3m-5 5 5-5 5 5" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />}
              </svg>
            </button>
          </div>
        </div>}
      </footer>
    </section>
  );
}

import { isAgentInboxNotice } from "@shared/agent-sessions";
import { studioTypedMessage } from "@shared/studio-message";
import React, { lazy, Suspense, useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { AGENT_CLI_LABELS } from "@shared/agent-cli-updates";
import type { ChatImage, ChatItem, ChatQueued } from "@shared/chat-engine";
import { continueTime } from "@shared/chat-limit";
import { eachImageMark } from "@shared/image-marks";
import { writtenLinks } from "@shared/tab-links";
import type { RecordedFile } from "@shared/recorded-file";
import Markdown from "../chat/Markdown";
import TabLinkChip from "../chat/TabLinkChip";
import { escapeImageMarks, ImageMarkContext } from "../chat/image-marks";
import CopyMessageControl from "../chat/CopyMessageControl";
import { shouldCollapseUserMessage } from "../chat/turn-fold";
import ChangeCounts from "../Terminal/ChangeCounts";
import RecordedPatch from "../Terminal/RecordedPatch";
import "../Terminal/recorded-diff.css";
import { WorkspaceMenuContext } from "../../tabs/WorkspaceMenuItems";
import { PhoneIcon } from "../icons";
import { openDevice } from "../simulator/simulatorStore";
import type { PendingSend } from "./chatClient";
import { agentEngine } from "./agentMemory";
import { useChatRows } from "./chatContext";
import { canContinue } from "./continueAgents";
import { AgentMark, Icon, Spinner, type IconName } from "./icons";
import { asSecret, SecretLine } from "../chat-visuals/SecretPrompt";
import { MoreMenu } from "./MoreMenu";
import { Lightbox, useBytesUrl } from "./pictures";
import {
  agentSince, compactNumber, deriveBlocks, duration, outputSpans, plainOutput, recordedFiles, reuseBlocks, summarizeWork, waitingLabel,
  type Block, type ToolItem, type UserItem, type WorkItem,
} from "./turns";

// Rows, bubbles, plan cards and command output follow T3 Code
// (github.com/pingdotgg/t3code, MIT, (c) T3 Tools Inc.: WorkLog,
// TimelineWorkGroupRows, TimelineWorkEntryRow, TimelineUserMessageRow,
// V2LifecycleRow, ProposedPlanCard and CommandOutputPanel).

const RecordedDiff = lazy(() => import("../Terminal/RecordedDiff"));
const ChatVisualView = lazy(() => import("../chat-visuals/ChatVisualView"));

const shortTime = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" });
const dayTime = new Intl.DateTimeFormat(undefined, { weekday: "short", day: "numeric", month: "short", hour: "numeric", minute: "2-digit" });

export function Time({ at }: { at: number }) {
  if (!at || !Number.isFinite(at)) return null;
  const today = Date.now() - at < 12 * 3600_000;
  return <time dateTime={new Date(at).toISOString()} title={dayTime.format(at)}>{(today ? shortTime : dayTime).format(at)}</time>;
}

export function Elapsed({ since }: { since: number }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  return <span className="ce-num">{duration(now - since)}</span>;
}

export function resetText(at: number, now = Date.now()): string {
  const left = at - now;
  if (left <= 0) return "It has reset.";
  const when = left < 20 * 3600_000 ? shortTime.format(at) : dayTime.format(at);
  const wait = left < 60_000 ? "under a minute" : left < 48 * 3600_000 ? duration(left).replace(/ \d+s$/, "") : Math.round(left / 86_400_000) + " days";
  return `Resets ${when}, in ${wait}.`;
}

function Disclosure({ open }: { open: boolean }) {
  return <Icon name="chevron" size={13} className={open ? "ce-chevron is-open" : "ce-chevron"} />;
}

// ── Your messages ────────────────────────────────────────────────────────

/** With a number it is the mark in the text, else the picture itself. */
function SentImage({ image, number, missing = "The agent's history does not include this picture" }: { image: ChatImage; number?: number; missing?: string }) {
  const [open, setOpen] = useState(false);
  if (number && !image.url) return <span className="ce-image-chip" title={missing}>Image {number}</span>;
  // A resumed session can name a picture it no longer holds.
  if (!image.url) return <span className="ce-sent-missing" title={missing}>
    <Icon name="file" size={14} />{image.name}
  </span>;
  return <>
    {number ? <button type="button" className="ce-image-chip" aria-label={"Open image " + number} title={image.name} onClick={() => setOpen(true)}>
      <img src={image.url} alt="" />Image {number}
    </button> : <button type="button" className="ce-sent-image" aria-label={"Preview " + image.name} onClick={() => setOpen(true)}>
      <img src={image.url} alt={image.name} loading="lazy" />
    </button>}
    {open && <Lightbox url={image.url} name={image.name} close={() => setOpen(false)} />}
  </>;
}

/** The engine leaves out the bytes of large pictures; those show as a name. */
export function QueuedImages({ item }: { item: ChatQueued }) {
  const named = item.images ?? [];
  const rest = item.imageCount - named.length;
  if (!item.imageCount) return null;
  return <div className="ce-queued-images">
    {named.map((image, index) => <SentImage key={image.id + index} image={image} missing="No preview for this picture" />)}
    {rest > 0 && <small>{rest} {rest === 1 ? "image" : "images"}</small>}
  </div>;
}

function LocalImage({ name, mime, bytes, number }: { name: string; mime: string; bytes: Uint8Array; number?: number }) {
  const url = useBytesUrl(bytes, mime);
  return url || number ? <SentImage image={{ id: name, name, mime, ...(url ? { url } : {}) }} number={number} /> : null;
}

function linkedWords(text: string): React.ReactNode[] {
  let from = 0;
  const parts = writtenLinks(text).flatMap(({ start, end, link, name }) => {
    const before = text.slice(from, start);
    from = end;
    return [before, <TabLinkChip key={link + start} href={link} text={name ?? link} />];
  });
  return [...parts, text.slice(from)];
}

/** Plain text whose marks open their pictures, with its tab links as chips. */
export function MarkedWords({ text, images = [] }: { text: string; images?: ChatImage[] }) {
  let from = 0;
  const parts = eachImageMark(text).flatMap(match => {
    const image = images[Number(match[1]) - 1];
    if (!image) return [];
    const before = text.slice(from, match.index);
    from = match.index! + match[0].length;
    return [...linkedWords(before), <SentImage key={match.index} image={image} number={Number(match[1])} missing="No preview for this picture" />];
  });
  return <>{parts}{linkedWords(text.slice(from))}</>;
}

export function Bubble({ text, pictures, mark, files, faded }: { text: string; pictures?: React.ReactNode; mark?(number: number): React.ReactNode; files?: string[]; faded?: boolean }) {
  const [expanded, setExpanded] = useState(false);
  const long = shouldCollapseUserMessage(text);
  return <div className={faded ? "ce-sent is-faded" : "ce-sent"}>
    {pictures}
    {files?.map(file => {
      const parts = file.replace(/[\\/]$/, "").split(/[\\/]/);
      const name = parts.pop() || file;
      return <span key={file} className="ce-sent-file" title={file}>
        <i><Icon name="file" /></i><span><strong>{name}</strong><small>{parts.slice(-2).join("/")}</small></span>
      </span>;
    })}
    {text && <div className="ce-bubble">
      <div className={long && !expanded ? "cora-user-md is-collapsed" : "cora-user-md"}>{mark
        ? <ImageMarkContext.Provider value={mark}><Markdown text={escapeImageMarks(text)} /></ImageMarkContext.Provider> : <Markdown text={text} />}</div>
      {long && <button type="button" className="cora-user-more" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
        {expanded ? "Show less" : "Show full message"}
      </button>}
    </div>}
  </div>;
}

export const UserMessage = React.memo(function UserMessage({ item }: { item: UserItem }) {
  const { canRewind, settled, label, actions } = useChatRows();
  const [editing, setEditing] = useState(false);
  const [resent, setResent] = useState(false);
  if (isAgentInboxNotice(item.text)) return <p className="ce-quiet">Studio told the agent that its inbox has an answer or a message.</p>;
  const fromStudio = studioTypedMessage(item.text);
  if (fromStudio) return <p className="ce-quiet">From Codara Studio: {fromStudio}</p>;
  return <div className="ce-user" role="article" aria-label="You" data-message={item.id}>
    <Bubble text={editing ? "" : item.text} files={item.files} faded={item.delivery === "sending"} mark={item.images?.length ? number => {
      const image = item.images![number - 1];
      return image && <SentImage image={image} number={number} />;
    } : undefined}
      pictures={!!item.images?.length && <div className="ce-sent-images" data-count={Math.min(item.images.length, 2)}>{item.images.map(image => <SentImage key={image.id} image={image} />)}</div>} />
    {item.delivery === "uncertain" && (resent
      ? <div className="ce-delivery">Not confirmed. You sent it again.</div>
      : <Uncertain label={label} again={() => {
        setResent(true);
        actions.resend(item);
      }} dismiss={() => actions.dismiss(item)} />)}
    {item.delivery === "failed" && <div className="ce-delivery is-failed" role="status">
      <Icon name="alert" size={14} /><span>Not sent.</span>
      <button type="button" className="ce-link" onClick={() => setEditing(true)}>Edit and resend</button>
    </div>}
    {editing ? <MessageEditor item={item} ready={settled || item.delivery === "failed"} close={() => setEditing(false)} /> : <div className="ce-meta">
      {item.steered && <span className="ce-steer" title={`Sent while ${label} was working`}><Icon name="steer" size={12} />Steer</span>}
      <div className="ce-actions">
      <Time at={item.at} />
      {item.text && <CopyMessageControl text={item.text} />}
      {canRewind && !item.past && <button type="button" className="ce-ghost" disabled={!settled} aria-label="Edit message" title={settled ? "Edit message" : "Available when the turn ends"}
        onClick={() => setEditing(true)}><Icon name="edit" size={14} /></button>}
      </div>
    </div>}
  </div>;
});

/** The message as a field, where it stands. Nothing changes until it is sent. */
function MessageEditor({ item, ready, close }: { item: UserItem; ready: boolean; close(): void }) {
  const { actions } = useChatRows();
  const [text, setText] = useState(item.text);
  const [busy, setBusy] = useState(false);
  const field = useRef<HTMLTextAreaElement>(null);
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  useLayoutEffect(() => {
    const node = field.current!;
    node.style.height = "0";
    node.style.height = node.scrollHeight + "px";
  }, [text]);
  useEffect(() => {
    const node = field.current!;
    node.focus();
    node.setSelectionRange(node.value.length, node.value.length);
  }, []);
  const can = ready && !busy && !!(text.trim() || !item.text.trim());
  const save = () => {
    if (!can) return;
    setBusy(true);
    void actions.edit(item, text).then(sent => {
      if (!mounted.current) {
        // The chat closed meanwhile: these words are nowhere else.
        if (!sent) actions.keep(text);
        return;
      }
      setBusy(false);
      if (sent) close();
    });
  };
  return <div className="ce-edit" role="group" aria-label="Edit message">
    <textarea ref={field} rows={1} value={text} readOnly={busy} spellCheck aria-label="Your message" onChange={event => setText(event.target.value)} onKeyDown={event => {
      if (event.nativeEvent.isComposing) return;
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        if (!busy) close();
      } else if (event.key === "Enter" && !event.shiftKey && !event.altKey) {
        event.preventDefault();
        save();
      }
    }} />
    <div>
      <small>Replaces this message and everything after it. Changed files stay.</small>
      <button type="button" className="ce-btn" disabled={busy} onClick={close}>Cancel</button>
      <button type="button" className="ce-btn is-primary" disabled={!can} onClick={save}>{busy ? "Sending…" : "Send"}</button>
    </div>
  </div>;
}

function Uncertain({ label, again, dismiss }: { label: string; again(): void; dismiss(): void }) {
  return <div className="ce-delivery is-uncertain" role="status">
    <Icon name="alert" size={14} />
    <span>{label} did not confirm this message. It may or may not have it.</span>
    <button type="button" className="ce-link" onClick={again}>Send again</button>
    <button type="button" className="ce-link" onClick={dismiss}>Dismiss</button>
  </div>;
}

export function PendingMessage({ item, label, again, dismiss }: { item: PendingSend; label: string; again(): void; dismiss(): void }) {
  const { text, images, files } = item.input;
  return <div className="ce-user" role="article" aria-label="You">
    <Bubble text={text} files={files} faded={item.status !== "uncertain"} mark={images?.length ? number => {
      const image = images[number - 1];
      return image && <LocalImage {...image} number={number} />;
    } : undefined}
      pictures={!!images?.length && <div className="ce-sent-images" data-count={Math.min(images.length, 2)}>{images.map((image, i) => <LocalImage key={i} {...image} />)}</div>} />
    {item.status === "uncertain" ? <Uncertain label={label} again={again} dismiss={dismiss} />
      : item.status === "held" && <div className="ce-delivery"><Spinner size={12} /><span>Sends when {label} is ready</span></div>}
  </div>;
}

// ── Tool calls ───────────────────────────────────────────────────────────

const OUTPUT_LINES = 400;

function Output({ text, live }: { text: string; live: boolean }) {
  const ref = useRef<HTMLPreElement>(null);
  const follow = useRef(true);
  const [all, setAll] = useState(false);
  const [height, setHeight] = useState<number | null>(null);
  const [tall, setTall] = useState(false);
  const lines = useMemo(() => text.replace(/\n+$/, "").split("\n"), [text]);
  const cut = !all && lines.length > OUTPUT_LINES;
  const spans = useMemo(() => outputSpans((cut ? lines.slice(-OUTPUT_LINES) : lines).join("\n")), [lines, cut]);
  useLayoutEffect(() => {
    const node = ref.current;
    if (!node) return;
    if (live && follow.current) node.scrollTop = node.scrollHeight;
    if (node.scrollHeight > node.clientHeight + 1) setTall(true);
  }, [spans, live]);
  const resize = (next: number) => setHeight(Math.round(Math.max(64, Math.min(next, 640, window.innerHeight * .6))));
  return <>
    {cut && <button type="button" className="ce-link ce-output-more" onClick={() => setAll(true)}>
      Show {lines.length - OUTPUT_LINES} earlier lines
    </button>}
    <pre ref={ref} className="ce-output" tabIndex={0} aria-label="Output" onScroll={event => {
      const node = event.currentTarget;
      follow.current = node.scrollHeight - node.scrollTop - node.clientHeight < 8;
    }} style={height === null ? undefined : { height, maxHeight: "none" }}>{spans.map((span, index) =>
      span.color || span.bold || span.dim ? <span key={index} data-ansi={span.color} data-bold={span.bold} data-dim={span.dim}>{span.text}</span> : span.text)}</pre>
    {tall && <div className="ce-resize" role="separator" aria-orientation="horizontal" aria-label="Resize output" tabIndex={0}
      aria-valuemin={64} aria-valuemax={640} aria-valuenow={height ?? 320} title="Drag to resize. Double-click to reset."
      onDoubleClick={() => setHeight(null)}
      onPointerDown={event => {
        event.preventDefault();
        const handle = event.currentTarget;
        const from = event.clientY - (ref.current?.clientHeight ?? 0);
        handle.setPointerCapture(event.pointerId);
        handle.onpointermove = move => resize(move.clientY - from);
        handle.onpointerup = handle.onpointercancel = () => { handle.onpointermove = null; };
      }}
      onKeyDown={event => {
        const now = ref.current?.clientHeight ?? 320;
        const next = { ArrowUp: now - 16, ArrowDown: now + 16, Home: 64, End: 640 }[event.key];
        if (next === undefined && event.key !== "Enter") return;
        event.preventDefault();
        if (next === undefined) setHeight(null);
        else resize(next);
      }} />}
  </>;
}

function pretty(value: unknown): string {
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value, null, 2) ?? "";
  } catch {
    return String(value);
  }
}

function meaningful(value: unknown): boolean {
  return value != null && value !== "" && !(typeof value === "object" && !Object.keys(value).length);
}

/** The device this step opened, null for any other step. */
function openedDevice(item: ChatItem): string | null {
  if (item.type !== "tool" || item.status !== "done" || !item.mcp || !/(^|_)codara_device$/.test(item.mcp.tool)) return null;
  const given = item.mcp.arguments;
  const args: unknown = typeof given === "string" ? parsed(given) : given;
  const { action, id } = (args ?? {}) as { action?: unknown; id?: unknown };
  return action === "open" && typeof id === "string" ? id : null;
}

function parsed(text: string): unknown {
  try { return JSON.parse(text); } catch { return null; }
}

/** The way to the phone an agent opened in this turn. Nothing opens by itself. */
export function OpenedPhone({ items }: { items: ChatItem[] }) {
  const workspace = useContext(WorkspaceMenuContext);
  const device = useMemo(() => items.map(openedDevice).filter(Boolean).at(-1), [items]);
  if (!device || !workspace) return null;
  return <div><button type="button" className="ce-btn" onClick={() => { workspace.open("simulator"); void openDevice(device); }}>
    <PhoneIcon /> Show the phone
  </button></div>;
}

function FileDiffs({ files }: { files: RecordedFile[] }) {
  const { actions } = useChatRows();
  const [selected, setSelected] = useState<number | null>(null);
  return <div className="ce-diffs">
    {files.map((file, index) => <div key={file.path} className="ce-diff">
      <div className="ce-diff-head">
        <span className="ce-path" title={file.path}>{file.previousPath && file.previousPath + " → "}{file.path}</span>
        <ChangeCounts files={[file]} />
        {file.patch && <button type="button" className="ce-ghost" aria-label={"Open the diff of " + file.path} title="Open diff" onClick={() => setSelected(index)}>
          <Icon name="external" size={14} />
        </button>}
      </div>
      {file.patch && <div className="ce-patch" tabIndex={0} role="group" aria-label={"Changes in " + file.path}><RecordedPatch file={file} split={false} /></div>}
    </div>)}
    {selected !== null && <Suspense fallback={null}>
      <RecordedDiff files={files} selected={selected} close={() => setSelected(null)} onDraft={actions.draft} />
    </Suspense>}
  </div>;
}

const TOOL_ICON: Record<ToolItem["kind"], IconName> = {
  command: "command", read: "read", edit: "edit", search: "search", web: "web", mcp: "mcp", tool: "tool", subagent: "subagent",
};

function StatusTag({ item }: { item: ToolItem }) {
  if (item.status === "error") return <span className="ce-tag is-danger">{item.exitCode ? "Exit " + item.exitCode : "Failed"}</span>;
  if (item.status === "declined") return <span className="ce-tag">Declined</span>;
  if (item.status === "stopped") return <span className="ce-tag">Stopped</span>;
  return null;
}

function toolBody(item: ToolItem): boolean {
  return !!(item.output?.trim() || item.changes?.length || meaningful(item.mcp?.arguments) || meaningful(item.mcp?.result) ||
    item.kind === "command" && item.title.length > 60);
}

const ToolRow = React.memo(function ToolRow({ item }: { item: ToolItem }) {
  const [open, setOpen] = useState(false);
  const id = useId();
  const running = item.status === "running";
  const files = useMemo(() => recordedFiles(item.changes ?? []), [item.changes]);
  const expandable = toolBody(item);
  const took = item.endedAt ? item.endedAt - item.at : 0;
  const mono = item.kind === "command" && !item.detail;
  const line = <>
    <span className="ce-row-icon"><Icon name={TOOL_ICON[item.kind]} /></span>
    <span className="ce-row-text">
      <span className={(running ? "ce-shine " : "") + (mono ? "is-mono" : "")}>{item.title}</span>{" "}
      {item.detail && <span className={item.kind === "web" || item.kind === "tool" ? "ce-row-detail" : "ce-row-detail is-mono"}>{item.detail}</span>}
    </span>
    {expandable && <Disclosure open={open} />}
    {files.length > 0 && <ChangeCounts files={files} />}
    {item.background && running && <span className="ce-tag">Background</span>}
    <StatusTag item={item} />
    {running ? <Elapsed since={item.at} /> : took >= 1000 && <span className="ce-num">{duration(took)}</span>}
    {!running && <span className="ce-row-time"><Time at={item.at} /></span>}
  </>;
  if (!expandable) return <div className="ce-row" data-status={item.status}>{line}</div>;
  const command = item.kind === "command" ? item.title : null;
  return <div className="ce-step">
    <button type="button" className="ce-row" data-status={item.status} aria-expanded={open} aria-controls={id} onClick={() => setOpen(!open)}>
      {line}
    </button>
    <div id={id} hidden={!open}>{open && (files.length ? <FileDiffs files={files} /> : <div className="ce-panel">
      <CopyMessageControl text={[command && "$ " + command, item.output && plainOutput(item.output)].filter(Boolean).join("\n") || pretty(item.mcp?.result ?? item.mcp?.arguments)} />
      {command && <pre className="ce-command"><span aria-hidden="true">$ </span>{command}</pre>}
      {item.mcp && meaningful(item.mcp.arguments) && <><h4>Input</h4><pre className="ce-output">{pretty(item.mcp.arguments)}</pre></>}
      {item.output?.trim() ? <>{item.mcp && <h4>Result</h4>}{item.outputTruncated && <p className="ce-quiet">Part of the output was left out.</p>}<Output text={item.output} live={running} /></>
        : meaningful(item.mcp?.result) ? <><h4>Result</h4><pre className="ce-output" tabIndex={0}>{pretty(item.mcp!.result)}</pre></>
        : command && !running && <p className="ce-quiet">No output.</p>}
      {item.exitCode !== undefined && <p className="ce-quiet">Exit code {item.exitCode}</p>}
    </div>)}</div>
  </div>;
});

const ThoughtRow = React.memo(function ThoughtRow({ item }: { item: Extract<ChatItem, { type: "reasoning" }> }) {
  const [open, setOpen] = useState(false);
  const id = useId();
  const thoughts = item.text.replace(/[*_`#>]+/g, "").trim().split("\n").filter(line => line.trim());
  const preview = (item.streaming ? thoughts[thoughts.length - 1] : thoughts[0]) ?? "";
  const label = item.streaming ? "Thinking" : "Thought";
  return <div className="ce-step">
    <button type="button" className="ce-row" aria-expanded={open} aria-controls={id} disabled={!item.text.trim()} onClick={() => setOpen(!open)}>
      <span className="ce-row-icon"><Icon name="thought" /></span>
      <span className={item.streaming && !open ? "ce-row-text is-live" : "ce-row-text"}>
        <span className={item.streaming ? "ce-shine" : undefined}>{label}</span>{" "}
        {!open && preview && <span className="ce-row-detail">{preview}</span>}
      </span>
      {item.text.trim() && <Disclosure open={open} />}
      {!item.streaming && <span className="ce-row-time"><Time at={item.at} /></span>}
    </button>
    <div id={id} hidden={!open}>{open && <div className="ce-thought"><Markdown text={item.text} streaming={item.streaming} /></div>}</div>
  </div>;
});

function WorkRow({ item }: { item: WorkItem }) {
  return item.type === "reasoning" ? <ThoughtRow item={item} /> : <ToolRow item={item} />;
}

/** An open group scrolls by itself and follows new rows while its end is in view. */
function GroupRows({ items }: { items: WorkItem[] }) {
  const ref = useRef<HTMLDivElement>(null);
  const atEnd = useRef(false);
  const [edges, setEdges] = useState({ start: false, end: false });
  const measure = () => {
    const node = ref.current;
    if (!node) return;
    const end = node.scrollHeight - node.scrollTop - node.clientHeight > 2;
    const start = node.scrollTop > 2;
    atEnd.current = !end;
    setEdges(now => now.start === start && now.end === end ? now : { start, end });
  };
  useLayoutEffect(() => {
    if (ref.current && atEnd.current) ref.current.scrollTop = ref.current.scrollHeight;
    measure();
  }, [items.length]);
  return <div ref={ref} className="ce-group" role="region" aria-label="Tool calls" tabIndex={0} data-more-above={edges.start || undefined} data-more-below={edges.end || undefined}
    onScroll={measure}>
    {items.map(item => <WorkRow key={item.id} item={item} />)}
  </div>;
}

function WorkGroup({ items, live }: { items: WorkItem[]; live: boolean }) {
  const [open, setOpen] = useState(false);
  const id = useId();
  // The newest step stays in view while the agent works, so its row does not
  // jump in and out of the group with every status change.
  const running = live ? items.filter((item, index) => index === items.length - 1 || item.type === "tool" && item.status === "running") : [];
  const grouped = live ? items.filter(item => !running.includes(item)) : items;
  if (items.length === 1) return <div className="ce-work"><WorkRow item={items[0]} /></div>;
  const failed = grouped.filter(item => item.type === "tool" && item.status === "error").length;
  const tools = grouped.filter((item): item is ToolItem => item.type === "tool");
  const kinds = new Set(tools.map(item => item.kind));
  const icon: IconName = !tools.length ? "thought" : kinds.size === 1 ? TOOL_ICON[tools[0].kind] : "tool";
  return <div className="ce-work">
    {grouped.length === 1 ? <WorkRow item={grouped[0]} /> : grouped.length > 1 && <div className="ce-step">
      <button type="button" className="ce-row" aria-expanded={open} aria-controls={id} onClick={() => setOpen(!open)}>
        <span className="ce-row-icon"><Icon name={icon} /></span>
        <span className="ce-row-text"><span>{summarizeWork(grouped)}</span></span>
        <Disclosure open={open} />
        {failed > 0 && <span className="ce-tag is-danger">{failed} failed</span>}
        <span className="ce-row-time"><Time at={grouped[0].at} /></span>
      </button>
      <div id={id} hidden={!open}>{open && <GroupRows items={grouped} />}</div>
    </div>}
    {running.map(item => <WorkRow key={item.id} item={item} />)}
  </div>;
}

// ── Subagents ────────────────────────────────────────────────────────────

type AgentsBlock = Extract<Block, { type: "agents" }>;

export const AGENT_STATE = { running: "Working", done: "Finished", error: "Failed", declined: "Declined", stopped: "Stopped" } as const;
const BRIEF_SHOWN = 600;

function needsYou(item: ToolItem, asking: ReadonlySet<string>): boolean {
  return item.status === "running" && (item.session?.status === "needs_you" || asking.has(item.id));
}

const Agent = React.memo(function Agent({ item, nested }: { item: ToolItem; nested: ChatItem[] }) {
  const { runtime, canStopBackground, asking, asked, actions } = useChatRows();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const id = useId();
  const { session } = item;
  const running = item.status === "running";
  const needs = needsYou(item, asking);
  const previous = useRef<Block[]>();
  const blocks = useMemo(() => previous.current = reuseBlocks(previous.current, deriveBlocks(nested, running, item.id)), [nested, running, item.id]);
  let now: string | null = null;
  if (running) for (const child of nested) if (child.type === "tool") now = [child.title, child.detail].filter(Boolean).join(" ");
  // Another agent's row says whose it is before anything else.
  const about = [session && (needs && session.detail ? agentEngine(session.runtime) : agentEngine(session.runtime, session.model, session.effort)), now || item.detail].filter(Boolean).join(" · ");
  const task = session ? (item.mcp?.arguments as { brief?: unknown } | undefined)?.brief : item.detail;
  const brief = typeof task === "string" && (session ? task.trim() !== item.title : task.length > 60) ? task.trim() : "";
  const output = item.output?.trim();
  const expandable = blocks.length > 0 || !!output || !!item.agent?.model || !!item.agent?.effort || !!brief || !!session?.detail;
  const label = session?.status === "closed" && !session.stopped ? "Closed" : AGENT_STATE[item.status];
  const run = (action: Promise<unknown>) => {
    setBusy(true);
    void action.finally(() => setBusy(false));
  };
  const canStop = running && (session ? session.canStop : canStopBackground && !!item.background);
  const since = agentSince(item);
  return <div className="ce-agent" data-status={item.status} data-needs-you={needs || undefined}>
    <div className="ce-agent-line">
      <button type="button" className="ce-agent-head" aria-expanded={expandable ? open : undefined} aria-controls={expandable ? id : undefined}
        disabled={!expandable} onClick={() => setOpen(!open)}>
        <span className="ce-row-icon"><AgentMark runtime={item.agent?.runtime ?? runtime} /></span>
        <span className="ce-agent-name"><strong>{item.title}</strong>{about && <small>{about}</small>}</span>
        {expandable && <Disclosure open={open} />}
        {needs && <span className="ce-tag is-warn">Needs you</span>}
        {running ? <Elapsed since={since} /> : item.endedAt && item.endedAt >= since && <span className="ce-num">{duration(item.endedAt - since)}</span>}
        {canContinue(item) && <span className="ce-tag">{asked.has(item.id) ? "Stopped, asked to continue" : "Stopped"}</span>}
        {!needs && !canContinue(item) && <span className={"ce-agent-state is-" + item.status} title={label}>
          {running ? <Spinner /> : <Icon name={item.status === "done" ? "check" : item.status === "error" ? "close" : "stopped"} size={14} />}
          <span className="spark-sr-only">{label}</span>
        </span>}
      </button>
      {canStop && <button type="button" className="ce-ghost has-text ce-agent-stop" disabled={busy} data-busy={busy || undefined} aria-label={"Stop " + item.title}
        onClick={() => run(actions.stopAgents([item]))}>{busy ? "Stopping…" : "Stop"}</button>}
      {canContinue(item) && !asked.has(item.id) && <button type="button" className="ce-ghost has-text" disabled={busy} aria-label={"Continue " + item.title}
        title={session ? undefined : "Asks the agent to start it again"} onClick={() => run(actions.continueAgents([item]))}>Continue</button>}
      {(!session || session.place || session.panel) && <button type="button" className={needs && session ? "ce-btn" : "ce-ghost"} aria-label={"Open " + item.title + (session?.place ? " in its tab" : "")} title={session?.place ? "Open its tab" : "Open"}
        onClick={() => actions.openSession(item)}>{needs && session ? "Open" : <Icon name="external" size={14} />}</button>}
    </div>
    <div id={id} hidden={!open}>{open && <div className="ce-agent-body">
      {(session ? session.workspace : item.agent?.model || item.agent?.effort) && <p className="ce-quiet">{session ? "In " + session.workspace : agentEngine(item.agent?.runtime ?? runtime, item.agent?.model, item.agent?.effort)}</p>}
      {brief && <p className="ce-quiet is-brief">{brief.length > BRIEF_SHOWN ? brief.slice(0, BRIEF_SHOWN).trimEnd() + "…" : brief}</p>}
      {session?.detail && <p>{session.detail}</p>}
      {blocks.map(block => <BlockView key={block.key} block={block} />)}
      {output && <div className="ce-agent-result"><Markdown text={output} /></div>}
    </div>}</div>
  </div>;
}, (a, b) => a.item === b.item && a.nested.length === b.nested.length && a.nested.every((child, index) => child === b.nested[index]));

function Agents({ agents }: { agents: AgentsBlock["agents"] }) {
  const { runtime, asking, asked, actions } = useChatRows();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const id = useId();
  const row = (agent: AgentsBlock["agents"][number]) => <Agent key={agent.item.id} item={agent.item} nested={agent.children} />;
  if (agents.length === 1) return <div className="ce-agents">{row(agents[0])}</div>;
  const count = (status: ToolItem["status"]) => agents.filter(agent => agent.item.status === status).length;
  // What waits for the user is never behind a closed group.
  const needing = agents.filter(agent => needsYou(agent.item, asking));
  const working = count("running") - needing.length;
  const failed = count("error");
  const finished = count("done");
  const start = Math.min(...agents.map(agent => agentSince(agent.item)));
  const end = Math.max(...agents.map(agent => agent.item.endedAt ?? 0));
  const live = working + needing.length > 0;
  const stopped = agents.map(agent => agent.item).filter(canContinue);
  const state = [needing.length && needing.length + (needing.length === 1 ? " needs you" : " need you"), working && working + " working", failed && failed + " failed",
    stopped.length && stopped.length + " stopped", !live && finished && finished + " finished"].filter(Boolean).join(", ") || "Stopped";
  const left = stopped.filter(item => !asked.has(item.id));
  return <div className="ce-agents">
    <div className="ce-agent-line"><button type="button" className="ce-agents-head" aria-expanded={open} aria-controls={id} onClick={() => setOpen(!open)}>
      <span className="ce-stack" aria-hidden="true">
        {agents.slice(0, agents.length > 4 ? 3 : 4).map(agent => <i key={agent.item.id}><AgentMark runtime={agent.item.agent?.runtime ?? runtime} size={14} /></i>)}
        {agents.length > 4 && <i className="ce-num">+{agents.length - 3}</i>}
      </span>
      <span className="ce-agents-name"><strong>{agents.length} subagents</strong><small className="ce-num" data-tone={needing.length ? "needs-you" : working ? "working" : failed ? "failed" : undefined}>{state}</small></span>
      {live ? <Elapsed since={start} /> : end > start && <span className="ce-num">{duration(end - start)}</span>}
      <Icon name="down" size={14} className={open ? "ce-flip is-open" : "ce-flip"} />
    </button>
    {left.length > 0 && <button type="button" className="ce-ghost has-text" disabled={busy} title="Asks the agent to go on with what was stopped" onClick={() => {
      setBusy(true);
      void actions.continueAgents(left).finally(() => setBusy(false));
    }}>{left.length === 1 ? "Continue the stopped one" : `Continue ${left.length} stopped`}</button>}</div>
    <div id={id} hidden={!open && !needing.length} className="ce-agents-list">{(open ? agents : needing).map(row)}</div>
  </div>;
}

/** The last line of a chat where only work in the background still runs. */
export function WaitingLine({ agents, after, stopping, stop }: { agents: ToolItem[]; /** The agent goes on by itself after this. */ after: { items: ToolItem[]; label: string; since: number } | null; stopping: boolean; stop?(): unknown }) {
  const { asking } = useChatRows();
  const [asked, setAsked] = useState(false);
  const [open, setOpen] = useState(false);
  const id = useId();
  const busy = stopping || asked;
  const needing = agents.filter(agent => needsYou(agent, asking));
  // Subagents have rows of their own to open.
  const work = agents.filter(agent => agent.kind !== "subagent");
  const label = after && !needing.length ? <>
    <span className="ce-waiting-label is-after">{after.label}</span>
    <span className="ce-waiting-names"><Elapsed since={after.since} /> · continues by itself</span>
  </> : <>
    <span className="ce-waiting-label">{waitingLabel(agents, needing.length)}</span>
    <span className="ce-waiting-names">{(needing.length ? needing : agents).map(agent => agent.kind === "command" && agent.detail || agent.title).join(", ")}</span>
  </>;
  return <><div className="ce-row ce-waiting" role="status" data-needs-you={needing.length > 0 || undefined}>
    <span className="ce-row-icon"><Icon name={needing.length ? "alert" : "waiting"} /></span>
    {work.length ? <button type="button" className="ce-waiting-open" aria-expanded={open} aria-controls={id} onClick={() => setOpen(!open)}>
      {label}<Disclosure open={open} />
    </button> : label}
    {stop && !needing.length && <button type="button" className="ce-inline" disabled={busy} onClick={() => {
      setAsked(true);
      void Promise.resolve(stop()).finally(() => setAsked(false));
    }}>{busy ? "Stopping…" : "Stop"}</button>}
  </div>
  {work.length > 0 && <div id={id} hidden={!open}>{open && work.map(item => <div key={item.id} className="ce-panel">
    <p className="ce-quiet">{item.detail && item.detail + " · "}<Elapsed since={item.at} /></p>
    <pre className="ce-command">{item.kind === "command" && <span aria-hidden="true">$ </span>}{item.title}</pre>
    {item.output?.trim() && <Output text={item.output} live />}
  </div>)}</div>}
  </>;
}

// ── Tasks, plans, notices ────────────────────────────────────────────────

export type TodoItem = Extract<ChatItem, { type: "todo" }>;

export function TaskList({ steps, live }: { steps: TodoItem["steps"]; live: boolean }) {
  return <ol className="ce-tasks">
    {steps.map((step, index) => <li key={index} data-status={step.status}>
      <span className="ce-task-mark">
        {step.status === "done" ? <Icon name="check" size={13} /> : step.status === "running" && live ? <Spinner size={13} /> : <i />}
      </span>
      <span>{step.text}<span className="spark-sr-only">, {step.status === "done" ? "done" : step.status === "running" ? "in progress" : "to do"}</span></span>
    </li>)}
  </ol>;
}

function TodoCard({ item }: { item: TodoItem }) {
  const done = item.steps.filter(step => step.status === "done").length;
  const [open, setOpen] = useState(done < item.steps.length);
  return <div className="ce-card">
    <button type="button" className="ce-card-head" aria-expanded={open} onClick={() => setOpen(!open)}>
      <Icon name="tasks" /><strong>Tasks</strong><span className="ce-num">{done} of {item.steps.length} done</span><Disclosure open={open} />
    </button>
    {open && <TaskList steps={item.steps} live={false} />}
  </div>;
}

const PLAN_LINES = 20;

export function planTitle(text: string): string | null {
  return /^\s*#{1,3}\s+(.+?)\s*#*\s*(?:\n|$)/.exec(text)?.[1].replace(/[*_`]/g, "") ?? null;
}

function download(name: string, text: string) {
  const url = URL.createObjectURL(new Blob([text], { type: "text/markdown" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

function PlanCard({ item }: { item: Extract<ChatItem, { type: "plan" }> }) {
  const long = !item.streaming && (item.text.length > 900 || item.text.split("\n").length > PLAN_LINES);
  const [open, setOpen] = useState(false);
  const title = planTitle(item.text);
  const body = title ? item.text.replace(/^\s*#{1,3}\s+.*(?:\n|$)/, "") : item.text;
  return <section className="ce-card ce-plan" aria-label={title ? "Plan: " + title : "Plan"}>
    <header>
      <span className="ce-tag">Plan</span><strong>{title ?? "Proposed plan"}</strong>
      {!item.streaming && item.state !== "proposed" && <span className={item.state === "accepted" ? "ce-tag is-ok" : "ce-tag"}>
        {item.state === "accepted" ? "Accepted" : "Not accepted"}
      </span>}
      {!item.streaming && <MoreMenu label="Plan actions" actions={[
        { id: "copy", label: "Copy to clipboard", run: () => void window.spark.clipboard.writeText(item.text) },
        { id: "download", label: "Download as Markdown", run: () => download((title ?? "plan").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "-").slice(0, 60) + ".md", item.text) },
      ]} />}
    </header>
    <div className={long && !open ? "ce-plan-body is-cut" : "ce-plan-body"}><Markdown text={body} streaming={item.streaming} /></div>
    {long && <button type="button" className="ce-btn" aria-expanded={open} onClick={() => setOpen(!open)}>{open ? "Collapse plan" : "Expand plan"}</button>}
  </section>;
}

/** "at 3:01 PM", with the day once that is not today's or tonight's. */
export function atTime(at: number, now = Date.now()): string {
  return at - now < 20 * 3600_000 ? `at ${shortTime.format(at)}` : `on ${dayTime.format(at)}`;
}

function ContinueButton({ item, resetsAt }: { item: ChatItem; resetsAt: number }) {
  const { actions } = useChatRows();
  const [busy, setBusy] = useState(false);
  const at = continueTime(resetsAt);
  return <button type="button" className="ce-btn" disabled={busy} onClick={() => {
    setBusy(true);
    void actions.continueAtReset(item).finally(() => setBusy(false));
  }}>{at > Date.now() ? `Continue ${atTime(at)}` : "Continue now"}</button>;
}

function Notice({ item }: { item: Extract<ChatItem, { type: "notice" }> }) {
  const { settled, continuable, actions } = useChatRows();
  if (item.level === "info" && !item.limit && !item.canRetry) {
    return <div className="ce-row is-note"><span className="ce-row-icon"><Icon name="info" /></span><span className="ce-row-text is-wrapped">{item.text}</span></div>;
  }
  return <div className="ce-notice" data-level={item.limit ? "warning" : item.level} role={item.level === "error" ? "alert" : "status"}>
    <span className="ce-row-icon"><Icon name={item.level === "info" ? "info" : "alert"} /></span>
    <div>
      {item.limit && <strong>{item.limit.label} reached</strong>}
      <p className={item.limit ? undefined : "is-title"}>{item.text}</p>
      {item.limit?.resetsAt && <p className="ce-num">{resetText(item.limit.resetsAt)}</p>}
    </div>
    {item.limit?.resetsAt && continuable === item.id && <ContinueButton item={item} resetsAt={item.limit.resetsAt} />}
    {item.canRetry && <button type="button" className="ce-btn" disabled={!settled} onClick={() => actions.retry(item)}>
      <Icon name="retry" size={14} />Retry
    </button>}
  </div>;
}

function Compaction({ item }: { item: Extract<ChatItem, { type: "compact" }> }) {
  const { status, tokensBefore, tokensAfter } = item;
  return <div className="ce-row" role="status" data-status={status}>
    <span className="ce-row-icon"><Icon name="compact" /></span>
    <span className={status === "running" ? "ce-shine" : undefined}>
      {status === "running" ? "Compacting context…" : status === "done" ? "Context compacted" : "Context could not be compacted"}
    </span>
    {status === "done" && !!tokensBefore && <span className="ce-num">{tokensAfter ? `${compactNumber.format(tokensBefore)} to ${compactNumber.format(tokensAfter)} tokens` : `from ${compactNumber.format(tokensBefore)} tokens`}</span>}
  </div>;
}

// ── One block ────────────────────────────────────────────────────────────

export const BlockView = React.memo(function BlockView({ block }: { block: Block }) {
  const { chatId, actions } = useChatRows();
  countRender("block");
  if (block.type === "work") return <WorkGroup items={block.items} live={block.live} />;
  if (block.type === "agents") return <Agents agents={block.agents} />;
  const { item } = block;
  switch (item.type) {
    case "user": return <UserMessage item={item} />;
    case "assistant": return <div className="ce-reply" data-message={item.id}><Markdown text={item.text} streaming={item.streaming} /></div>;
    case "todo": return <TodoCard item={item} />;
    case "plan": return <PlanCard item={item} />;
    case "notice": return <Notice item={item} />;
    case "compact": return <Compaction item={item} />;
    case "agent-switch": return <p className="ce-agent-changed"><AgentMark runtime={item.to} size={14} /><span>Continued with {AGENT_CLI_LABELS[item.to]}</span></p>;
    case "visual": {
      // Typed at the message box: the conversation keeps one line.
      const secret = asSecret(item.visual);
      if (secret) return <SecretLine secret={secret} />;
      return <div className="ce-visual"><Suspense fallback={<div className="ce-visual-wait" role="status"><Spinner />Loading {item.visual.title}</div>}>
      <ChatVisualView visual={item.visual} chatId={chatId} draft={item.draft} onReply={actions.reply} onDraft={actions.draft} />
    </Suspense></div>;
    }
  }
});

/** Read by the render measurement in scripts/test-chat-engine-browser.cjs. */
export function countRender(name: string) {
  const counts = (window as unknown as { __chatRenders?: Record<string, number> }).__chatRenders;
  if (counts) counts[name] = (counts[name] ?? 0) + 1;
}

export function ChangedFiles({ files }: { files: RecordedFile[] }) {
  const { actions } = useChatRows();
  const [open, setOpen] = useState(false);
  const [selected, setSelected] = useState<number | null>(null);
  const viewable = files.findIndex(file => file.patch);
  return <div className="ce-card ce-changes">
    <div className="ce-changes-head">
      <button type="button" className="ce-card-head" aria-expanded={open} onClick={() => setOpen(!open)}>
        <Icon name="edit" /><strong>{files.length} changed {files.length === 1 ? "file" : "files"}</strong><ChangeCounts files={files} /><Disclosure open={open} />
      </button>
      {viewable >= 0 && <button type="button" className="ce-btn" onClick={() => setSelected(viewable)}>Open diff</button>}
    </div>
    {open && <ul>{files.map((file, index) => <li key={file.path}>
      <button type="button" disabled={!file.patch} title={file.patch ? "Open diff" : "No diff was recorded"} onClick={() => setSelected(index)}>
        <span className="ce-path">{file.previousPath && file.previousPath + " → "}{file.path}</span><ChangeCounts files={[file]} />
      </button>
    </li>)}</ul>}
    {selected !== null && <Suspense fallback={null}>
      <RecordedDiff files={files} selected={selected} close={() => setSelected(null)} onDraft={actions.draft} />
    </Suspense>}
  </div>;
}

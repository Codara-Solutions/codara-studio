import React, { lazy, Suspense, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { ChatImage, ChatItem } from "@shared/chat-engine";
import type { PaneChatFile } from "@shared/pane-chat-files";
import Markdown from "../chat/Markdown";
import CopyMessageControl from "../chat/CopyMessageControl";
import { shouldCollapseUserMessage } from "../chat/turn-fold";
import ChangeCounts from "../Terminal/ChangeCounts";
import RecordedPatch from "../Terminal/RecordedPatch";
import "../Terminal/recorded-diff.css";
import type { PendingSend } from "./chatClient";
import { useChatRows } from "./chatContext";
import { Icon, Spinner, type IconName } from "./icons";
import { Lightbox, useBytesUrl } from "./pictures";
import {
  deriveBlocks, duration, plainOutput, recordedFiles, reuseBlocks, summarizeWork,
  type Block, type ToolItem, type UserItem, type WorkItem,
} from "./turns";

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

function SentImage({ image }: { image: ChatImage }) {
  const [open, setOpen] = useState(false);
  // A resumed session can name a picture it no longer holds.
  if (!image.url) return <span className="ce-sent-missing" title="The agent's history does not include this picture">
    <Icon name="file" size={14} />{image.name}
  </span>;
  return <>
    <button type="button" className="ce-sent-image" aria-label={"Preview " + image.name} onClick={() => setOpen(true)}>
      <img src={image.url} alt={image.name} loading="lazy" />
    </button>
    {open && <Lightbox url={image.url} name={image.name} close={() => setOpen(false)} />}
  </>;
}

function LocalImage({ name, mime, bytes }: { name: string; mime: string; bytes: Uint8Array }) {
  const url = useBytesUrl(bytes, mime);
  return url ? <SentImage image={{ id: name, name, mime, url }} /> : null;
}

function Bubble({ text, pictures, files, faded }: { text: string; pictures?: React.ReactNode; files?: string[]; faded?: boolean }) {
  const [expanded, setExpanded] = useState(false);
  const long = shouldCollapseUserMessage(text);
  return <div className={faded ? "ce-bubble is-faded" : "ce-bubble"}>
    {pictures}
    {!!files?.length && <div className="ce-bubble-files">
      {files.map(file => <span key={file} className="ce-file" title={file}><Icon name="file" size={13} />{file.split(/[\\/]/).pop()}</span>)}
    </div>}
    {text && <div className={long && !expanded ? "cora-user-md is-collapsed" : "cora-user-md"}><Markdown text={text} /></div>}
    {long && <button type="button" className="ce-link" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
      {expanded ? "Show less" : "Show full message"}
    </button>}
  </div>;
}

export const UserMessage = React.memo(function UserMessage({ item }: { item: UserItem }) {
  const { canRewind, canFork, settled, label, actions } = useChatRows();
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [resent, setResent] = useState(false);
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  return <div className="ce-user" role="article" aria-label="You">
    <Bubble text={item.text} files={item.files} faded={item.delivery === "sending"}
      pictures={!!item.images?.length && <div className="ce-sent-images">{item.images.map(image => <SentImage key={image.id} image={image} />)}</div>} />
    {item.delivery === "uncertain" && (resent
      ? <div className="ce-delivery">Not confirmed. You sent it again.</div>
      : <Uncertain label={label} again={() => {
        setResent(true);
        actions.resend(item);
      }} />)}
    {item.delivery === "failed" && <div className="ce-delivery is-failed" role="status">
      <Icon name="alert" size={14} /><span>Not sent.</span>
      <button type="button" className="ce-link" onClick={() => actions.takeBack(item)}>Edit and resend</button>
    </div>}
    {confirm ? <div className="ce-delivery" role="group" aria-label="Edit from here" onKeyDown={event => {
      if (event.key === "Escape") setConfirm(false);
    }}>
      <span>Remove this message and everything after it from the conversation?</span>
      <button type="button" className="ce-btn is-primary" autoFocus disabled={busy} onClick={() => {
        setBusy(true);
        void actions.rewind(item).finally(() => {
          if (!mounted.current) return;
          setBusy(false);
          setConfirm(false);
        });
      }}>{busy ? "Rewinding…" : "Edit from here"}</button>
      <button type="button" className="ce-btn" disabled={busy} onClick={() => setConfirm(false)}>Cancel</button>
    </div> : <div className="ce-actions">
      {item.steered && <span>Sent into the running turn</span>}
      <Time at={item.at} />
      {item.text && <CopyMessageControl text={item.text} />}
      {canRewind && <button type="button" className="ce-ghost" disabled={!settled} aria-label="Edit from here" title={settled ? "Edit from here" : "Available when the turn ends"}
        onClick={() => setConfirm(true)}><Icon name="undo" size={14} /></button>}
      {canFork && <button type="button" className="ce-ghost" disabled={!settled} aria-label="Fork from here" title={settled ? "Continue from here in a new session" : "Available when the turn ends"}
        onClick={() => actions.fork(item.id)}><Icon name="fork" size={14} /></button>}
    </div>}
  </div>;
});

function Uncertain({ label, again, dismiss }: { label: string; again(): void; dismiss?(): void }) {
  return <div className="ce-delivery is-uncertain" role="status">
    <Icon name="alert" size={14} />
    <span>{label} did not confirm this message. It may or may not have it.</span>
    <button type="button" className="ce-link" onClick={again}>Send again</button>
    {dismiss && <button type="button" className="ce-link" onClick={dismiss}>Dismiss</button>}
  </div>;
}

export function PendingMessage({ item, label, again, dismiss }: { item: PendingSend; label: string; again(): void; dismiss(): void }) {
  const { text, images, files } = item.input;
  return <div className="ce-user" role="article" aria-label="You">
    <Bubble text={text} files={files} faded={item.status !== "uncertain"}
      pictures={!!images?.length && <div className="ce-sent-images">{images.map((image, i) => <LocalImage key={i} {...image} />)}</div>} />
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
  const plain = useMemo(() => plainOutput(text).replace(/\n+$/, ""), [text]);
  const lines = plain.split("\n");
  const cut = !all && lines.length > OUTPUT_LINES;
  useLayoutEffect(() => {
    if (live && follow.current && ref.current) ref.current.scrollTop = ref.current.scrollHeight;
  }, [plain, live]);
  return <>
    {cut && <button type="button" className="ce-link ce-output-more" onClick={() => setAll(true)}>
      Show {lines.length - OUTPUT_LINES} earlier lines
    </button>}
    <pre ref={ref} className="ce-output" tabIndex={0} aria-label="Output" onScroll={event => {
      const node = event.currentTarget;
      follow.current = node.scrollHeight - node.scrollTop - node.clientHeight < 8;
    }}>{cut ? lines.slice(-OUTPUT_LINES).join("\n") : plain}</pre>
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

function FileDiffs({ files }: { files: PaneChatFile[] }) {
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
    item.kind === "command" && (item.detail || item.title).length > 60);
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
    {files.length > 0 && <ChangeCounts files={files} />}
    {item.background && running && <span className="ce-tag">Background</span>}
    <StatusTag item={item} />
    {running ? <Elapsed since={item.at} /> : took >= 1000 && <span className="ce-num">{duration(took)}</span>}
  </>;
  if (!expandable) return <div className="ce-row" data-status={item.status}>{line}<span className="ce-row-end" /></div>;
  const command = item.kind === "command" ? item.detail || item.title : null;
  return <div className="ce-step">
    <button type="button" className="ce-row" data-status={item.status} aria-expanded={open} aria-controls={id} onClick={() => setOpen(!open)}>
      {line}<span className="ce-row-end"><Disclosure open={open} /></span>
    </button>
    <div id={id} hidden={!open}>{open && (files.length ? <FileDiffs files={files} /> : <div className="ce-panel">
      <CopyMessageControl text={[command && "$ " + command, item.output && plainOutput(item.output)].filter(Boolean).join("\n") || pretty(item.mcp?.result ?? item.mcp?.arguments)} />
      {command && <pre className="ce-command"><span aria-hidden="true">$ </span>{command}</pre>}
      {item.mcp && meaningful(item.mcp.arguments) && <><h4>Input</h4><pre className="ce-output">{pretty(item.mcp.arguments)}</pre></>}
      {item.output?.trim() ? <>{item.mcp && <h4>Result</h4>}<Output text={item.output} live={running} /></>
        : meaningful(item.mcp?.result) ? <><h4>Result</h4><pre className="ce-output" tabIndex={0}>{pretty(item.mcp!.result)}</pre></>
        : command && !running && <p className="ce-quiet">No output.</p>}
      {item.exitCode !== undefined && <p className="ce-quiet">Exit code {item.exitCode}</p>}
    </div>)}</div>
  </div>;
});

const ThoughtRow = React.memo(function ThoughtRow({ item }: { item: Extract<ChatItem, { type: "reasoning" }> }) {
  const [open, setOpen] = useState(false);
  const id = useId();
  const preview = item.text.replace(/[*_`#>]+/g, "").trim().split("\n").find(line => line.trim()) ?? "";
  const label = item.streaming ? "Thinking" : "Thought";
  return <div className="ce-step">
    <button type="button" className="ce-row" aria-expanded={open} aria-controls={id} disabled={!item.text.trim()} onClick={() => setOpen(!open)}>
      <span className="ce-row-icon"><Icon name="thought" /></span>
      <span className="ce-row-text">
        <span className={item.streaming ? "ce-shine" : undefined}>{label}</span>{" "}
        {!open && preview && <span className="ce-row-detail">{preview}</span>}
      </span>
      <span className="ce-row-end">{item.text.trim() && <Disclosure open={open} />}</span>
    </button>
    <div id={id} hidden={!open}>{open && <div className="ce-thought"><Markdown text={item.text} streaming={item.streaming} /></div>}</div>
  </div>;
});

function WorkRow({ item }: { item: WorkItem }) {
  return item.type === "reasoning" ? <ThoughtRow item={item} /> : <ToolRow item={item} />;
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
        {failed > 0 && <span className="ce-tag is-danger">{failed} failed</span>}
        <span className="ce-row-end"><Disclosure open={open} /></span>
      </button>
      <div id={id} hidden={!open} className="ce-group">{open && grouped.map(item => <WorkRow key={item.id} item={item} />)}</div>
    </div>}
    {running.map(item => <WorkRow key={item.id} item={item} />)}
  </div>;
}

// ── Subagents ────────────────────────────────────────────────────────────

const AGENT_STATE = { running: "Working", done: "Finished", error: "Failed", declined: "Declined", stopped: "Stopped" } as const;

const Agent = React.memo(function Agent({ item, nested }: { item: ToolItem; nested: ChatItem[] }) {
  const [open, setOpen] = useState(false);
  const id = useId();
  const running = item.status === "running";
  const previous = useRef<Block[]>();
  const blocks = useMemo(() => previous.current = reuseBlocks(previous.current, deriveBlocks(nested, running)), [nested, running]);
  let now: string | null = null;
  if (running) for (const child of nested) if (child.type === "tool") now = [child.title, child.detail].filter(Boolean).join(" ");
  const expandable = blocks.length > 0 || !!item.output?.trim() || !!item.detail && item.detail.length > 60;
  return <div className="ce-agent" data-status={item.status}>
    <button type="button" className="ce-agent-head" aria-expanded={expandable ? open : undefined} aria-controls={expandable ? id : undefined}
      disabled={!expandable} onClick={() => setOpen(!open)}>
      <span className="ce-agent-mark"><Icon name="subagent" size={17} /></span>
      <span className="ce-agent-name"><strong>{item.title}</strong>{(now || item.detail) && <small>{now || item.detail}</small>}</span>
      <span className={"ce-agent-state is-" + item.status}>{running && <Spinner size={12} />}{AGENT_STATE[item.status]}</span>
      {running ? <Elapsed since={item.at} /> : item.endedAt && <span className="ce-num">{duration(item.endedAt - item.at)}</span>}
      {expandable && <Disclosure open={open} />}
    </button>
    <div id={id} hidden={!open}>{open && <div className="ce-agent-body">
      {item.detail && item.detail.length > 60 && <p className="ce-quiet">{item.detail}</p>}
      {blocks.map(block => <BlockView key={block.key} block={block} />)}
      {item.output?.trim() && <div className="ce-agent-result"><Markdown text={item.output} /></div>}
    </div>}</div>
  </div>;
}, (a, b) => a.item === b.item && a.nested.length === b.nested.length && a.nested.every((child, index) => child === b.nested[index]));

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
      <CopyMessageControl text={item.text} />
    </header>
    <div className={long && !open ? "ce-plan-body is-cut" : "ce-plan-body"}><Markdown text={body} streaming={item.streaming} /></div>
    {long && <button type="button" className="ce-btn" aria-expanded={open} onClick={() => setOpen(!open)}>{open ? "Collapse plan" : "Show the whole plan"}</button>}
  </section>;
}

function Notice({ item }: { item: Extract<ChatItem, { type: "notice" }> }) {
  const { settled, actions } = useChatRows();
  if (item.level === "info" && !item.limit && !item.canRetry) {
    return <div className="ce-row is-note"><span className="ce-row-icon"><Icon name="info" /></span><span className="ce-row-text is-wrapped">{item.text}</span></div>;
  }
  return <div className="ce-notice" data-level={item.limit ? "warning" : item.level} role={item.level === "error" ? "alert" : "status"}>
    <Icon name={item.level === "info" ? "info" : "alert"} />
    <div>
      {item.limit && <strong>{item.limit.label} reached</strong>}
      <p>{item.text}</p>
      {item.limit?.resetsAt && <p className="ce-num">{resetText(item.limit.resetsAt)}</p>}
    </div>
    {item.canRetry && <button type="button" className="ce-btn" disabled={!settled} onClick={() => actions.retry(item)}>
      <Icon name="retry" size={14} />Try again
    </button>}
  </div>;
}

function Compaction({ status }: { status: "running" | "done" | "error" }) {
  return <div className="ce-divider" role="status">
    <span className={status === "running" ? "ce-shine" : undefined}>
      <Icon name="compact" size={14} />
      {status === "running" ? "Compacting context…" : status === "done" ? "Context compacted" : "Context could not be compacted"}
    </span>
  </div>;
}

// ── One block ────────────────────────────────────────────────────────────

export const BlockView = React.memo(function BlockView({ block }: { block: Block }) {
  const { chatId, actions } = useChatRows();
  countRender("block");
  if (block.type === "work") return <WorkGroup items={block.items} live={block.live} />;
  if (block.type === "agents") {
    const working = block.agents.filter(agent => agent.item.status === "running").length;
    return <div className="ce-agents" role="group" aria-label={block.agents.length === 1 ? "Subagent" : block.agents.length + " subagents"}>
      {block.agents.length > 1 && <div className="ce-agents-head">
        <span>{block.agents.length} subagents</span>{working > 0 && <span className="ce-num">{working} working</span>}
      </div>}
      {block.agents.map(agent => <Agent key={agent.item.id} item={agent.item} nested={agent.children} />)}
    </div>;
  }
  const { item } = block;
  switch (item.type) {
    case "user": return <UserMessage item={item} />;
    case "assistant": return <div className="ce-reply"><Markdown text={item.text} streaming={item.streaming} /></div>;
    case "todo": return <TodoCard item={item} />;
    case "plan": return <PlanCard item={item} />;
    case "notice": return <Notice item={item} />;
    case "compact": return <Compaction status={item.status} />;
    case "visual": return <div className="ce-visual"><Suspense fallback={<div className="ce-visual-wait" role="status"><Spinner />Loading {item.visual.title}</div>}>
      <ChatVisualView visual={item.visual} chatId={chatId} onReply={actions.reply} />
    </Suspense></div>;
  }
});

/** Read by the render measurement in scripts/test-chat-engine-browser.cjs. */
export function countRender(name: string) {
  const counts = (window as unknown as { __chatRenders?: Record<string, number> }).__chatRenders;
  if (counts) counts[name] = (counts[name] ?? 0) + 1;
}

export function ChangedFiles({ files }: { files: PaneChatFile[] }) {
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

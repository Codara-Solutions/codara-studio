import { useEffect, useId, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import type { ChatQuestion, ChatRequest, ChatResponse } from "@shared/chat-engine";
import Markdown from "../chat/Markdown";
import ChangeCounts from "../Terminal/ChangeCounts";
import RecordedPatch from "../Terminal/RecordedPatch";
import { Icon } from "./icons";
import { MoreMenu } from "./MoreMenu";
import { SchemaForm } from "./SchemaForm";
import { recordedFiles } from "./turns";

// An approval or a plan is a card at the end of the timeline. A question or a
// form opens above the composer. Both follow T3 Code
// (github.com/pingdotgg/t3code, MIT, (c) T3 Tools Inc.:
// TimelinePendingApprovalRow, ComposerPendingApprovalActions,
// ComposerPendingUserInputPanel and pendingUserInput).

const ADVANCE_MS = 200;

type Of<T extends ChatRequest["type"]> = Extract<ChatRequest, { type: T }>;

interface PanelProps<T extends ChatRequest["type"]> {
  request: Of<T>;
  busy: boolean;
  answer(response: ChatResponse): void;
  /** For an agent that offers no way to say no. */
  stop(): void;
  /** Why this request can only be declined from here. */
  declineOnly?: string;
}

function typingIn(target: EventTarget | null): boolean {
  return target instanceof HTMLElement && !!target.closest("textarea, select, input:not([type=radio]):not([type=checkbox])");
}

/** Digits pick a choice. Inside a text box they need Option, or they are text. */
function digit(event: KeyboardEvent): number | null {
  if (event.metaKey || event.ctrlKey || event.shiftKey) return null;
  const match = /^(?:Digit|Numpad)([1-9])$/.exec(event.code);
  return match && event.altKey === typingIn(event.target) ? Number(match[1]) - 1 : null;
}

const APPROVAL_TITLE = {
  command: "Run this command?", edit: "Change these files?",
  tool: "Use this tool?", permission: "Grant this permission?",
};

type Option = Of<"approval">["options"][number];

/** Two buttons, as T3 Code has them; every other choice the agent offered waits in the menu. */
function Choices({ options, busy, pick, stop, declineOnly }: { options: Option[]; busy: boolean; pick(option: Option): void; stop(): void; declineOnly?: string }) {
  const allow = options.find(option => option.role === "allow") ?? options.find(option => option.role === "allow-always");
  const decline = options.find(option => option.role === "deny") ?? options.find(option => option.role === "stop");
  const rest = options.filter(option => option !== allow && option !== decline);
  return <>{declineOnly && <p className="ce-request-text">{declineOnly}</p>}<footer>
    {rest.length > 0 && <MoreMenu label="More options" disabled={busy} actions={rest.map(option => ({ id: option.id, label: option.label, run: () => pick(option) }))} />}
    {decline ? <button type="button" className="ce-btn" disabled={busy} onClick={() => pick(decline)}>{decline.label}</button>
      : <button type="button" className="ce-btn" disabled={busy} onClick={stop}>Decline and stop</button>}
    {allow && <button type="button" className="ce-btn is-primary" disabled={busy} onClick={() => pick(allow)}>{allow.label}</button>}
  </footer></>;
}

function Approval({ request, busy, answer, stop, declineOnly }: PanelProps<"approval">) {
  const files = recordedFiles(request.changes ?? []);
  return <>
    <div className="ce-request-head"><Icon name="shield" className="ce-warn" /><h3>{request.title || APPROVAL_TITLE[request.kind]}</h3></div>
    {request.detail && <pre className="ce-request-detail" tabIndex={0} aria-label="Details">{request.detail}</pre>}
    {files.map(file => <div key={file.path} className="ce-diff">
      <div className="ce-diff-head"><span className="ce-path" title={file.path}>{file.path}</span><ChangeCounts files={[file]} /></div>
      {file.patch && <div className="ce-patch" tabIndex={0} role="group" aria-label={"Changes in " + file.path}><RecordedPatch file={file} split={false} /></div>}
    </div>)}
    {request.reason && <p className="ce-request-text">{request.reason}</p>}
    {request.cwd && <p className="ce-quiet ce-path" title={request.cwd}>in {request.cwd}</p>}
    <Choices options={request.options} busy={busy} stop={stop} declineOnly={declineOnly} pick={option => answer({ type: "approval", optionId: option.id })} />
  </>;
}

function Questions({ request, busy, answer }: PanelProps<"question">) {
  const [index, setIndex] = useState(0);
  const [answers, setAnswers] = useState<Record<string, { chosen: string[]; other: string }>>({});
  const panel = useRef<HTMLDivElement>(null);
  const moved = useRef(false);
  const advance = useRef<number>();
  const [folded, setFolded] = useState(false);
  const heading = useId();
  const { questions } = request;
  const question: ChatQuestion | undefined = questions[index];
  const entry = question && answers[question.id] || { chosen: [], other: "" };
  const values = (item: ChatQuestion) => {
    const given = answers[item.id];
    if (!given) return [];
    // A secret goes out exactly as typed.
    const other = item.secret ? given.other : given.other.trim();
    return other ? [...given.chosen, other] : given.chosen;
  };
  const last = index >= questions.length - 1;
  const answered = question ? values(question).length > 0 : false;

  useEffect(() => {
    if (!moved.current) return;
    panel.current?.querySelector<HTMLElement>("input:checked, .ce-options input, .ce-answer")?.focus();
  }, [index]);

  useEffect(() => () => clearTimeout(advance.current), [index]);

  const go = (next: number) => {
    moved.current = true;
    setIndex(Math.max(0, Math.min(questions.length - 1, next)));
  };
  const submit = () => {
    if (busy) return;
    const missing = questions.findIndex(item => !values(item).length);
    if (missing >= 0) return go(missing);
    answer({ type: "question", answers: Object.fromEntries(questions.map(item => [item.id, values(item)])) });
  };
  // The mark shows on the choice before the next question takes its place.
  const pick = (id: string) => {
    choose(id);
    clearTimeout(advance.current);
    if (question && !question.multiple && !last && !busy) advance.current = window.setTimeout(() => go(index + 1), ADVANCE_MS);
  };
  const choose = (id: string) => {
    if (!question || busy) return;
    const chosen = !question.multiple ? [id] : entry.chosen.includes(id) ? entry.chosen.filter(item => item !== id) : [...entry.chosen, id];
    setAnswers(current => ({ ...current, [question.id]: { chosen, other: question.multiple ? entry.other : "" } }));
  };
  if (!question) return <footer><button type="button" className="ce-btn" disabled={busy} onClick={() => answer({ type: "question", answers: {}, declined: true })}>Dismiss</button></footer>;
  return <div ref={panel} onKeyDown={event => {
    const picked = digit(event);
    if (picked !== null && question.options[picked]) {
      event.preventDefault();
      pick(question.options[picked].id);
    } else if (event.key === "Enter" && !event.nativeEvent.isComposing && !(event.target instanceof HTMLButtonElement) && !event.shiftKey) {
      event.preventDefault();
      if (!answered) return;
      if (last) submit();
      else go(index + 1);
    }
  }}>
    <div className="ce-question-bar">
      <button type="button" aria-expanded={!folded} title={folded ? "Show the question and its options" : "Hide the question and its options"} onClick={() => setFolded(!folded)}>
        <span>{question.header || "Question"}</span>{folded && <span className="ce-question-short">{question.text}</span>}
        {questions.length > 1 && <span className="ce-num" aria-label={`Question ${index + 1} of ${questions.length}`}>{index + 1}/{questions.length}</span>}
        <Icon name="down" size={14} className={folded ? "ce-flip is-open" : "ce-flip"} />
      </button>
      <button type="button" className="ce-ghost" disabled={busy} aria-label="Dismiss question without answering" title="Dismiss question without answering"
        onClick={() => answer({ type: "question", answers: {}, declined: true })}><Icon name="close" size={14} /></button>
    </div>
    {!folded && <>
    <h3 id={heading}>{question.text}</h3>
    {question.multiple && <p className="ce-quiet">Choose one or more.</p>}
    <div className="ce-options" role={question.multiple ? "group" : "radiogroup"} aria-labelledby={heading}>
      {question.options.map((option, position) => <label key={option.id} className="ce-option">
        <input type={question.multiple ? "checkbox" : "radio"} name={heading} disabled={busy}
          checked={entry.chosen.includes(option.id)} onChange={() => choose(option.id)}
          // Arrow keys browse with a click that has no pointer behind it.
          onClick={event => { if (event.detail > 0) pick(option.id); }} />
        <span><strong>{option.label}</strong>{option.description && <small>{option.description}</small>}</span>
        {position < 9 && <kbd aria-hidden="true">{position + 1}</kbd>}
      </label>)}
    </div>
    {(question.allowOther || !question.options.length) && <input key={question.id} className="ce-answer" type={question.secret ? "password" : "text"} disabled={busy}
      autoComplete="off" value={entry.other} aria-label={question.options.length ? "Another answer" : question.text}
      placeholder={question.options.length ? "Or type your own answer" : "Type your answer"}
      onChange={event => {
        const other = event.target.value;
        clearTimeout(advance.current);
        setAnswers(current => ({ ...current, [question.id]: { chosen: question.multiple || !other ? entry.chosen : [], other } }));
      }} />}
    <footer>
      {index > 0 && <button type="button" className="ce-btn is-pill" disabled={busy} onClick={() => go(index - 1)}>Previous</button>}
      <button type="button" className="ce-btn is-primary is-pill" disabled={busy || !answered} onClick={() => last ? submit() : go(index + 1)}>
        {busy ? "Submitting…" : !last ? "Next question" : questions.length > 1 ? "Submit answers" : "Submit answer"}
      </button>
    </footer>
    </>}
  </div>;
}

/** A question that may be a permission: read here, answered elsewhere. */
function DeclinedQuestion({ request, busy, answer, declineOnly }: PanelProps<"question">) {
  return <div>
    {request.questions.map(({ id, header, text }) => <div key={id}>
      <div className="ce-request-head"><Icon name="shield" className="ce-warn" /><h3>{header || text}</h3></div>
      {header && header !== text && <p className="ce-request-text">{text}</p>}
    </div>)}
    <p className="ce-request-text">{declineOnly}</p>
    <footer><button type="button" className="ce-btn" disabled={busy} onClick={() => answer({ type: "question", answers: {}, declined: true })}>Decline</button></footer>
  </div>;
}

function PlanReview({ request, busy, answer, stop, declineOnly }: PanelProps<"plan">) {
  const [note, setNote] = useState("");
  const deny = request.options.some(option => option.role === "deny");
  return <>
    <div className="ce-request-head"><Icon name="tasks" /><h3>Review the plan</h3></div>
    <div className="ce-request-plan" tabIndex={0} role="group" aria-label="Plan"><Markdown text={request.text} /></div>
    <input className="ce-note" value={note} aria-label={deny ? "Optional: what should change?" : "Optional: add a comment"}
      placeholder={deny ? "Optional: what should change?" : "Optional: add a comment"} onChange={event => setNote(event.target.value)} />
    <Choices options={request.options} busy={busy} stop={stop} declineOnly={declineOnly} pick={option => {
      const message = note.trim();
      answer({ type: "plan", optionId: option.id, ...(message ? { message } : {}) });
    }} />
  </>;
}

export function webUrl(value: string | undefined): URL | null {
  if (!value || !URL.canParse(value)) return null;
  const url = new URL(value);
  return url.protocol === "https:" || url.protocol === "http:" ? url : null;
}

function Elicitation({ request, busy, answer, declineOnly }: PanelProps<"elicitation">) {
  const [opened, setOpened] = useState(false);
  const url = webUrl(request.url);
  const decline = () => answer({ type: "elicitation", action: "decline" });
  return <div>
    <div className="ce-request-head"><Icon name="mcp" /><h3>{request.server} asks for information</h3></div>
    <p className="ce-request-text">{request.message}</p>
    {declineOnly ? <>
      <p className="ce-request-text">{declineOnly}</p>
      <footer><button type="button" className="ce-btn" disabled={busy} onClick={decline}>Decline</button></footer>
    </> : request.url ? <>
      {/* The whole address, so the user can judge where it leads. */}
      <pre className="ce-request-detail" tabIndex={0}>{url?.href ?? request.url}</pre>
      {!url && <p className="ce-field-error">Studio opens only web addresses. You can decline this request.</p>}
      <footer>
        <button type="button" className="ce-btn" disabled={busy} onClick={decline}>Decline</button>
        {url && <button type="button" className={opened ? "ce-btn" : "ce-btn is-primary"} disabled={busy} onClick={() => {
          setOpened(true);
          void window.spark.openExternal(url.href);
        }}>Open {url.host}</button>}
        {url && opened && <button type="button" className="ce-btn is-primary" disabled={busy} onClick={() => answer({ type: "elicitation", action: "accept" })}>I finished there</button>}
      </footer>
    </> : <SchemaForm schema={request.schema} disabled={busy} decline={decline} submit={content => answer({ type: "elicitation", action: "accept", content })} />}
  </div>;
}

export function requestTitle(request: ChatRequest): string {
  switch (request.type) {
    case "approval": return request.title || APPROVAL_TITLE[request.kind];
    case "question": return request.questions[0]?.text ?? "The agent has a question";
    case "plan": return "Review the plan";
    case "elicitation": return request.server + " asks for information";
  }
}

export function inTimeline(request: ChatRequest): boolean {
  return request.type === "approval" || request.type === "plan";
}

export function RequestPanel({ requests, respond, stop, declineOnly }: {
  requests: ChatRequest[];
  respond(id: string, response: ChatResponse): Promise<boolean>;
  stop(): void;
  declineOnly?: string;
}) {
  const [answering, setAnswering] = useState<string | null>(null);
  const ref = useRef<HTMLElement>(null);
  const request = requests[0];
  const id = request?.id;
  const hadFocus = useRef(false);

  // The next request takes over from the one just answered, and only then:
  // focus must never leave a message someone is typing.
  useEffect(() => {
    setAnswering(null);
    if (!hadFocus.current) return;
    hadFocus.current = false;
    if (id) ref.current?.focus();
    else document.querySelector<HTMLElement>("[data-pane-chat-composer]")?.focus();
  }, [id]);

  if (!request) return null;
  const answer = (response: ChatResponse) => {
    hadFocus.current = !!ref.current?.contains(document.activeElement);
    setAnswering(request.id);
    void respond(request.id, response).then(ok => {
      if (!ok) setAnswering(current => current === request.id ? null : current);
    });
  };
  const shared = { busy: answering === request.id, answer, stop, declineOnly };
  let body: ReactNode;
  switch (request.type) {
    case "approval": body = <Approval request={request} {...shared} />; break;
    case "question": body = declineOnly && !request.fromAgent ? <DeclinedQuestion request={request} {...shared} /> : <Questions request={request} {...shared} />; break;
    case "plan": body = <PlanReview request={request} {...shared} />; break;
    case "elicitation": body = <Elicitation request={request} {...shared} />; break;
  }
  return <section ref={ref} key={request.id} className={inTimeline(request) ? "ce-request" : "ce-request ce-banner"} tabIndex={-1} aria-label={requestTitle(request)} data-chat-request={request.type}>
    {requests.length > 1 && <p className="ce-quiet ce-num">1 of {requests.length} requests</p>}
    {body}
  </section>;
}

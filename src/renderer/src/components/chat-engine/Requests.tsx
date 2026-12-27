import { useEffect, useId, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import type { ChatQuestion, ChatRequest, ChatResponse } from "@shared/chat-engine";
import Markdown from "../chat/Markdown";
import ChangeCounts from "../Terminal/ChangeCounts";
import RecordedPatch from "../Terminal/RecordedPatch";
import { Icon } from "./icons";
import { SchemaForm } from "./SchemaForm";
import { recordedFiles } from "./turns";

// Requests docked at the composer. The question flow (numbered choices, one
// question at a time, advance on a single choice) follows T3 Code
// (github.com/pingdotgg/t3code, MIT, (c) T3 Tools Inc.:
// ComposerPendingUserInputPanel and pendingUserInput).

type Of<T extends ChatRequest["type"]> = Extract<ChatRequest, { type: T }>;

interface PanelProps<T extends ChatRequest["type"]> {
  request: Of<T>;
  busy: boolean;
  answer(response: ChatResponse): void;
  /** For an agent that offers no way to say no. */
  stop(): void;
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

function Note({ value, change, label }: { value: string; change(value: string): void; label: string }) {
  return <input className="ce-note" value={value} aria-label={label} placeholder={label} onChange={event => change(event.target.value)} />;
}

const APPROVAL_TITLE = {
  command: "Run this command?", edit: "Change these files?",
  tool: "Use this tool?", permission: "Grant this permission?",
};

function Approval({ request, busy, answer, stop }: PanelProps<"approval">) {
  const [note, setNote] = useState("");
  const files = recordedFiles(request.changes ?? []);
  const { options } = request;
  const main = options.find(option => option.role === "allow") ?? options.find(option => option.role === "allow-always");
  const canDecline = options.some(option => option.role === "deny" || option.role === "stop");
  const pick = (index: number) => {
    const option = options[index];
    if (!option || busy) return;
    const message = note.trim();
    answer({ type: "approval", optionId: option.id, ...(message && option.role === "deny" ? { message } : {}) });
  };
  return <div onKeyDown={event => {
    const index = digit(event);
    if (index === null || !options[index]) return;
    event.preventDefault();
    pick(index);
  }}>
    <div className="ce-request-head"><Icon name="shield" className="ce-warn" /><h3>{request.title || APPROVAL_TITLE[request.kind]}</h3></div>
    {request.reason && <p className="ce-request-text">{request.reason}</p>}
    {request.detail && <pre className="ce-request-detail" tabIndex={0} aria-label="Details">{request.detail}</pre>}
    {request.cwd && <p className="ce-quiet ce-path" title={request.cwd}>in {request.cwd}</p>}
    {files.map(file => <div key={file.path} className="ce-diff">
      <div className="ce-diff-head"><span className="ce-path" title={file.path}>{file.path}</span><ChangeCounts files={[file]} /></div>
      {file.patch && <div className="ce-patch" tabIndex={0} role="group" aria-label={"Changes in " + file.path}><RecordedPatch file={file} split={false} /></div>}
    </div>)}
    {options.some(option => option.role === "deny") && <Note value={note} change={setNote} label="Optional: what to do instead" />}
    <footer>
      {!canDecline && <button type="button" className="ce-btn" disabled={busy} onClick={stop}>Decline and stop</button>}
      {options.map((option, index) => ({ option, index }))
        .reverse().sort((a, b) => Number(a.option === main) - Number(b.option === main))
        .map(({ option, index }) => <button key={option.id} type="button" disabled={busy} onClick={() => pick(index)}
          className={option === main ? "ce-btn is-primary" : "ce-btn"}>
          {option.label}{index < 9 && <kbd aria-hidden="true">{index + 1}</kbd>}
        </button>)}
    </footer>
  </div>;
}

function Questions({ request, busy, answer }: PanelProps<"question">) {
  const [index, setIndex] = useState(0);
  const [answers, setAnswers] = useState<Record<string, { chosen: string[]; other: string }>>({});
  const panel = useRef<HTMLDivElement>(null);
  const moved = useRef(false);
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
      choose(question.options[picked].id);
      // Picking by number means the answer is decided. Arrow keys only browse.
      if (!question.multiple && !last) go(index + 1);
    } else if (event.key === "Enter" && !event.nativeEvent.isComposing && !(event.target instanceof HTMLButtonElement) && !event.shiftKey) {
      event.preventDefault();
      if (!answered) return;
      if (last) submit();
      else go(index + 1);
    }
  }}>
    <div className="ce-request-head">
      <h3 id={heading}>{question.text}</h3>
      {questions.length > 1 && <span className="ce-num" aria-label={`Question ${index + 1} of ${questions.length}`}>{index + 1}/{questions.length}</span>}
    </div>
    {question.multiple && <p className="ce-quiet">Choose one or more.</p>}
    <div className="ce-options" role={question.multiple ? "group" : "radiogroup"} aria-labelledby={heading}>
      {question.options.map((option, position) => <label key={option.id} className="ce-option">
        <input type={question.multiple ? "checkbox" : "radio"} name={heading} disabled={busy}
          checked={entry.chosen.includes(option.id)} onChange={() => choose(option.id)} />
        <span><strong>{option.label}</strong>{option.description && <small>{option.description}</small>}</span>
        {position < 9 && <kbd aria-hidden="true">{position + 1}</kbd>}
      </label>)}
    </div>
    {(question.allowOther || !question.options.length) && <input key={question.id} className="ce-answer" type={question.secret ? "password" : "text"} disabled={busy}
      autoComplete="off" value={entry.other} aria-label={question.options.length ? "Another answer" : question.text}
      placeholder={question.options.length ? "Or type your own answer" : "Type your answer"}
      onChange={event => {
        const other = event.target.value;
        setAnswers(current => ({ ...current, [question.id]: { chosen: question.multiple || !other ? entry.chosen : [], other } }));
      }} />}
    <footer>
      <button type="button" className="ce-btn" disabled={busy} onClick={() => answer({ type: "question", answers: {}, declined: true })}>Skip</button>
      <span className="ce-grow" />
      {index > 0 && <button type="button" className="ce-btn" disabled={busy} onClick={() => go(index - 1)}>Previous</button>}
      <button type="button" className="ce-btn is-primary" disabled={busy || !answered} onClick={() => last ? submit() : go(index + 1)}>{last ? "Submit" : "Next"}</button>
    </footer>
  </div>;
}

function PlanReview({ request, busy, answer, stop }: PanelProps<"plan">) {
  const [note, setNote] = useState("");
  const main = request.options.find(option => option.role === "allow");
  const deny = request.options.find(option => option.role === "deny");
  const pick = (id: string) => {
    if (busy) return;
    const message = note.trim();
    answer({ type: "plan", optionId: id, ...(message ? { message } : {}) });
  };
  return <div onKeyDown={event => {
    const index = digit(event);
    if (index !== null && request.options[index]) {
      event.preventDefault();
      pick(request.options[index].id);
    }
  }}>
    <div className="ce-request-head"><Icon name="tasks" /><h3>Review the plan</h3></div>
    <div className="ce-request-plan" tabIndex={0} role="group" aria-label="Plan"><Markdown text={request.text} /></div>
    <Note value={note} change={setNote} label={deny ? "Optional: what should change?" : "Optional: add a comment"} />
    <footer>
      {!deny && <button type="button" className="ce-btn" disabled={busy} onClick={stop}>Decline and stop</button>}
      {request.options.map((option, index) => ({ option, index }))
        .reverse().sort((a, b) => Number(a.option === main) - Number(b.option === main))
        .map(({ option, index }) => <button key={option.id} type="button" disabled={busy} onClick={() => pick(option.id)}
          className={option === main ? "ce-btn is-primary" : "ce-btn"}>{option.label}{index < 9 && <kbd aria-hidden="true">{index + 1}</kbd>}</button>)}
    </footer>
  </div>;
}

export function webUrl(value: string | undefined): URL | null {
  if (!value || !URL.canParse(value)) return null;
  const url = new URL(value);
  return url.protocol === "https:" || url.protocol === "http:" ? url : null;
}

function Elicitation({ request, busy, answer }: PanelProps<"elicitation">) {
  const [opened, setOpened] = useState(false);
  const url = webUrl(request.url);
  const decline = () => answer({ type: "elicitation", action: "decline" });
  return <div>
    <div className="ce-request-head"><Icon name="mcp" /><h3>{request.server} asks for information</h3></div>
    <p className="ce-request-text">{request.message}</p>
    {request.url ? <>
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

export function RequestPanel({ requests, respond, stop }: {
  requests: ChatRequest[];
  respond(id: string, response: ChatResponse): Promise<boolean>;
  stop(): void;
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
  const shared = { busy: answering === request.id, answer, stop };
  let body: ReactNode;
  switch (request.type) {
    case "approval": body = <Approval request={request} {...shared} />; break;
    case "question": body = <Questions request={request} {...shared} />; break;
    case "plan": body = <PlanReview request={request} {...shared} />; break;
    case "elicitation": body = <Elicitation request={request} {...shared} />; break;
  }
  return <section ref={ref} key={request.id} className="ce-request" tabIndex={-1} aria-label={requestTitle(request)} data-chat-request={request.type}>
    {requests.length > 1 && <p className="ce-quiet ce-num">1 of {requests.length} requests</p>}
    {body}
  </section>;
}

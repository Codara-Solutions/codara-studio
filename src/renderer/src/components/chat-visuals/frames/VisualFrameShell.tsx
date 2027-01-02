import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode, type RefObject } from "react";
import { terminalLinkActions, type TerminalLinkActionId } from "../../Terminal/terminalLinks";
import { runTerminalLinkAction } from "../../Terminal/terminalActions";
import { useSecretHeld } from "./useVisualFrame";
import "./visual-frames.css";

const PATHS = {
  reload: "M13 4v3h-3M12.8 7A5 5 0 1 0 13 9.6",
  expand: "M9.5 3h3.5v3.5M13 3 9 7M6.5 13H3V9.5M3 13l4-4",
  collapse: "M13 6.5H9.5V3M9.5 6.5 13 3M3 9.5h3.5V13M6.5 9.5 3 13",
} as const;

function FrameButton({ icon, label, onClick, buttonRef }: {
  icon: keyof typeof PATHS;
  label: string;
  onClick(): void;
  buttonRef?: RefObject<HTMLButtonElement>;
}) {
  return <button ref={buttonRef} type="button" className="visual-frame-button" aria-label={label} title={label} onClick={onClick}>
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4"
      strokeLinecap="round" strokeLinejoin="round" aria-hidden><path d={PATHS[icon]} /></svg>
  </button>;
}

export interface FrameQuestion {
  message: string;
  detail?: string;
  choices: { id: string; label: string }[];
  dismiss: string;
}

/** Questions a page causes are asked outside its frame, where it cannot draw or press anything. */
export function useFrameQuestions() {
  const [queue, setQueue] = useState<(FrameQuestion & { answer(id: string | null): void })[]>([]);
  const queueRef = useRef(queue);
  queueRef.current = queue;
  const ask = useCallback((question: FrameQuestion) => new Promise<string | null>((resolve) => {
    const entry = {
      ...question,
      answer: (id: string | null) => {
        setQueue((current) => current.filter((item) => item !== entry));
        resolve(id);
      },
    };
    setQueue((current) => [...current, entry]);
  }), []);
  const dismissAll = useCallback(() => { for (const question of queueRef.current) question.answer(null); }, []);
  useEffect(() => dismissAll, [dismissAll]);
  return useMemo(() => ({ question: queue[0] ?? null, ask, dismissAll }), [queue, ask, dismissAll]);
}

/** Asks how to open a link. True once the user chose a browser or copied it. */
export async function askToOpenLink(ask: (question: FrameQuestion) => Promise<string | null>, url: string): Promise<boolean> {
  const choice = await ask({
    message: "Open this link?", detail: url,
    choices: terminalLinkActions(url).map(({ id, label }) => ({ id, label })),
    dismiss: "Cancel",
  });
  if (!choice) return false;
  runTerminalLinkAction(choice as TerminalLinkActionId, url);
  return true;
}

type AskedQuestion = FrameQuestion & { answer(id: string | null): void };

export function FrameQuestionBox({ question }: { question: AskedQuestion }) {
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => box.current?.querySelector("button")?.focus({ preventScroll: true }), [question]);
  return <div ref={box} className="visual-frame-question" role="alertdialog" aria-label={question.message}>
    <p>{question.message}</p>
    {question.detail && <pre>{question.detail}</pre>}
    <div>
      <button type="button" onClick={() => question.answer(null)}>{question.dismiss}</button>
      {question.choices.map((choice) =>
        <button key={choice.id} type="button" data-choice onClick={() => question.answer(choice.id)}>{choice.label}</button>)}
    </div>
  </div>;
}

export interface FrameNotice {
  text: string;
  retry?: string;
}

/**
 * The box around a visual's frame: its buttons, questions, notices and full
 * screen. Full screen puts the same box in the top layer, because a frame that
 * moves in the document starts over.
 */
export function VisualFrameShell({ boxRef, title, height, full, onFull, onReload, question, notice, warning, busy, bordered, children }: {
  boxRef: RefObject<HTMLDivElement>;
  title: string;
  height: number;
  full: boolean;
  onFull(full: boolean): void;
  onReload(): void;
  question: AskedQuestion | null;
  /** Shown in the frame's place. */
  notice?: FrameNotice | null;
  /** Shown above the frame. */
  warning?: string | null;
  busy?: boolean;
  bordered?: boolean;
  children?: ReactNode;
}) {
  const held = useSecretHeld();
  const layerRef = useRef<HTMLDivElement>(null);
  const exitRef = useRef<HTMLButtonElement>(null);
  const onFullRef = useRef(onFull);
  onFullRef.current = onFull;
  useLayoutEffect(() => {
    const layer = layerRef.current;
    if (!full || !layer) return;
    const before = document.activeElement;
    layer.popover = "manual";
    layer.showPopover();
    exitRef.current?.focus({ preventScroll: true });
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopImmediatePropagation();
      onFullRef.current(false);
    };
    window.addEventListener("keydown", onKey, true);
    return () => {
      window.removeEventListener("keydown", onKey, true);
      layer.popover = null;
      if (before instanceof HTMLElement && before.isConnected) before.focus({ preventScroll: true });
    };
  }, [full]);

  return <div ref={boxRef} className="visual-frame" data-bordered={bordered || undefined}
    style={{ "--visual-frame-height": `${height}px` } as CSSProperties}>
    <div ref={layerRef} className="visual-frame-layer" data-full={full || undefined}
      role={full ? "dialog" : undefined} aria-modal={full || undefined} aria-label={full ? title : undefined}>
      {full && <header>
        <strong>{title}</strong>
        <FrameButton icon="reload" label="Reload" onClick={onReload} />
        <FrameButton icon="collapse" label="Exit full screen" onClick={() => onFull(false)} buttonRef={exitRef} />
      </header>}
      {question && <FrameQuestionBox question={question} />}
      {warning && <p className="visual-frame-warning" role="status">{warning}</p>}
      {notice ? <div className="visual-frame-notice" role="status">
        <p>{notice.text}</p>
        {notice.retry && <button type="button" onClick={onReload}>{notice.retry}</button>}
      </div> : <div className="visual-frame-page" aria-busy={busy || undefined}>
        {children}
        {(held || busy) && <p className="visual-frame-loading" role="status">{held ? "Hidden while you type a secret." : "Loading…"}</p>}
        {!full && <div className="visual-frame-tools">
          <FrameButton icon="reload" label="Reload" onClick={onReload} />
          <FrameButton icon="expand" label="Open full screen" onClick={() => onFull(true)} />
        </div>}
      </div>}
    </div>
  </div>;
}

/** What every visual's frame may do: run its scripts and forms, in an origin of its own. */
export const FRAME_ATTRIBUTES = {
  sandbox: "allow-scripts allow-forms",
  allow: "",
  referrerPolicy: "no-referrer",
  credentialless: "",
} as const;

export const GONE: FrameNotice = { text: "This visual is no longer saved." };
export const TOO_MANY_MESSAGES: FrameNotice = { text: "This visual was stopped because it sent too many messages.", retry: "Reload" };

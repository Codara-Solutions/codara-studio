import { lazy, Suspense, useEffect, useRef, useState, type ComponentType, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { cardTable, delimited } from "@shared/chat-cards";
import type { ChatCard, ChatVisual } from "@shared/chat-visuals";
import NumbersCard, { type NumbersState } from "./NumbersCard";
import ChoicesCard from "./ChoicesCard";
import { SecretCard } from "./SecretPrompt";
import TableCard from "./TableCard";
import { ActionButton } from "./controls";
import "./chat-visuals.css";

const ChartCard = lazy(() => import("./ChartCard"));
const DiagramCard = lazy(() => import("./DiagramCard"));
const ImageCard = lazy(() => import("./ImageCard"));

export interface ChatVisualProps {
  visual: ChatVisual;
  chatId: string;
  /** The page so far, while the agent still writes it. */
  draft?: string;
  /** Resolves with text for the user when the answer did not go out. */
  onReply?(text: string): void | Promise<string | null>;
  /** Puts text in the message box, where there is one. */
  onDraft?(text: string): void;
  /** A box for a secret is open in the card, or no longer. */
  onHold?(held: boolean): void;
}

type FrameModule = { default: ComponentType<ChatVisualProps> };
const frames = import.meta.glob<FrameModule>("./frames/{HtmlVisual,McpAppVisual}.tsx");
const frame = (name: string) => {
  const load = frames[`./frames/${name}.tsx`];
  return load ? lazy(load) : null;
};
const FRAMES = { html: frame("HtmlVisual"), "mcp-app": frame("McpAppVisual") };

/** `actions` are the surrounding surface's own controls, such as Close. */
export default function ChatVisualView({ actions, ...props }: ChatVisualProps & { actions?: ReactNode }) {
  const { visual } = props;
  if (visual.kind === "card") return <CardFrame {...props} card={visual.card} actions={actions} />;
  const Frame = FRAMES[visual.kind];
  if (Frame && !actions) return <Suspense fallback={<Loading />}><Frame {...props} /></Suspense>;
  return <section className="chat-visual" aria-label={visual.title}>
    <header><strong>{visual.title}</strong>{actions}</header>
    {Frame ? <Suspense fallback={<Loading />}><Frame {...props} /></Suspense>
      : <p className="chat-visual-note">This visual is no longer saved.</p>}
  </section>;
}

function Loading() {
  return <p className="chat-visual-note" role="status">Loading…</p>;
}

function CardFrame({ visual, card, onReply, onHold, actions }: ChatVisualProps & { card: ChatCard; actions?: ReactNode }) {
  const [full, setFull] = useState(false);
  const [asTable, setAsTable] = useState(false);
  const [image, setImage] = useState(0);
  const [numbers, setNumbers] = useState<NumbersState>(() =>
    ({ column: 0, quantities: card.type === "numbers" ? card.answer.quantities : undefined }));
  const data = cardTable(card);
  const source = card.type === "diagram" ? card.mermaid : null;
  const body = (large: boolean) => {
    switch (card.type) {
      case "numbers": return <NumbersCard answer={card.answer} state={numbers} onState={setNumbers} />;
      case "choices": return <ChoicesCard id={visual.id} title={visual.title} card={card} onReply={onReply} />;
      case "secret": return <SecretCard key={visual.id} secret={{ id: visual.id, card }} onHold={onHold} />;
      case "table": return <TableCard title={visual.title} table={card} />;
      case "chart": return asTable ? <TableCard title={visual.title} table={data!} /> : <ChartCard card={card} title={visual.title} full={large} />;
      case "diagram": return <DiagramCard source={card.mermaid} title={visual.title} full={large} onOpen={() => setFull(true)} />;
      case "gallery": case "compare":
        return <ImageCard id={visual.id} card={card} full={large} index={image} setIndex={setImage} onOpen={() => setFull(true)} />;
    }
  };
  const tools = <>
    {card.type === "numbers" && card.answer.quantities && <ActionButton icon="reset" label="Reset quantities"
      onClick={() => setNumbers({ column: 0, quantities: card.answer.quantities })} />}
    {card.type === "chart" && <ActionButton icon={asTable ? "chart" : "table"} label={asTable ? "Show chart" : "Show as table"}
      pressed={asTable} onClick={() => setAsTable(!asTable)} />}
    {data && <ActionButton icon="copy" label="Copy as table" copy={() => delimited(data, "\t")} />}
    {data && <ActionButton icon="csv" label="Copy as CSV" copy={() => delimited(data, ",")} />}
    {source && <ActionButton icon="copy" label="Copy diagram source" copy={() => source} />}
  </>;
  return <section className="chat-visual" data-card={card.type} aria-label={visual.title}>
    <header>
      <strong>{visual.title}</strong>
      <div className="chat-visual-actions">
        {tools}
        {card.type !== "choices" && card.type !== "secret" && <ActionButton icon="expand" label="Open full size" onClick={() => setFull(true)} />}
        {actions}
      </div>
    </header>
    <Suspense fallback={<Loading />}>{body(false)}</Suspense>
    {full && <FullSize title={visual.title} tools={tools} onClose={() => setFull(false)}>
      <Suspense fallback={<Loading />}>{body(true)}</Suspense>
    </FullSize>}
  </section>;
}

function FullSize({ title, tools, onClose, children }: { title: string; tools: ReactNode; onClose(): void; children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const dialog = ref.current!;
    const before = document.activeElement;
    dialog.showModal();
    return () => {
      dialog.close();
      if (before instanceof HTMLElement && before.isConnected) before.focus({ preventScroll: true });
    };
  }, []);
  return createPortal(<dialog ref={ref} className="chat-visual-dialog" aria-label={title} aria-modal="true"
    onCancel={event => { event.preventDefault(); onClose(); }}
    // React bubbles through the portal into the pane that owns the card.
    onKeyDown={event => event.stopPropagation()}
    onPaste={event => event.stopPropagation()}
    onClick={event => { if (event.target === event.currentTarget) onClose(); }}>
    <div className="chat-visual is-full">
      <header>
        <strong>{title}</strong>
        <div className="chat-visual-actions">
          {tools}
          <ActionButton icon="close" label="Close full size" onClick={onClose} />
        </div>
      </header>
      {children}
    </div>
  </dialog>, document.body);
}

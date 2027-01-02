import { useEffect, useRef, useState, type KeyboardEvent, type SyntheticEvent } from "react";
import type { ChatCard, ChatVisual } from "@shared/chat-visuals";
import { Icon } from "../chat-engine/icons";
import "./secret-prompt.css";

// A secret an agent asked for. All of its look is here and in
// secret-prompt.css: the box that takes it (at the message box in Chat, beside
// the pane in a terminal) and the one line the conversation keeps.

export interface OpenSecret {
  id: string;
  card: Extract<ChatCard, { type: "secret" }>;
}

export function asSecret(visual: ChatVisual): OpenSecret | null {
  return visual.kind === "card" && visual.card.type === "secret" ? { id: visual.id, card: visual.card } : null;
}

/**
 * The first secret an agent still waits for, and how to drop one that is over.
 * Main is asked, because a saved one outlives its agent when Studio restarts.
 */
export function useOpenSecret(secrets: readonly OpenSecret[]): [OpenSecret | null, (id: string) => void] {
  const [open, setOpen] = useState<readonly string[]>([]);
  const wanted = secrets.filter(secret => !secret.card.outcome);
  const key = wanted.map(secret => secret.id).join();
  useEffect(() => {
    if (!key) return;
    let live = true;
    void window.spark.chatVisuals.openSecrets().then(ids => { if (live) setOpen(ids); }, () => undefined);
    return () => { live = false; };
  }, [key]);
  return [wanted.find(secret => open.includes(secret.id)) ?? null, id => setOpen(ids => ids.filter(other => other !== id))];
}

export function SecretLine({ card }: { card: OpenSecret["card"] }) {
  const { name, outcome } = card;
  return <p className="secret-line" data-outcome={outcome} title={card.file}>
    <Icon name={outcome === "saved" ? "check" : "key"} />
    <span>{outcome === "saved" ? `${name} saved in ${card.shown}`
      : outcome === "skipped" ? `${name} skipped. Nothing was saved.`
      : outcome ? `The agent stopped waiting for ${name}. Nothing was saved.`
      : `Needs ${name}. ${card.reason}`}</span>
  </p>;
}

// The pane around the box reads keys and pastes for its own message box.
const keep = (event: SyntheticEvent) => event.stopPropagation();
const keepKeys = (event: KeyboardEvent) => {
  if (!event.ctrlKey && !event.metaKey) event.stopPropagation();
};

/**
 * The value lives only in the field: never in React state, a draft or storage.
 * Main writes it to the file and answers without it.
 */
export function SecretPrompt({ secret: { id, card }, onGone }: { secret: OpenSecret; onGone(message: string): void }) {
  const field = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    const input = field.current;
    return () => { if (input) input.value = ""; };
  }, []);

  const answer = async (value: string | null) => {
    if (busy) return;
    setBusy(true);
    setError("");
    const result = await window.spark.chatVisuals.answerSecret(id, value)
      .catch(() => ({ ok: false as const, error: "Studio did not answer. Check the file before you try again.", gone: undefined }));
    setBusy(false);
    if (result.ok) return;
    if (result.gone) onGone(result.error);
    else setError(result.error);
  };
  const save = card.outside ? "Save outside the workspace" : "Save";

  return <form className="secret-prompt" aria-label={`Secret: ${card.name}`} autoComplete="off" onKeyDown={keepKeys} onKeyUp={keepKeys} onInput={keep}
    onSubmit={event => { event.preventDefault(); void answer(field.current?.value ?? ""); }}>
    <label>
      <span className="secret-prompt-name" title={card.reason}><Icon name="key" size={15} /><span>{card.name}</span></span>
      <input ref={field} className="secret-prompt-field" type="password" autoComplete="new-password" spellCheck={false} readOnly={busy} placeholder="Paste or type it here"
        onPaste={event => {
          event.stopPropagation();
          // A password field drops line breaks without a word, which would save a broken value.
          if (!/[\r\n]/.test(event.clipboardData.getData("text/plain").trim())) return setError("");
          event.preventDefault();
          setError("This value has several lines. Add it to the file yourself.");
        }} />
    </label>
    {card.outside && <p className="secret-prompt-outside">This file is outside the agent's workspace.</p>}
    {error && <p role="alert">{error}</p>}
    <footer>
      <span className="secret-prompt-file" title={card.file}><Icon name="lock" size={14} /><span>Goes to {card.shown}, not into the chat</span></span>
      {card.link && <button type="button" title={card.link} onClick={() => void window.spark.openExternal(card.link!)}>Where do I find it?</button>}
      <span className="secret-prompt-end">
        <button type="button" className="secret-prompt-skip" disabled={busy} onClick={() => void answer(null)}>Skip</button>
        <button type="submit" className="secret-prompt-save" aria-label={save} title={save} disabled={busy}><Icon name="check" /></button>
      </span>
    </footer>
  </form>;
}

/** Beside a terminal, which has no message box: what it is for, and the box while the agent waits. */
export function SecretCard({ secret }: { secret: OpenSecret }) {
  const [open, drop] = useOpenSecret([secret]);
  return <div className="secret-card">
    <SecretLine card={secret.card} />
    {open && <SecretPrompt secret={open} onGone={drop.bind(null, open.id)} />}
  </div>;
}

import { useEffect, useReducer, useRef, useState, type KeyboardEvent, type SyntheticEvent } from "react";
import type { ChatCard, ChatVisual } from "@shared/chat-visuals";
import { endSecretField, holdSecretField, releaseSecretField, secretBoxShown } from "../../lib/secretHold";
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

/** The ids main still waits on, or null until it answers. A saved card outlives its agent when Studio restarts. */
function useOpenIds(wanted: string): [readonly string[] | null, (ids: readonly string[]) => void] {
  const [open, setOpen] = useState<readonly string[] | null>(null);
  useEffect(() => {
    if (!wanted) return;
    let live = true;
    void window.spark.chatVisuals.openSecrets().then(ids => { if (live) setOpen(ids); }, () => undefined);
    return () => { live = false; };
  }, [wanted]);
  return [open, setOpen];
}

/** Which secret has the box, and whether its agent still waits. */
export interface SecretSlot {
  secret: OpenSecret | null;
  /** Nobody waits any more. The box stays, and takes nothing, until the user puts it away. */
  ended: boolean;
  answered(id: string): boolean;
  /** The field has focus or text in it. */
  hold(typing: boolean): void;
  /** Main no longer knew it. */
  gone(id: string): void;
  dismiss(): void;
}

export function useSecretSlot(secrets: readonly OpenSecret[]): SecretSlot {
  const [, redraw] = useReducer((count: number) => count + 1, 0);
  const typing = useRef(false);
  const shown = useRef<{ secret: OpenSecret; ended: boolean } | null>(null);
  const wanted = secrets.filter(secret => !secret.card.outcome);
  const [open, setOpen] = useOpenIds(wanted.map(secret => secret.id).join());
  const answered = (id: string) => {
    const outcome = secrets.find(secret => secret.id === id)?.card.outcome;
    return outcome === "saved" || outcome === "skipped";
  };
  let secret = wanted.find(({ id }) => open?.includes(id)) ?? null;
  const last = shown.current;
  if (last && answered(last.secret.id)) typing.current = false;
  // It ended by itself under the user's hands: what they still type must land nowhere.
  const ended = !!last && last.secret.id !== secret?.id && !answered(last.secret.id) && (last.ended || typing.current);
  if (ended) secret = last.secret;
  shown.current = secret && { secret, ended };
  return {
    secret, ended, answered,
    hold: now => { typing.current = now; },
    gone: id => {
      if (shown.current?.secret.id === id) shown.current.ended = true;
      setOpen((open ?? []).filter(other => other !== id));
    },
    dismiss: () => {
      shown.current = null;
      typing.current = false;
      redraw();
    },
  };
}

export function SecretLine({ secret: { id, card } }: { secret: OpenSecret }) {
  const [open] = useOpenIds(card.outcome ? "" : id);
  const { name } = card;
  const outcome = card.outcome ?? (open && !open.includes(id) ? "expired" : undefined);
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
export function SecretPrompt({ slot, secret: { id, card }, visible = true }: { slot: SecretSlot; secret: OpenSecret; visible?: boolean }) {
  const { ended } = slot;
  const form = useRef<HTMLFormElement>(null);
  const field = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    const input = field.current;
    const clear = () => {
      if (!input) return;
      input.value = "";
      endSecretField(input);
    };
    if (ended) clear();
    return clear;
  }, [ended]);
  useEffect(() => {
    const box = form.current;
    // A Chat in a hidden tab keeps its place, so the observer alone calls it seen.
    if (!box || ended || !visible) return;
    const observer = new IntersectionObserver((entries) => secretBoxShown(box, entries.at(-1)!.isIntersecting));
    observer.observe(box);
    return () => {
      observer.disconnect();
      secretBoxShown(box, false);
    };
  }, [ended, visible]);
  const typing = () => {
    const input = field.current;
    if (!input) return;
    const focused = document.activeElement === input;
    slot.hold(focused || !!input.value);
    if (focused && !busy && !ended) holdSecretField(input);
  };
  // A failed save gives the field back.
  useEffect(typing, [error]);

  const answer = async (value: string | null) => {
    if (busy || ended) return;
    releaseSecretField();
    setBusy(true);
    setError("");
    const result = await window.spark.chatVisuals.answerSecret(id, value)
      .catch(() => ({ ok: false as const, error: "Studio did not answer. Check the file before you try again.", gone: undefined }));
    setBusy(false);
    if (result.ok) return;
    if (result.gone) slot.gone(id);
    else setError(result.error);
  };
  const save = card.outside ? "Save outside the workspace" : "Save";

  return <form ref={form} className="secret-prompt" aria-label={`Secret: ${card.name}`} autoComplete="off" onKeyDown={keepKeys} onKeyUp={keepKeys} onInput={keep}
    onSubmit={event => { event.preventDefault(); void answer(field.current?.value ?? ""); }}>
    <label>
      <span className="secret-prompt-name" title={card.reason}><Icon name="key" size={15} /><span>{card.name}</span></span>
      <input ref={field} className="secret-prompt-field" type="password" autoComplete="new-password" spellCheck={false} readOnly={busy || ended} placeholder={ended ? "" : "Paste or type it here"}
        onFocus={typing} onInput={typing} onBlur={typing}
        onPaste={event => {
          event.stopPropagation();
          if (ended) return;
          // A password field drops line breaks without a word, which would save a broken value.
          if (!/[\r\n]/.test(event.clipboardData.getData("text/plain").trim())) return setError("");
          event.preventDefault();
          setError("This value has several lines. Add it to the file yourself.");
        }} />
    </label>
    {ended ? <footer>
      <span role="status">The agent stopped waiting. Nothing was saved.</span>
      <span className="secret-prompt-end"><button type="button" className="secret-prompt-skip" onClick={slot.dismiss}>Dismiss</button></span>
    </footer> : <>
      {card.outside && <p className="secret-prompt-outside"><Icon name="alert" />This file is outside the agent's workspace.</p>}
      {error && <p role="alert">{error}</p>}
      <footer>
        <span className="secret-prompt-file" title={card.file}><Icon name="lock" size={14} /><span>Goes to {card.shown}, not into the chat</span></span>
        {card.link && <button type="button" title={card.link} onClick={() => void window.spark.openExternal(card.link!)} className="secret-prompt-link">Find it at {new URL(card.link).host}</button>}
        <span className="secret-prompt-end">
          <button type="button" className="secret-prompt-skip" disabled={busy} onClick={() => void answer(null)}>Skip</button>
          <button type="submit" className="secret-prompt-save" aria-label={save} title={save} disabled={busy}><Icon name="check" /></button>
        </span>
      </footer>
    </>}
  </form>;
}

/** Beside a terminal, which has no message box: what it is for, and the box while the agent waits. */
export function SecretCard({ secret, onHold }: { secret: OpenSecret; onHold?(held: boolean): void }) {
  const slot = useSecretSlot([secret]);
  const held = !!slot.secret;
  const tell = useRef(onHold);
  tell.current = onHold;
  useEffect(() => {
    if (!held) return;
    tell.current?.(true);
    return () => tell.current?.(false);
  }, [held]);
  return <div className="secret-card">
    <SecretLine secret={secret} />
    {slot.secret && <SecretPrompt slot={slot} secret={slot.secret} />}
  </div>;
}

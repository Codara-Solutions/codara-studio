import { useEffect, useRef, useState, type SyntheticEvent } from "react";
import type { ChatCard } from "@shared/chat-visuals";
import { Glyph } from "./controls";
import "./secret-card.css";

// The pane around the card reads keys and pastes for its own message box.
const keep = (event: SyntheticEvent) => event.stopPropagation();

/**
 * The value lives only in the field: never in React state, a draft or storage.
 * Main writes it to the file and answers without it. All of the card's look is
 * here and in secret-card.css.
 */
export default function SecretCard({ id, card }: { id: string; card: Extract<ChatCard, { type: "secret" }> }) {
  const field = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [gone, setGone] = useState(false);
  const outcome = card.outcome ?? (gone ? "expired" : undefined);
  useEffect(() => {
    const input = field.current;
    return () => { if (input) input.value = ""; };
  }, [outcome]);

  const answer = async (value: string | null) => {
    if (busy) return;
    setBusy(true);
    setError("");
    const result = await window.spark.chatVisuals.answerSecret(id, value)
      .catch(() => ({ ok: false as const, error: "Studio did not answer. Check the file before you try again.", gone: undefined }));
    setBusy(false);
    if (result.ok) return;
    if (result.gone) setGone(true);
    setError(result.error);
  };

  if (outcome) return <div className="secret-card">
    <p className="secret-card-done" role="status">
      {outcome === "saved" && <Glyph name="check" />}
      <span>{outcome === "saved" ? <><code>{card.name}</code> is saved in <code>{card.file}</code></>
        : outcome === "skipped" ? "Skipped. Nothing was saved." : "The agent no longer waits for this. Nothing was saved."}</span>
    </p>
  </div>;

  return <form className="secret-card" autoComplete="off" onKeyDown={keep} onKeyUp={keep} onInput={keep}
    onSubmit={event => { event.preventDefault(); void answer(field.current?.value ?? ""); }}>
    <p>{card.reason}</p>
    <input ref={field} type="password" autoComplete="new-password" spellCheck={false} readOnly={busy} aria-label={card.name} placeholder={card.name}
      onPaste={event => {
        event.stopPropagation();
        // A password field drops line breaks without a word, which would save a broken value.
        if (!/[\r\n]/.test(event.clipboardData.getData("text/plain").trim())) return setError("");
        event.preventDefault();
        setError("This value has several lines. Add it to the file yourself.");
      }} />
    <p className="secret-card-file">Goes into <code>{card.file}</code>. The agent is not shown what you type, but it can open that file.</p>
    {card.outside && <p className="secret-card-warning">This file is outside the agent's workspace.</p>}
    {error && <p role="alert">{error}</p>}
    <footer>
      <button type="submit" className="spark-btn is-primary" disabled={busy}>{busy ? "Saving…" : card.outside ? "Save outside the workspace" : "Save"}</button>
      <button type="button" className="spark-btn" disabled={busy} onClick={() => void answer(null)}>Skip</button>
      {card.link && <button type="button" className="spark-btn" title={card.link} onClick={() => void window.spark.openExternal(card.link!)}>
        Find it at {new URL(card.link).host}</button>}
    </footer>
  </form>;
}

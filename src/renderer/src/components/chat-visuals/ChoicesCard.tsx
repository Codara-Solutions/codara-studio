import { useState } from "react";
import { choiceReply } from "@shared/chat-cards";
import type { ChatCard } from "@shared/chat-visuals";
import { Glyph } from "./controls";

// The timeline can unmount a card while its answer is on the way.
const picked = new Map<string, string>();

export default function ChoicesCard({ id, title, card, onReply }: {
  id: string;
  title: string;
  card: Extract<ChatCard, { type: "choices" }>;
  onReply?(text: string): void | Promise<string | null>;
}) {
  const [choice, setChoice] = useState(() => picked.get(id));
  const [error, setError] = useState("");
  const pick = async (option: { id: string; label: string }) => {
    if (!onReply || choice) return;
    setError("");
    setChoice(option.id);
    picked.set(id, option.id);
    const refusal = await Promise.resolve(onReply(choiceReply(title, option.label)))
      .catch(() => "Delivery could not be confirmed. Check Terminal.");
    if (!refusal) return;
    picked.delete(id);
    setChoice(undefined);
    setError(refusal);
  };
  return <div className="chat-visual-choices">
    <p>{card.prompt}</p>
    <div role="group" aria-label={card.prompt}>
      {card.options.map(option => <button key={option.id} type="button" aria-pressed={choice === option.id}
        aria-disabled={!onReply || !!choice} onClick={() => void pick(option)}>
        <span><b>{option.label}</b>{option.description && <small>{option.description}</small>}</span>
        {choice === option.id && <Glyph name="check" />}
      </button>)}
    </div>
    {!onReply && !choice && <small>Type your answer to the agent.</small>}
    {error && <small role="alert">{error}</small>}
  </div>;
}

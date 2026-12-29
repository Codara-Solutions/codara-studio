import { useEffect, useSyncExternalStore } from "react";
import { EMPTY_DRAFT, isEmptyDraft, readDraft, subscribeDraft, writeDraft } from "../chat-engine/composerDraft";
import { PointerCard } from "../feature-tips/PointerCard";

const EXAMPLES = [
  ["Explain this project", "Explain what this project does and how it is organized, in plain words."],
  ["Build a small web page", "Build a small one-page website for my project. Ask me what it is about first."],
] as const;

/** After the first-run guide: points at Home's message box until something is in it. */
export default function FirstTask({ draftKey, onDone }: { draftKey: string; onDone: () => void }) {
  const draft = useSyncExternalStore((listener) => subscribeDraft(draftKey, listener), () => readDraft(draftKey));
  const started = !isEmptyDraft(draft);
  useEffect(() => {
    if (started) onDone();
  }, [started, onDone]);
  if (started) return null;
  return (
    <PointerCard
      label="Your first task"
      title="Say what you want done"
      target=".home-composer .ce-composer"
      placement="bottom"
      onClose={onDone}
      actions={EXAMPLES.map(([label, text]) => (
        <button key={label} type="button" className="spark-btn" onClick={() => {
          writeDraft(draftKey, { ...EMPTY_DRAFT, text });
          document.querySelector<HTMLElement>(".home-composer [data-pane-chat-composer]")?.focus();
        }}>{label}</button>
      ))}
    >
      <p>Write it here in your own words, or start from an example. Nothing is sent until you press Enter.</p>
    </PointerCard>
  );
}

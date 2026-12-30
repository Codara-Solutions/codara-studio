import React, { useLayoutEffect, useRef, useState } from "react";
import { IconButton } from "./git-ui";
import "./source-control.css";

// An icon button for work that cannot be undone: the first click puts a
// question in its place, the second one acts. Leaving it takes the question away.

/** A double-click's second press must not answer the question it opened. */
const GUARD_MS = 400;

export default function ConfirmIconButton({
  title,
  question,
  confirmTitle,
  owner,
  tabIndex,
  onConfirm,
  children,
}: {
  title: string;
  question: string;
  confirmTitle: string;
  /** Takes focus back when Escape drops the question. */
  owner: React.RefObject<HTMLElement>;
  tabIndex?: number;
  onConfirm: () => void;
  children: React.ReactNode;
}): React.ReactElement {
  const [armed, setArmed] = useState(false);
  const armedAt = useRef(0);
  const confirmRef = useRef<HTMLButtonElement>(null);
  // The question replaced the button that had focus, so it takes it.
  useLayoutEffect(() => {
    if (armed) confirmRef.current?.focus({ preventScroll: true });
  }, [armed]);
  if (!armed) {
    return (
      <IconButton
        title={title}
        danger
        size={20}
        tabIndex={tabIndex}
        onClick={() => {
          armedAt.current = Date.now();
          setArmed(true);
        }}
      >
        {children}
      </IconButton>
    );
  }
  return (
    <button
      ref={confirmRef}
      type="button"
      className="scm-confirm"
      tabIndex={tabIndex}
      title={confirmTitle}
      onBlur={() => setArmed(false)}
      onKeyDown={(event) => {
        if (event.key !== "Escape") return;
        event.preventDefault();
        event.stopPropagation();
        owner.current?.focus();
        setArmed(false);
      }}
      onClick={(event) => {
        if (event.detail > 1 || Date.now() - armedAt.current < GUARD_MS) {
          // An ignored press must not move focus off the question.
          event.stopPropagation();
          return;
        }
        setArmed(false);
        onConfirm();
      }}
    >
      {question}
    </button>
  );
}

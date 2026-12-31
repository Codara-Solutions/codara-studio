import React, { useRef, useState } from "react";
import { ChevronIcon } from "../icons";
import { isHeldActivation } from "../../lib/listKeyboard";
import ConfirmIconButton from "./ConfirmIconButton";
import { IconButton } from "./git-ui";
import { focusAfterKeyboardAction, useKeyboardWithin, useSectionFocusHandover } from "./row-focus";

interface Props {
  title: string;
  count: number;
  collapsed: boolean;
  onToggle: () => void;
  /**
   * Section-level actions revealed on header hover, or with the keyboard in
   * the header (discard all / stage all / unstage all). Rendered left-to-right in the order given, just before the
   * count.
   */
  actions?: Array<{
    key: string;
    title: string;
    icon: React.ReactNode;
    onClick: () => void;
    /** Asked in the button's place first; the second click acts. */
    confirm?: { question: string; title: string };
  }>;
  disabled: boolean;
  children: React.ReactNode;
}

// A collapsible group: "Staged", "Unstaged". VS
// Code's section header in Studio's tokens: a small uppercase title, the
// group's actions on hover and its size as a quiet pill.
export default function ChangeSection({
  title,
  count,
  collapsed,
  onToggle,
  actions,
  disabled,
  children,
}: Props): React.ReactElement {
  const [hover, setHover] = useState(false);
  const [keyboardWithin, keyboardWithinProps] = useKeyboardWithin();
  const sectionRef = useRef<HTMLDivElement>(null);
  const toggleRef = useRef<HTMLButtonElement>(null);
  useSectionFocusHandover(sectionRef);

  return (
    <div ref={sectionRef}>
      <div
        {...keyboardWithinProps}
        onClick={onToggle}
        onMouseEnter={() => setHover(true)}
        onMouseLeave={() => setHover(false)}
        style={{
          display: "flex",
          alignItems: "center",
          gap: 4,
          height: 24,
          padding: "0 10px 0 8px",
          cursor: "default",
          background: hover ? "var(--hover)" : "transparent",
          transition: "background var(--motion-fast) var(--ease-out)",
        }}
      >
        {/* Its click, from the mouse, Enter or Space, bubbles to the header. */}
        <button
          ref={toggleRef}
          type="button"
          className="scm-section-toggle"
          aria-expanded={!collapsed}
          data-scm-section-toggle=""
          onKeyDown={(e) => {
            if (isHeldActivation(e)) e.preventDefault();
          }}
        >
          <span aria-hidden="true" style={{ display: "inline-flex" }}>
            <ChevronIcon open={!collapsed} />
          </span>
          <span
            style={{
              fontFamily: "var(--font-sans)",
              fontSize: 11,
              letterSpacing: "0.05em",
              fontWeight: 600,
              textTransform: "uppercase",
              color: "var(--ink-dim)",
            }}
          >
            {title}
          </span>
        </button>
        {actions && actions.length > 0 && (hover || keyboardWithin) && !disabled && (
          <span
            onClick={(e) => {
              e.stopPropagation();
              focusAfterKeyboardAction(e, toggleRef.current);
            }}
            style={{ display: "inline-flex", alignItems: "center", gap: 2 }}
          >
            {actions.map((item) =>
              item.confirm ? (
                <ConfirmIconButton
                  key={item.key}
                  title={item.title}
                  question={item.confirm.question}
                  confirmTitle={item.confirm.title}
                  owner={toggleRef}
                  onConfirm={item.onClick}
                >
                  {item.icon}
                </ConfirmIconButton>
              ) : (
                <IconButton key={item.key} title={item.title} onClick={item.onClick} size={20}>
                  {item.icon}
                </IconButton>
              ),
            )}
          </span>
        )}
        <span
          style={{
            minWidth: 18,
            height: 16,
            padding: "0 5px",
            borderRadius: 8,
            background: "var(--hover-strong)",
            color: "var(--ink-dim)",
            fontFamily: "var(--font-sans)",
            fontSize: 10.5,
            fontWeight: 500,
            fontVariantNumeric: "tabular-nums",
            lineHeight: "16px",
            textAlign: "center",
          }}
        >
          {count}
        </span>
      </div>
      {!collapsed && <div style={{ paddingBottom: 4 }}>{children}</div>}
    </div>
  );
}

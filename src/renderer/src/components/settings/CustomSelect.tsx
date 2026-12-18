import React, { useRef, useState } from "react";
import AnchoredMenu from "../chat/composer/AnchoredMenu";

// The one dropdown both Settings and the Capability Center use, so a picker
// looks and behaves the same in either dialog.

export interface CustomSelectOption {
  value: string;
  label: string;
  /**
   * Optional group heading. Consecutive options sharing a group render once
   * under a header row (the Cora model-picker look); ungrouped options render
   * flush at the top.
   */
  group?: string;
  /** Secondary text beside the label, such as the path behind a shell name. */
  detail?: string;
}

// A crisp 1.5px-stroke chevron at currentColor, never the Unicode "▾",
// which sits on a text baseline and renders heavier than the SVG icons
// elsewhere in the app. Flips on open.
function ChevronIcon({ open }: { open: boolean }) {
  return (
    <svg
      aria-hidden
      width="13"
      height="13"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      className={`st-select__chevron${open ? " is-open" : ""}`}
    >
      <path d="M6 9l6 6 6-6" />
    </svg>
  );
}

// A portal keeps grouped labels and account details visible outside scrolled settings panes.
export default function CustomSelect({
  value,
  options,
  onChange,
  ariaLabel,
  describedBy,
  width,
  disabled,
  defaultOpen = false,
}: {
  value: string;
  options: ReadonlyArray<CustomSelectOption>;
  onChange: (next: string) => void;
  ariaLabel?: string;
  /** Id of the row description the trigger is described by. */
  describedBy?: string;
  disabled?: boolean;
  /** Fixed trigger width when the select sits in a row's control slot. */
  width?: number;
  /** Mounts open with the keyboard in the menu: a row just added to pick a value for. */
  defaultOpen?: boolean;
}) {
  const [open, setOpen] = useState(defaultOpen);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const current = options.find((o) => o.value === value);

  return (
    <div className="st-select-wrap" style={width ? { width } : undefined}>
      <button
        ref={triggerRef}
        type="button"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-label={ariaLabel}
        aria-describedby={describedBy}
        disabled={disabled}
        className={`st-select-trigger${open ? " is-open" : ""}`}
        onKeyDown={event => {
          if (!open && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
            event.preventDefault();
            setOpen(true);
          }
        }}
        onClick={() => setOpen((o) => !o)}
      >
        <span className="st-select-trigger__value">
          {current?.label ?? value}
          {current?.detail ? <span className="st-select__detail">{current.detail}</span> : null}
        </span>
        <ChevronIcon open={open} />
      </button>
      <AnchoredMenu anchorRef={triggerRef} open={open && !disabled} placement="below"
        className="spark-menu st-select-menu" role="listbox" ariaLabel={ariaLabel} zIndex={140}
        onClose={reason => {
          setOpen(false);
          if (reason === "escape") triggerRef.current?.focus();
        }}>
        {options.map((opt, index) => {
          const previous = index > 0 ? options[index - 1] : undefined;
          const showHeader = Boolean(opt.group) && opt.group !== previous?.group;
          return (
            <React.Fragment key={opt.value}>
              {showHeader && (
                <div role="presentation" className={`st-select-menu__group${index > 0 ? " has-rule" : ""}`}>
                  {opt.group}
                </div>
              )}
              <SelectOption
                label={opt.label}
                detail={opt.detail}
                active={opt.value === value}
                onClick={() => {
                  onChange(opt.value);
                  setOpen(false);
                  triggerRef.current?.focus();
                }}
              />
            </React.Fragment>
          );
        })}
      </AnchoredMenu>
    </div>
  );
}

function SelectOption({
  label,
  detail,
  active,
  onClick,
}: {
  label: string;
  detail?: string;
  active: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      role="option"
      aria-selected={active}
      title={detail ? label + " · " + detail : label}
      className={active ? "spark-menu-item is-active" : "spark-menu-item"}
      onClick={onClick}
    >
      <span className="st-select-option__label">{label}</span>
      {detail ? <span className="st-select__detail">{detail}</span> : null}
      {active && <span className="st-select-tick" aria-hidden>✓</span>}
    </button>
  );
}

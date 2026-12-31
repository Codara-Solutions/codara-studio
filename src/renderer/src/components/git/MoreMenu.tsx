import React, { useRef, useState } from "react";
import AnchoredMenu from "../chat/composer/AnchoredMenu";
import { IconButton } from "./git-ui";
import "./source-control.css";

// The "..." of Source Control: everything the panel can do that a day of
// reading and pulling does not need. Groups are parted by a line, never titled.

export interface MoreItem {
  id: string;
  label: string;
  /** A count, right of the label. */
  note?: string;
  title?: string;
  disabled?: boolean;
  run: () => void;
}

export default function MoreMenu({ groups }: { groups: MoreItem[][] }): React.ReactElement {
  const rootRef = useRef<HTMLSpanElement>(null);
  const [open, setOpen] = useState(false);
  const shown = groups.filter((group) => group.length > 0);
  return (
    <span ref={rootRef} style={{ display: "inline-flex" }} aria-haspopup="menu">
      <IconButton title="More" active={open} size={26} onClick={() => setOpen((value) => !value)}>
        <svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
          <path d="M3 7h.01M7 7h.01M11 7h.01" />
        </svg>
      </IconButton>
      <AnchoredMenu
        open={open}
        anchorRef={rootRef}
        placement="below"
        align="end"
        className="spark-menu scm-more-menu"
        role="menu"
        ariaLabel="More"
        zIndex={200}
        menuItems
        onClose={(reason) => {
          setOpen(false);
          if (reason === "escape") rootRef.current?.querySelector("button")?.focus({ preventScroll: true });
        }}
      >
        {shown.map((group, index) => (
          <React.Fragment key={group[0].id}>
            {index > 0 ? <div role="separator" className="scm-menu-line" /> : null}
            {group.map((item) => (
              <button
                key={item.id}
                type="button"
                role="menuitem"
                className="spark-menu-item"
                data-testid={`scm-more-${item.id}`}
                title={item.title}
                disabled={item.disabled}
                onClick={() => {
                  setOpen(false);
                  item.run();
                }}
              >
                <span className="scm-truncate">{item.label}</span>
                {item.note ? <span style={{ color: "var(--muted)" }}>{item.note}</span> : null}
              </button>
            ))}
          </React.Fragment>
        ))}
      </AnchoredMenu>
    </span>
  );
}

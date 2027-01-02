import { useRef, useState, type RefObject } from "react";
import AnchoredMenu from "../chat/composer/AnchoredMenu";
import { Icon } from "./icons";

export interface MoreAction {
  id: string;
  label: string;
  /** Set for one that is on or off. */
  checked?: boolean;
  run(): void;
}

export function MoreMenu({ label, actions, disabled, buttonRef }: {
  label: string;
  actions: MoreAction[];
  disabled?: boolean;
  /** For an action that opens something at the same button. */
  buttonRef?: RefObject<HTMLButtonElement>;
}) {
  const own = useRef<HTMLButtonElement>(null);
  const anchor = buttonRef ?? own;
  const [open, setOpen] = useState(false);
  return <>
    <button ref={anchor} type="button" className="ce-ghost" aria-haspopup="menu" aria-expanded={open} aria-label={label} title={label}
      disabled={disabled} onClick={() => setOpen(!open)}><Icon name="more" /></button>
    <AnchoredMenu anchorRef={anchor} open={open} onClose={reason => {
      setOpen(false);
      if (reason === "escape") anchor.current?.focus({ preventScroll: true });
    }} className="spark-menu ce-menu ce-more-menu" role="menu" ariaLabel={label} placement="above" align="end" menuItems>
      <div className="ce-menu-list">
        {actions.map(action => <button key={action.id} type="button" role={action.checked === undefined ? "menuitem" : "menuitemcheckbox"} aria-checked={action.checked} tabIndex={-1} onClick={() => {
          setOpen(false);
          anchor.current?.focus({ preventScroll: true });
          action.run();
        }}>{action.checked === undefined ? action.label : <><span>{action.label}</span>{action.checked && <Icon name="check" />}</>}</button>)}
      </div>
    </AnchoredMenu>
  </>;
}

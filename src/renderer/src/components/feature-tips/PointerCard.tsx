import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { placeBeside, placeInCorner, type Box, type FeatureTipPlacement } from "@shared/feature-tips";
import { CloseIcon } from "../icons";
import {
  POINTER_TARGET_ATTRIBUTE,
  TIPS_LAYER_ATTRIBUTE,
  avoidedBoxes,
  boxOf,
  chromeInsets,
  firstOnScreen,
  hasArea,
} from "./feature-tips-dom";
import "./feature-tips.css";

// A small card that points at a real control: a ring around it and the text
// beside it. Without a control, or without room beside it, the card sits in a
// free corner. It never takes the focus, and it lies under menus and dialogs,
// so whatever opens later covers it.

const RING_PAD = 4;
const GAP = 14;
const MARGIN = 12;
const FOLLOWED = ["resize", "scroll", "transitionend", "click", "input"] as const;

interface Layout {
  ring: Box | null;
  left: number;
  top: number;
}

function layoutFor(card: HTMLElement, target: Element | null, placement?: FeatureTipPlacement): Layout {
  const size = { width: card.offsetWidth, height: card.offsetHeight };
  const viewport = { width: window.innerWidth, height: window.innerHeight };
  const avoid = avoidedBoxes();
  const { top: topInset, bottom: bottomInset } = chromeInsets();
  const box = target && boxOf(target);
  const beside = (clearOf: Box[]) =>
    box && placeBeside({ target: box, size, viewport, avoid: clearOf, preferred: placement, gap: GAP, margin: MARGIN, topInset, bottomInset });
  const spot =
    beside(avoid) ??
    beside(avoidedBoxes(true)) ??
    placeInCorner({ viewport, size, avoid, margin: MARGIN, topInset, bottomInset }) ??
    // Farthest from the message box at the bottom.
    { left: Math.max(MARGIN, viewport.width - MARGIN - size.width), top: topInset + MARGIN };
  return {
    ring: box && {
      left: box.left - RING_PAD,
      top: box.top - RING_PAD,
      width: box.width + RING_PAD * 2,
      height: box.height + RING_PAD * 2,
    },
    left: spot.left,
    top: spot.top,
  };
}

export function PointerCard({ label, title, target, placement, onClose, children, actions }: {
  label: string;
  title: string;
  /** CSS selector of the control to point at. */
  target?: string;
  placement?: FeatureTipPlacement;
  /** The person closed the card or pressed the control. */
  onClose: () => void;
  children: ReactNode;
  actions: ReactNode;
}) {
  const card = useRef<HTMLElement>(null);
  const close = useRef(onClose);
  close.current = onClose;
  const [layout, setLayout] = useState<Layout | null>(null);

  useLayoutEffect(() => {
    let control: HTMLElement | null = null;
    let frame = 0;
    const sizes = new ResizeObserver(() => soon());
    const release = () => {
      if (!control) return;
      control.removeAttribute(POINTER_TARGET_ATTRIBUTE);
      sizes.unobserve(control);
    };
    const follow = () => {
      frame = 0;
      if (target && !(control?.isConnected && hasArea(control))) {
        release();
        control = firstOnScreen(target);
        control?.setAttribute(POINTER_TARGET_ATTRIBUTE, "");
        if (control) sizes.observe(control);
      }
      if (!card.current) return;
      const next = layoutFor(card.current, control, placement);
      setLayout((current) => (JSON.stringify(current) === JSON.stringify(next) ? current : next));
    };
    const soon = () => {
      frame ||= window.requestAnimationFrame(follow);
    };
    const onClick = (event: MouseEvent) => {
      if (control && event.target instanceof Node && control.contains(event.target)) close.current();
    };
    follow();
    if (card.current) sizes.observe(card.current);
    for (const name of FOLLOWED) window.addEventListener(name, soon, true);
    document.addEventListener("click", onClick, true);
    return () => {
      window.cancelAnimationFrame(frame);
      sizes.disconnect();
      release();
      for (const name of FOLLOWED) window.removeEventListener(name, soon, true);
      document.removeEventListener("click", onClick, true);
    };
  }, [target, placement]);

  return (
    <div {...{ [TIPS_LAYER_ATTRIBUTE]: "" }}>
      {layout?.ring && <div className="pointer-ring" aria-hidden style={layout.ring} />}
      <aside
        ref={card}
        className="pointer-card spark-glass--strong spark-overlay-surface"
        style={layout ? { left: layout.left, top: layout.top } : { visibility: "hidden", left: 0, top: 0 }}
        aria-label={label}
        aria-live="polite"
        onKeyDown={(event) => {
          if (event.key !== "Escape") return;
          event.stopPropagation();
          onClose();
        }}
      >
        <h2>{title}</h2>
        {children}
        <div className="pointer-card__actions">{actions}</div>
        <button type="button" className="pointer-card__close" aria-label="Close" onClick={onClose}>
          <CloseIcon size={11} />
        </button>
      </aside>
    </div>
  );
}

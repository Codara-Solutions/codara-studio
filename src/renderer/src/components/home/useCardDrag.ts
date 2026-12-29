import { useEffect, useLayoutEffect, useRef, useState, type PointerEvent as ReactPointerEvent, type RefObject } from "react";
import { homeDropIndex, type HomeSpotCard } from "@shared/home-layout";

const LIFT_AFTER = 4;
const EDGE = 64;
const GLIDE = { duration: 200, easing: "cubic-bezier(.2, .8, .2, 1)" };

export interface CardDrag {
  id: string;
  /** Its place among the shown cards if it were let go now. */
  to: number;
  width: number;
  height: number;
}

interface Point { x: number; y: number }

const cardsIn = (grid: HTMLElement) => [...grid.querySelectorAll<HTMLElement>(":scope > [data-widget]")];

/**
 * Moves a card with the pointer. The cards keep their order in the page until
 * the drop, because a moved iframe loads again: `drag` only says where the open
 * place is, and the caller lays the cards out around it with CSS `order`.
 */
export function useCardDrag({ grid, ids, layout, onDrop }: {
  grid: RefObject<HTMLDivElement | null>;
  /** The shown cards, as saved. */
  ids: readonly string[];
  /** Changes with the saved order and sizes; the cards then glide, as they do around the open place. */
  layout: string;
  onDrop: (id: string, to: number) => void;
}): { drag: CardDrag | null; press: (event: ReactPointerEvent, id: string) => void } {
  const [drag, setDrag] = useState<CardDrag | null>(null);
  const live = useRef({ ids, onDrop });
  live.current = { ids, onDrop };
  const places = useRef(new Map<string, Point>());
  const arranged = `${layout}|${drag ? drag.to : ""}`;
  const laid = useRef(arranged);
  const landing = useRef(false);
  const end = useRef<(() => void) | null>(null);
  useEffect(() => () => end.current?.(), []);

  useLayoutEffect(() => {
    const root = grid.current;
    if (!root) return;
    const glide = (landing.current || laid.current !== arranged) && !window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    laid.current = arranged;
    landing.current = false;
    const next = new Map<string, Point>();
    for (const card of cardsIn(root)) {
      const id = card.dataset.widget!;
      if (id === drag?.id) continue;
      const now = { x: card.offsetLeft, y: card.offsetTop };
      next.set(id, now);
      const before = places.current.get(id);
      if (!glide || !before) continue;
      // A card still gliding from the last change goes on from where it is.
      const under = new DOMMatrix(getComputedStyle(card).transform);
      const dx = before.x + under.e - now.x;
      const dy = before.y + under.f - now.y;
      card.getAnimations().forEach((animation) => { if (animation.id === "home-glide") animation.cancel(); });
      if (Math.abs(dx) + Math.abs(dy) > 1) card.animate([{ transform: `translate(${dx}px, ${dy}px)` }, { transform: "none" }], { ...GLIDE, id: "home-glide" });
    }
    places.current = next;
  });

  const press = (event: ReactPointerEvent, id: string) => {
    const root = grid.current;
    const card = root && cardsIn(root).find((entry) => entry.dataset.widget === id);
    if (event.button !== 0 || !root || !card || end.current) return;
    const { pointerId } = event;
    const scroller = root.closest<HTMLElement>(".home-scroll");
    const pointer = { x: event.clientX, y: event.clientY };
    const from = { ...pointer };
    const box = card.getBoundingClientRect();
    const grip = { x: from.x - box.left, y: from.y - box.top };
    let held: { width: number; height: number; to: number; others: HomeSpotCard[]; mine: HomeSpotCard; columns: number; gap: number } | null = null;
    let frame = 0;
    let at: Point = { x: 0, y: 0 };

    const follow = () => {
      if (!held) return;
      const area = root.getBoundingClientRect();
      const within = (value: number, room: number) => Math.max(-32, Math.min(Math.max(0, room) + 32, value));
      at = { x: within(pointer.x - area.left - grip.x, area.width - held.width), y: within(pointer.y - area.top - grip.y, area.height - held.height) };
      card.style.transform = `translate(${at.x}px, ${at.y}px)`;
      const to = homeDropIndex(held.others, held.mine, { columns: held.columns, width: area.width, gap: held.gap },
        { x: at.x + held.width / 2, y: at.y + held.height / 2 });
      if (to === held.to) return;
      held.to = to;
      setDrag({ id, to, width: held.width, height: held.height });
    };
    const scroll = () => {
      frame = requestAnimationFrame(scroll);
      if (!scroller) return;
      const view = scroller.getBoundingClientRect();
      const over = pointer.y < view.top + EDGE ? pointer.y - view.top - EDGE : pointer.y > view.bottom - EDGE ? pointer.y - view.bottom + EDGE : 0;
      if (!over) return;
      const before = scroller.scrollTop;
      scroller.scrollTop += Math.max(-EDGE, Math.min(EDGE, over)) / 4;
      if (scroller.scrollTop !== before) follow();
    };
    const lift = () => {
      const cards = cardsIn(root);
      const size = (entry: HTMLElement): HomeSpotCard => ({ size: entry.dataset.size === "wide" ? "wide" : "small", height: entry.offsetHeight });
      const style = getComputedStyle(root);
      held = {
        width: card.offsetWidth, height: card.offsetHeight, to: live.current.ids.indexOf(id),
        others: cards.filter((entry) => entry !== card).map(size), mine: size(card),
        columns: style.gridTemplateColumns.split(" ").length, gap: parseFloat(style.columnGap) || 0,
      };
      root.setPointerCapture(pointerId);
      setDrag({ id, to: held.to, width: held.width, height: held.height });
      frame = requestAnimationFrame(scroll);
    };
    const move = (next: PointerEvent) => {
      if (next.pointerId !== pointerId) return;
      pointer.x = next.clientX;
      pointer.y = next.clientY;
      if (!held && Math.hypot(pointer.x - from.x, pointer.y - from.y) >= LIFT_AFTER) lift();
      follow();
    };
    const finish = (dropped: boolean) => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", cancel);
      window.removeEventListener("blur", leave);
      window.removeEventListener("keydown", key, true);
      cancelAnimationFrame(frame);
      end.current = null;
      if (!held) return;
      card.style.transform = "";
      // It glides from under the pointer into its place.
      places.current.set(id, at);
      landing.current = true;
      if (dropped && held.to !== live.current.ids.indexOf(id)) live.current.onDrop(id, held.to);
      setDrag(null);
    };
    const up = (next: PointerEvent) => { if (next.pointerId === pointerId) finish(true); };
    const cancel = (next: PointerEvent) => { if (next.pointerId === pointerId) finish(false); };
    const leave = () => finish(false);
    const key = (next: KeyboardEvent) => {
      if (next.key !== "Escape" || !held) return;
      next.preventDefault();
      next.stopPropagation();
      finish(false);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", cancel);
    window.addEventListener("blur", leave);
    window.addEventListener("keydown", key, true);
    end.current = () => finish(false);
  };
  return { drag, press };
}

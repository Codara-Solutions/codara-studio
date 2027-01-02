import { useEffect, useLayoutEffect, useRef, type MouseEvent, type PointerEvent as ReactPointerEvent, type RefObject } from "react";
import { flushSync } from "react-dom";
import { finishListMotion } from "../lib/selectionMotion";
import { canDockTab } from "./dock";
import { canSplitDrop } from "./splitDrop";
import {
  mergeGroupSlots, resolveGroupDrop, resolveStripDrop, tabGroupMembers, type StripDrop, type StripDropSlot,
} from "./tabGroups";
import { edgeAutoScrollDelta, planTabReorder, type TabReorderPlan } from "./tabReorder";
import { endTabDrag, moveTabDrag, releaseTabDrag, type TabDragPayload } from "./terminalDrag";
import type { DockableTabKind, Tab, TabId } from "./types";

const LIFT_AFTER = 4;
// How far past the bar the pointer may stray before the tab comes out of it.
const TEAR_AFTER = 12;
const REVEAL_AFTER_MS = 200;

export const STRIP_SLOT_SELECTOR = "[data-tab-id], [data-tab-group-chip]";

export function chipSlotId(groupId: string): string {
  return `group:${groupId}`;
}

// Read from the data attributes the tabs and chips render. offsetLeft ignores
// transforms, so a strip can be measured in the middle of a drag.
function slotOf(node: HTMLElement): StripDropSlot {
  const start = node.offsetLeft;
  const chipOf = node.dataset.tabGroupChip;
  return {
    id: chipOf ? chipSlotId(chipOf) : node.dataset.tabId!,
    start,
    end: start + node.offsetWidth,
    chip: Boolean(chipOf),
    groupId: chipOf ?? node.dataset.tabGroup ?? null,
    collapsed: node.dataset.collapsed === "true",
  };
}

const slotNodes = (list: HTMLElement) => [...list.querySelectorAll<HTMLElement>(STRIP_SLOT_SELECTOR)];
const lineNodes = (list: HTMLElement) => [...list.querySelectorAll<HTMLElement>("[data-group-line]")];
const slide = (px: number) => (px ? `translateX(${px}px)` : "");

// Runs `change`, then lets everything in the strip travel from where it was
// painted to where the change put it.
function glide(list: HTMLElement, change: () => void, raised: readonly HTMLElement[]) {
  const before = new Map([...slotNodes(list), ...lineNodes(list)].map((node) => [node, node.getBoundingClientRect()]));
  change();
  // React moves tab nodes on a reorder, which restarts their selection lift.
  finishListMotion(list);
  if (!list.isConnected || window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
  const style = getComputedStyle(list);
  // The build minifies 180ms to .18s.
  const motion = style.getPropertyValue("--motion").trim();
  const timing = {
    id: "studio-drop",
    duration: parseFloat(motion) * (motion.endsWith("ms") ? 1 : 1000),
    easing: style.getPropertyValue("--ease-out-fast").trim(),
  };
  const moves = [...before].flatMap(([node, from]) => {
    const to = node.getBoundingClientRect();
    const line = node.dataset.groupLine !== undefined;
    if (!to.width || (Math.abs(from.left - to.left) < 0.5 && (!line || Math.abs(from.width - to.width) < 0.5))) return [];
    return [{ node, by: from.left - to.left, scale: line ? from.width / to.width : 1 }];
  });
  for (const { node, by, scale } of moves) {
    const top = raised.includes(node) ? { zIndex: "3" } : {};
    node.animate([{ translate: `${by}px`, scale: `${scale} 1`, ...top }, { translate: "0px", scale: "1 1", ...top }], timing);
  }
}

// What the pointer carries outside the strip.
function carryChip(source: HTMLElement): HTMLElement {
  const chip = document.createElement("div");
  chip.className = "spark-tab-drag-chip";
  chip.setAttribute("aria-hidden", "true");
  for (const part of [source.firstElementChild, source.querySelector(".spark-tab__label")]) {
    if (part) chip.append(part.cloneNode(true));
  }
  document.body.append(chip);
  return chip;
}

interface Held {
  nodes: HTMLElement[];
  slots: StripDropSlot[];
  // What moves as one: every slot, or whole groups when a group is dragged.
  units: StripDropSlot[];
  index: number;
  // The unit of each entry of `nodes`.
  unitOf: number[];
  moving: HTMLElement[];
  lines: { node: HTMLElement; left: number; width: number }[];
  area: DOMRect;
  bar: DOMRect;
  at: number;
  shown: string;
  drop: StripDrop | null;
}

interface Options {
  tabs: Tab[];
  activeId: TabId | null;
  onSelect: (id: TabId) => void;
  onMove: (tabId: TabId, drop: StripDrop) => void;
  onMoveGroup: (drop: StripDrop) => void;
}

/**
 * Drags a tab, or a group by its chip, along the strip. Everything between the
 * press and the drop is written straight to the elements, so a drag renders
 * nothing; React must not own `transform` or the data attributes set here.
 */
export function useTabDrag(strip: RefObject<HTMLElement | null>, options: Options) {
  const live = useRef(options);
  live.current = options;
  const gesture = useRef<{ refresh(): void; cancel(): void } | null>(null);
  const dragged = useRef(false);
  // Agents open, close and rename tabs while one is held.
  useLayoutEffect(() => gesture.current?.refresh(), [options.tabs]);
  useEffect(() => () => gesture.current?.cancel(), []);

  const onPointerDown = (event: ReactPointerEvent) => {
    const list = strip.current;
    const target = event.target as Element;
    const source = target.closest<HTMLElement>(STRIP_SLOT_SELECTOR);
    gesture.current?.cancel();
    dragged.current = false;
    if (!list || !source || event.button !== 0 || event.ctrlKey || target.closest(".spark-tab__close, input")) return;

    const { pointerId } = event;
    const { id, chip: byGroup, groupId: ownGroup } = slotOf(source);
    const from = { clientX: event.clientX, clientY: event.clientY };
    let pointer = from;
    // Read at the press: the tab may still be gliding from its last drop.
    const grip = from.clientX - source.getBoundingClientRect().left;
    let held: Held | null = null;
    let frame = 0;
    let frameAt = 0;
    // Set while the tab is out of the strip.
    let out: { chip: HTMLElement | null; payload: TabDragPayload | null; timer: number; shown: TabId | null } | null = null;

    const measure = (): boolean => {
      const nodes = slotNodes(list);
      const slots = nodes.map(slotOf);
      const units = byGroup ? mergeGroupSlots(slots) : slots;
      const index = units.findIndex((unit) => unit.id === id);
      if (index < 0) return false;
      const unitOf = slots.map((slot) => units.findIndex((unit) =>
        unit.id === slot.id || (byGroup && unit.chip && unit.groupId === slot.groupId)));
      held = {
        nodes, slots, units, index, unitOf,
        moving: nodes.filter((_, at) => unitOf[at] === index),
        lines: lineNodes(list).map((node) => ({ node, left: node.offsetLeft, width: node.offsetWidth })),
        area: list.getBoundingClientRect(),
        bar: (list.closest(".spark-tabbar") ?? list).getBoundingClientRect(),
        at: index, shown: "", drop: null,
      };
      return true;
    };

    // Opens the hole for `plan`, or closes it, and stretches each group's line
    // over the tabs it would hold.
    const arrange = ({ nodes, slots, units, unitOf, index, lines, drop }: Held, plan: TabReorderPlan | null) => {
      const shift = (at: number) => plan?.offsets[unitOf[at]] ?? 0;
      nodes.forEach((node, at) => {
        if (unitOf[at] !== index) node.style.transform = slide(shift(at));
      });
      const mine = units[index];
      const landing = drop ? drop.groupId : mine.groupId;
      for (const { node, left, width } of lines) {
        const groupId = node.dataset.groupLine;
        if (byGroup && groupId === ownGroup) continue;
        const spans = slots.flatMap((slot, at) =>
          slot.groupId === groupId && unitOf[at] !== index ? [[slot.start + shift(at), slot.end + shift(at)]] : []);
        if (!byGroup && landing === groupId) {
          const start = plan?.slotStart ?? mine.start;
          spans.push([start, start + mine.end - mine.start]);
        }
        const start = Math.min(...spans.map((span) => span[0])) - 4;
        const end = Math.max(...spans.map((span) => span[1])) + 4;
        node.style.transform = `translateX(${start - left}px) scaleX(${(end - start) / width})`;
      }
    };

    const carry = (by: number) => {
      for (const node of held!.moving) node.style.transform = slide(by);
      if (byGroup) for (const { node } of held!.lines) if (node.dataset.groupLine === ownGroup) node.style.transform = slide(by);
    };

    const follow = () => {
      if (!held || out) return;
      const { units, index, area } = held;
      const mine = units[index];
      const width = mine.end - mine.start;
      const pad = units[0].start;
      const { scrollLeft, clientWidth } = list;
      const want = pointer.clientX - area.left + scrollLeft - grip;
      // Never past the last tab of an overflowing strip: that would grow the
      // very content the edge scroll is running through.
      const reach = Math.max(units[units.length - 1].end + pad, clientWidth);
      const first = scrollLeft + pad;
      const last = Math.min(scrollLeft + clientWidth, reach) - pad - width;
      const left = Math.max(Math.min(first, last), Math.min(Math.max(first, last), want));
      carry(left - mine.start);

      const plan = planTabReorder(units, id, left, held.at)!;
      held.at = plan.insertIndex;
      const membersOf = (groupId: string) => tabGroupMembers(live.current.tabs, groupId).map((tab) => tab.id);
      const spot = { slots: units, draggedId: id, insertIndex: plan.insertIndex, membersOf };
      held.drop = byGroup ? resolveGroupDrop(spot) : resolveStripDrop({ ...spot, pull: want - plan.slotStart });
      const shown = `${plan.insertIndex} ${held.drop ? held.drop.groupId : "home"}`;
      if (shown === held.shown) return;
      held.shown = shown;
      arrange(held, held.drop ? plan : null);
    };

    // Runs only while the pointer rests near an end that still has tabs.
    const scroll = (now: number) => {
      frame = 0;
      if (!held || out) return;
      const speed = edgeAutoScrollDelta(pointer.clientX, held.area.left, held.area.right);
      if (!speed) return;
      const before = list.scrollLeft;
      const step = Math.max(1, Math.abs(speed) * Math.min(3, (now - frameAt) / (1000 / 60)));
      list.scrollLeft += Math.sign(speed) * step;
      if (list.scrollLeft === before) return;
      follow();
      wakeScroll();
    };
    const wakeScroll = () => {
      if (frame) return;
      frameAt = performance.now();
      frame = requestAnimationFrame(scroll);
    };

    const mark = (state: "strip" | "out") => {
      for (const node of held!.moving) node.dataset.dragging = state;
    };

    // A tab cannot split with itself. Pulled out while on screen, it shows the
    // nearest tab it can share the view with, until it lands or comes back.
    const reveal = () => {
      const { tabs, activeId, onSelect } = live.current;
      const self = tabs.find((tab) => tab.id === id);
      if (!out || !self || activeId !== id) return;
      const away = (node: HTMLElement) => {
        const rect = node.getBoundingClientRect();
        return Math.abs(rect.left + rect.width / 2 - pointer.clientX);
      };
      const [nearest] = held!.nodes
        .filter((node) => {
          const other = tabs.find((tab) => tab.id === node.dataset.tabId);
          if (!other || other === self) return false;
          return other.kind === "terminal" && canDockTab(self) || canSplitDrop(tabs, { tabId: id }, other.id);
        })
        .sort((a, b) => away(a) - away(b));
      if (!nearest) return;
      out.shown = nearest.dataset.tabId!;
      onSelect(out.shown);
    };

    const pullOut = () => {
      const tab = live.current.tabs.find((item) => item.id === id);
      out = { chip: null, payload: null, timer: 0, shown: null };
      glide(list, () => {
        carry(0);
        held!.drop = null;
        held!.shown = "";
        held!.at = held!.index;
        arrange(held!, null);
        mark("out");
      }, held!.moving);
      // A group lands only in the strip.
      if (byGroup || !tab) return;
      out.payload = { tabId: id, tabKind: canDockTab(tab) ? (tab.kind as DockableTabKind) : null };
      out.chip = carryChip(source);
      out.timer = window.setTimeout(reveal, REVEAL_AFTER_MS);
    };

    // Ends the time outside. `taken` is a drop some target accepted.
    const settleOut = (taken: boolean) => {
      if (!out) return;
      const { chip, shown, timer } = out;
      out = null;
      window.clearTimeout(timer);
      endTabDrag();
      chip?.remove();
      const { tabs, activeId, onSelect } = live.current;
      if (!taken && shown && activeId === shown && tabs.some((tab) => tab.id === id)) onSelect(id);
    };

    const move = (next: PointerEvent) => {
      if (next.pointerId !== pointerId) return;
      if (!(next.buttons & 1)) return finish(false);
      pointer = { clientX: next.clientX, clientY: next.clientY };
      if (!held) {
        if (Math.hypot(pointer.clientX - from.clientX, pointer.clientY - from.clientY) < LIFT_AFTER) return;
        finishListMotion(list);
        if (!measure()) return finish(false);
        dragged.current = true;
        list.setPointerCapture(pointerId);
        list.dataset.reordering = "true";
        mark("strip");
      }
      const { bar } = held!;
      const slack = out ? 0 : TEAR_AFTER;
      const inStrip = pointer.clientY <= bar.bottom + slack &&
        pointer.clientX >= bar.left - slack && pointer.clientX <= bar.right + slack;
      if (!inStrip && !out) pullOut();
      if (inStrip && out) {
        settleOut(false);
        mark("strip");
        glide(list, follow, held!.moving);
      }
      if (out) {
        if (out.payload) moveTabDrag(out.payload, pointer);
        if (out.chip) out.chip.style.transform = `translate(${pointer.clientX + 12}px, ${pointer.clientY + 14}px)`;
      } else {
        follow();
        wakeScroll();
      }
    };

    const finish = (released: boolean) => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", cancel);
      window.removeEventListener("keydown", key, true);
      cancelAnimationFrame(frame);
      delete document.documentElement.dataset.tabHeld;
      gesture.current = null;
      if (!held) return;
      const { moving, drop } = held;
      settleOut(Boolean(out?.payload) && released && releaseTabDrag());
      glide(list, () => {
        delete list.dataset.reordering;
        for (const node of moving) delete node.dataset.dragging;
        for (const node of [...slotNodes(list), ...lineNodes(list)]) node.style.transform = "";
        // In the same frame as the transforms clear, or the old order shows.
        if (released && drop) flushSync(() => (byGroup ? live.current.onMoveGroup(drop) : live.current.onMove(id, drop)));
      }, moving);
    };
    const up = (next: PointerEvent) => {
      if (next.pointerId !== pointerId) return;
      // A fast flick can let go past the last move.
      if (held && (next.clientX !== pointer.clientX || next.clientY !== pointer.clientY)) {
        pointer = { clientX: next.clientX, clientY: next.clientY };
        if (out?.payload) moveTabDrag(out.payload, pointer);
        else follow();
      }
      finish(true);
    };
    const cancel = (next: PointerEvent) => { if (next.pointerId === pointerId) finish(false); };
    const key = (next: KeyboardEvent) => {
      if (next.key !== "Escape" || !held) return;
      // A terminal under focus would read it as an interrupt.
      next.preventDefault();
      next.stopImmediatePropagation();
      finish(false);
    };
    // A fast pull can reach a browser page before the tab lifts, and a page
    // keeps every move over it to itself, capture or not.
    document.documentElement.dataset.tabHeld = "true";
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", cancel);
    window.addEventListener("keydown", key, true);
    gesture.current = {
      cancel: () => finish(false),
      refresh: () => {
        if (!held) return;
        if (!measure()) return finish(false);
        mark(out ? "out" : "strip");
        if (out) arrange(held, null);
        else follow();
      },
    };
  };

  return {
    onPointerDown,
    // The press that dragged a tab must not also select it. Keyboard and
    // scripted clicks carry no count.
    onClickCapture: (event: MouseEvent) => {
      if (!dragged.current || !event.detail) return;
      dragged.current = false;
      event.preventDefault();
      event.stopPropagation();
    },
  };
}

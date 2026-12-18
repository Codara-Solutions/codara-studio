import { useCallback, useLayoutEffect, useRef, type RefObject } from "react";

function motionEnabled(list: HTMLElement): boolean {
  return list.isConnected && !window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

// A second gesture must measure the slots at rest, even mid-spring.
export function finishListMotion(list: HTMLElement | null) {
  for (const animation of list?.getAnimations({ subtree: true }) ?? []) {
    if (animation.id === "studio-drop" || animation.id === "studio-fold" ||
        (animation instanceof CSSAnimation && animation.animationName === "studio-lift")) {
      animation.finish();
    }
  }
}

// On a fold, siblings after the group move together. Read their old
// positions before the toggle and animate only the visible survivors.
// Cap the distance so a large folder never sweeps across the whole rail.
export function moveGroupNeighbours(list: HTMLElement | null, axis: "left" | "top") {
  if (!list || !motionEnabled(list)) return;
  const items = list.querySelectorAll(
    ":scope > :is([data-tab-id], [data-tab-group-chip], [data-workspace-id], [data-workspace-group-id], [data-rail-children-of])",
  );
  const before = new Map(Array.from(items, (node) => [node, node.getBoundingClientRect()[axis]]));
  requestAnimationFrame(() => {
    if (!motionEnabled(list)) return;
    const frame = list.getBoundingClientRect();
    const changes: [Element, number][] = [];
    for (const [node, origin] of before) {
      if (node.parentElement !== list) continue;
      const rect = node.getBoundingClientRect();
      if (rect.right < frame.left || rect.left > frame.right || rect.bottom < frame.top || rect.top > frame.bottom) continue;
      const delta = Math.round(origin - rect[axis]);
      if (delta) changes.push([node, Math.max(-36, Math.min(36, delta))]);
    }
    const style = getComputedStyle(list);
    const duration = parseFloat(style.getPropertyValue("--motion-lift"));
    const easing = style.getPropertyValue("--ease-lift").trim();
    for (const [node, delta] of changes) {
      const translate = axis === "left" ? `${delta}px 0` : `0 ${delta}px`;
      node.animate([{ translate }, { translate: "0 0" }], { id: "studio-fold", duration, easing });
    }
  });
}

type Axis = "left" | "top";

// A fast release can catch a neighbour halfway through its transition.
// Measure the painted positions before the preview clears, then bridge only
// the distance left to travel after React commits the new order.
export function captureDrop(list: HTMLElement, axis: Axis, selector: string, release: number) {
  if (!motionEnabled(list)) return;
  const slots = axis === "left"
    ? ":scope > :is([data-tab-id], [data-tab-group-chip])"
    : ".spark-workspace-list > :is([data-workspace-id], [data-workspace-group-id], [data-rail-children-of])";
  const before = new Map(Array.from(list.querySelectorAll(slots), (node) => [node, node.getBoundingClientRect()[axis]]));
  return () => {
    if (!motionEnabled(list)) return;
    // Changing folders can replace the source row and its worktree block.
    const item = list.querySelector(selector);
    const family = item?.nextElementSibling?.matches("[data-rail-children-of]") ? item.nextElementSibling : null;
    const changes: [Element, number, boolean][] = [];
    const folders = new Map<Element, number>();
    let itemDelta = 0;
    for (const node of list.querySelectorAll(slots)) {
      const position = node.getBoundingClientRect()[axis];
      const folder = node.parentElement?.closest("[data-workspace-group-id]");
      if (folder && folder === item) continue;
      const parentDelta = folder ? folders.get(folder) ?? 0 : 0;
      const moving = node === item || node === family;
      if (node === item) itemDelta = release - position - parentDelta;
      const delta = moving ? itemDelta : (before.get(node) ?? position) - position - parentDelta;
      if (node.hasAttribute("data-workspace-group-id")) folders.set(node, delta);
      if (moving || Math.abs(delta) > 0.5) changes.push([node, delta, moving]);
    }
    const style = getComputedStyle(list);
    const duration = parseFloat(style.getPropertyValue("--motion-lift"));
    const easing = style.getPropertyValue("--ease-lift").trim();
    const glide = style.getPropertyValue("--ease-out").trim();
    for (const [node, delta, moving] of changes) {
      const translate = axis === "left" ? `${delta}px 0` : `0 ${delta}px`;
      const frames = moving
        ? [{ translate, scale: "1.012", zIndex: "3" }, { translate: "0 0", scale: "1", zIndex: "3" }]
        : [{ translate }, { translate: "0 0" }];
      node.animate(frames, {
        id: "studio-drop", duration, easing: moving ? easing : glide,
      });
    }
  };
}

export function useReorderMotion(list: RefObject<HTMLElement | null>, axis: Axis) {
  const grab = useRef(0);
  const pending = useRef<(() => void) | undefined>(undefined);
  useLayoutEffect(() => {
    pending.current?.();
    pending.current = undefined;
  });
  const begin = useCallback((source: Element, pointer: number) => {
    pending.current = undefined;
    finishListMotion(list.current);
    grab.current = pointer - source.getBoundingClientRect()[axis];
  }, [axis, list]);
  const settle = useCallback((selector: string, pointer: number) => {
    if (list.current) pending.current = captureDrop(list.current, axis, selector, pointer - grab.current);
  }, [axis, list]);
  return { begin, settle };
}

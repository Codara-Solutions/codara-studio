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

// The destination may be a new DOM node when a workspace changes folders.
// Wait for React to place it, then settle it without changing layout.
export function settleDrop(list: HTMLElement | null, selector: string) {
  if (!list) return;
  requestAnimationFrame(() => {
    if (!motionEnabled(list)) return;
    const item = list.querySelector<HTMLElement>(selector);
    if (!item) return;
    const style = getComputedStyle(item);
    item.animate([
      { translate: "0 -3px", scale: "1.02" },
      { translate: "0 0", scale: "1" },
    ], {
      id: "studio-drop",
      duration: parseFloat(style.getPropertyValue("--motion-lift")),
      easing: style.getPropertyValue("--ease-lift").trim(),
    });
  });
}

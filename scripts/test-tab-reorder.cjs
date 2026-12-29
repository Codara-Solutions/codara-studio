// Pure math tests for the top tab strip's drag-to-reorder
// (src/renderer/src/tabs/tabReorder.ts). The module is dependency-free at
// runtime (only `import type` from ./types, erased by esbuild), so this harness
// bundles the REAL planTabReorder / reorderTargetFor / moveTabInList — the same
// code the strip previews with and the tab model commits with.
//
//   node scripts/test-tab-reorder.cjs
//
// Every case below is one of the defects the old per-tab implementation had:
//
//   1. Rightward off-by-one — indices were resolved against the list that still
//      contained the dragged tab, so "drop after the tab two to my right"
//      landed one slot short. Pinned by the exhaustive oracle sweep.
//   2. Dead ground — the gaps between tabs, the strip padding and the empty run
//      past the last tab had no drop target at all, so releasing there silently
//      cancelled. The plan is now defined for every x, including well outside
//      the tabs' own boxes.
//   3. Midpoints with VARIABLE widths: a neighbour gives way when the dragged
//      tab's leading edge passes its centre, so a wide file tab doesn't
//      swallow its neighbours, and an edge resting there cannot flicker.
//   4. Lying indicator — "before the tab to my right" and "after the tab to my
//      left" are no-ops, but the old strip still drew an insertion line there.
//      `changed` is false for the whole home zone and nothing is displaced.
//   6. The offsets that open the landing gap are part of the plan, exact to
//      the pixel (dragged width + strip gap), and slotStart is where the tab
//      settles in it.
//   7. Overflowing strip unreachable — edge auto-scroll ramp.
//   8. Close button starting a drag — source-shape check at the end.
//
// Exits non-zero on any failed assertion.

const path = require("node:path");
const os = require("node:os");
const fs = require("node:fs");
const esbuild = require("esbuild");

const ROOT = path.resolve(__dirname, "..");
const ENTRY = path.join(ROOT, "src", "renderer", "src", "tabs", "tabReorder.ts");
const OVERFLOW_ENTRY = path.join(ROOT, "src", "renderer", "src", "tabs", "tabStripOverflow.ts");
const TABBAR = path.join(ROOT, "src", "renderer", "src", "tabs", "TabBar.tsx");
const STYLES = path.join(ROOT, "src", "renderer", "src", "styles.css");

const GAP = 4;

// Lay out `widths` left to right with a uniform gap, starting at `origin`.
// Matches .spark-tabbar-scroll (display:flex; gap:4px) in strip content space.
function layout(widths, origin = 0, gap = GAP) {
  const slots = [];
  let x = origin;
  widths.forEach((width, index) => {
    slots.push({ id: `t${index}`, start: x, end: x + width });
    x += width + gap;
  });
  return slots;
}

const centre = (slot) => (slot.start + slot.end) / 2;

// Independent oracle: what the list SHOULD look like after dropping the dragged
// tab at `insertIndex` of the list without it. Deliberately written the naive
// way so it can't share a bug with the production splice.
function oracle(ids, draggedId, insertIndex) {
  const rest = ids.filter((id) => id !== draggedId);
  rest.splice(insertIndex, 0, draggedId);
  return rest;
}

async function main() {
  const outfile = path.join(os.tmpdir(), "codara-tab-reorder-test", "tabReorder.cjs");
  fs.mkdirSync(path.dirname(outfile), { recursive: true });
  await esbuild.build({
    entryPoints: [ENTRY],
    bundle: true,
    platform: "node",
    format: "cjs",
    outfile,
    logLevel: "silent",
  });
  const {
    planTabReorder: planFromLeft,
    reorderTargetFor,
    moveTabInList,
    edgeAutoScrollDelta,
    TAB_STRIP_AUTOSCROLL_MAX,
  } = require(outfile);

  const overflowOutfile = path.join(
    os.tmpdir(),
    "codara-tab-reorder-test",
    "tabStripOverflow.cjs",
  );
  await esbuild.build({
    entryPoints: [OVERFLOW_ENTRY],
    bundle: true,
    platform: "node",
    format: "cjs",
    outfile: overflowOutfile,
    logLevel: "silent",
  });
  const { tabStripOverflow } = require(overflowOutfile);

  let failures = 0;
  const check = (name, cond, detail) => {
    if (!cond) failures += 1;
    console.log(`${cond ? "PASS" : "FAIL"} ${name}${!cond && detail !== undefined ? ` — ${detail}` : ""}`);
  };

  // A plan with the dragged tab's leading edge at `edge`: its right edge when
  // it was pulled right of its own centre, else its left one.
  const planTabReorder = (slots, draggedId, edge, at) => {
    const tab = slots.find((slot) => slot.id === draggedId) ?? { start: 0, end: 0 };
    return planFromLeft(slots, draggedId, edge > centre(tab) ? edge - (tab.end - tab.start) : edge, at);
  };

  // Drive one gesture end to end: plan → (toId, position) → committed list.
  const drop = (slots, draggedId, pointerX) => {
    const plan = planTabReorder(slots, draggedId, pointerX);
    if (!plan) return { plan: null, ids: slots.map((s) => s.id) };
    const target = reorderTargetFor(slots, plan);
    const list = slots.map((s) => ({ id: s.id }));
    const moved = target ? moveTabInList(list, draggedId, target.toId, target.position) : null;
    return { plan, target, ids: (moved ?? list).map((t) => t.id) };
  };

  // ── 1. Rightward moves (the classic off-by-one) ───────────────────────────
  {
    const slots = layout([100, 100, 100, 100]); // t0..t3
    const one = drop(slots, "t0", centre(slots[1]) + 1);
    check("dragging right past one midpoint moves exactly one slot",
      one.plan.insertIndex === 1 && one.ids.join() === "t1,t0,t2,t3", one.ids.join());
    const two = drop(slots, "t0", centre(slots[2]) + 1);
    check("dragging right past two midpoints moves exactly two slots",
      two.plan.insertIndex === 2 && two.ids.join() === "t1,t2,t0,t3", two.ids.join());
    const end = drop(slots, "t0", slots[3].end + 500);
    check("dragging right past the last tab appends",
      end.plan.insertIndex === 3 && end.ids.join() === "t1,t2,t3,t0", end.ids.join());
    check("the append target is (last survivor, after)",
      end.target.toId === "t3" && end.target.position === "after", JSON.stringify(end.target));
  }

  // ── 2. Leftward moves ─────────────────────────────────────────────────────
  {
    const slots = layout([100, 100, 100, 100]);
    const one = drop(slots, "t3", centre(slots[2]) - 1);
    check("dragging left past one midpoint moves exactly one slot",
      one.plan.insertIndex === 2 && one.ids.join() === "t0,t1,t3,t2", one.ids.join());
    const home = drop(slots, "t3", slots[0].start - 500);
    check("dragging left past the first tab lands at index 0",
      home.plan.insertIndex === 0 && home.ids.join() === "t3,t0,t1,t2", home.ids.join());
    check("the first-slot target is (first survivor, before)",
      home.target.toId === "t0" && home.target.position === "before", JSON.stringify(home.target));
  }

  // ── 3. Midpoint boundaries with VARIABLE widths ───────────────────────────
  {
    // A short "terminals" pill between two long file tabs: the boundary must be
    // each tab's own centre, not a uniform pitch or a whole-box hit test.
    const slots = layout([180, 52, 160]);
    const short = slots[1];
    const before = drop(slots, "t0", centre(short) - 0.5);
    const after = drop(slots, "t0", centre(short) + 0.5);
    check("a half-pixel left of a narrow tab's centre stays home",
      before.plan.insertIndex === 0 && before.plan.changed === false, before.plan.insertIndex);
    check("a half-pixel right of a narrow tab's centre commits the swap",
      after.plan.insertIndex === 1 && after.ids.join() === "t1,t0,t2", after.ids.join());
    // Landing inside a WIDE tab's left half must not move anything past it.
    const wide = drop(slots, "t0", slots[2].start + 10);
    check("the left half of a wide tab is still 'before' it",
      wide.plan.insertIndex === 1, wide.plan.insertIndex);
  }

  // ── 4. The home zone never lies ───────────────────────────────────────────
  {
    const slots = layout([100, 100, 100, 100]);
    // Everything from the left neighbour's midpoint to the right neighbour's
    // midpoint is a no-op for t1: the old strip drew an insertion line across
    // all of it and then did nothing on release.
    const samples = [
      centre(slots[0]) + 1,
      slots[1].start - GAP / 2,
      centre(slots[1]),
      slots[1].end + GAP / 2,
      centre(slots[2]) - 1,
    ];
    const allHome = samples.every((x) => {
      const plan = planTabReorder(slots, "t1", x);
      return (
        plan.insertIndex === 1 &&
        plan.changed === false &&
        plan.offsets.every((offset) => offset === 0) &&
        reorderTargetFor(slots, plan) === null
      );
    });
    check("the whole home zone reports no change, no displacement, no target", allHome);
    // ...and one pixel past either neighbour's midpoint, it does move.
    check("just past the right neighbour's midpoint it moves",
      planTabReorder(slots, "t1", centre(slots[2]) + 1).changed === true);
    check("just past the left neighbour's midpoint it moves",
      planTabReorder(slots, "t1", centre(slots[0]) - 1).changed === true);
  }

  {
    const slots = layout([100, 100, 100]);
    const boundary = centre(slots[1]);
    const past = planTabReorder(slots, "t0", boundary + 1);
    check("a neighbour gives way as soon as the leading edge passes its centre",
      planTabReorder(slots, "t0", boundary - 1).insertIndex === 0 && past.insertIndex === 1);
    const jitter = [-1, 1, -2, 0, -1].map((by) => planTabReorder(slots, "t0", boundary + by, 1).insertIndex);
    check("an edge resting on that centre does not flicker", jitter.every((index) => index === 1), jitter.join());
    check("pulling back past the neighbour's new centre returns it",
      planTabReorder(slots, "t0", boundary - GAP - 1, 1).insertIndex === 0);
  }

  // ── 5. Displacement offsets + landing geometry ─────────────────────────
  {
    const slots = layout([100, 100, 100, 100]);
    const advance = 100 + GAP; // dragged width + strip gap
    const right = planTabReorder(slots, "t0", centre(slots[2]) + 1);
    check("moving right slides only the jumped tabs, left, by one advance",
      right.offsets.join() === [0, -advance, -advance, 0].join(), right.offsets.join());
    const left = planTabReorder(slots, "t3", centre(slots[1]) - 1);
    check("moving left slides only the jumped tabs, right, by one advance",
      left.offsets.join() === [0, advance, advance, 0].join(), left.offsets.join());
    check("the dragged tab is never displaced",
      right.offsets[0] === 0 && left.offsets[3] === 0);
    // The gap that opens is exactly wide enough for the tab plus both gaps, and
    // the landing slot fills it with one strip gap of air on each side. With t0
    // landing at index 2, the hole is between the displaced t2 and the
    // untouched t3.
    const holeStart = slots[2].end + right.offsets[2];
    const holeEnd = slots[3].start + right.offsets[3];
    check("the opened gap fits the dragged tab exactly",
      holeEnd - holeStart === 100 + 2 * GAP, holeEnd - holeStart);
    check("the landing slot sits one strip gap from each displaced neighbour",
      right.slotStart - holeStart === GAP &&
        holeEnd - (right.slotStart + 100) === GAP,
      `${right.slotStart - holeStart} / ${holeEnd - (right.slotStart + 100)}`);
    // In a uniform strip, the slot for a given destination is the same wherever
    // the tab came from: the placeholder the user aims at doesn't jitter
    // depending on which side they approached from.
    const fromRight = planTabReorder(slots, "t3", centre(slots[1]) - 1); // → index 1
    const fromLeft = planTabReorder(slots, "t0", centre(slots[1]) + 1); // → index 1
    check("both approaches to the same destination draw one identical slot",
      fromLeft.insertIndex === 1 &&
        fromRight.insertIndex === 1 &&
        fromLeft.slotStart === fromRight.slotStart,
      `${fromLeft.slotStart} / ${fromRight.slotStart}`);

    // A tab group's margin widens the space at its edge. Dragging the group's
    // last tab still opens a hole one strip gap around it, not one margin.
    const margin = 10;
    const grouped = layout([100, 100, 100]);
    grouped.push({ id: "t3", start: grouped[2].end + GAP + margin, end: grouped[2].end + GAP + margin + 100 });
    const fromGroupEnd = planTabReorder(grouped, "t2", centre(grouped[0]) - 1);
    check("a group's edge margin does not widen the hole",
      fromGroupEnd.offsets.join() === [100 + GAP, 100 + GAP, 0, 0].join(), fromGroupEnd.offsets.join());
    // Ends of the strip: the hole there is one gap narrower than in the middle,
    // so a slot centred on the midpoint between two boxes would overhang the
    // edge tab. Landing first takes over the flow origin exactly; landing last
    // follows the final survivor by one gap.
    const first = planTabReorder(slots, "t3", slots[0].start - 400);
    check("landing first puts the slot at the strip's flow origin",
      first.insertIndex === 0 && first.slotStart === slots[0].start, first.slotStart);
    check("landing first leaves exactly one gap before the displaced first tab",
      slots[0].start + first.offsets[0] - (first.slotStart + 100) === GAP,
      slots[0].start + first.offsets[0] - (first.slotStart + 100));
    const end = planTabReorder(slots, "t0", 10_000);
    check("landing last follows the final survivor by one gap",
      end.slotStart === slots[3].end + end.offsets[3] + GAP, end.slotStart);
  }

  // ── 7. Exhaustive sweep against the oracle ────────────────────────────────
  {
    // Every list size 1..6, every dragged tab, every interesting pointer x
    // (well left of the strip, each slot's start/quarter/centre/end, each gap
    // centre, well right of the strip) — plan, target and commit must agree
    // with the naive remove-then-insert.
    const widthSets = [
      [120],
      [120, 80],
      [120, 80, 200],
      [90, 90, 90, 90],
      [64, 210, 88, 150, 72],
      [100, 100, 40, 260, 100, 55],
    ];
    let mismatches = 0;
    let sampled = 0;
    for (const widths of widthSets) {
      const slots = layout(widths, 12);
      const ids = slots.map((s) => s.id);
      const xs = [slots[0].start - 400, slots[slots.length - 1].end + 400];
      for (let i = 0; i < slots.length; i += 1) {
        xs.push(slots[i].start, slots[i].start + (slots[i].end - slots[i].start) / 4);
        xs.push(centre(slots[i]) - 0.5, centre(slots[i]) + 0.5, slots[i].end);
        if (i + 1 < slots.length) xs.push(slots[i].end + GAP / 2);
      }
      for (const draggedId of ids) {
        for (const x of xs) {
          sampled += 1;
          const result = drop(slots, draggedId, x);
          const expected = oracle(ids, draggedId, result.plan.insertIndex);
          // The plan's insertIndex IS the dragged tab's final index.
          if (
            result.ids.join() !== expected.join() ||
            result.ids.indexOf(draggedId) !== result.plan.insertIndex ||
            result.plan.changed !== (result.ids.join() !== ids.join())
          ) {
            mismatches += 1;
            if (mismatches <= 3) {
              console.log(
                `      widths=${widths} dragged=${draggedId} x=${x} ` +
                  `got=${result.ids.join()} want=${expected.join()} idx=${result.plan.insertIndex}`,
              );
            }
          }
        }
      }
    }
    check(`exhaustive sweep matches the oracle (${sampled} drops)`, mismatches === 0, `${mismatches} mismatches`);
  }

  // ── 8. Degenerate inputs ──────────────────────────────────────────────────
  {
    const slots = layout([100, 100, 100]);
    check("an unknown dragged id yields no plan", planTabReorder(slots, "ghost", 150) === null);
    check("an empty strip yields no plan", planTabReorder([], "t0", 0) === null);
    const lone = layout([100]);
    const plan = planTabReorder(lone, "t0", 5_000);
    check("a lone tab can never move",
      plan.changed === false && reorderTargetFor(lone, plan) === null);
    check("moveTabInList refuses a self-move", moveTabInList([{ id: "a" }], "a", "a", "after") === null);
    check("moveTabInList refuses an unknown id",
      moveTabInList([{ id: "a" }, { id: "b" }], "a", "zz", "after") === null);
    check("moveTabInList returns null for a no-op move",
      moveTabInList([{ id: "a" }, { id: "b" }], "a", "b", "before") === null);
    check("moveTabInList preserves every other element",
      moveTabInList([{ id: "a" }, { id: "b" }, { id: "c" }], "c", "a", "before")
        .map((t) => t.id)
        .join() === "c,a,b");
  }

  // ── 9. Edge auto-scroll ───────────────────────────────────────────────────
  {
    const left = 100;
    const right = 700;
    check("the calm middle does not scroll", edgeAutoScrollDelta(400, left, right) === 0);
    const nearLeft = edgeAutoScrollDelta(left + 10, left, right);
    check("near the left edge scrolls left", nearLeft < 0 && nearLeft > -TAB_STRIP_AUTOSCROLL_MAX, nearLeft);
    const nearRight = edgeAutoScrollDelta(right - 10, left, right);
    check("near the right edge scrolls right", nearRight > 0 && nearRight < TAB_STRIP_AUTOSCROLL_MAX, nearRight);
    check("past the left edge clamps to full speed",
      edgeAutoScrollDelta(left - 200, left, right) === -TAB_STRIP_AUTOSCROLL_MAX);
    check("past the right edge clamps to full speed",
      edgeAutoScrollDelta(right + 200, left, right) === TAB_STRIP_AUTOSCROLL_MAX);
    check("the ramp is monotonic toward the edge",
      Math.abs(edgeAutoScrollDelta(left + 5, left, right)) >
        Math.abs(edgeAutoScrollDelta(left + 30, left, right)));
    check("a narrow strip keeps a dead middle",
      edgeAutoScrollDelta(150, 100, 200) === 0 && edgeAutoScrollDelta(101, 100, 200) < 0);
    check("a zero-width strip never scrolls", edgeAutoScrollDelta(5, 10, 10) === 0);
  }

  // 10. Tab strip overflow fades
  {
    const noOverflow = tabStripOverflow(0, 400, 400);
    const stalePosition = tabStripOverflow(50, 400, 400);
    check("a fitting strip has no edge fades",
      noOverflow.left === false && noOverflow.right === false &&
        stalePosition.left === false && stalePosition.right === false);

    const beginning = tabStripOverflow(0, 300, 600);
    check("the beginning shows only the right fade",
      beginning.left === false && beginning.right === true,
      JSON.stringify(beginning));

    const middle = tabStripOverflow(150, 300, 600);
    check("the middle shows both edge fades",
      middle.left === true && middle.right === true,
      JSON.stringify(middle));

    const end = tabStripOverflow(300, 300, 600);
    check("the end shows only the left fade",
      end.left === true && end.right === false,
      JSON.stringify(end));

    const roundingOnly = tabStripOverflow(0.5, 300, 300.5);
    check("subpixel rounding does not create a false fade",
      roundingOnly.left === false && roundingOnly.right === false,
      JSON.stringify(roundingOnly));
  }

  // ── 10. Source shape: the behaviours the geometry can't prove ─────────────
  {
    const tabbar = fs.readFileSync(TABBAR, "utf8");
    const styles = fs.readFileSync(STYLES, "utf8");
    check("the stylesheet blocks drags on tab controls",
      /\.spark-tab__close\s*\{[^}]*-webkit-user-drag:\s*none/s.test(styles));
    check("reorder hit-testing is not per-tab any more",
      !tabbar.includes("reorderPositionFor") && !tabbar.includes("spark-tab__reorder-edge"));
    const drag = fs.readFileSync(path.join(path.dirname(TABBAR), "useTabDrag.ts"), "utf8");
    check("a press on a tab control or the rename field never drags the tab",
      drag.includes('closest(".spark-tab__close, input")'));
    check("reduced motion drops the slide",
      /@media \(prefers-reduced-motion: no-preference\)\s*\{\s*\[data-reordering\][^{]*\{[^}]*transform var\(--motion\)/s.test(styles));
    check("tabs are measured against the scroll container",
      /\.spark-tabbar-scroll\s*\{[^}]*position:\s*relative/s.test(styles));
    check("middle-click close and the close button survive",
      tabbar.includes("closeOnMiddleClick") && tabbar.includes('aria-label="Close tab"'));

    // ── Tab strip geometry ────────────────────────────────────────────────
    const tabRule = styles.match(/\n\.spark-tab\s*\{[^}]*\}/s)?.[0] ?? "";
    const activeRule = styles.match(/\.spark-tab--active\s*\{[^}]*\}/s)?.[0] ?? "";
    const barRule = styles.match(/\.spark-tabbar\s*\{[^}]*\}/s)?.[0] ?? "";
    const scrollRule = styles.match(/\.spark-tabbar-scroll\s*\{[^}]*\}/s)?.[0] ?? "";
    check("the strip start has no unconditional left mask",
      !/(?:-webkit-)?mask-image/.test(scrollRule),
      scrollRule.match(/(?:-webkit-)?mask-image:[^;]*/)?.[0]);
    check("overflow state selects the left and right fade modifiers",
      tabbar.includes("spark-tabbar-scroll--overflow-left") &&
        tabbar.includes("spark-tabbar-scroll--overflow-right") &&
        styles.includes(".spark-tabbar-scroll--overflow-left") &&
        styles.includes(".spark-tabbar-scroll--overflow-right"));
    check("scroll and resize changes refresh overflow state",
      tabbar.includes('addEventListener("scroll"') &&
        tabbar.includes("new ResizeObserver(updateLayout)"));
    check("wheel and active-tab visibility refresh overflow state",
      (tabbar.match(/updateStripOverflow\(\)/g) ?? []).length >= 4 &&
        tabbar.includes("scrollIntoView"));
    check("inactive tabs have rounded hover targets",
      /border-radius:\s*var\(--tab-radius\);/.test(tabRule), tabRule.match(/border-radius:[^;]*/)?.[0]);
    check("tab hit boxes have a fixed height",
      /height:\s*var\(--tab-h\)/.test(tabRule) && !/border-bottom:\s*none/.test(tabRule));
    check("the chip is shorter than the strip, leaving breathing room",
      /--tab-h:\s*28px/.test(styles) && /--tabbar-h:\s*36px/.test(styles));
    check("the strip centres its chips instead of standing them on its floor",
      /align-items:\s*center/.test(barRule) && /align-items:\s*center/.test(scrollRule));
    check("selection keeps the same layout inset", !/margin-bottom:\s*-1px/.test(activeRule));
    check("active and inactive chips are the same box (no reflow on select)",
      !/padding-bottom/.test(activeRule) && !/height/.test(activeRule));
    check("no magic hex in the chip styling",
      !/#[0-9a-fA-F]{3}/.test(tabRule) && !/#[0-9a-fA-F]{3}/.test(activeRule));
    const useTabs = fs.readFileSync(
      path.join(ROOT, "src", "renderer", "src", "tabs", "useTabs.ts"),
      "utf8",
    );
    check("the tab model commits through the same shared move helper",
      useTabs.includes("moveTabInList"));
  }

  console.log(failures === 0 ? "\nAll tab-reorder checks passed." : `\n${failures} check(s) failed.`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

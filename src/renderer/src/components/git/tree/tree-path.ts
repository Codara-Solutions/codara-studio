import type { TreeLine } from "./tree-layout";

// The tree's lines as SVG paths. Pure.

const LANE = 12;
const EDGE = 16;
/** How tall a line's bend is; the shortest row is taller, so bends never meet. */
const BEND = 16;

export function laneX(lane: number): number {
  return EDGE + lane * LANE;
}

/** Where the rows' text starts, clear of the furthest lane. */
export function textInset(lanes: number): number {
  return laneX(lanes) + 14;
}

/** `from` and `to` are the heights of the two dots; every line runs downwards. */
export function linePath(line: Pick<TreeLine, "shape" | "fromLane" | "toLane">, from: number, to: number): string {
  const x = laneX(line.fromLane);
  const end = laneX(line.toLane);
  if (line.shape === "straight" || x === end) return `M${x} ${from}V${to}`;
  if (line.shape === "merge") return `M${x} ${from}C${end} ${from} ${end} ${from + 4} ${end} ${from + BEND}V${to}`;
  return `M${x} ${from}V${to - BEND}C${x} ${to - 4} ${x} ${to} ${end} ${to}`;
}

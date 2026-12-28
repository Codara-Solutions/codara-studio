import type { RunStatus } from "@shared/types";

/**
 * True when a run is actively progressing (planning, running, or in review)
 * and therefore should render live affordances such as the pulsing dot.
 */
export function isRunningStatus(status: RunStatus): boolean {
  return status === "running" || status === "reviewing" || status === "planning";
}

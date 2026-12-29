import { useSyncExternalStore } from "react";
import type { AgentReviewState } from "@shared/agent-review";
import { emitLocalToast } from "../../../notifications/local-toast";

// Reviews by an agent, by workspace, for the lanes. Main holds them while
// Studio runs, so a reloaded window reads them back.

let reviews: readonly AgentReviewState[] = [];
let started = false;
const listeners = new Set<() => void>();

function publish(next: readonly AgentReviewState[]): void {
  reviews = next;
  for (const listener of listeners) listener();
}

function take(state: AgentReviewState): void {
  publish([...reviews.filter((review) => review.id !== state.id), state]);
}

function announce(state: AgentReviewState): void {
  if (state.status === "running") return;
  if (state.status === "failed") {
    emitLocalToast("The review did not finish", state.detail ?? "", "warning");
    return;
  }
  const count = state.findings?.length ?? 0;
  emitLocalToast(
    count === 0 ? `${state.reviewer} found nothing` : `${state.reviewer} found ${count === 1 ? "1 problem" : `${count} problems`}`,
    count === 0 ? "The review is finished." : `${count === 1 ? "It is" : "They are"} under the branch in Source Control, Agents.`,
  );
}

function start(): void {
  if (started) return;
  started = true;
  const api = window.spark?.review;
  if (!api?.onAgentReviewChanged) return;
  api.onAgentReviewChanged((state) => {
    take(state);
    announce(state);
  });
  void api.agentReviews().then((states) => states.forEach(take), () => undefined);
}

function subscribe(listener: () => void): () => void {
  start();
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** The newest review of a workspace: the last one started, or the last one answered. */
export function newestReview(
  states: readonly AgentReviewState[],
  workspaceId: string | null,
  status?: AgentReviewState["status"],
): AgentReviewState | null {
  let newest: AgentReviewState | null = null;
  for (const state of states) {
    if (state.workspaceId !== workspaceId || (status && state.status !== status)) continue;
    if (!newest || state.startedAt >= newest.startedAt) newest = state;
  }
  return newest;
}

export function useAgentReviewOf(workspaceId: string | null, status?: AgentReviewState["status"]): AgentReviewState | null {
  return useSyncExternalStore(subscribe, () => newestReview(reviews, workspaceId, status));
}

// Whose findings are unfolded. Kept apart from the list: opening a finding can
// switch workspace, which draws the lanes anew.
let unfolded: ReadonlySet<string> = new Set();

export function useFindingsUnfolded(reviewId: string | null): boolean {
  return useSyncExternalStore(subscribe, () => reviewId !== null && unfolded.has(reviewId));
}

export function setFindingsUnfolded(reviewId: string, open: boolean): void {
  const next = new Set(unfolded);
  if (open) next.add(reviewId);
  else next.delete(reviewId);
  unfolded = next;
  for (const listener of listeners) listener();
}

/** Stops waiting for a review. An answer after this is refused. */
export function dismissAgentReview(state: AgentReviewState): void {
  publish(reviews.filter((review) => review.id !== state.id));
  void window.spark.review.dismissAgentReview(state.id);
}

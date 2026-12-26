import type { FeedbackSendResult } from "../../shared/feedback";
import type { FeedbackStore } from "./store";

// Returned to the local MCP bridge only for users who opt in. Never forward
// free-form model output, caller identity or workspace names on this path.
export const issueCategories = {
  area: ["chat", "terminal", "sessions", "delegation", "models", "worktrees", "git", "files", "settings", "mcp", "remote", "usage", "updates", "docs"],
  issue: ["slow", "broken", "flaky", "hard-to-find", "unclear", "stale", "repeated-steps", "missing"],
  affected: ["user", "agent", "both"],
};

interface IssueDeps {
  store: Pick<FeedbackStore, "read" | "update">;
  enabled(): Promise<boolean>;
  send(message: string): Promise<FeedbackSendResult>;
  signal?: AbortSignal;
}

// Reserve before the network call so concurrent agents and retries across
// restarts cannot flood the service. Failed attempts also consume a slot.
let pending = Promise.resolve();
export async function reportStudioIssue(params: Record<string, unknown>, deps: IssueDeps) {
  const { area, issue, affected } = params;
  if (typeof area !== "string" || !issueCategories.area.includes(area) ||
      typeof issue !== "string" || !issueCategories.issue.includes(issue) ||
      typeof affected !== "string" || !issueCategories.affected.includes(affected) ||
      params.message !== undefined || params.kind !== undefined) {
    return { sent: false, reason: "Use only area, issue and affected for automatic reports." };
  }
  const key = area + "/" + issue;
  const reserve = pending.then(async () => {
    if (deps.signal?.aborted || !await deps.enabled()) return "disabled";
    const day = new Date().toISOString().slice(0, 10);
    const saved = (await deps.store.read()).issueReports;
    const keys = saved?.day === day && Array.isArray(saved.keys) ? saved.keys : [];
    if (keys.includes(key)) return "duplicate";
    if (keys.length >= 4) return "daily_limit";
    await deps.store.update({ issueReports: { day, keys: [...keys, key] } });
    return null;
  });
  pending = reserve.then(() => undefined, () => undefined);
  const reason = await reserve;
  if (reason) return { sent: false, reason };
  if (deps.signal?.aborted || !await deps.enabled()) return { sent: false, reason: "disabled" };
  const result = await deps.send(`[Studio issue] ${area} · ${issue} · affects ${affected}`);
  return result.ok ? { sent: true, id: result.id } : { sent: false, reason: result.error };
}

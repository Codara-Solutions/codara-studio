import { createHash } from "node:crypto";
import type { FeedbackSendResult } from "../../shared/feedback";
import type { FeedbackStore } from "./store";

// Returned to the local MCP bridge only for users who opt in.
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

// Rebuild the agent's short explanation from known product and action words.
// A secret detector alone cannot tell a client or project name from prose.
const reportWords = new Set(`
a an the any of with without from to for by on in into as after during before since when while and or but so if
it its this that there no nothing not does do did can cannot could should would has have had is are was were
be been being at all both same only another other new old first last previous current next every several one two
more than too long very still again twice once until just then instead also between across out up down back
user users agent agents subagent subagents studio codara claude code codex pi omp antigravity grok mcp ssh cli
chat terminal sidebar rail workspace workspaces local remote server host connection account login model models
menu button option options actions command commands palette shortcut keyboard mouse key enter return escape
tab tabs group groups split pane panes window dialog screen view panel page focus background foreground header
session sessions result results history message messages reply replies prompt draft answer input text output
tool tools call calls link links file files folder folders path explorer editor preview browser chrome upload
markdown notebook table image copy paste search filter list row icon label picker status progress notification
setting settings usage cost feedback permission permissions approval access help documentation docs instructions
board task tasks git branch branches commit changes pull request review worktree worktrees cleanup merge merged
working running ready idle done active closed failed error errors deleted clean dirty empty wrong hidden disabled
slow unresponsive stuck frozen confusing unclear missing stale hard visible available lost duplicate unexpected
expected actual behavior repeatedly sometimes always never often randomly silently immediately correctly properly
switch switches switching open opens opened opening close closes closing click clicks clicked clicking press
pressing select selecting selected start starts started starting stop stops stopped stopping resume resumes
resuming sleep sleeps sleeping wake wakes restart restarting reload refresh reconnect send sends sending sent
type typing save saved saving keep keeps kept clear clears reset resets remove removes removing delete deleting
load loads loading show shows shown showing appear appears disappear disappears stay stays remain remains
block blocks blocked blocking fail fails failing work works respond responds happen happens find see read write
wait waiting takes seconds minutes delay freeze freezes hang hangs flicker flickers flash flashes timeout
times time retry retries repeat needs need required asks asking create creates change changes changing move
run runs use using update updates updated updating switched lose loses returns enabled effect unable
reports report how where tries trying submit submitting directly scroll scrolling resize resizing
`.trim().split(/\s+/));

function issueSummary(value: unknown): string {
  if (typeof value !== "string" || value.length > 300 || !/^[a-zA-Z ,.-]+$/.test(value)) return "";
  const words = value.toLowerCase().split(/[ ,.-]+/).filter(Boolean);
  if (words.length < 3 || !words.every(word => reportWords.has(word))) return "";
  return words.join(" ");
}

const inFlight = new Set<string>();
let saving = Promise.resolve();
export async function reportStudioIssue(params: Record<string, unknown>, deps: IssueDeps) {
  const { area, issue, affected } = params;
  if (typeof area !== "string" || !issueCategories.area.includes(area) ||
      typeof issue !== "string" || !issueCategories.issue.includes(issue) ||
      typeof affected !== "string" || !issueCategories.affected.includes(affected) ||
      params.message !== undefined || params.kind !== undefined) {
    return { sent: false, reason: "Use area, issue, affected and an optional summary for automatic reports." };
  }
  const summary = issueSummary(params.summary);
  const key = createHash("sha256").update([area, issue, summary].join("/")).digest("hex");
  if (inFlight.has(key)) return { sent: false, reason: "duplicate" };
  inFlight.add(key);
  try {
    const day = new Date().toISOString().slice(0, 10);
    const saved = (await deps.store.read()).issueReports;
    const keys = saved?.day === day && Array.isArray(saved.keys) ? saved.keys : [];
    if (!await deps.enabled() || deps.signal?.aborted) return { sent: false, reason: "disabled" };
    if (keys.includes(key)) return { sent: false, reason: "duplicate" };
    const header = `[Studio issue] ${area} · ${issue} · affects ${affected}`;
    const result = await deps.send(summary ? header + "\n" + summary : header);
    if (!result.ok) return { sent: false, reason: result.error };
    // Only successful deliveries suppress duplicates. Serialize updates from
    // different agents without holding up network requests.
    saving = saving.then(async () => {
      const recent = (await deps.store.read()).issueReports;
      if (recent && recent.day > day) return;
      const keys = recent?.day === day && Array.isArray(recent.keys) ? recent.keys : [];
      await deps.store.update({ issueReports: { day, keys: [...keys, key] } });
    }).catch(() => undefined);
    await saving;
    return { sent: true, id: result.id, summaryIncluded: !!summary };
  } finally {
    inFlight.delete(key);
  }
}

import { createHash } from "node:crypto";
import { AGENT_REPORT_QUESTIONS_PER_DAY, AGENT_REPORT_REPEAT_DAYS, AGENT_REPORTS_PER_PROBLEM, AGENT_REPORTS_SENT_PER_DAY, type AgentReportMode } from "../../shared/agent-reports";
import type { FeedbackAnswer, FeedbackSendResult } from "../../shared/feedback";
import type { FeedbackStore } from "./store";

// Problem reports: an agent picks categories and Studio builds the text. The
// person's choice (shared/agent-reports.ts) is read when a report arrives, so
// a change also reaches agents already running.

// Returned to the local MCP bridge unless the person chose Never send.
export const issueCategories = {
  area: ["chat", "terminal", "sessions", "delegation", "models", "worktrees", "git", "files", "settings", "mcp", "remote", "usage", "updates", "docs"],
  issue: ["slow", "broken", "flaky", "hard-to-find", "unclear", "stale", "repeated-steps", "missing"],
  affected: ["user", "agent", "both"],
};

interface IssueDeps {
  store: Pick<FeedbackStore, "read" | "update">;
  mode(): Promise<AgentReportMode>;
  /** Shows the exact text; onShown runs once a window has it. */
  ask(message: string, onShown: () => void): Promise<FeedbackAnswer | null>;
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

interface IssueDay {
  day: string;
  /** Sent in the last AGENT_REPORT_REPEAT_DAYS: category and description, with the day. */
  recent: Record<string, string>;
  /** Sent today, by category alone. */
  sent: string[];
  /** Asked about today and not agreed to, by category alone: rewording a problem does not ask again. */
  skipped: string[];
  /** Questions the person was shown today. */
  asked: number;
}

const hash = (...parts: string[]) => createHash("sha256").update(parts.join("/")).digest("hex");
const strings = (value: unknown): string[] => (Array.isArray(value) ? value.filter((entry) => typeof entry === "string") : []);

async function issuesToday(store: IssueDeps["store"]): Promise<IssueDay> {
  const day = new Date().toISOString().slice(0, 10);
  const saved = (await store.read()).issueReports;
  const oldest = new Date(Date.parse(day) - (AGENT_REPORT_REPEAT_DAYS - 1) * 86_400_000).toISOString().slice(0, 10);
  const recent = Object.fromEntries(Object.entries(saved?.recent ?? {}).filter(([, on]) => typeof on === "string" && on >= oldest));
  if (saved?.day !== day) return { day, recent, sent: [], skipped: [], asked: 0 };
  return {
    day,
    recent,
    sent: strings(saved.sent),
    skipped: strings(saved.skipped),
    asked: typeof saved.asked === "number" ? saved.asked : 0,
  };
}

const inFlight = new Set<string>();
let sending = 0;
let asking = false;
let saving = Promise.resolve();

// Serialize updates from different agents without holding up network requests.
function remember(store: IssueDeps["store"], change: (today: IssueDay) => Partial<IssueDay>): Promise<void> {
  saving = saving.then(async () => {
    const today = await issuesToday(store);
    await store.update({ issueReports: { ...today, ...change(today) } });
  }).catch(() => undefined);
  return saving;
}

const refused = (reason: string, note: string) => ({ sent: false, reason, note });
const turnedOff = () => refused("disabled", "The user turned problem reports off. Do not send this as written feedback.");
const alreadyAsked = () => refused("already_asked", "The user was asked about this problem today and it was not sent. Do not send it again.");

// Null when the person pressed Send on the exact text, else why not.
async function askPerson(message: string, problem: string, deps: IssueDeps) {
  if (asking) return refused("busy", "The user is already looking at another problem report. Do not retry now.");
  asking = true;
  try {
    const today = await issuesToday(deps.store);
    if (today.skipped.includes(problem)) return alreadyAsked();
    if (today.asked >= AGENT_REPORT_QUESTIONS_PER_DAY) {
      return refused("ask_limit", "The user was asked about enough problems today. Do not report more until tomorrow.");
    }
    let shown = false;
    const answer = await deps.ask(message, () => { shown = true; });
    // A question no window could show was never put to the person.
    if (shown) {
      await remember(deps.store, ({ asked, skipped }) => ({
        asked: asked + 1,
        skipped: answer === "yes" ? skipped : [...skipped, problem],
      }));
    }
    if (answer === "yes") return null;
    return answer === "no"
      ? refused("declined", "The user chose not to send it. Do not send it again.")
      : refused("no_answer", "The user did not answer in Codara, so nothing was sent. Do not send it again.");
  } finally {
    asking = false;
  }
}

export async function reportStudioIssue(params: Record<string, unknown>, deps: IssueDeps) {
  const { area, issue, affected } = params;
  if (typeof area !== "string" || !issueCategories.area.includes(area) ||
      typeof issue !== "string" || !issueCategories.issue.includes(issue) ||
      typeof affected !== "string" || !issueCategories.affected.includes(affected) ||
      params.message !== undefined || params.kind !== undefined) {
    return { sent: false, reason: "Use area, issue, affected and an optional summary for problem reports." };
  }
  const summary = issueSummary(params.summary);
  const key = hash(area, issue, summary);
  const problem = hash(area, issue);
  if (inFlight.has(key)) return { sent: false, reason: "duplicate" };
  inFlight.add(key);
  try {
    const today = await issuesToday(deps.store);
    const mode = await deps.mode();
    if (mode === "never" || deps.signal?.aborted) return turnedOff();
    if (today.recent[key]) return { sent: false, reason: "duplicate" };
    // Also in "auto": a report the person passed on must not go the same day
    // because they changed the setting afterwards.
    if (today.skipped.includes(problem)) return alreadyAsked();
    if (mode === "auto") {
      // An agent that rewords one problem must not send it all day.
      if (today.sent.filter((entry) => entry === problem).length >= AGENT_REPORTS_PER_PROBLEM) return refused("duplicate", "Reports about this kind of problem were already sent today. Do not send it again.");
      if (today.sent.length + sending >= AGENT_REPORTS_SENT_PER_DAY) {
        return refused("day_limit", "Enough problem reports were sent today. Do not report more until tomorrow.");
      }
    }
    const header = `[Studio issue] ${area} · ${issue} · affects ${affected}`;
    const message = summary ? header + "\n" + summary : header;
    if (mode !== "auto") {
      const refusal = await askPerson(message, problem, deps);
      if (refusal) return refusal;
      // The choice may have changed while the question was open.
      if (await deps.mode() === "never" || deps.signal?.aborted) return turnedOff();
    }
    sending += 1;
    const result = await deps.send(message).finally(() => { sending -= 1; });
    if (!result.ok) return { sent: false, reason: result.error };
    // Only successful deliveries suppress duplicates.
    await remember(deps.store, ({ day, recent, sent }) => ({ recent: { ...recent, [key]: day }, sent: [...sent, problem] }));
    return { sent: true, id: result.id, summaryIncluded: !!summary };
  } finally {
    inFlight.delete(key);
  }
}

import type { CatchUpAgentRun } from "@shared/catch-up";
import { catchUpAnswerBrief, catchUpCutAtWord } from "@shared/catch-up-brief";

// The subagents a Claude Code session started and how each ended, read from
// its transcript: the result of an Agent call, or the notice a background one
// leaves when it stops. Other agents record no end, so they have none here.

export type AgentRunEvent = { call?: string; id?: string; title?: string; end?: Pick<CatchUpAgentRun, "state" | "detail" | "at"> };

type Fields = Record<string, unknown>;
type Clean = (value: unknown, limit?: number) => string | undefined;
const MAX_RUNS = 40;
const DETAIL_MAX = 160;
/** How long before its notice a run's own report can arrive. */
const REPORT_LEAD_MS = 60_000;
const object = (value: unknown) => value && typeof value === "object" && !Array.isArray(value) ? value as Fields : undefined;
const id = (value: unknown) => typeof value === "string" && value.length <= 128 ? value : undefined;

function said(value: unknown, clean: Clean): Pick<CatchUpAgentRun, "detail"> {
  const text = Array.isArray(value) ? value.map(part => object(part)?.text).find(part => typeof part === "string") : value;
  const brief = catchUpAnswerBrief(clean(text, 6000) ?? "");
  return brief ? { detail: catchUpCutAtWord(brief.text, DETAIL_MAX) } : {};
}

// A background agent can hand its report back as a message of its own; the
// notice that follows then only points at that message.
const REPORT_RE = /^(?:Another Claude session sent a message:\s*)?<agent-message from="([^"]+)">\s*\[Subagent hand-back\][\s\S]*?The report follows:\s*\n([\s\S]*?)(?:<\/agent-message>|$)/;
const POINTER_RE = /^This agent's report was delivered to you as a message\b/;

function notice(text: unknown, at: number, clean: Clean): AgentRunEvent[] {
  const report = typeof text === "string" ? REPORT_RE.exec(text) : null;
  if (report) return [{ id: id(report[1]), end: { state: "done", at, ...said(report[2].replace(/^ {2}/gm, ""), clean) } }];
  if (typeof text !== "string" || !text.startsWith("<task-notification>")) return [];
  const field = (name: string) => new RegExp(`<${name}>([\\s\\S]*?)</${name}>`).exec(text)?.[1].trim();
  // A shell in the background leaves the same notice, and so does an agent
  // that only paused for work of its own.
  const [, title, rest = ""] = /^Agent "([\s\S]*)" ([\s\S]*)$/.exec(field("summary") ?? "") ?? [];
  const status = field("status");
  if (!title || /^is waiting/.test(rest) || status !== "completed" && status !== "failed") return [];
  const result = field("result");
  const reason = status === "failed" ? /^failed:\s*([\s\S]+)$/.exec(rest)?.[1] : undefined;
  return [{ id: id(field("task-id")), title: clean(title), end: { state: status === "failed" ? "failed" : "done", at, ...said(reason ?? (POINTER_RE.test(result ?? "") ? undefined : result), clean) } }];
}

/** What one transcript row says of the subagents. */
export function agentRunEvents(row: Fields, at: number, clean: Clean): AgentRunEvent[] {
  if (row.type === "attachment") return notice(object(row.attachment)?.prompt, at, clean);
  const content = object(row.message)?.content;
  if (row.type === "user" && !Array.isArray(content)) return notice(content, at, clean);
  if (!Array.isArray(content)) return [];
  return content.slice(0, 64).flatMap((value): AgentRunEvent[] => {
    const part = object(value);
    if (part?.type === "tool_use" && (part.name === "Agent" || part.name === "Task")) {
      return [{ call: id(part.id), title: clean(object(part.input)?.description) }];
    }
    if (part?.type !== "tool_result") return [];
    const call = id(part.tool_use_id);
    const result = object(row.toolUseResult);
    if (id(result?.agentId)) {
      return [{ call, id: id(result!.agentId), title: clean(result!.description),
        ...(result!.isAsync ? {} : { end: { state: "done", at, ...said(result!.content, clean) } }) }];
    }
    // A call the user stopped did not fail.
    if (part.is_error !== true || /\b(?:user|interrupted)\b/i.test(String(row.toolUseResult ?? "").slice(0, 200))) return [];
    return [{ call, end: { state: "failed", at, ...said(part.content, clean) } }];
  });
}

/** The ended runs after these events, oldest first; one run started again keeps its newest end. */
export function foldAgentRuns(before: CatchUpAgentRun[] | undefined, events: AgentRunEvent[]): CatchUpAgentRun[] | undefined {
  const runs = new Map((before ?? []).map(run => [run.id, run]));
  const titles = new Map<string, string>();
  const reports = new Map<string, Pick<CatchUpAgentRun, "detail" | "at">>();
  for (const { call, id: agent, title, end } of events) {
    const name = title ?? (call && titles.get(call)) ?? (agent && (titles.get(agent) ?? runs.get(agent)?.title));
    if (name) for (const key of [call, agent]) if (key) titles.set(key, name);
    const key = agent ?? call;
    // Only an Agent call has a name: any other failed tool ends here.
    if (!end || !key) continue;
    if (end.detail) reports.set(key, end);
    if (!name) continue;
    const report = reports.get(key) ?? runs.get(key);
    runs.delete(key);
    runs.set(key, { id: key, title: name, ...(report && end.at - report.at < REPORT_LEAD_MS ? { detail: report.detail } : {}), ...end });
  }
  return runs.size ? [...runs.values()].slice(-MAX_RUNS) : undefined;
}

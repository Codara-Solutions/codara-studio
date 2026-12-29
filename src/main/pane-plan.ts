import type { CatchUpPlan, CatchUpPlanItem } from "@shared/catch-up";

// The task list an agent keeps with its own tools, read from the calls its
// transcript records: Claude Code's TodoWrite and Task tools, Codex's
// update_plan and Grok's todo_write. Facts only: an agent that keeps no list
// has no plan, and a task whose words were cut from the window has none.

export type PlanEvent =
  | { type: "set"; items: CatchUpPlanItem[]; at: number }
  | { type: "change"; item: Partial<CatchUpPlanItem> & { id: string }; drop?: true; at: number };

type Fields = Record<string, unknown>;
const MAX_ITEMS = 60;
const object = (value: unknown) => value && typeof value === "object" && !Array.isArray(value) ? value as Fields : undefined;
const id = (value: unknown) => typeof value === "string" || typeof value === "number" ? String(value).slice(0, 64) : undefined;

function state(value: unknown): CatchUpPlanItem["state"] | undefined {
  return value === "completed" ? "done" : value === "in_progress" ? "active" : value === "pending" ? "open" : undefined;
}

function item(value: unknown, say: (text: unknown) => string | undefined): Partial<CatchUpPlanItem> {
  const row = object(value) ?? {};
  const text = say(row.content ?? row.subject ?? row.step);
  const active = say(row.activeForm);
  const key = id(row.id ?? row.taskId);
  const now = state(row.status);
  return { ...(key ? { id: key } : {}), ...(text ? { text } : {}), ...(active ? { active } : {}), ...(now ? { state: now } : {}) };
}

function list(values: unknown[], at: number, say: (text: unknown) => string | undefined): PlanEvent {
  return { type: "set", at, items: values.filter(value => object(value)?.status !== "cancelled").slice(0, MAX_ITEMS).map(value => ({ text: "", state: "open" as const, ...item(value, say) })) };
}

/** What a tool call did to the agent's task list. */
export function planCall(name: string, input: unknown, at: number, say: (text: unknown) => string | undefined): PlanEvent[] {
  let args = object(input);
  if (!args && typeof input === "string" && input.length < 128_000) {
    try { args = object(JSON.parse(input)); } catch { return []; }
  }
  if (!args) return [];
  switch (name.toLowerCase()) {
    case "todowrite": case "todo_write": case "update_plan": {
      const values = args.todos ?? args.plan;
      if (!Array.isArray(values)) return [];
      if (args.merge !== true) return [list(values, at, say)];
      return values.slice(0, MAX_ITEMS).flatMap(value => {
        const change = item(value, say);
        return change.id ? [{ type: "change" as const, at, item: { ...change, id: change.id }, ...(object(value)?.status === "cancelled" ? { drop: true as const } : {}) }] : [];
      });
    }
    case "taskupdate": {
      const change = item(args, say);
      return change.id ? [{ type: "change", at, item: { ...change, id: change.id }, ...(args.status === "deleted" ? { drop: true as const } : {}) }] : [];
    }
  }
  return [];
}

/** Claude Code gives a new task its number in the result, and lists them all on request. */
export function planResult(value: unknown, at: number, say: (text: unknown) => string | undefined): PlanEvent[] {
  const result = object(value);
  if (Array.isArray(result?.tasks) && result.tasks.every(row => object(row)?.subject)) return [list(result.tasks, at, say)];
  const change = object(result?.task)?.subject ? item(result?.task, say) : undefined;
  return change?.id ? [{ type: "change", at, item: { state: "open", ...change, id: change.id } }] : [];
}

function ended(before: CatchUpPlanItem | undefined, { doneAt: _, ...row }: CatchUpPlanItem, at: number): CatchUpPlanItem {
  return row.state === "done" ? { ...row, doneAt: before?.state === "done" ? before.doneAt : at } : row;
}

/** The list after these events, oldest first, on top of what an earlier read knew. */
export function foldPlan(before: CatchUpPlan | undefined, events: PlanEvent[]): CatchUpPlan | undefined {
  if (!events.length) return before;
  let items = before?.items ?? [];
  for (const event of events) {
    if (event.type === "set") {
      const same = (a: CatchUpPlanItem, b: CatchUpPlanItem) => a.id && b.id ? a.id === b.id : !!a.text && a.text === b.text;
      const next = event.items.map(row => ended(items.find(old => same(old, row)), row, items.some(old => same(old, row)) ? event.at : 0));
      // A list written again without what it had finished: that was still done.
      const gone = items.filter(old => old.state === "done" && old.text && !event.items.some(row => same(old, row)));
      items = [...gone.slice(-Math.max(0, MAX_ITEMS - next.length) || items.length), ...next];
      continue;
    }
    const known = items.find(row => row.id === event.item.id);
    if (event.drop) items = items.filter(row => row !== known);
    else if (known) items = items.map(row => row === known ? ended(row, { ...row, ...event.item }, event.at) : row);
    else if (items.length < MAX_ITEMS) items = [...items, ended(undefined, { text: "", state: "open", ...event.item }, event.at)];
  }
  return { at: events[events.length - 1].at, items };
}

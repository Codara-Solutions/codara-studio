import type { ChatItem } from "./chat-engine";

// Which background work an agent waits for. Main (the rail, alerts) and the
// Chat read the same rule, so a chat never says "waiting" beside a rail that
// says "done".

type ToolItem = Extract<ChatItem, { type: "tool" }>;

/**
 * How long a shell whose end the agent reports counts as running. A long build counts
 * to its end, and a server isServiceCommand does not know stops counting.
 */
export const REPORTED_SHELL_MS = 3 * 60 * 60_000;

/** Whether work whose end the agent reports still counts as running. */
export function reportedTaskRuns(task: { shell: boolean; service: boolean; since: number }, now: number): boolean {
  return !task.shell || (!task.service && now - task.since < REPORTED_SHELL_MS);
}

// Commands that start something meant to keep running: dev servers, file
// watchers, log followers, tunnels. Best effort; a miss only means the pane
// shows background work until the shell goes quiet.
const SERVICE_COMMAND_RE = new RegExp(
  [
    String.raw`\b(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?(?:dev|start|serve|preview|watch|storybook)\b`,
    String.raw`\b(?:next|nuxt|astro|remix|tauri|electron-vite)\s+dev\b`,
    String.raw`\bnext\s+start\b`,
    String.raw`\bvite\b(?!\s+build)`,
    String.raw`\bng\s+serve\b`,
    String.raw`\bwebpack(?:-dev-server|\s+serve)\b`,
    String.raw`\b(?:nodemon|uvicorn|gunicorn|jupyter|ngrok|cloudflared|http-server|live-server)\b`,
    String.raw`\bnpx\s+serve\b`,
    String.raw`\bhttp\.server\b`,
    String.raw`\bflask\s+run\b`,
    String.raw`\brails\s+(?:s|server)\b`,
    String.raw`\bmanage\.py\s+runserver\b`,
    String.raw`\bexpo\s+start\b`,
    String.raw`\bcargo\s+watch\b`,
    String.raw`(?:^|\s)--watch(?:\s|$)`,
    String.raw`\btail\b[^|;&]*\s-[a-zA-Z]*[fF]\b`,
    String.raw`\bdocker(?:\s+compose|-compose)\s+up\b(?![^|;&]*\s(?:-d|--detach)\b)`,
  ].join("|"),
  "i",
);

export function isServiceCommand(command: unknown, description?: unknown): boolean {
  if (typeof command === "string" && SERVICE_COMMAND_RE.test(command)) return true;
  return typeof description === "string" && /\b(?:dev server|watch mode|file watcher)\b/i.test(description);
}

/** What the agent said with codara_wait. Its newest call stands. */
export interface BackgroundWait { label: string; taskIds: string[]; at: number }

export function backgroundWaitOf(item: ChatItem): BackgroundWait | null {
  if (item.type !== "tool" || item.mcp?.tool !== "codara_wait" || item.mcp.server !== "codara-studio" || item.parentId || item.status === "error" || item.status === "declined") return null;
  const input = item.mcp.arguments as { for?: unknown; taskIds?: unknown } | undefined;
  const taskIds = Array.isArray(input?.taskIds) ? input.taskIds.filter((id): id is string => typeof id === "string").map((id) => id.trim()) : [];
  const label = typeof input?.for === "string" ? input.for.replace(/\s+/g, " ").trim().replace(/\.+$/, "").slice(0, 120) : "";
  return taskIds.length ? { label, taskIds, at: item.at } : null;
}

/** Whether the agent said it waits for this one; null when it did not say. */
export function saidAwaited(item: ToolItem, wait: BackgroundWait | null): boolean | null {
  if (!wait || item.kind === "subagent" || !item.taskId) return null;
  if (wait.taskIds.includes(item.taskId)) return true;
  // It listed all it waits for. What it started later is news.
  return item.at <= wait.at ? false : null;
}

/** Whether this work still runs and the agent goes on by itself when it ends. */
export function isAwaited(item: ToolItem, wait: BackgroundWait | null, now: number): boolean {
  const said = saidAwaited(item, wait);
  const service = said === null ? isServiceCommand(item.title, item.detail) : !said;
  return reportedTaskRuns({ shell: item.kind !== "subagent", service, since: item.at }, now);
}

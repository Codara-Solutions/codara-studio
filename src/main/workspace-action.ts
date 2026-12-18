import { randomUUID } from "node:crypto";
import { realpath, stat } from "node:fs/promises";
import path from "node:path";
import { makeId } from "@shared/ids";
import { getTrustedMainWindow } from "./main-window-trust";
import { requestTerminalOp } from "./terminal-bridge";

let editing = false;

function change(raw: unknown) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("Invalid change.");
  const { action, name, icon, color, groupId, beforeId, id, path: dir } = raw as Record<string, unknown>;
  if (action !== "create" && action !== "update" && action !== "createGroup" && action !== "updateGroup") {
    throw new Error("Expected a workspace or group change.");
  }
  // Approval, routing and freshly allocated IDs never come from the agent.
  const request = { action, id, name, icon, color, groupId, beforeId, path: undefined as string | undefined };
  if (action === "create" || action === "createGroup") {
    request.id = makeId(action === "create" ? "ws" : "workspace-group");
  }
  if (action === "create") {
    if (typeof dir !== "string" || !path.isAbsolute(dir) || dir.length > 1024 ||
        /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(dir) || /^[/\\]{2}/.test(dir) ||
        (process.platform === "win32" && !/^[a-z]:[/\\]/i.test(dir))) {
      throw new Error("Supply an absolute local folder path.");
    }
    request.path = path.normalize(dir);
    request.name ??= path.basename(request.path);
  } else if (dir !== undefined) throw new Error("Only create accepts a path.");
  return request;
}

export async function runWorkspaceAction(
  params: Record<string, unknown>, callerName: string, signal: AbortSignal,
  stillTrusted: () => Promise<boolean>,
) {
  const { action } = params;
  if (action === "list" || action === "icons") {
    return requestTerminalOp("workspaceAction", { action, query: params.query }, { signal });
  }
  if (editing) throw new Error("Another workspace change is awaiting approval.");
  const win = getTrustedMainWindow();
  if (!win || win.isDestroyed()) throw new Error("No Studio window.");
  const raw = action === "batch" ? params.changes : [params];
  if (!Array.isArray(raw) || !raw.length || raw.length > 100) throw new Error("Supply 1 to 100 changes.");
  const changes = raw.map(change);
  const token = randomUUID();
  const until = Date.now() + 120_000;
  const abort = new AbortController();
  const cancel = () => abort.abort();
  const timer = setTimeout(cancel, until - Date.now());
  signal.addEventListener("abort", cancel);
  win.once("closed", cancel);
  editing = true;
  try {
    signal.throwIfAborted();
    const opts = { signal: abort.signal, holdWithinTimeout: true, timeoutMs: 5_000 };
    const answer = await requestTerminalOp<{ selected: number[]; snapshot: string }>(
      "workspaceAction", { phase: "review", token, changes, callerName, until },
      { ...opts, timeoutMs: until - Date.now() },
    );
    abort.signal.throwIfAborted();
    if (!answer.selected.length) return { ok: false, reason: "cancelled" };
    const selected = changes.filter((_, index) => answer.selected.includes(index));
    if (selected.length !== answer.selected.length) throw new Error("Invalid selection.");
    for (const request of selected) {
      if (!request.path) continue;
      const resolved = await realpath(request.path).catch(() => null);
      if (!resolved || !(await stat(resolved)).isDirectory()) throw new Error("Choose an existing folder.");
      if (path.relative(request.path, resolved)) throw new Error("Use the real folder path instead of a link.");
    }
    if (!await stillTrusted() || getTrustedMainWindow() !== win || Date.now() >= until) {
      throw new Error("The agent or window changed, or approval expired.");
    }
    abort.signal.throwIfAborted();
    const result = await requestTerminalOp<{ applied: { id: string; name: string }[] }>(
      "workspaceAction", { phase: "apply", changes: selected, approved: answer.snapshot, until }, opts,
    );
    return action === "batch"
      ? { ok: true, applied: result.applied, skipped: changes.length - selected.length }
      : { ok: true, ...result.applied[0] };
  } finally {
    if (abort.signal.aborted) {
      void requestTerminalOp("workspaceAction", { phase: "dismiss", token }, { timeoutMs: 2000 }).catch(() => {});
    }
    clearTimeout(timer);
    win.removeListener("closed", cancel);
    signal.removeEventListener("abort", cancel);
    editing = false;
  }
}

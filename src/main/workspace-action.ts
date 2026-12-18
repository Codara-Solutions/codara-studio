import { dialog } from "electron";
import { realpath, stat } from "node:fs/promises";
import path from "node:path";
import { makeId } from "@shared/ids";
import { getTrustedMainWindow } from "./main-window-trust";
import { requestTerminalOp } from "./terminal-bridge";

let editing = false;

export async function runWorkspaceAction(
  params: Record<string, unknown>, callerName: string, signal: AbortSignal,
  stillTrusted: () => Promise<boolean>,
) {
  const { action, name, icon, color, groupId, beforeId } = params;
  if (action === "list" || action === "icons") {
    return requestTerminalOp("workspaceAction", { action, query: params.query }, { signal });
  }
  if (editing) throw new Error("Another workspace change is awaiting approval.");
  const win = getTrustedMainWindow();
  if (!win || win.isDestroyed()) throw new Error("No Studio window.");
  const until = Date.now() + 40_000;
  const abort = new AbortController();
  const cancel = () => abort.abort();
  const timer = setTimeout(cancel, until - Date.now());
  signal.addEventListener("abort", cancel);
  win.once("closed", cancel);
  editing = true;
  try {
    signal.throwIfAborted();
    const opts = { signal: abort.signal, holdWithinTimeout: true, timeoutMs: 5_000 };
    // Only the main process can supply the approval, deadline and new IDs.
    const request = { action, id: params.id, name, icon, color, groupId, beforeId, path: undefined as string | undefined };
    if (action === "create" || action === "createGroup") {
      request.id = makeId(action === "create" ? "ws" : "workspace-group");
    }
    if (action === "create") {
      const dir = params.path;
      if (typeof dir !== "string" || !path.isAbsolute(dir) || dir.length > 1024 ||
          /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(dir) || /^[/\\]{2}/.test(dir) ||
          (process.platform === "win32" && !/^[a-z]:[/\\]/i.test(dir))) {
        throw new Error("Supply an absolute local folder path.");
      }
      request.path = path.normalize(dir);
      request.name ??= path.basename(request.path);
    } else if (params.path !== undefined) throw new Error("Only create accepts a path.");
    const preview = await requestTerminalOp<{ detail: string; snapshot: string }>("workspaceAction", request, opts);
    abort.signal.throwIfAborted();
    const answer = await dialog.showMessageBox(win, {
      type: "question", buttons: ["Cancel", "Apply change"], defaultId: 0, cancelId: 0,
      title: "Workspace layout", message: "Allow an agent in " + callerName + " to change your workspaces?",
      detail: preview.detail, signal: abort.signal,
    });
    if (answer.response !== 1 || abort.signal.aborted) return { ok: false, reason: "cancelled" };
    if (request.path) {
      const resolved = await realpath(request.path).catch(() => null);
      if (!resolved || !(await stat(resolved)).isDirectory()) throw new Error("Choose an existing folder.");
      if (path.relative(request.path, resolved)) throw new Error("Use the real folder path instead of a link.");
    }
    if (!await stillTrusted() || getTrustedMainWindow() !== win || Date.now() >= until) {
      throw new Error("The agent or window changed, or approval expired.");
    }
    abort.signal.throwIfAborted();
    return await requestTerminalOp("workspaceAction", { ...request, approved: preview.snapshot, until }, opts);
  } finally {
    clearTimeout(timer);
    win.removeListener("closed", cancel);
    signal.removeEventListener("abort", cancel);
    editing = false;
  }
}

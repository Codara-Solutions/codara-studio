import { app, BrowserWindow, dialog, type WebContents } from "electron";
import { realpath, stat } from "node:fs/promises";
import { dirname, extname, isAbsolute } from "node:path";
import { isRemotePath } from "@shared/remote";
import type { NotebookRunRequest, NotebookSessionRequest } from "@shared/notebook-execution";
import { assertAllowedReadPathResolved } from "./fs-sandbox";
import type { IpcHandle } from "./ipc";
import { NotebookKernel } from "./notebook-kernel";

interface Session {
  path: string;
  owner: WebContents;
  lifetime: AbortController;
  kernel?: NotebookKernel;
  busy: boolean;
}

function localNotebook(path: unknown): path is string {
  return typeof path === "string" && path.length <= 4096 && !/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/u.test(path)
    && !path.startsWith("\\\\") && !path.startsWith("//") && isAbsolute(path)
    && !isRemotePath(path) && extname(path).toLowerCase() === ".ipynb";
}

function validate(request: NotebookSessionRequest): void {
  if (!localNotebook(request?.path) || typeof request.session !== "string"
    || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(request.session)) {
    throw new Error("Choose a local notebook file to run.");
  }
}

export function registerNotebookIpc(handle: IpcHandle): void {
  const sessions = new Map<string, Session>();
  const watched = new WeakSet<WebContents>();

  function close(id: string, session: Session): void {
    if (sessions.get(id) !== session) return;
    sessions.delete(id);
    session.lifetime.abort();
    session.kernel?.stop();
  }

  function watch(owner: WebContents): void {
    if (watched.has(owner)) return;
    watched.add(owner);
    const cleanup = () => {
      for (const [id, session] of sessions) if (session.owner === owner) close(id, session);
    };
    owner.once("destroyed", cleanup);
    owner.on("render-process-gone", cleanup);
    owner.on("did-start-navigation", details => {
      if (details.isMainFrame && !details.isSameDocument) cleanup();
    });
  }

  app.on("will-quit", () => {
    for (const [id, session] of sessions) close(id, session);
  });

  handle("notebook:run", async (event, request: NotebookRunRequest) => {
    validate(request);
    if (typeof request.code !== "string" || Buffer.byteLength(request.code) > 1024 * 1024) {
      throw new Error("Cell code must be text under 1 MiB.");
    }
    const { path, session: id, code } = request;
    let slot = sessions.get(id);
    if (slot && (slot.owner !== event.sender || slot.path !== path)) throw new Error("Notebook session mismatch.");
    if (slot?.busy) throw new Error("A notebook cell is already running.");
    if (!slot) {
      if (sessions.size >= 16) throw new Error("Stop another notebook kernel before starting this one.");
      watch(event.sender);
      slot = { path, owner: event.sender, lifetime: new AbortController(), busy: false };
      sessions.set(id, slot);
    }
    const session = slot;
    session.busy = true;
    try {
      if (!session.kernel) {
        await assertAllowedReadPathResolved(path);
        const file = await realpath(path).catch(() => "");
        if (!localNotebook(file) || !(await stat(file)).isFile()) throw new Error("Choose an existing local notebook file.");
        await assertAllowedReadPathResolved(file);
        const window = BrowserWindow.fromWebContents(event.sender);
        if (!window || session.lifetime.signal.aborted) throw new Error("Notebook closed.");
        const answer = await dialog.showMessageBox(window, {
          type: "warning", title: "Run notebook code?", message: "Trust this notebook to run Python code?",
          detail: file + "\n\nCells run locally with your account's access to files and programs. Allow only if you trust the code in this notebook.",
          buttons: ["Cancel", "Trust and run"], cancelId: 0, defaultId: 0, signal: session.lifetime.signal,
        });
        if (session.lifetime.signal.aborted || answer.response !== 1) throw new Error("Notebook execution was cancelled.");
        session.kernel = new NotebookKernel(dirname(file), () => close(id, session));
      }
      const start = performance.now();
      const result = await session.kernel.run(code);
      return { ...result, elapsedMs: performance.now() - start };
    } catch (error) {
      if (!session.kernel) close(id, session);
      throw error;
    } finally {
      session.busy = false;
    }
  });

  handle("notebook:stop", (event, request: NotebookSessionRequest) => {
    validate(request);
    const session = sessions.get(request.session);
    if (session?.owner === event.sender && session.path === request.path) close(request.session, session);
  });
}

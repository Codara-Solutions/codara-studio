// codara_catch_up_read (server.js): the calling agent reads its own notes in
// the Catch-up panel and what the user did with each (Got it, Explain more),
// before it repeats an ask or a report. Read only, and only the notes of the
// pane it runs in, never one the call names. The store lives in
// ../catch-up-ipc.ts, which provides the read at startup.

import type { CatchUpRead } from "@shared/catch-up-notes";
import type { PreviewToolTable } from "./types";

export type CatchUpReader = (paneId: string, sessionId: string | null) => CatchUpRead;

let reader: CatchUpReader | null = null;

export function provideCatchUpRead(next: CatchUpReader): void {
  reader = next;
}

const text = (params: Record<string, unknown>, key: string) => {
  const value = params[key];
  return typeof value === "string" && value ? value : null;
};

export const catchUpTools: PreviewToolTable = {
  // Scope "none": the handler finds the caller's pane itself, and drops
  // anything the call names.
  "catchUp.read": {
    scope: "none",
    run: async (params, _method, host) => {
      delete params.callerSessionId;
      const fromRun = text(params, "runId") !== null;
      if (!fromRun) await host.scopeToCaller(params);
      const paneId = fromRun ? null : text(params, "callerPaneId");
      if (!paneId) return { ok: false, note: "Only an agent in a Codara terminal pane has Catch-up notes." };
      if (!reader) return { ok: false, note: "The Catch-up panel is not ready yet." };
      return { ok: true, ...reader(paneId, text(params, "callerSessionId")) };
    },
  },
};

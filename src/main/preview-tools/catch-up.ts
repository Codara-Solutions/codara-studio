// Terminal agents may read their own notes and leave one short pin. The
// socket resolves the caller. No tool argument names the target session.

import type { CatchUpRead } from "@shared/catch-up-notes";
import { catchUpPinContent, type CatchUpPin } from "@shared/catch-up";
import type { PreviewToolTable } from "./types";

export type CatchUpReader = (paneId: string, sessionId: string | null) => CatchUpRead;

let reader: CatchUpReader | null = null;
type PinWriter = (paneId: string, workspaceId: string, runtime: string, sessionId: string | null, pin: Omit<CatchUpPin, "at" | "key"> | null) => Promise<boolean>;
let writer: PinWriter | null = null;

export function provideCatchUpPin(next: PinWriter): void {
  writer = next;
}

export function provideCatchUpRead(next: CatchUpReader): void {
  reader = next;
}

const text = (params: Record<string, unknown>, key: string) => {
  const value = params[key];
  return typeof value === "string" && value ? value : null;
};

export const catchUpTools: PreviewToolTable = {
  "catchUp.pin": {
    scope: "none",
    trustedRunsOnly: true,
    run: async (params, _method, host) => {
      const unavailable = { ok: false, note: "Catch-up is off or this session is unavailable." };
      if (params.runId || !Number.isSafeInteger(params.callerPid) || Number(params.callerPid) <= 0) return unavailable;
      const content = catchUpPinContent(params);
      if (!content && params.kind !== "clear") return { ok: false, note: "Use a kind and plain text up to 400 characters. Copy text can have up to 2048." };
      const caller: Record<string, unknown> = { callerPid: params.callerPid };
      await host.scopeToCaller(caller);
      const paneId = text(caller, "callerPaneId");
      const workspaceId = text(caller, "workspaceId");
      const runtime = paneId && host.paneRuntime?.(paneId);
      return paneId && workspaceId && runtime && await writer?.(paneId, workspaceId, runtime, text(caller, "callerSessionId"), content)
        ? { ok: true } : unavailable;
    },
  },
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

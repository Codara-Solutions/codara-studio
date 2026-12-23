// window.spark.guestSessions: past agent sessions of an SSH workspace, read on
// the guest (src/main/remote/guest-sessions.ts). Answers are never stored.

import { ipcRenderer } from "electron";
import type {
  GuestSessionPage,
  GuestSessionPreview,
  GuestSessionRef,
  GuestSessionResult,
} from "@shared/guest-sessions";

export const guestSessionsApi = {
  list: (workspaceId: string, query: string, offset: number): Promise<GuestSessionResult<GuestSessionPage>> =>
    ipcRenderer.invoke("guestSessions:list", workspaceId, query, offset),
  preview: (workspaceId: string, { agent, key }: GuestSessionRef): Promise<GuestSessionResult<GuestSessionPreview>> =>
    ipcRenderer.invoke("guestSessions:preview", workspaceId, { agent, key }),
  /** The single-use ticket a new pane hands to `pty.spawn` as `guestSession`. */
  resume: (workspaceId: string, { agent, key }: GuestSessionRef): Promise<GuestSessionResult<string>> =>
    ipcRenderer.invoke("guestSessions:resume", workspaceId, { agent, key }),
};

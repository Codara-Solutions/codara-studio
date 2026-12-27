// window.spark.chatHandoff: the terminal side of moving a session between
// Chat and Terminal (src/main/chat-engine/handoff.ts).

import { ipcRenderer } from "electron";

import type { ChatHandoffApi } from "@shared/chat-handoff";

export const chatHandoffApi: ChatHandoffApi = {
  releaseTerminal: (request) => ipcRenderer.invoke("chatHandoff:releaseTerminal", request),
  terminalOwner: (paneId, runtime) => ipcRenderer.invoke("chatHandoff:terminalOwner", paneId, runtime),
};

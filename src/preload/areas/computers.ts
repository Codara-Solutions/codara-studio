// window.spark.computers: the renderer side of src/main/computers/ipc.ts
// (chats of other computers, and who may see this one's).

import { ipcRenderer } from "electron";

import type { ChatEventEnvelope } from "@shared/chat-engine";
import type { ComputerChatTab, ComputersApi, ComputersState } from "@shared/computers";
import { subscribe } from "../subscribe";

const call = (method: string) => (...args: unknown[]) => ipcRenderer.invoke(`computers:${method}`, ...args);

export const computersApi: ComputersApi = {
  state: call("state"),
  onState: subscribe<ComputersState>("computers:state"),
  add: call("add"),
  remove: call("remove"),
  retry: call("retry"),
  call: call("call"),
  onChatEvent: subscribe<{ computerId: string; envelope: ChatEventEnvelope }>("computers:chatEvent"),
  setHost: call("setHost"),
  invite: call("invite"),
  cancelInvite: call("cancelInvite"),
  setAccess: call("setAccess"),
  removeGuest: call("removeGuest"),
  onOpenTab: subscribe<ComputerChatTab>("computers:openTab"),
};

// window.spark.chatEngine: the renderer side of src/main/chat-engine/ipc.ts
// (Chat that talks to agents through their own interfaces).

import { ipcRenderer } from "electron";

import type { ChatEngineApi, ChatEventEnvelope } from "@shared/chat-engine";
import { subscribe } from "../subscribe";

const call = (method: string) => (...args: unknown[]) => ipcRenderer.invoke(`chatEngine:${method}`, ...args);

export const chatEngineApi: ChatEngineApi = {
  open: call("open"),
  trustFolder: call("trustFolder"),
  snapshot: call("snapshot"),
  forPane: call("forPane"),
  earlier: call("earlier"),
  send: call("send"),
  dismiss: call("dismiss"),
  unqueue: call("unqueue"),
  editQueued: call("editQueued"),
  reorderQueue: call("reorderQueue"),
  stop: call("stop"),
  continueAtReset: call("continueAtReset"),
  cancelContinue: call("cancelContinue"),
  stopBackground: call("stopBackground"),
  respond: call("respond"),
  configure: call("configure"),
  compact: call("compact"),
  rewind: call("rewind"),
  fork: call("fork"),
  continueTargets: call("continueTargets"),
  continueWith: call("continueWith"),
  close: call("close"),
  onEvent: subscribe<ChatEventEnvelope>("chatEngine:event"),
};

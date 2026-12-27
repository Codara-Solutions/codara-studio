import { IS_WINDOWS } from "../../shortcuts/platform";
import { isRemotePath } from "@shared/remote";
import { structuredChatOn } from "../../lib/structuredChat";
import { rememberSessionChoice } from "./session-list-shared";

const KEY = "codara.sessions.launchView";
export type LaunchView = "chat" | "terminal";

// The picker may outlive the callbacks that opened it. Read the choice at
// launch time, and keep it in memory even if storage is unavailable.
let current: LaunchView | undefined;
const listeners = new Set<() => void>();

export function launchView(cwd?: string | null): LaunchView {
  // Reading Chat off a terminal does not work on Windows; the chat engine does.
  if ((IS_WINDOWS && !structuredChatOn()) || isRemotePath(cwd)) return "terminal";
  if (!current) {
    try {
      current = window.localStorage.getItem(KEY) === "terminal" ? "terminal" : "chat";
    } catch {
      current = "chat";
    }
  }
  return current;
}

export function setLaunchView(view: LaunchView): void {
  current = view;
  rememberSessionChoice(KEY, view);
  for (const listener of listeners) listener();
}

export function subscribeLaunchView(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

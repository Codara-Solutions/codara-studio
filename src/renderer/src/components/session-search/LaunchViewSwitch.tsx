import { useSyncExternalStore } from "react";
import { IS_WINDOWS } from "../../shortcuts/platform";
import { structuredChatOn, subscribeStructuredChat } from "../../lib/structuredChat";
import { launchView, setLaunchView, subscribeLaunchView } from "./launch-view";

export default function LaunchViewSwitch({ launcher = false }: { launcher?: boolean }) {
  const view = useSyncExternalStore(subscribeLaunchView, launchView);
  const structured = useSyncExternalStore(subscribeStructuredChat, structuredChatOn);
  if (IS_WINDOWS && !structured) return null;
  return (
    <div className="spark-segmented" role="group" aria-label="Open session in">
      {(["chat", "terminal"] as const).map((id) => (
        <button type="button" key={id} aria-pressed={id === view}
          aria-keyshortcuts={launcher ? (id === "chat" ? "ArrowLeft" : "ArrowRight") : undefined}
          title={id === "chat" ? "Open in Chat to message your agent" : "Open in Terminal to use the command line"}
          className={`spark-segmented-item${view === id ? " is-selected" : ""}`}
          onClick={() => setLaunchView(id)}>
          {launcher && (
            <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor"
              strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.4" aria-hidden>
              <path d={id === "chat" ? "M5 11.5 2 14V5q0-3 3-3h6q3 0 3 3v3.5q0 3-3 3Z" : "m2 3 5 5-5 5m6 0h6"} />
            </svg>
          )}
          {id === "chat" ? "Chat" : "Terminal"}
        </button>
      ))}
    </div>
  );
}

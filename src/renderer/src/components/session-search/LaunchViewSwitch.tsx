import { useSyncExternalStore } from "react";
import { IS_WINDOWS } from "../../shortcuts/platform";
import { launchView, setLaunchView, subscribeLaunchView } from "./launch-view";

export default function LaunchViewSwitch() {
  const view = useSyncExternalStore(subscribeLaunchView, launchView);
  if (IS_WINDOWS) return null;
  return (
    <div className="spark-segmented" role="group" aria-label="Open session in">
      {(["chat", "terminal"] as const).map((id) => (
        <button type="button" key={id} aria-pressed={id === view}
          className={`spark-segmented-item${view === id ? " is-selected" : ""}`}
          onClick={() => setLaunchView(id)}>
          {id === "chat" ? "Chat" : "Terminal"}
        </button>
      ))}
    </div>
  );
}

import { AGENT_HIBERNATION_PRESETS } from "@shared/agent-hibernation";
import { setAutoSleepMinutes, useAutoSleepMinutes } from "./browserTabs";

export default function BrowserSleepPicker() {
  const minutes = useAutoSleepMinutes();
  return (
    <div role="group" aria-label="Let idle browser tabs sleep after" className="spark-segmented is-wrap">
      {AGENT_HIBERNATION_PRESETS.map(({ value, label }) => (
        <button
          key={value}
          type="button"
          className={`spark-segmented-item${minutes === value ? " is-selected" : ""}`}
          aria-pressed={minutes === value}
          onClick={() => setAutoSleepMinutes(value)}
        >
          {label}
        </button>
      ))}
    </div>
  );
}

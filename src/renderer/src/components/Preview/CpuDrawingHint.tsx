import { useEffect, useState } from "react";

import { GPU_DRAWING_SETTING_TITLE } from "@shared/browser-cpu-hint";
import { CloseIcon } from "../icons";
import { PaneStrip } from "./PaneStrip";

// The line a browser tab shows once when its page keeps its process busy and
// Codara draws without the graphics card (src/main/browser/cpu-drawing-hint.ts
// decides). A page can be busy computing rather than drawing, so the line
// does not claim the cause; it says the graphics card may help. Switching needs a restart, so the button only takes the person to
// the setting; it never turns it on. Either button closes the line for good.

/** Tells main while this tab's page is on screen; true once main found it busy. */
export function useCpuDrawingHint(tabId: string | undefined, onScreen: boolean): [boolean, () => void] {
  const [shown, setShown] = useState(false);
  // Listens only while on screen: main sends the line only for a tab it samples.
  useEffect(() => {
    if (!tabId || !onScreen) return;
    const unsubscribe = window.spark.gpuDrawing.onTabHint((hint) => {
      if (hint?.tabId === tabId) setShown(true);
    });
    void window.spark.gpuDrawing.watchTab(tabId, true).catch(() => undefined);
    return () => {
      unsubscribe();
      void window.spark.gpuDrawing.watchTab(tabId, false).catch(() => undefined);
    };
  }, [onScreen, tabId]);
  const close = () => {
    setShown(false);
    void window.spark.preferences.set("browserCpuHintDismissed", true).catch(() => undefined);
  };
  return [shown, close];
}

export function CpuDrawingHint({ onClose }: { onClose: () => void }) {
  return (
    <PaneStrip
      eyebrow="Busy page"
      role="status"
      data-testid="cpu-drawing-hint"
      actions={
        <>
          <button
            type="button"
            className="spark-btn bp-strip__action"
            onClick={() => {
              window.dispatchEvent(
                new CustomEvent("spark:open-settings", {
                  detail: { section: "general", anchor: GPU_DRAWING_SETTING_TITLE },
                }),
              );
              onClose();
            }}
          >
            Open setting
          </button>
          <button
            type="button"
            className="spark-icon-btn"
            title="Dismiss"
            aria-label="Dismiss"
            onClick={onClose}
            style={{ ["--spark-icon-btn-size" as string]: "18px" }}
          >
            <CloseIcon size={11} />
          </button>
        </>
      }
    >
      Drawing with the graphics card may make it smoother.
    </PaneStrip>
  );
}

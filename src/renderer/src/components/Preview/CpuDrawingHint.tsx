import { useEffect, useState } from "react";

import { GPU_DRAWING_SETTING_TITLE } from "@shared/browser-cpu-hint";
import { CloseIcon } from "../icons";
import { PaneStrip } from "./PaneStrip";

// The line a browser tab shows once when its page is heavy to draw and Codara
// draws without the graphics card (src/main/browser/cpu-drawing-hint.ts
// decides). Switching needs a restart, so the button only takes the person to
// the setting; it never turns it on. Either button closes the line for good.

/** Tells main while this tab's page is on screen; true once main found it heavy. */
export function useCpuDrawingHint(tabId: string | undefined, onScreen: boolean): [boolean, () => void] {
  const [shown, setShown] = useState(false);
  useEffect(() => {
    if (!tabId) return;
    return window.spark.gpuDrawing.onTabHint((id) => {
      if (id === tabId) setShown(true);
    });
  }, [tabId]);
  useEffect(() => {
    if (!tabId || !onScreen) return;
    void window.spark.gpuDrawing.watchTab(tabId, true).catch(() => undefined);
    return () => void window.spark.gpuDrawing.watchTab(tabId, false).catch(() => undefined);
  }, [onScreen, tabId]);
  const close = () => {
    setShown(false);
    void window.spark.gpuDrawing.dismissTabHint().catch(() => undefined);
  };
  return [shown, close];
}

export function CpuDrawingHint({ onClose }: { onClose: () => void }) {
  return (
    <PaneStrip
      eyebrow="Slow drawing"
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
      This page is heavy to draw, and Codara draws without the graphics card. Turning it on makes pages like this
      smoother.
    </PaneStrip>
  );
}

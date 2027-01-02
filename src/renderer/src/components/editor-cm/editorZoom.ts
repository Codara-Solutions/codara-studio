import { useCallback, useEffect, useRef, type RefObject } from "react";
import { Compartment, type Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { isShown } from "../find/find-router";
import type { ViewerControlsStore } from "../viewer-bar/viewerControls";
import type { ViewerMemory } from "../viewerMemory";
import { registerZoomTarget } from "../zoom/zoom-router";
import { clampZoom, stepZoom, wheelPixels, wheelStep, type ZoomAction } from "../zoom/zoom-math";

// The code editor's text size: the zoom row and chip of its bar, and
// Ctrl+= / Ctrl+- / Ctrl+0 and Ctrl+wheel while the editor has focus (routed
// by zoom-router.ts, as for every viewer; with focus elsewhere the keys still
// zoom the window). 100% is the editor's 13 px. The level is saved on the
// tab (EditorTab.view.editorZoom), so it is back after a tab or workspace
// switch. It lives in refs and the tab's controls store, not in React state,
// so a step re-renders the bar and not the editor pane.

const EDITOR_ZOOM_MIN = 0.5;
const EDITOR_ZOOM_MAX = 3;

export const editorZoomCompartment = new Compartment();

/** The size the shared theme reads (extensions.ts: 13 px times this). */
function editorZoomExtension(zoom: number): Extension {
  return EditorView.editorAttributes.of({ style: `--codara-editor-zoom: ${zoom}` });
}

const IS_MAC = typeof navigator !== "undefined" && /Mac/.test(navigator.platform);

export interface EditorZoom {
  /** Gives a new editor view the tab's level. */
  attach: (view: EditorView) => void;
}

export function useEditorZoom({
  path,
  getView,
  hostRef,
  memory,
  store,
  enabled,
  onMove,
}: {
  path: string;
  getView: () => EditorView | null;
  /** The editor's host: focus inside it sends the zoom keys here. */
  hostRef: RefObject<HTMLElement>;
  memory: ViewerMemory;
  store: ViewerControlsStore;
  /** The editor is on screen in a tab that carries the viewer bar. */
  enabled: boolean;
  /** A zoom from the bar stops a saved-scroll restore still running. */
  onMove?: () => void;
}): EditorZoom {
  const level = useRef(1);
  const levelPath = useRef<string | null>(null);
  const latest = useRef({ path, enabled, onMove });
  latest.current = { path, enabled, onMove };
  const wheelCarry = useRef(0);

  // The saved level of the file on screen, read once per file.
  const current = useCallback(() => {
    if (levelPath.current !== latest.current.path) {
      levelPath.current = latest.current.path;
      const saved = memory.read()?.editorZoom;
      level.current = saved ? clampZoom(saved, EDITOR_ZOOM_MIN, EDITOR_ZOOM_MAX) : 1;
    }
    return level.current;
  }, [memory]);

  const show = useCallback(
    (view: EditorView | null, keepTop: boolean) => {
      if (!view) return;
      const effects = [editorZoomCompartment.reconfigure(editorZoomExtension(current()))];
      // The line at the top of the pane stays there; the text grows below it.
      const top = view.lineBlockAtHeight(view.scrollDOM.getBoundingClientRect().top - view.documentTop).from;
      view.dispatch({ effects: keepTop && top > 0 ? [...effects, EditorView.scrollIntoView(top, { y: "start", yMargin: 0 })] : effects });
    },
    [current],
  );

  const focus = useCallback(() => {
    const view = getView();
    if (view && !view.hasFocus) view.focus();
  }, [getView]);

  const applyRef = useRef<(action: ZoomAction) => void>(() => undefined);
  const publish = useCallback(() => {
    store.set({
      editorZoom: latest.current.enabled ? { level: current(), apply: (action) => applyRef.current(action), focus } : undefined,
    });
  }, [store, current, focus]);

  const zoomTo = useCallback(
    (next: number) => {
      const clamped = clampZoom(next, EDITOR_ZOOM_MIN, EDITOR_ZOOM_MAX);
      if (Math.abs(clamped - current()) < 1e-4) return;
      level.current = clamped;
      latest.current.onMove?.();
      show(getView(), true);
      memory.save({ editorZoom: clamped });
      publish();
    },
    [current, show, getView, memory, publish],
  );

  const apply = useCallback(
    (action: ZoomAction) => {
      wheelCarry.current = 0;
      if (typeof action === "number") zoomTo(action);
      else if (action === "reset") zoomTo(1);
      else zoomTo(stepZoom(current(), action === "in" ? 1 : -1, EDITOR_ZOOM_MIN, EDITOR_ZOOM_MAX));
    },
    [zoomTo, current],
  );
  applyRef.current = apply;

  // Another file in the same tab (a reused preview tab) comes with its own level.
  useEffect(() => {
    show(getView(), false);
    publish();
  }, [path, enabled, show, getView, publish]);
  useEffect(() => () => store.set({ editorZoom: undefined }), [store]);

  useEffect(
    () =>
      registerZoomTarget({
        root: () => hostRef.current,
        eligible: () => latest.current.enabled && isShown(hostRef.current),
        zoom: (action) => applyRef.current(action),
      }),
    [hostRef],
  );

  // One step per wheel notch, as the PDF does: each level lays the text out again.
  useEffect(() => {
    const host = hostRef.current;
    if (!enabled || !host) return;
    const onWheel = (event: WheelEvent) => {
      if (!(event.ctrlKey || (IS_MAC && event.metaKey))) return;
      event.preventDefault();
      const step = wheelStep(wheelCarry.current, wheelPixels(event.deltaY, event.deltaMode), current(), EDITOR_ZOOM_MIN, EDITOR_ZOOM_MAX);
      wheelCarry.current = step.carry;
      if (step.next !== null) zoomTo(step.next);
    };
    host.addEventListener("wheel", onWheel, { passive: false });
    return () => host.removeEventListener("wheel", onWheel);
  }, [enabled, hostRef, current, zoomTo]);

  const attach = useCallback((view: EditorView) => show(view, false), [show]);
  return { attach };
}

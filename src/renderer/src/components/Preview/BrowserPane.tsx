import {
  forwardRef,
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
  type RefObject,
} from "react";
import { openFindIn } from "../find/find-router";
import type { ViewerZoomHandle } from "../viewer-bar/viewerControls";
import type { ZoomAction } from "../zoom/zoom-math";
import { isFreshPartition } from "@shared/browser-partition";
import { normalizeBrowserDefaultZoom, normalizeBrowserZoomScope } from "@shared/browser-zoom";
import { usePreferences } from "../../preferences/usePreferences";
import { openingLevel } from "./site-zoom";
import { captureFrameDataUrl, holdPreviewCapturePaint, withPreviewCapturePaint } from "./capturePaint";
import AgentPresence from "./agent-presence/AgentPresence";
import PageDialogOverlay from "./PageDialogOverlay";
import AddressBar, { type AddressBarHandle } from "./AddressBar";
import CaptureActions from "./capture/CaptureActions";
import ResponsiveView from "./capture/ResponsiveView";
import PointPicker, { type PickedElement } from "./point/PointPicker";
import PointComposer from "./point/PointComposer";
import CommentOverlay from "./point/CommentOverlay";
import type { RunInPage } from "./point/pageScripts";
import "./point/point.css";
import { GlobeIcon } from "../icons";
import { MoonIcon } from "../Terminal/AgentSleepControls";
import { browserFullScreen, setBrowserFullScreen, stepBrowserFullScreen, useBrowserFullScreen } from "./fullScreen";
import {
  forgetBrowserTab,
  isTabAsleep,
  noteBrowserTab,
  noteTabPage,
  noteTabReady,
  noteTabVisible,
  setTabSnapshot,
  takeWakeUrl,
  useBrowserTab,
  wakeTab,
} from "./tabs-memory/browserTabs";
import type { PointInspection } from "@shared/point-format";
import type { PreviewTabView } from "../../tabs/types";
import { formatTabReference } from "@shared/point-format";
import { useOptionalSelectionRouting } from "../../routing/SelectionRoutingContext";

// BrowserPane wraps Electron's <webview> tag for preview tabs. We use
// <webview> over <iframe> because it sidesteps X-Frame-Options/CSP and
// gives us first-class Chromium controls — back/forward, reload, devtools,
// capturePage — that the agent can drive without a third-party headless
// browser.
//
// Caveats worth knowing about:
//   - <webview> is technically deprecated but still shipping; Electron
//     keeps the tag enabled when `webviewTag: true` is set on the main
//     BrowserWindow's webPreferences (we set it in src/main/index.ts).
//   - Methods like `loadURL`, `goBack`, `getURL` are only available after
//     `dom-ready`. We track readiness in state and gate the imperative
//     handle accordingly.
//   - The webview does not forward our React onClick events; navigation
//     state changes arrive via `did-navigate` / `did-navigate-in-page`,
//     which we listen for to update the address bar.

// Minimal typing for the bits of <webview> we touch. Electron's TS types
// for the tag aren't exported by default in the renderer.
type CapturedImage = {
  toDataURL: () => string;
  getSize: () => { width: number; height: number };
};

type WebviewMethods = {
  loadURL: (url: string) => Promise<void>;
  reload: () => void;
  reloadIgnoringCache: () => void;
  goBack: () => void;
  goForward: () => void;
  canGoBack: () => boolean;
  canGoForward: () => boolean;
  getURL: () => string;
  getTitle: () => string;
  openDevTools: () => void;
  closeDevTools: () => void;
  send: (channel: string, ...args: unknown[]) => void;
  capturePage: () => Promise<CapturedImage>;
  executeJavaScript: (code: string, userGesture?: boolean) => Promise<unknown>;
  getWebContentsId: () => number;
};

type WebviewElement = HTMLElement &
  Partial<WebviewMethods> & {
    src: string;
    // Electron's <webview> dispatches DOM-style single-arg events
    // (dom-ready, did-navigate, did-fail-load, …). The local override is
    // here only to keep call sites terse — the rest of the tag's API is
    // covered by HTMLElement.
    addEventListener: (
      type: string,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      listener: (...args: any[]) => void,
    ) => void;
    removeEventListener: (
      type: string,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      listener: (...args: any[]) => void,
    ) => void;
  };

/**
 * How a loadURL ended: "loaded" at the new page's dom-ready, a same-page move
 * or a load that ended without a page (a 204, a download, a failure);
 * "committed" when the page arrived but is still loading after
 * LOAD_AFTER_COMMIT_MS; "timeout" when nothing came back within LOAD_TIMEOUT_MS.
 */
export type LoadOutcome = "loaded" | "committed" | "timeout";
const LOAD_TIMEOUT_MS = 15_000;
const LOAD_AFTER_COMMIT_MS = 5_000;

export interface BrowserPaneHandle {
  // `ignoreCache: true` calls Chromium's `reloadIgnoringCache` (hard reload).
  // Default is the normal cache-respecting reload — existing callers stay
  // unchanged.
  reload: (opts?: { ignoreCache?: boolean }) => void;
  goBack: () => void;
  goForward: () => void;
  /** Settles at the new page's dom-ready, a same-page move or a failure, not at its full load. */
  loadURL: (url: string) => Promise<LoadOutcome>;
  getURL: () => string;
  getTitle: () => string;
  openDevTools: () => void;
  focusAddressBar: () => void;
  focusContent: () => void;
  // Surface area used by the spark-preview MCP bridge. None of these throw
  // when the webview isn't yet dom-ready — they reject with a descriptive
  // error the bridge can forward to the calling sub-agent.
  isReady: () => boolean;
  executeJavaScript: (code: string) => Promise<unknown>;
  capturePngDataUrl: () => Promise<string>;
  // Keeps a background guest rendering frames until release runs, for
  // measurements that need paints (Core Web Vitals, INP).
  holdPaint: () => { background: boolean; release: () => void };
  // The guest webContents id, used by the main-side computer-use executor to
  // drive trusted input against this exact <webview>. Null until dom-ready.
  getWebContentsId: () => number | null;
  // Resize the webview element (and therefore the guest viewport) to explicit
  // CSS pixels. Returns the applied size.
  resizeViewport: (width: number, height: number) => { width: number; height: number };
}

interface Props {
  /**
   * The id agents pass as tabId. Page dialogs open over this tab, picks and
   * comments name it, and a recording started from the toolbar is named
   * after it.
   */
  tabId?: string;
  url: string;
  // A logged-out tab's own temporary partition; fixed for the webview's life.
  partition?: string;
  visible: boolean;
  onUrlChange: (url: string) => void;
  // Fires once the guest is dom-ready and its webContents id is known, so the
  // host can announce the tab to main (wiring console capture early).
  onReady?: (webContentsId: number) => void;
  // Where a recording or pick details started from this pane are saved.
  workspaceId?: string | null;
  // The view saved with the tab, applied when the pane mounts (a restart).
  savedZoom?: number;
  savedResponsive?: boolean;
  // A change of the page zoom or the device view, saved with the tab.
  onViewChange?: (view: PreviewTabView) => void;
}

type PointMode = "pick" | "compose" | "comment";

const BrowserPageFind = lazy(() => import("./BrowserPageFind"));
const BrowserPageZoom = lazy(() => import("./BrowserPageZoom"));

const BrowserPane = forwardRef<BrowserPaneHandle, Props>(function BrowserPane(
  {
    tabId,
    url,
    partition,
    visible,
    onUrlChange,
    onReady,
    workspaceId = null,
    savedZoom,
    savedResponsive = false,
    onViewChange,
  },
  ref,
) {
  const paneRef = useRef<HTMLDivElement | null>(null);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const webviewRef = useRef<WebviewElement | null>(null);
  const addressRef = useRef<AddressBarHandle | null>(null);
  const [domReady, setDomReady] = useState(false);
  const [canGoBack, setCanGoBack] = useState(false);
  const [canGoForward, setCanGoForward] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [currentUrl, setCurrentUrl] = useState(url);
  const [responsive, setResponsive] = useState(savedResponsive);
  const [pointMode, setPointMode] = useState<PointMode | null>(null);
  const [picked, setPicked] = useState<PickedElement[]>([]);
  const [inspection, setInspection] = useState<PointInspection | null>(null);
  const [inspectError, setInspectError] = useState<string | null>(null);
  const [inspectLoading, setInspectLoading] = useState(false);
  const [pointNotice, setPointNotice] = useState<string | null>(null);
  const [hostSize, setHostSize] = useState({ width: 0, height: 0 });
  const routing = useOptionalSelectionRouting();
  const tabRecord = useBrowserTab(tabId);
  const asleep = Boolean(tabRecord?.asleep);
  const fullScreen = useBrowserFullScreen(tabId);

  // `domReady` mirrored into a ref so the navigation effect below can gate
  // on it without taking it as a dependency (which would re-run that effect
  // every time readiness flips). Listeners read the ref; the state copy
  // exists only to drive the loading-overlay render.
  const domReadyRef = useRef(false);
  // Electron logs a main-process GUEST_VIEW_MANAGER_CALL error before a
  // renderer-side try/catch can translate calls made against a detached or
  // exited guest. Resolve the current element through one fail-closed guard so
  // every imperative method avoids issuing that doomed IPC in the first place.
  const getLiveWebview = useCallback((): WebviewElement | null => {
    const host = containerRef.current;
    const webview = webviewRef.current;
    if (
      !host ||
      !webview ||
      !domReadyRef.current ||
      !webview.isConnected ||
      !host.contains(webview)
    ) {
      return null;
    }
    return webview;
  }, []);
  // `onUrlChange` is a fresh closure on every parent render. We funnel it
  // through a ref so the create-once effect doesn't list it as a dependency
  // (and therefore doesn't tear down + rebuild the webview when the parent
  // re-renders for unrelated reasons).
  const onUrlChangeRef = useRef(onUrlChange);
  useEffect(() => {
    onUrlChangeRef.current = onUrlChange;
  }, [onUrlChange]);
  const onReadyRef = useRef(onReady);
  useEffect(() => {
    onReadyRef.current = onReady;
  }, [onReady]);
  const onViewChangeRef = useRef(onViewChange);
  onViewChangeRef.current = onViewChange;
  const saveZoom = useCallback((zoom: number) => onViewChangeRef.current?.({ zoom }), []);
  // The page's zoom as BrowserPageZoom hands it up, for the chip and the
  // View menu: while the tab has an address, ready page or not, so the bar
  // does not shift as the page loads.
  const [pageZoom, setPageZoom] = useState<{ level: number; apply: (action: ZoomAction) => void } | null>(null);
  const focusPage = useCallback(() => {
    try {
      webviewRef.current?.focus();
    } catch {
      /* not attached */
    }
  }, []);
  const hasUrl = Boolean(url);
  // Settings, Browser: the level a new tab opens at and a reset goes to, and
  // whether a zoom belongs to the tab or to the page's site.
  const { preferences, hydrated: preferencesReady } = usePreferences();
  const defaultZoom = normalizeBrowserDefaultZoom(preferences.browserDefaultZoom);
  const zoomScope = normalizeBrowserZoomScope(preferences.browserZoomScope);
  // A tab keeps the level it opened at when the default changes later: a tab
  // with none saved (new, or from before the setting) saves it once.
  const openingSaved = useRef(false);
  useEffect(() => {
    if (openingSaved.current || !preferencesReady || !hasUrl) return;
    openingSaved.current = true;
    if (savedZoom === undefined) saveZoom(defaultZoom);
  }, [preferencesReady, hasUrl, savedZoom, defaultZoom, saveZoom]);
  // Steps taken on the chip or the menu before BrowserPageZoom has loaded (a
  // separate chunk, which a busy machine can hold for a second): run once it
  // hands its level up, in order, so no click is lost.
  const waitingZoom = useRef<ZoomAction[]>([]);
  const zoomHandle = useMemo<ViewerZoomHandle | null>(() => {
    if (pageZoom) return { ...pageZoom, focus: focusPage, resetTo: defaultZoom };
    // BrowserPageZoom is still loading: the level it starts at.
    if (!hasUrl) return null;
    return {
      level: openingLevel(savedZoom, defaultZoom),
      apply: (action) => void waitingZoom.current.push(action),
      focus: focusPage,
      resetTo: defaultZoom,
    };
  }, [pageZoom, focusPage, hasUrl, savedZoom, defaultZoom]);
  useEffect(() => {
    if (!hasUrl) waitingZoom.current = [];
    if (!pageZoom) return;
    for (const action of waitingZoom.current.splice(0)) pageZoom.apply(action);
  }, [pageZoom, hasUrl]);
  const savedResponsiveRef = useRef(savedResponsive);
  useEffect(() => {
    if (savedResponsiveRef.current === responsive) return;
    savedResponsiveRef.current = responsive;
    onViewChangeRef.current?.({ responsive });
  }, [responsive]);

  // The latest url prop, readable from the create-once listeners (which are
  // attached before any navigation and would otherwise capture the initial
  // url forever).
  const urlRef = useRef(url);
  useEffect(() => {
    urlRef.current = url;
  }, [url]);
  // The url prop the webview was last created at or sent to (the url effect).
  const appliedUrlRef = useRef<string | null>(null);
  const tabIdRef = useRef(tabId);
  tabIdRef.current = tabId;

  // Cache the inspector preload's file:// URL once at mount and feed it into
  // the webview's `preload` attribute. The path lives on disk under
  // out/preload/inspector-preload.js (electron-vite emits both preload
  // bundles via the same config). Without this the inspect button is inert.
  const [inspectorPreloadUrl, setInspectorPreloadUrl] = useState<string | null>(null);
  useEffect(() => {
    let cancelled = false;
    window.spark.app
      .inspectorPreloadUrl()
      .then((value) => {
        if (!cancelled) setInspectorPreloadUrl(value);
      })
      .catch(() => {
        if (!cancelled) setInspectorPreloadUrl(null);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  // ── Create the <webview> (once) + attach listeners. The element itself
  // is built imperatively rather than via JSX to dodge React's "Unknown
  // HTML tag" warning, and is created at most once per host — it survives
  // url-value changes and visibility toggles. Listeners, by contrast, are
  // attached on each effect run and removed in cleanup so they never leak.
  //
  // The only dependency is `hasUrl` (url *presence*, not value): the effect
  // must NOT re-run on every url change or unrelated parent re-render —
  // navigation and readiness are handled by the separate effects below.
  // Reacting to the empty -> non-empty flip lets a pane that mounted with
  // no url still get its webview created when one finally arrives (hasUrl).
  // Wait for the inspector preload URL to resolve before creating the
  // webview. The IPC roundtrip is sub-millisecond after main is ready, and
  // gating here means we never end up with a webview that silently lacks
  // its inspector preload because the URL arrived after creation.
  const preloadReady = inspectorPreloadUrl !== null;
  useEffect(() => {
    if (!preloadReady || asleep) return;
    const host = containerRef.current;
    if (!host) return;
    if (!urlRef.current) return; // empty url -> empty state, do not create the element

    // Reuse the existing element if it's still attached to *this* host. If
    // React unmounted+remounted us (StrictMode dev cycle, or tab close+
    // reopen), the old webview is now an orphan node — calling methods on
    // it throws "WebView must be attached to the DOM" before it has a
    // chance to fire dom-ready. Detect that and recreate.
    let webview = webviewRef.current;
    const orphaned = !!webview && !host.contains(webview);
    if (orphaned) {
      webviewRef.current = null;
      webview = null;
      domReadyRef.current = false;
      setDomReady(false);
    }

    if (!webview) {
      // Taken only when a new page is made: a tab woken before its old page
      // was removed keeps that page, and the agent's navigate loads the URL.
      const wakeUrl = tabIdRef.current ? takeWakeUrl(tabIdRef.current) : null;
      // The tab's url follows at once, or a later run of this effect or the
      // url effect below would load the old page back.
      if (wakeUrl) {
        urlRef.current = wakeUrl;
        onUrlChangeRef.current(wakeUrl);
      }
      const initialUrl = wakeUrl ?? urlRef.current;
      if (!initialUrl) return; // empty url -> empty state, do not create the element
      webview = document.createElement("webview") as WebviewElement;
      // Sandboxed safety: keep contextIsolation on for the embedded site.
      // backgroundThrottling=no keeps timers, animations, and websocket
      // heartbeats running at full speed when the preview tab is hidden
      // behind another Codara tab — without this, dev servers (Vite, webpack)
      // drop their HMR socket on Chromium's throttle and trigger a refresh
      // when the user comes back.
      // transparent=no: the page paints its own canvas, as in a browser: dark
      // when its root asks for the dark scheme (Chromium's text, JSON and XML
      // viewers do). A see-through guest showed that light text on the pane's
      // white, and a page under a sandbox policy runs no script that could
      // tell the pane which colour to paint instead.
      webview.setAttribute(
        "webpreferences",
        "contextIsolation=yes,backgroundThrottling=no,transparent=no",
      );
      webview.setAttribute("allowpopups", "true");
      // Must be set before the first navigation; Electron ignores a later
      // change. Any other name could be a `persist:` one that writes to disk.
      if (isFreshPartition(partition)) webview.setAttribute("partition", partition);
      // The inspector preload runs inside the embedded page's renderer to
      // capture element picks and report back via `ipcRenderer.sendToHost`.
      // It listens silently until the host sends `spark:inspector:toggle`,
      // so attaching it unconditionally is safe.
      if (inspectorPreloadUrl) {
        webview.setAttribute("preload", inspectorPreloadUrl);
      }
      webview.style.width = "100%";
      webview.style.height = "100%";
      webview.style.border = "0";
      webview.style.background = "white";
      webview.src = initialUrl;
      appliedUrlRef.current = initialUrl;
      host.appendChild(webview);
      webviewRef.current = webview;
    }

    const wv = webview;
    const onDomReady = () => {
      if (
        webviewRef.current !== wv ||
        !wv.isConnected ||
        !host.contains(wv)
      ) {
        return;
      }
      domReadyRef.current = true;
      if (tabIdRef.current) noteTabReady(tabIdRef.current);
      setDomReady(true);
      setCanGoBack(wv.canGoBack?.() ?? false);
      setCanGoForward(wv.canGoForward?.() ?? false);
      try {
        setCurrentUrl(wv.getURL?.() ?? urlRef.current);
      } catch {
        setCurrentUrl(urlRef.current);
      }
      setError(null);
      // Announce the guest webContents id so main can wire computer-use console
      // capture from first paint. Best-effort; fires again on every full load.
      try {
        const wcId = wv.getWebContentsId?.();
        if (typeof wcId === "number") onReadyRef.current?.(wcId);
      } catch {
        /* getWebContentsId throws before attach — ignore */
      }
    };
    const onDidNavigate = (e: { url: string }) => {
      setCurrentUrl(e.url);
      setCanGoBack(wv.canGoBack?.() ?? false);
      setCanGoForward(wv.canGoForward?.() ?? false);
      setError(null);
      if (e.url) onUrlChangeRef.current(e.url);
      if (tabIdRef.current && e.url) noteTabPage(tabIdRef.current, { url: e.url });
    };
    const onTitle = (e: { title?: string }) => {
      if (tabIdRef.current) noteTabPage(tabIdRef.current, { title: e.title ?? "" });
    };
    const onDidNavigateInPage = (e: { url: string; isMainFrame: boolean }) => {
      if (!e.isMainFrame) return;
      setCurrentUrl(e.url);
      setCanGoBack(wv.canGoBack?.() ?? false);
      setCanGoForward(wv.canGoForward?.() ?? false);
      // Persist main-frame in-page (SPA / pushState) navigations too, so a
      // reload or tab restore returns to where the user actually was rather
      // than the original entry URL.
      if (e.url) onUrlChangeRef.current(e.url);
    };
    const onDidFailLoad = (e: {
      errorCode: number;
      errorDescription: string;
      validatedURL: string;
      isMainFrame: boolean;
    }) => {
      if (!e.isMainFrame) return;
      // -3 ABORTED is fired when the user navigates before the previous
      // load finishes — not actually an error.
      if (e.errorCode === -3) return;
      setError(`${e.errorDescription} (${e.errorCode})`);
    };
    const onRenderProcessGone = (e: {
      details?: { reason?: string; exitCode?: number };
    }) => {
      if (webviewRef.current !== wv) return;
      domReadyRef.current = false;
      setDomReady(false);
      setCanGoBack(false);
      setCanGoForward(false);
      setPointMode(null);
      const reason = e.details?.reason?.trim();
      setError(
        reason
          ? `Preview renderer exited (${reason})`
          : "Preview renderer exited",
      );
    };

    // Host-shortcut forwarding for keystrokes while focus is inside the
    // <webview> lives in main + preload (search for `before-input-event`).
    // The webview tag does NOT emit that event itself, so a listener here
    // would be dead — the main process observes it on the guest's
    // webContents and pushes a synthetic KeyboardEvent up through the
    // preload onto `window`.

    wv.addEventListener("dom-ready", onDomReady);
    wv.addEventListener("did-navigate", onDidNavigate);
    wv.addEventListener("did-navigate-in-page", onDidNavigateInPage);
    wv.addEventListener("did-fail-load", onDidFailLoad);
    wv.addEventListener("render-process-gone", onRenderProcessGone);
    wv.addEventListener("page-title-updated", onTitle);

    return () => {
      // Detach our listeners; intentionally do NOT remove the webview
      // element itself. We want it to survive visibility toggles — the
      // element is dropped when the host div unmounts with the component.
      wv.removeEventListener("dom-ready", onDomReady);
      wv.removeEventListener("did-navigate", onDidNavigate);
      wv.removeEventListener("did-navigate-in-page", onDidNavigateInPage);
      wv.removeEventListener("did-fail-load", onDidFailLoad);
      wv.removeEventListener("render-process-gone", onRenderProcessGone);
      wv.removeEventListener("page-title-updated", onTitle);
    };
  }, [hasUrl, preloadReady, inspectorPreloadUrl, asleep]);

  // ── Navigate when the parent's `url` prop changes. Kept separate from
  // the create-once effect so readiness (tracked via domReadyRef, not a
  // dependency) doesn't retrigger element creation. Calling getURL /
  // loadURL before dom-ready throws and crashes the renderer, so we bail
  // until the ref says the webview is attached.
  useEffect(() => {
    if (!url) return;
    const webview = getLiveWebview();
    if (!webview) return; // not created yet — src attribute carries the initial url
    // Only a url prop that changed since it was last applied. This also runs
    // when dom-ready flips, and an agent's loadURL made right after a page
    // became ready (a woken tab) must not be pulled back to the prop.
    if (appliedUrlRef.current === url) return;
    appliedUrlRef.current = url;
    try {
      const live = webview.getURL?.() ?? "";
      if (live && live !== url) {
        webview.loadURL?.(url);
      }
    } catch {
      // Webview detached between checks (very rare); fall back to src.
      webview.src = url;
    }
  }, [url, domReady, getLiveWebview]);

  // Page scripts for the picker and comments. Failures stay inside the page
  // and come back as a value: a rejected executeJavaScript logs a main-process
  // stack per call, and the picker calls on every pointer move.
  const runInPage = useCallback<RunInPage>(
    async (code) => {
      const wv = getLiveWebview();
      if (!wv?.executeJavaScript) throw new Error("The page is still loading.");
      const wrapped = `(async () => { try { return { ok: true, value: await (${code}\n) }; } catch (err) { return { ok: false, error: String((err && err.message) || err) }; } })()`;
      const outcome = (await wv.executeJavaScript(wrapped, false)) as { ok: boolean; value?: unknown; error?: string } | null;
      if (!outcome?.ok) throw new Error(outcome?.error ?? "The page did not answer.");
      return outcome.value;
    },
    [getLiveWebview],
  );

  const capturePage = useCallback(async (): Promise<string> => {
    const wv = getLiveWebview();
    if (!wv || !wv.capturePage) throw new Error("preview tab is not ready");
    const capture = wv.capturePage.bind(wv);
    return withPreviewCapturePaint(wv, () => captureFrameDataUrl(capture));
  }, [getLiveWebview]);

  const startPointing = useCallback(
    (mode: "pick" | "comment") => {
      if (!getLiveWebview()) return;
      // Picking and commenting work on the main page, which the responsive
      // view hides under frames laid out at other sizes.
      setResponsive(false);
      setPointNotice(null);
      setPointMode((current) => {
        if (current === mode || (mode === "pick" && current === "compose")) return null;
        if (mode === "pick") {
          setPicked([]);
          setInspection(null);
          setInspectError(null);
        }
        return mode;
      });
    },
    [getLiveWebview],
  );

  const stopPointing = useCallback(() => {
    setPointMode(null);
    setPicked([]);
    setInspection(null);
    setInspectError(null);
  }, []);

  // A finished pick is described by main (styles, rules, source files,
  // crops) through the same inspection the agent tool uses.
  const inspectPicked = useCallback(
    async (selection: PickedElement[]) => {
      if (!selection.length) return;
      setPointMode("compose");
      if (!tabId || !workspaceId) {
        setInspectError("This browser tab is not in an open workspace.");
        return;
      }
      setInspectLoading(true);
      setInspectError(null);
      try {
        const result = await window.spark.point.inspect({ workspaceId, tabId, selectors: selection.map((item) => item.ref), crops: "data" });
        setInspection(result);
      } catch (err) {
        setInspectError(err instanceof Error ? err.message : String(err));
      } finally {
        setInspectLoading(false);
      }
    },
    [tabId, workspaceId],
  );

  const removePicked = useCallback((ref: string) => {
    setPicked((list) => list.filter((item) => item.ref !== ref));
    setInspection((current) => current ? { ...current, elements: current.elements.filter((element) => element.ref !== ref) } : current);
  }, []);

  const finishPointing = useCallback((outcome: { message: string }) => {
    stopPointing();
    setPointNotice(outcome.message);
  }, [stopPointing]);

  useEffect(() => {
    if (!pointNotice) return;
    const timer = setTimeout(() => setPointNotice(null), 3200);
    return () => clearTimeout(timer);
  }, [pointNotice]);

  // The Mod+Shift+E / Mod+Shift+X shortcuts name the tab they are for.
  useEffect(() => {
    if (!tabId) return;
    const onPoint = (event: Event) => {
      const detail = (event as CustomEvent<{ tabId?: string; mode?: "pick" | "comment" }>).detail;
      if (detail?.tabId === tabId && (detail.mode === "pick" || detail.mode === "comment")) startPointing(detail.mode);
    };
    window.addEventListener("spark:browser-point", onPoint);
    return () => window.removeEventListener("spark:browser-point", onPoint);
  }, [startPointing, tabId]);

  useEffect(() => {
    if (!visible && pointMode) stopPointing();
  }, [pointMode, stopPointing, visible]);

  useEffect(() => {
    const host = containerRef.current;
    if (!host) return;
    const measure = () => setHostSize({ width: host.clientWidth, height: host.clientHeight });
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(host);
    return () => observer.disconnect();
  }, []);

  const copyTabReference = useCallback(
    async (detail: "id" | "full") => {
      if (!tabId) return;
      let title = "";
      try {
        title = getLiveWebview()?.getTitle?.() ?? "";
      } catch {
        /* not dom-ready */
      }
      const text = detail === "id"
        ? tabId
        : formatTabReference({ tabId, url: currentUrl || urlRef.current, title, session: routing?.tabSession(tabId) ?? null });
      await window.spark.clipboard.writeText(text);
      setPointNotice(detail === "id" ? `Copied ${tabId}` : `Copied ${tabId} with its URL and session`);
    },
    [currentUrl, getLiveWebview, routing, tabId],
  );

  // The tabs and memory view knows every tab, whether it is on screen and,
  // through these, when it was last seen.
  const isolated = isFreshPartition(partition);
  useEffect(() => {
    if (!tabId) return;
    noteBrowserTab(tabId, { workspaceId, url: urlRef.current, isolated });
  }, [isolated, tabId, workspaceId]);
  useEffect(() => {
    if (!tabId) return;
    return () => forgetBrowserTab(tabId);
  }, [tabId]);
  useEffect(() => {
    if (tabId) noteTabVisible(tabId, visible);
  }, [tabId, visible]);

  // A sleeping tab loads again as soon as it is on screen, as a discarded
  // tab does in a browser.
  useEffect(() => {
    if (tabId && visible && asleep) wakeTab(tabId);
  }, [asleep, tabId, visible]);

  // Going to sleep: keep a small picture of the page, then remove the
  // webview, which ends its renderer process. Waking re-creates it (the
  // create effect above) at the tab's current URL.
  useEffect(() => {
    if (!asleep || !tabId) return;
    const wv = webviewRef.current;
    if (!wv) return;
    let cancelled = false;
    void (async () => {
      // Removing the webview while capturePage still runs on it fails in
      // the guest view manager; the capture has its own time limit.
      const picture = await capturePage().then(shrinkSnapshot).catch(() => null);
      if (cancelled || !isTabAsleep(tabId)) return;
      if (picture) setTabSnapshot(tabId, picture);
      if (webviewRef.current === wv) webviewRef.current = null;
      domReadyRef.current = false;
      setDomReady(false);
      setCanGoBack(false);
      setCanGoForward(false);
      setPointMode(null);
      setResponsive(false);
      wv.remove();
    })();
    return () => {
      cancelled = true;
    };
  }, [asleep, capturePage, tabId]);

  // Full screen. Esc leaves (a page's own use of Esc does not stop it), F11
  // steps to the whole display and back; a tab that leaves the screen leaves
  // full screen too.
  const fullScreenOn = fullScreen !== "off";
  useEffect(() => {
    if (!fullScreenOn || !tabId) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      if (event.ctrlKey || event.altKey || event.metaKey || event.shiftKey) return;
      setBrowserFullScreen(tabId, "off");
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [fullScreenOn, tabId]);
  useEffect(() => {
    if (!tabId || visible) return;
    if (fullScreenOn) setBrowserFullScreen(tabId, "off");
  }, [fullScreenOn, tabId, visible]);
  useEffect(() => {
    if (!tabId) return;
    return () => {
      if (browserFullScreen().tabId === tabId) setBrowserFullScreen(tabId, "off");
    };
  }, [tabId]);

  // F11 and F12 from the shortcut table name the tab they are for.
  useEffect(() => {
    if (!tabId) return;
    const onAction = (event: Event) => {
      const detail = (event as CustomEvent<{ tabId?: string; action?: string }>).detail;
      if (detail?.tabId !== tabId) return;
      if (detail.action === "fullScreen") stepBrowserFullScreen(tabId, "F11");
      if (detail.action === "devTools") {
        try {
          getLiveWebview()?.openDevTools?.();
        } catch {
          /* not dom-ready */
        }
      }
    };
    window.addEventListener("spark:browser-action", onAction);
    return () => window.removeEventListener("spark:browser-action", onAction);
  }, [getLiveWebview, tabId]);

  useImperativeHandle(
    ref,
    (): BrowserPaneHandle => ({
      reload: (opts) => {
        try {
          const wv = getLiveWebview();
          if (!wv) return;
          if (opts?.ignoreCache && wv.reloadIgnoringCache) {
            wv.reloadIgnoringCache();
          } else {
            wv.reload?.();
          }
        } catch {
          /* webview not yet dom-ready */
        }
      },
      goBack: () => {
        try {
          getLiveWebview()?.goBack?.();
        } catch {
          /* webview not yet dom-ready */
        }
      },
      goForward: () => {
        try {
          getLiveWebview()?.goForward?.();
        } catch {
          /* webview not yet dom-ready */
        }
      },
      loadURL: async (next: string) => {
        const deadline = Date.now() + LOAD_TIMEOUT_MS;
        const live = async () => {
          for (;;) {
            const wv = getLiveWebview();
            if (wv || Date.now() >= deadline) return wv;
            await new Promise((resolve) => setTimeout(resolve, 50));
          }
        };
        // A tab with no ready page takes no loadURL, and returning would drop
        // the URL. An empty tab opens at it, as its address bar does; a page
        // still loading (a tab woken on a slow dev server) is waited for.
        const tabAsleep = tabIdRef.current ? isTabAsleep(tabIdRef.current) : false;
        if (!getLiveWebview() && !webviewRef.current && !tabAsleep) {
          urlRef.current = next;
          onUrlChangeRef.current(next);
          return (await live()) ? "loaded" : "timeout";
        }
        const wv = await live();
        if (!wv) return "timeout";
        return new Promise<LoadOutcome>((resolve) => {
          const sameUrl = (raw: string) => {
            try {
              return new URL(raw).href;
            } catch {
              return raw;
            }
          };
          const ours = new Set([sameUrl(next)]);
          // Every event below may still come from the old page (its own
          // DOMContentLoaded, a pushState, the end of its load), which lives
          // until the new one commits. So none counts before this load
          // started, dom-ready only once it committed, and a same-page move
          // only to this load's URL. The first cross-page start after the
          // call is this load even when Chromium spells the URL its own way
          // (file://localhost/...), or one that replaced it; either way the
          // page it brings is the one the call reached. A 204 or a download sends no
          // did-fail-load, only did-stop-loading; a -3 for another URL is the
          // earlier load this one replaced.
          let started = false;
          let committed = false;
          let afterCommit: ReturnType<typeof setTimeout> | undefined;
          const onStart = (e: { isMainFrame?: boolean; isInPlace?: boolean; url?: string }) => {
            if (e.isMainFrame === false || !e.url) return;
            if (ours.has(sameUrl(e.url))) started = true;
            else if (!started && e.isInPlace === false) {
              started = true;
              ours.add(sameUrl(e.url));
            }
          };
          const onRedirect = (e: { isMainFrame?: boolean; url?: string }) => {
            if (e.isMainFrame !== false && e.url) ours.add(sameUrl(e.url));
          };
          const onCommit = () => {
            if (!started) return;
            committed = true;
            afterCommit ??= setTimeout(() => finish("committed"), LOAD_AFTER_COMMIT_MS);
          };
          const onEnd = (e: { type?: string; isMainFrame?: boolean; url?: string; errorCode?: number; validatedURL?: string }) => {
            if (!started || e.isMainFrame === false) return;
            if (e.type === "dom-ready" && !committed) return;
            if (e.type === "did-navigate-in-page" && !ours.has(sameUrl(e.url ?? ""))) return;
            if (e.errorCode === -3 && !ours.has(sameUrl(e.validatedURL ?? ""))) return;
            finish("loaded");
          };
          const ends = ["dom-ready", "did-navigate-in-page", "did-fail-load", "did-stop-loading"];
          const timer = setTimeout(() => finish(committed ? "committed" : "timeout"), Math.max(0, deadline - Date.now()));
          const finish = (outcome: LoadOutcome) => {
            clearTimeout(timer);
            clearTimeout(afterCommit);
            wv.removeEventListener("did-start-navigation", onStart);
            wv.removeEventListener("did-redirect-navigation", onRedirect);
            wv.removeEventListener("did-navigate", onCommit);
            for (const name of ends) wv.removeEventListener(name, onEnd);
            resolve(outcome);
          };
          wv.addEventListener("did-start-navigation", onStart);
          wv.addEventListener("did-redirect-navigation", onRedirect);
          wv.addEventListener("did-navigate", onCommit);
          for (const name of ends) wv.addEventListener(name, onEnd);
          try {
            // The load itself may never finish (a page that alerts while it
            // loads); the events above and the timers end the wait.
            void wv.loadURL?.(next)?.catch(() => {});
          } catch {
            wv.src = next;
          }
        });
      },
      getURL: () => {
        try {
          return getLiveWebview()?.getURL?.() ?? currentUrl ?? url;
        } catch {
          return currentUrl ?? url;
        }
      },
      openDevTools: () => {
        try {
          getLiveWebview()?.openDevTools?.();
        } catch {
          /* webview not yet dom-ready */
        }
      },
      focusAddressBar: () => addressRef.current?.focus(),
      focusContent: () => {
        const wv = getLiveWebview();
        if (!wv) throw new Error("preview tab is not ready");
        wv.focus();
      },
      getTitle: () => {
        try {
          return getLiveWebview()?.getTitle?.() ?? "";
        } catch {
          return "";
        }
      },
      isReady: () => getLiveWebview() !== null,
      getWebContentsId: () => {
        try {
          const id = getLiveWebview()?.getWebContentsId?.();
          return typeof id === "number" ? id : null;
        } catch {
          return null;
        }
      },
      resizeViewport: (width: number, height: number) => {
        const wv = getLiveWebview();
        if (!wv) throw new Error("preview tab is not ready");
        const w = Math.max(1, Math.round(width));
        const h = Math.max(1, Math.round(height));
        wv.style.width = `${w}px`;
        wv.style.height = `${h}px`;
        return { width: w, height: h };
      },
      executeJavaScript: async (code: string) => {
        const wv = getLiveWebview();
        if (!wv || !wv.executeJavaScript) {
          throw new Error("preview tab is not ready");
        }
        return wv.executeJavaScript(code, false);
      },
      holdPaint: () => {
        const wv = getLiveWebview();
        if (!wv) throw new Error("preview tab is not ready");
        const hold = holdPreviewCapturePaint(wv);
        return { background: hold.changed, release: hold.release };
      },
      capturePngDataUrl: capturePage,
    }),
    [capturePage, currentUrl, getLiveWebview, url, visible],
  );

  return (
    <div
      ref={paneRef}
      data-browser-pane
      style={{
        position: "absolute",
        inset: 0,
        display: "flex",
        flexDirection: "column",
        background: "var(--bg)",
        visibility: visible ? "visible" : "hidden",
        pointerEvents: visible ? "auto" : "none",
      }}
    >
      <AddressBar
        ref={addressRef}
        url={currentUrl || url}
        canGoBack={canGoBack}
        canGoForward={canGoForward}
        pointing={pointMode === "pick" || pointMode === "compose"}
        commenting={pointMode === "comment"}
        tabId={tabId ?? null}
        workspaceId={workspaceId}
        responsive={responsive}
        fullScreen={fullScreen !== "off"}
        onToggleResponsive={() => {
          if (!responsive) stopPointing();
          setResponsive(!responsive);
        }}
        onToggleFullScreen={() => {
          if (tabId) stepBrowserFullScreen(tabId, "button");
        }}
        onSubmit={(next) => {
          if (!next) return;
          const wv = getLiveWebview();
          if (wv?.loadURL) {
            try {
              wv.loadURL(next);
            } catch {
              const live = getLiveWebview();
              if (live) live.src = next;
            }
          }
          onUrlChange(next);
        }}
        onReload={({ ignoreCache }) => {
          const wv = getLiveWebview();
          if (!wv) return;
          try {
            if (ignoreCache && wv.reloadIgnoringCache) {
              wv.reloadIgnoringCache();
            } else {
              wv.reload?.();
            }
          } catch {
            /* webview not dom-ready */
          }
        }}
        onBack={() => {
          try { getLiveWebview()?.goBack?.(); } catch { /* not dom-ready */ }
        }}
        onForward={() => {
          try { getLiveWebview()?.goForward?.(); } catch { /* not dom-ready */ }
        }}
        onOpenDevTools={() => {
          try { getLiveWebview()?.openDevTools?.(); } catch { /* not dom-ready */ }
        }}
        onOpenExternal={(target) => {
          if (target) void window.spark.openInSystemBrowser?.(target);
        }}
        onTogglePoint={() => startPointing("pick")}
        onToggleComment={() => startPointing("comment")}
        onCopyTabId={(detail) => void copyTabReference(detail)}
        onFind={() => openFindIn(paneRef.current)}
        zoom={zoomHandle}
        shown={visible}
        boundsRef={paneRef}
        zoomTool={
          // Mounted once the settings are read: the level it opens at depends on them.
          url && preferencesReady ? (
            <Suspense fallback={null}>
              <BrowserPageZoom
                rootRef={paneRef}
                webviewRef={webviewRef as unknown as RefObject<Electron.WebviewTag | null>}
                ready={domReady && !asleep}
                shown={visible}
                initialZoom={openingLevel(savedZoom, defaultZoom)}
                onZoomChange={saveZoom}
                onLevel={setPageZoom}
                levelBeforeReady
                defaultZoom={defaultZoom}
                scope={zoomScope}
              />
            </Suspense>
          ) : null
        }
        recordTool={
          <CaptureActions
            url={asleep ? "" : currentUrl || url}
            visible={visible}
            tabId={tabId}
            workspaceId={workspaceId}
            getWebview={getLiveWebview}
          />
        }
      />
      {isFreshPartition(partition) ? (
        <div
          data-preview-isolated
          style={{
            flex: "0 0 auto",
            display: "flex",
            alignItems: "center",
            gap: 8,
            padding: "4px 12px",
            background: "var(--panel)",
            color: "var(--muted)",
            fontSize: 11,
            borderBottom: "1px solid var(--rule-soft)",
          }}
        >
          <span className="spark-eyebrow" style={{ color: "var(--ink)", flex: "0 0 auto" }}>
            Logged out
          </span>
          <span style={{ flex: 1, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
            Temporary session, separate from your other tabs. Nothing it stores is kept.
          </span>
        </div>
      ) : null}
      {error ? (
        <div
          style={{
            flex: "0 0 auto",
            display: "flex",
            alignItems: "center",
            gap: 8,
            padding: "6px 12px",
            background: "var(--danger-soft)",
            color: "var(--ink)",
            fontFamily: "var(--font-mono)",
            fontSize: 11,
            borderBottom: "1px solid var(--rule-soft)",
            // A thin danger edge carries the status; the band tint stays calm.
            boxShadow: "inset 3px 0 0 var(--danger)",
          }}
        >
          <span
            aria-hidden
            style={{
              flex: "0 0 auto",
              width: 6,
              height: 6,
              borderRadius: 999,
              background: "var(--danger)",
            }}
          />
          <span
            className="spark-eyebrow"
            style={{ color: "var(--danger)", flex: "0 0 auto" }}
          >
            Load failed
          </span>
          <span
            style={{ flex: 1, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}
            title={error}
          >
            {error}
          </span>
        </div>
      ) : null}
      <div
        ref={containerRef}
        style={{
          flex: 1,
          minHeight: 0,
          minWidth: 0,
          background: "white",
          position: "relative",
          // Recess the webview under the chrome: a 1px soft hairline along the
          // top edge makes the dark-chrome-to-white-page seam read as
          // intentional depth rather than a raw cut.
          boxShadow: "inset 0 1px 0 var(--rule-soft)",
        }}
      >
        {!url ? <EmptyState onFocusAddress={() => addressRef.current?.focus()} /> : null}
        {url && !domReady && !error && !asleep ? (
          <>
            {/* Safari-style loading hairline: a 2px accent bar pinned to the
                top seam of the webview, shimmering left-to-right while the page
                loads. Replaces the centered pulsing "Loading" word. The
                shimmer animation collapses to a static bar under
                prefers-reduced-motion via the global reduced-motion rule. */}
            <div
              aria-hidden
              style={{
                position: "absolute",
                top: 0,
                left: 0,
                right: 0,
                height: 2,
                zIndex: 1,
                pointerEvents: "none",
                background:
                  "linear-gradient(90deg, var(--accent-soft) 0%, var(--accent) 50%, var(--accent-soft) 100%)",
                backgroundSize: "220% 100%",
                animation: "spark-shimmer 1.1s linear infinite",
              }}
            />
            <div
              role="status"
              aria-label="Loading"
              style={{
                position: "absolute",
                inset: 0,
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                background: "var(--bg)",
                pointerEvents: "none",
              }}
            >
              <span
                className="spark-eyebrow"
                style={{
                  color: "var(--muted)",
                  animation: "spark-pulse 1.4s ease-in-out infinite",
                }}
              >
                Loading
              </span>
            </div>
          </>
        ) : null}
        {asleep && tabId ? (
          <SleepingView
            snapshot={tabRecord?.snapshot ?? null}
            title={tabRecord?.title || currentUrl || url}
            onWake={() => wakeTab(tabId)}
          />
        ) : null}
        {fullScreen !== "off" ? <FullScreenHint mode={fullScreen} /> : null}
        <AgentPresence tabId={tabId} visible={visible} pageRef={webviewRef} />
        {url ? (
          <Suspense fallback={null}>
            <BrowserPageFind
              rootRef={paneRef}
              webviewRef={webviewRef as unknown as RefObject<Electron.WebviewTag | null>}
              ready={domReady && !asleep}
            />
          </Suspense>
        ) : null}
        <PageDialogOverlay tabId={tabId} />
        {responsive && visible && url ? (
          <ResponsiveView
            url={currentUrl || url}
            onNavigate={(next) => {
              const wv = getLiveWebview();
              if (!wv?.loadURL) return;
              try {
                if (wv.getURL?.() !== next) wv.loadURL(next);
              } catch {
                /* webview not dom-ready */
              }
            }}
            onClose={() => setResponsive(false)}
          />
        ) : null}
        {pointMode === "pick" || pointMode === "compose" ? (
          <PointPicker
            run={runInPage}
            mode={pointMode === "pick" ? "pick" : "passive"}
            selection={picked}
            onSelectionChange={setPicked}
            onFinish={(selection) => void inspectPicked(selection)}
            onCancel={stopPointing}
          />
        ) : null}
        {pointMode === "compose" && tabId ? (
          <PointComposer
            tabId={tabId}
            workspaceId={workspaceId}
            inspection={inspection}
            loading={inspectLoading}
            error={inspectError}
            anchor={picked[0] ? {
              left: picked[0].info.rect.x / (picked[0].info.scale || 1),
              top: picked[0].info.rect.y / (picked[0].info.scale || 1),
              width: picked[0].info.rect.width / (picked[0].info.scale || 1),
              height: picked[0].info.rect.height / (picked[0].info.scale || 1),
            } : null}
            hostSize={hostSize}
            onRemove={removePicked}
            onAddMore={() => setPointMode("pick")}
            onClose={stopPointing}
            onDone={finishPointing}
          />
        ) : null}
        {pointMode === "comment" && tabId ? (
          <CommentOverlay
            tabId={tabId}
            workspaceId={workspaceId}
            run={runInPage}
            capture={capturePage}
            onClose={stopPointing}
            onDone={finishPointing}
          />
        ) : null}
        {pointNotice ? (
          <div className="cp-toast spark-glass--strong spark-overlay-surface" role="status" data-testid="point-notice">
            <span className="cp-toast__dot" aria-hidden />
            {pointNotice}
          </div>
        ) : null}
      </div>
    </div>
  );
});

// A small JPEG of the page for its sleeping view: the full capture is a
// device-pixel PNG, kept in memory for as long as the tab sleeps.
async function shrinkSnapshot(dataUrl: string): Promise<string | null> {
  const image = new Image();
  image.src = dataUrl;
  await image.decode();
  const scale = Math.min(1, 960 / Math.max(1, image.naturalWidth));
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(image.naturalWidth * scale));
  canvas.height = Math.max(1, Math.round(image.naturalHeight * scale));
  const context = canvas.getContext("2d");
  if (!context) return null;
  context.drawImage(image, 0, 0, canvas.width, canvas.height);
  return canvas.toDataURL("image/jpeg", 0.72);
}

function SleepingView({ snapshot, title, onWake }: { snapshot: string | null; title: string; onWake: () => void }) {
  return (
    <div className="bp-asleep" data-testid="preview-asleep" onClick={onWake}>
      {snapshot ? <img className="bp-asleep__picture" src={snapshot} alt="" /> : null}
      <div className="bp-asleep__card">
        <span className="bp-asleep__title">
          <MoonIcon size={13} /> This tab is asleep
        </span>
        <span>
          Its page was closed to free memory. {title ? <>Wake it to load <strong>{title}</strong> again.</> : "Wake it to load the page again."}
        </span>
        <button type="button" className="spark-btn" onClick={onWake}>
          Wake
        </button>
      </div>
    </div>
  );
}

function FullScreenHint({ mode }: { mode: "window" | "display" }) {
  const [gone, setGone] = useState(false);
  useEffect(() => {
    setGone(false);
    const timer = setTimeout(() => setGone(true), 3500);
    return () => clearTimeout(timer);
  }, [mode]);
  return (
    <div className={`bp-fs-hint${gone ? " is-gone" : ""}`} role="status" data-testid="preview-fullscreen-hint">
      {mode === "window" ? (
        <>
          Full screen · <span className="spark-kbd">Esc</span> to leave · <span className="spark-kbd">F11</span> for the whole display
        </>
      ) : (
        <>
          <span className="spark-kbd">Esc</span> to leave full screen
        </>
      )}
    </div>
  );
}

function EmptyState({ onFocusAddress }: { onFocusAddress: () => void }) {
  return (
    <div
      className="spark-empty"
      style={{
        position: "absolute",
        inset: 0,
        justifyContent: "center",
        gap: 12,
        background: "var(--bg)",
      }}
    >
      {/* A quiet globe glyph anchors the empty state — the same security/scheme
          icon family used in the address pill, reading as "the web, nothing
          loaded yet". */}
      <span
        aria-hidden
        style={{
          display: "inline-flex",
          alignItems: "center",
          justifyContent: "center",
          width: 40,
          height: 40,
          borderRadius: "var(--radius-surface, 7px)",
          border: "1px solid var(--rule-soft)",
          background: "var(--panel)",
          color: "var(--muted)",
          boxShadow: "var(--lift-hi)",
        }}
      >
        <GlobeIcon size={20} />
      </span>
      <div
        style={{
          display: "flex",
          flexDirection: "column",
          alignItems: "center",
          gap: 6,
        }}
      >
        <div className="spark-eyebrow">Browser</div>
        <div style={{ color: "var(--ink)", fontSize: 14, fontWeight: 600 }}>
          Nothing to show yet
        </div>
      </div>
      <div className="spark-empty__body" style={{ maxWidth: 360 }}>
        Type a URL, or a port such as 3000 for a local server. Links your
        terminals print open in a browser tab here.
      </div>
      <button
        type="button"
        className="spark-btn"
        onClick={onFocusAddress}
        style={{ marginTop: 4 }}
      >
        Enter a URL
      </button>
    </div>
  );
}

export default BrowserPane;

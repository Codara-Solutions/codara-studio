import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { pathToFileUrl } from "../../lib/pathToFileUrl";
import { isRemotePath } from "@shared/remote";
import FindBar from "../find/FindBar";
import { useWebviewFind } from "../find/useWebviewFind";
import { usePublishViewerControl } from "../viewer-bar/viewerControls";
import { useViewerMemory } from "../viewerMemory";
import type { ZoomAction } from "../zoom/zoom-math";
import { sanitizeScroll } from "../../tabs/editorView";
import ResponsiveView from "../Preview/capture/ResponsiveView";

const BrowserPageZoom = lazy(() => import("../Preview/BrowserPageZoom"));

// HtmlPreview — rendered view for .html/.htm files, hosted in an Electron
// <webview> so the page runs in its own guest process with its scripts and
// styles fully live, and relative assets (css/js/images next to the file)
// resolve through the file:// origin. An <iframe> can't do this from the
// dev renderer (http://localhost may not embed file:// documents), and
// srcdoc would break every relative asset path.
//
// Deliberately much smaller than Preview/BrowserPane: no address bar, no
// history, no MCP bridge: just the one file. Its zoom, Reload and Developer
// tools are on the tab's bar (the zoom chip and the View menu).

// Electron's ambient DOM augmentation types createElement("webview") as
// WebviewTag, so no hand-rolled element type is needed here. The imperative
// methods (reload, loadURL, openDevTools) throw before dom-ready — callers
// below are gated on the domReady state.
type WebviewElement = Electron.WebviewTag;

// The page reports where it is scrolled (the guest's scroll never reaches this
// document) and can be put back where it was left: this pane is unmounted by a
// workspace switch or a mode toggle, and every mount loads the file afresh.
const SCROLL_MARK = "__codara_html_scroll__";
const SCROLL_SCRIPT = `(() => {
  if (window.__codaraHtmlScroll) return;
  window.__codaraHtmlScroll = true;
  const el = () => document.scrollingElement || document.documentElement;
  let restoring = false;
  let queued = false;
  const report = () => {
    if (restoring || queued) return;
    queued = true;
    setTimeout(() => {
      queued = false;
      const s = el();
      console.debug(${JSON.stringify(SCROLL_MARK)} + JSON.stringify({
        top: Math.round(s.scrollTop), left: Math.round(s.scrollLeft), height: s.scrollHeight, width: s.scrollWidth,
      }));
    }, 150);
  };
  addEventListener("scroll", report, { passive: true });
  window.__codaraHtmlReport = report;
  // Until the page reaches its saved size (images, late layout), or the
  // person takes over: then the same proportion of whatever size it has.
  window.__codaraHtmlRestore = (saved) => {
    restoring = true;
    let frames = 0;
    const stop = () => {
      restoring = false;
      removeEventListener("wheel", stop, true);
      removeEventListener("pointerdown", stop, true);
      removeEventListener("keydown", stop, true);
    };
    addEventListener("wheel", stop, true);
    addEventListener("pointerdown", stop, true);
    addEventListener("keydown", stop, true);
    const step = () => {
      if (!restoring) return;
      const s = el();
      const exact = Math.abs(s.scrollHeight - saved.height) < 2 && Math.abs(s.scrollWidth - saved.width) < 2;
      s.scrollTop = exact || !saved.height ? saved.top : (saved.top / saved.height) * s.scrollHeight;
      s.scrollLeft = exact || !saved.width ? saved.left : (saved.left / saved.width) * s.scrollWidth;
      if (exact || ++frames >= 90) stop();
      else requestAnimationFrame(step);
    };
    step();
  };
})();`;

interface Props {
  path: string;
  // mtime from the host's stat — bumps the cache-busting query param when the
  // file is replaced on disk (create/rename events; content writes don't
  // surface through fs:changed, that's what the Reload button is for).
  mtimeMs: number;
  // View, Phone, tablet and desktop: the browser pane's sizes view over this
  // page, while set. Its frames are guests like this one (no preload, no
  // popups, no partition, isolated), so the file gets no more rights there.
  responsive?: { onClose: () => void };
}

export default function HtmlPreview({ path, mtimeMs, responsive }: Props) {
  const rootRef = useRef<HTMLDivElement | null>(null);
  const hostRef = useRef<HTMLDivElement | null>(null);
  const webviewRef = useRef<WebviewElement | null>(null);
  const [domReady, setDomReady] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const findHostRef = useRef<HTMLDivElement | null>(null);
  const find = useWebviewFind({ hostRef: findHostRef, webviewRef, ready: domReady && !error });

  // In a file tab, the zoom and scroll left there come back (EditorTab.view).
  const memory = useViewerMemory();
  const memoryRef = useRef(memory);
  memoryRef.current = memory;
  const [saved] = useState(() => memory?.read());
  const saveZoom = useCallback((zoom: number) => memoryRef.current?.save({ zoom: { zoom, fitted: false } }), []);

  const remote = isRemotePath(path);
  const url = `${pathToFileUrl(path)}?t=${Math.round(mtimeMs)}`;
  // A link followed in one size takes the others with it, as in the browser
  // pane; the file itself again once the view closes or the file changes.
  const [responsiveUrl, setResponsiveUrl] = useState<string | null>(null);
  const responsiveOn = Boolean(responsive);
  useEffect(() => setResponsiveUrl(null), [url, responsiveOn]);

  // Create the <webview> imperatively (dodges React's unknown-tag warning),
  // once per mount — mode toggles in EditorPane unmount/remount this
  // component, so every return to Preview is a fresh load of the file.
  useEffect(() => {
    if (remote) return;
    const host = hostRef.current;
    if (!host) return;

    const webview = document.createElement("webview") as WebviewElement;
    // Same guest hardening as Preview/BrowserPane, minus popups and preload:
    // the page gets a plain isolated Chromium context and nothing else.
    webview.setAttribute("webpreferences", "contextIsolation=yes");
    webview.style.width = "100%";
    webview.style.height = "100%";
    webview.style.border = "0";
    webview.style.background = "#fff";

    // The first load of this mount goes back to the saved place; a reload
    // keeps its own, as in a browser. A load with nothing to restore reports
    // where it is (a reload, a file changed on disk, both often at the top),
    // since no scroll event says so: the saved place would be the old one.
    let restore = memoryRef.current?.read()?.scroll?.preview;
    const onDomReady = () => {
      setDomReady(true);
      const target = restore && (restore.top > 0 || restore.left > 0) ? restore : null;
      restore = undefined;
      const then = target ? `window.__codaraHtmlRestore(${JSON.stringify(target)})` : "window.__codaraHtmlReport()";
      void webview.executeJavaScript(`${SCROLL_SCRIPT};${then}`).catch(() => undefined);
    };
    const onConsole = (event: Electron.ConsoleMessageEvent) => {
      const message = event.message ?? "";
      if (!message.startsWith(SCROLL_MARK)) return;
      try {
        const at = JSON.parse(message.slice(SCROLL_MARK.length)) as Record<string, unknown>;
        const scroll = sanitizeScroll(at);
        if (scroll) memoryRef.current?.save({ scroll: { preview: scroll } });
      } catch {
        // Not ours after all: a page may log anything.
      }
    };
    const onFailLoad = (e: Electron.DidFailLoadEvent) => {
      if (!e.isMainFrame) return;
      // -3 ABORTED fires when a new load supersedes the previous one.
      if (e.errorCode === -3) return;
      setError(`${e.errorDescription} (${e.errorCode})`);
    };
    const onDidNavigate = () => setError(null);
    webview.addEventListener("dom-ready", onDomReady);
    webview.addEventListener("console-message", onConsole);
    webview.addEventListener("did-fail-load", onFailLoad);
    webview.addEventListener("did-navigate", onDidNavigate);

    webview.src = url;
    host.appendChild(webview);
    webviewRef.current = webview;

    return () => {
      webview.removeEventListener("dom-ready", onDomReady);
      webview.removeEventListener("console-message", onConsole);
      webview.removeEventListener("did-fail-load", onFailLoad);
      webview.removeEventListener("did-navigate", onDidNavigate);
      webview.remove();
      webviewRef.current = null;
      setDomReady(false);
    };
    // url intentionally excluded: the navigation effect below handles
    // post-mount url changes without tearing the guest down.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [path, remote]);

  // mtime bump (file replaced on disk) → navigate the existing guest.
  useEffect(() => {
    const wv = webviewRef.current;
    if (!wv || wv.src === url) return;
    if (domReady && wv.loadURL) {
      void wv.loadURL(url).catch(() => undefined);
    } else {
      wv.src = url;
    }
  }, [url, domReady]);

  // Reload is the only way to see a file changed in place (its address stays
  // the same), so it loads the three sizes afresh too, back on the file.
  const [reloads, setReloads] = useState(0);
  const handleReload = useCallback(() => {
    setError(null);
    setResponsiveUrl(null);
    setReloads((count) => count + 1);
    webviewRef.current?.reloadIgnoringCache?.();
  }, []);
  const openDevTools = useCallback(() => webviewRef.current?.openDevTools?.(), []);
  usePublishViewerControl("reload", domReady ? handleReload : undefined);
  usePublishViewerControl("devTools", domReady ? openDevTools : undefined);
  const [pageZoom, setPageZoom] = useState<{ level: number; apply: (action: ZoomAction) => void } | null>(null);
  usePublishViewerControl(
    "zoom",
    useMemo(
      // After a click on the bar, the zoom keys go back to the page.
      () => (pageZoom ? { ...pageZoom, focus: () => webviewRef.current?.focus() } : undefined),
      [pageZoom],
    ),
  );

  if (remote) {
    return (
      <div style={{ flex: 1, display: "flex", alignItems: "center", justifyContent: "center" }}>
        <div style={{ textAlign: "center", color: "var(--muted)", fontSize: 12, maxWidth: 340 }}>
          <div className="spark-eyebrow" style={{ marginBottom: 6 }}>
            Remote file
          </div>
          Rendered HTML preview needs a local file. Remote pages can&apos;t load their linked
          assets. Use the Edit view to read the source.
        </div>
      </div>
    );
  }

  return (
    <div ref={rootRef} style={{ flex: 1, minHeight: 0, display: "flex", flexDirection: "column", position: "relative" }}>
      {responsive ? <ResponsiveView key={reloads} url={responsiveUrl ?? url} onNavigate={setResponsiveUrl} onClose={responsive.onClose} /> : null}
      <div ref={findHostRef} className="codara-find-host" onKeyDown={find.onKeyDown}>
        <div ref={hostRef} style={{ flex: 1, minHeight: 0, position: "relative" }}>
          {error && (
            <div
              style={{
                position: "absolute",
                inset: 0,
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                background: "var(--bg)",
              }}
            >
              <div style={{ textAlign: "center", color: "var(--muted)", fontSize: 12 }}>
                <div className="spark-eyebrow" style={{ marginBottom: 6, color: "var(--danger)" }}>
                  Page failed to load
                </div>
                {error}
              </div>
            </div>
          )}
        </div>
        {find.bar && <FindBar {...find.bar} />}
      </div>
      <Suspense fallback={null}>
        <BrowserPageZoom
          rootRef={rootRef}
          webviewRef={webviewRef}
          ready={domReady && !error}
          initialZoom={saved?.zoom?.zoom ?? 1}
          onZoomChange={saveZoom}
          onLevel={setPageZoom}
        />
      </Suspense>
    </div>
  );
}

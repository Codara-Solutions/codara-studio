import React, {
  forwardRef,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  BackIcon,
  CloseIcon,
  ForwardIcon,
  GlobeIcon,
  LockIcon,
  ReloadIcon,
} from "../icons";
import { buildBindingTable } from "../../shortcuts/bindings";
import { usePreferences } from "../../preferences/usePreferences";
import { FIND_CHORD } from "../find/find-router";
import { ViewMenuButton, ZoomChip } from "../viewer-bar/ViewerBar";
import { browserResetHint, browserViewMenu } from "../viewer-bar/browserMenu";
import type { ViewerZoomHandle } from "../viewer-bar/viewerControls";
import { zoomPercent } from "../zoom/zoom-math";
import ServerChip from "./toolbar/ServerChip";
import TabsView from "./tabs-memory/TabsView";
import { isLoadableUrl, normalizeUrl } from "./toolbar/address";
import { chooseResponsiveScheme, useResponsiveScheme } from "./capture/responsiveScheme";
import { BROWSER_MENU_Z } from "./fullScreen";
import "./browser-pane.css";

// Expands a typed "~/..."; asked once, the first time a bar mounts.
let homeDir: string | null = null;
let homeAsked = false;
function askHomeDir(): void {
  if (homeAsked) return;
  homeAsked = true;
  void Promise.resolve(window.spark?.app?.home?.())
    .then((home) => {
      if (typeof home === "string" && home) homeDir = home;
    })
    .catch(() => {
      homeAsked = false;
    });
}

// AddressBar is the browser pane's toolbar (DESIGN.md, "Browser pane"):
// back, forward and reload; the address pill with the workspace's dev
// servers at its left end; the page's zoom chip; and the View menu every
// viewer has (DESIGN.md, "Viewer bar and View menu"), which holds the rest,
// Record and the tabs and memory view included. While the tab records, the
// bar shows the time and Stop.

export interface AddressBarHandle {
  focus: () => void;
}

interface Props {
  url: string;
  canGoBack: boolean;
  canGoForward: boolean;
  /** The id agents pass as tabId, or null outside a registered tab. */
  tabId: string | null;
  workspaceId: string | null;
  /** The phone, tablet and desktop view is open. */
  responsive: boolean;
  /** The pane fills the window (or the whole display). */
  fullScreen: boolean;
  onSubmit: (url: string) => void;
  // Shift-click triggers a hard reload (ignore HTTP cache). Plain click is a
  // normal reload. The reload button forwards the click's shift state via
  // this opts object so the parent can route to the correct webview method.
  onReload: (opts: { ignoreCache: boolean }) => void;
  onBack: () => void;
  onForward: () => void;
  onOpenDevTools: () => void;
  onOpenExternal: (url: string) => void;
  onToggleResponsive: () => void;
  onToggleFullScreen: () => void;
  /** "id" copies the bare id; "full" adds the URL, title and who drives the tab. */
  onCopyTabId: (detail: "id" | "full") => void;
  /** Chromium's find in page, as Ctrl+F opens it. */
  onFind: () => void;
  /** The page is on its way: Reload becomes Stop. */
  loading: boolean;
  onStop: () => void;
  /** Record: its choice of format, and a button in the bar while it runs. */
  recordTool?: (menu: { anchorRef: React.RefObject<HTMLElement | null>; open: boolean; onClose: () => void }) => React.ReactNode;
  /** What keeps the page's zoom (it draws nothing on the bar). */
  zoomTool?: React.ReactNode;
  /** The tab's zoom while it has an address, ready page or not: the chip and the menu's zoom row. */
  zoom: ViewerZoomHandle | null;
  /** The tab is on screen; its View menu closes as it hides. */
  shown: boolean;
  /** The pane, which a sub-menu stays inside. */
  boundsRef?: React.RefObject<HTMLElement | null>;
}

const AddressBar = forwardRef<AddressBarHandle, Props>(function AddressBar(
  {
    url,
    canGoBack,
    canGoForward,
    tabId,
    workspaceId,
    responsive,
    fullScreen,
    onSubmit,
    onReload,
    onBack,
    onForward,
    onOpenDevTools,
    onOpenExternal,
    onToggleResponsive,
    onToggleFullScreen,
    onCopyTabId,
    onFind,
    loading,
    onStop,
    recordTool,
    zoomTool,
    zoom,
    shown,
    boundsRef,
  },
  ref,
) {
  const [draft, setDraft] = useState(url);
  const [notice, setNotice] = useState<string | null>(null);
  // Drives the Safari-style address display: when unfocused we render a
  // styled URL (dimmed scheme + emphasized host); on focus the raw editable
  // draft is shown so the user can edit the full string.
  const [focused, setFocused] = useState(false);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const moreRef = useRef<HTMLButtonElement>(null);
  // What the View menu opened under its button.
  const [panel, setPanel] = useState<"record" | "tabs" | null>(null);
  const closePanel = () => setPanel(null);
  useEffect(() => {
    if (!shown) setPanel(null);
  }, [shown]);

  // Parse the resting URL into scheme / host / rest so the unfocused pill can
  // dim the scheme and emphasize the host (the Safari "emphasized domain"
  // treatment). Falls back to the raw draft when it isn't a parseable URL.
  const parsed = parseAddress(draft);
  const isSecure = parsed?.scheme === "https";

  const { preferences } = usePreferences();
  const chords = useMemo(() => {
    const table = buildBindingTable(preferences.keybindings);
    const of = (id: string) => table.find((binding) => binding.command.id === id)?.chords[0];
    return { fullScreen: of("browser.fullScreen"), devTools: of("browser.devTools") };
  }, [preferences.keybindings]);
  const scheme = useResponsiveScheme();
  const menu = browserViewMenu({
    hasPage: Boolean(url),
    tabId,
    zoom,
    responsive,
    scheme,
    fullScreen,
    fullScreenChord: chords.fullScreen,
    devToolsChord: chords.devTools,
    findChord: FIND_CHORD,
    run: {
      toggleResponsive: onToggleResponsive,
      chooseScheme: chooseResponsiveScheme,
      toggleFullScreen: onToggleFullScreen,
      copyTabId: onCopyTabId,
      openExternal: () => onOpenExternal(url),
      find: onFind,
      hardReload: () => onReload({ ignoreCache: true }),
      record: () => setPanel("record"),
      tabs: () => setPanel("tabs"),
      devTools: onOpenDevTools,
    },
  });

  useEffect(() => {
    setDraft(url);
  }, [url]);

  useEffect(askHomeDir, []);

  // Auto-focus the URL input on first mount when no URL is set, so the
  // "+ preview" button drops the user straight into a typing-ready state.
  // We do not refocus on subsequent renders — that would steal focus when
  // the user navigates back to an empty tab while working elsewhere.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (!url) inputRef.current?.focus();
  }, []);

  useImperativeHandle(
    ref,
    () => ({
      focus: () => {
        const el = inputRef.current;
        if (!el) return;
        el.focus();
        el.select();
      },
    }),
    [],
  );

  const submit = () => {
    const next = normalizeUrl(draft, homeDir);
    if (!next || !isLoadableUrl(next)) {
      setNotice("Enter a URL, a file path, or a port such as 3000 for a local server.");
      return;
    }
    setNotice(null);
    setDraft(next);
    onSubmit(next);
  };

  return (
    <div className="bp-toolbar" data-testid="preview-toolbar">
      <div className="bp-toolbar__row">
        <div className="bp-nav">
          <ChromeButton
            label={<BackIcon size={13} />}
            title="Back"
            disabled={!canGoBack}
            onClick={onBack}
          />
          <ChromeButton
            label={<ForwardIcon size={13} />}
            title="Forward"
            disabled={!canGoForward}
            onClick={onForward}
          />
          {loading ? (
            <ChromeButton label={<CloseIcon size={12} />} title="Stop loading" onClick={onStop} />
          ) : (
            <ChromeButton
              label={<ReloadIcon size={13} />}
              title="Reload (Shift+click for hard reload, ignore cache)"
              onClick={(e) => onReload({ ignoreCache: e.shiftKey })}
            />
          )}
        </div>

        {/* Address pill — the single highest-leverage "reads as a browser"
            element. Leading security glyph (lock for https, globe for http),
            then either the styled resting URL (dimmed scheme + emphasized
            host) or, on focus, the raw editable input. The input is always
            mounted so width never shifts; only its opacity toggles, holding
            zero layout shift between display and edit states. */}
        <div
          onMouseDown={(e) => {
            // Clicking anywhere on the pill (the gutter, the styled overlay)
            // focuses the real input and selects all, like a browser's
            // address bar. Skip when the click already lands on the input.
            if (e.target !== inputRef.current) {
              e.preventDefault();
              const el = inputRef.current;
              if (el) {
                el.focus();
                el.select();
              }
            }
          }}
          style={{
            position: "relative",
            flex: 1,
            minWidth: 0,
            display: "flex",
            alignItems: "center",
            gap: 7,
            height: 28,
            padding: "0 10px",
            background: "var(--panel)",
            border: `1px solid ${focused ? "var(--accent-edge)" : "var(--rule-soft)"}`,
            borderRadius: "var(--radius-surface, 7px)",
            boxShadow: focused ? "var(--focus-ring)" : "none",
            cursor: "text",
            transition:
              "border-color var(--motion-fast) var(--ease-out), box-shadow var(--motion-fast) var(--ease-out)",
          }}
        >
          <ServerChip
            workspaceId={workspaceId}
            url={url}
            shown={shown}
            onOpen={(target) => {
              setNotice(null);
              setDraft(target);
              onSubmit(target);
            }}
          />
          {/* Security glyph — lock (https) vs globe (http). Muted at rest so
              it sits quietly until the host carries the eye. */}
          <span
            aria-hidden
            title={
              !draft
                ? undefined
                : isSecure
                  ? "Secure connection (https)"
                  : "Not secure (http)"
            }
            style={{
              flex: "0 0 auto",
              display: "inline-flex",
              alignItems: "center",
              justifyContent: "center",
              width: 14,
              height: 14,
              color: isSecure ? "var(--ok)" : "var(--muted)",
            }}
          >
            {isSecure ? <LockIcon size={13} /> : <GlobeIcon size={13} />}
          </span>

          <div style={{ position: "relative", flex: 1, minWidth: 0, height: "100%" }}>
            {/* Styled resting URL — hidden (but space-reserving) while editing
                so there is no advance change between view and edit. */}
            <div
              aria-hidden
              style={{
                position: "absolute",
                inset: 0,
                display: "flex",
                alignItems: "center",
                fontFamily: "var(--font-mono)",
                fontSize: 11,
                whiteSpace: "nowrap",
                overflow: "hidden",
                opacity: focused ? 0 : 1,
                pointerEvents: "none",
                transition: "opacity var(--motion-fast) var(--ease-out)",
              }}
            >
              {parsed ? (
                <>
                  <span style={{ color: "var(--muted)" }}>{parsed.scheme}://</span>
                  <span style={{ color: "var(--ink)" }}>{parsed.host}</span>
                  <span style={{ color: "var(--muted)" }}>{parsed.rest}</span>
                </>
              ) : (
                <span style={{ color: draft ? "var(--ink)" : "var(--muted-2)" }}>
                  {draft || "http://localhost:3000"}
                </span>
              )}
            </div>
            <input
              ref={inputRef}
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  submit();
                } else if (e.key === "Escape") {
                  e.preventDefault();
                  setDraft(url);
                  inputRef.current?.blur();
                  // Handled here, so the pane's own Esc listener skips it.
                  if (fullScreen) onToggleFullScreen();
                }
              }}
              placeholder="http://localhost:3000"
              spellCheck={false}
              autoComplete="off"
              onFocus={(e) => {
                setFocused(true);
                e.currentTarget.select();
              }}
              onBlur={() => setFocused(false)}
              style={{
                position: "absolute",
                inset: 0,
                width: "100%",
                height: "100%",
                padding: 0,
                background: "transparent",
                border: "none",
                color: "var(--ink)",
                fontFamily: "var(--font-mono)",
                fontSize: 11,
                outline: "none",
                // The pill carries the focus ring; the app-wide input ring
                // would draw a second box inside it.
                boxShadow: "none",
                // Hidden while resting so the styled overlay above shows
                // through; focus reveals it for editing. Caret/selection only
                // matter when focused, so opacity is the right lever here.
                opacity: focused ? 1 : 0,
              }}
            />
          </div>
        </div>

        {zoomTool}
        {recordTool?.({ anchorRef: moreRef, open: panel === "record", onClose: closePanel })}
        {zoom ? (
          <ZoomChip
            text={zoomPercent(zoom.level)}
            resetHint={browserResetHint(zoom.resetTo)}
            onReset={() => {
              zoom.apply("reset");
              // Back to the page, so the zoom keys still reach this tab.
              zoom.focus();
            }}
          />
        ) : null}
        <ViewMenuButton menu={menu} viewButtonRef={moreRef} boundsRef={boundsRef} menuZIndex={BROWSER_MENU_Z} shown={shown} />
        {panel === "tabs" ? <TabsView tabId={tabId} workspaceId={workspaceId} anchorRef={moreRef} onClose={closePanel} /> : null}
      </div>
      {notice ? (
        <div className="bp-strip" role="status">
          <span className="bp-strip__text" title={notice}>{notice}</span>
          <button
            type="button"
            className="spark-icon-btn"
            onClick={() => setNotice(null)}
            title="Dismiss"
            aria-label="Dismiss"
            style={{ ["--spark-icon-btn-size" as string]: "18px" }}
          >
            <CloseIcon size={12} />
          </button>
        </div>
      ) : null}
    </div>
  );
});

function ChromeButton({
  label,
  title,
  disabled,
  active,
  onClick,
}: {
  label: React.ReactNode;
  title: string;
  disabled?: boolean;
  active?: boolean;
  // Accepts the click event so callers can observe modifier keys (e.g.
  // Shift-click on Reload triggers reloadIgnoringCache). Callers that don't
  // care can simply ignore the argument.
  onClick: (e: React.MouseEvent<HTMLButtonElement>) => void;
}) {
  // Built on .spark-icon-btn: transparent at rest, ink-tint on hover, ink-13%
  // on press, accent-soft fill + accent ink when .is-active. The
  // utility brings the focus-visible ring and disabled opacity for free.
  return (
    <button
      type="button"
      className={`spark-icon-btn${active ? " is-active" : ""}`}
      title={title}
      aria-label={title}
      aria-pressed={active ? true : undefined}
      disabled={disabled}
      onClick={onClick}
      style={{ ["--spark-icon-btn-size" as string]: "22px" }}
    >
      {label}
    </button>
  );
}

// Split a resting URL into scheme / host / rest for the Safari-style address
// display (dimmed scheme, emphasized host, dimmed path+query). Returns null
// for anything that isn't a parseable http(s) URL so the caller can fall back
// to rendering the raw draft.
function parseAddress(
  raw: string,
): { scheme: string; host: string; rest: string } | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const m = /^(https?):\/\/([^/?#]*)(.*)$/i.exec(trimmed);
  if (!m) return null;
  const [, scheme, host, rest] = m;
  if (!host) return null;
  return { scheme: scheme.toLowerCase(), host, rest };
}

export default AddressBar;

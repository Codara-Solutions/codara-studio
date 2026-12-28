import {
  Suspense,
  forwardRef,
  lazy,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import CodeMirror, { ExternalChange, type ReactCodeMirrorRef, type ViewUpdate } from "@uiw/react-codemirror";
import { EditorState, Prec } from "@codemirror/state";
import { EditorView, keymap } from "@codemirror/view";
import { githubDark, githubLight } from "@uiw/codemirror-theme-github";
import {
  findNext,
  findPrevious,
  gotoLine,
  SearchQuery,
  setSearchQuery,
} from "@codemirror/search";
import { vim } from "@replit/codemirror-vim";
import type { FsEntry, MarkupOpenMode } from "@shared/types";

import {
  buildSharedExtensions,
  languageCompartment,
  readOnlyCompartment,
  themeCompartment,
  vimCompartment,
  wrapCompartment,
} from "./editor-cm/extensions";
import { EDITOR_THEME_EXT } from "./editor-cm/themes";
import { editorZoomCompartment, useEditorZoom } from "./editor-cm/editorZoom";
import { resolveWordWrap } from "./editor-cm/wordWrap";
import { buildBindingTable, commandHint } from "../shortcuts/bindings";
import { initVimGlobals, vimHandlersExtension } from "./editor-cm/vim";
import { languageLabel, resolveLanguage } from "./editor-cm/languageResolver";
import { formatJson, isMinified } from "./editor-cm/formatJson";
import { applyChanges, editorText } from "./editor-cm/lineEndings";
import { editorPlace, previewPlace, scrollEditorTo } from "./editor-cm/place";
import { useDocument } from "./editor-cm/useDocument";
import { EDITOR_REVEAL_EVENT, requestedEditorMode, revealOffset, takeEditorReveal } from "./editor-cm/reveal";
import {
  inlineCompletion,
  type InlineAutocompleteStatus,
} from "./editor-cm/autocomplete/inlineExtension";
import { useEditorFind } from "./editor-cm/find";
import FindBar from "./find/FindBar";
import { seedFromSelection } from "./find/find-engine";
import { DocumentFindContext, useFindSession } from "./find/useFindSession";
import { FIND_CHORD, openFindIn } from "./find/find-router";
import { usePreferences } from "../preferences/usePreferences";
const MarkdownPreview = lazy(() => import("./markdown-preview/MarkdownPreview"));
const JupyterNotebook = lazy(() => import("./file-preview/JupyterNotebook"));
const CsvPreview = lazy(() => import("./file-preview/CsvPreview"));
import { isCsvPath } from "./file-preview/csv";
import FilePreview from "./file-preview/FilePreview";
import { DockablePaneBar } from "../tabs/dockChromeSlot";
import { previewKindForPath } from "./file-preview/previewKind";
import {
  PreviewFullscreenButton,
  usePreviewFullscreen,
} from "./file-preview/PreviewFullscreenButton";
import { openInAppAllowed, openInAppNotice } from "@shared/open-in-app";
import { isRemotePath } from "@shared/remote";
import { isSecretFilePath } from "@shared/secret-files";
import { shareableKind } from "@shared/share";
import { SharePrompt, useSharePrompt } from "./share/ShareButton";
import ViewerBar, { ZoomChip, type BarNotice } from "./viewer-bar/ViewerBar";
import { fileBarShown, fileViewMenu, type FileMenuInput, type FileMenuKind } from "./viewer-bar/fileMenus";
import { FileTabBarContext, type FileTabBar } from "./viewer-bar/fileTabBar";
import { CsvBar } from "./viewer-bar/dataMenus";
import DocumentBar from "./viewer-bar/DocumentBar";
import { documentKind } from "./viewer-bar/documentMenus";
import {
  createViewerControlsStore,
  useViewerControls,
  ViewerControlsContext,
  type ViewerControlsStore,
} from "./viewer-bar/viewerControls";
import { zoomPercent } from "./zoom/zoom-math";
import { pathToFileUrl } from "../lib/pathToFileUrl";
import { useScrollMemory, ViewerMemoryContext, type ViewerMemory } from "./viewerMemory";
import {
  editorViewFor,
  holdEditorView,
  mergeEditorView,
  type EditorViewPatch,
  type EditorViewState,
} from "../tabs/editorView";
import { firstOpenMode } from "../tabs/fileViews";

// Path-based detection used to decide whether to expose the "Preview" toggle
// and listen for the markdown.togglePreview shortcut. Keeping this co-located
// with EditorPane avoids spreading MD-awareness across the codebase.
function isMarkdownPath(p: string): boolean {
  return /\.(md|markdown|mdown|mkd|mkdn)$/i.test(p);
}

type ViewMode = "edit" | "preview";

// Vim ex-commands (`:w`, `:q`, `:wq`, `:x`) and arrow→hjkl remaps are
// installed once at module load. Subsequent EditorPane mounts reuse them.
initVimGlobals();

// Imperative handle preserved for future consumers (search, reload). The
// current parent (EditorStack) doesn't grab a ref today, but exposing
// it keeps the migration path open without breaking anyone.
export interface EditorPaneHandle {
  setQuery: (q: string) => void;
  findNext: () => void;
  findPrevious: () => void;
  clearQuery: () => void;
  getSelection: () => string | null;
  getPath: () => string;
  reload: () => boolean;
  save: () => Promise<void>;
  focus: () => void;
}

interface Props {
  file: FsEntry;
  onDirtyChange?: (path: string, dirty: boolean) => void;
  onSaved?: (path: string) => void;
  onClose?: (path: string) => void;
  // Visibility controls autosave and fullscreen lifetime. A split can show
  // several editors, but only its focused pane receives global shortcuts.
  active?: boolean;
  focused?: boolean;
  // The view set in this tab before (EditorTab.view), and where changes go.
  view?: EditorViewState;
  onViewChange?: (path: string, patch: EditorViewPatch) => void;
  // Settings, "Markdown and HTML open in", as the window has already loaded
  // it: this pane's own preferences start from the defaults until they load,
  // and a file would first open in the other mode.
  markupOpenMode?: MarkupOpenMode;
}

const VIEW_SAVE_DELAY_MS = 250;

// How often a tab on screen looks whether its file changed on disk.
const DISK_CHECK_MS = 2000;

// How long View says "Copied": long enough to confirm, short enough not to
// linger if the user switches modes at once.
const NOTICE_MS = 1200;

// One object for the editor's life: @uiw/react-codemirror reconfigures the
// whole state whenever this prop's identity changes, which drops what was
// added on top (Go to line's open dialog) at every render of the pane.
const BASIC_SETUP = {
  lineNumbers: true,
  highlightActiveLineGutter: true,
  foldGutter: true,
  bracketMatching: true,
  closeBrackets: true,
  autocompletion: true,
  highlightActiveLine: true,
  highlightSelectionMatches: true,
  // The find bar replaces the stock search panel and its keys
  // (editor-cm/find.ts).
  searchKeymap: false,
};

// Full screen, the preview is a fixed layer over the whole renderer; the menus
// it opens (View, the Share prompt) are drawn on the page body and go above it.
const FULLSCREEN_Z = 10_000;
const FULLSCREEN_MENU_Z = FULLSCREEN_Z + 1;

function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

const EditorPane = forwardRef<EditorPaneHandle, Props>(function EditorPane(
  { file, onDirtyChange, onSaved, onClose, active = true, focused = active, view, onViewChange, markupOpenMode },
  ref,
) {
  const path = file.path;
  // A .env or key file opens as plain text: no preview, no share, no inline
  // completion. Its name says so at once; a link on the way to it (notes.html
  // pointing at a .env) only main can see, so nothing is previewed or offered
  // for sharing until main has answered for this path. When something in the
  // file's folder is created, deleted or renamed (the file swapped for a
  // link), main is asked again and the preview is covered until it answers.
  const nameSecret = isSecretFilePath(path);
  const [diskSecret, setDiskSecret] = useState<{ path: string; round: number; secret: boolean } | null>(null);
  const [secretRound, setSecretRound] = useState(0);
  useEffect(() => {
    if (nameSecret) return;
    const folder = path.replace(/\\/g, "/").replace(/\/[^/]*$/, "");
    return window.spark.fs.onChanged((event) => {
      const dirs = event.dirs.map((dir) => dir.replace(/\\/g, "/").replace(/\/+$/, ""));
      if (dirs.length === 0 || dirs.some((dir) => folder === dir || folder.startsWith(`${dir}/`))) {
        setSecretRound((round) => round + 1);
      }
    });
  }, [path, nameSecret]);
  useEffect(() => {
    if (nameSecret) return;
    let live = true;
    // Every file tab runs this as it mounts, so a preload that predates it
    // under `npm run dev` must not throw; no answer means secret, as a failed
    // check does.
    (window.spark.fs.isSecretFile?.(path) ?? Promise.resolve(true)).then(
      (secret) => live && setDiskSecret({ path, round: secretRound, secret }),
      () => live && setDiskSecret({ path, round: secretRound, secret: true }),
    );
    return () => {
      live = false;
    };
  }, [path, nameSecret, secretRound]);
  const secretKnown = nameSecret || diskSecret?.path === path;
  const secretRechecking = !nameSecret && secretKnown && diskSecret?.round !== secretRound;
  const secret = nameSecret || (diskSecret?.path === path && diskSecret.secret);
  const isMarkdown = useMemo(() => !secret && isMarkdownPath(path), [path, secret]);
  const isCsv = !secret && isCsvPath(path);
  const isNotebook = !secret && /\.ipynb$/i.test(path);
  const previewKind = useMemo(() => (secret ? null : previewKindForPath(path)), [path, secret]);
  // Image/pdf/media panes never mount CodeMirror or read text over IPC —
  // FilePreview loads them via file:// URLs. SVG and HTML are real markup,
  // so they keep the document flow and get the same Preview/Edit toggle as
  // markdown.
  const toggleKind = previewKind === "svg" || previewKind === "html";
  const previewOnly = previewKind !== null && !toggleKind;
  const hasViewToggle = isMarkdown || toggleKind || isCsv || isNotebook;

  // What the person set here (mode, zoom, scroll) is saved on the tab, so it
  // is back when this pane mounts again: a workspace switch unmounts it.
  // Mode is written at once and zoom once its burst settles. Scroll is not
  // written while someone reads: each write re-renders the app and rewrites
  // the saved layout. It waits here (read() sees it) until the pane is hidden
  // or unmounts, the window loses focus or is hidden, or the quit or sleep
  // save takes it (holdEditorView).
  const pathRef = useRef(path);
  pathRef.current = path;
  const viewRef = useRef(view);
  viewRef.current = view;
  const onViewChangeRef = useRef(onViewChange);
  onViewChangeRef.current = onViewChange;
  const pendingView = useRef<{ path: string; patch: EditorViewPatch } | null>(null);
  const pendingViewTimer = useRef<number | null>(null);
  const flushView = useCallback(() => {
    if (pendingViewTimer.current !== null) window.clearTimeout(pendingViewTimer.current);
    pendingViewTimer.current = null;
    const pending = pendingView.current;
    pendingView.current = null;
    if (pending) onViewChangeRef.current?.(pending.path, pending.patch);
  }, []);
  useEffect(() => flushView, [flushView]);
  const viewMemory = useMemo<ViewerMemory>(() => {
    const read = () => {
      const current = pathRef.current;
      const pending = pendingView.current;
      return pending && pending.path === current
        ? mergeEditorView(viewRef.current, current, pending.patch)
        : editorViewFor(viewRef.current, current);
    };
    const save = (patch: EditorViewPatch) => {
      const current = pathRef.current;
      if (pendingView.current && pendingView.current.path !== current) flushView();
      const before = pendingView.current?.patch;
      pendingView.current = {
        path: current,
        patch: { ...before, ...patch, ...(before?.scroll || patch.scroll ? { scroll: { ...before?.scroll, ...patch.scroll } } : {}) },
      };
      if (Object.keys(patch).every((key) => key === "scroll")) return;
      if (pendingViewTimer.current !== null) window.clearTimeout(pendingViewTimer.current);
      pendingViewTimer.current = window.setTimeout(flushView, VIEW_SAVE_DELAY_MS);
    };
    return { read, save };
  }, [flushView]);
  useEffect(() => {
    if (!active) flushView();
  }, [active, flushView]);
  useEffect(() => {
    const onHidden = () => {
      if (document.visibilityState === "hidden") flushView();
    };
    window.addEventListener("blur", flushView);
    document.addEventListener("visibilitychange", onHidden);
    const release = holdEditorView(flushView);
    return () => {
      window.removeEventListener("blur", flushView);
      document.removeEventListener("visibilitychange", onHidden);
      release();
    };
  }, [flushView]);

  // Data and visual documents open in preview; Markdown, HTML and SVG as
  // Settings says (markupOpenMode), unless the person chose otherwise for
  // this file.
  const { preferences, setPreference } = usePreferences();
  const defaultMode: ViewMode = isNotebook ? "preview" : firstOpenMode(
    isCsv ? "csv" : isMarkdown ? "markdown" : toggleKind ? "markup" : "other",
    markupOpenMode ?? preferences.markupOpenMode,
  );
  const [revealRequest, setRevealRequest] = useState(0);
  const requestedMode = useMemo(() => requestedEditorMode(path), [path, revealRequest]);
  const [viewMode, setViewModeState] = useState<ViewMode>(() =>
    requestedMode ?? viewMemory.read()?.mode ?? defaultMode,
  );
  const viewModeRef = useRef(viewMode);
  const [source, setSource] = useState(requestedMode === "edit");
  useEffect(() => {
    if (requestedMode !== "preview") setSource(requestedMode === "edit");
  }, [path, requestedMode, revealRequest]);
  viewModeRef.current = viewMode;
  // Preview, Edit and Source show one document: a switch carries the source
  // line at the top of the view over, in place of each one's own scroll.
  const placeRef = useRef<number | null>(null);
  const flushRef = useRef<() => void>(() => undefined);
  const keepPlace = useCallback(() => {
    if (!isMarkdownPath(pathRef.current)) return;
    const root = paneRef.current?.querySelector<HTMLElement>(".spark-markdown");
    const editor = cmRef.current?.view;
    placeRef.current = viewModeRef.current === "preview" ? (root ? previewPlace(root) : null) : editor ? editorPlace(editor) : null;
  }, []);
  const setViewMode = useCallback(
    (next: ViewMode) => {
      if (next !== viewModeRef.current) {
        keepPlace();
        if (placeRef.current !== null) {
          const none = { top: 0, left: 0, height: 0, width: 0 };
          viewMemory.save({ scroll: next === "preview" ? { preview: none } : { edit: none } });
        }
      }
      // The HTML and SVG previews read the file, not the editor's text.
      flushRef.current();
      setViewModeState(next);
      viewMemory.save({ mode: next });
      flushView();
    },
    [viewMemory, flushView, keepPlace],
  );
  // Markdown, HTML and code or text files carry the viewer bar and its View
  // menu; the viewer inside hands its zoom and tools up through this store.
  const barKind: FileMenuKind | null = isNotebook ? "notebook" : isMarkdown
    ? "markdown"
    : previewKind === "html"
      ? "html"
      : previewKind === null && !isCsv
        ? "code"
        : null;
  // PDF, Word and slides carry it too, with their page field (DocumentBar).
  const docKind = documentKind(previewKind);
  const controlsStore = useMemo(() => createViewerControlsStore(), []);
  const paneRef = useRef<HTMLDivElement>(null);
  const viewButtonRef = useRef<HTMLButtonElement>(null);
  // The Markdown preview's outline (View, Outline), kept on the tab like its mode.
  const [outlineOn, setOutlineOn] = useState(() => viewMemory.read()?.outline === true);
  useEffect(() => {
    setOutlineOn(viewMemory.read()?.outline === true);
  }, [path, viewMemory]);
  const toggleOutline = useCallback(() => {
    const next = viewMemory.read()?.outline !== true;
    setOutlineOn(next);
    viewMemory.save({ outline: next });
    flushView();
  }, [viewMemory, flushView]);
  // An HTML preview at phone, tablet and desktop widths (View, Phone, tablet
  // and desktop), the browser pane's sizes view, kept on the tab the same way.
  const [responsiveOn, setResponsiveOn] = useState(() => viewMemory.read()?.responsive === true);
  useEffect(() => {
    setResponsiveOn(viewMemory.read()?.responsive === true);
  }, [path, viewMemory]);
  const setResponsive = useCallback(
    (next: boolean) => {
      setResponsiveOn(next);
      viewMemory.save({ responsive: next });
      flushView();
    },
    [viewMemory, flushView],
  );
  const toggleResponsive = useCallback(() => setResponsive(viewMemory.read()?.responsive !== true), [setResponsive, viewMemory]);
  const closeResponsive = useCallback(() => setResponsive(false), [setResponsive]);
  // The word View shows after a copy, this tab's own and only one: a second
  // copy replaces the first and restarts its timer.
  const [notice, setNotice] = useState<BarNotice | null>(null);
  const noticeTimer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(noticeTimer.current), []);
  const say = useCallback((text: string, ok: boolean, ms = NOTICE_MS) => {
    setNotice({ text, ok });
    window.clearTimeout(noticeTimer.current);
    noticeTimer.current = window.setTimeout(() => setNotice(null), ms);
  }, []);
  const shareable = useMemo(() => !secret && shareableKind(path) !== null, [path, secret]);

  const cmRef = useRef<ReactCodeMirrorRef>(null);
  const wrapOn = resolveWordWrap(preferences.editorWordWrap, path);
  const wrapOnRef = useRef(wrapOn);
  wrapOnRef.current = wrapOn;
  const wrapShortcutLabel = commandHint(preferences.keybindings, "editor.toggleWordWrap");
  const wrapChord = useMemo(
    () => buildBindingTable(preferences.keybindings).find((b) => b.command.id === "editor.toggleWordWrap")?.chords[0],
    [preferences.keybindings],
  );
  const previewVisible = secretKnown && (previewOnly || (hasViewToggle && viewMode === "preview"));
  const htmlResponsiveOffered = previewKind === "html" && previewVisible && !isRemotePath(path);

  const isJson = previewKind === null && /\.(json|geojson)$/i.test(path);
  const { doc, dirty, conflict, onChange, save, reload, flush, checkDisk } = useDocument({
    path,
    onDirtyChange,
    // Read live prefs at debounce-schedule time so toggling autosave in
    // Settings applies to already-open tabs. prefsRef is assigned below,
    // before any editing can schedule an autosave.
    getAutosavePrefs: () => ({
      enabled: prefsRef.current.autosaveEnabled,
      delayMs: prefsRef.current.autosaveDelayMs,
    }),
    onAutosaved: (savedPath) => onSavedRef.current?.(savedPath),
    skip: previewOnly,
    syncContent: hasViewToggle || isJson,
  });
  // useDocument resets `doc` in an effect, so for one render after the path
  // changes it still holds the previous file: the path a doc object first
  // appeared with is the file it holds.
  const docRef = useRef<typeof doc | null>(null);
  const docPathRef = useRef(path);
  // The file's own text, line endings included, as of the last edit.
  const ownText = useRef("");
  if (docRef.current !== doc) {
    docRef.current = doc;
    docPathRef.current = path;
    if (doc.status === "ready") ownText.current = doc.content;
  }
  const codeVisible = doc.status === "ready" && (!hasViewToggle || viewMode === "edit");
  const writing = codeVisible && isMarkdown && secretKnown && !source;
  // Between Preview and Edit the editor stays mounted, out of sight: undo, the
  // cursor and the colours are there on the way back, and it covers the pane
  // until the preview has drawn.
  const [previewShown, setPreviewShown] = useState(false);
  const onPreviewShown = useCallback(() => setPreviewShown(true), []);
  const editorUsedFor = useRef<string | null>(null);
  if (codeVisible && (isMarkdown || toggleKind)) editorUsedFor.current = path;
  const editorKept = doc.status === "ready" && !codeVisible && editorUsedFor.current === path;
  const editorHidden = editorKept && (previewShown || !isMarkdown);
  useEffect(() => {
    if (viewMode === "edit") setPreviewShown(false);
    // Fetched ahead, so Edit is there at once when it is chosen.
    else if (isMarkdown) void import("./editor-cm/visualMarkdown").catch(() => {});
  }, [viewMode, isMarkdown]);
  const stalePreview = !!toggleKind && dirty && !preferences.autosaveEnabled && viewMode === "preview";
  // A JSON file on one line opens laid out to read. Decided once per file, so
  // it never turns on under someone typing.
  const [jsonView, setJsonView] = useState<{ path: string; on: boolean } | null>(null);
  const jsonAuto = useRef<{ path: string; on: boolean } | null>(null);
  if (isJson && doc.status === "ready" && docPathRef.current === path && jsonAuto.current?.path !== path) {
    jsonAuto.current = { path, on: requestedMode !== "edit" && isMinified(doc.content) };
  }
  const jsonOn = isJson && ((jsonView?.path === path ? jsonView : jsonAuto.current)?.on ?? false);
  const jsonOnRef = useRef(jsonOn);
  jsonOnRef.current = jsonOn;
  const readOnly = jsonOn || (doc.status === "ready" && doc.readOnly === true);
  const readOnlyRef = useRef(readOnly);
  readOnlyRef.current = readOnly;
  const content = doc.status === "ready" ? doc.content : "";
  const shownText = useMemo(() => (jsonOn ? formatJson(content) : editorText(content)), [jsonOn, content]);
  const changeText = useCallback((text: string, update: ViewUpdate) => {
    if (jsonOnRef.current) return;
    const own = ownText.current;
    ownText.current = own.includes("\r") ? applyChanges(own, update.changes) : text;
    onChange(ownText.current);
  }, [onChange]);
  // The code editor of a tab with the viewer bar: a code file, or Markdown and
  // HTML in Edit. It has full screen (F11), Go to line and its text size.
  const barEditor = barKind !== null && codeVisible;
  const fullscreenOffered = previewVisible || barEditor;
  const { fullscreen, toggleFullscreen } = usePreviewFullscreen(active && fullscreenOffered);
  const fullscreenAction = previewVisible ? (
    <PreviewFullscreenButton fullscreen={fullscreen} onToggle={toggleFullscreen} />
  ) : null;

  // Find in the editor: the bar floats over the CodeMirror host and drives
  // CodeMirror's search state (editor-cm/find.ts).
  const editorHostRef = useRef<HTMLDivElement>(null);
  const getView = useCallback(() => cmRef.current?.view ?? null, []);
  const findSession = useFindSession({
    rootRef: editorHostRef,
    enabled: codeVisible,
    readSelection: () => {
      const view = cmRef.current?.view;
      if (!view) return null;
      const { from, to } = view.state.selection.main;
      return seedFromSelection(view.state.sliceDoc(from, to));
    },
    fallbackFocus: () => cmRef.current?.view?.contentDOM ?? null,
  });
  const editorFind = useEditorFind(findSession, getView, editorHostRef, "Find in file");
  const findContext = useMemo(() => ({ active, focused }), [active, focused]);

  const reloadRef = useRef(reload);
  reloadRef.current = reload;
  flushRef.current = flush;
  // The inline-AI plugin fires `onStatus` on every transition (~every 350ms
  // while typing). We forward each status into <AIStatusFooter>, which owns
  // the `aiStatus` useState itself, so an AI tick re-renders only the footer
  // and never the <CodeMirror> host. The plugin captures `aiStatusRef.current`
  // once at mount; <AIStatusFooter> installs its setter into the ref so the
  // extensions array stays a stable identity (a new identity would make
  // @uiw/react-codemirror reconfigure the whole state).
  const aiStatusRef = useRef<(s: InlineAutocompleteStatus) => void>(() => undefined);

  // Theme is resolved asynchronously in the theme useEffect below:
  // EDITOR_THEME_EXT entries are now lazy loaders so the 6 non-active theme
  // packages stay out of the eager bundle. github-dark/github-light back the
  // default theme and are bundled eagerly, so the extensions useMemo can seed
  // the theme compartment synchronously for them — avoiding an unthemed first
  // paint. A non-default initial theme paints with the default for one frame
  // until its loader resolves.

  // Stabilize save + onSaved + path via refs so the extensions array never
  // changes identity — a new identity would make @uiw/react-codemirror
  // reconfigure the whole state, wiping the language compartment.
  const saveRef = useRef(save);
  saveRef.current = async () => {
    try {
      await save();
    } catch (error) {
      say(/EACCES|EPERM|EROFS/.test(String(error)) ? "This file is locked" : "Could not save", false, 4000);
      throw error;
    }
  };
  const onSavedRef = useRef(onSaved);
  onSavedRef.current = onSaved;
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const maySecretRef = useRef(true);
  maySecretRef.current = secret || !secretKnown || secretRechecking;

  const languageLabelRef = useRef<string | null>(languageLabel(path));
  useEffect(() => {
    languageLabelRef.current = languageLabel(path);
  }, [path]);

  const prefsRef = useRef(preferences);
  prefsRef.current = preferences;
  // F11 in the editor; null where the tab offers no full screen for it.
  const editorFullscreenRef = useRef<(() => void) | null>(null);
  editorFullscreenRef.current = barEditor ? toggleFullscreen : null;

  // Whiteboard (.coraboard) tabs render an editable board through FilePreview;
  // these adapters map its dirty/saved reports onto the editor-tab callbacks
  // so the strip's dirty dot and the shared git refresh keep working.
  const onDirtyChangeRef = useRef(onDirtyChange);
  onDirtyChangeRef.current = onDirtyChange;
  const handleWhiteboardDirty = useCallback((dirty: boolean) => {
    onDirtyChangeRef.current?.(pathRef.current, dirty);
  }, []);
  const handleWhiteboardSaved = useCallback((savedPath: string) => {
    onSavedRef.current?.(savedPath);
  }, []);

  const extensions = useMemo(
    () => [
      // basicSetup is added before user extensions by @uiw/react-codemirror,
      // so vim must be elevated to win the keymap when enabled.
      vimCompartment.of(prefsRef.current.vimMode ? Prec.highest(vim()) : []),
      vimHandlersExtension(() => ({
        save: () => {
          void (async () => {
            await saveRef.current();
            onSavedRef.current?.(pathRef.current);
          })();
        },
        close: () => onCloseRef.current?.(pathRef.current),
      })),
      ...buildSharedExtensions(),
      editorFind.extension,
      // Seed with the synchronously-available default-theme extension; the
      // theme useEffect reconfigures to the real (possibly lazy-loaded)
      // theme once its loader resolves.
      themeCompartment.of(
        prefsRef.current.editorTheme === "github-light"
          ? githubLight
          : githubDark,
      ),
      languageCompartment.of([]),
      readOnlyCompartment.of([]),
      wrapCompartment.of(
        resolveWordWrap(prefsRef.current.editorWordWrap, pathRef.current)
          ? EditorView.lineWrapping
          : [],
      ),
      inlineCompletion({
        getPrefs: () => ({
          // A .env or key file's text never goes to the completion model.
          enabled: prefsRef.current.inlineAutocompleteEnabled && !maySecretRef.current,
          modelId: prefsRef.current.inlineAutocompleteModelId,
          delayMs: prefsRef.current.inlineAutocompleteDelayMs,
        }),
        getPath: () => pathRef.current,
        getLanguage: () => languageLabelRef.current,
        onStatus: (s) => aiStatusRef.current(s),
      }),
      editorZoomCompartment.of([]),
      // The editor's own keys, so they act only while it has focus and never
      // reach past it: a terminal keeps Ctrl+G (an agent CLI's external
      // editor) and a browser tab keeps F11. Above the find bar's Ctrl+G
      // (find next on Windows and Linux, where F3 and Enter still do it).
      Prec.highest(
        keymap.of([
          { key: "Ctrl-g", run: gotoLine, preventDefault: true },
          {
            key: "F11",
            run: () => {
              const toggle = editorFullscreenRef.current;
              toggle?.();
              return toggle !== null;
            },
          },
        ]),
      ),
      keymap.of([
        {
          key: "Mod-s",
          preventDefault: true,
          run: () => {
            void (async () => {
              await saveRef.current();
              onSavedRef.current?.(pathRef.current);
            })();
            return true;
          },
        },
      ]),
    ],
    // Intentionally empty: extensions array is stable for the editor's
    // lifetime; preference changes are pushed through compartments below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );

  // Vim mode toggle.
  useEffect(() => {
    const view = cmRef.current?.view;
    if (!view) return;
    view.dispatch({
      effects: vimCompartment.reconfigure(
        preferences.vimMode ? Prec.highest(vim()) : [],
      ),
    });
  }, [preferences.vimMode]);

  const stopEditScrollRestoreRef = useRef<() => void>(() => undefined);
  const editorZoom = useEditorZoom({
    path,
    getView,
    hostRef: editorHostRef,
    memory: viewMemory,
    store: controlsStore,
    enabled: barEditor,
    onMove: () => stopEditScrollRestoreRef.current(),
  });

  // A view is built from the seed above, which knows neither the saved
  // preference nor the file, and it appears a frame after its props change, so
  // it takes its wrap and text size when it is created. The effects below keep
  // them current.
  const onCreateEditor = useCallback(
    (view: EditorView) => {
      view.dispatch({
        effects: [
          wrapCompartment.reconfigure(wrapOnRef.current ? EditorView.lineWrapping : []),
          readOnlyCompartment.reconfigure(EditorState.readOnly.of(readOnlyRef.current)),
        ],
      });
      editorFind.onViewCreated();
      editorZoom.attach(view);
      cmScrollerRef.current = view.scrollDOM;
      setCmViews((count) => count + 1);
    },
    [editorFind.onViewCreated, editorZoom.attach],
  );
  // The editor's own scroll, beside the preview's.
  const cmScrollerRef = useRef<HTMLElement | null>(null);
  const [cmViews, setCmViews] = useState(0);
  // The view whose language is in, and whether for formatted writing. Shown
  // before that, Markdown would flash as plain code and then change size.
  const [dressed, setDressed] = useState<{ view: number; writing: boolean } | null>(null);
  const undressed = writing && !(dressed?.view === cmViews && dressed.writing);
  const stopEditScrollRestore = useScrollMemory({
    rootRef: editorHostRef,
    scrollerRef: cmScrollerRef,
    surface: "edit",
    enabled: codeVisible && cmViews > 0,
    instance: cmViews,
    memory: viewMemory,
  });
  stopEditScrollRestoreRef.current = stopEditScrollRestore;

  useEffect(() => {
    cmRef.current?.view?.dispatch({ effects: readOnlyCompartment.reconfigure(EditorState.readOnly.of(readOnly)) });
  }, [readOnly]);

  // Text that changed outside the editor (on disk, a box ticked in Preview)
  // goes in as the smallest change, before CodeMirror's wrapper would replace
  // the whole document and lose the cursor and the scroll.
  useLayoutEffect(() => {
    const view = cmRef.current?.view;
    if (!view || docRef.current !== doc || doc.status !== "ready" || jsonOnRef.current || content !== ownText.current) return;
    const before = view.state.doc.toString();
    if (before === shownText) return;
    let from = 0;
    const most = Math.min(before.length, shownText.length);
    while (from < most && before[from] === shownText[from]) from++;
    let end = 0;
    while (end < most - from && before[before.length - 1 - end] === shownText[shownText.length - 1 - end]) end++;
    view.dispatch({
      changes: { from, to: before.length - end, insert: shownText.slice(from, shownText.length - end) },
      annotations: ExternalChange.of(true),
    });
  }, [doc, content, shownText]);

  // Word wrap follows the preference, or the file type while it is "auto".
  useEffect(() => {
    const view = cmRef.current?.view;
    if (!view) return;
    view.dispatch({
      effects: wrapCompartment.reconfigure(wrapOn ? EditorView.lineWrapping : []),
    });
  }, [wrapOn]);

  // Alt+Z (editor.toggleWordWrap) saves an explicit choice, the opposite of
  // what this file does now, so it wins over the file-type default.
  const toggleWrap = useCallback(() => {
    void setPreference("editorWordWrap", wrapOn ? "off" : "on");
  }, [setPreference, wrapOn]);
  useEffect(() => {
    const onToggle = () => {
      if (!focused || !codeVisible) return;
      toggleWrap();
    };
    window.addEventListener("spark:editor.toggleWordWrap", onToggle);
    return () => window.removeEventListener("spark:editor.toggleWordWrap", onToggle);
  }, [focused, codeVisible, toggleWrap]);

  // Theme swap — EDITOR_THEME_EXT entries are lazy loaders, so resolve the
  // selected theme's promise and reconfigure once it lands. The eagerly
  // bundled github-dark/github-light loaders resolve synchronously (no
  // visible delay); the other 6 resolve after their chunk loads.
  useEffect(() => {
    let cancelled = false;
    const loadTheme =
      EDITOR_THEME_EXT[preferences.editorTheme] ??
      EDITOR_THEME_EXT["github-dark"];
    void loadTheme().then((ext) => {
      if (cancelled) return;
      const view = cmRef.current?.view;
      if (!view) return;
      view.dispatch({
        effects: themeCompartment.reconfigure(ext),
      });
    });
    return () => {
      cancelled = true;
    };
  }, [preferences.editorTheme]);

  // Language pack — dynamic-import per file extension.
  useEffect(() => {
    let cancelled = false;
    if (!codeVisible) return;
    const language = writing
      ? import("./editor-cm/visualMarkdown").then(m => m.visualMarkdown(() => pathRef.current))
      : resolveLanguage(path);
    void language.catch(() => null).then((ext) => {
      if (cancelled) return;
      const view = cmRef.current?.view;
      if (!view) return;
      const place = placeRef.current;
      placeRef.current = null;
      view.dispatch({
        effects: [
          languageCompartment.reconfigure(ext ?? []),
          ...(place === null ? [] : [scrollEditorTo(view, place)]),
        ],
      });
      setDressed({ view: cmViews, writing });
    });
    return () => {
      cancelled = true;
    };
  }, [path, codeVisible, writing, cmViews]);

  // A link to path:line opens the file and asks for that line. The view
  // mounts a frame or two after the document is ready, so the reveal waits
  // for it instead of being dropped.
  useEffect(() => {
    const onReveal = (event: Event) => {
      if ((event as CustomEvent<{ path?: string }>).detail?.path === path) {
        setRevealRequest((count) => count + 1);
      }
    };
    window.addEventListener(EDITOR_REVEAL_EVENT, onReveal);
    return () => window.removeEventListener(EDITOR_REVEAL_EVENT, onReveal);
  }, [path]);
  // An explicit presentation is temporary. Keep the saved view and any
  // in-progress edit intact, even when the file is already open.
  useEffect(() => {
    if (requestedMode === "preview") {
      if (requestedEditorMode(path) === "preview") takeEditorReveal(path);
      if (dirty) return;
    }
    setViewModeState(requestedMode ?? viewMemory.read()?.mode ?? defaultMode);
  }, [path, defaultMode, viewMemory, revealRequest, requestedMode]);
  // It also waits for the restore of the saved scroll to start (cmViews; the
  // restore's effect runs before this one), so the stop below always ends it
  // and the linked line wins over the place saved on the tab.
  useEffect(() => {
    if (!codeVisible || cmViews === 0) return;
    let frame = 0;
    let attempts = 0;
    const reveal = () => {
      const view = cmRef.current?.view;
      if (!view) {
        if (attempts++ < 30) frame = requestAnimationFrame(reveal);
        return;
      }
      const target = takeEditorReveal(path);
      if (!target) return;
      const offset = revealOffset(view.state.doc, target);
      view.dispatch({
        selection: { anchor: offset },
        effects: EditorView.scrollIntoView(offset, { y: "center" }),
      });
      stopEditScrollRestore();
      view.focus();
    };
    reveal();
    return () => cancelAnimationFrame(frame);
  }, [path, codeVisible, cmViews, revealRequest, stopEditScrollRestore]);

  // Autosave flush points: a pending debounce fires immediately when the
  // window loses focus or this pane goes inactive (tab switch), so edits
  // aren't left unsaved while the user is looking elsewhere.
  useEffect(() => {
    const onBlur = () => flushRef.current();
    window.addEventListener("blur", onBlur);
    return () => window.removeEventListener("blur", onBlur);
  }, []);
  useEffect(() => {
    if (!active) flushRef.current();
  }, [active]);
  useEffect(() => {
    if (!active || previewOnly) return;
    const check = () => {
      if (document.visibilityState === "visible") void checkDisk();
    };
    check();
    window.addEventListener("focus", check);
    const timer = isRemotePath(path) ? undefined : window.setInterval(check, DISK_CHECK_MS);
    return () => {
      window.removeEventListener("focus", check);
      window.clearInterval(timer);
    };
  }, [active, previewOnly, path, checkDisk]);

  // Hidden and unfocused split siblings must ignore the global shortcut.
  useEffect(() => {
    if (!hasViewToggle) return;
    const onToggle = () => {
      if (!focused) return;
      setViewMode(viewModeRef.current === "edit" ? "preview" : "edit");
    };
    window.addEventListener("spark:markdown.togglePreview", onToggle);
    return () =>
      window.removeEventListener("spark:markdown.togglePreview", onToggle);
  }, [hasViewToggle, focused, setViewMode]);

  // The Share prompt reads the buffer when it opens, so it shares what is on
  // screen, unsaved edits included, and only once doc is this pane's file.
  const shareReady = shareable && secretKnown && !secretRechecking && doc.status === "ready" && docPathRef.current === path;
  const getShareText = useCallback(
    () => (docRef.current?.status === "ready" ? docRef.current.content : ""),
    [],
  );

  const sharePrompt = useSharePrompt(path, shareReady);

  // Copy to the system clipboard.
  const copyWith = useCallback(async (write: () => Promise<unknown>) => {
    try {
      await write();
      say("Copied", true);
    } catch {
      // Clipboard may be unavailable in some Electron contexts; fail quietly
      // rather than throwing into the React tree.
    }
  }, [say]);
  const copyText = useCallback((text: string) => copyWith(() => navigator.clipboard.writeText(text)), [copyWith]);
  // Open in default app: offered for a local file of a type on the allow
  // list; main checks the file again and says why when it does not open it.
  const openInApp = useCallback(() => {
    window.spark.fs.openInDefaultApp(path).then(
      (result) => {
        if (!result.ok) say(openInAppNotice(result.reason), false);
      },
      () => say(openInAppNotice("failed"), false),
    );
  }, [path, say]);
  const offerOpenInApp = !isRemotePath(path) && openInAppAllowed(path);
  // Main ignores a remote path, so the row is not offered for one.
  const reveal = isRemotePath(path) ? null : () => void window.spark.fs.revealInOS(path).catch(() => {});
  // Editable previews share their buffer with the source editor.
  const handleCopy = useCallback(async () => {
    if (doc.status !== "ready") return;
    const view = cmRef.current?.view;
    await copyText(view && !jsonOnRef.current ? view.state.doc.toString() : doc.content);
  }, [doc, copyText]);
  const copyRichText = useCallback(async () => {
    if (doc.status !== "ready") return;
    const text = doc.content;
    await copyWith(async () => (await import("./markdown-preview/richText")).copyMarkdownAsRichText(text));
  }, [doc, copyWith]);

  const focusEditor = useCallback(() => {
    cmRef.current?.view?.focus();
  }, []);

  useImperativeHandle(
    ref,
    () => ({
      setQuery: (q: string) => {
        const view = cmRef.current?.view;
        if (!view) return;
        view.dispatch({
          effects: setSearchQuery.of(new SearchQuery({ search: q, caseSensitive: false })),
        });
        if (q) findNext(view);
      },
      findNext: () => {
        const view = cmRef.current?.view;
        if (view) findNext(view);
      },
      findPrevious: () => {
        const view = cmRef.current?.view;
        if (view) findPrevious(view);
      },
      clearQuery: () => {
        const view = cmRef.current?.view;
        if (!view) return;
        view.dispatch({
          effects: setSearchQuery.of(new SearchQuery({ search: "" })),
        });
      },
      getSelection: () => {
        const view = cmRef.current?.view;
        if (!view) return null;
        const { from, to } = view.state.selection.main;
        if (from === to) return null;
        return view.state.sliceDoc(from, to);
      },
      getPath: () => path,
      reload: () => reloadRef.current(),
      save: () => saveRef.current(),
      focus: focusEditor,
    }),
    [path, focusEditor],
  );

  const [notebookBackground, setNotebookBackground] = useState<FileTabBar["background"]["value"]>(() => {
    try {
      const value = localStorage.getItem("codara.notebookBackground");
      if (value === "paper" || value === "charcoal") return value;
    } catch { /* Storage is optional. */ }
    return "theme";
  });
  const background: FileTabBar["background"] = isNotebook ? {
    value: notebookBackground,
    set: value => {
      setNotebookBackground(value);
      try { localStorage.setItem("codara.notebookBackground", value); } catch { /* Keep the tab choice. */ }
    },
  } : {
    value: preferences.readerBackground,
    set: value => void setPreference("readerBackground", value),
  };
  const menuInput: Omit<FileMenuInput, "zoom" | "reload" | "devTools"> | null = barKind && {
    background,
    kind: barKind,
    preview: previewVisible,
    fullscreen: fullscreenOffered ? fullscreen : null,
    wrap: codeVisible ? { on: wrapOn, chord: wrapChord } : null,
    outline: isMarkdown && previewVisible ? outlineOn : null,
    formatted: isJson && codeVisible ? jsonOn : null,
    readingStyle: isMarkdown && previewVisible ? {
      value: preferences.markdownStyle,
      set: style => void setPreference("markdownStyle", style),
    } : undefined,
    // A page over SSH has no preview to show at other widths.
    responsive: htmlResponsiveOffered ? responsiveOn : null,
    findChord: FIND_CHORD,
    canShare: shareReady && sharePrompt.available,
    canCopySource: doc.status === "ready",
    remote: isRemotePath(path),
    platform: navigator.platform,
    run: {
      toggleFullscreen,
      toggleWrap,
      share: sharePrompt.show,
      copySource: () => void handleCopy(),
      copyRichText: () => void copyRichText(),
      toggleOutline,
      toggleFormatted: () => setJsonView({ path, on: !jsonOn }),
      toggleResponsive,
      copyPath: () => void copyText(path),
      openInApp: offerOpenInApp ? openInApp : undefined,
      reveal: () => void window.spark.fs.revealInOS(path).catch(() => {}),
      openInBrowser: () => void window.spark.openInNewPreview(pathToFileUrl(path)).catch(() => {}),
      find: () => openFindIn(paneRef.current),
      goToLine: () => {
        const view = cmRef.current?.view;
        if (view) gotoLine(view);
      },
    },
  };
  // What the tab gives a viewer that draws its own bar (fileTabBar.tsx).
  const fileTab: FileTabBar = {
    background,
    path,
    platform: navigator.platform,
    shown: active,
    fullscreen,
    toggleFullscreen,
    boundsRef: paneRef,
    notice,
    say,
    menuZIndex: fullscreen ? FULLSCREEN_MENU_Z : undefined,
    copyPath: () => void copyText(path),
    copyText: (text) => void copyText(text),
    openInApp: offerOpenInApp ? openInApp : null,
    reveal,
    find: () => openFindIn(paneRef.current),
  };

  const pane = (
    <div
      ref={paneRef}
      style={{
        background: "var(--bg)",
        display: "flex",
        flexDirection: "column",
        minHeight: 0,
        minWidth: 0,
        overflow: "hidden",
        flex: 1,
      }}
    >
      <div
        style={{
          flex: 1,
          minHeight: 0,
          minWidth: 0,
          display: "flex",
          flexDirection: "column",
          background: "var(--bg)",
          position: fullscreen ? "fixed" : "relative",
          inset: fullscreen ? 0 : undefined,
          zIndex: fullscreen ? FULLSCREEN_Z : undefined,
          boxShadow: fullscreen
            ? "0 0 0 1px var(--rule), 0 24px 80px rgba(0,0,0,0.42)"
            : undefined,
        }}
      >
        {menuInput && fileBarShown(menuInput.kind, doc.status, previewVisible) && (
          <FileBar
            store={controlsStore}
            menu={menuInput}
            // Edit has nothing to show for a page the editor cannot read.
            control={
              hasViewToggle && (doc.status === "ready" || doc.status === "loading") ? (
                <ModeSwitch mode={viewMode} onSetMode={setViewMode} notebook={isNotebook} markdown={isMarkdown ? { source, setSource: next => { if (next !== source) keepPlace(); setSource(next); } } : undefined} />
              ) : null
            }
            viewButtonRef={viewButtonRef}
            boundsRef={paneRef}
            notice={notice}
            fullscreen={fullscreen}
            shown={active}
          />
        )}
        {docKind && secretKnown && (
          <DocumentBar
            store={controlsStore}
            menu={{
              fullscreen,
              findChord: FIND_CHORD,
              platform: navigator.platform,
              run: {
                toggleFullscreen,
                copyPath: () => void copyText(path),
                copy: (text) => void copyText(text),
                noText: () => say("No text to copy", false),
                openInApp: offerOpenInApp ? openInApp : undefined,
                reveal: reveal ?? undefined,
                find: () => openFindIn(paneRef.current),
              },
            }}
            viewButtonRef={viewButtonRef}
            boundsRef={paneRef}
            notice={notice}
            fullscreen={fullscreen}
            menuZIndex={fullscreen ? FULLSCREEN_MENU_Z : undefined}
            shown={active}
          />
        )}
        {/* Drawn on the page body, a hidden tab's prompt would float over the
            tab in front and take its Escape: it stays mounted, keeping where
            it was (a link already made), and is drawn only while its tab is shown. */}
        {shareReady && sharePrompt.available && sharePrompt.open && (
          <SharePrompt
            key={path}
            shown={active}
            anchorRef={viewButtonRef}
            path={path}
            getText={getShareText}
            onClose={sharePrompt.close}
            zIndex={fullscreen ? FULLSCREEN_MENU_Z : undefined}
          />
        )}
        {isCsv && doc.status === "ready" && (
          <CsvBar
            tab={fileTab}
            controls={controlsStore}
            table={viewMode === "preview"}
            control={<ModeSwitch mode={viewMode} onSetMode={setViewMode} table />}
            wrap={codeVisible ? { on: wrapOn, chord: wrapChord } : null}
            toggleWrap={toggleWrap}
          />
        )}
        {!menuInput && !isCsv && hasViewToggle && doc.status === "ready" && (
          <MarkdownToolbar
            mode={viewMode}
            copied={notice?.ok === true}
            onCopy={handleCopy}
            onSetMode={setViewMode}
            fullscreenAction={viewMode === "preview" ? fullscreenAction : null}
            forceLocalToolbar={fullscreen}
          />
        )}
        {previewOnly && secretKnown && (
          <FilePreview
            path={path}
            kind={previewKind!}
            toolbarAction={fullscreenAction}
            forceLocalToolbar={fullscreen}
            onWhiteboardDirtyChange={handleWhiteboardDirty}
            onWhiteboardSaved={handleWhiteboardSaved}
          />
        )}
        {toggleKind && secretKnown && viewMode === "preview" && (
          <FilePreview
            path={path}
            kind={previewKind!}
            // Mounted only while the tab is on screen, as in the browser pane,
            // so a hidden tab runs no extra pages.
            htmlResponsive={htmlResponsiveOffered && responsiveOn && active ? { onClose: closeResponsive } : undefined}
          />
        )}
        {doc.status === "ready" && conflict && (
          <div
            style={{
              display: "flex",
              alignItems: "center",
              gap: 10,
              padding: "6px 12px",
              flex: "0 0 auto",
              background: "color-mix(in oklch, var(--warn) 12%, var(--panel))",
              borderBottom: "1px solid var(--rule-soft)",
              fontSize: 12,
            }}
          >
            <span style={{ color: "var(--warn)", fontWeight: 600 }}>File changed on disk</span>
            <span style={{ color: "var(--muted)" }}>
              Autosave paused so your edits aren&apos;t lost.
            </span>
            <span style={{ flex: 1 }} />
            <button
              className="spark-btn"
              style={{ fontSize: 11, padding: "2px 10px" }}
              onClick={() => reloadRef.current(true)}
            >
              Reload from disk
            </button>
            <button
              className="spark-btn"
              style={{ fontSize: 11, padding: "2px 10px" }}
              onClick={() => {
                void (async () => {
                  await saveRef.current();
                  onSavedRef.current?.(pathRef.current);
                })();
              }}
            >
              Keep my edits
            </button>
          </div>
        )}
        {previewKind === null && doc.status === "loading" && <EditorMessage text="Loading file..." />}
        {!previewOnly && doc.status === "error" && <EditorMessage text={doc.message} danger />}
        {previewKind === null && doc.status === "binary" && (
          <EditorBanner
            title="Binary file"
            detail={`${formatBytes(doc.size)} - preview not supported.`}
          />
        )}
        {previewKind === null && doc.status === "toolarge" && (
          <EditorBanner
            title="File too large"
            detail={`${formatBytes(doc.size)} exceeds the ${formatBytes(doc.limit)} editor limit.`}
          />
        )}
        {doc.status === "ready" && isNotebook && previewVisible && (
          <Suspense fallback={<EditorMessage text="Opening notebook..." />}>
            <JupyterNotebook key={path} path={path} text={doc.content} background={background.value}
              onChange={onChange} onSource={() => setViewMode("edit")} onSave={async () => {
                await saveRef.current();
                onSavedRef.current?.(pathRef.current);
              }} />
          </Suspense>
        )}
        {doc.status === "ready" && isMarkdown && secretKnown && viewMode === "preview" && (
          <Suspense fallback={null}>
            <MarkdownPreview key={path} text={doc.content} basePath={path} outline={outlineOn} readingStyle={preferences.markdownStyle} background={background.value}
              onChange={readOnly ? undefined : onChange} onSave={async () => {
                await saveRef.current();
                onSavedRef.current?.(pathRef.current);
              }} placeRef={placeRef} onShown={onPreviewShown} />
          </Suspense>
        )}
        {doc.status === "ready" && isCsv && secretKnown && (
          <div style={{ display: viewMode === "preview" ? "flex" : "none", flex: 1, minHeight: 0, minWidth: 0 }}>
            <Suspense fallback={<EditorMessage text="Preparing table..." />}>
              <CsvPreview
                background={background.value}
                key={path}
                path={path}
                text={doc.content}
                onChange={onChange}
                dirty={dirty}
                onSave={async () => {
                  await saveRef.current();
                  onSavedRef.current?.(pathRef.current);
                }}
              />
            </Suspense>
          </div>
        )}
        {secretRechecking && previewVisible && (
          // The file may have been swapped for a link to a .env: nothing of
          // the preview shows until main says it is still not a secret.
          <div aria-hidden style={{ position: "absolute", inset: 0, zIndex: 5, background: "var(--bg)" }} />
        )}
        {(codeVisible || editorKept) && (
          <div
            ref={editorHostRef}
            className="codara-find-host codara-editor-host"
            data-reader-background={isMarkdown && !source ? background.value : undefined}
            style={editorHidden ? { position: "absolute", inset: 0, visibility: "hidden" } : undressed ? { opacity: 0 } : undefined}
          >
            <CodeMirror
              key={jsonOn ? "formatted" : "text"}
              ref={cmRef}
              value={shownText}
              onChange={changeText}
              onCreateEditor={onCreateEditor}
              extensions={extensions}
              theme="none"
              height="100%"
              style={{ flex: 1, minHeight: 0, height: "100%" }}
              basicSetup={BASIC_SETUP}
            />
            {editorFind.bar && <FindBar {...editorFind.bar} />}
          </div>
        )}
      </div>

      <div
        style={{
          flex: "0 0 22px",
          height: 22,
          display: "flex",
          alignItems: "center",
          gap: 14,
          padding: "0 12px",
          background: "var(--panel)",
          color: "var(--muted)",
          fontSize: 11,
          borderTop: "1px solid var(--rule-soft)",
          boxShadow: "var(--lift-hi)",
        }}
      >
        {preferences.vimMode && doc.status === "ready" && (
          <span
            style={{
              fontFamily: "var(--font-mono)",
              textTransform: "uppercase",
              letterSpacing: "0.08em",
              color: "var(--muted-2)",
            }}
          >
            VIM
          </span>
        )}
        {writing && !readOnly && <span>Type / on a new line to insert a block</span>}
        {codeVisible && jsonOn && (
          <span>
            Formatted to read.{" "}
            <button type="button" style={{ padding: 0, border: 0, background: "none", font: "inherit", color: "var(--accent-text)" }} onClick={() => setJsonView({ path, on: false })}>Edit the original</button>
          </span>
        )}
        {stalePreview && <span>Save to see your last changes here</span>}
        {doc.status === "ready" && doc.readOnly && <span>Read only: this file has broken characters</span>}
        <span style={{ flex: 1 }} />
        {doc.status === "ready" && codeVisible && !menuInput && !isCsv && (
          <button
            type="button"
            // Keep the editor focused: a click must not steal typing, and
            // Space or Enter would otherwise toggle the control again.
            onMouseDown={(e) => e.preventDefault()}
            onClick={toggleWrap}
            aria-pressed={wrapOn}
            aria-label="Word wrap"
            title={`Word wrap ${wrapOn ? "on" : "off"} (${wrapShortcutLabel})`}
            style={{
              background: "transparent",
              border: "none",
              padding: 0,
              cursor: "default",
              fontFamily: "var(--font-mono)",
              fontSize: "inherit",
              textTransform: "uppercase",
              letterSpacing: "0.08em",
              color: wrapOn ? "var(--ink)" : "var(--muted-2)",
            }}
          >
            Wrap
          </button>
        )}
        <AIStatusFooter
          statusRef={aiStatusRef}
          enabled={preferences.inlineAutocompleteEnabled}
        />
        {dirty && (
          <span
            title="Unsaved changes"
            style={{
              display: "inline-flex",
              alignItems: "center",
              gap: 6,
              color: "var(--warn)",
            }}
          >
            <span
              aria-hidden
              style={{
                width: 6,
                height: 6,
                borderRadius: "50%",
                background: "var(--warn)",
                boxShadow: "0 0 0 3px color-mix(in oklch, var(--warn) 18%, transparent)",
              }}
            />
            <span
              style={{
                textTransform: "uppercase",
                letterSpacing: "0.08em",
                fontWeight: 600,
              }}
            >
              Modified
            </span>
          </span>
        )}
      </div>
    </div>
  );
  // Tells the previews inside whether this pane is on screen and focused,
  // which decides where Ctrl+F goes when focus is outside every document.
  return (
    <DocumentFindContext.Provider value={findContext}>
      <ViewerMemoryContext.Provider value={viewMemory}>
        <ViewerControlsContext.Provider value={controlsStore}>
          <FileTabBarContext.Provider value={fileTab}>{pane}</FileTabBarContext.Provider>
        </ViewerControlsContext.Provider>
      </ViewerMemoryContext.Provider>
    </DocumentFindContext.Provider>
  );
});

export default EditorPane;

function EditorMessage({ text, danger = false }: { text: string; danger?: boolean }) {
  return (
    <div
      style={{
        flex: 1,
        display: "flex",
        flexDirection: "column",
        alignItems: "center",
        justifyContent: "center",
        gap: 6,
        padding: 24,
        textAlign: "center",
      }}
    >
      <div
        className="spark-eyebrow"
        style={{ color: danger ? "var(--danger)" : "var(--muted)" }}
      >
        {danger ? "Error" : "Loading"}
      </div>
      <div style={{ color: danger ? "var(--danger)" : "var(--ink-dim)", fontSize: 12 }}>
        {text}
      </div>
    </div>
  );
}

// Dedicated footer slot that OWNS the `aiStatus` state. The inline-AI plugin
// pushes a new status on every transition (~every 350ms while typing); by
// keeping the useState here — instead of in EditorPane — an AI tick re-renders
// only this small component, never the <CodeMirror> host above it.
//
// `statusRef` is the same ref the inline-AI plugin's `onStatus` callback
// forwards into; we install our setter into it on mount so EditorPane's
// stable extensions array never has to change identity.
function AIStatusFooter({
  statusRef,
  enabled,
}: {
  statusRef: React.MutableRefObject<(s: InlineAutocompleteStatus) => void>;
  enabled: boolean;
}) {
  const [aiStatus, setAiStatus] = useState<InlineAutocompleteStatus | null>(
    null,
  );
  // Point the plugin's status callback at our local setter. The plugin
  // captured `statusRef.current` once at EditorPane mount, so reassigning
  // `.current` here re-targets it without touching the extensions array.
  useEffect(() => {
    statusRef.current = (s) => setAiStatus(s);
  }, [statusRef]);

  return <AIStatusBadge status={aiStatus} enabled={enabled} />;
}

function AIStatusBadge({
  status,
  enabled,
}: {
  status: InlineAutocompleteStatus | null;
  enabled: boolean;
}) {
  if (!enabled) return null;
  if (!status) return null;
  if (status.kind === "ok" || status.kind === "disabled") return null;

  let color = "var(--muted)";
  let text: string;
  switch (status.kind) {
    case "no-api-key":
      color = "var(--danger, #e06c75)";
      text = "Inline AI needs a configured OpenRouter key";
      break;
    case "no-model":
      color = "var(--danger, #e06c75)";
      text = "AI: model needed (Settings → Editor)";
      break;
    case "requesting":
      text = "AI: …";
      break;
    case "error": {
      color = "var(--danger, #e06c75)";
      const detail = status.detail.length > 80 ? status.detail.slice(0, 77) + "…" : status.detail;
      text = `AI: ${detail}`;
      break;
    }
  }
  return (
    <span
      title={status.kind === "error" ? status.detail : undefined}
      style={{
        color,
        fontFamily: "var(--font-mono)",
        fontSize: 10,
        maxWidth: 420,
        overflow: "hidden",
        textOverflow: "ellipsis",
        whiteSpace: "nowrap",
      }}
    >
      {text}
    </span>
  );
}

// The viewer bar of a Markdown, HTML or code file. Only it reads the zoom and
// tools the viewer hands up, so a zoom step does not re-render the editor.
function FileBar({
  store,
  menu,
  control,
  viewButtonRef,
  boundsRef,
  notice,
  fullscreen,
  shown,
}: {
  store: ViewerControlsStore;
  menu: Omit<FileMenuInput, "zoom" | "reload" | "devTools">;
  control: React.ReactNode;
  viewButtonRef: React.RefObject<HTMLButtonElement>;
  boundsRef: React.RefObject<HTMLElement | null>;
  notice: BarNotice | null;
  fullscreen: boolean;
  shown: boolean;
}) {
  const controls = useViewerControls(store);
  const zoom = menu.preview ? controls.zoom : menu.wrap ? controls.editorZoom : undefined;
  return (
    <ViewerBar
      control={control}
      chip={
        zoom ? (
          <ZoomChip
            text={zoomPercent(zoom.level)}
            onReset={() => {
              zoom.apply("reset");
              zoom.focus();
            }}
          />
        ) : null
      }
      menu={fileViewMenu({ ...menu, zoom: zoom ?? null, reload: controls.reload, devTools: controls.devTools })}
      viewButtonRef={viewButtonRef}
      boundsRef={boundsRef}
      notice={notice}
      forceLocal={fullscreen}
      shown={shown}
      menuZIndex={fullscreen ? FULLSCREEN_MENU_Z : undefined}
    />
  );
}

// Slim top bar of the SVG files, which keep it until their own turn in the
// viewer bar: copy icon + a Preview/Edit segmented control.
function MarkdownToolbar({
  mode,
  copied,
  onCopy,
  onSetMode,
  fullscreenAction,
  forceLocalToolbar,
}: {
  mode: ViewMode;
  copied: boolean;
  onCopy: () => void;
  onSetMode: (next: ViewMode) => void;
  fullscreenAction?: React.ReactNode;
  forceLocalToolbar?: boolean;
}) {
  return (
    <DockablePaneBar style={{ gap: 8 }} forceLocal={forceLocalToolbar}>
      <button
        type="button"
        onClick={onCopy}
        title={copied ? "Copied" : "Copy source"}
        aria-label="Copy source"
        style={toolbarIconButton}
      >
        {copied ? <CheckIcon /> : <CopyIcon />}
      </button>
      <ModeSwitch mode={mode} onSetMode={onSetMode} />
      {fullscreenAction}
    </DockablePaneBar>
  );
}

function ModeSwitch({
  mode,
  onSetMode,
  markdown,
  table = false,
  notebook = false,
}: {
  mode: ViewMode;
  onSetMode: (next: ViewMode) => void;
  markdown?: { source: boolean; setSource: (source: boolean) => void };
  table?: boolean;
  notebook?: boolean;
}) {
  return (
      <div
        role="group"
        aria-label="File view mode"
        className="file-mode"
      >
        <SegmentedButton
          active={mode === "preview"}
          onClick={() => onSetMode("preview")}
          title={notebook ? "Show notebook" : table ? "Show table" : "Show rendered preview"}
          label={notebook ? "Notebook" : table ? "Table" : "Preview"}
        />
        <SegmentedButton
          active={mode === "edit" && !markdown?.source}
          onClick={() => { markdown?.setSource(false); onSetMode("edit"); }}
          title={markdown ? "Edit the formatted document" : table || notebook ? "Edit source" : "Edit file"}
          label={table || notebook ? "Source" : "Edit"}
        />
        {markdown && (
          <SegmentedButton
            active={mode === "edit" && markdown.source}
            onClick={() => { markdown.setSource(true); onSetMode("edit"); }}
            title="Edit Markdown source"
            label="Source"
          />
        )}
      </div>
  );
}

const MODE_PATHS = {
  Preview: "M2 12Q12 -3 22 12Q12 27 2 12Z M15 12a3 3 0 1 1-6 0 3 3 0 1 1 6 0",
  Edit: "M4 20l5-1L21 7 17 3 5 15zM14 6l4 4",
  Source: "M7 7l-5 5 5 5M17 7l5 5-5 5M14 4l-4 16",
  Notebook: "M5 3h14v18H5z M3 7h4M3 12h4M3 17h4M11 8h5",
  Table: "M3 4h18v16H3z M3 9h18M3 14h18M9 9v11",
};

function SegmentedButton({ active, onClick, title, label }: {
  active: boolean;
  onClick: () => void;
  title: string;
  label: keyof typeof MODE_PATHS;
}) {
  return (
    <button type="button" onClick={onClick} title={title} aria-label={label} aria-pressed={active}>
      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor"
        strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
        <path d={MODE_PATHS[label]} />
      </svg>
      <span>{label}</span>
    </button>
  );
}

const toolbarIconButton: React.CSSProperties = {
  display: "inline-flex",
  alignItems: "center",
  justifyContent: "center",
  width: 26,
  height: 22,
  background: "transparent",
  color: "var(--muted)",
  border: "1px solid transparent",
  borderRadius: 5,
  cursor: "default",
  padding: 0,
  flex: "0 0 auto",
  // Docked, this lives in the chrome band's pointer-none slot; each control
  // re-enables the pointer for itself.
  pointerEvents: "auto",
  transition:
    "background var(--motion-fast) var(--ease-out), color var(--motion-fast) var(--ease-out)",
};

function CopyIcon() {
  return (
    <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden>
      <rect
        x="4.5"
        y="4.5"
        width="8"
        height="9"
        rx="1.5"
        stroke="currentColor"
        strokeWidth="1.3"
      />
      <path
        d="M3.5 11V3.5A1.5 1.5 0 0 1 5 2h6"
        stroke="currentColor"
        strokeWidth="1.3"
        strokeLinecap="round"
      />
    </svg>
  );
}

function CheckIcon() {
  return (
    <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden>
      <path
        d="M3 8.5l3 3 7-7"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function EditorBanner({ title, detail }: { title: string; detail: string }) {
  return (
    <div
      style={{
        flex: 1,
        display: "flex",
        flexDirection: "column",
        alignItems: "center",
        justifyContent: "center",
        gap: 6,
        padding: 24,
        textAlign: "center",
      }}
    >
      <div className="spark-eyebrow">No preview</div>
      <div style={{ color: "var(--ink)", fontSize: 13, fontWeight: 600 }}>{title}</div>
      <div style={{ color: "var(--muted)", fontSize: 12, maxWidth: 320, lineHeight: 1.5 }}>
        {detail}
      </div>
    </div>
  );
}

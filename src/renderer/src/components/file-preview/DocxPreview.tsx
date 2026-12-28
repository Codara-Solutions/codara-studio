import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { fmtShortcut, MOD_KEY } from "../../shortcuts/platform";
import FindBar from "../find/FindBar";
import { useDomFind } from "../find/useDomFind";
import { useViewerZoom } from "../zoom/useViewerZoom";
import { usePublishDocumentPager, usePublishDocumentRows } from "../viewer-bar/documentPager";
import { usePublishViewerControl } from "../viewer-bar/viewerControls";
import { docxText, readDocxParts } from "./documentText";
import { createDocxEditor, type DocxEditor } from "./docxEditor";
import { drawDocx, finishPages, type OpenedDocx } from "./docxPage";
import type { Edits, Mark } from "./docxXml";
import "./docx.css";

// The scroller's padding, both sides together: Whole page leaves it free.
const PAD_X = 48;
const PAD_Y = 32;
const MAX_ZOOM = 3;

interface Props {
  path: string;
  // Bumps when the file changes on disk: it is read and drawn again, unless
  // it holds edits that are not saved.
  mtimeMs: number;
  onDirtyChange?: (dirty: boolean) => void;
  onSaved?: (path: string) => void;
}

/** One version of the file, drawn, with the edits made on it. */
interface Session {
  pages: HTMLElement;
  opened: OpenedDocx;
  mtimeMs: number;
  editor: DocxEditor | null;
  saved: Edits;
  // The view that shows it now; a session outlives the view that made it.
  hooks: { change: () => void; select: () => void; hint: (text: string) => void; zoom: () => number };
}

// Unsaved edits of files whose tab is not mounted (another workspace, a
// closed tab): opening the file again brings them back.
const drafts = new Map<string, Session>();

const isDirty = (session: Session | null) => !!session?.editor && session.editor.edits() !== session.saved;
const messageOf = (e: unknown) => ((e as Error)?.message ?? String(e)).replace(/^Error invoking remote method '[^']*': (Error: )?/, "");

const MARKS: Array<{ mark: Mark; name: string; style: React.CSSProperties }> = [
  { mark: "b", name: "Bold", style: { fontWeight: 700 } },
  { mark: "i", name: "Italic", style: { fontStyle: "italic" } },
  { mark: "u", name: "Underline", style: { textDecoration: "underline" } },
];

// Word-document viewer, and a small editor for its plain paragraphs.
// docxPage.ts draws the pages as real DOM; docxEditor.ts types on them; the
// file keeps every part and paragraph that was not edited, byte for byte.
// Zoom uses the CSS `zoom` property (Chromium-only, fine since this is
// Electron) rather than `transform: scale`, so the scroll container's layout
// height tracks the zoomed size. Its page field, zoom, Edit and menu are on
// the tab's bar (viewer-bar/DocumentBar.tsx).
export default function DocxPreview({ path, mtimeMs, onDirtyChange, onSaved }: Props) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const hostRef = useRef<HTMLDivElement>(null);
  const [loading, setLoading] = useState(true);
  // A failure belongs to the file as it was when it failed: the error view
  // has no host to draw into, so the next version of the file must render
  // the document's tree (and its host) before the read below runs again.
  const [failure, setFailure] = useState<{ message: string; mtimeMs: number } | null>(null);
  const error = failure !== null && failure.mtimeMs === mtimeMs ? failure.message : null;
  // Natural size of the first page, which with the pane's size gives the zoom
  // to open at, and the width of the widest one (a sideways page).
  const [pageSize, setPageSize] = useState<{ w: number; h: number; widest: number } | null>(null);
  const [paneSize, setPaneSize] = useState<{ w: number; h: number } | null>(null);
  const zoomRef = useRef(1);
  const findHostRef = useRef<HTMLDivElement>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const sessionRef = useRef<Session | null>(null);
  const [session, setSession] = useState<Session | null>(null);
  const [editing, setEditing] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [conflict, setConflict] = useState(false);
  const [hint, setHint] = useState<string | null>(null);
  const [marks, setMarks] = useState("");
  const callbacks = useRef({ onDirtyChange, onSaved });
  callbacks.current = { onDirtyChange, onSaved };
  const find = useDomFind({
    hostRef: findHostRef,
    contentRef: hostRef,
    scrollerRef: scrollRef,
    enabled: error === null,
    label: "Find in document",
  });

  const showDirty = useCallback(() => {
    const now = isDirty(sessionRef.current);
    setDirty(now);
    callbacks.current.onDirtyChange?.(now);
  }, []);

  const show = useCallback(
    (next: Session) => {
      const host = hostRef.current;
      if (!host) return;
      sessionRef.current?.editor?.enable(false);
      sessionRef.current = next;
      next.hooks = {
        change: () => {
          setHint(null);
          showDirty();
        },
        select: () => setMarks(MARKS.filter(({ mark }) => next.editor?.active(mark)).map(({ mark }) => mark).join("")),
        hint: setHint,
        zoom: () => zoomRef.current,
      };
      const top = scrollRef.current?.scrollTop ?? 0;
      host.replaceChildren(next.pages);
      if (top && scrollRef.current) scrollRef.current.scrollTop = top;
      setSession(next);
      setConflict(false);
      setHint(null);
      showDirty();
    },
    [showDirty],
  );

  const measure = useCallback(() => {
    // The pages are drawn inside the zoomed box (a zoom saved on the tab),
    // and their boxes on screen carry that zoom.
    const boxes = [...(hostRef.current?.querySelectorAll("section.docx") ?? [])].map((page) => page.getBoundingClientRect());
    const px = (value: number) => value / zoomRef.current;
    if (boxes.length) setPageSize({ w: px(boxes[0].width), h: px(boxes[0].height), widest: px(Math.max(...boxes.map((box) => box.width))) });
  }, []);

  const load = useCallback(
    async (version: number, stale: () => boolean = () => false) => {
      setLoading(true);
      setFailure(null);
      try {
        const opened = await drawDocx(await window.spark.fs.readFileBytes(path));
        if (stale()) return;
        const pages = document.createElement("div");
        pages.append(...opened.nodes);
        show({ pages, opened, mtimeMs: version, editor: null, saved: new Map(), hooks: null as never });
        finishPages(pages, zoomRef.current);
        measure();
      } catch (e: unknown) {
        if (!stale()) setFailure({ message: messageOf(e), mtimeMs: version });
      } finally {
        if (!stale()) setLoading(false);
      }
    },
    [path, show, measure],
  );

  useEffect(() => {
    let cancelled = false;
    const draft = sessionRef.current ?? drafts.get(path);
    drafts.delete(path);
    if (draft && draft !== sessionRef.current) {
      show(draft);
      measure();
      setLoading(false);
    }
    // Its own save, or edits that a new version on disk must not throw away.
    if (draft?.mtimeMs === mtimeMs) return;
    if (draft && isDirty(draft)) setConflict(true);
    else void load(mtimeMs, () => cancelled);
    return () => {
      cancelled = true;
    };
  }, [path, mtimeMs, load, show, measure]);

  useEffect(
    () => () => {
      const last = sessionRef.current;
      last?.editor?.enable(false);
      if (last && isDirty(last)) drafts.set(path, last);
      sessionRef.current = null;
    },
    [path],
  );

  useEffect(() => {
    if (!session || !editing) return;
    if (!session.opened.readOnly && !session.editor) {
      const editor = createDocxEditor(session.pages, session.opened, {
        onChange: () => session.hooks.change(),
        onSelect: () => session.hooks.select(),
        onHint: (text) => session.hooks.hint(text),
        zoom: () => session.hooks.zoom(),
      });
      session.editor = editor;
      session.saved = editor.edits();
    }
    session.editor?.enable(true);
    return () => session.editor?.enable(false);
  }, [session, editing]);

  const toggleEdit = useCallback(async () => {
    const now = sessionRef.current;
    if (!now) return;
    if (editing || now.opened.readOnly) {
      setHint(editing ? null : now.opened.readOnly);
      setEditing(false);
      return;
    }
    // A program that wrote into the file without replacing it sent no event.
    const stat = await window.spark.fs.statFile(path).catch(() => null);
    if (stat && stat.mtimeMs !== now.mtimeMs && !isDirty(now)) await load(stat.mtimeMs);
    setHint(sessionRef.current?.opened.readOnly ?? null);
    setEditing(!sessionRef.current?.opened.readOnly);
  }, [editing, load, path]);

  const savingRef = useRef(false);
  const save = useCallback(
    async (overwrite = false) => {
      const now = sessionRef.current;
      if (!now?.editor || !isDirty(now) || savingRef.current) return;
      savingRef.current = true;
      const edits = now.editor.edits();
      try {
        const bytes = await now.opened.pack(now.editor.xml());
        const result = await window.spark.fs.writeBytes(path, bytes, overwrite ? undefined : { expectedMtimeMs: now.mtimeMs });
        if (result.kind === "conflict") {
          setConflict(true);
          return;
        }
        now.mtimeMs = result.mtimeMs;
        now.saved = edits;
        setConflict(false);
        setHint(null);
        showDirty();
        callbacks.current.onSaved?.(path);
      } catch (e: unknown) {
        setHint(`Not saved. ${messageOf(e)}`);
      } finally {
        savingRef.current = false;
      }
    },
    [path, showDirty],
  );

  usePublishViewerControl(
    "control",
    useMemo(
      () =>
        session && error === null ? (
          <span className="docx-tools">
            {editing &&
              MARKS.map(({ mark, name, style }) => (
                <button
                  key={mark}
                  type="button"
                  className={`bp-tool bp-tool--icon${marks.includes(mark) ? " is-active" : ""}`}
                  aria-label={name}
                  aria-pressed={marks.includes(mark)}
                  title={`${name} (${fmtShortcut(MOD_KEY, mark.toUpperCase())})`}
                  style={style}
                  // The text keeps the selection.
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => session.editor?.toggle(mark)}
                >
                  {mark.toUpperCase()}
                </button>
              ))}
            {dirty && (
              <button type="button" className="bp-tool" title={`Save (${fmtShortcut(MOD_KEY, "S")})`} onClick={() => void save()}>
                Save
              </button>
            )}
            <button
              type="button"
              className={`bp-tool${editing ? " is-active" : ""}`}
              aria-pressed={editing}
              title={editing ? "Stop editing" : "Edit this document's text"}
              onClick={() => void toggleEdit()}
            >
              Edit
            </button>
          </span>
        ) : undefined,
      [session, error, editing, dirty, marks, save, toggleEdit],
    ),
  );

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const measure = () => setPaneSize({ w: el.clientWidth, h: el.clientHeight });
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    measure();
    return () => ro.disconnect();
  }, [error]);

  // 1 is the page's own size; Whole page fits the first page in the pane.
  const pageZoom =
    pageSize && paneSize && paneSize.w > 0 && paneSize.h > 0 && pageSize.w > 0 && pageSize.h > 0
      ? Math.min(MAX_ZOOM, (paneSize.w - PAD_X) / pageSize.w, (paneSize.h - PAD_Y) / pageSize.h)
      : undefined;
  // The page's own size, or smaller where the pane is too narrow for it.
  const fitZoom = pageSize && paneSize && paneSize.w > PAD_X ? Math.min(1, (paneSize.w - PAD_X) / pageSize.w) : 1;
  const viewerZoom = useViewerZoom({
    rootRef,
    scrollerRef: scrollRef,
    contentRef: hostRef,
    // A tall page in a short pane fits below 50%; zooming out stops there.
    min: Math.min(0.5, fitZoom, pageZoom ?? 0.5),
    max: MAX_ZOOM,
    fitZoom,
    pageZoom,
    widthZoom: pageSize && paneSize && paneSize.w > PAD_X && pageSize.w > 0 ? Math.min(MAX_ZOOM, (paneSize.w - PAD_X) / pageSize.w) : undefined,
    enabled: error === null,
  });
  const { zoom, stopScrollRestore } = viewerZoom;
  zoomRef.current = zoom;
  // The pages centre in the widest one's width while the pane has room for it;
  // past that a sideways page runs out to the right, and the others stay put.
  const pageWidth = pageSize && (paneSize && pageSize.widest * zoom > paneSize.w - PAD_X ? pageSize.w : pageSize.widest);
  // docx-preview draws one <section class="docx"> per page.
  const pager = usePublishDocumentPager({
    scrollerRef: scrollRef,
    selector: "section.docx",
    unit: "page",
    ready: !loading && error === null,
    layout: zoom,
    stopScrollRestore,
  });
  // The copies read the package again rather than the drawn pages, which
  // carry headers, footers and list numbers only as styling. The file is read
  // from disk at each copy, or with the edits that are not saved yet.
  const copyAs = useCallback(
    async (format: "markdown" | "text") => {
      const parse = (xml: string) => new DOMParser().parseFromString(xml, "application/xml");
      const now = sessionRef.current;
      const bytes = now?.editor && isDirty(now) ? await now.opened.pack(now.editor.xml()) : await window.spark.fs.readFileBytes(path);
      const parts = await readDocxParts(bytes, parse);
      return docxText(parts, parse, format);
    },
    [path],
  );
  const copyText = useCallback(() => copyAs("text"), [copyAs]);
  const copyMarkdown = useCallback(() => copyAs("markdown"), [copyAs]);
  usePublishDocumentRows({
    enabled: error === null,
    ready: !loading && error === null && pageZoom !== undefined,
    zoom: viewerZoom,
    pager,
    copyText,
    copyMarkdown,
  });

  const reload = async () => {
    const stat = await window.spark.fs.statFile(path).catch(() => null);
    await load(stat?.mtimeMs ?? mtimeMs);
  };

  if (error) {
    return (
      <div style={{ margin: "auto", textAlign: "center", color: "var(--muted)", fontSize: 12 }}>
        <div className="spark-eyebrow" style={{ marginBottom: 6, color: "var(--danger)" }}>
          Document error
        </div>
        {error}
      </div>
    );
  }

  return (
    <div
      ref={rootRef}
      style={{ flex: 1, minHeight: 0, display: "flex", flexDirection: "column" }}
      onKeyDown={(event) => {
        if (event.key.toLowerCase() !== "s" || !(event.metaKey || event.ctrlKey) || event.shiftKey || event.altKey) return;
        event.preventDefault();
        void save();
      }}
    >
      {conflict && (
        <div className="docx-strip" role="alert">
          <strong>File changed on disk</strong>
          <span>Your edits are not saved.</span>
          <button type="button" className="spark-btn" onClick={() => void reload()}>
            Reload from disk
          </button>
          <button type="button" className="spark-btn" onClick={() => void save(true)}>
            Keep my edits
          </button>
        </div>
      )}
      {hint && !conflict && (
        <div className="docx-strip" role="status">
          <span>{hint}</span>
          <button type="button" className="spark-btn" onClick={() => setHint(null)}>
            Close
          </button>
        </div>
      )}
      <div ref={findHostRef} className="codara-find-host" onKeyDown={find.onKeyDown}>
        {loading && <div style={loadingStyle}>Loading document…</div>}
        <div
          ref={scrollRef}
          className="codara-find-scroller"
          // Focusable so a click inside makes Ctrl+F find in this document.
          tabIndex={-1}
          style={{
            flex: 1,
            minHeight: 0,
            overflow: "auto",
            padding: `${PAD_Y / 2}px ${PAD_X / 2}px`,
            background: "var(--bg)",
          }}
        >
          <div
            style={{
              width: pageWidth ?? undefined,
              margin: "0 auto",
              zoom,
            }}
          >
            <div
              ref={hostRef}
              className={`docx-host${editing ? " is-editing" : ""}`}
              onClick={(event) => {
                const link = (event.target as Element).closest("a");
                const href = link?.getAttribute("href") ?? "";
                // Web and mail links go on to the app's own link handling.
                if (!link || (!editing && /^(https?|mailto):/i.test(href))) return;
                event.preventDefault();
                const name = href.startsWith("#") ? decodeURIComponent(href.slice(1)) : "";
                if (name && !editing) hostRef.current?.querySelector(`[id="${CSS.escape(name)}"]`)?.scrollIntoView();
              }}
            />
          </div>
        </div>
        {find.bar && <FindBar {...find.bar} />}
      </div>
    </div>
  );
}

// Over the scroller, which stays mounted: docx-preview draws into it.
const loadingStyle: React.CSSProperties = {
  position: "absolute",
  top: 24,
  left: 0,
  right: 0,
  textAlign: "center",
  color: "var(--muted)",
  fontSize: 12,
  pointerEvents: "none",
};

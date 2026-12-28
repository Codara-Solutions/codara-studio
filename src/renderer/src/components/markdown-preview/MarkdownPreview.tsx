import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import ReactMarkdown from "react-markdown";
import { DEFAULT_PREFERENCES, type MarkdownStyle, type ReaderBackground } from "@shared/types";
import "../file-preview/reader.css";
import {
  getHighlightLanguageVersion,
  subscribeHighlightLanguageLoaded,
} from "../../lib/rehype-highlight-shared";
import { MarkdownImage, previewUrlTransform } from "./MarkdownImage";
import MermaidBlock from "./MermaidBlock";
import MarkdownReviewLayer from "../review/MarkdownReviewLayer";
import FindBar from "../find/FindBar";
import { useDomFind } from "../find/useDomFind";
import { useViewerZoom } from "../zoom/useViewerZoom";
import { usePublishViewerControl } from "../viewer-bar/viewerControls";
import { headingSlug, isRtl, setTask } from "../../lib/markdown-text";
import { scrollPreviewTo } from "../editor-cm/place";
import { EDITOR_REVEAL_EVENT } from "../editor-cm/reveal";
import { CheckIcon, CopyIcon } from "../Preview/toolbar/icons";
import { openDocumentLink, takeWantedHeading } from "./links";
import { documentRemarkPlugins } from "./pipeline";
import { markdownRehypePipeline } from "./pipeline-rehype";
import "./markdown.css";

// Plugins and the sanitizer schema live in ./pipeline, shared with the Share
// packager (components/share/) so a shared page renders like this preview.

interface HastNode {
  type: string;
  tagName?: string;
  value?: string;
  properties?: Record<string, unknown>;
  position?: { start: { line: number }; end: { line: number } };
  children?: HastNode[];
}

// Marks each rendered element with the source lines it came from, so a review
// note on selected text can say which lines of the file it is about. Runs
// after the sanitizer, which keeps positions but would drop data attributes
// it does not know.
// It also names the source line of each tick box, and gives a block that reads
// the other way than the one around it its own direction.
function rehypeSourceLines() {
  return (tree: HastNode) => {
    const walk = (node: HastNode, rtl: boolean) => {
      if (node.type === "element" && node.position) {
        node.properties = { ...node.properties, dataLine: node.position.start.line, dataLineEnd: node.position.end.line };
      }
      if (/^(?:h[1-6]|p|ul|ol|li|blockquote|table|td|th|dd)$/.test(node.tagName ?? "")) {
        const letters = firstLetters(node);
        if (letters && isRtl(letters) !== rtl) {
          rtl = !rtl;
          node.properties = { ...node.properties, dir: rtl ? "rtl" : "ltr" };
        }
        if (node.tagName === "li" && [node.properties?.className].flat().includes("task-list-item")) {
          const box = [...(node.children ?? []), ...(node.children ?? []).flatMap((child) => (child.tagName === "p" ? child.children ?? [] : []))]
            .find((child) => child.tagName === "input");
          if (box) box.properties = { ...box.properties, dataTask: node.position?.start.line };
        }
      }
      node.children?.forEach((child) => walk(child, rtl));
    };
    walk(tree, false);
  };
}

function firstLetters(node: HastNode): string {
  if (node.type === "text") return /\p{L}/u.test(node.value ?? "") ? node.value! : "";
  for (const child of node.children ?? []) {
    const letters = firstLetters(child);
    if (letters) return letters;
  }
  return "";
}

const previewRehypePlugins = markdownRehypePipeline([rehypeSourceLines]);

// VS Code-parity markdown preview for the editor pane. Wired through
// react-markdown so we get tables, task lists, strikethrough, autolinks
// (via remark-gfm), inline HTML (via rehype-raw), and code-block syntax
// highlighting (via rehype-highlight / highlight.js). Mermaid is intercepted
// at the `code` renderer and rendered through a lazy-loaded component so the
// 600KB mermaid bundle never touches the eager path.
//
// `basePath` is the absolute path of the markdown file on disk; we use its
// directory to resolve relative image and link references.

interface Props {
  text: string;
  basePath: string;
  /** The outline (the headings) beside the text; the tab keeps it (View, Outline). */
  outline?: boolean;
  readingStyle?: MarkdownStyle;
  background?: ReaderBackground;
  /** Takes the text with a box ticked. Without it the boxes only show. */
  onChange?: (text: string) => void;
  onSave?: () => Promise<void>;
  /** The place to open at (editor-cm/place.ts), taken once. */
  placeRef?: React.MutableRefObject<number | null>;
  /** The document is drawn and in place. */
  onShown?: () => void;
}

interface OutlineEntry {
  level: number;
  text: string;
}

const HEADINGS = "h1, h2, h3, h4, h5, h6";

/**
 * The headings of the rendered document as a list beside it: a click scrolls
 * to one, and the one at the top of the view is marked.
 */
function MarkdownOutline({ text, scrollerRef, contentRef }: {
  text: string;
  scrollerRef: React.RefObject<HTMLDivElement | null>;
  contentRef: React.RefObject<HTMLDivElement | null>;
}) {
  // Null until the document is read, so "No headings" never flashes.
  const [entries, setEntries] = useState<OutlineEntry[] | null>(null);
  const [current, setCurrent] = useState(0);
  // The heading last clicked: near the end the view cannot scroll it to the
  // top, so while the view stays at its bottom that heading keeps the mark.
  const picked = useRef<number | null>(null);
  const headings = useCallback(
    () => Array.from(contentRef.current?.querySelectorAll<HTMLElement>(HEADINGS) ?? []),
    [contentRef],
  );

  // Read from the rendered document, and again whenever it changes. A passive
  // effect: when the tab comes back from another workspace, React re-attaches
  // the text's ref after this (earlier) sibling's layout effects run.
  useEffect(() => {
    const read = () => {
      const next = headings().map((el) => ({ level: Number(el.tagName.slice(1)), text: el.textContent?.trim() ?? "" }));
      setEntries((prev) =>
        prev && prev.length === next.length && prev.every((e, i) => e.level === next[i]!.level && e.text === next[i]!.text) ? prev : next,
      );
    };
    read();
    const content = contentRef.current;
    if (!content) return;
    const observer = new MutationObserver(read);
    observer.observe(content, { childList: true, subtree: true, characterData: true });
    return () => observer.disconnect();
  }, [text, headings, contentRef]);

  useEffect(() => {
    const scroller = scrollerRef.current;
    if (!scroller) return;
    let frame = 0;
    const mark = () => {
      frame = 0;
      const top = scroller.getBoundingClientRect().top + 24;
      let at = 0;
      headings().forEach((el, i) => {
        if (el.getBoundingClientRect().top <= top) at = i;
      });
      if (scroller.scrollTop + scroller.clientHeight < scroller.scrollHeight - 1) picked.current = null;
      else if (picked.current !== null && picked.current > at) at = picked.current;
      setCurrent(at);
    };
    const onScroll = () => {
      if (!frame) frame = requestAnimationFrame(mark);
    };
    mark();
    scroller.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      scroller.removeEventListener("scroll", onScroll);
      if (frame) cancelAnimationFrame(frame);
    };
  }, [scrollerRef, headings, entries]);

  const go = (index: number) => {
    const scroller = scrollerRef.current;
    const el = headings()[index];
    if (!scroller || !el) return;
    picked.current = index;
    scroller.scrollTop += el.getBoundingClientRect().top - scroller.getBoundingClientRect().top - 12;
    setCurrent(index);
  };

  return (
    <nav className="spark-markdown-outline" aria-label="Outline">
      {entries?.length === 0 && <p className="spark-markdown-outline__empty">No headings</p>}
      {entries?.map((entry, i) => (
        <button
          key={i}
          type="button"
          className="spark-markdown-outline__item"
          style={{ paddingLeft: 10 + (entry.level - 1) * 10 }}
          aria-current={i === current ? "location" : undefined}
          title={entry.text}
          onClick={() => go(i)}
        >
          {entry.text}
        </button>
      ))}
    </nav>
  );
}

/** Scrolls to what `#id` names: an id in the page (a footnote) or a heading. */
function goToAnchor(root: HTMLElement, hash: string) {
  let id = hash;
  try { id = decodeURIComponent(hash); } catch { /* Not an escape: the name as written. */ }
  const seen = new Map<string, number>();
  const heading = () => Array.from(root.querySelectorAll<HTMLElement>(HEADINGS)).find((el) => {
    const slug = headingSlug(el.textContent ?? "");
    const count = seen.get(slug) ?? 0;
    seen.set(slug, count + 1);
    return (count ? `${slug}-${count}` : slug) === id.toLowerCase();
  });
  const target = root.querySelector<HTMLElement>(`#${CSS.escape(id)}, #${CSS.escape(`user-content-${id}`)}`) ?? heading();
  if (target) root.scrollTop += target.getBoundingClientRect().top - root.getBoundingClientRect().top - 12;
}

function CodeBlock({ node, children, ...props }: React.ComponentProps<"pre"> & { node?: HastNode }) {
  const ref = useRef<HTMLPreElement>(null);
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), 1500);
    return () => window.clearTimeout(timer);
  }, [copied]);
  // A diagram draws its own box.
  if ([node?.children?.[0]?.properties?.className].flat().includes("language-mermaid")) return <>{children}</>;
  const copy = () => void navigator.clipboard.writeText((ref.current?.textContent ?? "").replace(/\r\n?/g, "\n").replace(/\n$/, "")).then(() => setCopied(true), () => {});
  return (
    <div className="spark-markdown__code">
      <pre {...props} ref={ref}>{children}</pre>
      <button type="button" aria-label={copied ? "Copied" : "Copy code"} title="Copy code" onClick={copy}>
        {copied ? <CheckIcon /> : <CopyIcon />}
      </button>
    </div>
  );
}

function dirnameOf(p: string): string {
  const norm = p.replace(/\\/g, "/");
  const slash = norm.lastIndexOf("/");
  return slash >= 0 ? norm.slice(0, slash) : "";
}

function isAbsoluteUrl(href: string): boolean {
  return /^(?:[a-z][a-z0-9+.-]*:|\/\/|#|mailto:|data:)/i.test(href);
}

function resolveResource(href: string, baseDir: string): string {
  if (!href) return href;
  if (isAbsoluteUrl(href)) return href;
  // file:// URLs need a forward-slash separator on every platform. Electron
  // accepts the unencoded form for local assets in renderer img tags.
  const trimmed = href.replace(/^\.\//, "");
  if (trimmed.startsWith("/")) return `file://${trimmed}`;
  if (!baseDir) return href;
  return `file://${baseDir}/${trimmed}`;
}

function MarkdownPreview({ text, basePath, outline = false, readingStyle = "handbook", background = DEFAULT_PREFERENCES.readerBackground, onChange, onSave, placeRef, onShown }: Props) {
  useSyncExternalStore(subscribeHighlightLanguageLoaded, getHighlightLanguageVersion);
  const baseDir = useMemo(() => dirnameOf(basePath), [basePath]);
  const hostRef = useRef<HTMLDivElement>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const zoomRef = useRef<HTMLDivElement>(null);
  // Measure before applying the new typography so the same paragraph or
  // heading stays in sight even if earlier lines wrap very differently.
  useLayoutEffect(() => {
    const root = rootRef.current;
    const body = zoomRef.current;
    if (!root || !body || root.dataset.readingStyle === readingStyle) return;
    const top = root.getBoundingClientRect().top;
    const anchor = root.scrollTop > 0
      ? Array.from(body.children).find(el => el.getBoundingClientRect().bottom > top)
      : null;
    const before = anchor?.getBoundingClientRect().top;
    root.dataset.readingStyle = readingStyle;
    if (anchor && before !== undefined) root.scrollTop += anchor.getBoundingClientRect().top - before;
  }, [readingStyle]);
  useLayoutEffect(() => {
    const root = rootRef.current;
    if (!root) return;
    if (placeRef && placeRef.current !== null) scrollPreviewTo(root, placeRef.current);
    if (placeRef) placeRef.current = null;
    onShown?.();
  }, [placeRef, onShown]);
  useEffect(() => {
    const go = () => {
      const heading = takeWantedHeading(basePath);
      if (heading && rootRef.current) goToAnchor(rootRef.current, heading);
    };
    go();
    window.addEventListener(EDITOR_REVEAL_EVENT, go);
    return () => window.removeEventListener(EDITOR_REVEAL_EVENT, go);
  }, [basePath]);
  const latest = useRef({ text, onChange });
  latest.current = { text, onChange };
  const canTick = !!onChange;
  const { zoom, apply, focus } = useViewerZoom({ rootRef: hostRef, scrollerRef: rootRef, contentRef: zoomRef, min: 0.5, max: 3 });
  // The level and its steps go to the tab's bar (its chip and View menu).
  usePublishViewerControl("zoom", useMemo(() => ({ level: zoom, apply, focus }), [zoom, apply, focus]));
  const find = useDomFind({
    hostRef,
    contentRef: rootRef,
    scrollerRef: rootRef,
    label: "Find in Markdown preview",
  });

  const components = useMemo(
    () => ({
      // Intercept mermaid fences before they hit highlight.js. react-markdown
      // v9 dropped the `inline` prop, so we differentiate via the
      // `language-*` class that remark adds to fenced blocks only — inline
      // code (`like this`) carries no className.
      code(props: { className?: string; children?: React.ReactNode }) {
        const { className, children, ...rest } = props;
        const match = /language-(\w+)/.exec(className ?? "");
        const lang = match ? match[1] : "";
        if (lang === "mermaid") {
          return <MermaidBlock code={String(children ?? "").trim()} />;
        }
        return (
          <code className={className} {...rest}>
            {children}
          </code>
        );
      },
      // Resolve relative paths and ensure links open externally instead of
      // navigating away from the renderer. onClick preventDefaults and routes
      // through the in-app browser, but dragging a link and dropping it back
      // onto the window bypasses onClick entirely and would navigate the
      // privileged renderer to the dragged URL. The main-process navigation
      // guard now blocks that class regardless of vector; as defense in depth
      // we also stop the anchor from initiating a URL drag in the first place.
      a(props: { href?: string; children?: React.ReactNode }) {
        const { href, children, node: _node, ...rest } = props as typeof props & { node?: unknown };
        const resolved = href ? resolveResource(href, baseDir) : "#";
        return (
          <a
            href={resolved}
            draggable={false}
            onDragStart={(event) => event.preventDefault()}
            onClick={(event) => {
              event.preventDefault();
              if (href?.startsWith("#")) {
                if (rootRef.current) goToAnchor(rootRef.current, href.slice(1));
              } else if (href) openDocumentLink(basePath, href);
            }}
            {...rest}
          >
            {children}
          </a>
        );
      },
      pre: CodeBlock,
      input({ node: _node, ...props }: React.ComponentProps<"input"> & { node?: unknown; "data-task"?: number }) {
        const line = Number(props["data-task"]);
        if (!line || !canTick) return <input {...props} disabled />;
        return (
          <input
            type="checkbox"
            checked={!!props.checked}
            aria-label="Toggle task"
            onChange={(event) => latest.current.onChange?.(setTask(latest.current.text, line, event.target.checked))}
          />
        );
      },
      table({ node: _node, ...props }: React.ComponentProps<"table"> & { node?: unknown }) {
        return (
          <div className="spark-markdown__table">
            <table {...props} />
          </div>
        );
      },
      img(props: React.ComponentProps<"img">) {
        return <MarkdownImage {...props} documentPath={basePath} key={props.src} />;
      },
    }),
    [baseDir, basePath, canTick],
  );

  return (
    <div ref={hostRef} className="codara-find-host" onKeyDown={(event) => {
      if (onSave && (event.metaKey || event.ctrlKey) && !event.shiftKey && !event.altKey && event.key.toLowerCase() === "s") {
        event.preventDefault();
        void onSave().catch(() => {});
        return;
      }
      find.onKeyDown(event);
    }}>
      <div className="spark-markdown-frame" data-reader-background={background}>
        {outline && <MarkdownOutline text={text} scrollerRef={rootRef} contentRef={zoomRef} />}
        <div
          ref={rootRef}
          className="spark-markdown codara-find-scroller"
          // Focusable so a click inside makes Ctrl+F find in this document.
          tabIndex={-1}
          style={{
            flex: 1,
            minHeight: 0,
            overflowY: "auto",
            background: "var(--bg)",
          }}
        >
          <MarkdownReviewLayer containerRef={rootRef} basePath={basePath} text={text} />
          {/* CSS zoom scales the CSS pixel inside, so the text reflows in the
              same column, as a browser's zoom does. */}
          <div ref={zoomRef} className="spark-markdown__zoom" style={{ zoom }}>
            <ReactMarkdown
              remarkPlugins={documentRemarkPlugins}
              rehypePlugins={previewRehypePlugins}
              urlTransform={previewUrlTransform}
              components={components}
            >
              {text}
            </ReactMarkdown>
          </div>
        </div>
      </div>
      {find.bar && <FindBar {...find.bar} />}
    </div>
  );
}

export default memo(MarkdownPreview);

import { useCallback, useEffect, useRef, useState } from "react";
import {
  clampVisualHeight,
  DRAW,
  isVisualEscape,
  isVisualFrameRemoved,
  readVisualAsk,
  readVisualLink,
  readVisualSize,
  readVisualState,
  visualHeightFollower,
  visualThemeMessage,
  type VisualTheme,
} from "@shared/chat-html";
import type { ChatVisualFrame } from "@shared/chat-visual-frames";
import type { ChatVisualProps } from "../ChatVisualView";
import { askToOpenLink, FRAME_ATTRIBUTES, GONE, TOO_MANY_MESSAGES, useFrameQuestions, VisualFrameShell } from "./VisualFrameShell";
import { messageLimit, useNearScreen, useVisualFrame, useVisualTheme } from "./useVisualFrame";

const DEFAULT_HEIGHT = 320;
/** A page that never reports its height is shown at the published one. */
const REVEAL_AFTER_LOAD_MS = 1_000;
const SLOW_LOAD_MS = 20_000;

/** How long the drawn page stays under the finished one, so nothing shows through the change. */
const HANDOVER_MS = 200;
const SAVE_AFTER_MS = 400;

// Heights by visual, so one that scrolls away and back does not jump.
const seenHeights = new Map<string, { width: number; height: number }>();

export default function HtmlVisual({ visual, draft, onReply, onDraft }: ChatVisualProps) {
  const boxRef = useRef<HTMLDivElement>(null);
  const frameRef = useRef<HTMLIFrameElement>(null);
  const near = useNearScreen(boxRef);
  const theme = useVisualTheme();
  const writing = draft !== undefined;
  // Read back by a reload and by the finished page after the one that was drawn.
  const flush = useRef<() => Promise<unknown>>(() => Promise.resolve());
  const kept = useRef<{ state: string | null; timer?: number }>({ state: null });
  const keep = useCallback((state: string) => {
    kept.current.state = state;
    window.clearTimeout(kept.current.timer);
    kept.current.timer = window.setTimeout(() => void flush.current(), SAVE_AFTER_MS);
  }, []);
  flush.current = async () => {
    const { state, timer } = kept.current;
    window.clearTimeout(timer);
    // A page still being written has no record to keep it with.
    if (state === null || writing) return;
    kept.current.state = null;
    await window.spark.chatVisualFrames.saveState(visual.id, state).catch(() => undefined);
  };
  useEffect(() => () => void flush.current(), []);
  const open = useCallback(async (id: string, colors: typeof theme) => {
    await flush.current();
    return window.spark.chatVisualFrames.open(id, colors);
  }, []);
  const { state, reload } = useVisualFrame(visual.id, near && !writing, theme, open);
  const { question, ask, dismissAll } = useFrameQuestions();
  const [height, setHeight] = useState(() => {
    const seen = seenHeights.get(visual.id);
    return seen?.height ?? clampVisualHeight(writing ? 0 : (visual.kind === "html" && visual.height) || DEFAULT_HEIGHT);
  });
  const [full, setFull] = useState(false);
  const [shown, setShown] = useState(false);
  const [slow, setSlow] = useState(false);
  const [flooded, setFlooded] = useState(false);
  const [embeds, setEmbeds] = useState(false);
  const [drawn, setDrawn] = useState(writing);
  const live = useRef({ full, drawn, onReply, onDraft });
  live.current = { full, drawn, onReply, onDraft };
  const url = state.status === "ready" ? state.frame.url : null;

  useEffect(() => {
    if (!drawn || !shown) return;
    const timer = window.setTimeout(() => setDrawn(false), HANDOVER_MS);
    return () => window.clearTimeout(timer);
  }, [drawn, shown]);

  useEffect(() => {
    setShown(false);
    setSlow(false);
    setFlooded(false);
    setEmbeds(false);
    if (!url) return;
    const follow = visualHeightFollower();
    const allowed = messageLimit();
    let asking = false;
    const once = (question: Promise<unknown>) => {
      // One question at a time: a page cannot stack them up.
      asking = true;
      void question.finally(() => { asking = false; });
    };
    const slowTimer = window.setTimeout(() => setSlow(true), SLOW_LOAD_MS);
    const onMessage = (event: MessageEvent) => {
      const page = frameRef.current?.contentWindow;
      if (!page || event.source !== page) return;
      if (!allowed()) {
        window.removeEventListener("message", onMessage);
        dismissAll();
        setFlooded(true);
        return;
      }
      const size = readVisualSize(event.data);
      if (size) {
        window.clearTimeout(slowTimer);
        setShown(true);
        // A page fills full screen whatever its height, which says nothing about its place in the chat.
        if (live.current.full) return;
        const width = size.width ?? boxRef.current?.clientWidth ?? 0;
        follow(size.height, width, (next) => {
          seenHeights.set(visual.id, { width, height: next });
          setHeight(next);
        });
        return;
      }
      if (isVisualEscape(event.data)) return setFull(false);
      if (isVisualFrameRemoved(event.data)) return setEmbeds(true);
      const saved = readVisualState(event.data);
      if (saved !== undefined) return keep(saved);
      if (asking) return;
      const words = readVisualAsk(event.data);
      // Only a click or key press inside the page counts, not one elsewhere in Studio.
      if (words && document.activeElement === frameRef.current && navigator.userActivation.isActive) return once(answer(words));
      const link = readVisualLink(event.data);
      if (link) once(askToOpenLink(ask, link.url));
    };
    // The user reads the words before they go: in the message box, or where there is none, in a question.
    const answer = async (words: string) => {
      const { onDraft, onReply } = live.current;
      if (onDraft) {
        setFull(false);
        return onDraft(words);
      }
      const choice = await ask({
        message: onReply ? "Send this to the agent?" : "Copy this and send it to the agent?", detail: words,
        choices: [onReply ? { id: "send", label: "Send" } : { id: "copy", label: "Copy" }], dismiss: "Cancel",
      });
      if (choice === "copy") return window.spark.clipboard.writeText(words);
      const problem = choice === "send" ? await live.current.onReply?.(words) : null;
      if (typeof problem === "string") await ask({ message: problem, choices: [], dismiss: "OK" });
    };
    window.addEventListener("message", onMessage);
    return () => {
      window.clearTimeout(slowTimer);
      window.removeEventListener("message", onMessage);
      dismissAll();
    };
  }, [url, visual.id, ask, dismissAll, keep]);

  useEffect(() => {
    // Its opaque origin can only be addressed as "*". The message holds colors and nothing else.
    if (url && shown) frameRef.current?.contentWindow?.postMessage(visualThemeMessage(theme), "*");
  }, [theme, url, shown]);

  const onLoad = useCallback(() => { window.setTimeout(() => setShown(true), REVEAL_AFTER_LOAD_MS); }, []);

  const notice = flooded ? TOO_MANY_MESSAGES
    : state.status === "gone" ? GONE
    : state.status === "failed" ? { text: "This page could not be opened.", retry: "Try again" }
    : slow && !shown ? { text: "This page is taking too long to load.", retry: "Reload" }
    : null;

  return <VisualFrameShell boxRef={boxRef} title={visual.title} height={height} full={full} onFull={setFull} onReload={reload}
    question={question} notice={notice} busy={!shown && !drawn}
    warning={embeds ? "This page tried to embed another page, which visuals cannot do." : null}>
    {drawn && <DrawnPage title={visual.title} html={draft} theme={theme} onHeight={setHeight} onState={keep} />}
    {url && <iframe key={url} ref={frameRef} src={url} title={visual.title} {...FRAME_ATTRIBUTES}
      style={{ colorScheme: theme.appearance, opacity: shown ? 1 : 0 }} onLoad={onLoad} />}
  </VisualFrameShell>;
}

/** The page while the agent writes it. Each new piece goes to a frame that adds it to what is there. */
function DrawnPage({ title, html, theme, onHeight, onState }: {
  title: string;
  /** All of it so far. Undefined once the finished page is on its way. */
  html: string | undefined;
  theme: VisualTheme;
  onHeight(height: number): void;
  onState(state: string): void;
}) {
  const frame = useRef<HTMLIFrameElement>(null);
  const [opened, setOpened] = useState<ChatVisualFrame | null>(null);
  const [ready, setReady] = useState(false);
  const sent = useRef(0);
  const first = useRef(theme);
  useEffect(() => {
    let closed = false;
    let token: string | null = null;
    void window.spark.chatVisualFrames.openDrawing(first.current).then((page) => {
      token = page.token;
      if (closed) void window.spark.chatVisualFrames.close(page.token);
      else setOpened(page);
    }, () => undefined);
    return () => {
      closed = true;
      if (token) void window.spark.chatVisualFrames.close(token);
    };
  }, []);
  useEffect(() => {
    if (!opened) return;
    const allowed = messageLimit();
    let tallest = 0;
    const onMessage = (event: MessageEvent) => {
      if (!frame.current || event.source !== frame.current.contentWindow || !allowed()) return;
      const size = readVisualSize(event.data);
      // Only ever taller, so the conversation below does not move back and forth.
      if (size && size.height > tallest) onHeight(clampVisualHeight(tallest = size.height));
      const state = readVisualState(event.data);
      if (state !== undefined) onState(state);
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [opened, onHeight, onState]);
  useEffect(() => {
    if (!ready || html === undefined || html.length === sent.current) return;
    frame.current?.contentWindow?.postMessage({ jsonrpc: "2.0", method: DRAW, params: { html: html.slice(sent.current) } }, "*");
    sent.current = html.length;
  }, [ready, html]);
  useEffect(() => {
    if (ready) frame.current?.contentWindow?.postMessage(visualThemeMessage(theme), "*");
  }, [ready, theme]);
  return opened && <iframe ref={frame} src={opened.url} title={title} className="is-drawn" {...FRAME_ATTRIBUTES}
    style={{ colorScheme: theme.appearance }} onLoad={() => setReady(true)} />;
}

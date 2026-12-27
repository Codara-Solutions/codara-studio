import { useCallback, useEffect, useRef, useState } from "react";
import {
  clampVisualHeight,
  isVisualEscape,
  isVisualFrameRemoved,
  readVisualLink,
  readVisualSize,
  visualHeightFollower,
  visualThemeMessage,
} from "@shared/chat-html";
import type { ChatVisual } from "@shared/chat-visuals";
import { askToOpenLink, FRAME_ATTRIBUTES, GONE, TOO_MANY_MESSAGES, useFrameQuestions, VisualFrameShell } from "./VisualFrameShell";
import { messageLimit, useNearScreen, useVisualFrame, useVisualTheme } from "./useVisualFrame";

const DEFAULT_HEIGHT = 320;
/** A page that never reports its height is shown at the published one. */
const REVEAL_AFTER_LOAD_MS = 1_000;
const SLOW_LOAD_MS = 20_000;

// Heights by visual, so one that scrolls away and back does not jump.
const seenHeights = new Map<string, { width: number; height: number }>();

export default function HtmlVisual({ visual }: { visual: ChatVisual; chatId: string; onReply?(text: string): void | Promise<string | null> }) {
  const boxRef = useRef<HTMLDivElement>(null);
  const frameRef = useRef<HTMLIFrameElement>(null);
  const near = useNearScreen(boxRef);
  const theme = useVisualTheme();
  const { state, reload } = useVisualFrame(visual.id, near, theme);
  const { question, ask, dismissAll } = useFrameQuestions();
  const [height, setHeight] = useState(() => {
    const seen = seenHeights.get(visual.id);
    return seen?.height ?? clampVisualHeight((visual.kind === "html" && visual.height) || DEFAULT_HEIGHT);
  });
  const [full, setFull] = useState(false);
  const [shown, setShown] = useState(false);
  const [slow, setSlow] = useState(false);
  const [flooded, setFlooded] = useState(false);
  const [embeds, setEmbeds] = useState(false);
  const fullRef = useRef(full);
  fullRef.current = full;
  const url = state.status === "ready" ? state.frame.url : null;

  useEffect(() => {
    setShown(false);
    setSlow(false);
    setFlooded(false);
    setEmbeds(false);
    if (!url) return;
    const follow = visualHeightFollower();
    const allowed = messageLimit();
    let linkOpen = false;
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
        if (fullRef.current) return;
        const width = size.width ?? boxRef.current?.clientWidth ?? 0;
        follow(size.height, width, (next) => {
          seenHeights.set(visual.id, { width, height: next });
          setHeight(next);
        });
        return;
      }
      if (isVisualEscape(event.data)) return setFull(false);
      if (isVisualFrameRemoved(event.data)) return setEmbeds(true);
      const link = readVisualLink(event.data);
      // One question at a time: a page cannot stack them up.
      if (!link || linkOpen) return;
      linkOpen = true;
      void askToOpenLink(ask, link.url).then(() => { linkOpen = false; });
    };
    window.addEventListener("message", onMessage);
    return () => {
      window.clearTimeout(slowTimer);
      window.removeEventListener("message", onMessage);
      dismissAll();
    };
  }, [url, visual.id, ask, dismissAll]);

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
    question={question} notice={notice} busy={!shown}
    warning={embeds ? "This page tried to embed another page, which visuals cannot do." : null}>
    {url && <iframe key={url} ref={frameRef} src={url} title={visual.title} {...FRAME_ATTRIBUTES}
      style={{ colorScheme: theme.appearance }} onLoad={onLoad} />}
  </VisualFrameShell>;
}

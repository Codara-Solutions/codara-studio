import { createContext, useCallback, useContext, useEffect, useRef, useState } from "react";
import { isVisualFrameRemoved, readVisualLink, readVisualSize, visualHeightFollower, visualThemeMessage } from "@shared/chat-html";
import { CUSTOM_WIDGET_MAX_HEIGHT, CUSTOM_WIDGET_MIN_HEIGHT, readWidgetState, type CustomWidget as Saved } from "@shared/home-custom";
import { askToOpenLink, FRAME_ATTRIBUTES, FrameQuestionBox, useFrameQuestions } from "../chat-visuals/frames/VisualFrameShell";
import { messageLimit, useNearScreen, useVisualFrame, useVisualTheme } from "../chat-visuals/frames/useVisualFrame";
import { Card, Quiet } from "./card";
import type { WidgetProps } from "./widgets";

/** The widgets agents made; null until they are read. */
export const CustomWidgets = createContext<readonly Saved[] | null>(null);

export function useCustomWidgets(): readonly Saved[] | null {
  const [widgets, setWidgets] = useState<readonly Saved[] | null>(null);
  useEffect(() => {
    let turn = 0;
    const read = () => {
      const mine = ++turn;
      window.spark.home.library().then((next) => { if (mine === turn) setWidgets(next); }, () => undefined);
    };
    read();
    const off = window.spark.home.onLibrary(read);
    return () => {
      turn = -1;
      off();
    };
  }, []);
  return widgets;
}

const SAVE_AFTER_MS = 300;

function WidgetPage({ widget, live }: { widget: Saved; live: boolean }) {
  const { id, name, updatedAt } = widget;
  const box = useRef<HTMLDivElement>(null);
  const frame = useRef<HTMLIFrameElement>(null);
  const near = useNearScreen(box);
  const theme = useVisualTheme();
  const flush = useRef<() => Promise<unknown>>(async () => undefined);
  // Opened again when an agent changes the page, which starts from what the
  // page before it saved last.
  const open = useCallback(async (key: string, colors: typeof theme) => {
    await flush.current();
    return window.spark.home.openWidget(key, colors);
  }, [updatedAt]);
  const { state, reload } = useVisualFrame(id, near, theme, open);
  const { question, ask, dismissAll } = useFrameQuestions();
  const [height, setHeight] = useState(CUSTOM_WIDGET_MIN_HEIGHT);
  const [shown, setShown] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const url = state.status === "ready" ? state.frame.url : null;

  useEffect(() => {
    setShown(false);
    setProblem(null);
    if (!url) return;
    const follow = visualHeightFollower();
    const allowed = messageLimit();
    let asking = false;
    let kept: string | null = null;
    let timer: number | undefined;
    let saving: Promise<unknown> = Promise.resolve();
    const keep = () => {
      window.clearTimeout(timer);
      if (kept !== null) saving = window.spark.home.saveWidgetState(id, kept).catch(() => undefined);
      kept = null;
      return saving;
    };
    flush.current = keep;
    const onMessage = (event: MessageEvent) => {
      const page = frame.current?.contentWindow;
      if (!page || event.source !== page) return;
      if (!allowed()) {
        window.removeEventListener("message", onMessage);
        dismissAll();
        setProblem("This widget was stopped because it sent too many messages.");
        return;
      }
      const size = readVisualSize(event.data);
      if (size) {
        setShown(true);
        follow(size.height, size.width ?? 0, (next) => setHeight(Math.min(CUSTOM_WIDGET_MAX_HEIGHT, Math.max(CUSTOM_WIDGET_MIN_HEIGHT, next))));
        return;
      }
      if (isVisualFrameRemoved(event.data)) return setProblem("This widget tried to show another website inside itself, which widgets cannot do.");
      if (!live) return;
      const next = readWidgetState(event.data);
      if (next !== undefined) {
        kept = next;
        window.clearTimeout(timer);
        timer = window.setTimeout(() => void keep(), SAVE_AFTER_MS);
        return;
      }
      const link = readVisualLink(event.data);
      if (!link || asking) return;
      asking = true;
      void askToOpenLink(ask, link.url).then(() => { asking = false; });
    };
    window.addEventListener("message", onMessage);
    return () => {
      window.removeEventListener("message", onMessage);
      void keep();
      dismissAll();
    };
  }, [url, id, live, ask, dismissAll]);

  useEffect(() => {
    // Its opaque origin can only be addressed as "*". The message holds colors and nothing else.
    if (url && shown) frame.current?.contentWindow?.postMessage(visualThemeMessage(theme), "*");
  }, [theme, url, shown]);

  const failed = problem ?? (state.status === "failed" || state.status === "gone" ? "This widget could not be opened." : null);
  return <div ref={box} className="home-custom visual-frame">
    {question && <FrameQuestionBox question={question} />}
    {failed ? <Quiet retry={reload}>{failed}</Quiet>
      : !url ? <div style={{ height }} /> : <iframe key={url} ref={frame} src={url} title={name} {...FRAME_ATTRIBUTES} style={{ colorScheme: theme.appearance, height, opacity: shown ? 1 : 0 }}
        onLoad={() => setShown(true)} />}
  </div>;
}

export default function CustomWidget({ item, preview }: WidgetProps) {
  const widget = useContext(CustomWidgets)?.find(({ id }) => id === item.settings?.widget);
  if (!widget) return null;
  return <Card icon="custom" title={widget.name}><WidgetPage widget={widget} live={!preview} /></Card>;
}

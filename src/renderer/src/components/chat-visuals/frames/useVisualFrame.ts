import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type RefObject } from "react";
import { visualTheme, type VisualTheme } from "@shared/chat-html";
import type { ChatVisualFrame } from "@shared/chat-visual-frames";
import { subscribeAppTokens, type AppTokens } from "../../../lib/theme-tokens";
import { onSecretHold, secretFieldHeld } from "../../../lib/secretHold";
import { usePreferences } from "../../../preferences/usePreferences";

function hex(color: string): string {
  const channels = /^rgba?\((\d+), (\d+), (\d+)\)$/.exec(color);
  return channels ? `#${channels.slice(1).map((value) => Number(value).toString(16).padStart(2, "0")).join("")}` : color;
}

function themeFrom(tokens: AppTokens): VisualTheme {
  return visualTheme(document.documentElement.dataset.themeMode === "light" ? "light" : "dark", {
    background: hex(tokens.background), panel: hex(tokens.panel), panel2: hex(tokens.panel2), panel3: hex(tokens.panel3),
    ink: hex(tokens.foreground), inkDim: hex(tokens.foregroundDim), muted: hex(tokens.muted),
    rule: hex(tokens.border), ruleStrong: hex(tokens.borderStrong),
    accent: hex(tokens.accent), onAccent: hex(tokens.accentForeground),
    danger: hex(tokens.danger), ok: hex(tokens.ok), info: hex(tokens.info), warn: hex(tokens.warn),
  });
}

/** Studio's colors as a visual gets them. The object changes only when a color does. */
export function useVisualTheme(): VisualTheme {
  const [theme, setTheme] = useState(() => visualTheme(document.documentElement.dataset.themeMode === "light" ? "light" : "dark"));
  useEffect(() => subscribeAppTokens((tokens) => {
    const next = themeFrom(tokens);
    setTheme((current) => (JSON.stringify(current) === JSON.stringify(next) ? current : next));
  }), []);
  return theme;
}

/** True from the first time the element comes near the screen. */
export function useNearScreen(ref: RefObject<HTMLElement | null>): boolean {
  const [near, setNear] = useState(false);
  useEffect(() => {
    const node = ref.current;
    if (near || !node) return;
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) setNear(true);
    }, { rootMargin: "600px" });
    observer.observe(node);
    return () => observer.disconnect();
  }, [near, ref]);
  return near;
}

export type VisualFrameState =
  | { status: "loading" }
  | { status: "ready"; frame: ChatVisualFrame }
  | { status: "gone" }
  | { status: "failed" };

const LOADING: VisualFrameState = { status: "loading" };

/** The user is typing a secret, so no page may be loaded: it could take the keyboard. */
export const useSecretHeld = (): boolean => useSyncExternalStore(onSecretHold, secretFieldHeld);

type OpenFrame = (id: string, theme: VisualTheme) => Promise<ChatVisualFrame | null>;

const openVisual: OpenFrame = (id, theme) => window.spark.chatVisualFrames.open(id, theme);

/** Opens the visual's document, and opens it again on `reload` and when the internet setting changes. Closed while the user types a secret. */
export function useVisualFrame(id: string, enabled: boolean, theme: VisualTheme, openFrame = openVisual): { state: VisualFrameState; reload(): void } {
  const { preferences, hydrated } = usePreferences();
  const network = preferences.chatVisualsNetwork ?? "allow";
  const [round, setRound] = useState(0);
  const [state, setState] = useState<VisualFrameState>(LOADING);
  // The page starts in the current theme and is told about later ones.
  const themeRef = useRef(theme);
  themeRef.current = theme;
  const held = useSecretHeld();
  const open = enabled && hydrated && !held;
  useEffect(() => {
    setState(LOADING);
    if (!open) return;
    let closed = false;
    let token: string | null = null;
    openFrame(id, themeRef.current).then(
      (frame) => {
        if (closed) {
          if (frame) void window.spark.chatVisualFrames.close(frame.token);
          return;
        }
        token = frame?.token ?? null;
        setState(frame ? { status: "ready", frame } : { status: "gone" });
      },
      () => { if (!closed) setState({ status: "failed" }); },
    );
    return () => {
      closed = true;
      if (token) void window.spark.chatVisualFrames.close(token);
    };
  }, [id, open, openFrame, network, round]);
  return useMemo(() => ({ state: held ? LOADING : state, reload: () => setRound((value) => value + 1) }), [state, held]);
}

const MAX_MESSAGES_PER_SECOND = 300;

/** Counts a page's messages: false once it sends more than the frame should have to read. */
export function messageLimit(now: () => number = () => performance.now()): () => boolean {
  let windowStart = -Infinity;
  let count = 0;
  return () => {
    const at = now();
    if (at - windowStart >= 1_000) {
      windowStart = at;
      count = 0;
    }
    count += 1;
    return count <= MAX_MESSAGES_PER_SECOND;
  };
}

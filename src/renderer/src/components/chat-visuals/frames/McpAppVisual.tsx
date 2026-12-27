// Adapted from T3 Code (apps/web/src/components/chat/McpAppFrame.tsx).
// Copyright (c) T3 Tools Inc. MIT License.

import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { isVisualEscape } from "@shared/chat-html";
import type { ChatVisual } from "@shared/chat-visuals";
import {
  clampMcpAppHeight,
  makeMcpAppHost,
  MCP_APP_DEFAULT_HEIGHT,
  MCP_APP_MAX_HEIGHT,
  mcpAppStyleVariables,
  type McpAppHost,
  type McpAppHostContext,
} from "@shared/mcp-app";
import { attachMcpAppDocumentLink, type McpAppLinkStop } from "./mcpAppDocumentLink";
import { messageLimit, useNearScreen, useVisualFrame, useVisualTheme } from "./useVisualFrame";
import { askToOpenLink, FRAME_ATTRIBUTES, GONE, TOO_MANY_MESSAGES, useFrameQuestions, VisualFrameShell, type FrameQuestion } from "./VisualFrameShell";

const DECLINED = "Declined by the user.";

// What each app adds to the user's messages. Main keeps it when the app scrolls out of the timeline.
const notes = new Map<string, string>();

/** The app gets the reason, without the channel Electron puts in front of it. */
const fromMain = <T,>(answer: Promise<T>): Promise<T> => answer.catch((error: unknown) => {
  throw new Error(error instanceof Error ? error.message.replace(/^Error invoking remote method '[^']+': (?:\w*Error: )?/, "") : "Request failed.");
});

export default function McpAppVisual({ visual, chatId, onReply }: { visual: ChatVisual; chatId: string; onReply?(text: string): void | Promise<string | null> }) {
  const boxRef = useRef<HTMLDivElement>(null);
  const frameRef = useRef<HTMLIFrameElement>(null);
  const hostRef = useRef<McpAppHost | null>(null);
  const near = useNearScreen(boxRef);
  const theme = useVisualTheme();
  const { state, reload } = useVisualFrame(visual.id, near, theme);
  const { question, ask, dismissAll } = useFrameQuestions();
  const [height, setHeight] = useState(() => clampMcpAppHeight((visual.kind === "mcp-app" && visual.height) || MCP_APP_DEFAULT_HEIGHT));
  const [width, setWidth] = useState(0);
  const [full, setFull] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const noteKey = `${chatId}\n${visual.id}`;
  const [note, setNote] = useState(() => notes.get(noteKey) ?? "");
  // Tied to the document it is about, so opening another one starts clean.
  const [ended, setEnded] = useState<{ url: string; reason: McpAppLinkStop | "closed" } | null>(null);
  const server = visual.kind === "mcp-app" ? visual.server : visual.title;
  const frame = state.status === "ready" && state.frame.kind === "mcp-app" ? state.frame : null;
  const stopped = ended !== null && ended.url === frame?.url ? ended.reason : null;
  // The host outlives renders: rebuilding it would lose the app's session.
  const live = useRef({ theme, width, full, onReply, server });
  live.current = { theme, width, full, onReply, server };

  useEffect(() => {
    const box = boxRef.current;
    if (!box) return;
    const observer = new ResizeObserver(() => {
      setWidth(box.clientWidth);
      hostRef.current?.updateHostContext();
    });
    observer.observe(box);
    return () => observer.disconnect();
  }, []);

  // Before paint, so the app's first message finds a listener.
  useLayoutEffect(() => {
    setLoaded(false);
    const node = frameRef.current;
    if (!frame || !node) return;
    const hostContext = (): McpAppHostContext => {
      const current = live.current;
      return {
        theme: current.theme.appearance,
        styles: { variables: mcpAppStyleVariables(current.theme.variables) },
        displayMode: current.full ? "fullscreen" : "inline",
        availableDisplayModes: ["inline", "fullscreen"],
        containerDimensions: current.full
          ? { width: node.clientWidth, height: node.clientHeight }
          : { width: current.width || node.clientWidth, maxHeight: MCP_APP_MAX_HEIGHT },
        platform: "desktop",
        locale: navigator.language,
        timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
        userAgent: `codara-studio/${frame.hostVersion}`,
        deviceCapabilities: {
          touch: window.matchMedia("(pointer: coarse)").matches,
          hover: window.matchMedia("(hover: hover)").matches,
        },
        safeAreaInsets: { top: 0, right: 0, bottom: 0, left: 0 },
      };
    };
    const requireOpen = () => {
      if (hostRef.current !== host) throw new Error("The app was closed.");
    };
    const approve = async (question: Omit<FrameQuestion, "dismiss" | "choices"> & { yes: string }) => {
      const answer = await ask({ message: question.message, detail: question.detail, choices: [{ id: "yes", label: question.yes }], dismiss: "Don't allow" });
      if (answer !== "yes") throw new Error(DECLINED);
      requireOpen();
    };
    // Only a click or key press inside the app counts, not one elsewhere in Studio.
    const usedByPerson = () => document.activeElement === node && navigator.userActivation.isActive;
    const link = attachMcpAppDocumentLink(
      node,
      frame.proof,
      messageLimit(),
      (data) => {
        if (isVisualEscape(data)) setFull(false);
        else host.receive(data);
      },
      (reason) => {
        hostRef.current = null;
        host.dispose();
        dismissAll();
        setFull(false);
        setEnded({ url: frame.url, reason });
      },
    );
    const host = makeMcpAppHost({
      csp: frame.csp,
      hostVersion: frame.hostVersion,
      post: link.post,
      hostContext,
      callTool: async ({ name, arguments: args }) => {
        const first = await fromMain(window.spark.chatVisualFrames.callTool(chatId, visual.id, name, args, false));
        requireOpen();
        if (first.kind === "result") return first.result;
        await approve({
          message: `Allow ${live.current.server} to run ${first.title}?`,
          detail: Object.keys(args).length > 0 ? JSON.stringify(args, null, 2) : undefined,
          yes: "Allow once",
        });
        const second = await fromMain(window.spark.chatVisualFrames.callTool(chatId, visual.id, name, args, true));
        if (second.kind !== "result") throw new Error("Request failed.");
        return second.result;
      },
      readResource: ({ uri }) => fromMain(window.spark.chatVisualFrames.readResource(chatId, visual.id, uri)),
      openLink: async (url) => {
        if (!usedByPerson()) throw new Error("Links open only from a click in the app.");
        if (!(await askToOpenLink(ask, url))) throw new Error(DECLINED);
      },
      sendMessage: async (text) => {
        if (!live.current.onReply) throw new Error("Messages are not available here.");
        await approve({ message: `Send this message from ${live.current.server}?`, detail: text, yes: "Send" });
        const problem = await live.current.onReply?.(text);
        if (typeof problem === "string") throw new Error(problem);
      },
      updateModelContext: async (context) => {
        const text = await fromMain(window.spark.chatVisualFrames.setContext(chatId, visual.id, context));
        notes.set(noteKey, text);
        setNote(text);
      },
      requestDisplayMode: async (mode) => {
        const current = live.current.full ? "fullscreen" : "inline";
        const next = mode === "fullscreen";
        if (next && (!usedByPerson() || document.querySelector(".visual-frame-layer[data-full], dialog[open]"))) return current;
        flushSync(() => setFull(next));
        return next ? "fullscreen" : "inline";
      },
      onRequestTeardown: () => {
        if (live.current.full) return setFull(false);
        void host.teardown().then(() => { if (hostRef.current === host) setEnded({ url: frame.url, reason: "closed" }); });
      },
      onSizeChanged: (size) => {
        if (!live.current.full && size.height !== undefined) setHeight(clampMcpAppHeight(size.height));
      },
    });
    hostRef.current = host;
    host.setToolCall({ arguments: frame.arguments, result: frame.result });
    return () => {
      hostRef.current = null;
      dismissAll();
      void host.teardown();
      host.dispose();
      link.dispose();
    };
  }, [frame, visual.id, chatId, noteKey, ask, dismissAll]);

  useEffect(() => { hostRef.current?.updateHostContext(); }, [theme, width, full]);

  const notice = stopped === "closed" ? { text: `The ${server} app was closed.`, retry: "Show app" }
    : stopped === "navigated" ? { text: `The ${server} app left its page and was stopped.`, retry: "Reload" }
    : stopped === "missing" ? { text: `The ${server} app did not start.`, retry: "Try again" }
    : stopped === "flooded" ? TOO_MANY_MESSAGES
    : state.status === "gone" ? GONE
    : state.status === "failed" ? { text: `The ${server} app could not be opened.`, retry: "Try again" }
    : null;

  return <><VisualFrameShell boxRef={boxRef} title={`${server}: ${visual.title}`} height={height} full={full} onFull={setFull} onReload={reload}
    question={question} notice={notice} busy={!loaded} bordered={frame?.prefersBorder === true}>
    {frame && <iframe key={frame.url} ref={frameRef} src={frame.url} title={`${server} app`} {...FRAME_ATTRIBUTES}
      style={{ colorScheme: theme.appearance }} onLoad={() => setLoaded(true)} />}
  </VisualFrameShell>
    {note && <details className="visual-frame-note"><summary>{server} adds a note to your messages</summary><pre tabIndex={0}>{note}</pre></details>}
  </>;
}

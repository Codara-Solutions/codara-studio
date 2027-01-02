import React, { useCallback, useEffect, useMemo, useRef } from "react";
import type { ChatEngineRuntime, ChatOpenRequest, ChatSettings, ChatSnapshot } from "@shared/chat-engine";
import { isRemotePath } from "@shared/remote";
import { engineChatPanes, type SwitchView } from "../lib/engineChatPanes";
import { chatOpenRequest, showsEngineChat } from "./engineChatLeaf";
import type { TerminalLeaf } from "./types";
import "./engine-chat-pane.css";

const EngineChat = React.lazy(() => import("../components/chat-engine/EngineChat"));

/** The step or question of a pane whose session moves between Chat and Terminal. */
function SwitchBar({ paneId, view }: { paneId: string; view: SwitchView }) {
  const ref = useRef<HTMLDivElement>(null);
  const asks = view.choices.length > 0;
  // The keyboard goes to the question only when it was in this pane already.
  useEffect(() => {
    if (!asks) return;
    const pane = ref.current?.closest("[data-terminal-pane-id]");
    const focused = document.activeElement;
    if (focused && focused !== document.body && !pane?.contains(focused)) return;
    ref.current?.focus({ preventScroll: true });
  }, [asks, view.text]);
  const answer = (id: string) => engineChatPanes()?.answer(paneId, id);
  return (
    <div
      ref={ref}
      tabIndex={-1}
      className={`engine-chat-switch${view.error ? " is-error" : ""}`}
      role={asks ? "alertdialog" : "status"}
      aria-label={view.text}
      data-testid="chat-switch"
      onMouseDown={(event) => event.stopPropagation()}
      onKeyDown={(event) => {
        if (event.key !== "Escape" || !view.choices.some((choice) => choice.id === "cancel")) return;
        event.preventDefault();
        event.stopPropagation();
        answer("cancel");
      }}
    >
      <p>{view.text}</p>
      {view.details?.map((line) => <p key={line} className="engine-chat-switch-detail">{line}</p>)}
      {asks && (
        <div className="engine-chat-switch-actions">
          {view.choices.map((choice) => (
            <button
              key={choice.id}
              type="button"
              className={`spark-btn${choice.kind === "primary" ? " is-primary" : choice.kind === "danger" ? " is-danger" : ""}`}
              data-choice={choice.id}
              onClick={() => answer(choice.id)}
            >
              {choice.label}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

export default function EngineChatPane({ leaf, workspaceId, visible, active, paneControls, onForked }: {
  leaf: TerminalLeaf;
  workspaceId: string | null;
  visible: boolean;
  active: boolean;
  paneControls: React.ReactNode;
  onForked: (leaf: TerminalLeaf, nativeSessionId: string) => void;
}) {
  const { paneId, engineChat } = leaf;
  const panes = engineChatPanes();
  const view = panes?.view(paneId);
  const shown = showsEngineChat(leaf);
  useEffect(() => {
    panes?.setVisible(paneId, visible);
    return () => panes?.setVisible(paneId, false);
  }, [panes, paneId, visible]);

  // What a mounted chat opens with. Its own later changes (settings, the id it
  // got) reach the leaf too and must not read as another chat to open.
  const mounted = shown && view?.mounted === true;
  const agentMount = view?.agentMount ?? 0;
  const opening = useMemo<ChatOpenRequest | null>(
    () => (mounted && engineChat ? chatOpenRequest(engineChat, paneId, workspaceId) : null),
    [mounted, agentMount, paneId, workspaceId],
  );
  const onOpened = useCallback((snapshot: ChatSnapshot) => engineChatPanes()?.opened(paneId, snapshot), [paneId]);
  const onOpenInTerminal = useCallback(() => void engineChatPanes()?.toTerminal(paneId), [paneId]);
  const onContinueWith = useCallback((runtime: ChatEngineRuntime, settings?: ChatSettings) =>
    engineChatPanes()?.continueWith(paneId, runtime, settings) ?? Promise.resolve({ ok: false as const, error: "Chat is not available." }), [paneId]);
  const forked = useCallback((nativeSessionId: string) => onForked(leaf, nativeSessionId), [leaf, onForked]);

  // Behind it the terminal starts or ends, or Chat reads its conversation. A
  // question shows the pane again: a failed terminal says there what went wrong.
  const switching = view?.switching;
  // Chat unmounts with the view and leaves with the leaf, not in one render.
  const covered = switching && switching.choices.length === 0 && engineChat &&
    (switching.to === "chat" || engineChat.handoff === "to-terminal" || !view.mounted);

  return (
    <>
      {shown && (
        <div className="engine-chat-pane">
          {opening && view && (
            <React.Suspense fallback={null}>
              <EngineChat
                key={agentMount}
                chatId={view.chatId}
                opening={opening}
                visible={visible}
                active={active}
                paneControls={paneControls}
                onOpened={onOpened}
                onOpenInTerminal={isRemotePath(opening.cwd) ? undefined : onOpenInTerminal}
                onForked={forked}
                onContinueWith={onContinueWith}
                draftKey={paneId}
                initialDraft={leaf.chatDraft}
              />
            </React.Suspense>
          )}
        </div>
      )}
      {covered && <div className="engine-chat-cover" data-testid="chat-switch-cover" />}
      {switching && <SwitchBar paneId={paneId} view={switching} />}
    </>
  );
}

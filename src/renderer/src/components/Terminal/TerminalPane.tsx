import { TerminalAnswers } from "./InlineAnswer";
import type { TmuxTarget } from "@shared/tmux";
import { isRemotePath } from "@shared/remote";
import type { SearchAddon } from "@xterm/addon-search";
import { forwardRef, useCallback, useEffect, useImperativeHandle, useRef, useState } from "react";
import type {
  PtyExitInfo,
  RuntimeState,
  ShellInfo,
  TerminalAgentForegroundState,
} from "@shared/types";
import {
  useTerminalSession,
  type SparkOpenInput,
} from "./useTerminalSession";
import type { ChatSettings } from "@shared/chat-engine";
import type { TerminalAgentSession, TerminalLeafHibernation } from "../../tabs/types";
import type { AgentPermission } from "../../workers/launch-commands";
import { TerminalLinkMenu, type TerminalLinkMenuRequest } from "./TerminalLinkMenu";

// TerminalPane wraps a single xterm pane in a forwardRef component so the
// parent strip can imperatively `write`, `focus`, copy the visible buffer,
// or read the current selection — useful for paste-into-terminal UX, tests,
// and reusing a pane to bootstrap a new agent worker.
//
// Visibility is controlled by the parent: hidden panes stay mounted (so the
// PTY survives tab switches) but get visibility:hidden + pointer-events:none
// so they can't accidentally steal focus from the active pane, and are
// shifted off the viewport so xterm stops rendering them.

export interface TerminalPaneHandle {
  write: (data: string) => void;
  focus: () => void;
  getBuffer: (maxLines?: number) => string | null;
  getSelection: () => string | null;
}

interface Props {
  sessionId: string;
  workspaceId?: string;
  shell: ShellInfo;
  visible: boolean;
  scrollbackLineLimit: number;
  initialCwd?: string;
  initialCommand?: string;
  machineAttachment?: import("@shared/machines").MachineAttachment;
  guestSession?: string;
  extraEnv?: Record<string, string>;
  // Mirror-pane mode. When true the xterm attaches to the PTY's data stream
  // (so output renders) but the pane does NOT forward keystrokes or send
  // pty.resize calls. Use when a second pane needs to observe the same PTY
  // whose canonical xterm is mounted in TerminalStack — without this, two
  // ResizeObservers race and the smaller cols/rows wins, garbling the
  // canonical pane's display.
  readOnly?: boolean;
  // Input-only mirror. Forwards no keystrokes (like readOnly) but DOES send
  // pty.resize calls. Use when this pane owns the PTY's dimensions as the only
  // view of the PTY (e.g. the chat panel's backend-terminal tab). All other
  // canonical duties (raw-tail replay, runtime-state reports) are kept.
  inputBlocked?: boolean;
  // Keep input/lifecycle ownership here while another client controls the
  // PTY's cols/rows. Used by phone-origin Studio tabs.
  externalSizeOwner?: boolean;
  initialExternalCols?: number;
  initialExternalRows?: number;
  // Raw-tail reattach mode. Opt-in, default off — only ChatPanel's backend
  // terminal sets it. Makes every re-attach behave like the first attach
  // (unmount → pty.detach, remount → replay main's raw pty tail) so a live Ink
  // TUI reattaches cleanly instead of garbling under a flattened-text snapshot
  // replay. See the option's WHY-comment in useTerminalSession.ts.
  rawTailReattach?: boolean;
  // Write PTY bytes into xterm even while hidden. Opt-in, default off. Used by
  // persistent live-TUI hosts and normal workspace terminals whose rendered
  // buffer must remain immediately ready across tab/workspace switches.
  writeWhileHidden?: boolean;
  // See useTerminalSession: gates the pane taking the keyboard on its own.
  mayAutoFocus?: () => boolean;
  onSearchReady?: (addon: SearchAddon) => void;
  onExit?: (info: PtyExitInfo) => void;
  onCwd?: (cwd: string) => void;
  onDetectedLocalUrl?: (url: string, meta?: { replayed?: boolean }) => void;
  onSparkOpen?: (input: SparkOpenInput) => void;
  onActivity?: () => void;
  onUserInput?: () => void;
  onAgentState?: (state: TerminalAgentForegroundState) => void;
  // Forwarded straight to useTerminalSession: fires when the live-state poller
  // confirms a new RuntimeState (working / blocked / idle / done) for the
  // foreground agent. Lets the owning stack surface the finer state on a chip.
  onRuntimeState?: (state: RuntimeState) => void;
  // Durable Claude/Codex session pointer for this pane; drives capture (fresh
  // Codex) and restore (reopened panes). See useTerminalSession.
  agentSession?: TerminalAgentSession | null;
  agentPermission?: AgentPermission;
  nativeCodexProfileId?: string;
  nativeClaudeProfileId?: string;
  nativeGrokProfileId?: string;
  // One-shot hydration marker: true only on the pane's first mount after app
  // boot when its agent was running at quit. Gates the restore in
  // useTerminalSession; consumed via onBootResumeConsumed.
  bootResume?: boolean;
  /** The tmux session this pane showed, attached again on its first spawn. */
  tmux?: TmuxTarget;
  onResumeUnavailable?: () => void;
  // Fires when a failed Claude restore self-heals into a fresh forced-id
  // session so the owner can persist the replacement pointer.
  onResumeFallback?: (session: TerminalAgentSession) => void;
  // Fires once the boot restore was attempted (any outcome) so the owner can
  // clear the leaf's `bootResume` marker.
  onBootResumeConsumed?: () => void;
  // Agent hibernation: the leaf's sleeping mark. The pane resumes the agent
  // once the user asked (resumeRequested) and it is on screen, then reports
  // onWoke.
  hibernation?: TerminalLeafHibernation | null;
  onWoke?: () => void;
  // The pane's agent sleeps though the leaf has no mark (a window reload
  // while it slept): the owner marks the leaf.
  onAsleep?: (hibernation: TerminalLeafHibernation) => void;
  // Enter or a printable key in the sleeping pane.
  onResumeRequest?: () => void;
  onWakeFailed?: (message: string) => void;
  // The session moves here from Chat; see useTerminalSession.
  fromChat?: ChatSettings | null;
  onFromChatFailed?: (message: string) => void;
  onSavedInChat?: (session: TerminalAgentSession | null) => boolean;
}

// Far enough past any display edge that no part of the pane intersects the
// viewport.
const HIDDEN_PANE_TRANSFORM = "translateX(-100000px)";

export const TerminalPane = forwardRef<TerminalPaneHandle, Props>(
  function TerminalPane(
    {
      sessionId,
      workspaceId,
      shell,
      visible,
      scrollbackLineLimit,
      initialCwd,
      initialCommand,
      machineAttachment,
      guestSession,
      extraEnv,
      readOnly,
      inputBlocked,
      externalSizeOwner,
      initialExternalCols,
      initialExternalRows,
      rawTailReattach,
      writeWhileHidden,
      mayAutoFocus,
      onSearchReady,
      onExit,
      onCwd,
      onDetectedLocalUrl,
      onSparkOpen,
      onActivity,
      onUserInput,
      onAgentState,
      onRuntimeState,
      agentSession,
      agentPermission,
      nativeCodexProfileId,
      nativeClaudeProfileId,
      nativeGrokProfileId,
      bootResume,
      tmux,
      onResumeUnavailable,
      onResumeFallback,
      onBootResumeConsumed,
      hibernation,
      onWoke,
      onAsleep,
      onResumeRequest,
      onWakeFailed,
      fromChat,
      onFromChatFailed,
      onSavedInChat,
    },
    ref,
  ) {
    const containerRef = useRef<HTMLDivElement>(null);
    const [linkMenu, setLinkMenu] = useState<TerminalLinkMenuRequest | null>(null);

    const session = useTerminalSession({
      container: containerRef,
      visible,
      sessionId,
      workspaceId,
      shell,
      scrollbackLineLimit,
      initialCwd,
      initialCommand,
      machineAttachment,
      guestSession,
      extraEnv,
      readOnly,
      inputBlocked,
      externalSizeOwner,
      initialExternalCols,
      initialExternalRows,
      rawTailReattach,
      writeWhileHidden,
      mayAutoFocus,
      onSearchReady,
      onExit,
      onCwd,
      onDetectedLocalUrl,
      onSparkOpen,
      onLinkMenu: setLinkMenu,
      onActivity,
      onUserInput,
      onAgentState,
      onRuntimeState,
      agentSession,
      agentPermission,
      nativeCodexProfileId,
      nativeClaudeProfileId,
      nativeGrokProfileId,
      bootResume,
      tmux,
      onResumeUnavailable,
      onResumeFallback,
      onBootResumeConsumed,
      hibernation,
      onWoke,
      onAsleep,
      onResumeRequest,
      onWakeFailed,
      fromChat,
      onFromChatFailed,
      onSavedInChat,
    });

    // A pane that leaves the screen takes its link menu with it.
    useEffect(() => {
      if (!visible) setLinkMenu(null);
    }, [visible]);

    // Main saves each pane's output at most once a minute while it prints; a
    // pane leaving the screen is saved at once.
    const wasVisible = useRef(visible);
    useEffect(() => {
      if (wasVisible.current && !visible) {
        void window.spark.terminalScrollback?.flush?.(sessionId).catch(() => undefined);
      }
      wasVisible.current = visible;
    }, [visible, sessionId]);
    const focusTerminal = session.focus;
    const closeLinkMenu = useCallback(
      (refocusTerminal: boolean) => {
        setLinkMenu(null);
        if (refocusTerminal) focusTerminal();
      },
      [focusTerminal],
    );

    useImperativeHandle(
      ref,
      () => ({
        write: (data: string) => session.write(data),
        focus: () => session.focus(),
        // TerminalStack uses this for both periodic and quit-time layout snapshots.
        getBuffer: (max?: number) => isRemotePath(initialCwd) ? null : session.getBuffer(max),
        getSelection: () => session.getSelection(),
      }),
      [session, initialCwd],
    );

    return (
      <div
        className="codara-terminal-session"
        // Lets the jump palette put the keyboard in this exact pane.
        data-pane-id={sessionId}
        style={{
          display: "flex",
          flex: 1,
          alignSelf: "stretch",
          position: "relative",
          width: "100%",
          height: "100%",
          minWidth: 0,
          minHeight: 0,
          overflow: "hidden",
          visibility: visible ? "visible" : "hidden",
          pointerEvents: visible ? "auto" : "none",
          // xterm pauses its renderer only while an IntersectionObserver
          // reports the screen off the viewport, which visibility:hidden alone
          // never does, so a hidden pane still fed by writeWhileHidden would
          // redraw its WebGL canvas every frame. A transform leaves layout, the
          // fit and the PTY size untouched, and xterm repaints in full on return.
          transform: visible ? undefined : HIDDEN_PANE_TRANSFORM,
        }}
      >
        <div
          ref={containerRef}
          className="xterm-host"
          style={{
            display: "flex",
            flex: 1,
            alignSelf: "stretch",
            width: "100%",
            height: "100%",
            minWidth: 0,
            minHeight: 0,
          }}
          onMouseDown={() => {
            // Defer to the next microtask so xterm's own click-to-position
            // selection logic runs first. Without this, the focus call
            // collapses the click into a single-cell selection.
            queueMicrotask(() => session.focus());
          }}
        />
        {visible && <TerminalAnswers paneId={sessionId} terminal={session.terminal} />}
        {linkMenu ? <TerminalLinkMenu request={linkMenu} onClose={closeLinkMenu} /> : null}
      </div>
    );
  },
);

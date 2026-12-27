import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { createPortal } from "react-dom";
import { AGENT_CLI_LABELS } from "@shared/agent-cli-updates";
import { AgentInstallList } from "../agent-install/AgentInstall";
import { useWorkspaceAgentTools } from "../agent-cli-updates/useInstalledAgentTools";
import { SESSION_SEARCH_AGENT_LABEL } from "@shared/session-search";
import type { PickerHints } from "../../tabs/TabBar";
import { SESSION_LAUNCHERS } from "../../workers/launch-commands";
import { CloseIcon } from "../icons";
import type { GuestSessionAgent } from "@shared/guest-sessions";
import GuestSessionHistory from "./GuestSessionHistory";
import SessionPicker from "./SessionPicker";
import { agentBrandColor } from "../../lib/agent-brand";
import { IS_WINDOWS } from "../../shortcuts/platform";
import { keyBelongsToOtherModal } from "../../shortcuts/modal-keys";
import { setLaunchView } from "./launch-view";
import LaunchViewSwitch from "./LaunchViewSwitch";
import SessionAgentMark from "./SessionAgentMark";
import CapabilitiesButton from "../chat/composer/CapabilitiesButton";
import "./session-launcher.css";

const LABELS = { ...SESSION_SEARCH_AGENT_LABEL, ...AGENT_CLI_LABELS };

function navigate(event: ReactKeyboardEvent<HTMLElement>) {
  if (!event.currentTarget.contains(event.target as Node)) return;
  if (event.defaultPrevented || (event.target as Element).closest(".sp-controls, .sp-detail, .sp-list, .session-transfer")) return;
  if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
  if (event.key === "/") {
    const search = event.currentTarget.querySelector<HTMLInputElement>(".sp-search");
    if (search) {
      event.preventDefault();
      search.focus();
    }
    return;
  }
  const horizontal = event.key === "ArrowLeft" || event.key === "ArrowRight";
  if (horizontal) {
    const modes = event.currentTarget.querySelector(".session-heading .spark-segmented");
    if (modes) {
      event.preventDefault();
      const chat = event.key === "ArrowLeft";
      setLaunchView(chat ? "chat" : "terminal");
      if (modes.contains(document.activeElement)) modes.querySelectorAll("button")[chat ? 0 : 1]?.focus();
      return;
    }
  }
  if (!horizontal && event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
  event.preventDefault();
  const rows = [...event.currentTarget.querySelectorAll<HTMLButtonElement>(".session-choice")];
  const at = rows.findIndex((row) => row === document.activeElement);
  const forward = event.key === "ArrowDown" || event.key === "ArrowRight";
  const current = at < 0 && !forward ? 0 : at;
  rows[(current + (forward ? 1 : -1) + rows.length) % rows.length]?.focus();
}

export default function SessionLauncher({ cwd, guest, draft, hints, onStart, onGuestResume, onShell, onClose }: {
  cwd: string | null;
  /** The SSH workspace whose past sessions are read on its host. */
  guest?: { workspaceId: string; hostId: string } | null;
  draft?: boolean;
  hints: PickerHints;
  onStart: (command: string) => void;
  onGuestResume?: (agent: GuestSessionAgent, ticket: string, workspaceId: string) => void;
  onShell: () => void;
  onClose?: () => void;
}) {
  const hostId = guest?.hostId ?? null;
  const { tools: installed, state, refresh } = useWorkspaceAgentTools(hostId);
  const agents = SESSION_LAUNCHERS.filter(([id]) => installed?.includes(id));
  const [expanded, setExpanded] = useState(false);
  // The install list stays after the first agent lands, for its next step.
  const [adding, setAdding] = useState(false);
  const none = !hostId && installed?.length === 0;
  useEffect(() => { if (none) setAdding(true); }, [none]);
  const offline = state === "disconnected" || state === "error";
  const status = !hostId ? (installed ? "Install an agent to get started." : "Checking installed agents…")
    : installed ? `No agents found on ${hostId}.`
    : state === "connecting" ? `Connecting to ${hostId}…`
    : offline ? `${hostId} is not connected.`
    : state ? `Couldn’t check agents on ${hostId}.` : `Checking agents on ${hostId}…`;
  const heading = draft ? "Choose an agent" : "Start a session";
  const hint = !cwd ? "Remote agents open in Terminal."
    : IS_WINDOWS ? (draft ? "Copy your draft from Transcript and paste it into Terminal." : "Send messages in Terminal. Read replies in Transcript.")
    : draft ? "Review the draft in Chat before sending it." : null;
  const dialog = useRef<HTMLDivElement>(null);
  const first = useRef<HTMLButtonElement>(null);
  const choices = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    // Keep arrow shortcuts available while discovery runs. Respect focus if
    // the user already moved to another control before the result arrived.
    if (document.activeElement === choices.current) first.current?.focus({ preventScroll: true });
  }, [agents.length]);
  useLayoutEffect(() => {
    if (!dialog.current) return;
    const previous = document.activeElement;
    (first.current ?? choices.current)?.focus({ preventScroll: true });
    return () => {
      if (previous instanceof HTMLElement && previous.isConnected) previous.focus({ preventScroll: true });
    };
  }, []);
  useEffect(() => {
    if (!onClose || expanded) return;
    const handleEscape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || keyBelongsToOtherModal(event, dialog.current)) return;
      event.preventDefault();
      onClose();
    };
    document.addEventListener("keydown", handleEscape);
    return () => document.removeEventListener("keydown", handleEscape);
  }, [expanded, onClose]);
  function collapse() {
    setExpanded(false);
    (first.current ?? choices.current)?.focus({ preventScroll: true });
  }
  function retry() {
    // The button leaves while the host is read; keep the launcher's keys working.
    choices.current?.focus({ preventScroll: true });
    // Once connected, the status event reads the host's agents.
    if (offline && hostId) void window.spark.remote.connect(hostId).catch(() => {});
    else refresh();
  }
  function choose(action: () => void) {
    if (!draft) onClose?.();
    action();
  }
  const content = (
    <section className={`session-launcher${expanded ? " is-searching" : ""}`} aria-label={heading} onKeyDown={navigate}>
      <header className="session-heading">
        <h1>{heading}</h1>
        {!draft && cwd && <LaunchViewSwitch launcher />}
        {onClose && (
          <button type="button" className="session-link session-close" aria-label="Close" onClick={onClose}>
            <CloseIcon />
          </button>
        )}
      </header>
      {hint && <p>{hint}</p>}
      {!agents.length && <p role="status">{status}
        {hostId && state && state !== "connecting" && <button type="button" className="session-link" onClick={retry}>
          {offline ? "Connect" : "Refresh"}
        </button>}
      </p>}
      <div ref={choices} tabIndex={-1} className="session-agents" role="group" aria-label="Start with an agent"
        style={agents.length ? { gridTemplateColumns: `repeat(${agents.length}, minmax(0, 1fr))` } : undefined}>
        {agents.map(([agent, command], index) => (
          <button type="button" key={agent} ref={index === 0 ? first : null} className="session-choice"
            style={{ "--choice-tint": agentBrandColor(agent) } as CSSProperties}
            onClick={() => choose(() => onStart(command))}>
            <SessionAgentMark agent={agent} size={22} />
            <span>{LABELS[agent]}</span>
          </button>
        ))}
      </div>
      {adding && !hostId && !expanded && <div className="session-install">
        <AgentInstallList group="agent" next={(id) => {
          const launcher = SESSION_LAUNCHERS.find(([agent]) => agent === id);
          return launcher && {
            label: "Start",
            hint: `Start ${LABELS[launcher[0]]} and follow its sign-in in your browser.`,
            run: () => choose(() => onStart(launcher[1])),
          };
        }} />
      </div>}
      {!draft && cwd && (
        <SessionPicker
          launcher={{ cwd, expanded, expand: () => setExpanded(true), collapse }}
          onClose={() => onClose?.()}
        />
      )}
      {!draft && guest && onGuestResume && (
        <GuestSessionHistory key={guest.workspaceId} {...guest} expanded={expanded}
          expand={() => setExpanded(true)} collapse={collapse}
          onResume={(agent, ticket) => choose(() => onGuestResume(agent, ticket, guest.workspaceId))} />
      )}
      {!draft && <footer className="session-footer">
        {cwd && <CapabilitiesButton launcher onOpen={() => choose(() => window.dispatchEvent(new CustomEvent("spark:open-capabilities")))} />}
        {!hostId && !none && <button type="button" className="session-link" aria-expanded={adding} onClick={() => setAdding((open) => !open)}>
          <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor"
            strokeLinecap="round" strokeWidth="1.5" aria-hidden><path d="M8 2v8m-3-3 3 3 3-3M3 13.5h10" /></svg>
          Install agents
        </button>}
        <button type="button" className="session-link" onClick={() => choose(onShell)}>
          <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor"
            strokeLinecap="round" strokeWidth="1.5" aria-hidden><path d="m2 3 5 5-5 5m6 0h6" /></svg>
          Open shell {hints.terminal && <kbd>{hints.terminal}</kbd>}
        </button>
      </footer>}
    </section>
  );
  // Match Resume's layer so the portaled action menu and transcript can sit above it.
  return onClose ? createPortal(
    <div className="ss-dialog-layer" role="presentation" onMouseDown={onClose}>
      <div className="spark-scrim spark-scrim--clear spark-scrim--palette" style={{ zIndex: 0 }} />
      <div ref={dialog} className="session-dialog spark-glass--strong spark-overlay-surface"
        role="dialog" aria-label="New session" aria-modal="true"
        onMouseDown={(event) => event.stopPropagation()}
        onKeyDown={(event) => {
          if (event.key !== "Tab" || !event.currentTarget.contains(event.target as Node)) return;
          const buttons = event.currentTarget.querySelectorAll<HTMLElement>("button:enabled, input:enabled");
          const first = buttons[0];
          const last = buttons[buttons.length - 1];
          if (event.target === (event.shiftKey ? first : last)) {
            event.preventDefault();
            (event.shiftKey ? last : first)?.focus();
          }
        }}>
        {content}
      </div>
    </div>, document.body,
  ) : <div className="session-home"><div className="session-card spark-glass--strong spark-overlay-surface">{content}</div></div>;
}

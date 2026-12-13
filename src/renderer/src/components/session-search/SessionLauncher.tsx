import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";
import { AGENT_CLI_LABELS } from "@shared/agent-cli-updates";
import { useInstalledAgentTools } from "../agent-cli-updates/useInstalledAgentTools";
import { normalizeSessionSearchPreferences, relativeAge, SESSION_SEARCH_AGENT_LABEL, type SessionSearchHit } from "@shared/session-search";
import { usePreferences } from "../../preferences/usePreferences";
import type { PickerHints } from "../../tabs/TabBar";
import {
  ANTIGRAVITY_LAUNCH_COMMAND, CLAUDE_LAUNCH_COMMAND, CODEX_LAUNCH_COMMAND, GROK_LAUNCH_COMMAND, PI_LAUNCH_COMMAND,
} from "../../workers/launch-commands";
import { CloseIcon, HistoryIcon } from "../icons";
import { useSessionLabelsRevision, useSessionSearchHost } from "./sessionSearchStore";
import { useSessionSearchStatus } from "./useSessionSearchStatus";
import { IS_WINDOWS } from "../../shortcuts/platform";
import { setLaunchView } from "./launch-view";
import LaunchViewSwitch from "./LaunchViewSwitch";
import SessionAgentMark from "./SessionAgentMark";
import CapabilitiesButton from "../chat/composer/CapabilitiesButton";
import "./session-launcher.css";

const AGENTS = [
  ["claude", CLAUDE_LAUNCH_COMMAND],
  ["codex", CODEX_LAUNCH_COMMAND],
  ["grok", GROK_LAUNCH_COMMAND],
  ["pi", PI_LAUNCH_COMMAND],
  ["antigravity", ANTIGRAVITY_LAUNCH_COMMAND],
] as const;
const LABELS = { ...SESSION_SEARCH_AGENT_LABEL, ...AGENT_CLI_LABELS };

function useRecents(cwd: string | null) {
  const { preferences } = usePreferences();
  const prefs = normalizeSessionSearchPreferences(preferences.sessionSearch);
  const { status } = useSessionSearchStatus();
  const revision = useSessionLabelsRevision();
  const [rows, setRows] = useState<SessionSearchHit[]>([]);
  const agents = prefs.agents.filter((id) => id !== "cora").join(",");
  useEffect(() => {
    let active = true;
    if (!cwd || !prefs.enabled || !agents) return;
    const enabled = agents.split(",");
    void window.spark.sessionSearch.search({
      query: "", scope: "workspace", cwd, limit: 8,
      agents: AGENTS.map(([id]) => id).filter((id) => enabled.includes(id)),
    }).then(({ hits }) => {
      if (active) setRows(hits.filter((hit) => hit.agent !== "cora" && !hit.kept && hit.cwd && hit.cwdExists).slice(0, 3));
    }).catch(() => { if (active) setRows([]); });
    return () => { active = false; };
  }, [agents, cwd, prefs.enabled, revision, status.lastSyncAt]);
  return cwd && prefs.enabled ? rows.filter((hit) => prefs.agents.includes(hit.agent)) : [];
}

function navigate(event: KeyboardEvent<HTMLElement>) {
  if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
  const horizontal = event.key === "ArrowLeft" || event.key === "ArrowRight";
  if (horizontal) {
    const modes = event.currentTarget.querySelector(".spark-segmented");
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

export default function SessionLauncher({ cwd, draft, hints, onStart, onShell, onBrowse, onClose }: {
  cwd: string | null;
  draft?: boolean;
  hints: PickerHints;
  onStart: (command: string) => void;
  onShell: () => void;
  onBrowse: () => void;
  onClose?: () => void;
}) {
  const host = useSessionSearchHost();
  const installed = useInstalledAgentTools(Boolean(cwd));
  const agents = AGENTS.filter(([id]) => installed?.includes(id));
  const rows = useRecents(draft ? null : cwd);
  const heading = draft ? "Choose an agent" : "Start a session";
  const hint = !cwd ? "Remote agents open in Terminal."
    : IS_WINDOWS ? (draft ? "Copy your draft from Transcript and paste it into Terminal." : "Send messages in Terminal. Read replies in Transcript.")
    : draft ? "Review the draft in Chat before sending it." : null;
  const dialog = useRef<HTMLDialogElement>(null);
  const first = useRef<HTMLButtonElement>(null);
  const choices = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    // Keep arrow shortcuts available while discovery runs. Respect focus if
    // the user already moved to another control before the result arrived.
    if (document.activeElement === choices.current) first.current?.focus({ preventScroll: true });
  }, [agents.length]);
  useLayoutEffect(() => {
    const node = dialog.current;
    node?.showModal();
    if (node) (first.current ?? choices.current)?.focus({ preventScroll: true });
    return () => node?.close();
  }, []);
  function choose(action: () => void) {
    if (!draft) onClose?.();
    action();
  }
  const browse = (
    <button type="button" className="session-link" title={hints.sessions} onClick={() => choose(onBrowse)}>
      {rows.length ? "View all" : <><HistoryIcon /> Resume a session</>}
    </button>
  );
  const content = (
    <section className="session-launcher" aria-label={heading} onKeyDown={navigate}>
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
      {!agents.length && <p role="status">{installed ? "No local agent CLIs found." : "Checking installed agents…"}</p>}
      <div ref={choices} tabIndex={-1} className="session-agents" role="group" aria-label="Start with an agent"
        style={agents.length ? { gridTemplateColumns: `repeat(${agents.length}, minmax(0, 1fr))` } : undefined}>
        {agents.map(([agent, command], index) => (
          <button type="button" key={agent} ref={index === 0 ? first : null} className="session-choice"
            onClick={() => choose(() => onStart(command))}>
            <SessionAgentMark agent={agent} size={22} />
            <span>{LABELS[agent]}</span>
          </button>
        ))}
      </div>
      {rows.length > 0 && <>
        <header className="session-recents"><h2>Recent sessions</h2>{browse}</header>
        <div className="session-history">
          {rows.map((hit) => {
            const open = host.isSessionOpen?.(hit);
            const details = [LABELS[hit.agent], hit.branch].filter(Boolean).join(" · ");
            return (
              <button type="button" key={hit.key} className="session-choice session-recent"
                title={`${hit.title}\n${details}`} onClick={() => choose(() => host.openSession?.(hit))}>
                <SessionAgentMark agent={hit.agent} size={14} />
                <span>
                  <span>{hit.title}</span>
                  <small>{details}</small>
                </span>
                <small className={open ? "session-open" : undefined}>
                  {open ? "Open" : relativeAge(hit.lastAt, Date.now())}
                </small>
              </button>
            );
          })}
        </div>
      </>}
      {!draft && <footer>
        {!rows.length && cwd && browse}
        {cwd && <CapabilitiesButton launcher onOpen={() => choose(() => window.dispatchEvent(new CustomEvent("spark:open-capabilities")))} />}
        <button type="button" className="session-link" onClick={() => choose(onShell)}>
          <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor"
            strokeLinecap="round" strokeWidth="1.5" aria-hidden><path d="m2 3 5 5-5 5m6 0h6" /></svg>
          Open shell {hints.terminal && <kbd>{hints.terminal}</kbd>}
        </button>
      </footer>}
    </section>
  );
  return onClose ? (
    <dialog ref={dialog} className="session-dialog spark-glass--strong spark-overlay-surface" aria-label="New session" aria-modal="true"
      onCancel={onClose} onClick={(event) => { if (event.target === dialog.current) onClose(); }}>
      {content}
    </dialog>
  ) : <div className="session-home">{content}</div>;
}

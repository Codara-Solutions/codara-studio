import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";
import { AGENT_CLI_LABELS } from "@shared/agent-cli-updates";
import { normalizeSessionSearchPreferences, relativeAge, type SessionSearchHit } from "@shared/session-search";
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
const LABELS = { ...AGENT_CLI_LABELS, antigravity: "Antigravity" };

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
  if ((event.key === "ArrowLeft" || event.key === "ArrowRight") && event.currentTarget.querySelector(".spark-segmented")) {
    event.preventDefault();
    setLaunchView(event.key === "ArrowLeft" ? "chat" : "terminal");
  }
  if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
  event.preventDefault();
  const rows = [...event.currentTarget.querySelectorAll<HTMLButtonElement>(".session-choice")];
  const at = rows.findIndex((row) => row === document.activeElement);
  const current = at < 0 && event.key === "ArrowUp" ? 0 : at;
  rows[(current + (event.key === "ArrowDown" ? 1 : -1) + rows.length) % rows.length]?.focus();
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
  const rows = useRecents(draft ? null : cwd);
  const heading = draft ? "Choose an agent" : "Start a session";
  const hint = !cwd ? "Remote agents open in Terminal."
    : IS_WINDOWS ? (draft ? "Copy your draft from Transcript and paste it into Terminal." : "Send messages in Terminal. Read replies in Transcript.")
    : draft ? "Review the draft in Chat before sending it." : "Switch between Chat and Terminal anytime.";
  const dialog = useRef<HTMLDialogElement>(null);
  const first = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    const node = dialog.current;
    node?.showModal();
    if (node) first.current?.focus({ preventScroll: true });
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
      <header><h1>{heading}</h1>{!draft && cwd && <LaunchViewSwitch />}</header>
      <p>{hint}</p>
      <div className="session-choices">
        {AGENTS.map(([agent, command], index) => (
          <button type="button" key={agent} ref={index === 0 ? first : null} className="session-choice"
            onClick={() => choose(() => onStart(command))}>
            <SessionAgentMark agent={agent} size={19} />
            <span>{LABELS[agent]}</span>
            <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor"
              strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
              <path d="M4 12 12 4M4.5 4H12v7.5" />
            </svg>
          </button>
        ))}
      </div>
      {rows.length > 0 && <>
        <header className="session-recents"><h2>Recent sessions</h2>{browse}</header>
        <div className="session-choices">
          {rows.map((hit) => (
            <button type="button" key={hit.key} className="session-choice session-recent"
              title={hit.title} onClick={() => choose(() => host.openSession?.(hit))}>
              <SessionAgentMark agent={hit.agent} size={15} />
              <span>{hit.title}</span>
              <small>{host.isSessionOpen?.(hit) ? "Open" : relativeAge(hit.lastAt, Date.now())}</small>
            </button>
          ))}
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
    <dialog ref={dialog} className="session-dialog" aria-label="New session" aria-modal="true"
      onCancel={onClose} onClick={(event) => { if (event.target === dialog.current) onClose(); }}>
      <div>
        <button type="button" className="session-link session-close" aria-label="Close" onClick={onClose}><CloseIcon /></button>
        {content}
      </div>
    </dialog>
  ) : <div className="session-home">{content}</div>;
}

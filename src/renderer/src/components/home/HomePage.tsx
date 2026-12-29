import { lazy, Suspense, useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type KeyboardEvent } from "react";
import { AGENT_CLI_LABELS } from "@shared/agent-cli-updates";
import type { ChatSettings } from "@shared/chat-engine";
import type { GuestSessionAgent } from "@shared/guest-sessions";
import { homePageKey } from "@shared/home-layout";
import { SESSION_SEARCH_AGENT_LABEL } from "@shared/session-search";
import type { Workspace } from "@shared/types";
import { agentBrandColor } from "../../lib/agent-brand";
import { basename } from "../../path-utils";
import type { PickerHints } from "../../tabs/TabBar";
import { SESSION_LAUNCHERS } from "../../workers/launch-commands";
import { useAgentBoardSources } from "../agent-board/agentBoardSources";
import { useWorkspaceAgentTools } from "../agent-cli-updates/useInstalledAgentTools";
import { AgentInstallList } from "../agent-install/AgentInstall";
import CapabilitiesButton from "../chat/composer/CapabilitiesButton";
import { EMPTY_DRAFT, type ComposerDraft } from "../chat-engine/composerDraft";
import { WidgetBoundary } from "./boundary";
import GuestSessionHistory from "../session-search/GuestSessionHistory";
import { launchView, setLaunchView, type LaunchView } from "../session-search/launch-view";
import LaunchViewSwitch from "../session-search/LaunchViewSwitch";
import SessionAgentMark from "../session-search/SessionAgentMark";
import { requestSessionSearch } from "../session-search/sessionSearchStore";
import HomeComposer, { PlacePicker } from "./HomeComposer";
import "../session-search/session-launcher.css";
import "./home.css";

const FirstTask = lazy(() => import("../onboarding/FirstTask"));
const HomeWidgets = lazy(() => import("./HomeWidgets"));

const LABELS = { ...SESSION_SEARCH_AGENT_LABEL, ...AGENT_CLI_LABELS };

export interface HomeSessionStart {
  command: string;
  view: LaunchView;
  settings: ChatSettings;
  /** Sent as soon as the chat is up. */
  message?: ComposerDraft;
  /** Leaves the Home tab open beside it. */
  keepHome?: boolean;
  /** Starts it in a new worktree of the project instead of this folder. */
  newWorktree?: boolean;
}

/** Past the first paint and the window's own start, which the widgets' reads must not slow down. */
function useIdle(): boolean {
  const [idle, setIdle] = useState(false);
  useEffect(() => {
    const handle = window.requestIdleCallback(() => setIdle(true), { timeout: 1_200 });
    return () => window.cancelIdleCallback(handle);
  }, []);
  return idle;
}

const Line = ({ d }: { d: string }) => <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor"
  strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.5" aria-hidden><path d={d} /></svg>;

export default function HomePage({ workspace, hints, onStart, onGuestResume, onShell, onFirstTaskDone }: {
  workspace: Workspace | null;
  hints: PickerHints;
  onStart: (start: HomeSessionStart) => void;
  onGuestResume: (agent: GuestSessionAgent, ticket: string, workspaceId: string) => void;
  onShell: () => void;
  onFirstTaskDone?: () => void;
}) {
  const hostId = workspace?.remote?.hostId ?? null;
  const cwd = workspace && !hostId ? workspace.cwd : null;
  const { tools: installed, state, refresh } = useWorkspaceAgentTools(hostId);
  const agents = workspace ? SESSION_LAUNCHERS.filter(([id]) => installed?.includes(id)) : [];
  const { branches } = useAgentBoardSources();
  const branch = branches[workspace?.id ?? ""] ?? workspace?.copyBranch?.branch;
  const [newWorktree, setNewWorktree] = useState(false);
  const [history, setHistory] = useState(false);
  // The install list stays after the first agent lands, for its next step.
  const [adding, setAdding] = useState(false);
  const none = !!cwd && installed?.length === 0;
  useEffect(() => { if (none) setAdding(true); }, [none]);
  const idle = useIdle();
  const root = useRef<HTMLDivElement>(null);
  const choices = useRef<HTMLDivElement>(null);

  const offline = state === "disconnected" || state === "error";
  const status = !workspace ? "Add a workspace to start an agent in it."
    : !hostId ? (installed ? "Install an agent to get started." : "Checking installed agents…")
    : installed ? `No agents found on ${hostId}.`
    : state === "connecting" ? `Connecting to ${hostId}…`
    : offline ? `${hostId} is not connected.`
    : state ? `Couldn’t check agents on ${hostId}.` : `Checking agents on ${hostId}…`;

  useLayoutEffect(() => {
    // The composer takes the focus where there is one. Without it the arrows
    // must work from here, unless the user is already somewhere else.
    if (cwd && agents.length) return;
    const focused = document.activeElement;
    if (focused && focused !== document.body && focused !== choices.current) return;
    (choices.current?.querySelector<HTMLElement>(".session-choice") ?? choices.current)?.focus({ preventScroll: true });
  }, [agents.length, cwd]);

  function retry() {
    choices.current?.focus({ preventScroll: true });
    // Once connected, the status event reads the host's agents.
    if (offline && hostId) void window.spark.remote.connect(hostId).catch(() => {});
    else refresh();
  }
  const showPast = () => {
    if (hostId) setHistory(true);
    else requestSessionSearch("", cwd ? "workspace" : "all", true);
  };
  const start = (command: string) => onStart({ command, view: cwd ? launchView(cwd) : "terminal", settings: {} });

  function keys(event: KeyboardEvent<HTMLElement>) {
    if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    const target = event.target as HTMLElement;
    if (!event.currentTarget.contains(target) || target.closest("input, textarea, select, [contenteditable=true], .home-widgets, .home-remote")) return;
    if (event.key === "/") {
      event.preventDefault();
      showPast();
      return;
    }
    const back = event.key === "ArrowLeft" || event.key === "ArrowUp";
    if (!back && event.key !== "ArrowRight" && event.key !== "ArrowDown") return;
    const modes = target.closest(".spark-segmented");
    if (modes) {
      if (event.key === "ArrowUp" || event.key === "ArrowDown") return;
      event.preventDefault();
      setLaunchView(back ? "chat" : "terminal");
      modes.querySelectorAll("button")[back ? 0 : 1]?.focus();
      return;
    }
    const rows = [...choices.current?.querySelectorAll<HTMLButtonElement>(".session-choice") ?? []];
    const at = rows.indexOf(target as HTMLButtonElement);
    if (!rows.length || (at < 0 && target !== choices.current)) return;
    event.preventDefault();
    rows[((at < 0 && back ? 0 : at) + (back ? -1 : 1) + rows.length) % rows.length]?.focus();
  }

  const folder = workspace?.copyBranch ? `Worktree of ${basename(workspace.copyBranch.repoCwd)}` : "Current folder";
  // Null once read and none was found; a branch not read yet says nothing.
  const git = !workspace || branches[workspace.id] !== null;
  const place = <>
    <PlacePicker folder={folder} cwd={cwd ?? undefined} git={git} newWorktree={newWorktree && git} choose={setNewWorktree} />
    {branch && !newWorktree && <span className="home-place" title="Branch"><Line d="M5 5v6m0-6a1.5 1.5 0 1 0 0-.01M5 11a1.5 1.5 0 1 0 .01 0M11 5a1.5 1.5 0 1 0-.01 0m0 0c0 3-6 2-6 5" /><span>{branch}</span></span>}
  </>;

  return <div ref={root} className="session-home home-page" onKeyDown={keys}>
    <div className="home-scroll">
      <div className="home-column">
        <section className="home-top" aria-label="Start a session">
          <h1>{workspace ? <>What should we build in <b>{workspace.name}</b>?</> : "What should we build?"}</h1>
          {hostId && <p className="home-under">Remote agents open in Terminal.</p>}
          {cwd && agents.length > 0 && <HomeComposer agents={agents} cwd={cwd} workspaceId={workspace!.id} place={place}
            onSend={([, command], settings, message) => onStart({ command, view: "chat", settings, message, newWorktree: newWorktree && git })}
            onTerminal={([, command]) => onStart({ command, view: "terminal", settings: {} })} />}
          {cwd && agents.length > 0 && onFirstTaskDone && <Suspense fallback={null}>
            <FirstTask draftKey={`home:${workspace?.id}`} onDone={onFirstTaskDone} /></Suspense>}
          {cwd && !installed && <div className="home-waiting" role="status"><span>{status}</span></div>}
          {!agents.length && !(cwd && !installed) && <p className="home-under" role="status">{status}
            {hostId && state && state !== "connecting" && <button type="button" className="home-link" onClick={retry}>{offline ? "Connect" : "Refresh"}</button>}</p>}
          <div className={`home-launch${hostId ? " is-remote" : ""}`}>
            <button type="button" className="spark-btn home-past" aria-expanded={hostId ? history : undefined} title={hostId ? undefined : "Past sessions (/)"} onClick={showPast}>
              <Line d="M8 4.8V8l2.2 1.4M2.6 6A5.8 5.8 0 1 1 2.3 9M2.3 3v3h3" />Past sessions</button>
            <div ref={choices} tabIndex={-1} className="home-agents" role="group" aria-label="Start with an agent">
              {agents.map(([agent, command]) => <button type="button" key={agent} className="session-choice" data-mono={agent === "codex" || agent === "grok" || undefined} title={`Start ${LABELS[agent]}`}
                style={{ "--choice-tint": agentBrandColor(agent) } as CSSProperties} onClick={() => start(command)}>
                <SessionAgentMark agent={agent} size={15} /><span>{LABELS[agent]}</span></button>)}
            </div>
            {cwd && agents.length > 0 && <LaunchViewSwitch launcher />}
          </div>
          {adding && cwd && <div className="home-install">
            <AgentInstallList group="agent" next={(id) => {
              const launcher = SESSION_LAUNCHERS.find(([agent]) => agent === id);
              return launcher && {
                label: "Start",
                hint: `Start ${LABELS[launcher[0]]} and follow its sign-in in your browser.`,
                run: () => start(launcher[1]),
              };
            }} />
          </div>}
          {hostId && workspace && <div className="session-launcher home-remote">
            <GuestSessionHistory key={workspace.id} workspaceId={workspace.id} hostId={hostId} expanded={history}
              expand={() => setHistory(true)} collapse={() => { setHistory(false); choices.current?.focus({ preventScroll: true }); }}
              onResume={(agent, ticket) => onGuestResume(agent, ticket, workspace.id)} />
          </div>}
          <div className="home-links">
            <button type="button" className="session-link" onClick={onShell}><Line d="m2 3 5 5-5 5m6 0h6" />Open shell {hints.terminal && <kbd>{hints.terminal}</kbd>}</button>
            {cwd && <CapabilitiesButton launcher onOpen={() => window.dispatchEvent(new CustomEvent("spark:open-capabilities"))} />}
            {cwd && !none && <button type="button" className="session-link" aria-expanded={adding} onClick={() => setAdding((open) => !open)}>
              <Line d="M8 2v8m-3-3 3 3 3-3M3 13.5h10" />Install agents</button>}
          </div>
        </section>
        {idle && <WidgetBoundary fallback={<p className="home-quiet">The widgets could not be loaded.</p>}>
          <Suspense fallback={null}><HomeWidgets page={homePageKey(workspace)} workspaceCwd={cwd} agents={cwd ? agents : []}
            onAsk={([, command], settings, text) => onStart({ command, view: "chat", settings, message: { ...EMPTY_DRAFT, text }, keepHome: true })} /></Suspense></WidgetBoundary>}
      </div>
    </div>
  </div>;
}

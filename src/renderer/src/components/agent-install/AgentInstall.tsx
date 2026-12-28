import { useEffect, useRef, useState } from "react";
import { SETUP_TOOLS, type SetupTool, type SetupToolId } from "@shared/onboarding";
import { agentBrandColor } from "../../lib/agent-brand";
import { RuntimeMark } from "../BrandMarks";
import { Disclosure, StatusGlyph } from "../settings/SettingsPrimitives";
import { installSetupTool, useSetupTools } from "./setupToolsStore";
import "./agent-install.css";

export interface AgentInstallNext {
  label: string;
  /** Said once the install is done; defaults to the account to sign in with. */
  hint?: string;
  run: () => void;
  disabled?: boolean;
}

/** One tool from "not installed" to its next step: review, progress, result. */
export function AgentInstall({ id, next, account, anchor }: {
  id: SetupToolId;
  /** The login it is ready to use, shown in place of its version. */
  account?: string;
  next?: AgentInstallNext;
  /** The name Settings search scrolls to. */
  anchor?: string;
}) {
  const { snapshot, checking, unavailable } = useSetupTools();
  const [reviewing, setReviewing] = useState(false);
  const [details, setDetails] = useState(false);
  const panel = useRef<HTMLDivElement>(null);
  const action = useRef<HTMLButtonElement>(null);
  const cancelled = useRef(false);
  const started = useRef(false);
  const tool = SETUP_TOOLS.find((entry) => entry.id === id)!;
  const status = snapshot?.tools.find((entry) => entry.id === id);
  const install = snapshot?.install?.tool === id ? snapshot.install : null;
  const busy = snapshot?.install?.state === "running";
  // Until the check after an install lists the tool, the install is not over.
  const running = install?.state === "running" || (install?.state === "succeeded" && !status?.installed && checking);
  const failed = install?.state === "failed" && !status?.installed;
  const fresh = install?.state === "succeeded" && !!status?.installed;
  const review = reviewing && !running && !status?.installed && !!status?.installCommand;
  const version = /\d+(?:\.\d+)+[\w.-]*/.exec(status?.version ?? "")?.[0];

  useEffect(() => {
    // Other rows show the same install; only the one it was started from takes focus.
    if (review || (running && started.current)) {
      if (running) started.current = false;
      panel.current?.focus({ preventScroll: true });
      panel.current?.scrollIntoView({ block: "nearest" });
    }
    // The button is back only once the review has left.
    if (cancelled.current) action.current?.focus();
    cancelled.current = false;
  }, [review, running]);

  const guide = (
    <button type="button" className="spark-btn agent-install__guide" aria-label={`${tool.label} official guide`}
      onClick={() => void window.spark.openExternal(tool.url).catch(() => undefined)}>
      Official guide
    </button>
  );
  const start = () => {
    started.current = true;
    setReviewing(false);
    setDetails(false);
    void installSetupTool(id);
  };
  const cancel = () => {
    cancelled.current = true;
    setReviewing(false);
  };

  return (
    <div className="agent-install" role="group" aria-label={tool.label} data-setting-anchor={anchor}>
      <div className="agent-install__row">
        <span aria-hidden className="agent-install__mark"
          style={tool.group === "project" ? undefined : { color: agentBrandColor(id as Parameters<typeof agentBrandColor>[0]) }}>
          {tool.group === "project"
            ? <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8"
                strokeLinecap="round" strokeLinejoin="round"><path d="m5 7 5 5-5 5m8 0h6" /></svg>
            : <RuntimeMark runtime={id as Parameters<typeof RuntimeMark>[0]["runtime"]} size={18} />}
        </span>
        <span className="agent-install__text">
          <span className="agent-install__name">
            {tool.label}
            <span className={`agent-install__state${status?.installed ? " is-ok" : ""}`} role="status">
              {status?.installed ? <><StatusGlyph tone="ok" />{account ? `Ready · ${account}` : "Installed"}{version && !account ? ` · ${version}` : ""}</>
                : running ? "Installing"
                : status?.notStarting ? "Not starting" : status ? "Not installed" : unavailable ? "Unknown" : "Checking…"}
            </span>
          </span>
          <span className="agent-install__detail">{tool.detail}</span>
          {status && !status.installed && !status.installCommand && !running && !failed &&
            <span className="agent-install__detail">{status.help}</span>}
        </span>
        <span className="agent-install__actions">
          {status?.installed ? next && (
            <button type="button" className={`spark-btn${fresh ? " is-primary" : ""}`} disabled={next.disabled} onClick={next.run}>{next.label}</button>
          ) : running || failed || review ? null : status?.installCommand ? (
            <button ref={action} type="button" className="spark-btn" aria-label={`Install ${tool.label}`} disabled={busy}
              title={busy ? "Another install is running" : undefined} onClick={() => setReviewing(true)}>
              Install
            </button>
          ) : status || unavailable ? guide : null}
        </span>
      </div>

      {review && (
        <div ref={panel} tabIndex={-1} className="agent-install__panel" role="region" aria-label="Review installation">
          <span>Studio will run this command for you. Source: {status.source}.</span>
          <code className="agent-install__command">{status.installCommand}</code>
          <span className="agent-install__detail">
            It downloads software to this computer{tool.group === "project" ? " and accepts the package's license terms." : " and may add a line to your shell profile so terminals find it."}
          </span>
          <span className="agent-install__buttons">
            {guide}
            <button type="button" className="spark-btn" onClick={cancel}>Cancel</button>
            <button type="button" className="spark-btn is-primary" onClick={start}>Install now</button>
          </span>
        </div>
      )}

      {(running || failed) && !review && (
        <div ref={panel} tabIndex={-1} className={`agent-install__panel${failed ? " is-failed" : ""}`} aria-label={`${tool.label} install`} role="region">
          <span className="agent-install__message" role={failed ? "alert" : "status"}>
            {failed ? <StatusGlyph tone="danger" /> : <span aria-hidden className="st-spinner" />}
            {install?.message}
          </span>
          {running && <>
            <span aria-hidden className="agent-install__bar" />
            <span className="agent-install__detail">You can keep using Studio while this runs.</span>
          </>}
          <span className="agent-install__buttons">
            {install?.output ? <Disclosure open={details} onToggle={() => setDetails((open) => !open)}>Details</Disclosure> : null}
            {failed && <>
              {guide}
              {status?.installCommand && <button type="button" className="spark-btn is-primary" disabled={busy} onClick={() => setReviewing(true)}>Retry</button>}
            </>}
          </span>
          {details && install?.output && <pre className="agent-install__output" tabIndex={0} aria-label="Installer output">{install.output}</pre>}
        </div>
      )}

      {fresh && !account && tool.group !== "project" && (
        <span className="agent-install__next">
          {next?.hint ?? (next && tool.account ? `One more step: sign in with your ${tool.account} account.`
            : "Ready. Start it from New session.")}
        </span>
      )}
    </div>
  );
}

/** The install row while the tool is missing, and its result until this view closes. */
export function MissingAgentInstall({ id, next }: { id: SetupToolId; next?: AgentInstallNext }) {
  const { snapshot } = useSetupTools();
  const missing = snapshot?.tools.some((tool) => tool.id === id && !tool.installed) ?? false;
  const [seen, setSeen] = useState(false);
  useEffect(() => { if (missing) setSeen(true); }, [missing]);
  return missing || seen ? <div className="agent-install-list"><AgentInstall id={id} next={next} /></div> : null;
}

export function AgentInstallList({ group, ids, next, account }: {
  group?: SetupTool["group"];
  /** These tools instead of a whole group. */
  ids?: readonly SetupToolId[];
  account?: (id: SetupToolId) => string | undefined;
  next?: (id: SetupToolId) => AgentInstallNext | undefined;
}) {
  return (
    <div className="agent-install-list">
      {SETUP_TOOLS.filter((tool) => ids ? ids.includes(tool.id) : tool.group === group).map(({ id }) => <AgentInstall key={id} id={id} next={next?.(id)} account={account?.(id)} />)}
    </div>
  );
}

import { useEffect, useState } from "react";
import { AGENT_CLI_LABELS, type AgentCliToolId } from "@shared/agent-cli-updates";
import type { TransferAction, TransferReply } from "@shared/session-transfer";
import { useInstalledAgentTools } from "../agent-cli-updates/useInstalledAgentTools";
import { BackIcon } from "../icons";
import SessionAgentMark from "./SessionAgentMark";
import "./session-transfer.css";

interface Props {
  source: string | null;
  cwd: string | null;
  back: () => void;
  start: (agent: AgentCliToolId, text: string) => void;
}

const request = (action: TransferAction): Promise<TransferReply> =>
  window.spark.sessionSearch.transfer(action).catch(() => ({ error: "Studio could not read this handoff." }));

export default function SessionTransfer({ source, cwd, back, start }: Props) {
  const [reply, setReply] = useState<TransferReply>({});
  const [busy, setBusy] = useState(true);
  const [code, setCode] = useState("");
  const [copied, setCopied] = useState(false);
  const [follow, setFollow] = useState(false);
  const [instruction, setInstruction] = useState("");
  const [draft, setDraft] = useState("");
  const [agent, setAgent] = useState<AgentCliToolId>();
  const [confirmed, setConfirmed] = useState(false);
  const tools = useInstalledAgentTools(!source);
  const { active, note, destination, version } = reply;
  const target = tools?.find(id => id === (agent ?? note?.agent)) ?? tools?.[0];
  const mismatch = destination && note && (!note.commit || note.commit !== destination.commit ||
    note.branch !== destination.branch || note.project !== cwd?.split(/[\\/]/).pop());
  useEffect(() => {
    let current = true;
    void request(source ? { kind: "preview", key: source } : { kind: "status" }).then(result => {
      if (!current) return;
      setReply(result);
      setBusy(false);
    });
    return () => { current = false; };
  }, [source]);
  async function act(action: TransferAction) {
    if (busy) return;
    setBusy(true);
    const result = await request(action);
    setBusy(false);
    if (result.error) return setReply({ ...reply, error: result.error });
    if (action.kind === "stop") {
      setFollow(false);
      return setReply({ ...reply, active: undefined, error: undefined });
    }
    if (action.kind === "open" && result.note) {
      setDraft(result.note.context);
      setCode("");
      setConfirmed(false);
      setReply(result);
    } else if (result.code) setReply(result);
  }
  async function copy() {
    try {
      await window.spark.clipboard.writeText(reply.code!);
      setCopied(true);
    } catch { setReply({ ...reply, error: "Select and copy the code manually." }); }
  }
  const heading = reply.code ? "Handoff saved" : source ? "Continue on another machine" :
    note ? "Review this handoff" : "Open handoff";
  return <section className="session-transfer" aria-label={heading} aria-busy={busy}
    onKeyDown={event => event.stopPropagation()}>
    <header>
      <button type="button" className="ss-link" onClick={back} disabled={busy} autoFocus={!!source}><BackIcon size={13} /> Sessions</button>
      <h2>{heading}</h2>
    </header>
    {active && <div className="transfer-status">
      <span>{active.error || "Updating while Studio is open"}<small>{active.title} · Saved {new Date(active.updated).toLocaleString()}</small></span>
      <button type="button" className="spark-btn" disabled={busy} onClick={() => void act({ kind: "stop", key: active.key })}>Stop updates</button>
    </div>}
    {reply.error && <p role="alert">{reply.error}</p>}
    {busy && <p role="status">Preparing handoff…</p>}
    {reply.code ? <>
      <p>Move <strong>{reply.file}</strong> to the other computer. Keep this code separately. Studio can’t recover it after you leave.</p>
      <div className="transfer-code">
        <input readOnly aria-label="Transfer code" value={reply.code} onFocus={event => event.currentTarget.select()} />
        <button type="button" className="spark-btn" onClick={() => void copy()}>{copied ? "Copied" : "Copy code"}</button>
      </div>
      <p>Open the project there, search sessions and choose <strong>Open handoff</strong>. You can review the new draft before sending it.</p>
      <footer><button type="button" className="spark-btn is-primary" onClick={back}>Done</button></footer>
    </> : note ? <>
      <div className="transfer-source">
        <SessionAgentMark agent={note.agent} size={19} />
        <span><strong>{note.title}</strong><small>{[note.project, note.branch, note.commit.slice(0, 9),
          !source && new Date(note.savedAt).toLocaleString()].filter(Boolean).join(" · ") || AGENT_CLI_LABELS[note.agent]}</small></span>
      </div>
      {source && version ? <>
        <p>Save recent excerpts and your next step in an encrypted file. Project files, running processes and unsent drafts stay here.</p>
        <textarea readOnly aria-label="Session excerpts" value={note.context} />
        <input aria-label="Next step" placeholder="Next step (optional)" maxLength={1500} value={instruction}
          onChange={event => setInstruction(event.target.value)} />
        {!active && <label><input type="checkbox" checked={follow} onChange={event => setFollow(event.target.checked)} />
          <span>Keep this file updated while Studio is open
            <small>Future excerpts are added on each session refresh. Choose a synced folder to use the latest copy offline.</small>
          </span>
        </label>}
        <footer><button type="button" className="spark-btn is-primary" disabled={busy}
          onClick={() => void act({ kind: "save", key: source, version, follow, instruction })}>Save encrypted file…</button></footer>
      </> : <>
        <p>Check the context before sharing it with a new agent. The original process stays on its machine.</p>
        <textarea aria-label="Handoff draft" value={draft} maxLength={32000} onChange={event => setDraft(event.target.value)} />
        <p className="transfer-path">{cwd} · {destination?.branch || "Unknown branch"} {destination?.commit.slice(0, 9)}</p>
        {mismatch && <label><input type="checkbox" checked={confirmed} onChange={event => setConfirmed(event.target.checked)} />
          The checkout differs or couldn’t be verified. I’ve checked this folder.</label>}
        <footer>
          {target ? <select aria-label="Agent for handoff" value={target} onChange={event => setAgent(event.target.value as AgentCliToolId)}>
            {tools?.map(id => <option key={id} value={id}>{AGENT_CLI_LABELS[id]}</option>)}
          </select> : <span>{tools ? "No local agents found." : "Checking agents…"}</span>}
          <button type="button" className="spark-btn is-primary"
            disabled={!target || !draft.trim() || busy || (mismatch && !confirmed)}
            onClick={() => target && start(target, draft)}>Open as draft</button>
        </footer>
      </>}
    </> : !source && <>
      <p>Enter the code from the other computer, then select its encrypted .codara-session file. The original computer can be offline.</p>
      {cwd ? <form className="transfer-code" onSubmit={event => {
        event.preventDefault();
        if (code.trim()) void act({ kind: "open", cwd, code });
      }}>
        <input aria-label="Transfer code" placeholder="Transfer code" autoComplete="off" spellCheck={false} autoFocus
          maxLength={64} value={code} onChange={event => setCode(event.target.value)} />
        <button type="submit" className="spark-btn is-primary" disabled={busy || !code.trim()}>Choose file…</button>
      </form> : <p>Open a trusted local workspace to import a handoff.</p>}
    </>}
  </section>;
}

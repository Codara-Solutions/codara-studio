import { useEffect, useRef, useState } from "react";
import type { ChatResult } from "@shared/chat-engine";
import { COMPUTER_LINK_PREFIX, SERVER_COMMAND, type ComputerAccess, type ComputerInvite, type LinkedComputer } from "@shared/computers";
import { ConfirmButton, InlineMessage, RadioRows, Segmented, SettingRow, SettingsSection, ToggleRow } from "../settings/SettingsPrimitives";
import { COMPUTER_STATE } from "./ComputersRail";
import { takeAdding, useComputers } from "./computersStore";
import "./computers.css";

const LEVELS: { value: ComputerAccess; label: string; hint: string }[] = [
  { value: "chat", label: "Chat only", hint: "See your workspaces and chats, send messages, stop, and answer questions. What an agent asks to do must be allowed here." },
  { value: "full", label: "Full control", hint: "Also start and close chats, and change what an agent may do without asking." },
];

const time = (at: number) => new Date(at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
const seen = (at: number | null) => at ? `Last seen ${new Date(at).toLocaleString([], { dateStyle: "medium", timeStyle: "short" })}` : "Never connected";

/** Settings, Machines: computers whose chats show here, and who may see this one's. */
export default function ComputersSettings() {
  return <><OtherComputers /><LetIn /></>;
}

function OtherComputers() {
  const { linked } = useComputers();
  const [adding, setAdding] = useState(takeAdding);
  const [link, setLink] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ tone: "danger" | "ok"; text: string } | null>(null);
  const shown = useRef<HTMLDivElement>(null);
  // The form above it goes away, and could leave the answer outside the page.
  useEffect(() => { shown.current?.scrollIntoView({ block: "center" }); }, [message]);
  const add = async () => {
    setBusy(true);
    setMessage(null);
    const added = await window.spark.computers.add(link).catch(() => ({ ok: false as const, error: "Studio could not use this link. Try again." }));
    setBusy(false);
    if (!added.ok) return setMessage({ tone: "danger", text: added.error });
    setLink("");
    setAdding(false);
    setMessage({ tone: "ok", text: "Connected. Its workspaces and chats are in the sidebar." });
  };
  return <SettingsSection title="Other computers" anchor="Other computers"
    description="See and use the workspaces and chats of another computer here. Its agents run there and go on when you close Studio."
    actions={<button type="button" className="spark-btn" aria-expanded={adding} onClick={() => { setAdding(!adding); setMessage(null); }}>Add a computer</button>} plain>
    {adding && <form className="computers-add" onSubmit={(event) => { event.preventDefault(); void add(); }}>
      <ol>
        <li>On the other computer, open Studio, then Settings, Machines. Turn on “Let other computers connect” and create a link.
          {SERVER_COMMAND && <> On a computer without a screen, run <code>{SERVER_COMMAND}</code> instead.</>}</li>
        <li>Paste the link here. Both computers must be on the same network, or both on Tailscale.</li>
      </ol>
      <div>
        <input className="spark-input" autoFocus aria-label="Link from the other computer" placeholder={`${COMPUTER_LINK_PREFIX}…`} spellCheck={false} autoComplete="off"
          value={link} disabled={busy} onChange={(event) => setLink(event.target.value)} />
        <button type="submit" className="spark-btn is-primary" disabled={busy || !link.trim()}>{busy ? "Connecting…" : "Connect"}</button>
      </div>
    </form>}
    {message && <div ref={shown}><InlineMessage tone={message.tone} role={message.tone === "ok" ? "status" : "alert"}>{message.text}</InlineMessage></div>}
    {linked.map((computer) => <Linked key={computer.id} computer={computer} />)}
    {!linked.length && !adding && message?.tone !== "ok" && <p className="computers-note">No other computers yet.</p>}
  </SettingsSection>;
}

function Linked({ computer }: { computer: LinkedComputer }) {
  const { id, name, state, detail, access, server } = computer;
  const [folder, setFolder] = useState("");
  const [error, setError] = useState<string | null>(null);
  const addFolder = async () => {
    const added = await window.spark.computers.call(id, "folder.add", { folder: folder.trim() }).catch(() => null);
    setError(added?.ok ? null : added?.error ?? "The folder could not be added. Try again.");
    if (added?.ok) setFolder("");
  };
  return <article className="computers-card" data-state={state} aria-label={name}>
    <header>
      <span className="computers-dot" aria-hidden="true" />
      <div><strong>{name}</strong><small>{COMPUTER_STATE[state]} · {access === "full" ? "Full control" : "Chat only"}{state === "online" ? "" : ` · ${seen(computer.lastSeenAt)}`}</small></div>
      {(state === "offline" || state === "removed") && <button type="button" className="spark-btn" onClick={() => void window.spark.computers.retry(id)}>Try again</button>}
      <ConfirmButton confirmLabel="Remove it?" onConfirm={() => void window.spark.computers.remove(id)}>Remove</ConfirmButton>
    </header>
    {detail && state !== "online" && <p>{detail}</p>}
    {server && access === "full" && state === "online" && <form onSubmit={(event) => { event.preventDefault(); void addFolder(); }}>
      <input className="spark-input" aria-label={`Folder on ${name}`} placeholder="Folder on that computer, for example /home/me/site" spellCheck={false} value={folder} onChange={(event) => setFolder(event.target.value)} />
      <button type="submit" className="spark-btn" disabled={!folder.trim()}>Add folder</button>
    </form>}
    {error && <InlineMessage tone="danger" role="alert">{error}</InlineMessage>}
  </article>;
}

function LetIn() {
  const { host, guests } = useComputers();
  const [level, setLevel] = useState<ComputerAccess>("chat");
  const [invite, setInvite] = useState<ComputerInvite | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const on = host.state !== "off";
  const before = guests.length;
  const [count, setCount] = useState(before);
  // Used, so it opens nothing any more.
  useEffect(() => { if (before !== count) { setCount(before); setInvite(null); } }, [before, count]);
  useEffect(() => {
    if (!invite) return;
    const timer = window.setTimeout(() => setInvite(null), Math.max(0, invite.expiresAt - Date.now()));
    return () => window.clearTimeout(timer);
  }, [invite]);
  const [switchError, setSwitchError] = useState<string | null>(null);
  const change = async (next: boolean) => {
    setSwitchError(null);
    const changed = await window.spark.computers.setHost(next).catch(() => null);
    if (!changed?.ok) setSwitchError(changed?.error ?? "This could not be changed. Try again.");
  };
  const [guestError, setGuestError] = useState<string | null>(null);
  const changeGuest = async (changing: Promise<ChatResult>) => {
    setGuestError(null);
    const changed = await changing.catch(() => null);
    if (!changed?.ok) setGuestError(changed?.error ?? "This could not be changed. Try again.");
  };
  const create = async () => {
    setError(null);
    setCopied(false);
    const made = await window.spark.computers.invite(level).catch(() => null);
    if (made?.ok) setInvite(made.value);
    else setError(made?.error ?? "The link could not be created. Try again.");
  };
  return <SettingsSection title="This computer" live>
    <ToggleRow title="Let other computers connect" checked={on}
      desc="Computers you give a link can see and use your workspaces and chats, over your own network or Tailscale. The connection is encrypted. Off: nothing listens."
      onChange={(next) => { setInvite(null); setError(null); void change(next); }} />
    {/* Under the switch: what belongs to a link is gone once it is off. */}
    {switchError && <InlineMessage tone="danger" role="alert">{switchError}</InlineMessage>}
    {on && host.detail && <InlineMessage tone="warn" role="status">{host.detail}</InlineMessage>}
    {host.state === "on" && <SettingRow title="Connect a computer" desc={`Studio listens on ${host.addresses.join(" and ")}.`} stacked>
      <RadioRows ariaLabel="What the new computer may do" options={LEVELS} value={level} onChange={(next) => { setLevel(next); setInvite(null); void window.spark.computers.cancelInvite(); }} />
      <InlineMessage tone="warn">{level === "full" ? "Its user can make agents run any command here. Choose this only for your own computers."
        : "A chat that you already let work without asking does what their message says."}</InlineMessage>
      {invite ? <div className="computers-invite">
        <div>
          <input className="spark-input" readOnly aria-label="Link for the other computer" value={invite.link} onFocus={(event) => event.target.select()} />
          <button type="button" className="spark-btn is-primary" onClick={() => void window.spark.clipboard.writeText(invite.link).then(() => setCopied(true))}>{copied ? "Copied" : "Copy"}</button>
        </div>
        <p className="computers-note">Paste it in Studio on the other computer: Settings, Machines, Add a computer. It works once and stops working at {time(invite.expiresAt)}, so use it soon. Do not share it with anyone.</p>
      </div> : <div><button type="button" className="spark-btn" onClick={() => void create()}>Create a link</button></div>}
      {error && <InlineMessage tone="danger" role="alert">{error}</InlineMessage>}
    </SettingRow>}
    {guests.map((guest) => <SettingRow key={guest.id} title={guest.name} desc={guest.online ? "Connected now" : seen(guest.lastSeenAt)} control={<span className="computers-guest">
      <Segmented ariaLabel={`What ${guest.name} may do`} options={LEVELS} value={guest.access} onChange={(next) => void changeGuest(window.spark.computers.setAccess(guest.id, next))} />
      <ConfirmButton confirmLabel="Remove it?" onConfirm={() => void changeGuest(window.spark.computers.removeGuest(guest.id))}>Remove</ConfirmButton>
    </span>} />)}
    {guestError && <InlineMessage tone="danger" role="alert">{guestError}</InlineMessage>}
  </SettingsSection>;
}

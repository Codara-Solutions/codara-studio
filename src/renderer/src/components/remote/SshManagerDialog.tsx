import { useCallback, useEffect, useState } from "react";
import type {
  CodaraBoxesListResult,
  CodaraBoxSummary,
  RemoteBrowseResult,
  RemoteConnectionStatus,
  RemoteHostConfig,
  SshConfigHostAction,
} from "@shared/remote";
import { isValidHostId, parseHostAddress } from "@shared/remote";
import type { SshKeyInfo } from "@shared/ssh-keys";
import BrowsePane from "./BrowsePane";
import SshKeysTab, { ipcErrorText } from "./SshKeysTab";
import { ChevronIcon, CloseIcon, ExternalLinkIcon, MoreIcon, PlusIcon, ServerIcon } from "../icons";
import { useTip } from "../tooltip/Tooltip";
import "./ssh-manager.css";

interface Props {
  onClose: () => void;
  // Called with the chosen host + absolute POSIX path when the user picks a
  // remote folder. App turns this into an ssh:// workspace.
  onPick: (host: RemoteHostConfig, remotePath: string) => void;
}

// SSH manager: Servers tab (host registry + connect/browse to open an ssh://
// workspace) and Keys tab. Replaces the old RemoteConnectDialog. Auth happens
// through the global RemoteAuthPrompt (main broadcasts prompts during connect).
export default function SshManagerDialog({ onClose, onPick }: Props) {
  const [tab, setTab] = useState<"servers" | "keys">("servers");
  const [hosts, setHosts] = useState<RemoteHostConfig[]>([]);
  useEffect(() => {
    void window.spark.remote.listHosts().then(setHosts);
  }, []);

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="SSH manager"
      onClick={onClose}
      style={{
        position: "fixed",
        inset: 0,
        zIndex: 350,
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        // NO backdrop-filter on this overlay. It is the dialog's PARENT, and a
        // backdrop-filter ancestor becomes a backdrop root, the glass dialog
        // inside would then frost this overlay's own empty interior instead of
        // the workbench, painting flat. The blur belongs on a sibling scrim
        // (the `.spark-scrim` element below), which is what every other dialog
        // in the app does.
        background: "transparent",
      }}
    >
      <div className="spark-scrim" style={{ position: "absolute", inset: 0, zIndex: 0 }} />
      <div
        className="spark-glass--strong spark-overlay-surface"
        onClick={(e) => e.stopPropagation()}
        style={{
          // Above the sibling scrim, which is the only other positioned child.
          position: "relative",
          zIndex: 1,
          width: 640,
          maxWidth: "94vw",
          height: "min(560px, 84vh)",
          borderRadius: "var(--radius-popover)",
          overflow: "hidden",
          display: "flex",
          flexDirection: "column",
          minHeight: 0,
        }}
      >
        <header className="ssh-manager__header">
          <h2>Remote workspaces</h2>
          <div className="spark-segmented">
            <TabButton label="Servers" count={hosts.length} active={tab === "servers"} onClick={() => setTab("servers")} />
            <TabButton label="Keys" active={tab === "keys"} onClick={() => setTab("keys")} />
          </div>
          <button type="button" className="spark-icon-btn ssh-manager__end" aria-label="Close" onClick={onClose}>
            <CloseIcon />
          </button>
        </header>
        {tab === "servers" ? (
          <ServersTab hosts={hosts} setHosts={setHosts} onPick={onPick} />
        ) : (
          <div className="ssh-manager__pane">
            <SshKeysTab />
          </div>
        )}
      </div>
    </div>
  );
}

function TabButton({ label, count, active, onClick }: { label: string; count?: number; active: boolean; onClick: () => void }) {
  return (
    <button
      type="button"
      className={`spark-segmented-item${active ? " is-selected" : ""}`}
      aria-pressed={active}
      onClick={onClick}
    >
      {label}
      {count ? <span className="spark-num">{count}</span> : null}
    </button>
  );
}

type Stage = "list" | "browse";

function ServersTab({
  hosts,
  setHosts,
  onPick,
}: {
  hosts: RemoteHostConfig[];
  setHosts: (hosts: RemoteHostConfig[]) => void;
  onPick: (host: RemoteHostConfig, remotePath: string) => void;
}) {
  const [stage, setStage] = useState<Stage>("list");
  const [hidden, setHidden] = useState<RemoteHostConfig[]>([]);
  const [expanded, setExpanded] = useState<string | null>(null);
  const [section, setSection] = useState<"cloud" | "hidden" | null>(null);
  const [error, setError] = useState<string | null>(null);
  // A host edited while connected: its open connection keeps the old settings.
  const [stale, setStale] = useState<string | null>(null);
  // null = form closed; { initial: undefined } = adding; { initial: host } = editing.
  const [form, setForm] = useState<{ initial?: RemoteHostConfig } | null>(null);
  const [activeHost, setActiveHost] = useState<RemoteHostConfig | null>(null);
  const [status, setStatus] = useState<RemoteConnectionStatus | null>(null);
  const [browse, setBrowse] = useState<RemoteBrowseResult | null>(null);
  const [browsing, setBrowsing] = useState(false);
  // Per-host "Test" results, keyed by host id. Only hosts the user tested get
  // an entry; live status broadcasts keep existing entries fresh.
  const [testStatus, setTestStatus] = useState<Record<string, RemoteConnectionStatus>>({});

  useEffect(() => {
    void window.spark.remote.hiddenHosts().then(setHidden);
  }, [hosts]);
  useEffect(() => window.spark.remote.onStatus((s) => {
    if (s.state !== "connected") setStale((prev) => (prev === s.hostId ? null : prev));
    setTestStatus((prev) => (prev[s.hostId] ? { ...prev, [s.hostId]: s } : prev));
    setStatus((prev) => (prev && prev.hostId === s.hostId ? s : s.hostId === activeHost?.id ? s : prev));
  }), [activeHost]);

  const connectAndBrowse = useCallback(async (host: RemoteHostConfig, path: string | null) => {
    setActiveHost(host);
    setStage("browse");
    setBrowsing(true);
    setStatus({ hostId: host.id, state: "connecting" });
    const st = await window.spark.remote.connect(host.id);
    setStatus(st);
    if (st.state !== "connected") {
      setBrowsing(false);
      return;
    }
    const result = await window.spark.remote.browse(host.id, path);
    setBrowse(result);
    setBrowsing(false);
  }, []);

  const navigate = useCallback(
    async (path: string) => {
      if (!activeHost) return;
      setBrowsing(true);
      const result = await window.spark.remote.browse(activeHost.id, path);
      setBrowse(result);
      setBrowsing(false);
    },
    [activeHost],
  );

  const testConnection = useCallback(async (host: RemoteHostConfig) => {
    setTestStatus((prev) => ({ ...prev, [host.id]: { hostId: host.id, state: "connecting" } }));
    const st = await window.spark.remote.connect(host.id);
    setTestStatus((prev) => ({ ...prev, [host.id]: st }));
  }, []);

  const change = async (update: Promise<RemoteHostConfig[]>) => {
    setError(null);
    try {
      setHosts(await update);
      setExpanded(null);
    } catch (err) {
      setError(ipcErrorText(err));
    }
  };
  const changeConfigHost = (host: RemoteHostConfig, action: SshConfigHostAction) =>
    change(window.spark.remote.changeConfigHost(host.id, action));

  const edited = async (hostId: string) => {
    setForm(null);
    // An earlier result was for the old settings.
    setTestStatus(({ [hostId]: _old, ...rest }) => rest);
    const { state } = await window.spark.remote.status(hostId);
    if (state === "connected") setStale(hostId);
  };

  const hostForm = (initial?: RemoteHostConfig) => (
    <HostForm
      initial={initial}
      existingIds={hosts.map((h) => h.id)}
      onCancel={() => setForm(null)}
      onSaved={(saved) => {
        void change(window.spark.remote.listHosts());
        const fields = ["host", "port", "username", "identityFile", "tailscaleSsh"] as const;
        if (initial && fields.some((field) => saved[field] !== initial[field])) void edited(initial.id);
        else setForm(null);
      }}
    />
  );

  if (stage === "browse") {
    return (
      <div className="ssh-manager__pane">
        <span style={{ color: "var(--muted)", fontSize: 12 }}>Pick a folder on {activeHost?.id}</span>
        <BrowsePane
          status={status}
          browse={browse}
          browsing={browsing}
          onUp={() => browse?.parent != null && void navigate(browse.parent)}
          onOpen={(path) => void navigate(path)}
          onBack={() => {
            setStage("list");
            setBrowse(null);
          }}
          onChoose={() => {
            if (activeHost && browse) onPick(activeHost, browse.path);
          }}
        />
      </div>
    );
  }

  return (
    <>
      <div className="ssh-manager__list">
        {form && !form.initial && hostForm()}
        {hosts.length === 0 && !form && (
          <div className="ssh-manager__note">
            No SSH hosts yet. Add one below, or entries from ~/.ssh/config appear here automatically.
          </div>
        )}
        {hosts.map((host) => (
          <HostRow
            key={host.id}
            host={host}
            test={testStatus[host.id]}
            stale={stale === host.id}
            expanded={expanded === host.id}
            form={form?.initial?.id === host.id ? hostForm(host) : null}
            onToggle={() => {
              setForm(null);
              setExpanded(expanded === host.id ? null : host.id);
            }}
            onOpen={() => void connectAndBrowse(host, null)}
            onTest={() => void testConnection(host)}
            onEdit={() => setForm({ initial: host })}
            onReset={() => void changeConfigHost(host, "reset").then(() => edited(host.id))}
            onDisconnect={() => void window.spark.remote.disconnect(host.id)}
            onRemove={() =>
              void (host.source === "ssh-config"
                ? changeConfigHost(host, "hide")
                : change(window.spark.remote.deleteHost(host.id)))
            }
          />
        ))}
        {section === "cloud" && <CodaraBoxesSection onConnect={(host) => void connectAndBrowse(host, null)} />}
        {section === "hidden" && hidden.length > 0 && (
          <section className="ssh-manager__section" aria-label="Hidden hosts">
            <p className="ssh-manager__note">Still in your SSH config, hidden only in Studio.</p>
            {hidden.map((host) => (
              <div key={host.id} className="ssh-host__main">
                <HostTitle host={host} />
                <button
                  type="button"
                  className="spark-btn"
                  aria-label={`Restore ${host.id}`}
                  onClick={() => void changeConfigHost(host, "restore")}
                >
                  Restore
                </button>
              </div>
            ))}
          </section>
        )}
      </div>
      {error && <div role="alert" className="ssh-manager__note is-error">{error}</div>}
      <footer className="ssh-manager__footer">
        <SectionButton label="Codara Cloud boxes" open={section === "cloud"} onToggle={(open) => setSection(open ? "cloud" : null)} />
        {hidden.length > 0 && (
          <SectionButton
            label={`Hidden ${hidden.length}`}
            open={section === "hidden"}
            onToggle={(open) => setSection(open ? "hidden" : null)}
          />
        )}
        <button
          type="button"
          className={`spark-btn ssh-manager__end${form ? "" : " is-primary"}`}
          disabled={form !== null && !form.initial}
          onClick={() => setForm({})}
        >
          <PlusIcon size={12} /> Add host
        </button>
      </footer>
    </>
  );
}

function SectionButton({ label, open, onToggle }: { label: string; open: boolean; onToggle: (open: boolean) => void }) {
  return (
    <button type="button" className="ssh-manager__disclosure" aria-expanded={open} onClick={() => onToggle(!open)}>
      <ChevronIcon open={open} /> {label}
    </button>
  );
}

const SOURCE_LABEL = { "ssh-config": "SSH config", manual: "Added in Studio", "codara-cloud": "Codara Cloud" };

function HostTitle({ host, children }: { host: RemoteHostConfig; children?: React.ReactNode }) {
  return (
    <>
      <span className="ssh-host__icon"><ServerIcon size={16} /></span>
      <div className="ssh-host__text">
        <div className="ssh-host__name">
          <b>{host.id}</b>
          <span className="spark-badge">{SOURCE_LABEL[host.source]}</span>
          {host.sshConfigEdited && <span className="spark-badge is-accent">Edited in Studio</span>}
        </div>
        <div className="ssh-host__address">{host.username}@{host.host}:{host.port}</div>
        {children}
      </div>
    </>
  );
}

const SCOPE_NOTE = {
  "ssh-config": "Changes stay in Studio. Your SSH config file is never edited.",
  manual: "Saved only in Studio.",
  "codara-cloud": "Saved from Codara Cloud boxes. Removing it here keeps the box.",
};
const REMOVE_NOTE = {
  "ssh-config": "It is only hidden here, and you can restore it below. Your SSH config, the machine and workspaces already on it stay as they are.",
  manual: "Studio forgets its address, so its open terminals drop and workspaces on it cannot connect until you add it again. The machine is not touched.",
  "codara-cloud": "The box is not touched, but its open terminals drop. Connect to it again from Codara Cloud boxes.",
};

function HostRow({
  host,
  test,
  stale,
  expanded,
  form,
  onToggle,
  onOpen,
  onTest,
  onEdit,
  onReset,
  onDisconnect,
  onRemove,
}: {
  host: RemoteHostConfig;
  test?: RemoteConnectionStatus;
  stale: boolean;
  expanded: boolean;
  form: React.ReactNode;
  onToggle: () => void;
  onOpen: () => void;
  onTest: () => void;
  onEdit: () => void;
  onReset: () => void;
  onDisconnect: () => void;
  onRemove: () => void;
}) {
  const [confirming, setConfirming] = useState(false);
  useEffect(() => setConfirming(false), [expanded]);
  const moreTip = useTip("More actions");
  return (
    <section className="ssh-host" aria-label={host.id}>
      <div className="ssh-host__main">
        <HostTitle host={host}>
          {test?.state === "connecting" && <div className="ssh-host__status">Connecting…</div>}
          {test?.state === "connected" && <div className="ssh-host__status is-ok">✓ Connected</div>}
          {test?.state === "error" && <div className="ssh-host__status is-error">{test.error}</div>}
        </HostTitle>
        <button type="button" className="spark-btn" aria-label={`Open workspace on ${host.id}`} onClick={onOpen}>
          Open workspace <ExternalLinkIcon size={12} />
        </button>
        <button
          type="button"
          className={`spark-icon-btn ssh-host__more${expanded ? " is-active" : ""}`}
          aria-label={`More actions for ${host.id}`}
          aria-expanded={expanded}
          {...moreTip}
          onClick={onToggle}
        >
          <MoreIcon />
        </button>
      </div>
      {stale && (
        <div className="ssh-host__more-row" role="status">
          <span>Still connected with the old settings. Disconnect to use the new ones; its open terminals will drop.</span>
          <button type="button" className="spark-btn" onClick={onDisconnect}>Disconnect</button>
        </div>
      )}
      {expanded && (form ?? (confirming ? (
        <div className="ssh-host__more-row" role="group" aria-label={`Remove ${host.id} from Studio?`}>
          <span><b>Remove {host.id} from Studio?</b> {REMOVE_NOTE[host.source]}</span>
          <button type="button" className="spark-btn" autoFocus onClick={() => setConfirming(false)}>Cancel</button>
          <button type="button" className="spark-btn is-danger" onClick={onRemove}>Remove</button>
        </div>
      ) : (
        <div className="ssh-host__more-row">
          <button type="button" className="spark-btn" onClick={onTest}>Test</button>
          {host.source !== "codara-cloud" && <button type="button" className="spark-btn" onClick={onEdit}>Edit</button>}
          <button type="button" className="spark-btn is-danger" onClick={() => setConfirming(true)}>Remove</button>
          <span>{SCOPE_NOTE[host.source]}</span>
          {host.sshConfigEdited && <button type="button" className="spark-btn" onClick={onReset}>Undo edits</button>}
        </div>
      )))}
    </section>
  );
}

function CodaraBoxesSection({ onConnect }: { onConnect: (host: RemoteHostConfig) => void }) {
  const [result, setResult] = useState<CodaraBoxesListResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [preparing, setPreparing] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(() => {
    setLoading(true);
    void window.spark.remote.codaraBoxes
      .list()
      .then(setResult)
      .finally(() => setLoading(false));
  }, []);
  useEffect(refresh, [refresh]);

  const connect = async (box: CodaraBoxSummary) => {
    setPreparing(box.id);
    setError(null);
    const info = await window.spark.remote.codaraBoxes.connectInfo(box.id);
    setPreparing(null);
    if (!info.ok) {
      setError(info.message);
      return;
    }
    onConnect(info.host);
  };

  const boxes = result?.ok ? result.boxes : [];
  return (
    <section className="ssh-manager__section" aria-label="Codara Cloud boxes">
      <div className="ssh-manager__section-head">
        <span className="spark-eyebrow">Codara Cloud boxes</span>
        <button type="button" className="spark-btn ssh-manager__end" onClick={refresh} disabled={loading}>
          {loading ? "Loading…" : "Refresh"}
        </button>
      </div>
      {result && !result.ok && (
        <div className="ssh-manager__note">
          {result.message}
          {result.installUrl ? ` ${result.installUrl}` : ""}
        </div>
      )}
      {result?.ok && boxes.length === 0 && <div className="ssh-manager__note">No boxes yet.</div>}
      {error && <div className="ssh-manager__note is-error">{error}</div>}
      {boxes.map((box) => (
        <div key={box.id} className="ssh-host__main">
          <span className="ssh-host__icon"><ServerIcon size={16} /></span>
          <div className="ssh-host__text">
            <div className="ssh-host__name">
              <b>{box.name}</b>
              <span className="spark-badge">{box.phase}</span>
            </div>
            <div className="ssh-host__address">
              {[box.clientSlug, box.projectSlug, box.environmentSlug].filter(Boolean).join(" / ")}
            </div>
          </div>
          <button
            type="button"
            className="spark-btn"
            disabled={!box.canConnect || preparing !== null}
            title={box.message ?? undefined}
            onClick={() => void connect(box)}
          >
            {preparing === box.id ? "Preparing…" : "Connect"}
          </button>
        </div>
      ))}
    </section>
  );
}

export function HostForm({
  initial,
  existingIds,
  onCancel,
  onSaved,
}: {
  /** When set, edit mode: the id is identity — Name is disabled. */
  initial?: RemoteHostConfig;
  existingIds: string[];
  onCancel: () => void;
  onSaved: (saved: RemoteHostConfig) => void;
}) {
  const [id, setId] = useState(initial?.id ?? "");
  const [host, setHost] = useState(initial?.host ?? "");
  const [username, setUsername] = useState(initial?.username ?? "");
  const [port, setPort] = useState(initial ? String(initial.port) : "22");
  const [identityFile, setIdentityFile] = useState(initial?.identityFile ?? "");
  const [tailscale, setTailscale] = useState(initial?.tailscaleSsh === true);
  const [error, setError] = useState<string | null>(null);
  const imported = initial?.source === "ssh-config";
  const [keys, setKeys] = useState<SshKeyInfo[] | null>(null);
  const [keyPickerOpen, setKeyPickerOpen] = useState(false);

  const save = async () => {
    // An SSH config can hold an IPv6 address, which this field cannot parse.
    const sameHost = host.trim() === initial?.host;
    const address = parseHostAddress(sameHost ? "same" : host, port);
    if ("error" in address) {
      setError(address.error);
      return;
    }
    const hostName = sameHost ? host.trim() : address.host;
    const user = username.trim() || address.user || "";
    const portNumber = address.port;
    const trimmedId = id.trim() || (initial ? "" : hostName);
    if (!isValidHostId(trimmedId)) {
      setError("Name may only contain letters, numbers, dot, dash, underscore.");
      return;
    }
    if (!initial && existingIds.includes(trimmedId)) {
      setError("A host with that name already exists.");
      return;
    }
    if (!hostName || !user) {
      setError("Host and username are required.");
      return;
    }
    const saved: RemoteHostConfig = {
      id: trimmedId,
      host: hostName,
      username: user,
      port: portNumber,
      identityFile: tailscale ? undefined : identityFile.trim() || undefined,
      tailscaleSsh: tailscale || undefined,
      source: imported ? "ssh-config" : "manual",
    };
    try {
      await window.spark.remote.saveHost(saved);
    } catch (err) {
      setError(ipcErrorText(err));
      return;
    }
    onSaved(saved);
  };

  const openKeyPicker = () => {
    if (keys === null) void window.spark.sshKeys.list().then(setKeys);
    setKeyPickerOpen((open) => !open);
  };

  const field = (label: string, node: React.ReactNode) => (
    <label style={{ display: "grid", gap: 3 }}>
      <span style={{ fontSize: 10.5, letterSpacing: "0.08em", textTransform: "uppercase", color: "var(--muted)" }}>
        {label}
      </span>
      {node}
    </label>
  );

  return (
    <div
      className="ssh-host-form"
      style={{
        display: "grid",
        gap: 8,
        padding: 12,
        borderRadius: 8,
        border: "1px solid var(--rule)",
        background: "var(--panel)",
      }}
    >
      <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8 }}>
        {field(
          "Name",
          <input
            className="spark-input"
            value={id}
            onChange={(e) => setId(e.target.value)}
            placeholder="vps1"
            disabled={Boolean(initial)}
          />,
        )}
        {field("Port", <input className="spark-input" value={port} onChange={(e) => setPort(e.target.value)} />)}
      </div>
      <div style={{ display: "grid", gridTemplateColumns: "2fr 1fr", gap: 8 }}>
        {field("Host", <input className="spark-input" value={host} onChange={(e) => setHost(e.target.value)} placeholder="203.0.113.7 or dev@nas.tail1234.ts.net:22" />)}
        {field("User", <input className="spark-input" value={username} onChange={(e) => setUsername(e.target.value)} placeholder="root" />)}
      </div>
      {imported ? (
        <span style={{ fontSize: 11, color: "var(--muted)" }}>
          Only Studio uses these values. Proxy and host key settings still come from your SSH config, which is never edited.
        </span>
      ) : (
        <>
          <label style={{ fontSize: 12 }}>
            <input type="checkbox" checked={tailscale} onChange={(e) => setTailscale(e.target.checked)} />
            {" "}Use Tailscale SSH
          </label>
          <span style={{ fontSize: 11, color: "var(--muted)" }}>
            {tailscale ? "Use the private name or IP. Your tailnet must allow this user on the machine."
              : "Regular SSH also works over Tailscale. Enter the private name or IP above."}
          </span>
        </>
      )}
      {!tailscale && field(
        "Private key (optional)",
        <div style={{ display: "flex", gap: 6 }}>
          <input
            className="spark-input"
            style={{ flex: 1, minWidth: 0 }}
            value={identityFile}
            onChange={(e) => setIdentityFile(e.target.value)}
            placeholder="~/.ssh/id_ed25519, leave blank to use defaults or a password"
          />
          <button type="button" className="spark-btn" onClick={openKeyPicker}>
            Choose…
          </button>
        </div>,
      )}
      {!tailscale && keyPickerOpen && (
        // The select only writes into the free-text input above, which stays
        // the source of truth for identityFile.
        <select
          className="spark-input"
          value={keys?.some((k) => k.privateKeyPath === identityFile) ? identityFile : ""}
          onChange={(e) => {
            if (e.target.value) setIdentityFile(e.target.value);
          }}
        >
          <option value="">Custom path…</option>
          {(keys ?? [])
            .filter((k) => k.hasPrivateKey)
            .map((k) => (
              <option key={k.privateKeyPath} value={k.privateKeyPath}>
                {k.privateKeyPath}
              </option>
            ))}
        </select>
      )}
      {error && <div style={{ color: "var(--danger)", fontSize: 11 }}>{error}</div>}
      <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
        <button type="button" className="spark-btn" onClick={onCancel}>
          Cancel
        </button>
        <button type="button" className="spark-btn is-primary" onClick={() => void save()}>
          Save host
        </button>
      </div>
    </div>
  );
}

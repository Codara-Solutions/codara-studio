import { useEffect, useState } from "react";
import type { PiCustomProvider, PiProviderEdit, PiProviderList } from "@shared/pi-providers";
import { ActionButton } from "../AccountCardPrimitives";
import { Disclosure, InlineMessage, SettingRow, SettingsSection } from "./SettingsPrimitives";

export default function PiProvidersSection() {
  const [list, setList] = useState<PiProviderList>();
  const [busy, setBusy] = useState<string>();
  const [pending, setPending] = useState<PiProviderEdit>();

  async function run(key: string, operation: () => Promise<PiProviderList>) {
    setPending(undefined);
    setBusy(key);
    try {
      setList(await operation());
    } catch {
      setList({ revision: "", providers: [], error: "Could not read Pi providers. Try reloading." });
    } finally {
      setBusy(undefined);
    }
  }

  const reload = () => void run("list", () => window.spark.piProviders.list());
  useEffect(reload, []);

  return (
    <SettingsSection
      title="Pi providers"
      description="Choose Show models to check a provider’s catalog using your Pi configuration."
      actions={<ActionButton quiet onClick={reload} disabled={!!busy}>Reload file</ActionButton>}
    >
      {list?.error && <InlineMessage role="alert" tone="danger">{list.error}</InlineMessage>}
      {list?.backup && (
        <InlineMessage role="status" tone="ok">
          Saved. Open <code>/model</code> in Pi to reload. The backup is <code>{list.backup}</code> beside models.json.
        </InlineMessage>
      )}
      {!list && <div className="st-loading">Reading Pi providers…</div>}
      {list && !list.error && !list.providers.length && (
        <div className="st-card__pad st-row__desc">No custom providers in Pi’s models.json.</div>
      )}
      {list?.providers.map((provider) => {
        const target = { id: provider.id, revision: list.revision };
        return (
          <ProviderRow
            key={provider.id}
            provider={provider}
            disabled={!!busy}
            refreshing={busy === "refresh:" + provider.id}
            refresh={() => void run("refresh:" + provider.id, () => window.spark.piProviders.refresh(target))}
            onAdd={(models) => setPending({ ...target, action: "add", models })}
            onRemove={() => setPending({ ...target, action: "remove" })}
            pending={pending?.id === provider.id ? pending : undefined}
            cancel={() => setPending(undefined)}
            confirm={() => pending && void run("edit", () => window.spark.piProviders.edit({ ...pending, confirmed: true }))}
          />
        );
      })}
    </SettingsSection>
  );
}

function ProviderRow({
  provider, disabled, refreshing, refresh, pending, onAdd, onRemove, cancel, confirm,
}: {
  provider: PiCustomProvider;
  disabled: boolean;
  refreshing: boolean;
  refresh: () => void;
  pending?: PiProviderEdit;
  onAdd: (models: string[]) => void;
  onRemove: () => void;
  cancel: () => void;
  confirm: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const configured = new Set(provider.configured);
  const discovered = new Set(provider.discovered);
  const missing = [...discovered].filter((id) => !configured.has(id));
  const results = [...missing, ...configured].filter((id) => id.toLowerCase().includes(query.trim().toLowerCase()));
  const removing = pending?.action === "remove";

  return (
    <SettingRow
      title={<span style={{ overflowWrap: "anywhere" }}>{provider.name}</span>}
      desc={<>{provider.id !== provider.name && <>{provider.id} · </>}{configured.size} in Pi
        {provider.discovered && <> · {discovered.size} from provider</>}</>}
      control={<>
        <ActionButton quiet disabled={disabled || !!pending} onClick={onRemove}>Remove…</ActionButton>
        <ActionButton disabled={disabled || !!pending} onClick={() => { setOpen(true); refresh(); }}>
          {refreshing ? "Checking…" : open ? "Refresh models" : "Show models"}
        </ActionButton>
      </>}
    >
      {pending && (
        <div className="st-acct-confirm" role="group" aria-label="Confirm Pi change">
          <p className="st-acct-confirm__text" style={{ overflowWrap: "anywhere" }}>
            {removing
              ? <>Remove <strong>{provider.id}</strong> and its {configured.size} models from Pi on this computer? Separate logins and key files stay in place.</>
              : <>Add <strong>{pending.models.length === 1 ? pending.models[0] : pending.models.length + " models"}</strong> to {provider.id} for all Pi sessions on this computer?</>}
            {" "}Studio will save a private backup beside models.json before changing it.
          </p>
          <div className="st-acct-confirm__buttons">
            <ActionButton quiet onClick={cancel}>Cancel</ActionButton>
            <button type="button" className="spark-btn st-acct-btn" onClick={confirm} style={removing ? { color: "var(--danger)" } : undefined}>
              {removing ? "Remove provider" : "Add to Pi"}
            </button>
          </div>
        </div>
      )}
      {open && !pending && <>
        {provider.issue && <InlineMessage role="alert" tone="warn">{provider.issue} Showing configured models.</InlineMessage>}
        <div className="st-acct-toolbar">
          <Disclosure open={open} onToggle={() => setOpen(false)}>Hide models</Disclosure>
          {missing.length > 1 && !query &&
            <ActionButton disabled={disabled} onClick={() => onAdd(missing)}>Add all {missing.length} new models…</ActionButton>}
        </div>
        {(query || configured.size + missing.length > 8) && (
          <input type="search" className="spark-input" aria-label="Filter models" placeholder="Filter models"
            value={query} onChange={(e) => setQuery(e.currentTarget.value)} />
        )}
        <div className="st-rows" style={{ maxHeight: 270, overflowY: "auto" }}>
          {!results.length && <span className="st-row__desc">{refreshing ? "Checking…" : query ? "No matches" : "No models listed."}</span>}
          {results.map((id) => (
            <div className="st-acct-system-line" key={id}>
              <code className="st-acct-system-line__text" style={{ overflowWrap: "anywhere", userSelect: "text" }}>{id}</code>
              {configured.has(id)
                ? <span>{provider.discovered && !discovered.has(id) ? "Configured only" : "In Pi"}</span>
                : <ActionButton disabled={disabled} onClick={() => onAdd([id])}>Add…</ActionButton>}
            </div>
          ))}
        </div>
      </>}
    </SettingRow>
  );
}

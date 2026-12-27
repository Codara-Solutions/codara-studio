import { useEffect, useRef, useState } from "react";
import type { AntigravityAccount, AntigravityQuota } from "@shared/antigravity-account";
import type { PiSubscriptionProfileConnection, PiUsageWindow } from "@shared/types";
import { PI_PROVIDERS_ONLY, piSessionAccountAvailable } from "@shared/pi-session-account";
import { agentBrandColor } from "../../lib/agent-brand";
import { usePreferences } from "../../preferences/usePreferences";
import { antigravityInstallCommand } from "../../workers/launch-commands";
import { AccountCardFrame } from "../AccountCard";
import { ActionButton, CardOverflowMenu, ConnectionLine } from "../AccountCardPrimitives";
import { RuntimeMark } from "../BrandMarks";
import { UsageMeterGrid, UsagePlaceholder } from "../SubscriptionUsage";
import { formatResetDuration } from "../usage/usage-roster";
import { readAntigravityQuota } from "../usage/useAntigravityQuota";
import { PiGoogle } from "./PiGoogle";
import { InlineMessage, SelectRow } from "./SettingsPrimitives";
import type { CustomSelectOption } from "./CustomSelect";
import "./antigravity-account.css";

export function useAntigravityAccount(enabled: boolean) {
  const [account, setAccount] = useState<AntigravityAccount>();
  const [checking, setChecking] = useState(false);
  const [epoch, setEpoch] = useState(0);
  const [setup, setSetup] = useState(0);
  const [piSetup, setPiSetup] = useState(0);
  // Pi Google profiles are unavailable on Windows, so no read will arrive.
  const [piConnected, setPiConnected] = useState<boolean | undefined>(/Win/i.test(navigator.platform) ? false : undefined);
  const [piReadFailed, setPiReadFailed] = useState(false);
  const [intent, setIntent] = useState<"change" | "remove" | "add">("change");
  const [busy, setBusy] = useState<"login" | "logout" | "switch">();
  const [error, setError] = useState("");
  useEffect(() => {
    if (!enabled) return;
    let current = true;
    setChecking(true);
    void readAntigravityQuota()
      .then((value) => {
        if (!current) return;
        setAccount(value);
        setChecking(false);
        if (epoch > 0 && value.state === "signed-in") setSetup(0);
      });
    return () => { current = false; };
  }, [enabled, epoch]);

  const close = () => setSetup(0);
  function open(next: typeof intent) {
    setError("");
    setIntent(next);
    setSetup((v) => v + 1);
  }
  async function change(kind: NonNullable<typeof busy>) {
    if (busy || checking || !account) return;
    setBusy(kind);
    setError("");
    close();
    try {
      const result = await window.spark.antigravity.changeLogin(kind === "login"
        ? { kind } : { kind, email: account.state === "signed-in" ? account.email : undefined });
      setError(result ?? "");
    } catch {
      setError("Couldn’t change the Antigravity login. Refresh to check the account.");
    } finally {
      setBusy(undefined);
      setEpoch((v) => v + 1);
    }
  }

  return {
    account, checking: checking || !!busy, setup, busy, error, intent, change, piSetup,
    piConnected, setPiConnected, piReadFailed, setPiReadFailed, closePi: () => setPiSetup(0),
    openPi: () => { close(); setPiSetup((v) => v + 1); },
    add: () => open("add"),
    remove: () => open("remove"),
    refresh: () => { setError(""); setEpoch((v) => v + 1); },
    // Picking Google again should bring an already open panel back into view.
    manage: () => open("change"), close,
  };
}

export type AntigravityAccountView = ReturnType<typeof useAntigravityAccount>;

function AntigravityUsage({ quotas }: { quotas: AntigravityQuota[] }) {
  if (!quotas.length) return <UsagePlaceholder labels={[]} note="Unavailable. Refresh to check again." />;
  const groups = new Map<string, PiUsageWindow[]>();
  const now = Date.now();
  for (const quota of quotas) {
    const windows = groups.get(quota.group) ?? [];
    const remainingPercent = quota.remaining * 100;
    windows.push({
      id: quota.window + windows.length,
      label: quota.window === "weekly" ? "7-day" : "5-hour",
      remainingPercent,
      usedPercent: 100 - remainingPercent,
      resetsAt: quota.resetAt ? new Date(quota.resetAt).toISOString() : undefined,
      resetsIn: quota.resetAt && quota.resetAt > now ? formatResetDuration(quota.resetAt - now) : undefined,
    });
    groups.set(quota.group, windows);
  }
  return (
    <div className="st-usage">
      {Array.from(groups, ([group, windows]) => (
        <div key={group} className="st-agy-usage">
          <div className="st-agy-usage__title">{group}</div>
          <UsageMeterGrid group={group} windows={windows} />
        </div>
      ))}
    </div>
  );
}

function Command({ command }: { command: string }) {
  const [label, setLabel] = useState("Copy");
  useEffect(() => {
    if (label === "Copy") return;
    const timer = window.setTimeout(() => setLabel("Copy"), 1800);
    return () => window.clearTimeout(timer);
  }, [label]);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(command);
      setLabel("Copied");
    } catch {
      setLabel("Select to copy");
    }
  };
  return (
    <div className="st-agy-command">
      <code className="st-code">{command}</code>
      <button type="button" className="spark-btn st-acct-btn" aria-label={`${label} ${command}`} aria-live="polite" onClick={copy}>
        {label}
      </button>
    </div>
  );
}

function GoogleSetup({ account }: { account: AntigravityAccount }) {
  const windows = /Win/i.test(navigator.platform);
  if (account.state === "unknown") return (
    <>
      Check your Google sign-in in a local terminal, then refresh.
      <Command command="agy login --status" />
    </>
  );
  return (
    <>
      {account.state === "missing" && (
        <>
          Install the Antigravity CLI in {windows ? "PowerShell" : "a local terminal"}, then reopen the terminal.
          <Command command={antigravityInstallCommand(windows ? "win32" : navigator.platform)} />
        </>
      )}
      {account.state === "missing" ? "Then sign in with Google and refresh." : "Antigravity opens Google in your browser."}
      {account.state === "missing" && <Command command="agy login" />}
    </>
  );
}

export function AntigravityAccountGroup({ view, first = false }: { view: AntigravityAccountView; first?: boolean }) {
  const { account, checking, setup, manage, refresh, close, intent, busy, error, change } = view;
  const supportsPi = !/Win/i.test(navigator.platform);
  const panel = useRef<HTMLDivElement>(null);
  const section = useRef<HTMLElement>(null);
  const wasOpen = useRef(false);
  const signedIn = account?.state === "signed-in";
  const brand = agentBrandColor("antigravity");
  const ready = Boolean(account);
  useEffect(() => {
    if (!setup && !wasOpen.current) return;
    wasOpen.current = setup > 0;
    const target = setup && ready ? panel.current : section.current;
    target?.focus({ preventScroll: true });
    target?.scrollIntoView({ block: "nearest" });
  }, [setup, ready]);

  return (
    <section className="st-provider st-agy"
      aria-label={first ? "Google" : undefined}
      aria-labelledby={first ? undefined : "accounts-google-title"} ref={section} tabIndex={-1}>
      {!first && <div className="st-provider__head" data-setting-anchor="Antigravity account">
        <span id="accounts-google-title" className="st-provider__title">
          <span aria-hidden className="st-provider__mark" style={{ color: brand }}>
            <RuntimeMark runtime="antigravity" size={16} />
          </span>
          Google
        </span>
        <span className="st-acct__actions">
          {!setup && !busy && <ActionButton quiet onClick={refresh} disabled={checking}>{checking ? "Checking…" : "Refresh"}</ActionButton>}
          {!setup && !busy && supportsPi && <ActionButton onClick={view.add} disabled={checking}>Add Google account</ActionButton>}
        </span>
      </div>}
      {!first && <div className="st-list st-acct-list" aria-busy={checking} aria-live="polite">
        {signedIn ? (
          <AccountCardFrame
            card={{ label: "Antigravity", email: account.email, active: true, busy: false }}
            tone={brand}
            badge={<span className="st-acct-badge">On this computer</span>}
            status={<ConnectionLine state={{ ok: true, text: "Signed in" }} />}
            usage={<AntigravityUsage quotas={account.quotas} />}
            menu={
              <CardOverflowMenu
                label="More actions for Antigravity"
                groups={[
                  [{ id: "manage", label: "Change Google account", disabled: checking, run: manage }],
                  [{ id: "remove", label: "Remove account", danger: true, disabled: checking, run: view.remove }],
                ]}
                onClose={() => undefined}
              />
            }
          />
        ) : (
          <div className="st-acct-empty">
            <span aria-hidden className="st-acct-empty__mark" style={{ color: brand }}>
              <RuntimeMark runtime="antigravity" size={18} />
            </span>
            <span className="st-acct-empty__text" role="status">
              <span className="st-acct-empty__title">Antigravity</span>
              <span className="st-acct-empty__body">
                {!account ? "Checking your Google login…"
                  : account.state === "missing" ? "Install the Antigravity CLI to sign in."
                  : account.state === "unknown" ? "Studio couldn’t check your Google login."
                  : "Sign in with Google on this computer."}
              </span>
            </span>
            {account && !setup && !busy && <ActionButton disabled={checking} onClick={account.state === "signed-out" ? () => void change("login") : manage}>
              {account.state === "missing" ? "Set up Antigravity"
                : account.state === "unknown" ? "Check login" : "Sign in with Google"}
            </ActionButton>}
          </div>
        )}
      </div>}
      {first && setup > 0 && <strong className="st-section__title">Antigravity</strong>}
      {first && setup > 0 && !account && <div role="status">Checking your Google login…</div>}
      {busy && <InlineMessage tone="info" role="status" action={busy !== "logout" &&
        <ActionButton onClick={() => void window.spark.antigravity.changeLogin({ kind: "cancel" }).catch(() => undefined)}>Cancel</ActionButton>}>
        {busy === "logout" ? "Signing out of Antigravity…" : "Finish signing in to Antigravity in your browser."}
      </InlineMessage>}
      {error && <InlineMessage tone="danger" role="alert">{error}</InlineMessage>}
      {setup > 0 && account && !busy && (
        <div className="st-acct-confirm st-agy-setup" ref={panel} tabIndex={-1} role="group" aria-label="Manage Google login">
          {intent === "add" ? <>
            <strong>Where do you want to use Google?</strong>
            <div className="st-agy-choices">
              <button type="button" className="spark-btn" onClick={view.openPi}>
                <strong>Pi · Google AI Ultra</strong>
                <span>Save a Gemini profile separately.</span>
              </button>
              <button type="button" className="spark-btn" onClick={manage}>
                <strong>Antigravity</strong>
                <span>{signedIn ? "Replace the one login on this computer." : "Use a Google account on this computer."}</span>
              </button>
            </div>
            <div className="st-acct-confirm__buttons"><ActionButton quiet onClick={close}>Cancel</ActionButton></div>
          </> : signedIn && !account.email ? <>
            <span>Studio couldn’t verify the account name. Check the login before signing out in a local terminal.</span>
            <Command command="agy login --status" />
            <Command command="agy logout" />
            {intent === "change" && <Command command="agy login" />}
            <div className="st-acct-confirm__buttons">
              <ActionButton onClick={close}>Close</ActionButton>
              <ActionButton disabled={checking} onClick={refresh}>Refresh</ActionButton>
            </div>
          </> : signedIn ? <>
            <strong>{intent === "remove" ? "Remove this account from Antigravity?" : "Change the Antigravity account?"}</strong>
            <span>This signs {account.email} out of Antigravity across this computer, including other terminals.
              {intent === "change" && " Then Google opens in your browser. Cancelling there leaves you signed out."}
              {" "}Your Google account and Pi profiles stay intact.</span>
            <div className="st-acct-confirm__buttons">
              <ActionButton onClick={close}>Cancel</ActionButton>
              <ActionButton primary disabled={checking} onClick={() => void change(intent === "remove" ? "logout" : "switch")}>
                {intent === "remove" ? "Sign out of Antigravity" : "Sign out and switch"}
              </ActionButton>
            </div>
          </> : <>
            <GoogleSetup account={account} key={account.state} />
            <div className="st-acct-confirm__buttons">
              <ActionButton onClick={close}>Close</ActionButton>
              {account.state === "signed-out" && <ActionButton primary disabled={checking} onClick={() => void change("login")}>Open Google sign-in</ActionButton>}
              <ActionButton onClick={refresh} disabled={checking}>{checking ? "Checking…" : "Refresh"}</ActionButton>
            </div>
          </>}
        </div>
      )}
      {supportsPi && <PiGoogle request={view.piSetup} onConnected={view.setPiConnected}
        onReadFailed={view.setPiReadFailed} onBack={first ? view.closePi : undefined} />}
    </section>
  );
}

export function PiSessionAccount({ profiles }: { profiles?: PiSubscriptionProfileConnection[] }) {
  const { preferences, setPreference, hydrated } = usePreferences();
  const id = preferences.piSessionProfileId ?? "";
  const windows = /Win/i.test(navigator.platform);
  const options: CustomSelectOption[] = [
    { value: "", label: windows ? "Pi providers" : "Follow Studio" },
    { value: PI_PROVIDERS_ONLY, label: "Pi providers only" },
  ];
  const active: string[] = [];
  for (const profile of profiles ?? []) {
    if (windows || !piSessionAccountAvailable(profile)) continue;
    const name = profile.provider === "xai" ? "Grok" : profile.provider === "anthropic" ? "Claude Code" : "Codex";
    if (profile.isDefault) active.push(`${name} · ${profile.label}`);
    options.push({ value: profile.id, label: profile.email || profile.label, group: name });
  }
  const stale = id && !options.some((option) => option.value === id);
  if (stale) options.push({ value: id, label: "Account unavailable" });
  return (
    <>
      <SelectRow title="Pi session account" setting="piSessionProfileId" width={245}
        disabled={!hydrated || (!id && (!profiles || windows))} options={options} value={id}
        onChange={(value) => void setPreference("piSessionProfileId", value)}
        desc={windows ? "Studio subscriptions for Pi require a local macOS or Linux shell. Use Pi’s own logins on Windows."
          : stale ? "Reconnect this account or choose another before starting Pi."
          : id === PI_PROVIDERS_ONLY ? "Use Pi’s own logins, settings and custom models. Sign in with /login in Pi."
          : id ? "Start new Pi sessions with only this Studio account. Reopen the session when the temporary login expires."
          : !active.length ? "Connect a Pi provider below or select an active subscription above, then reopen Pi."
          : <>Use <code>/model</code> in Pi. When you switch accounts in Studio, Pi follows on its next request.
            <span className="st-pi-active">{active.join("  /  ")}</span></>} />
    </>
  );
}

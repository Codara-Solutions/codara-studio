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
import { SelectRow } from "./SettingsPrimitives";
import type { CustomSelectOption } from "./CustomSelect";
import "./antigravity-account.css";

export function useAntigravityAccount(enabled: boolean) {
  const [account, setAccount] = useState<AntigravityAccount>();
  const [checking, setChecking] = useState(false);
  const [epoch, setEpoch] = useState(0);
  const [setup, setSetup] = useState(0);
  useEffect(() => {
    if (!enabled) return;
    let current = true;
    setChecking(true);
    void window.spark.antigravity.account().catch((): AntigravityAccount => ({ state: "unknown" }))
      .then((value) => {
        if (!current) return;
        setAccount(value);
        setChecking(false);
        if (epoch > 0 && value.state === "signed-in") setSetup(0);
      });
    return () => { current = false; };
  }, [enabled, epoch]);

  return {
    account, checking, setup,
    refresh: () => setEpoch((v) => v + 1),
    // Picking Google again should bring an already open panel back into view.
    manage: () => setSetup((v) => v + 1),
    close: () => setSetup(0),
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
      {account.state === "signed-in" && (
        <>
          Antigravity uses one Google account on this computer. To switch, sign out in a local terminal.
          <Command command="agy logout" />
        </>
      )}
      {account.state === "signed-out" ? "Run this in a local terminal" : "Then run this command"}, sign in with Google in your browser, then refresh.
      <Command command="agy login" />
    </>
  );
}

export function AntigravityAccountGroup({ view }: { view: AntigravityAccountView }) {
  const { account, checking, setup, manage, refresh, close } = view;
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
    <section className="st-provider st-agy" data-setting-anchor="Antigravity account" aria-labelledby="accounts-google-title" ref={section} tabIndex={-1}>
      <div className="st-provider__head">
        <span id="accounts-google-title" className="st-provider__title">
          <span aria-hidden className="st-provider__mark" style={{ color: brand }}>
            <RuntimeMark runtime="antigravity" size={16} />
          </span>
          Google
        </span>
        <span className="st-acct__actions">
          {!setup && <ActionButton quiet onClick={refresh} disabled={checking}>{checking ? "Checking…" : "Refresh"}</ActionButton>}
          {signedIn && <span className="st-provider__count">1 of 1 ready</span>}
        </span>
      </div>
      <div className="st-list st-acct-list" aria-busy={checking} aria-live="polite">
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
                groups={[[{ id: "manage", label: "Change Google account", disabled: checking, run: manage }]]}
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
            {account && <ActionButton disabled={checking} onClick={manage}>
              {account.state === "missing" ? "Set up Antigravity"
                : account.state === "unknown" ? "Check login" : "Sign in with Google"}
            </ActionButton>}
          </div>
        )}
      </div>
      {setup > 0 && account && (
        <div className="st-acct-confirm st-agy-setup" ref={panel} tabIndex={-1} role="group" aria-label="Manage Google login">
          <GoogleSetup account={account} key={account.state} />
          <div className="st-acct-confirm__buttons">
            <ActionButton onClick={close}>Close</ActionButton>
            <ActionButton onClick={refresh} disabled={checking}>{checking ? "Checking…" : "Refresh"}</ActionButton>
          </div>
        </div>
      )}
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
    if (profile.isDefault) active.push(`${profile.provider === "xai" ? "Grok" : "ChatGPT"} · ${profile.label}`);
    options.push({ value: profile.id, label: profile.email || profile.label,
      group: profile.provider === "xai" ? "SuperGrok / X Premium" : "ChatGPT" });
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
          : !active.length ? "Pi uses its own providers. Connect a ChatGPT or Grok subscription in Studio, then reopen Pi."
          : <>Use <code>/model</code> in Pi. When you switch accounts in Studio, Pi follows on its next request.
            <span className="st-pi-active">{active.join("  /  ")}</span></>} />
      {!windows && !id && <details className="st-acct-confirm st-agy-setup">
        <summary>Claude Code and Antigravity</summary>
        <p>Open either app from Pi’s terminal. Each keeps its own history. Exit to return to Pi.</p>
        <p>Claude Code uses the account selected in Studio when you open it.</p>
        <Command command="/claude" />
        <p>Antigravity uses your current Google sign-in.</p>
        <Command command="/agy" />
      </details>}
    </>
  );
}

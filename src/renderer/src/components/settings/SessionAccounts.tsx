import React, { useEffect, useState } from "react";
import type { AntigravityAccount } from "@shared/antigravity-account";
import type { PiSubscriptionProfileConnection } from "@shared/types";
import { piSessionAccountAvailable } from "@shared/pi-session-account";
import { usePreferences } from "../../preferences/usePreferences";
import { antigravityInstallCommand } from "../../workers/launch-commands";
import { SelectRow, SettingRow } from "./SettingsPrimitives";
import type { CustomSelectOption } from "./CustomSelect";

function AntigravityRow() {
  const [account, setAccount] = useState<AntigravityAccount>();
  const [epoch, setEpoch] = useState(0);
  useEffect(() => {
    let current = true;
    setAccount(undefined);
    void window.spark.antigravity.account().then(
      (value) => { if (current) setAccount(value); },
      () => { if (current) setAccount({ state: "unknown" }); },
    );
    return () => { current = false; };
  }, [epoch]);

  const signedIn = account?.state === "signed-in";
  const groups = signedIn ? [...new Set(account.quotas.map((q) => q.group))] : [];
  const help = !account ? "Checking the Google login on this computer…"
    : signedIn ? account.email ?? "Signed in with Google"
    : account.state === "missing" ? "Install the Antigravity CLI, then sign in."
    : account.state === "signed-out" ? "Sign in with Google in a terminal, then refresh."
    : "Studio couldn’t check this login. Try agy login --status in a terminal.";
  const command = account?.state === "missing"
    ? antigravityInstallCommand(/Win/i.test(navigator.platform) ? "win32" : navigator.platform)
    : signedIn ? "agy logout" : "agy login";

  return (
    <SettingRow title="Antigravity" desc={help} control={
      <button type="button" className="spark-btn" disabled={!account} onClick={() => setEpoch((v) => v + 1)}>
        Refresh
      </button>
    }>
      {signedIn && !groups.length && <div className="st-row__desc">Usage unavailable. Refresh to check again.</div>}
      {groups.map((group) => (
        <div key={group} className="st-row__desc">
          {group} · {signedIn && account.quotas.filter((q) => q.group === group).map((q, i) => (
            <React.Fragment key={q.window + i}>{i > 0 && " · "}
              <span title={q.resetAt ? "Resets " + new Date(q.resetAt).toLocaleString() : undefined}>
                {q.window === "weekly" ? "Weekly" : "5h"} remaining {q.remaining > 0 && q.remaining < .01 ? "<1" : Math.floor(q.remaining * 100 + 1e-8)}%
              </span>
            </React.Fragment>
          ))}
        </div>
      ))}
      {account && <div className="st-row__desc">
        {signedIn ? "To change accounts, run " : "Run "}
        <code className="spark-mono" style={{ userSelect: "all" }}>{command}</code>
        {signedIn && <> then <code className="spark-mono">agy login</code> in Terminal.</>}
      </div>}
    </SettingRow>
  );
}

export function SessionAccounts({ profiles }: { profiles?: PiSubscriptionProfileConnection[] }) {
  const { preferences, setPreference, hydrated } = usePreferences();
  const id = preferences.piSessionProfileId ?? "";
  const windows = /Win/i.test(navigator.platform);
  const options: CustomSelectOption[] = [{ value: "", label: "Pi settings and providers" }];
  for (const profile of profiles ?? []) {
    if (windows || !piSessionAccountAvailable(profile)) continue;
    options.push({ value: profile.id, label: profile.email || profile.label,
      group: profile.provider === "xai" ? "SuperGrok / X Premium" : "ChatGPT" });
  }
  const stale = id && !options.some((option) => option.value === id);
  if (stale) options.push({ value: id, label: "Account unavailable" });
  return (
    <>
      <AntigravityRow />
      <SelectRow title="Pi session account" setting="piSessionProfileId" width={245}
        disabled={!hydrated || (!id && (!profiles || windows))} options={options} value={id}
        onChange={(value) => void setPreference("piSessionProfileId", value)}
        desc={windows ? "Studio subscriptions for Pi require a local macOS or Linux shell. Use Pi’s own logins on Windows."
          : stale ? "Reconnect this account or choose another before starting Pi."
          : id ? "New Pi sessions use a temporary login. Reopen after expiry. Choose Pi settings and providers for custom models."
          : "Use Pi’s own logins and custom models, or select a connected ChatGPT or SuperGrok subscription."} />
    </>
  );
}

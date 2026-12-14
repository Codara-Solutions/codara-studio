import { useEffect, useRef, useState } from "react";
import type { PiGoogleAction, PiGoogleState } from "@shared/pi-google";
import { ActionButton, ActiveBadge } from "../AccountCardPrimitives";
import { InlineMessage, SettingRow, SettingsSection } from "./SettingsPrimitives";

export function PiGoogle() {
  const [state, setState] = useState<PiGoogleState>();
  const [busy, setBusy] = useState<PiGoogleAction["kind"]>();
  const [label, setLabel] = useState("");
  const [notice, setNotice] = useState("");
  const serial = useRef(0);

  async function run(action: PiGoogleAction) {
    const request = ++serial.current;
    setBusy(action.kind);
    setNotice("");
    try {
      const next = await window.spark.piProviders.google(action);
      if (request !== serial.current) return;
      setState(next);
      if (next.error) return;
      if (action.kind === "login") setLabel("");
      if (action.kind === "reconnect") setNotice("Pi reconnected to Google.");
    } catch {
      if (request === serial.current) setState({ available: false, profiles: [], error: "Couldn’t load Pi’s Google profiles. Try refreshing." });
    } finally {
      if (request === serial.current) setBusy(undefined);
    }
  }

  const reload = () => void run({ kind: "list" });
  useEffect(reload, []);
  const signingIn = busy === "login" || busy === "reconnect" || busy === "cancel" || state?.signingIn;
  const disabled = !!busy || !!signingIn;

  return (
    <SettingsSection
      title="Google AI Ultra in Pi"
      description="Antigravity and Pi use separate Google sign-ins. Connect an eligible Google AI Ultra account here for Gemini in Pi. Reconnect after 7 days."
      actions={<ActionButton quiet onClick={reload} disabled={!!busy}>Refresh</ActionButton>}
    >
      {state?.error && <InlineMessage role="alert" tone="danger">{state.error}</InlineMessage>}
      {notice && <InlineMessage role="status" tone="ok">{notice}</InlineMessage>}
      {!state && <div className="st-loading">Checking Pi…</div>}
      {state && !state.available && !state.error &&
        <InlineMessage tone="muted">Studio needs an installed Pi 1.9 or later for Google AI Ultra. You can also use <code>/login</code> in Pi.</InlineMessage>}
      {state?.available && <>
        <SettingRow stacked htmlFor="pi-google-profile" title={<span>Profile name</span>}
          desc="Pi opens Google in your browser. Studio saves and selects this profile on this computer. Google’s Unpaid Services terms apply. Google may log and review prompts and responses."
        >
          <div className="st-acct__actions" style={{ flexWrap: "wrap" }}>
            <input id="pi-google-profile" className="spark-input" style={{ minWidth: 0, flex: 1 }}
              maxLength={64} placeholder="Work or Personal" value={label} disabled={disabled}
              onChange={(event) => setLabel(event.currentTarget.value)} />
            <ActionButton disabled={disabled || !label.trim()} onClick={() => void run({ kind: "login", label: label.trim() })}>
              Sign in with Google
            </ActionButton>
          </div>
        </SettingRow>
        {signingIn && <InlineMessage tone="info" role="status"
          action={<ActionButton disabled={busy === "cancel"} onClick={() => void run({ kind: "cancel" })}>Cancel</ActionButton>}>
          Finish signing in to Pi in your browser.
        </InlineMessage>}
      </>}
      {state?.profiles.map(({ id, label }) => (
        <SettingRow key={id} title={<span style={{ overflowWrap: "anywhere" }}>{label}</span>}
          control={<>
            {id === state.active && <ActiveBadge label="Active" />}
            <ActionButton quiet disabled={disabled || !state.available} onClick={() => void run({ kind: "reconnect", id })}>
              Reconnect
            </ActionButton>
            {id !== state.active && <ActionButton disabled={disabled || !state.available}
              onClick={() => void run({ kind: "use", id })}>Use</ActionButton>}
          </>}
        />
      ))}
      {state?.active && <div className="st-card__pad">
        <ActionButton quiet disabled={disabled} onClick={() => void run({ kind: "use", id: null })}>Use Pi’s own login</ActionButton>
      </div>}
    </SettingsSection>
  );
}

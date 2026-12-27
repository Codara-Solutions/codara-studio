import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { PiGoogleAction, PiGoogleState } from "@shared/pi-google";
import { ActionButton, ActiveBadge } from "../AccountCardPrimitives";
import { usePreferences } from "../../preferences/usePreferences";
import { InlineMessage, SettingRow, SettingsSection } from "./SettingsPrimitives";

export function PiGoogle({ request, onConnected, onReadFailed, onCount, onClose, first, visible }: {
  visible: boolean;
  onCount: (count: number) => void;
  request: number;
  onConnected: (connected: boolean) => void;
  onReadFailed: (failed: boolean) => void;
  onClose: () => void;
  /** Shown inside the first-account list, which needs a way back. */
  first: boolean;
}) {
  const { preferences, setPreference, hydrated } = usePreferences();
  const [removeId, setRemoveId] = useState<string>();
  const [adding, setAdding] = useState(false);
  const section = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const [state, setState] = useState<PiGoogleState>();
  const [busy, setBusy] = useState<PiGoogleAction["kind"]>();
  const [label, setLabel] = useState("");
  const [notice, setNotice] = useState("");
  const serial = useRef(0);

  async function run(action: PiGoogleAction) {
    const request = ++serial.current;
    setBusy(action.kind);
    setRemoveId(undefined);
    setNotice("");
    try {
      const next = await window.spark.piProviders.google(action);
      if (request !== serial.current) return;
      setState(next);
      // An empty error response must not make saved profiles look deleted.
      // A first sign-in error stays with its form.
      if (!next.error || next.profiles.length) onReadFailed(false);
      else if (action.kind === "list" || state?.profiles.length) onReadFailed(true);
      if (next.error) return;
      if (action.kind === "login") {
        setLabel("");
        setAdding(false);
        onClose();
        setNotice(preferences.piSessionProfileId ? "Saved the Google profile." : "Connected. Reopen Pi to see Gemini in /model.");
      }
      if (action.kind === "remove") setNotice("Removed the Pi profile from this computer.");
      if (action.kind === "reconnect") setNotice("Pi reconnected to Google.");
    } catch {
      if (request !== serial.current) return;
      setState({ available: false, profiles: [], error: "Couldn’t load Pi’s Google profiles. Try refreshing." });
      onReadFailed(true);
    } finally {
      if (request === serial.current) setBusy(undefined);
    }
  }

  const reload = () => void run({ kind: "list" });
  useEffect(reload, []);
  const signingIn = busy === "login" || busy === "reconnect" || busy === "cancel" || state?.signingIn;
  const disabled = !!busy || !!signingIn;
  useLayoutEffect(() => {
    // A form opened on the full page owns that page until it finishes.
    // A request from the first-account list already owns its inline panel.
    if (!state) return;
    onCount(state.profiles.length);
    onConnected(state.profiles.length > 0 || !!state.signingIn || (!request && (adding || !!signingIn)));
  }, [state, onConnected, onCount, request, adding, signingIn]);
  const removing = state?.profiles.find(p => p.id === removeId);
  const close = () => {
    setAdding(false);
    setLabel("");
    onClose();
  };
  const open = () => {
    setNotice("");
    setRemoveId(undefined);
    setAdding(true);
    const target = input.current ?? section.current;
    target?.focus({ preventScroll: true });
    target?.scrollIntoView({ block: "nearest" });
  };
  useEffect(() => {
    if (request) open();
  }, [request]);
  useEffect(() => {
    if (adding && state?.available) input.current?.focus();
  }, [adding, state?.available]);

  // Keep the profile read mounted so an existing Pi login is never hidden.
  if (!visible) return null;
  if (first && !request && !adding && !signingIn) return null;
  return (
    <div ref={section} tabIndex={-1} className="st-pi-google" data-setting-anchor="Add account">
      <SettingsSection
        title="Google AI Ultra in Pi"
        description="Gemini in Pi needs its own Google sign-in. Reconnect every 7 days."
        actions={state?.available && !adding
          ? <ActionButton onClick={open} disabled={disabled}>Add profile</ActionButton>
          : <ActionButton quiet onClick={reload} disabled={!!busy}>Refresh profiles</ActionButton>}
      >
        {state?.error && <InlineMessage role="alert" tone="danger">{state.error}</InlineMessage>}
        {notice && <InlineMessage role="status" tone="ok">{notice}</InlineMessage>}
        {!state && <div className="st-loading">Checking Pi…</div>}
        {state && !state.available && !state.error &&
          <InlineMessage tone="muted">Studio needs an installed Pi 1.9 or later for Google AI Ultra. You can also use <code>/login</code> in Pi.</InlineMessage>}
        {hydrated && preferences.piSessionProfileId && <InlineMessage tone="info"
          action={<ActionButton onClick={() => void setPreference("piSessionProfileId", "")}>Follow Studio</ActionButton>}>
          Pi is using a different account setting. Choose Follow Studio to use these profiles.
        </InlineMessage>}
        {state?.available && (adding || signingIn) && <>
          <SettingRow stacked htmlFor="pi-google-profile" title={<span>Profile name</span>}
            desc="Pi opens Google in your browser. Studio saves and selects this profile on this computer. Google’s Unpaid Services terms apply. Google may log and review prompts and responses."
          >
            <div className="st-acct__actions" style={{ flexWrap: "wrap" }}>
              <input ref={input} id="pi-google-profile" className="spark-input" style={{ minWidth: 100, flex: 1 }}
                maxLength={64} placeholder="Work or Personal" value={label} disabled={disabled}
                onChange={(event) => setLabel(event.currentTarget.value)} />
              {!signingIn && <ActionButton quiet onClick={close}>Cancel</ActionButton>}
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
        {state?.profiles.slice().sort((a, b) => Number(b.id === state.active) - Number(a.id === state.active)).map(({ id, label }) => (
          <SettingRow key={id} title={<span style={{ overflowWrap: "anywhere" }}>{label}</span>}
            control={<>
              {id === state.active && <ActiveBadge label={preferences.piSessionProfileId ? "Selected" : "Active"} />}
              <ActionButton quiet disabled={disabled || !state.available} onClick={() => void run({ kind: "reconnect", id })}>
                Reconnect
              </ActionButton>
              {id !== state.active && <ActionButton disabled={disabled || !state.available}
                onClick={() => void run({ kind: "use", id })}>Switch</ActionButton>}
              <ActionButton quiet disabled={disabled} onClick={() => { setNotice(""); setRemoveId(id); }}>Remove</ActionButton>
            </>}
          >
            {removing?.id === id && <div role="group" aria-label="Remove Pi profile" className="st-acct-confirm">
              <span>Remove {label} and its saved Pi sign-in from this computer?
                {state.active === id && " Pi will fall back to its own login."} Antigravity stays unchanged.</span>
              <div className="st-acct-confirm__buttons">
                <ActionButton onClick={() => setRemoveId(undefined)}>Cancel</ActionButton>
                <ActionButton disabled={disabled} onClick={() => void run({ kind: "remove", id })}>Remove profile</ActionButton>
              </div>
            </div>}
          </SettingRow>
        ))}
        {state?.active && <div className="st-card__pad">
          <ActionButton quiet disabled={disabled} onClick={() => void run({ kind: "use", id: null })}>Use Pi’s own login</ActionButton>
        </div>}
      </SettingsSection>
      {first && !signingIn && (!state?.available || !adding) && <ActionButton onClick={close}>Back</ActionButton>}
    </div>
  );
}

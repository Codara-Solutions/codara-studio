import React, { useEffect, useState } from "react";
import type { PendingRelay, RelayDecision, RelayOutcome } from "@shared/session-relay";

// A message a caller outside the session asked to send (session.relay), as
// shown in the prompt and the bell: who asks, the target, the reason and
// the exact text, with Send and Dismiss. The text is untrusted and only ever
// rendered as a React text node, never as markup or a link.

export interface RelayRowState {
  pending: PendingRelay | null;
  outcome: RelayOutcome | null;
}

export const RELAY_OUTCOME_LABEL: Record<RelayOutcome, string> = {
  sent: "Sent",
  dismissed: "Dismissed",
  expired: "Expired",
  undeliverable: "Not sent",
  answered: "Answered",
};

const EMPTY: RelayRowState = { pending: null, outcome: null };

const OPEN_EVENT = "codara:open-notification-center";

/** A relay's native notification opens the center, where its card is. */
export function openNotificationCenter(): void {
  window.dispatchEvent(new Event(OPEN_EVENT));
}

export function onOpenNotificationCenter(listener: () => void): () => void {
  window.addEventListener(OPEN_EVENT, listener);
  return () => window.removeEventListener(OPEN_EVENT, listener);
}

// Relays live in main's memory, so a row from before this launch whose relay
// main no longer knows can never be sent: it reads as expired.
const LAUNCHED_AT = performance.timeOrigin;

/** Pending relays and recent outcomes, by relay id; refreshed when main says so. */
export function useSessionRelays() {
  const [list, setList] = useState<{ pending: Map<string, PendingRelay>; outcomes: Record<string, RelayOutcome> }>(
    () => ({ pending: new Map(), outcomes: {} }),
  );
  useEffect(() => {
    const api = window.spark.sessionRelay;
    let alive = true;
    let sequence = 0;
    let expiry: number | undefined;
    const load = () => {
      const request = ++sequence;
      void api.list().then((next) => {
        // A slow earlier snapshot cannot bring back a request just answered.
        if (!alive || request !== sequence) return;
        const now = Date.now();
        const live = next.pending.filter((relay) => relay.expiresAt > now);
        setList({ pending: new Map(live.map((relay) => [relay.id, relay])), outcomes: next.outcomes });
        window.clearTimeout(expiry);
        if (live.length) {
          const first = Math.min(...live.map((relay) => relay.expiresAt));
          expiry = window.setTimeout(load, first - now);
        }
      }, () => undefined);
    };
    const off = api.onChanged(load);
    load();
    return () => {
      alive = false;
      window.clearTimeout(expiry);
      off();
    };
  }, []);
  const relayOf = (relayId: string | null, createdAt: number): RelayRowState => {
    if (!relayId) return EMPTY;
    const pending = list.pending.get(relayId) ?? null;
    if (pending) return { pending, outcome: null };
    return { pending, outcome: list.outcomes[relayId] ?? (createdAt < LAUNCHED_AT ? "expired" : null) };
  };
  return { relayOf, pending: list.pending };
}

// The floating card appears unprompted over whatever the user is clicking, and
// a caller outside Codara picks the moment: a click already on its way must
// not send it. Each request mounts its own card, so each one waits again.
const FLOATING_SEND_DELAY_MS = 700;

export function RelayApproval({ relay, onLater }: { relay: PendingRelay; onLater?: () => void }): React.ReactElement {
  const [busy, setBusy] = useState<RelayDecision | null>(null);
  const [error, setError] = useState<string | null>(null);
  const floating = onLater !== undefined;
  const [sendReady, setSendReady] = useState(!floating);
  useEffect(() => {
    if (!floating) return;
    const timer = window.setTimeout(() => setSendReady(true), FLOATING_SEND_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [floating]);
  const decide = async (decision: RelayDecision) => {
    setBusy(decision);
    setError(null);
    try {
      const reply = await window.spark.sessionRelay.decide(relay.id, decision);
      if (!reply.ok) setError(reply.error);
    } catch {
      setError("Codara could not reach the session. Nothing was sent.");
    } finally {
      setBusy(null);
    }
  };
  return (
    <div className="nc-answer nc-relay" data-relay-id={relay.id}>
      <div className="nc-relay-who">
        From <strong>{relay.sender}</strong> to <strong>“{relay.target.title}”</strong> in {relay.target.workspace}
      </div>
      <div className="nc-relay-reason nc-relay-via">Asked from {relay.caller.label}</div>
      {relay.reason && <div className="nc-relay-reason">Reason: {relay.reason}</div>}
      <pre className="nc-relay-text" aria-label="Message text" tabIndex={0}>
        {relay.text}
      </pre>
      <div className="nc-relay-note">Nothing sent yet. Send submits this as your next prompt.</div>
      <div className="nc-options" role="group" aria-label="Approve this message">
        {onLater && (
          <button type="button" className="nc-btn" title="Keep this request in Notifications" disabled={busy !== null} onClick={onLater}>
            Later
          </button>
        )}
        <button type="button" className={onLater ? "spark-btn" : "nc-option"} disabled={busy !== null} onClick={() => void decide("dismiss")}>
          Dismiss
        </button>
        <button
          type="button"
          className={onLater ? "spark-btn is-primary" : "nc-option"}
          data-recommended="true"
          disabled={busy !== null || !sendReady}
          onClick={(event) => {
            // A pointer click on this button only: Enter on a focused button
            // fires click with detail 0, and script-made clicks are untrusted.
            if (!event.nativeEvent.isTrusted || event.detail === 0) {
              setError("Click Send with the mouse to send it.");
              return;
            }
            // A second click can land on the next request in the same spot.
            if (event.detail > 1) {
              setError("Double-click ignored. Click Send once to confirm.");
              return;
            }
            void decide("send");
          }}
        >
          {busy === "send" ? "Sending..." : "Send"}
        </button>
      </div>
      {error && (
        <div className="nc-answer-error" role="alert">
          {error}
        </div>
      )}
    </div>
  );
}

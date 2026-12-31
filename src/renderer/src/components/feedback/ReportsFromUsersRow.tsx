import React, { useEffect, useState } from "react";
import type { MaintainerState } from "@shared/feedback";
import { SettingRow } from "../settings/SettingsPrimitives";

// Settings, About, Feedback: a maintainer of Codara Studio signs in with
// GitHub to read what users report. Main runs the sign-in and keeps the
// session; this row only learns its state.

export default function ReportsFromUsersRow({
  state,
  refresh,
  onOpenReports,
}: {
  state: MaintainerState | null;
  refresh: () => Promise<MaintainerState>;
  onOpenReports: () => void;
}): React.ReactElement {
  const [waiting, setWaiting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const signIn = async (): Promise<void> => {
    setError(null);
    setWaiting(true);
    try {
      const result = await window.spark.feedback.maintainerSignIn();
      if (!result.ok) setError(result.message);
      await refresh();
    } finally {
      setWaiting(false);
    }
  };

  // A sign-in started before Settings was closed: wait for that one.
  const signingIn = state?.signingIn === true;
  useEffect(() => {
    if (signingIn && !waiting) void signIn();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [signingIn]);

  const signOut = async (): Promise<void> => {
    setError(null);
    await window.spark.feedback.maintainerSignOut();
    await refresh();
  };

  const desc = error
    ? <span role="alert" className="st-text-danger">{error}</span>
    : waiting
      ? "Finish signing in in your browser."
      : state?.signedIn
        ? "Signed in with GitHub."
        : state && !state.canSave
          ? "This system has no keyring to encrypt a sign-in, so it cannot be kept here."
          : "For people who can merge into Codara Studio: read what users report.";

  return (
    <SettingRow
      title="Reports from users"
      desc={desc}
      control={
        <span className="st-input-group">
          {waiting ? (
            <button type="button" className="spark-btn" onClick={() => void window.spark.feedback.maintainerCancel()}>
              Cancel
            </button>
          ) : state?.signedIn ? (
            <>
              <button type="button" className="spark-btn" onClick={onOpenReports}>
                Open reports
              </button>
              <button type="button" className="spark-btn" onClick={() => void signOut()}>
                Sign out
              </button>
            </>
          ) : (
            <button type="button" className="spark-btn" disabled={!state?.canSave} onClick={() => void signIn()}>
              Sign in with GitHub
            </button>
          )}
        </span>
      }
    />
  );
}

import type { Workspace } from "@shared/types";
import {
  describeRunStatus,
  statusToneColor,
  type AwayDigest,
} from "./chat/timeline";

// One dismissible card surfaced on focus-after-away (see the focus/blur effect
// in App). Lists every run that needs a reply (click jumps to it, switching
// workspace if needed) and rolls finished-unseen / still-working runs into a
// summary line. The done-unseen runs were already acknowledged via markRunSeen
// when this card was built, so the card is purely informational for them.
export function AwayDigestCard({
  digest,
  workspaces,
  onSelectRun,
  onDismiss,
}: {
  digest: AwayDigest;
  workspaces: Workspace[];
  onSelectRun: (runId: string, workspaceId?: string) => void;
  onDismiss: () => void;
}) {
  const workspaceName = (workspaceId: string): string =>
    workspaces.find((w) => w.id === workspaceId)?.name ?? "workspace";

  const summaryBits: string[] = [];
  if (digest.doneUnseen.length > 0) {
    summaryBits.push(`${digest.doneUnseen.length} finished`);
  }
  if (digest.working.length > 0) {
    summaryBits.push(`${digest.working.length} still working`);
  }

  return (
    <div
      className="spark-fade-in"
      style={{
        position: "fixed",
        top: 48,
        // Sit to the left of the toast column (which pins to right:16) so a
        // needs-you toast and this digest don't overlap when both are up.
        right: 16,
        zIndex: 1001,
        width: "min(360px, calc(100vw - 32px))",
      }}
    >
      <div
        className="spark-toast edge-mark"
        role="status"
        style={{
          position: "relative",
          display: "flex",
          flexDirection: "column",
          gap: 10,
          padding: "12px 14px",
          borderRadius: "var(--radius-surface, 7px)",
          fontFamily: "var(--font-sans)",
        }}
      >
        <div style={{ display: "flex", alignItems: "flex-start", gap: 8 }}>
          <div style={{ flex: 1, minWidth: 0 }}>
            <div
              style={{
                fontSize: 12,
                fontWeight: 700,
                color: "var(--ink)",
                letterSpacing: "0.02em",
              }}
            >
              While you were away
            </div>
            {summaryBits.length > 0 && (
              <div
                style={{
                  fontSize: 12,
                  color: "var(--ink-dim, var(--muted))",
                  lineHeight: 1.4,
                  marginTop: 2,
                }}
              >
                {summaryBits.join(" · ")}
              </div>
            )}
          </div>
          <button
            type="button"
            aria-label="Dismiss digest"
            onClick={onDismiss}
            style={{
              appearance: "none",
              background: "transparent",
              border: "none",
              color: "var(--muted)",
              cursor: "default",
              fontSize: 16,
              lineHeight: 1,
              padding: 4,
              marginTop: -2,
              marginRight: -4,
              borderRadius: 5,
            }}
            onMouseEnter={(e) => {
              e.currentTarget.style.background = "var(--hover)";
              e.currentTarget.style.color = "var(--ink)";
            }}
            onMouseLeave={(e) => {
              e.currentTarget.style.background = "transparent";
              e.currentTarget.style.color = "var(--muted)";
            }}
          >
            ×
          </button>
        </div>

        {digest.needsYou.length > 0 && (
          <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
            <div
              style={{
                fontSize: 10,
                fontWeight: 700,
                textTransform: "uppercase",
                letterSpacing: "0.06em",
                color: "var(--muted)",
              }}
            >
              Needs you
            </div>
            {digest.needsYou.map((run) => (
              <button
                key={run.id}
                type="button"
                onClick={() => onSelectRun(run.id, run.workspaceId)}
                style={{
                  appearance: "none",
                  textAlign: "left",
                  display: "flex",
                  alignItems: "center",
                  gap: 8,
                  padding: "6px 8px",
                  borderRadius: 6,
                  border: "1px solid transparent",
                  background: "transparent",
                  cursor: "pointer",
                  color: "var(--ink)",
                }}
                onMouseEnter={(e) => {
                  e.currentTarget.style.background = "var(--hover)";
                }}
                onMouseLeave={(e) => {
                  e.currentTarget.style.background = "transparent";
                }}
              >
                <span
                  aria-hidden
                  style={{
                    width: 8,
                    height: 8,
                    borderRadius: 999,
                    flex: "0 0 8px",
                    background: statusToneColor(describeRunStatus(run).tone),
                  }}
                />
                <span style={{ flex: 1, minWidth: 0 }}>
                  <span
                    style={{
                      display: "block",
                      fontSize: 12,
                      fontWeight: 600,
                      whiteSpace: "nowrap",
                      overflow: "hidden",
                      textOverflow: "ellipsis",
                    }}
                  >
                    {run.title || "Untitled run"}
                  </span>
                  <span
                    style={{
                      display: "block",
                      fontSize: 11,
                      color: "var(--muted)",
                      whiteSpace: "nowrap",
                      overflow: "hidden",
                      textOverflow: "ellipsis",
                    }}
                  >
                    {workspaceName(run.workspaceId)}
                  </span>
                </span>
              </button>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

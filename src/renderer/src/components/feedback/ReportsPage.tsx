import React, { useCallback, useEffect, useRef, useState } from "react";
import {
  FEEDBACK_KIND_LABELS,
  PROBLEM_REPORT_PREFIX,
  groupReports,
  isProblemReport,
  type FeedbackStatus,
  type MaintainerFailure,
  type MaintainerReport,
} from "@shared/feedback";
import { EmptyState, InlineMessage, Segmented, SettingsCard } from "../settings/SettingsPrimitives";
import "./reports.css";

// Settings, Reports: what users sent, for a signed-in maintainer. Every string
// of a report is a stranger's: it is only ever drawn as text (no links,
// Markdown or HTML) and nothing here hands it to an agent.

const SYSTEMS: Record<string, string> = { linux: "Linux", darwin: "macOS", win32: "Windows" };

function systemName(platform: string): string {
  return SYSTEMS[platform.split("-")[0] ?? ""] ?? platform;
}

function day(iso: string): string {
  const date = new Date(iso);
  return Number.isNaN(date.getTime())
    ? ""
    : date.toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" });
}

function Report({
  group,
  busy,
  onDone,
}: {
  group: MaintainerReport[];
  busy: boolean;
  onDone: (ids: string[]) => void;
}): React.ReactElement {
  const [open, setOpen] = useState(false);
  const last = group[0]!;
  const [first = "", ...rest] = last.message.split(/\r?\n/);
  const problem = isProblemReport(last);
  const title = problem && rest.join(" ").trim() ? rest.join(" ").trim() : first;
  const meta = [
    problem ? first.slice(PROBLEM_REPORT_PREFIX.length) : FEEDBACK_KIND_LABELS[last.kind],
    group.length > 1 ? `${group.length} reports` : null,
    `Studio ${last.appVersion}`,
    systemName(last.platform),
    day(last.createdAt),
  ].filter(Boolean);
  return (
    <li className="rp-report">
      <div className="rp-report__head">
        <button type="button" className="rp-report__summary" aria-expanded={open} onClick={() => setOpen((value) => !value)}>
          <span className="rp-report__title">{title}</span>
          <span className="rp-report__meta">{meta.join(" · ")}</span>
        </button>
        {last.status === "open" ? (
          <button type="button" className="spark-btn" disabled={busy} onClick={() => onDone(group.map((report) => report.id))}>
            Mark done
          </button>
        ) : null}
      </div>
      {open ? (
        <div className="rp-report__body">
          <p className="rp-report__text">{last.message}</p>
          {last.contact ? <p className="rp-report__contact">Reply to {last.contact}</p> : null}
        </div>
      ) : null}
    </li>
  );
}

export default function ReportsPage({
  onSessionLost,
  onOpenAbout,
}: {
  onSessionLost: () => Promise<unknown>;
  onOpenAbout: () => void;
}): React.ReactElement {
  const [status, setStatus] = useState<FeedbackStatus>("open");
  const [items, setItems] = useState<MaintainerReport[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [marking, setMarking] = useState(false);
  const [failure, setFailure] = useState<MaintainerFailure | null>(null);
  // Answers for a list the person has since left are dropped.
  const listing = useRef(0);

  const lost = useCallback(
    (next: MaintainerFailure) => {
      setFailure(next);
      if (next.problem !== "signed_out" && next.problem !== "no_access") return;
      setItems([]);
      setCursor(null);
      void onSessionLost();
    },
    [onSessionLost],
  );

  const load = useCallback(
    async (next: FeedbackStatus, from: string | null) => {
      const ticket = from ? listing.current : ++listing.current;
      setLoading(true);
      setFailure(null);
      if (!from) {
        setItems([]);
        setCursor(null);
      }
      const page = await window.spark.feedback
        .maintainerReports({ status: next, cursor: from })
        .catch((): MaintainerFailure => ({ ok: false, problem: "unavailable", message: "Studio could not load the reports. Try again." }));
      if (ticket !== listing.current) return;
      setLoading(false);
      if (!page.ok) return lost(page);
      setItems((current) => (from ? [...current, ...page.items] : page.items));
      setCursor(page.nextCursor);
    },
    [lost],
  );

  useEffect(() => {
    void load(status, null);
  }, [load, status]);

  // Marking a whole page done can leave nothing to show while more remain.
  const more = items.length === 0 && cursor !== null && !failure;
  useEffect(() => {
    if (more && !loading) void load(status, cursor);
  }, [more, loading, cursor, load, status]);

  const markDone = async (ids: string[]): Promise<void> => {
    setMarking(true);
    setFailure(null);
    try {
      const result = await window.spark.feedback.maintainerDone(ids);
      const gone = new Set(result.done);
      setItems((current) => current.filter((report) => !gone.has(report.id)));
      if (result.failure) lost(result.failure);
    } finally {
      setMarking(false);
    }
  };

  const ended = failure?.problem === "signed_out" || failure?.problem === "no_access";
  if (ended) {
    return (
      <SettingsCard>
        <EmptyState
          title={failure.problem === "no_access" ? "You no longer have access" : "Not signed in"}
          body={failure.message}
          action={
            <button type="button" className="spark-btn" onClick={onOpenAbout}>
              Open About
            </button>
          }
        />
      </SettingsCard>
    );
  }

  const groups = groupReports(items);
  const retry = (
    <button type="button" className="spark-btn" onClick={() => void load(status, items.length ? cursor : null)}>
      Try again
    </button>
  );
  return (
    <div className="rp-page">
      <div className="rp-toolbar">
        <Segmented
          ariaLabel="Which reports"
          value={status}
          onChange={setStatus}
          options={[
            { value: "open", label: "Open" },
            { value: "done", label: "Done" },
          ]}
        />
        <button type="button" className="spark-btn" disabled={loading} onClick={() => void load(status, null)}>
          Refresh
        </button>
      </div>
      {failure && items.length > 0 ? (
        <InlineMessage tone="danger" role="alert">
          {failure.message}
        </InlineMessage>
      ) : null}
      {groups.length > 0 ? (
        <ul className="rp-list">
          {groups.map((group) => (
            <Report key={group[0]!.id} group={group} busy={marking} onDone={(ids) => void markDone(ids)} />
          ))}
        </ul>
      ) : loading || more ? (
        <SettingsCard>
          <div className="st-loading" role="status">Loading reports…</div>
        </SettingsCard>
      ) : failure ? (
        <SettingsCard>
          <EmptyState
            title={failure.problem === "offline" ? "You are offline" : "Reports are not available"}
            body={failure.message}
            action={retry}
          />
        </SettingsCard>
      ) : (
        <SettingsCard>
          <EmptyState
            title={status === "open" ? "No open reports" : "Nothing marked done yet"}
            body={status === "open" ? "New reports from users show up here." : "Reports you mark done move here."}
          />
        </SettingsCard>
      )}
      {cursor ? (
        <button type="button" className="spark-btn rp-more" disabled={loading} onClick={() => void load(status, cursor)}>
          {loading ? "Loading…" : "Load more"}
        </button>
      ) : null}
    </div>
  );
}

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  applyCatchUpGotIt,
  newerCatchUpCount,
  unseenQuestionCount,
  type CatchUpPane,
  type CatchUpSeen,
} from "@shared/catch-up";
import { formatAgentSpan } from "@shared/agent-board";
import { SectionHeader } from "../../panels/SectionHeader";
import { getAgentBoardSources } from "../agent-board/agentBoardSources";
import "./catch-up.css";

// The Catch-up panel under the Explorer's file tree (DESIGN.md, "Catch-up
// panel"): for the agent panes of the workspace in view, what they asked
// that is still open, what they finished since Got it, and what still runs.
// Main sends a new list only when a turn ends or Got it is pressed; while
// the pointer or the keyboard is in the panel the list on screen holds, and
// what came after waits behind one "N newer · show" line.

const COLLAPSED_KEY = "codara.catchUp.collapsed";

function readCollapsed(): boolean {
  try {
    return window.localStorage.getItem(COLLAPSED_KEY) === "1";
  } catch {
    return false;
  }
}

function ago(at: number, now: number): string {
  const span = formatAgentSpan(now - at);
  return span === "<1m" ? "just now" : `${span} ago`;
}

interface Row {
  key: string;
  pane: CatchUpPane;
  text: string;
  meta: string;
  seen?: boolean;
}

function seenOf(panes: readonly CatchUpPane[]): CatchUpSeen[] {
  return panes.map((pane) => ({
    paneId: pane.paneId,
    questions: pane.questions.map((question) => question.key),
    finished: pane.finished.map((item) => item.key),
  }));
}

export default function CatchUpPanel({ workspaceId }: { workspaceId: string }) {
  const [collapsed, setCollapsed] = useState(readCollapsed);
  const [latest, setLatest] = useState<CatchUpPane[]>([]);
  const [shown, setShown] = useState<CatchUpPane[]>([]);
  const [pointerIn, setPointerIn] = useState(false);
  const [focusIn, setFocusIn] = useState(false);
  const held = pointerIn || focusIn;
  const heldRef = useRef(held);
  heldRef.current = held;

  useEffect(() => {
    let alive = true;
    const read = (first: boolean) =>
      void window.spark.catchUp.list(workspaceId).then((panes) => {
        if (!alive) return;
        setLatest(panes);
        if (first || !heldRef.current) setShown(panes);
      });
    read(true);
    const off = window.spark.catchUp.onChanged((changed) => {
      if (changed === workspaceId) read(false);
    });
    return () => {
      alive = false;
      off();
    };
  }, [workspaceId]);

  useEffect(() => {
    if (!held) setShown(latest);
  }, [held, latest]);

  const newer = held ? newerCatchUpCount(shown, latest) : 0;
  const unseen = unseenQuestionCount(shown);

  const gotIt = useCallback(() => {
    const seen = seenOf(shown);
    const at = Date.now();
    setShown((current) => current.map((pane) => applyCatchUpGotIt(pane, seen.find((entry) => entry.paneId === pane.paneId) ?? { paneId: pane.paneId, questions: [], finished: [] }, at)));
    void window.spark.catchUp.gotIt(workspaceId, seen).then(setLatest);
  }, [shown, workspaceId]);

  const toggle = () => {
    setCollapsed((current) => {
      try {
        window.localStorage.setItem(COLLAPSED_KEY, current ? "0" : "1");
      } catch {
        /* the fold is best-effort */
      }
      return !current;
    });
  };

  const now = Date.now();
  const groups = useMemo(() => {
    const needs: Row[] = [];
    const finished: Row[] = [];
    const running: Row[] = [];
    for (const pane of shown) {
      const name = pane.title || "Agent";
      for (const question of pane.questions) {
        const when =
          question.asked > 1
            ? `asked ${question.asked} times since ${ago(question.firstAt, now)}`
            : ago(question.lastAt, now);
        needs.push({ key: `${pane.paneId}:q:${question.key}`, pane, text: question.text, meta: `${name} · ${when}`, seen: question.seenAt !== null });
      }
      for (const item of pane.finished) {
        finished.push({ key: `${pane.paneId}:f:${item.key}`, pane, text: item.text, meta: `${name} · ${ago(item.at, now)}` });
      }
      for (const item of pane.running) {
        running.push({ key: `${pane.paneId}:r:${item.key}`, pane, text: item.text, meta: name });
      }
    }
    needs.sort((a, b) => Number(a.seen) - Number(b.seen));
    return { needs, finished, running };
    // `now` is read when the list changes; the ages do not tick on their own.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [shown]);

  const open = (pane: CatchUpPane) => {
    getAgentBoardSources().navigate?.({ type: "terminal", workspaceId: pane.workspaceId, tabId: pane.tabId, paneId: pane.paneId });
  };

  const empty = groups.needs.length + groups.finished.length + groups.running.length === 0;
  const canAck = groups.finished.length > 0 || groups.needs.some((row) => !row.seen);

  return (
    <div
      className={`catch-up${collapsed ? " is-collapsed" : ""}`}
      data-testid="catch-up-panel"
      onPointerEnter={() => setPointerIn(true)}
      onPointerLeave={() => setPointerIn(false)}
      onFocus={() => setFocusIn(true)}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setFocusIn(false);
      }}
    >
      <SectionHeader
        label="Catch-up"
        collapsed={collapsed}
        onToggleCollapse={toggle}
        meta={
          unseen > 0 ? (
            <span className="catch-up__badge" aria-label={`${unseen} unseen question${unseen === 1 ? "" : "s"}`}>
              {unseen > 99 ? "99+" : unseen}
            </span>
          ) : undefined
        }
      />
      {!collapsed && (
        <div className="catch-up__body">
          <div className="catch-up__scroll">
            {empty && <p className="catch-up__empty">Nothing new from the agents here.</p>}
            <Group label="Needs you" tone="needs" rows={groups.needs} onOpen={open} />
            <Group label="Finished" tone="finished" rows={groups.finished} onOpen={open} />
            <Group label="Running" tone="running" rows={groups.running} onOpen={open} />
          </div>
          {(canAck || newer > 0) && (
            <div className="catch-up__foot">
              {canAck && (
                <button type="button" className="spark-btn catch-up__ack" onClick={gotIt}>
                  Got it
                </button>
              )}
              {newer > 0 && (
                <button type="button" className="catch-up__newer" onClick={() => setShown(latest)}>
                  {newer} newer · show
                </button>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function Group({
  label,
  tone,
  rows,
  onOpen,
}: {
  label: string;
  tone: "needs" | "finished" | "running";
  rows: Row[];
  onOpen: (pane: CatchUpPane) => void;
}) {
  if (rows.length === 0) return null;
  return (
    <section className={`catch-up__group is-${tone}`} aria-label={label}>
      <h3 className="catch-up__heading">{label}</h3>
      <ul className="catch-up__rows">
        {rows.map((row) => (
          <li key={row.key} className={`catch-up__row${row.seen ? " is-seen" : ""}`}>
            <button type="button" className="catch-up__open" title={row.text} onClick={() => onOpen(row.pane)}>
              <span className="catch-up__mark" aria-hidden>
                {tone === "finished" ? "✓" : tone === "running" ? "◌" : ""}
              </span>
              <span className="catch-up__text">
                <span className="catch-up__what">{row.text}</span>
                <span className="catch-up__meta">
                  {row.meta}
                  {row.seen ? " · seen" : ""}
                </span>
              </span>
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}

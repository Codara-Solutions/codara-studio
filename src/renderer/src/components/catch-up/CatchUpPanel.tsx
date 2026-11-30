import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  applyCatchUpGotIt,
  newerCatchUpCount,
  newerCatchUpLiveCount,
  throttleCatchUpLive,
  unseenQuestionCount,
  type CatchUpLive,
  type CatchUpLiveMemo,
  type CatchUpPane,
  type CatchUpSeen,
} from "@shared/catch-up";
import { formatAgentSpan } from "@shared/agent-board";
import type { NavigationTarget } from "@shared/types";
import { SectionHeader } from "../../panels/SectionHeader";
import { getAgentBoardSources } from "../agent-board/agentBoardSources";
import { useWorkspaceAgentLines } from "../workspace-status/agentLinesStore";
import "./catch-up.css";

// The Catch-up panel under the Explorer's file tree (DESIGN.md, "Catch-up
// panel"): for the agent panes of the workspace in view, what they asked
// that is still open, what they finished since Got it, and what still runs.
// Main sends a new list only when a turn ends or Got it is pressed. While a
// turn runs, each agent adds one live line (what it is doing, or the prompt
// it raised) from the rail's agent lines, changing at most once a minute.
// While the pointer or the keyboard is in the panel what is on screen holds,
// and what came after waits behind one "N newer · show" line.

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
  target: NavigationTarget;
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
  const rootRef = useRef<HTMLDivElement>(null);
  // A focused button that goes (Got it, "N newer · show") sends no blur, so
  // after each render the hold lets go if focus is no longer inside.
  useEffect(() => {
    if (focusIn && !rootRef.current?.contains(document.activeElement)) setFocusIn(false);
  });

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

  const lines = useWorkspaceAgentLines(workspaceId);
  const wanted = useMemo(() => {
    const wanted: CatchUpLive[] = [];
    for (const line of lines) {
      if ((line.state !== "working" && line.state !== "needs-you") || !line.target) continue;
      wanted.push(
        line.state === "working"
          ? // Its own note, else the task it was given: never the last turn's message, which is old news.
            { key: line.key, kind: "running", name: line.name, text: (line.fromNote ? line.text : line.task) || "Working", since: line.since, target: line.target }
          : { key: line.key, kind: "asking", name: line.name, text: line.text || "Waiting for you in its pane", since: line.since, target: line.target },
      );
    }
    return wanted;
  }, [lines]);
  const liveMemo = useRef<CatchUpLiveMemo>({});
  const [liveLatest, setLiveLatest] = useState<CatchUpLive[]>([]);
  const [liveShown, setLiveShown] = useState<CatchUpLive[]>([]);
  const [wake, setWake] = useState(0);
  useEffect(() => {
    const result = throttleCatchUpLive(liveMemo.current, wanted, Date.now());
    liveMemo.current = result.memo;
    setLiveLatest(result.shown);
    if (result.wakeAt === null) return;
    const timer = window.setTimeout(() => setWake((value) => value + 1), Math.max(0, result.wakeAt - Date.now()) + 50);
    return () => window.clearTimeout(timer);
  }, [wanted, wake]);
  useEffect(() => {
    if (!held) setLiveShown(liveLatest);
  }, [held, liveLatest]);

  const newer = held ? newerCatchUpCount(shown, latest) + newerCatchUpLiveCount(liveShown, liveLatest) : 0;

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
    // A finished agent whose report asks something is "needs you" on the rail
    // too, with that question as its line; the question already has its own
    // row below. A prompt raised mid-turn (other words) still shows.
    const reported = new Set(shown.flatMap((pane) => pane.questions.map((question) => `pane:${pane.paneId}\n${question.text}`)));
    // An agent mid-turn shows its live line; its last report's Running rows are old.
    const live = new Set(liveShown.filter((entry) => entry.kind === "running").map((entry) => entry.key));
    for (const entry of liveShown) {
      const target = entry.target;
      if (!target || (entry.kind === "asking" && reported.has(`${entry.key}\n${entry.text}`))) continue;
      const span = formatAgentSpan(now - entry.since);
      if (entry.kind === "asking") {
        needs.push({ key: `live:${entry.key}`, target, text: entry.text, meta: `${entry.name} · waiting now` });
      } else {
        running.push({ key: `live:${entry.key}`, target, text: entry.text, meta: `${entry.name} · working${entry.since ? ` for ${span}` : ""}` });
      }
    }
    for (const pane of shown) {
      const target: NavigationTarget = { type: "terminal", workspaceId: pane.workspaceId, tabId: pane.tabId, paneId: pane.paneId };
      const name = pane.title || "Agent";
      for (const question of pane.questions) {
        const when =
          question.asked > 1
            ? `asked ${question.asked} times since ${ago(question.firstAt, now)}`
            : ago(question.lastAt, now);
        needs.push({ key: `${pane.paneId}:q:${question.key}`, target, text: question.text, meta: `${name} · ${when}`, seen: question.seenAt !== null });
      }
      for (const item of pane.finished) {
        finished.push({ key: `${pane.paneId}:f:${item.key}`, target, text: item.text, meta: `${name} · ${ago(item.at, now)}` });
      }
      if (live.has(`pane:${pane.paneId}`)) continue;
      for (const item of pane.running) {
        running.push({ key: `${pane.paneId}:r:${item.key}`, target, text: item.text, meta: name });
      }
    }
    needs.sort((a, b) => Number(Boolean(a.seen)) - Number(Boolean(b.seen)));
    return { needs, finished, running };
    // `now` is read when the list changes; the ages do not tick on their own.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [shown, liveShown]);

  const unseen = unseenQuestionCount(shown) + groups.needs.filter((row) => row.key.startsWith("live:")).length;

  const open = (target: NavigationTarget) => {
    getAgentBoardSources().navigate?.(target);
  };

  const empty = groups.needs.length + groups.finished.length + groups.running.length === 0;
  // Got it is for what the reports said; a live line goes by itself.
  const canAck = shown.some((pane) => pane.finished.length > 0 || pane.questions.some((question) => question.seenAt === null));

  return (
    <div
      className={`catch-up${collapsed ? " is-collapsed" : ""}`}
      ref={rootRef}
      data-testid="catch-up-panel"
      onPointerEnter={() => setPointerIn(true)}
      onPointerLeave={() => setPointerIn(false)}
      // Keyboard focus holds the list; a mouse click's focus does not, or it
      // would stay frozen after the pointer left.
      onFocus={(event) => setFocusIn(event.target.matches(":focus-visible"))}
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
                <button
                  type="button"
                  className="catch-up__newer"
                  onClick={() => {
                    setShown(latest);
                    setLiveShown(liveLatest);
                  }}
                >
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
  onOpen: (target: NavigationTarget) => void;
}) {
  if (rows.length === 0) return null;
  return (
    <section className={`catch-up__group is-${tone}`} aria-label={label}>
      <h3 className="catch-up__heading">{label}</h3>
      <ul className="catch-up__rows">
        {rows.map((row) => (
          <li key={row.key} className={`catch-up__row${row.seen ? " is-seen" : ""}`}>
            <button type="button" className="catch-up__open" title={row.text} onClick={() => onOpen(row.target)}>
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

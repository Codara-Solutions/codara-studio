import React, { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type {
  NotificationCenterEntry,
  NotificationChannelsPref,
  NotificationMute,
  NavigationTarget,
  ResolvedRunQuestion,
} from "@shared/types";
import { countCenter, countsAsNeedsYou, mutedBy, notifyState } from "@shared/notify-center";
import { NotifyGlyphSvg } from "../components/Toast";
import { accentVar, kindMeta } from "./kinds";
import { GONE_LABEL, type NavigateTo, type NotifyTargetStatus } from "./routing";
import {
  buildSections,
  clearableIds,
  displayBody,
  displayText,
  entryCount,
  entryLink,
  filterCounts,
  foldSummary,
  fullTime,
  isWaiting,
  muteChoices,
  nextAgeOut,
  questionRunId,
  readToggle,
  relayPromptQueue,
  remainingLabel,
  rowTime,
  searchEntries,
  stackMoreLabel,
  stackTitle,
  targetStatusOf,
  untilMorningMs,
  workspaceOf,
  type CenterFilter,
  type CenterGrouping,
  type CenterItem,
  type CenterSection,
  type NotifyWorkspaceMeta,
} from "./center-view";
import { useNotificationCenter } from "./useNotificationCenter";
import { ExternalLinkIcon } from "../components/icons";
import { TermsText } from "../components/session-search/SessionHighlight";
import { TerminalLinkMenu, type TerminalLinkMenuRequest } from "../components/Terminal/TerminalLinkMenu";
import { terminalLinkMenuEnabled } from "../components/Terminal/terminalPrefs";
import { useTip } from "../components/tooltip/Tooltip";
import { relayIdOfSource } from "@shared/session-relay";
import {
  RELAY_OUTCOME_LABEL,
  RelayApproval,
  onOpenNotificationCenter,
  useSessionRelays,
  type RelayRowState,
} from "./RelayApproval";

// Notification center: a bell in the window chrome and the panel it opens
// over the persisted history (main-side, see src/main/notify/center-store).
// Questions the user has not seen are pinned under "Needs you", and that one
// set is what the badge, the tab and the pinned header count. A question
// already read or muted stays open in its day with a Waiting tag. The rest
// of what still matters (isCurrent) groups by day or by workspace, with
// similar rows stacked. A row that was opened, answered, ended, whose pane,
// run or workspace is gone, or a notice a day old, moves on its own to the
// History folded at the bottom; it is never deleted there. A row whose
// target is gone says so, and opening it lands on the workspace when that
// still exists. Only blocked automations can be answered in place.

type AppRegionStyle = React.CSSProperties & {
  WebkitAppRegion?: "drag" | "no-drag";
};

const HOUR_MS = 60 * 60_000;
const ActionsWatches = React.lazy(() => import("./ActionsWatches"));
// A renderer that has just booted, or just closed a tab, can briefly hold a
// layout that does not yet list every pane. A question has to stay gone this
// long before main is told to settle it.
const SETTLE_GONE_MS = 2_000;
const HISTORY_TOGGLE = "section:history";
const FILTER_KEY = "spark.notify.filter";
const GROUPING_KEY = "spark.notify.grouping";

const FILTERS: Array<{ id: CenterFilter; label: string }> = [
  { id: "all", label: "All" },
  { id: "needs-you", label: "Needs you" },
  { id: "failed", label: "Failed" },
  { id: "unread", label: "Unread" },
];

function readStored<T extends string>(key: string, allowed: readonly T[], fallback: T): T {
  try {
    const value = window.localStorage.getItem(key);
    return value && (allowed as readonly string[]).includes(value) ? (value as T) : fallback;
  } catch {
    return fallback;
  }
}

function writeStored(key: string, value: string): void {
  try {
    window.localStorage.setItem(key, value);
  } catch {
    /* a remembered filter is a convenience */
  }
}

function focusRow(list: HTMLElement | null, entryId: string): void {
  const row = list?.querySelector<HTMLElement>(`[data-entry-id="${CSS.escape(entryId)}"]`);
  // A newer event for the same source replaces the row under an open menu:
  // focus stays in the panel instead of dropping to the page.
  (row ?? list)?.focus({ preventScroll: true });
}

export interface NotificationCenterProps {
  navigateTo?: NavigateTo;
  resolveQuestion?: (runId: string) => ResolvedRunQuestion | null;
  describeTarget?: (target: NavigationTarget) => NotifyTargetStatus;
  workspaces?: readonly NotifyWorkspaceMeta[];
}

// Everything a row can do, held in one stable object so memoized rows do not
// re-render when the panel's handlers are recreated.
interface RowActions {
  open: (entry: NotificationCenterEntry) => void;
  setRead: (entry: NotificationCenterEntry, read: boolean) => void;
  dismiss: (entry: NotificationCenterEntry) => void;
  toggleMenu: (entryId: string | null) => void;
  mute: (entryId: string, key: string, label: string, durationMs: number) => void;
  unmute: (entryId: string, key: string) => void;
  answer: (entry: NotificationCenterEntry, runId: string, questionMessageId: string, message: string) => void;
  // Notification links keep their shortcut to the configured browser.
  pressLink: (entry: NotificationCenterEntry, url: string, press: LinkPress) => void;
}

// The modifiers of the press and where the menu should appear, in viewport
// pixels: under the pointer, or under the title for a key.
interface LinkPress {
  ctrlKey: boolean;
  metaKey: boolean;
  x: number;
  y: number;
}

type LinkMenuState = { entryId: string; request: TerminalLinkMenuRequest };

type AnswerState = { phase: "idle" } | { phase: "sending" } | { phase: "sent" } | { phase: "error"; message: string };

const IDLE: AnswerState = { phase: "idle" };
const SENDING: AnswerState = { phase: "sending" };
const SENT: AnswerState = { phase: "sent" };

interface RowView {
  status: NotifyTargetStatus;
  muted: NotificationMute | null;
  time: string;
  workspace: { id: string | null; name: string | null; color?: string };
  // "pinned": an open question the user has not seen, or one answered while
  // the panel is open; "seen": still open, but read or muted, so it sits
  // quietly in its day.
  waiting: "pinned" | "seen" | null;
  question: ResolvedRunQuestion | null;
  // Held by the panel, not the row: an answered row can move between
  // sections, and React would rebuild it there from scratch.
  answer: AnswerState;
  // The head of a collapsed stack speaks for the whole stack.
  stackTitle: string | null;
  // A message waiting for Send or Dismiss (session.relay), or how it ended.
  relay: RelayRowState;
  // What Mark read / Mark unread would do (readToggle): "read" means unread
  // and still in the main list. A notice that left by age is in History,
  // reads as seen there and offers no toggle, since it would change nothing.
  toggle: "read" | "unread" | null;
}

interface RowProps {
  entry: NotificationCenterEntry;
  view: RowView;
  // The section header already names the workspace.
  hideWorkspace: boolean;
  menuOpen: boolean;
  query: string;
  drafts: Map<string, string>;
  actions: RowActions;
}

export default function NotificationCenter({
  navigateTo,
  resolveQuestion,
  describeTarget,
  workspaces,
}: NotificationCenterProps) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const bellRef = useRef<HTMLButtonElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  const searchRef = useRef<HTMLInputElement | null>(null);
  const [query, setQuery] = useState("");
  const searching = query.trim().length > 0;
  // Filtering can temporarily unmount the question a user is answering.
  const drafts = useRef(new Map<string, string>());
  const center = useNotificationCenter(open);
  const { relayOf, pending } = useSessionRelays();
  const [later, setLater] = useState<ReadonlySet<string>>(() => new Set());
  const [inApp, setInApp] = useState(false);
  const centerRef = useRef(center);
  centerRef.current = center;
  const [dnd, setDnd] = useState(false);
  const [filter, setFilterState] = useState<CenterFilter>(() =>
    readStored(FILTER_KEY, FILTERS.map((f) => f.id), "all"),
  );
  const [grouping, setGroupingState] = useState<CenterGrouping>(() =>
    readStored(GROUPING_KEY, ["time", "workspace"], "time"),
  );
  // Section keys whose default fold the user flipped, and stack keys opened.
  const [toggled, setToggled] = useState<ReadonlySet<string>>(() => new Set());
  const [menuFor, setMenuFor] = useState<string | null>(null);
  const menuForRef = useRef(menuFor);
  menuForRef.current = menuFor;
  const [linkMenu, setLinkMenu] = useState<LinkMenuState | null>(null);
  const linkMenuRef = useRef(linkMenu);
  linkMenuRef.current = linkMenu;
  // A newer event for the same source replaced the row: its menu would open
  // the old page and read a row that is gone, so it closes instead.
  useEffect(() => {
    if (!linkMenu || center.entries.some((e) => e.id === linkMenu.entryId)) return;
    setLinkMenu(null);
    listRef.current?.focus({ preventScroll: true });
  }, [linkMenu, center.entries]);
  const [now, setNow] = useState(() => Date.now());
  // Inline answers sent while the panel is open, by entry id. Cleared on
  // close; the epoch drops a reply that lands after the panel closed.
  const [answers, setAnswers] = useState<ReadonlyMap<string, AnswerState>>(() => new Map());
  const panelEpoch = useRef(0);

  const setFilter = (next: CenterFilter) => {
    setFilterState(next);
    writeStored(FILTER_KEY, next);
  };
  const setGrouping = (next: CenterGrouping) => {
    setGroupingState(next);
    writeStored(GROUPING_KEY, next);
  };

  useEffect(() => onOpenNotificationCenter(() => {
    // A relay opens this panel directly. A prior search or filter must not
    // leave the approval hidden.
    setQuery("");
    setFilterState("all");
    setToggled((current) => new Set(current).add("all:needs-you"));
    setOpen(true);
    listRef.current?.focus();
    listRef.current?.scrollTo(0, 0);
  }), []);

  useEffect(() => {
    listRef.current?.scrollTo(0, 0);
  }, [query, filter, grouping]);

  // Banner preferences: seeded from disk, tracked through the preferences push
  // so a toggle from anywhere stays in sync.
  useEffect(() => {
    let alive = true;
    void window.spark.preferences
      .load()
      .then((p) => {
        if (!alive) return;
        setDnd(p.notificationsDnd === true);
        setInApp(p.notificationChannels?.inApp !== false);
      })
      .catch(() => undefined);
    const off = window.spark.preferences.onChanged((change) => {
      if (change.key === "notificationsDnd") setDnd(change.value === true);
      if (change.key === "notificationChannels") setInApp((change.value as NotificationChannelsPref).inApp);
    });
    return () => {
      alive = false;
      off();
    };
  }, []);

  const toggleDnd = () => {
    const next = !dnd;
    setDnd(next);
    void window.spark.preferences.set("notificationsDnd", next).catch(() => setDnd(!next));
  };

  const close = useCallback((restoreFocus: boolean) => {
    setOpen(false);
    setQuery("");
    drafts.current.clear();
    setMenuFor(null);
    setLinkMenu(null);
    // History opens folded every time.
    setToggled((current) => {
      if (!current.has(HISTORY_TOGGLE)) return current;
      const next = new Set(current);
      next.delete(HISTORY_TOGGLE);
      return next;
    });
    panelEpoch.current += 1;
    setAnswers((current) => (current.size === 0 ? current : new Map()));
    if (restoreFocus) bellRef.current?.focus();
  }, []);

  // Relative times tick while the panel is open.
  useEffect(() => {
    if (!open) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => window.clearInterval(timer);
  }, [open]);

  // Click-away closes. Escape is taken in the capture phase and stopped, so
  // the terminal or editor underneath never receives the same keypress. It
  // peels one layer at a time: the mute menu, then a reply being typed, then
  // the panel, with focus going back to the row or the bell.
  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Element | null;
      // The link menu is drawn on the page, outside the panel, and closes
      // itself on a press elsewhere.
      if (target?.closest?.("[data-terminal-link-menu]")) return;
      if (rootRef.current && !rootRef.current.contains(target)) {
        close(false);
        return;
      }
      if (menuForRef.current && !target?.closest(".nc-menu, [data-menu-trigger]")) setMenuFor(null);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      const link = linkMenuRef.current;
      if (link) {
        setLinkMenu(null);
        focusRow(listRef.current, link.entryId);
        return;
      }
      const menuEntry = menuForRef.current;
      if (menuEntry) {
        setMenuFor(null);
        focusRow(listRef.current, menuEntry);
        return;
      }
      const active = document.activeElement as HTMLElement | null;
      if (active?.matches("input") && listRef.current?.contains(active)) {
        const row = active.closest<HTMLElement>("[data-entry-id]");
        if (row) row.focus({ preventScroll: true });
        else active.blur();
        return;
      }
      if (searchRef.current?.value) {
        setQuery("");
        searchRef.current.focus();
        return;
      }
      close(true);
    };
    document.addEventListener("pointerdown", onPointerDown);
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [open, close]);

  // Focus moves into the list on open so the arrow keys work at once.
  useEffect(() => {
    if (open) listRef.current?.focus({ preventScroll: true });
  }, [open]);

  const workspaceMap = useMemo(
    () => new Map((workspaces ?? []).map((w) => [w.id, w] as const)),
    [workspaces],
  );
  // Until the workspace list arrives every target would look gone, so no
  // target counts as gone before then.
  const knowsWorkspaces = (workspaces?.length ?? 0) > 0;
  const statusOf = useMemo(
    () => targetStatusOf(describeTarget, knowsWorkspaces),
    [describeTarget, knowsWorkspaces],
  );
  const isGone = useCallback(
    (entry: NotificationCenterEntry) => statusOf(entry).state === "gone",
    [statusOf],
  );
  const isGoneRef = useRef(isGone);
  isGoneRef.current = isGone;

  // A question whose pane, run or workspace is gone can never be answered.
  // Only main can settle it, and only this window can see that it is gone,
  // so the window says so once the target has stayed gone a moment.
  // Rows arrive all the time in a busy session, so each question keeps the
  // moment it was first seen gone rather than restarting a debounce.
  const goneSince = useRef(new Map<string, number>());
  useEffect(() => {
    if (!center.loaded || !knowsWorkspaces) return;
    const at = Date.now();
    const since = goneSince.current;
    const gone = new Set<string>();
    for (const e of center.entries) {
      if (!isWaiting(e) || !isGone(e)) continue;
      gone.add(e.id);
      if (!since.has(e.id)) since.set(e.id, at);
    }
    for (const id of [...since.keys()]) if (!gone.has(id)) since.delete(id);
    if (gone.size === 0) return;
    const first = Math.min(...[...gone].map((id) => since.get(id) ?? at));
    const timer = window.setTimeout(() => {
      const due = Date.now() - SETTLE_GONE_MS;
      const ids = centerRef.current.entries
        .filter((e) => isWaiting(e) && isGoneRef.current(e) && (goneSince.current.get(e.id) ?? Infinity) <= due)
        .map((e) => e.id);
      centerRef.current.settle(ids);
    }, Math.max(0, first + SETTLE_GONE_MS - at));
    return () => window.clearTimeout(timer);
  }, [center.loaded, center.entries, knowsWorkspaces, isGone]);

  // One count for the badge, the Needs you tab and the pinned header, from
  // one rule (countsAsNeedsYou). `now` matters only for mutes, which tick
  // the hook's muteClock when they lapse.
  const counts = useMemo(() => {
    const at = Date.now();
    if (!center.loaded) return { ...center.summary, "needs-you": center.summary.needsYou, failed: 0 };
    const total = countCenter(center.entries, center.mutes, at, isGone);
    return { ...total, ...filterCounts(center.entries, { now: at, mutes: center.mutes, isGone }, total) };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [center.loaded, center.summary, center.entries, center.mutes, center.muteClock, isGone, now]);

  // With the panel closed `now` stands still, and main sends nothing when a
  // notice turns 24 h old. One wake-up then (never sooner than a minute)
  // lets the badge and the quiet dot drop it on time.
  useEffect(() => {
    if (open || !center.loaded) return;
    const at = nextAgeOut(center.entries, Date.now(), isGone);
    if (at === null) return;
    const timer = window.setTimeout(() => setNow(Date.now()), Math.max(at - Date.now(), 60_000));
    return () => window.clearTimeout(timer);
  }, [open, center.loaded, center.entries, isGone, now]);

  const nowMinute = Math.floor(now / 60_000);
  const held = useMemo(() => new Set(answers.keys()), [answers]);
  const matches = useMemo(
    () => searchEntries(center.entries, workspaceMap, query),
    [center.entries, workspaceMap, query],
  );
  const tabCounts = searching ? filterCounts(matches, { now, mutes: center.mutes, isGone }) : counts;
  const sections = useMemo(
    () =>
      open
        ? buildSections(matches, {
            filter,
            grouping,
            now: Date.now(),
            mutes: center.mutes,
            workspaces: workspaceMap,
            isGone,
            held,
          })
        : [],
    // nowMinute, not now: sections only move across day boundaries.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [open, matches, center.mutes, center.muteClock, filter, grouping, nowMinute, workspaceMap, isGone, held],
  );

  const visible = useMemo(() => sections.flatMap((section) =>
    section.items.flatMap((item) => item.type === "row" ? [item.entry] : item.entries)
  ), [sections]);
  const clearable = useMemo(() => clearableIds(visible, isGone), [visible, isGone]);
  const keeps = visible.length - clearable.length;
  const scoped = searching || filter !== "all";
  const unread = visible.filter((entry) => readToggle(entry, now, isGone) === "read");

  const navigateRef = useRef(navigateTo);
  navigateRef.current = navigateTo;

  const actions = useMemo<RowActions>(
    () => ({
      open: (entry) => {
        const navigate = navigateRef.current;
        if (!navigate) return;
        const outcome = navigate(entry.target);
        if (outcome === "gone") return;
        if (!entry.read) centerRef.current.setRead([entry.id], true);
        close(false);
      },
      setRead: (entry, read) => centerRef.current.setRead([entry.id], read),
      dismiss: (entry) => {
        // Removing a relay's row is the same answer as its Dismiss: no other
        // surface could send it afterwards.
        const relayId = entry.kind === "session.relay" ? relayIdOfSource(entry.sourceKey) : null;
        if (relayId) void window.spark.sessionRelay.decide(relayId, "dismiss").catch(() => undefined);
        centerRef.current.dismiss([entry.id]);
      },
      pressLink: (entry, url, press) => {
        if (!press.ctrlKey && !press.metaKey && terminalLinkMenuEnabled()) {
          setMenuFor(null);
          setLinkMenu({ entryId: entry.id, request: { url, x: press.x, y: press.y } });
          return;
        }
        void window.spark.openExternal(url);
        if (!entry.read) centerRef.current.setRead([entry.id], true);
        close(false);
      },
      toggleMenu: (entryId) => {
        setLinkMenu(null);
        setMenuFor((current) => (current === entryId ? null : entryId));
      },
      mute: (entryId, key, label, durationMs) => {
        centerRef.current.mute(key, label, durationMs);
        setMenuFor(null);
        window.requestAnimationFrame(() => focusRow(listRef.current, entryId));
      },
      unmute: (entryId, key) => {
        centerRef.current.unmute(key);
        setMenuFor(null);
        window.requestAnimationFrame(() => focusRow(listRef.current, entryId));
      },
      answer: (entry, runId, questionMessageId, message) => {
        const epoch = panelEpoch.current;
        const put = (state: AnswerState) => {
          if (epoch !== panelEpoch.current) return;
          setAnswers((current) => new Map(current).set(entry.id, state));
        };
        put(SENDING);
        window.spark.orchestration.answerRunQuestion({ runId, questionMessageId, message }).then(
          () => {
            put(SENT);
            // Answering is reading. The row stays in the history until the
            // run resumes and settles it, so a failed resume still shows.
            if (!entry.read) centerRef.current.setRead([entry.id], true);
          },
          (err: unknown) => {
            const reason =
              err instanceof Error ? err.message.replace(/^Error invoking remote method '[^']+': (?:Error: )?/, "") : "";
            put({ phase: "error", message: reason || "The answer did not reach the run." });
          },
        );
      },
    }),
    [close],
  );

  const toggleKey = (key: string) =>
    setToggled((current) => {
      const next = new Set(current);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });

  const unreadNow = (entry: NotificationCenterEntry) => readToggle(entry, now, isGone) === "read";

  const viewOf = (entry: NotificationCenterEntry, withDay: boolean, stack: string | null): RowView => {
    const status = statusOf(entry);
    const open = isWaiting(entry) && status.state !== "gone";
    const answer = answers.get(entry.id) ?? IDLE;
    const runId = open ? questionRunId(entry) : null;
    return {
      status,
      muted: mutedBy(entry, center.mutes, now),
      time: rowTime(entry.createdAt, now, withDay),
      workspace: workspaceOf(entry, workspaceMap),
      waiting:
        answer !== IDLE ? "pinned" : !open ? null : countsAsNeedsYou(entry, center.mutes, now) ? "pinned" : "seen",
      question: runId && resolveQuestion ? resolveQuestion(runId) : null,
      answer,
      stackTitle: stack,
      relay: relayOf(entry.kind === "session.relay" ? relayIdOfSource(entry.sourceKey) : null, Date.parse(entry.createdAt)),
      toggle: readToggle(entry, now, isGone),
    };
  };

  // Keyboard: arrows (or j/k) move between rows and the list's controls,
  // Enter opens, R toggles read, Delete or Backspace dismisses, M opens the
  // mute menu. Keys typed into a reply field are the reply's.
  const onListKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    if ((e.target as HTMLElement).closest("input, textarea, .nc-menu")) return;
    const list = listRef.current;
    if (!list) return;
    const items = Array.from(list.querySelectorAll<HTMLElement>("[data-nc-nav]"));
    const active = document.activeElement as HTMLElement | null;
    const current = active ? items.findIndex((el) => el === active) : -1;
    const focusAt = (index: number) => {
      const el = items[Math.max(0, Math.min(items.length - 1, index))];
      el?.focus();
      el?.scrollIntoView({ block: "nearest" });
    };
    const key = e.key;
    if (key === "ArrowDown" || key === "j") {
      e.preventDefault();
      focusAt(current + 1);
      return;
    }
    if (key === "ArrowUp" || key === "k") {
      e.preventDefault();
      focusAt(current <= 0 ? 0 : current - 1);
      return;
    }
    if (key === "Home" || key === "End") {
      e.preventDefault();
      focusAt(key === "Home" ? 0 : items.length - 1);
      return;
    }
    const entryId = active?.dataset.entryId;
    if (!entryId) return;
    const entry = center.entries.find((x) => x.id === entryId);
    if (!entry) return;
    if (key === "r" || key === "R" || key === "Delete" || key === "Backspace") {
      e.preventDefault();
      // Read moves a row to History or back, Delete removes it: either way
      // the row can leave, and focus goes to whatever took its place.
      if (key === "r" || key === "R") {
        // A row that left by age, was settled or lost its target stays in
        // History either way: R does nothing there, like the hidden button.
        const toggle = readToggle(entry, Date.now(), isGone);
        if (!toggle) return;
        actions.setRead(entry, toggle === "read");
      } else actions.dismiss(entry);
      window.requestAnimationFrame(() => {
        if (list.contains(document.activeElement) && document.activeElement !== list) return;
        const after = Array.from(list.querySelectorAll<HTMLElement>("[data-nc-nav]"));
        after[Math.min(current, after.length - 1)]?.focus();
      });
    } else if (key === "m" || key === "M") {
      e.preventDefault();
      actions.toggleMenu(entry.id);
    }
  };

  const renderRow = (
    entry: NotificationCenterEntry,
    withDay: boolean,
    hideWorkspace: boolean,
    stack: string | null = null,
  ) => (
    <CenterRow
      key={entry.id}
      entry={entry}
      view={viewOf(entry, withDay, stack)}
      hideWorkspace={hideWorkspace || stack !== null}
      menuOpen={menuFor === entry.id}
      query={query.trim()}
      drafts={drafts.current}
      actions={actions}
    />
  );

  const renderItem = (item: CenterItem, withDay: boolean, inWorkspace: boolean) => {
    if (item.type === "row") return renderRow(item.entry, withDay, inWorkspace);
    if (searching) return item.entries.map((entry) => renderRow(entry, withDay, inWorkspace));
    const expanded = toggled.has(`stack:${item.key}`);
    const [head, ...rest] = item.entries;
    const unread = item.entries.filter(unreadNow).length;
    const ws = workspaceOf(head, workspaceMap);
    const title = expanded ? null : stackTitle(item.entries, inWorkspace ? null : ws.name);
    return (
      <div key={`stack:${item.key}`} className="nc-stack" data-expanded={expanded}>
        {renderRow(head, withDay, inWorkspace, title)}
        {expanded && (
          <div className="nc-stack-children">{rest.map((e) => renderRow(e, withDay, inWorkspace))}</div>
        )}
        <button
          type="button"
          className="nc-stack-more"
          data-nc-nav
          aria-expanded={expanded}
          onClick={() => toggleKey(`stack:${item.key}`)}
        >
          <span className="nc-stack-layers" aria-hidden />
          {expanded ? "Show less" : `${stackMoreLabel(item.entries)}${unread > 0 ? ` · ${unread} unread` : ""}`}
        </button>
      </div>
    );
  };

  const renderSection = (section: CenterSection) => {
    const foldable = !searching && (Boolean(section.collapsed) || section.key === "older");
    const collapsed = foldable && Boolean(section.collapsed) !== toggled.has(`section:${section.key}`);
    const showAll = searching || toggled.has(`all:${section.key}`);
    const limit = section.limit && !showAll ? section.limit : section.items.length;
    const isWorkspace = section.key.startsWith("ws:");
    const withDay =
      grouping === "workspace" ||
      section.key === "older" ||
      section.key === "history" ||
      section.tone === "needs-you" ||
      section.key === "seen";
    return (
      <section
        key={section.key}
        className="nc-section"
        data-tone={section.tone}
        data-section={section.key}
        aria-label={section.label}
      >
        <div className="nc-section-head" data-workspace={isWorkspace}>
          {isWorkspace && (
            <span
              className="nc-ws-dot"
              style={{ ["--nc-ws" as string]: section.color ?? "var(--muted)" }}
            />
          )}
          <span>{section.label}</span>
          {section.showCount && <span className="nc-section-count">{section.rows}</span>}
          {section.note && <span className="nc-section-note">{section.note}</span>}
          {foldable && (
            <button
              type="button"
              className="nc-section-toggle"
              data-nc-nav
              aria-expanded={!collapsed}
              onClick={() => toggleKey(`section:${section.key}`)}
            >
              {collapsed ? "Show" : "Hide"}
              <Chevron down={collapsed} />
            </button>
          )}
        </div>
        {!collapsed && section.items.slice(0, limit).map((item) => renderItem(item, withDay, isWorkspace))}
        {!collapsed && limit < section.items.length && (
          <button
            type="button"
            className="nc-more"
            data-nc-nav
            onClick={() => toggleKey(`all:${section.key}`)}
          >
            {section.tone === "needs-you"
              ? `Show ${section.items.length - limit} more waiting on you`
              : `Show ${section.items.length - limit} more from ${section.label}`}
          </button>
        )}
      </section>
    );
  };

  const needsYou = counts.needsYou;
  const bellLabel =
    needsYou > 0
      ? `Notifications: ${needsYou} need${needsYou === 1 ? "s" : ""} you`
      : counts.notable > 0
        ? `Notifications (${counts.notable} new)`
        : "Notifications";
  const bellTip = useTip("Notifications");
  const queue = !open && inApp && !dnd
    ? relayPromptQueue(pending, center.entries, center.mutes, Date.now(), isGone, later)
    : [];
  const prompt = queue[0];

  return (
    <div ref={rootRef} style={{ display: "flex", alignItems: "stretch" }}>
      {prompt && createPortal(
        <section className="nc-relay-prompt" aria-label="Message to approve" aria-live="polite">
          <div className="nc-head-row">
            <NotifyGlyphSvg glyph="alert" size={15} />
            <span className="nc-heading">Message to approve</span>
            {queue.length > 1 && <span className="nc-relay-count">{queue.length - 1} more</span>}
          </div>
          <RelayApproval
            relay={prompt}
            onLater={() => setLater((current) => new Set([...current].filter((id) => pending.has(id))).add(prompt.id))}
          />
        </section>,
        document.body,
        prompt.id,
      )}
      <button
        ref={bellRef}
        type="button"
        data-window-control
        className="nc-bell"
        {...bellTip}
        aria-label={bellLabel}
        aria-expanded={open}
        aria-haspopup="dialog"
        onClick={() => {
          if (open) return close(false);
          if (filter === "failed" && needsYou > 0) setFilter("all");
          setOpen(true);
        }}
        style={
          {
            appearance: "none",
            position: "relative",
            width: 32,
            height: "100%",
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            // Never undefined: a bare <button> falls back to the UA's grey
            // ButtonFace fill, which painted the bell as a flat grey block.
            background: open ? "var(--hover)" : "transparent",
            border: "none",
            color: open || needsYou > 0 ? "var(--ink)" : "var(--ink-dim)",
            cursor: "default",
            padding: 0,
            WebkitAppRegion: "no-drag",
            transition:
              "background var(--motion-fast) var(--ease-out), color var(--motion-fast) var(--ease-out)",
          } as AppRegionStyle
        }
      >
        <NotifyGlyphSvg glyph="bell" size={14} />
        {needsYou > 0 ? (
          <span className="nc-bell-badge" data-testid="nc-badge" aria-hidden>
            {needsYou > 9 ? "9+" : needsYou}
          </span>
        ) : counts.notable > 0 ? (
          <span className="nc-bell-dot" aria-hidden />
        ) : null}
      </button>

      {open && (
        <div
          className="nc-panel"
          role="dialog"
          aria-label="Notifications"
          onKeyDown={(e) => {
            if (e.key !== "/" || e.altKey || e.ctrlKey || e.metaKey || !searchRef.current) return;
            if ((e.target as HTMLElement).closest("input, textarea, .nc-menu")) return;
            e.preventDefault();
            searchRef.current.select();
          }}
        >
          <div className="nc-head">
            <div className="nc-head-row">
              <span className="nc-heading">Notifications</span>
              <span className="nc-spacer" />
              {visible.length > 0 && (
                <button
                  type="button"
                  className="nc-btn"
                  disabled={unread.length === 0}
                  onClick={() => scoped ? center.setRead(unread.map((entry) => entry.id), true) : center.markAllRead()}
                  title={scoped ? "Mark matching notifications read" : "Mark every notification read"}
                >
                  <CheckAllIcon />
                  {scoped ? "Mark results read" : "Mark all read"}
                </button>
              )}
              {clearable.length > 0 && (
                <button
                  type="button"
                  className="nc-btn"
                  onClick={() => center.clear(clearable)}
                  title={`Remove ${clearable.length} notification${clearable.length === 1 ? "" : "s"}. Keeps open questions. You can undo this.`}
                >
                  {scoped ? `Clear ${clearable.length}` : "Clear all"}
                  {keeps > 0 && <span className="nc-btn-note">keeps {keeps} waiting</span>}
                </button>
              )}
            </div>
            {(center.entries.length > 0 || query) && (
              <div className="nc-search">
                <SearchIcon />
                <input
                  ref={searchRef}
                  type="search"
                  aria-label="Search notifications"
                  aria-keyshortcuts="/"
                  maxLength={200}
                  placeholder="Search messages, agents or workspaces"
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.nativeEvent.isComposing || (e.key !== "ArrowDown" && e.key !== "Enter")) return;
                    e.preventDefault();
                    listRef.current?.querySelector<HTMLElement>("[data-entry-id]")?.focus();
                  }}
                />
                {searching && (
                  <span role="status">{visible.length} {visible.length === 1 ? "match" : "matches"}</span>
                )}
                {query ? (
                  <button
                    className="nc-btn"
                    type="button"
                    aria-label="Clear search"
                    title="Clear search (Esc)"
                    onClick={() => { setQuery(""); searchRef.current?.focus(); }}
                  >
                    <CrossIcon />
                  </button>
                ) : <kbd aria-hidden>/</kbd>}
              </div>
            )}
            <div className="nc-filters" hidden={center.loaded && center.entries.length === 0}>
              <div role="tablist" aria-label="Filter notifications">
                {FILTERS.map((f, i) => {
                  const n = f.id === "all" ? 0 : tabCounts[f.id];
                  return (
                    <button
                      key={f.id}
                      type="button"
                      role="tab"
                      className="nc-filter"
                      data-tone={f.id}
                      tabIndex={filter === f.id ? 0 : -1}
                      aria-selected={filter === f.id}
                      onClick={() => setFilter(f.id)}
                      onKeyDown={(e) => {
                        const last = FILTERS.length - 1;
                        let next: number;
                        if (e.key === "ArrowRight") next = i === last ? 0 : i + 1;
                        else if (e.key === "ArrowLeft") next = i === 0 ? last : i - 1;
                        else if (e.key === "Home") next = 0;
                        else if (e.key === "End") next = last;
                        else return;
                        e.preventDefault();
                        setFilter(FILTERS[next].id);
                        e.currentTarget.parentElement?.querySelectorAll("button")[next]?.focus();
                      }}
                    >
                      {f.label}
                      <span className="nc-filter-count">{n > 0 ? n : ""}</span>
                    </button>
                  );
                })}
              </div>
              <span className="nc-spacer" />
              <div className="nc-seg" role="group" aria-label="Group notifications">
                <button
                  type="button"
                  aria-pressed={grouping === "time"}
                  title="Group by day"
                  aria-label="Group by day"
                  onClick={() => setGrouping("time")}
                >
                  <ClockIcon />
                </button>
                <button
                  type="button"
                  aria-pressed={grouping === "workspace"}
                  title="Group by workspace"
                  aria-label="Group by workspace"
                  onClick={() => setGrouping("workspace")}
                >
                  <FolderIcon />
                </button>
              </div>
            </div>
          </div>

          <div
            ref={listRef}
            className="nc-list"
            tabIndex={0}
            aria-label="Notification history"
            onKeyDown={onListKeyDown}
          >
            {center.loaded && searching && sections.length === 0 && (
              <div className="nc-empty">
                <div className="nc-empty-title">No matching notifications</div>
                {filter !== "all" && matches.length > 0 ? (
                  <button className="nc-btn" type="button" onClick={() => setFilter("all")}>
                    Search all notifications
                  </button>
                ) : <div className="nc-empty-body">Try another message, agent or workspace.</div>}
              </div>
            )}
            {center.loaded && !searching && sections.every((s) => s.key === "history") && (
              <EmptyState
                filter={filter}
                hasAny={center.entries.length > 0}
                hasHistory={sections.length > 0}
                dnd={dnd}
              />
            )}
            {sections.map(renderSection)}
          </div>

          {center.undo && (
            <div className="nc-undo" role="status">
              <span>{center.undo.label}</span>
              <button type="button" onClick={center.runUndo}>
                Undo
              </button>
            </div>
          )}

          <div className="nc-foot">
            <React.Suspense fallback={null}><ActionsWatches /></React.Suspense>
            {center.mutes.map((m) => (
              <div key={m.key} className="nc-mute">
                <BellOffIcon />
                <span className="nc-mute-label">Muted: {m.label}</span>
                <span className="nc-mute-left">{remainingLabel(m.until, now)}</span>
                <span className="nc-spacer" />
                <button type="button" className="nc-btn" onClick={() => center.unmute(m.key)}>
                  Unmute
                </button>
              </div>
            ))}
            <div className="nc-foot-row">
              <div style={{ flex: 1, minWidth: 0 }}>
                <div className="nc-foot-title">Do Not Disturb</div>
                <div className="nc-foot-sub">
                  {dnd
                    ? "Banners and sounds are off. Alerts still collect here."
                    : "Silence banners and sounds. Alerts still collect here."}
                </div>
              </div>
              <button
                type="button"
                role="switch"
                className="nc-switch"
                aria-checked={dnd}
                aria-label="Do Not Disturb"
                onClick={toggleDnd}
              />
            </div>
          </div>
        </div>
      )}
      {open && linkMenu && (
        <TerminalLinkMenu
          request={linkMenu.request}
          showShortcut
          zIndex={1400}
          onClose={(refocus) => {
            setLinkMenu(null);
            if (refocus) focusRow(listRef.current, linkMenu.entryId);
          }}
          onAction={(id) => {
            // Opening the page is opening the row; a copy leaves it as it was.
            if (id === "copy") return;
            const entry = centerRef.current.entries.find((e) => e.id === linkMenu.entryId);
            if (entry && !entry.read) centerRef.current.setRead([entry.id], true);
            close(false);
          }}
        />
      )}
    </div>
  );
}

type MuteSpan = "hour" | "morning";

const CenterRow = memo(function CenterRow({
  entry,
  view,
  hideWorkspace,
  menuOpen,
  query,
  drafts,
  actions,
}: RowProps) {
  const meta = kindMeta(entry.kind);
  const tone = view.answer.phase === "sent" ? "var(--ok)" : accentVar(entry.kind, entry.tone ?? meta.tone);
  const text = displayText(entry);
  const title = view.stackTitle ?? text.title;
  const context = view.stackTitle && text.context ? `Latest in ${text.context}` : text.context;
  const body = displayBody(entry);
  const fold = foldSummary(entry);
  const count = view.stackTitle || fold ? 1 : entryCount(entry);
  const gone = view.status.state === "gone" ? view.status.reason : null;
  const canFallback = gone === "pane" || gone === "run";
  // A row about a web page opens the page, whatever became of its workspace.
  const link = entryLink(entry);
  const openable = link !== null || !gone || canFallback;
  const showWorkspace = Boolean(view.workspace.name) && !hideWorkspace;
  const earlier = useMemo(() => earlierBodies(entry), [entry]);
  const terms = useMemo(() => query ? query.toLowerCase().split(/\s+/) : [], [query]);
  const highlight = (value: string) => query ? <TermsText text={value} terms={terms} /> : value;
  const titleRef = useRef<HTMLButtonElement | null>(null);

  // What a press on the row does: the link (menu or page) when it has one,
  // its pane, run or workspace otherwise. A key press puts the menu under
  // the title.
  const activate = (press: { ctrlKey: boolean; metaKey: boolean; clientX?: number; clientY?: number }) => {
    if (!link) {
      actions.open(entry);
      return;
    }
    const anchor = titleRef.current?.getBoundingClientRect();
    const fromKey = press.clientX === undefined || press.clientY === undefined;
    actions.pressLink(entry, link, {
      ctrlKey: press.ctrlKey,
      metaKey: press.metaKey,
      x: fromKey ? (anchor?.left ?? 0) : press.clientX!,
      y: fromKey ? (anchor?.bottom ?? 0) : press.clientY!,
    });
  };

  const [answerOpen, setAnswerOpen] = useState(false);
  const [showEarlier, setShowEarlier] = useState(false);
  const earlierMatch = terms.some((term) => earlier.some((line) => line.toLowerCase().includes(term)));
  useEffect(() => setShowEarlier(earlierMatch), [earlierMatch]);
  const [draft, setDraft] = useState(() => drafts.get(entry.id) ?? "");
  const [muteSpan, setMuteSpan] = useState<MuteSpan>("hour");
  const rowRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);

  const answer = view.answer;
  const answered = answer.phase === "sent";
  const sending = answer.phase === "sending";
  const question = view.question;
  const runId = questionRunId(entry);
  const answerable = Boolean(question && runId && view.waiting) && !answered;
  const showForm = answerable && (view.waiting === "pinned" || answerOpen || answer.phase !== "idle");

  // Only a question that can still be answered gets a button; any other row
  // opens with a click on the row itself.
  let primary: { label: string; run: React.MouseEventHandler<HTMLButtonElement> } | null = null;
  const relay = view.relay.pending;
  if (entry.kind === "git.actions-approval" && link) {
    primary = { label: "Review on GitHub", run: activate };
  } else if (view.waiting && entry.kind !== "session.relay") {
    if (entry.target.type === "terminal") {
      primary = { label: entry.signInAccount ? "Open sign-in" : "Reply in terminal", run: () => actions.open(entry) };
    } else if (answerable && !showForm) {
      primary = { label: "Answer", run: () => setAnswerOpen(true) };
    } else {
      primary = {
        label: sourceAction(entry.target),
        run: () => actions.open(entry),
      };
    }
  } else if (view.toggle === "read" && notifyState(entry.kind) === "failed" && !view.stackTitle) {
    primary = link
      ? { label: entry.kind === "git.ci-failed" ? "View checks" : "Open link", run: activate }
      : { label: sourceAction(entry.target), run: () => actions.open(entry) };
  }
  // An inline answer is the main action, so the way out to the run is quiet.
  const primaryQuiet = view.waiting === "seen" || showForm || answer.phase !== "idle";

  useEffect(() => {
    if (!menuOpen) return;
    menuRef.current?.querySelector<HTMLElement>('[role="menuitem"]')?.focus();
  }, [menuOpen]);

  // A failed send hands the reply field back, text intact.
  useEffect(() => {
    if (answer.phase === "error") inputRef.current?.focus({ preventScroll: true });
  }, [answer.phase]);

  const send = (message: string) => {
    const reply = message.trim();
    if (!reply || !runId || !question || sending) return;
    // The control that sent is about to be disabled or replaced, which would
    // drop focus to the document; the row keeps it instead.
    rowRef.current?.focus({ preventScroll: true });
    actions.answer(entry, runId, question.questionMessageId, reply);
  };

  const onMenuKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    const items = Array.from(
      menuRef.current?.querySelectorAll<HTMLElement>('[role="menuitem"], [role="menuitemradio"]') ?? [],
    );
    const at = items.indexOf(document.activeElement as HTMLElement);
    let next = -1;
    if (e.key === "ArrowDown") next = at < 0 ? 0 : (at + 1) % items.length;
    else if (e.key === "ArrowUp") next = at <= 0 ? items.length - 1 : at - 1;
    else if (e.key === "Home") next = 0;
    else if (e.key === "End") next = items.length - 1;
    else if (e.key === "Tab") {
      // Tab leaves a menu, as in any menu: it closes and the row takes focus.
      e.preventDefault();
      e.stopPropagation();
      actions.toggleMenu(null);
      rowRef.current?.focus({ preventScroll: true });
      return;
    } else return;
    e.preventDefault();
    e.stopPropagation();
    items[next]?.focus();
  };

  const showMeta =
    showWorkspace ||
    Boolean(context) ||
    Boolean(fold) ||
    Boolean(gone) ||
    entry.settled ||
    Boolean(view.muted) ||
    Boolean(view.waiting) ||
    Boolean(view.relay.outcome) ||
    Boolean(primary) || Boolean(entry.origin);
  const state = answered ? ", answered" : view.waiting ? ", waiting on you" : "";

  return (
    <div
      ref={rowRef}
      className="nc-row"
      role="article"
      data-nc-nav
      data-entry-id={entry.id}
      data-unread={view.toggle === "read"}
      data-waiting={view.waiting ?? undefined}
      data-answer={answer.phase === "idle" ? undefined : answer.phase}
      data-gone={Boolean(gone)}
      data-menu={menuOpen}
      data-link={link !== null}
      tabIndex={-1}
      aria-label={`${title}${view.workspace.name ? `, ${view.workspace.name}` : ""}${state}${view.toggle === "read" ? ", unread" : ""}${gone ? `, ${GONE_LABEL[gone].toLowerCase()}` : ""}`}
      style={{ ["--nc-tone" as string]: tone }}
      onClick={(e) => {
        if (!openable || (e.target as Element).closest("button, input, pre, .nc-answer, .nc-menu, .nc-earlier-list")) return;
        activate(e);
      }}
      onKeyDown={(e) => {
        if (e.target !== e.currentTarget) return;
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          if (openable) activate({ ctrlKey: e.ctrlKey, metaKey: e.metaKey });
        } else if ((e.key === "ArrowRight" || e.key === "ArrowLeft") && earlier.length > 0) {
          e.preventDefault();
          setShowEarlier(e.key === "ArrowRight");
        }
      }}
    >
      <span className="nc-icon" aria-hidden>
        <NotifyGlyphSvg glyph={answered ? "check" : meta.glyph} size={13} />
      </span>
      <div className="nc-main">
        <div className="nc-line1">
          <button
            type="button"
            ref={titleRef}
            className="nc-open"
            tabIndex={-1}
            disabled={!openable}
            title={link ? entry.title || title : gone ? (canFallback ? `${GONE_LABEL[gone]}. Opens its workspace.` : `${GONE_LABEL[gone]}.`) : entry.title || title}
            onClick={(e) => activate(e)}
          >
            <span className="nc-title">{highlight(title)}</span>
          </button>
          {count > 1 && (
            <span
              className="nc-count"
              title={`${count} times${entry.firstAt ? ` since ${fullTime(entry.firstAt)}` : ""}`}
            >
              {count}×
            </span>
          )}
          {link && (
            <span className="nc-link-mark" title="Opens a web page" aria-hidden>
              <ExternalLinkIcon size={10} />
            </span>
          )}
          <span className="nc-time" title={fullTime(entry.createdAt)}>
            {view.time}
          </span>
          {view.toggle === "read" && <span className="nc-unread-dot" aria-hidden />}
        </div>
        {showMeta && (
          <div className="nc-meta">
            {showWorkspace && (
              <span className="nc-meta-ws">
                <span
                  className="nc-ws-dot"
                  style={{ ["--nc-ws" as string]: view.workspace.color ?? "var(--muted)" }}
                />
                <span>{highlight(view.workspace.name!)}</span>
              </span>
            )}
            {showWorkspace && (context || fold) && <span className="nc-meta-sep">·</span>}
            {context && <span className="nc-meta-text">{highlight(context)}</span>}
            {!context && fold && <span className="nc-meta-text">{fold}</span>}
            {view.waiting === "seen" && (
              <span
                className="nc-tag"
                data-kind="waiting"
                title={view.muted ? `Still waiting on you. Muted: ${view.muted.label}` : "Still waiting on you"}
              >
                {view.muted && <BellOffIcon size={10} />} Waiting
              </span>
            )}
            {answered && (
              <span className="nc-tag" data-kind="answered">
                Answered
              </span>
            )}
            {gone && (
              <span className="nc-tag" data-kind="gone">
                {GONE_LABEL[gone]}
              </span>
            )}
            {view.relay.outcome && (
              <span className="nc-tag" data-kind={view.relay.outcome === "sent" ? "answered" : undefined}>
                {RELAY_OUTCOME_LABEL[view.relay.outcome]}
              </span>
            )}
            {entry.settled && !gone && !answered && !view.relay.outcome && <span className="nc-tag">Resolved</span>}
            {view.muted && view.waiting !== "seen" && (
              <span className="nc-tag" title={`Muted: ${view.muted.label}`}>
                <BellOffIcon size={10} /> Muted
              </span>
            )}
            {entry.origin && (
              <button type="button" className="nc-primary" data-quiet="true"
                onClick={() => actions.open({ ...entry, target: entry.origin! })}>
                Open session
              </button>
            )}
            {primary && (
              <button
                type="button"
                className="nc-primary"
                data-quiet={primaryQuiet}
                onClick={primary.run}
              >
                {primary.label}
              </button>
            )}
          </div>
        )}
        {relay ? <RelayApproval relay={relay} /> : body && <div className="nc-body" title={body}>{highlight(body)}</div>}
        {earlier.length > 0 && (
          <div className="nc-earlier">
            <button
              type="button"
              className="nc-earlier-toggle"
              tabIndex={-1}
              aria-expanded={showEarlier}
              onClick={() => setShowEarlier((v) => !v)}
            >
              <Chevron down={!showEarlier} />
              {showEarlier ? "Hide earlier" : `${earlier.length} earlier`}
            </button>
            {showEarlier && (
              <ul className="nc-earlier-list">
                {earlier.map((line, i) => (
                  <li key={i} title={line}>{highlight(line)}</li>
                ))}
              </ul>
            )}
          </div>
        )}
        {answered && (
          <div className="nc-answer">
            <div className="nc-answer-note" role="status">
              <CheckIcon /> Answer sent to the automation.
            </div>
          </div>
        )}
        {!answered && showForm && question && (
          <div className="nc-answer">
            {question.options.length > 0 && (
              <div className="nc-options" role="group" aria-label="Answers">
                {question.options.map((option) => (
                  <button
                    key={option.id}
                    type="button"
                    className="nc-option"
                    data-recommended={option.recommended === true}
                    title={option.description || option.answer}
                    disabled={sending}
                    onClick={() => send(option.answer || option.label)}
                  >
                    {option.label}
                  </button>
                ))}
              </div>
            )}
            <form
              className="nc-reply"
              onSubmit={(e) => {
                e.preventDefault();
                send(draft);
              }}
            >
              <input
                ref={inputRef}
                type="text"
                value={draft}
                placeholder={question.options.length > 0 ? "Or reply in your own words..." : "Reply..."}
                aria-label="Reply to automation"
                disabled={sending}
                onChange={(e) => {
                  drafts.set(entry.id, e.target.value);
                  setDraft(e.target.value);
                }}
              />
              <button
                type="submit"
                className="nc-reply-send"
                aria-label="Send reply"
                title="Send (Enter)"
                disabled={!draft.trim() || sending}
              >
                <SendIcon />
              </button>
            </form>
            {sending && (
              <div className="nc-answer-pending" role="status">
                Sending...
              </div>
            )}
            {answer.phase === "error" && (
              <div className="nc-answer-error" role="alert">
                {answer.message}
              </div>
            )}
          </div>
        )}
      </div>
      <div className="nc-actions">
        {link && (
          <button
            type="button"
            className="nc-action"
            tabIndex={-1}
            title={`Open ${link}`}
            aria-label="Open link"
            onClick={(e) => activate(e)}
          >
            <ExternalLinkIcon size={12} />
          </button>
        )}
        {view.toggle && (
          <button
            type="button"
            className="nc-action"
            tabIndex={-1}
            title={view.toggle === "unread" ? "Mark unread (R)" : "Mark read (R)"}
            aria-label={view.toggle === "unread" ? "Mark unread" : "Mark read"}
            onClick={() => actions.setRead(entry, view.toggle === "read")}
          >
            {view.toggle === "unread" ? <DotIcon /> : <CheckIcon />}
          </button>
        )}
        <button
          type="button"
          className="nc-action"
          tabIndex={-1}
          data-menu-trigger
          title="Mute (M)"
          aria-label="Mute"
          aria-haspopup="menu"
          aria-expanded={menuOpen}
          onClick={() => actions.toggleMenu(entry.id)}
        >
          <BellOffIcon />
        </button>
        <button
          type="button"
          className="nc-action"
          data-danger="true"
          tabIndex={-1}
          title="Dismiss (Delete)"
          aria-label="Dismiss"
          onClick={() => actions.dismiss(entry)}
        >
          <CrossIcon />
        </button>
      </div>
      {menuOpen && (
        <div ref={menuRef} className="nc-menu" role="menu" aria-label="Mute" onKeyDown={onMenuKeyDown}>
          {view.muted ? (
            <button
              type="button"
              role="menuitem"
              tabIndex={-1}
              onClick={() => actions.unmute(entry.id, view.muted!.key)}
            >
              Unmute {view.muted.label}
            </button>
          ) : (
            <>
              <div className="nc-menu-head">
                <span className="nc-menu-label">Mute</span>
                <div className="nc-menu-span" role="group" aria-label="For how long">
                  <button
                    type="button"
                    role="menuitemradio"
                    tabIndex={-1}
                    aria-checked={muteSpan === "hour"}
                    onClick={() => setMuteSpan("hour")}
                  >
                    1 hour
                  </button>
                  <button
                    type="button"
                    role="menuitemradio"
                    tabIndex={-1}
                    aria-checked={muteSpan === "morning"}
                    title="Until 8:00"
                    onClick={() => setMuteSpan("morning")}
                  >
                    Until morning
                  </button>
                </div>
              </div>
              {muteChoices(entry, view.workspace, Boolean(gone)).map((choice) => (
                <button
                  key={choice.key}
                  type="button"
                  role="menuitem"
                  tabIndex={-1}
                  onClick={() =>
                    actions.mute(
                      entry.id,
                      choice.key,
                      choice.label,
                      muteSpan === "hour" ? HOUR_MS : untilMorningMs(Date.now()),
                    )
                  }
                >
                  {choice.label}
                </button>
              ))}
            </>
          )}
        </div>
      )}
    </div>
  );
},
sameRow);

// Earlier bodies worth showing: an agent's earlier messages, a bot's earlier
// pushes. Bare durations ("took 3m") are dropped; they say nothing new.
function earlierBodies(entry: NotificationCenterEntry): string[] {
  if (!entry.earlier || entry.earlier.length === 0) return [];
  const out: string[] = [];
  for (const raw of entry.earlier) {
    const text = displayBody({ ...entry, body: raw });
    if (text && !/^took \S+$/i.test(text)) out.push(text);
  }
  return out;
}

function sameRow(a: RowProps, b: RowProps): boolean {
  return (
    a.entry === b.entry &&
    a.query === b.query &&
    a.hideWorkspace === b.hideWorkspace &&
    a.menuOpen === b.menuOpen &&
    a.actions === b.actions &&
    a.view.time === b.view.time &&
    a.view.waiting === b.view.waiting &&
    a.view.stackTitle === b.view.stackTitle &&
    a.view.toggle === b.view.toggle &&
    a.view.answer === b.view.answer &&
    a.view.relay.pending === b.view.relay.pending &&
    a.view.relay.outcome === b.view.relay.outcome &&
    a.view.question?.questionMessageId === b.view.question?.questionMessageId &&
    a.view.question?.options.length === b.view.question?.options.length &&
    a.view.muted?.key === b.view.muted?.key &&
    a.view.status.state === b.view.status.state &&
    (a.view.status.state === "live" ||
      (b.view.status.state === "gone" && a.view.status.reason === b.view.status.reason)) &&
    a.view.workspace.name === b.view.workspace.name &&
    a.view.workspace.color === b.view.workspace.color
  );
}

function EmptyState({
  filter,
  hasAny,
  hasHistory,
  dnd,
}: {
  filter: CenterFilter;
  hasAny: boolean;
  hasHistory: boolean;
  dnd: boolean;
}) {
  // Everything has moved on to History: one calm line above it.
  if (hasHistory) {
    return (
      <div className="nc-calm" role="status">
        <NotifyGlyphSvg glyph="check" size={12} />
        {filter === "failed" ? "No new failures" : "Nothing needs you"}
      </div>
    );
  }
  const title = filter === "failed" ? "No failures" : filter === "unread" ? "All read" : "Nothing needs you";
  const body = hasAny
    ? filter === "failed"
      ? "Failed checks, agents, runs and automations will appear here."
      : filter === "needs-you"
      ? "Questions from agents and automations wait here."
      : "What you have seen is in History, under All."
    : dnd
      ? "Do Not Disturb is on. New alerts will still collect here quietly."
      : "Finished turns, questions from agents and automations, failures and teammate pushes will collect here.";
  return (
    <div className="nc-empty">
      <span className="nc-empty-art" aria-hidden>
        <NotifyGlyphSvg glyph={filter === "needs-you" ? "check" : "bell"} size={22} />
      </span>
      <div className="nc-empty-title">{title}</div>
      <div className="nc-empty-body">{body}</div>
    </div>
  );
}

function sourceAction(target: NavigationTarget): string {
  switch (target.type) {
    case "terminal": return "Open terminal";
    case "automation": return "Open automation";
    case "workspace": return target.panel === "git" ? "Open Git" : "Open workspace";
    case "run": return "Open run";
  }
}

function SearchIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" aria-hidden>
      <circle cx="6.8" cy="6.8" r="4.6" />
      <path d="M10.3 10.3L14 14" />
    </svg>
  );
}

function SendIcon() {
  return (
    <svg width="12" height="12" viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M7 11.5 V2.8 M3.2 6.4 L7 2.6 L10.8 6.4" />
    </svg>
  );
}

function Chevron({ down }: { down: boolean }) {
  return (
    <svg width="9" height="9" viewBox="0 0 10 10" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d={down ? "M2.5 4 L5 6.5 L7.5 4" : "M2.5 6 L5 3.5 L7.5 6"} />
    </svg>
  );
}

function CheckIcon() {
  return (
    <svg width="12" height="12" viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M3 7.5 L6 10.5 L11 4" />
    </svg>
  );
}

function CheckAllIcon() {
  return (
    <svg width="13" height="13" viewBox="0 0 16 14" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M1.5 7.5 L4.5 10.5 L9.5 4" />
      <path d="M7.5 10 L8 10.5 L13 4" />
    </svg>
  );
}

function DotIcon() {
  return (
    <svg width="12" height="12" viewBox="0 0 14 14" aria-hidden>
      <circle cx="7" cy="7" r="3.2" fill="currentColor" />
    </svg>
  );
}

function CrossIcon() {
  return (
    <svg width="11" height="11" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" aria-hidden>
      <path d="M3 3 L9 9 M9 3 L3 9" />
    </svg>
  );
}

function BellOffIcon({ size = 12 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M4.2 3.4 A3.4 3.4 0 0 1 10.4 5.4 c0 2.6 1 3.4 1 3.4 H5.6" />
      <path d="M3.6 5.6 c-0.1 2.4 -1 3.2 -1 3.2 h1.6" />
      <path d="M5.9 11.2 a1.2 1.2 0 0 0 2.2 0" />
      <path d="M2 2 L12 12" />
    </svg>
  );
}

function ClockIcon() {
  return (
    <svg width="12" height="12" viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" aria-hidden>
      <circle cx="7" cy="7" r="5.2" />
      <path d="M7 4.2 V7 L8.9 8.3" />
    </svg>
  );
}

function FolderIcon() {
  return (
    <svg width="12" height="12" viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinejoin="round" aria-hidden>
      <path d="M1.8 3.6 a1 1 0 0 1 1 -1 H5.6 l1.3 1.4 H11.2 a1 1 0 0 1 1 1 V10.4 a1 1 0 0 1 -1 1 H2.8 a1 1 0 0 1 -1 -1 Z" />
    </svg>
  );
}

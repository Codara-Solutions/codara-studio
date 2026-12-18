/*
 * The Agents tab, as an inbox.
 *
 * Design source: T3 Code's thread sidebar (github.com/pingdotgg/t3code, MIT,
 * by Theo / Ping Labs) for settle, auto-settle and undo. Studio splits
 * the list by state, then by workspace. The same groups drive
 * rendering and keyboard navigation. See DESIGN.md, "Agents tab".
 */

import { Fragment, Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { KeyboardEvent } from "react";
import {
  AGENT_INBOX_SECTIONS,
  groupInboxByWorkspace,
  pinAgentAs,
  renameAgent,
  setAgentUnread,
  settleAgent,
  unpinAgent,
  unsettleAgent,
  type AgentInboxRow as Row,
  type AgentInboxSectionId,
  type AgentInboxView,
} from "@shared/agent-inbox";
import type { GitHubMergeResult } from "@shared/github";
import { WorkspaceIconGlyph } from "../workspace-icons";
import AgentInboxRow, { type AgentInboxShelf } from "./AgentInboxRow";
import AgentInboxMenu, { type AgentInboxMenuActions, type AgentInboxMenuView } from "./AgentInboxMenu";
import {
  copyPullRequestLink,
  deleteFromInbox,
  mergeFromInbox,
  settleMerged,
  type MergeConfirmRequest,
} from "./agentInboxActions";
import {
  getAgentInboxPrefs,
  undoAgentInbox,
  updateAgentInbox,
  useAgentInboxNotice,
  useAgentInboxPrefs,
} from "./agentInboxStore";
import { CheckIcon, ChevronRightIcon, DoneIcon, InputIcon, WorkingIcon } from "./agentInboxIcons";
import { pinHolders, standingPinKeys } from "./agentPins";
import { getAgentBoardSources, useAgentBoardSources } from "./agentBoardSources";
import type { PinHolder } from "./PinAsGrid";
import type { AgentBoardState } from "./useAgentBoard";
import { RAIL_VIEW_PANEL_ID } from "./railView";
import "./agent-inbox.css";

const MergePullRequestDialog = lazy(() =>
  import("../git/GitHubSection").then((module) => ({ default: module.MergePullRequestDialog })),
);

type ShelfId = AgentInboxSectionId;
// Needs you and Done hold what the unlabelled top list used to hold: their
// rows act as inbox rows, and the sections are open until the user folds
// them. Settled starts folded.
const SHELF_KIND: Record<ShelfId, AgentInboxShelf> = {
  needs: "inbox",
  working: "working",
  done: "inbox",
  settled: "settled",
};
const SHELVES = AGENT_INBOX_SECTIONS.map((section) => ({ ...section, shelf: SHELF_KIND[section.id] }));
// The one place a lane wears its state's colour (agent-inbox.css); Settled
// is put away and keeps the quiet grey.
const LANE_ICON: Record<ShelfId, typeof CheckIcon> = {
  needs: InputIcon,
  working: WorkingIcon,
  done: DoneIcon,
  settled: CheckIcon,
};
const SHELVES_KEY = "codara.rail.agents.shelves";
const DEFAULT_OPEN: Record<ShelfId, boolean> = { needs: true, working: true, done: true, settled: false };

function readShelves(): Record<ShelfId, boolean> {
  try {
    const raw = JSON.parse(window.localStorage.getItem(SHELVES_KEY) ?? "{}");
    const out = { ...DEFAULT_OPEN };
    for (const id of Object.keys(DEFAULT_OPEN) as ShelfId[]) if (typeof raw?.[id] === "boolean") out[id] = raw[id];
    return out;
  } catch {
    return { ...DEFAULT_OPEN };
  }
}

const NO_HOLDERS: ReadonlyMap<number, PinHolder> = new Map();
const UNDO_KEYS = /mac/i.test(navigator.platform) ? "⌘Z" : "Ctrl+Z";

interface Props extends AgentBoardState {
  view: AgentInboxView;
  workspaceInks: ReadonlyMap<string, string>;
}

interface MenuState {
  key: string;
  view: AgentInboxMenuView;
}

export default function AgentInboxList({ view, activeKey, navigate, workspaceInks }: Props) {
  const [shelves, setShelves] = useState(readShelves);
  const [focusKey, setFocusKey] = useState<string | null>(null);
  const [menu, setMenu] = useState<MenuState | null>(null);
  const [renaming, setRenaming] = useState<string | null>(null);
  // Rows whose subagents' list is open; closed on every start, like a fold.
  const [subagentsOpen, setSubagentsOpen] = useState<ReadonlySet<string>>(() => new Set());
  const [merging, setMerging] = useState<ReadonlySet<string>>(() => new Set());
  const [confirm, setConfirm] = useState<MergeConfirmRequest | null>(null);
  const [confirmResult, setConfirmResult] = useState<GitHubMergeResult | null>(null);
  const notice = useAgentInboxNotice();
  const prefs = useAgentInboxPrefs();
  const listRef = useRef<HTMLDivElement | null>(null);
  const menuAnchor = useRef<HTMLElement | null>(null);
  const pointAnchor = useRef<HTMLSpanElement | null>(null);
  const [point, setPoint] = useState<{ x: number; y: number } | null>(null);

  const sections = useMemo(
    () => SHELVES.map((section) => {
      const rows = view[section.id];
      return { ...section, rows, groups: groupInboxByWorkspace(rows) };
    }),
    [view],
  );
  const byKey = useMemo(() => {
    const map = new Map<string, { row: Row; shelf: AgentInboxShelf }>();
    for (const section of sections) for (const row of section.rows) map.set(row.key, { row, shelf: section.shelf });
    return map;
  }, [sections]);
  // Who holds each number, for the Pin as grid: sessions on the board,
  // workspaces, and sessions waiting in a workspace not opened yet. A number
  // none of them holds is free to take. Read while the menu is open only:
  // a waiting session's saved layout comes from storage.
  const boardSources = useAgentBoardSources();
  const boardRows = useMemo(() => [...byKey.values()].map((entry) => entry.row), [byKey]);
  const menuOpen = menu !== null;
  const holders = useMemo(
    () => (menuOpen ? pinHolders(prefs, boardRows, boardSources) : NO_HOLDERS),
    [menuOpen, prefs, boardRows, boardSources],
  );
  const boardRowsRef = useRef(boardRows);
  boardRowsRef.current = boardRows;
  // Merges finish after an await: they read the row as it is by then.
  const byKeyRef = useRef(byKey);
  byKeyRef.current = byKey;
  const latestRow = useCallback((key: string) => byKeyRef.current.get(key)?.row ?? null, []);
  const visible = useMemo(() => {
    const out: Row[] = [];
    for (const section of sections) {
      if (!shelves[section.id]) continue;
      for (const group of section.groups) out.push(...group.rows);
    }
    return out;
  }, [sections, shelves]);
  const tabStop =
    (focusKey && visible.some((row) => row.key === focusKey) && focusKey) ||
    (activeKey && visible.some((row) => row.key === activeKey) && activeKey) ||
    visible[0]?.key ||
    null;

  const toggleShelf = (id: ShelfId) => {
    setShelves((current) => {
      const next = { ...current, [id]: !current[id] };
      try {
        window.localStorage.setItem(SHELVES_KEY, JSON.stringify(next));
      } catch {
        /* best-effort */
      }
      return next;
    });
  };

  const onOpen = useCallback(
    (row: Row) => {
      updateAgentInbox((current) => setAgentUnread(current, row.key, false, Date.now()));
      navigate?.(row.card.origin?.target ?? row.card.target);
    },
    [navigate],
  );
  const onSettle = useCallback((row: Row) => {
    updateAgentInbox((current) => settleAgent(current, row.key, Date.now()), { keys: [row.key], text: "Settled" });
  }, []);
  const onRestore = useCallback((row: Row) => {
    if (!getAgentInboxPrefs().settled[row.key]) return;
    updateAgentInbox((current) => unsettleAgent(current, row.key), { keys: [row.key], text: "Un-settled" });
  }, []);
  const openMenu = useCallback((row: Row, at: { x: number; y: number } | null, view: AgentInboxMenuView = "main") => {
    if (at) {
      setPoint(at);
      menuAnchor.current = pointAnchor.current;
    } else {
      setPoint(null);
      menuAnchor.current =
        listRef.current?.querySelector<HTMLElement>(`[data-agent-card="${CSS.escape(row.key)}"]`) ?? null;
    }
    setMenu({ key: row.key, view });
  }, []);
  const onMenu = useCallback((row: Row, at: { x: number; y: number } | null) => openMenu(row, at), [openMenu]);
  const onToggleSubagents = useCallback((key: string) => {
    setSubagentsOpen((current) => {
      const next = new Set(current);
      if (!next.delete(key)) next.add(key);
      return next;
    });
  }, []);
  const onRename = useCallback((row: Row, name: string | null) => {
    setRenaming(null);
    if (name !== null) updateAgentInbox((current) => renameAgent(current, row.key, name));
    window.setTimeout(() => focusRow(row.key), 0);
  }, []);

  const startMerge = useCallback((row: Row) => {
    setMerging((current) => new Set(current).add(row.key));
    void mergeFromInbox(
      row,
      (request) => {
        setConfirmResult(null);
        setConfirm(request);
      },
      latestRow,
    ).finally(() =>
      setMerging((current) => {
        const next = new Set(current);
        next.delete(row.key);
        return next;
      }),
    );
  }, []);

  const actions = useMemo<AgentInboxMenuActions>(
    () => ({
      open: onOpen,
      merge: startMerge,
      settle: onSettle,
      restore: onRestore,
      pinAs: (row, number) =>
        updateAgentInbox((current) =>
          pinAgentAs(current, row.key, number, {
            conversations: row.pinKey !== row.key ? { [row.key]: row.pinKey } : undefined,
            onBoard: (key) => standingPinKeys(current, boardRowsRef.current, getAgentBoardSources()).has(key),
          }),
        ),
      unpin: (row) =>
        updateAgentInbox((current) =>
          unpinAgent(current, row.key, row.pinKey !== row.key ? { [row.key]: row.pinKey } : undefined),
        ),
      rename: (row) => setRenaming(row.key),
      unread: (row, unread) => updateAgentInbox((current) => setAgentUnread(current, row.key, unread, Date.now())),
      copyLink: (row) => {
        if (row.pullRequest) copyPullRequestLink(row.pullRequest);
      },
      remove: (row) => void deleteFromInbox(row),
    }),
    [onOpen, startMerge, onSettle, onRestore],
  );

  function focusRow(key: string | undefined): void {
    if (!key) return;
    listRef.current?.querySelector<HTMLButtonElement>(`[data-agent-card-open="${CSS.escape(key)}"]`)?.focus();
  }

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if ((event.ctrlKey || event.metaKey) && !event.shiftKey && !event.altKey && event.key.toLowerCase() === "z") {
      if (event.target instanceof HTMLInputElement) return;
      if (undoAgentInbox()) event.preventDefault();
      return;
    }
    const key = (event.target as HTMLElement).getAttribute?.("data-agent-card-open");
    if (!key) return;
    const index = visible.findIndex((row) => row.key === key);
    if (index < 0) return;
    let next: number | null = null;
    if (event.key === "ArrowDown") next = Math.min(visible.length - 1, index + 1);
    else if (event.key === "ArrowUp") next = Math.max(0, index - 1);
    else if (event.key === "Home") next = 0;
    else if (event.key === "End") next = visible.length - 1;
    if (next === null) return;
    event.preventDefault();
    focusRow(visible[next]?.key);
  };

  // A focused row that moves to another shelf is a new node, and one that
  // leaves the list (closed, folded away) is gone: either way focus would
  // drop to the top of the window. It goes back to the row, or to its
  // neighbour, so a keyboard user keeps their place.
  const focusWithin = useRef(false);
  const lastVisible = useRef<Row[]>(visible);
  useEffect(() => {
    const previous = lastVisible.current;
    lastVisible.current = visible;
    if (!focusWithin.current || !focusKey || !listRef.current) return;
    const focused = document.activeElement;
    if (focused && focused !== document.body) return;
    if (visible.some((row) => row.key === focusKey)) {
      focusRow(focusKey);
      return;
    }
    const index = previous.findIndex((row) => row.key === focusKey);
    const neighbour = visible[Math.min(Math.max(index, 0), visible.length - 1)];
    if (neighbour) focusRow(neighbour.key);
  }, [visible, focusKey]);

  const menuEntry = menu ? byKey.get(menu.key) ?? null : null;

  const renderRows = (id: ShelfId, shelf: AgentInboxShelf, rows: Row[], workspaceName: string) => (
    <ul className={`agent-inbox__rows is-${shelf}`} aria-label={workspaceName}>
      {rows.map((row) => (
        <AgentInboxRow
          key={row.key}
          row={row}
          shelf={shelf}
          compact={id === "done"}
          active={row.key === activeKey}
          focusable={row.key === tabStop}
          merging={merging.has(row.key)}
          renaming={renaming === row.key}
          subagentsOpen={subagentsOpen.has(row.key)}
          onToggleSubagents={onToggleSubagents}
          onOpen={onOpen}
          onMenu={onMenu}
          onSettle={onSettle}
          onRestore={onRestore}
          onRename={onRename}
          onFocusRow={setFocusKey}
        />
      ))}
    </ul>
  );

  return (
    <div
      ref={listRef}
      id={RAIL_VIEW_PANEL_ID}
      role="tabpanel"
      aria-labelledby="rail-view-tab-agents"
      className="agent-inbox"
      onKeyDown={onKeyDown}
      onFocus={() => {
        focusWithin.current = true;
      }}
      onBlur={(event) => {
        const next = event.relatedTarget as Node | null;
        if (next) {
          focusWithin.current = event.currentTarget.contains(next);
          return;
        }
        // No new target: the node was removed (focus is still ours to
        // place) or the user clicked away or left the window (it is not).
        const left = event.target as Node;
        window.setTimeout(() => {
          if (left.isConnected) focusWithin.current = false;
        }, 0);
      }}
    >
      <div className="agent-inbox__scroll">
        {view.total === 0 ? (
          <p className="agent-inbox__empty">
            No active agents. Start an agent session to see it here.
          </p>
        ) : (
          <>
            {sections.map((shelf) => {
              const { rows, groups } = shelf;
              const open = shelves[shelf.id];
              const headingId = `agent-inbox-shelf-${shelf.id}`;
              const LaneIcon = LANE_ICON[shelf.id];
              return (
                <section
                  key={shelf.id}
                  className={`agent-inbox__shelf is-${shelf.id}${rows.length ? "" : " is-empty"}`}
                  aria-labelledby={headingId}
                  data-agent-section={shelf.id}
                >
                  <h3 className="agent-inbox__shelf-heading">
                    <button
                      type="button"
                      id={headingId}
                      className="agent-inbox__shelf-btn"
                      aria-label={`${shelf.label}, ${rows.length}`}
                      aria-expanded={open}
                      onClick={() => toggleShelf(shelf.id)}
                    >
                      <span className="agent-inbox__shelf-icon" aria-hidden>
                        <LaneIcon size={14} />
                      </span>
                      <span className="agent-inbox__shelf-label">{shelf.label}</span>
                      <span className="agent-inbox__shelf-count">{rows.length}</span>
                      <span className="agent-inbox__shelf-chevron" aria-hidden>
                        <ChevronRightIcon size={11} />
                      </span>
                    </button>
                  </h3>
                  {open && groups.map((group) => (
                    <Fragment key={group.workspaceId}>
                      <h4
                        className="agent-inbox__workspace"
                        data-workspace-group={group.workspaceId}
                        data-selected={group.workspaceId === boardSources.activeWorkspaceId || undefined}
                        style={{ ["--folder-ink" as string]: workspaceInks.get(group.workspaceId) ?? "var(--accent-text)" }}
                        title={group.label}
                      >
                        <WorkspaceIconGlyph icon={group.rows[0].card.workspaceIcon} size={14} />
                        <span>{group.label}</span>
                      </h4>
                      {renderRows(shelf.id, shelf.shelf, group.rows, group.label)}
                    </Fragment>
                  ))}
                </section>
              );
            })}
          </>
        )}
      </div>
      <div className={`agent-inbox__foot${notice ? " is-shown" : ""}`} aria-live="polite">
        {notice ? (
          <span className="agent-inbox__notice" key={notice.id}>
            {notice.text},{" "}
            <button type="button" className="agent-inbox__undo" onClick={() => undoAgentInbox()}>
              {UNDO_KEYS} to undo
            </button>
          </span>
        ) : null}
      </div>
      <span
        ref={pointAnchor}
        className="agent-inbox__point"
        aria-hidden
        style={point ? { left: point.x, top: point.y } : undefined}
      />
      <AgentInboxMenu
        row={menuEntry?.row ?? null}
        anchorRef={menuAnchor}
        view={menu?.view ?? "main"}
        onView={(next) => setMenu((current) => (current ? { ...current, view: next } : current))}
        settled={menuEntry?.shelf === "settled"}
        unread={Boolean(menu && prefs.unread[menu.key] !== undefined)}
        holders={holders}
        onClose={() => setMenu(null)}
        actions={actions}
      />
      {confirm && (
        <Suspense fallback={null}>
          <MergePullRequestDialog
            cwd={confirm.cwd}
            repository={confirm.repository}
            pullRequest={confirm.pullRequest}
            previousResult={confirmResult}
            onResult={setConfirmResult}
            onClose={() => {
              setConfirm(null);
              setConfirmResult(null);
            }}
            onMerged={() => {
              settleMerged(confirm.key, confirm.repository, confirm.pullRequest.number, latestRow);
              setConfirm(null);
              setConfirmResult(null);
            }}
          />
        </Suspense>
      )}
    </div>
  );
}

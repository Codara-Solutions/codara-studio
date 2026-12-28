import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { KeyboardEvent as ReactKeyboardEvent, UIEvent } from "react";
import { createPortal } from "react-dom";
import { AGENT_CLI_LABELS } from "@shared/agent-cli-updates";
import {
  SESSION_NAME_MAX,
  SESSION_SEARCH_AGENT_LABEL,
  cleanSessionName,
  normalizeSessionSearchPreferences,
  relativeAge,
  sessionDayGroup,
  sessionLengthLabel,
  sessionQueryTerms,
  type SessionMatchKind,
  type SessionPreview,
  type SessionSearchAgent,
  type SessionSearchHit,
  type SessionSearchScope,
} from "@shared/session-search";
import { isRemotePath } from "@shared/remote";
import { usePreferences } from "../../preferences/usePreferences";
import { keyBelongsToOtherModal } from "../../shortcuts/modal-keys";
import AnchoredMenu from "../chat/composer/AnchoredMenu";
import { BackIcon, CloseIcon, PencilIcon, PinIcon, ReloadIcon } from "../icons";
import { unwrapIpcError } from "../../lib/ipc-error";
import SessionAgentMark from "./SessionAgentMark";
import LaunchViewSwitch from "./LaunchViewSwitch";
import type { LaunchView } from "./launch-view";
import { lastSessionView } from "./last-view";
import { SnippetText, TermsText } from "./SessionHighlight";
import SessionTranscriptDialog from "./SessionTranscriptDialog";
import { copySessionId, revealSessionTranscript } from "./session-actions";
import SessionTransfer from "./SessionTransfer";
import {
  SESSION_SCOPES,
  SESSION_AGENTS_KEY,
  SESSION_SCOPE_KEY,
  folderName,
  readSessionAgents,
  readSessionScope,
  rememberSessionChoice,
  sessionStatusLine,
} from "./session-list-shared";
import {
  bumpSessionLabels,
  useSessionLabelsRevision,
  useSessionSearchHost,
  type WorkerSessionsOffer,
} from "./sessionSearchStore";
import { publishSessionSearchStatus, useSessionSearchStatus } from "./useSessionSearchStatus";
import "./session-search.css";

// The session picker: past agent sessions in a list, beside the end of the
// highlighted conversation. Home and New session keep the same input mounted
// as three workspace recents expand into history. The rail and jump palette
// enter history directly. A worker offer starts with no row selected, so
// Enter starts the worker and a session is only resumed on purpose.

const PAGE = 50;
const DEBOUNCE_MS = 120;
const PREVIEW_DEBOUNCE_MS = 60;
const LIVE_REFRESH_MS = 3_000;
const PAGE_KEY_ROWS = 8;
const MATCH_LEAD_CHARS = 90;
const MENU_Z_INDEX = 130;
const RECENT_LABELS = { ...SESSION_SEARCH_AGENT_LABEL, ...AGENT_CLI_LABELS };

const canFork = (hit: SessionSearchHit) =>
  !hit.kept && hit.agent !== "antigravity" && hit.cwdExists;
const keptNotice = (hit: SessionSearchHit) =>
  `Kept copy: ${SESSION_SEARCH_AGENT_LABEL[hit.agent]} removed this session's file, so it can be read here but not resumed.`;
const isGone = (hit: SessionSearchHit) => !hit.cwdExists;
// Of an Antigravity conversation Codara reads only agy's summary row: its
// title and a preview. There is no transcript to show or reveal.
const summaryOnly = (agent: SessionSearchAgent) => agent === "antigravity";

function matchLabel(kind: SessionMatchKind, agent: SessionSearchAgent): string {
  if (kind === "name") return "Name";
  if (summaryOnly(agent)) return "Preview";
  return kind === "user" ? "You" : SESSION_SEARCH_AGENT_LABEL[agent];
}

function RenameField({
  value,
  onSave,
  onCancel,
}: {
  value: string;
  onSave: (name: string) => void;
  onCancel: () => void;
}) {
  const ref = useRef<HTMLInputElement | null>(null);
  // Enter takes focus away, and the blur that follows must not save twice.
  const finished = useRef(false);

  useEffect(() => {
    ref.current?.focus();
    ref.current?.select();
  }, []);

  const save = () => {
    if (finished.current) return;
    finished.current = true;
    onSave(ref.current?.value ?? value);
  };

  return (
    <input
      ref={ref}
      className="sp-rename"
      aria-label="Session name"
      data-testid="session-picker-rename"
      maxLength={SESSION_NAME_MAX}
      spellCheck={false}
      defaultValue={value}
      onBlur={save}
      onKeyDown={(event) => {
        event.stopPropagation();
        if (event.key === "Enter") {
          event.preventDefault();
          save();
        } else if (event.key === "Escape") {
          event.preventDefault();
          finished.current = true;
          onCancel();
        }
      }}
    />
  );
}

export default function SessionPicker({
  onClose,
  initialQuery = "",
  initialScope,
  offer = null,
  launcher,
  quick = false,
}: {
  onClose: () => void;
  initialQuery?: string;
  /** Where this opening looks. Only a click on a scope is remembered for next time. */
  initialScope?: SessionSearchScope;
  offer?: WorkerSessionsOffer | null;
  /** Home's list: a click opens the session the way it was last shown, and each row offers both ways. */
  quick?: boolean;
  launcher?: {
    cwd: string;
    expanded: boolean;
    expand: () => void;
    collapse: () => void;
  };
}) {
  const host = useSessionSearchHost();
  const labelsRevision = useSessionLabelsRevision();
  const { status, loaded } = useSessionSearchStatus();
  const { preferences, setPreference } = usePreferences();
  const prefs = normalizeSessionSearchPreferences(preferences.sessionSearch);

  const [details, setDetails] = useState(!quick);
  const [query, setQuery] = useState(initialQuery);
  const [transfer, setTransfer] = useState<{ source: string | null } | null>(null);
  const compact = launcher?.expanded === false;
  const listId = useId();
  const [scope, setScopeState] = useState<SessionSearchScope>(() =>
    launcher ? "workspace" : initialScope ?? readSessionScope(),
  );
  const [agentFilter, setAgentFilterState] = useState<SessionSearchAgent[]>(() =>
    offer ? [offer.runtime] : launcher || quick ? [] : readSessionAgents(),
  );
  const [hits, setHits] = useState<SessionSearchHit[]>([]);
  const [hasMore, setHasMore] = useState(false);
  const [correction, setCorrection] = useState<{ typed: string; query: string } | null>(null);
  const [searched, setSearched] = useState(false);
  const [loading, setLoading] = useState(false);
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [preview, setPreview] = useState<SessionPreview | null>(null);
  const [renaming, setRenaming] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  // The session a confirm is for and the files that check found for it: kept
  // together, because the selection can move while the check runs.
  const [deleting, setDeleting] = useState<SessionSearchHit | null>(null);
  const [forgetting, setForgetting] = useState<SessionSearchHit | null>(null);
  const [busy, setBusy] = useState(false);
  const [transcript, setTranscript] = useState<{ hit: SessionSearchHit; notice: string | null } | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());

  const dialogRef = useRef<HTMLElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  const tailRef = useRef<HTMLDivElement | null>(null);
  const moreRef = useRef<HTMLButtonElement | null>(null);
  const cancelDeleteRef = useRef<HTMLButtonElement | null>(null);
  const sequence = useRef(0);
  const restoreFocusRef = useRef<Element | null>(typeof document !== "undefined" ? document.activeElement : null);
  const chosenRef = useRef(false);
  // What the shown rows answer, and an Enter pressed before they caught up.
  const hitsAnswerRef = useRef<string | null>(null);
  const enterPendingRef = useRef<string | null>(null);
  const primaryRef = useRef<(hit: SessionSearchHit) => void>(() => undefined);
  // Ignore results already in flight when deletion completed.
  const deletedRef = useRef(new Set<string>());

  // A worker opens in its pane's folder, which need not be the workspace's.
  const scopeCwd = launcher?.cwd ?? offer?.cwd ?? host.workspaceCwd;
  const hasWorkspace = scopeCwd !== null;
  const effectiveScope: SessionSearchScope = hasWorkspace ? scope : "all";
  const enabledAgents = prefs.agents;
  const activeAgents = useMemo(
    () => agentFilter.filter((item) => enabledAgents.includes(item)),
    [agentFilter, enabledAgents],
  );
  const agentsKey = (activeAgents.length ? activeAgents : enabledAgents).join(",");
  // Hits for corrected words highlight those words, not the typo.
  const correctedQuery = correction?.typed === query ? correction.query : null;
  const terms = useMemo(() => sessionQueryTerms(correctedQuery ?? query), [correctedQuery, query]);
  const searching = terms.length > 0;
  const answerKey = `${compact}\n${query}\n${effectiveScope}\n${agentsKey}\n${scopeCwd ?? ""}`;
  const currentAnswer = hitsAnswerRef.current === answerKey;
  const selected = currentAnswer ? hits.find((hit) => hit.key === selectedKey) ?? null : null;
  const selectedOpen = selected ? (host.isSessionOpen?.(selected) ?? false) : false;
  // Antigravity conversations a running agy works in now (agy marks them not
  // fully idle). A pane here that names one is "open"; any other agy has it,
  // so resuming would start a second agy on the same conversation.
  const antigravityOn = !compact && prefs.enabled && enabledAgents.includes("antigravity");
  const [liveAntigravity, setLiveAntigravity] = useState<ReadonlySet<string>>(() => new Set());
  const [liveNoticeKey, setLiveNoticeKey] = useState<string | null>(null);
  useEffect(() => {
    if (!antigravityOn) return;
    let current = true;
    void window.spark.antigravity
      ?.liveConversations()
      .then((ids) => {
        if (current) setLiveAntigravity(new Set(ids));
      })
      .catch(() => undefined);
    return () => {
      current = false;
    };
  }, [antigravityOn]);
  const liveElsewhere = (hit: SessionSearchHit) =>
    hit.agent === "antigravity" && liveAntigravity.has(hit.sessionId) && !host.isSessionOpen?.(hit);
  const selectedLive = selected ? liveElsewhere(selected) : false;

  const setScope = (next: SessionSearchScope) => {
    launcher?.expand();
    setScopeState(next);
    if (!launcher && !quick) rememberSessionChoice(SESSION_SCOPE_KEY, next);
  };
  const toggleAgent = (item: SessionSearchAgent) => {
    const next = activeAgents.includes(item) ? activeAgents.filter((entry) => entry !== item) : [...activeAgents, item];
    setAgentFilterState(next);
    if (!launcher && !quick) rememberSessionChoice(SESSION_AGENTS_KEY, JSON.stringify(next));
  };
  const collapse = () => {
    setQuery("");
    setScopeState("workspace");
    setAgentFilterState([]);
    launcher?.collapse();
  };

  const firstToShow = useCallback(
    (rows: SessionSearchHit[], typed: boolean): string | null => {
      if (typed) return rows[0]?.key ?? null;
      if (offer) return null;
      // Pinned rows lead the list, but the likely next step is the latest
      // session that can actually be resumed from here.
      const likely = rows.find((hit) => !hit.pinned && !hit.kept && !isGone(hit) && !host.isSessionOpen?.(hit));
      return (likely ?? rows[0])?.key ?? null;
    },
    [host, offer],
  );

  const enabled = prefs.enabled && (!loaded || status.enabled);
  const run = useCallback(
    async (offset: number) => {
      if (!enabled) return;
      const id = ++sequence.current;
      setLoading(true);
      try {
        const result = await window.spark.sessionSearch.search({
          query,
          scope: effectiveScope,
          cwd: scopeCwd,
          agents: agentsKey ? (agentsKey.split(",") as SessionSearchAgent[]) : null,
          limit: compact ? 8 : PAGE,
          offset,
          pinnedFirst: !compact,
          wideSnippets: true,
        });
        if (id !== sequence.current) return;
        const available = result.hits.filter((hit) => !deletedRef.current.has(hit.key));
        const found = compact ? available.filter((hit) => !hit.kept && hit.cwd && hit.cwdExists).slice(0, 3) : available;
        setHits((current) => (offset === 0 ? found : [...current, ...found]));
        if (offset === 0) {
          setCorrection(result.correction ? { typed: query, query: result.correction.query } : null);
          const sameAnswer = hitsAnswerRef.current === answerKey;
          setSelectedKey((current) => {
            if (compact) return null;
            if (sameAnswer && (found.some((hit) => hit.key === current) || (offer && current === null))) return current;
            return firstToShow(found, sessionQueryTerms(query).length > 0);
          });
          hitsAnswerRef.current = answerKey;
          // An earlier search can answer while this one waits out its debounce.
          if (enterPendingRef.current === answerKey) {
            enterPendingRef.current = null;
            if (found[0]) primaryRef.current(found[0]);
          }
        }
        setHasMore(!compact && result.hasMore);
        setSearched(true);
        setNow(Date.now());
        if (!compact) publishSessionSearchStatus(result.status);
      } catch {
        if (id !== sequence.current) return;
        enterPendingRef.current = null;
        setNote("Could not search sessions. Try refreshing the list.");
        setSearched(true);
      } finally {
        if (id === sequence.current) setLoading(false);
      }
    },
    [query, effectiveScope, scopeCwd, agentsKey, answerKey, firstToShow, offer, enabled, compact],
  );

  useLayoutEffect(() => {
    if (enterPendingRef.current !== answerKey) enterPendingRef.current = null;
    // Invalidate a request as soon as the query changes, including during
    // debounce or a collapse. A late reply must never accept a queued Enter.
    return () => { sequence.current++; };
  }, [answerKey, enabled]);

  useEffect(() => {
    const timer = window.setTimeout(() => void run(0), query ? DEBOUNCE_MS : 0);
    return () => window.clearTimeout(timer);
  }, [run, query]);

  useEffect(() => {
    if (compact || !enabled) return;
    void window.spark.sessionSearch.refresh(false).then(publishSessionSearchStatus, () => undefined);
  }, [compact, enabled]);

  const indexing = status.phase === "indexing";
  const pastFirstPage = hits.length > PAGE;
  useEffect(() => {
    if (compact || !indexing || pastFirstPage) return;
    const timer = window.setInterval(() => void run(0), LIVE_REFRESH_MS);
    return () => window.clearInterval(timer);
  }, [indexing, pastFirstPage, run, compact]);
  const lastSyncAt = status.lastSyncAt;
  useEffect(() => {
    if (lastSyncAt !== null && !pastFirstPage) void run(0);
    // Only a finished pass triggers this; `run` changing has its own effect.
  }, [lastSyncAt]);

  // Another surface changed a label while this one was open.
  const seenRevision = useRef(labelsRevision);
  useEffect(() => {
    if (seenRevision.current === labelsRevision) return;
    seenRevision.current = labelsRevision;
    if (!pastFirstPage) void run(0);
  }, [labelsRevision, pastFirstPage, run]);

  useEffect(() => {
    if (launcher) return;
    const id = window.requestAnimationFrame(() => inputRef.current?.focus());
    return () => window.cancelAnimationFrame(id);
  }, []);

  useEffect(
    () => () => {
      if (launcher || chosenRef.current) return;
      const previous = restoreFocusRef.current;
      if (!(previous instanceof HTMLElement) || previous === document.body) return;
      window.requestAnimationFrame(() => {
        const active = document.activeElement;
        const lost = !active || active === document.body;
        if (lost && previous.isConnected) previous.focus({ preventScroll: true });
      });
    },
    [],
  );

  // A new selection cancels what the last one had going, and a field that
  // goes away must not leave the keyboard on nothing.
  useEffect(() => {
    setRenaming((was) => {
      if (was) window.requestAnimationFrame(() => inputRef.current?.focus());
      return false;
    });
    setDeleting(null);
    setForgetting(null);
    setMenuOpen(false);
  }, [selectedKey]);

  useEffect(() => {
    if (!selectedKey) {
      setPreview(null);
      return;
    }
    let alive = true;
    const timer = window.setTimeout(() => {
      void window.spark.sessionSearch.preview(selectedKey).then(
        (value) => {
          if (alive) setPreview(value);
        },
        () => {
          if (alive) setPreview(null);
        },
      );
    }, PREVIEW_DEBOUNCE_MS);
    return () => {
      alive = false;
      window.clearTimeout(timer);
    };
  }, [selectedKey]);

  // The end of the conversation is the part worth seeing first.
  useLayoutEffect(() => {
    if (tailRef.current) tailRef.current.scrollTop = tailRef.current.scrollHeight;
  }, [preview, selected?.key]);

  useEffect(() => {
    if (!note) return;
    const timer = window.setTimeout(() => setNote(null), note.length > 35 ? 10_000 : 2_400);
    return () => window.clearTimeout(timer);
  }, [note]);

  useLayoutEffect(() => {
    listRef.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: "nearest" });
  }, [selectedKey]);

  useEffect(() => {
    if (deleting || forgetting) cancelDeleteRef.current?.focus();
  }, [deleting, forgetting]);

  const focusSearch = () => window.requestAnimationFrame(() => {
    if (inputRef.current?.ariaExpanded === "true") inputRef.current.focus();
  });

  const finish = (action: () => void) => {
    chosenRef.current = true;
    onClose();
    action();
  };

  const showTranscript = (hit: SessionSearchHit, notice: string | null) => {
    // A key with focus on nothing belongs to the dialog opened last.
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
    setTranscript({ hit, notice });
  };

  const resumesInPane = (hit: SessionSearchHit) =>
    offer?.placement === "pane" && !hit.kept && !isGone(hit) && !host.isSessionOpen?.(hit) && !!host.canSplitSession?.(hit);

  const startNew = () => {
    if (offer) finish(offer.startNew);
  };

  const primary = (hit: SessionSearchHit, view?: LaunchView) => {
    if (busy) return;
    if (hit.kept) {
      showTranscript(hit, keptNotice(hit));
      return;
    }
    if (liveElsewhere(hit)) {
      setDetails(true);
      setSelectedKey(hit.key);
      setLiveNoticeKey(hit.key);
      return;
    }
    if (isGone(hit) && !host.isSessionOpen?.(hit)) {
      showTranscript(
        hit,
        hit.cwd
          ? `The folder ${hit.cwd} is no longer on this computer, so this session cannot be resumed. Its transcript is below, read only.`
          : "This session has no folder to resume in. Its transcript is below, read only.",
      );
      return;
    }
    const shown = quick ? view ?? lastSessionView(hit.agent, hit.sessionId, hit.cwd) : undefined;
    finish(() => (resumesInPane(hit) ? host.splitSession?.(hit) : host.openSession?.(hit, shown)));
  };
  primaryRef.current = primary;

  const moveSelection = (delta: number) => {
    if (!currentAnswer || hits.length === 0) return;
    const index = hits.findIndex((hit) => hit.key === selectedKey);
    const wanted = (index < 0 ? -1 : index) + delta;
    // Above the first row is back to starting new.
    if (offer && wanted < 0) {
      setSelectedKey(null);
      return;
    }
    const next = Math.max(0, Math.min(hits.length - 1, wanted));
    setSelectedKey(hits[next].key);
    if (hasMore && !loading && next >= hits.length - 3) void run(hits.length);
  };

  const onInputKey = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing) return;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      moveSelection(event.key === "ArrowDown" ? 1 : -1);
    } else if (event.key === "PageDown" || event.key === "PageUp") {
      event.preventDefault();
      moveSelection(event.key === "PageDown" ? PAGE_KEY_ROWS : -PAGE_KEY_ROWS);
    } else if (quick && event.key === "ArrowRight" && event.currentTarget.selectionStart === query.length) {
      const first = listRef.current?.querySelector<HTMLElement>(".sp-row.is-selected + .sp-views button");
      if (first) {
        event.preventDefault();
        first.focus();
      }
    } else if (event.key === "Enter") {
      event.preventDefault();
      const current = hitsAnswerRef.current === answerKey;
      if (event.altKey) {
        if (current && selected && canFork(selected)) finish(() => host.forkSession?.(selected));
      } else if (offer && (searching ? current && !selected && hits.length > 0 : !current || !selected)) {
        // Rows still catching up with an empty box must not turn this into a resume.
        startNew();
      } else if (!current) {
        // The rows are still those of an earlier query: open the first of this one's.
        enterPendingRef.current = answerKey;
      } else if (selected) {
        primary(selected);
      }
    }
  };

  const onViewKey = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const buttons = [...event.currentTarget.querySelectorAll("button")];
    const at = buttons.findIndex((button) => button === event.target);
    if (event.key === "ArrowRight") buttons[at + 1]?.focus();
    else if (event.key === "ArrowLeft") (buttons[at - 1] ?? inputRef.current)?.focus();
    else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      moveSelection(event.key === "ArrowDown" ? 1 : -1);
      inputRef.current?.focus();
    } else return;
    event.preventDefault();
  };

  const renamingRef = useRef(renaming);
  renamingRef.current = renaming;
  const menuOpenRef = useRef(menuOpen);
  menuOpenRef.current = menuOpen;
  const escapeRef = useRef<() => void>(() => undefined);
  escapeRef.current = () => {
    if (busy) return;
    if (deleting || forgetting) {
      setDeleting(null);
      setForgetting(null);
      focusSearch();
    } else if (query) {
      enterPendingRef.current = null;
      setQuery("");
      inputRef.current?.focus();
    } else if (launcher) {
      collapse();
    } else {
      onClose();
    }
  };
  const hasSelectionRef = useRef(false);
  hasSelectionRef.current = selected !== null;
  const inline = !!launcher;
  useEffect(() => {
    if (compact) return;
    const onKey = (event: KeyboardEvent) => {
      if ((event.key !== "Escape" && event.key !== "F2") || event.isComposing) return;
      const owner = inline ? dialogRef.current?.closest(".session-dialog, .session-home") : dialogRef.current;
      if (!owner || keyBelongsToOtherModal(event, owner)) return;
      if (owner.matches(".session-home") && event.target instanceof Node && !owner.contains(event.target)) return;
      // The field and the menu see this key after this capture handler, and it is theirs.
      if (renamingRef.current || menuOpenRef.current) return;
      event.preventDefault();
      event.stopPropagation();
      if (transfer) {
        if (event.key === "Escape") { setTransfer(null); focusSearch(); }
        return;
      }
      if (event.key === "Escape") escapeRef.current();
      else if (hasSelectionRef.current) setRenaming(true);
    };
    document.addEventListener("keydown", onKey, true);
    return () => document.removeEventListener("keydown", onKey, true);
  }, [compact, inline, transfer]);

  const refreshIndex = () => {
    void window.spark.sessionSearch.refresh(true).then(publishSessionSearchStatus, () => undefined);
    focusSearch();
  };

  const onListScroll = (event: UIEvent<HTMLDivElement>) => {
    const node = event.currentTarget;
    if (!currentAnswer || !hasMore || loading) return;
    if (node.scrollTop + node.clientHeight >= node.scrollHeight - 120) void run(hits.length);
  };

  const applyName = async (hit: SessionSearchHit, raw: string) => {
    setRenaming(false);
    focusSearch();
    const own = hit.originalTitle ?? hit.title;
    const clean = cleanSessionName(raw);
    const name = !clean || clean === own ? null : clean;
    if ((name ?? own) === hit.title) return;
    setHits((rows) =>
      rows.map((row) =>
        row.key === hit.key ? { ...row, title: name ?? own, originalTitle: name ? own : null } : row,
      ),
    );
    try {
      await window.spark.sessionSearch.setLabel(hit.key, { name });
      bumpSessionLabels();
    } catch {
      setNote("Could not save the name");
      void run(0);
    }
  };

  const togglePin = async (hit: SessionSearchHit) => {
    try {
      await window.spark.sessionSearch.setLabel(hit.key, { pinned: !hit.pinned });
      setNote(hit.pinned ? "Unpinned" : "Pinned");
      bumpSessionLabels();
    } catch {
      setNote("Could not save the pin");
    }
    focusSearch();
  };

  const removeResult = (hit: SessionSearchHit, message: string) => {
    deletedRef.current.add(hit.key);
    const rest = hits.filter((row) => row.key !== hit.key);
    const index = hits.findIndex((row) => row.key === hit.key);
    setHits((rows) => rows.filter((row) => row.key !== hit.key));
    setSelectedKey((key) => key === hit.key ? (rest[index] ?? rest[index - 1])?.key ?? null : key);
    setNote(message);
    bumpSessionLabels();
  };

  const deleteSession = async (hit: SessionSearchHit) => {
    if (busy || host.isSessionOpen?.(hit) || selected?.key !== hit.key) return;
    setBusy(true);
    try {
      const warnings = await window.spark.sessionSearch.deleteSession(hit.key);
      removeResult(hit, warnings.length ? "Session deleted. " + warnings.join(" ") : "Session deleted");
    } catch (err) {
      setNote(unwrapIpcError(err) || "Could not delete this session");
    } finally {
      setBusy(false);
      setDeleting(null);
      focusSearch();
    }
  };

  const forgetKept = async (hit: SessionSearchHit) => {
    setBusy(true);
    try {
      publishSessionSearchStatus(await window.spark.sessionSearch.forget(hit.key));
      removeResult(hit, "Kept copy forgotten");
    } catch {
      setNote("Could not finish forgetting this kept copy. Try again.");
    } finally {
      setBusy(false);
      setForgetting(null);
      focusSearch();
    }
  };

  const layer = (body: React.ReactNode) => {
    if (launcher) return (
      <section ref={dialogRef} aria-label="Session history" className={`sp-inline ${compact ? "sp-compact" : "sp-dialog"}`}>
        {body}
      </section>
    );
    return createPortal(
      <div className="ss-dialog-layer" role="presentation" onMouseDown={onClose}>
        <div className="spark-scrim spark-scrim--clear spark-scrim--palette" style={{ zIndex: 0 }} />
        <section
          ref={dialogRef}
          role="dialog"
          aria-modal="true"
          aria-label={offer ? `${SESSION_SEARCH_AGENT_LABEL[offer.runtime]} sessions` : quick ? "Past sessions" : "Resume a session"}
          data-testid="session-picker"
          className={`ss-dialog sp-dialog${details ? "" : " is-list"} spark-glass--strong spark-overlay-surface`}
          onMouseDown={(event) => event.stopPropagation()}
        >
          {body}
        </section>
      </div>,
      document.body,
    );
  };

  if (transfer && enabled) {
    const cwd = host.startTransfer ? host.workspaceCwd : null;
    return layer(<SessionTransfer key={cwd} source={transfer.source} cwd={cwd}
      back={() => { setTransfer(null); focusSearch(); }}
      start={(agent, text) => finish(() => host.startTransfer?.(agent, text))} />);
  }

  if (!enabled) {
    if (launcher) return (
      <div className="session-off">
        Session search is off.
        <button type="button" className="ss-link"
          onClick={() => void setPreference("sessionSearch", { ...prefs, enabled: true })}>Turn on</button>
      </div>
    );
    return layer(
      <div className="ss-empty sp-off">
        <p>Agent session search is off.</p>
        <p className="ss-empty__sub">
          Turn it on to search past Claude, Codex, Grok, Pi, Oh My Pi and Antigravity sessions. The index stays on this computer.
        </p>
        <button
          type="button"
          className="spark-btn is-primary"
          onClick={() => void setPreference("sessionSearch", { ...prefs, enabled: true })}
        >
          Turn on
        </button>
      </div>,
    );
  }

  const sessionsNoun =
    activeAgents.length === 1 ? `${SESSION_SEARCH_AGENT_LABEL[activeAgents[0]]} sessions` : "agent sessions";
  // Antigravity conversations are found by title and preview only, and the box says so.
  const searchedAgents = activeAgents.length > 0 ? activeAgents : enabledAgents;
  const summariesOnly = searchedAgents.length > 0 && searchedAgents.every(summaryOnly);
  const searchHint = summariesOnly ? "Search titles and previews" : "Search names and what was said";
  let lastHeading: string | null = null;
  const firstBuildRunning = status.firstBuild && (indexing || status.phase === "paused");
  const rows = currentAnswer ? hits : [];

  return (
    <>
      {layer(
        <>
          <div className="sp-left">
            <div className="sp-controls">
              <div className="sp-input">
                {launcher && !compact ? (
                  <button type="button" className="spark-icon-btn" title="Back to recent sessions (Esc)"
                    aria-label="Back to recent sessions" onClick={collapse}>
                    <BackIcon />
                  </button>
                ) : null}
                <div className="sp-field">
                  <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor"
                    strokeWidth="1.5" strokeLinecap="round" aria-hidden>
                    <circle cx="6.8" cy="6.8" r="4.8" /><path d="m10.5 10.5 3.5 3.5" />
                  </svg>
                  <input
                    ref={inputRef}
                    type="text"
                    role="combobox"
                    className="sp-search"
                    aria-label={summariesOnly ? "Search session titles and previews" : "Search session names and what was said"}
                    aria-expanded={!compact}
                    aria-controls={compact ? undefined : listId}
                    aria-activedescendant={selected ? `${listId}-${selected.key}` : undefined}
                    title={launcher ? "Search sessions (/)" : undefined}
                    aria-keyshortcuts={launcher ? "/" : undefined}
                    placeholder={searchHint}
                    spellCheck={false}
                    value={query}
                    onFocus={launcher?.expand}
                    onChange={(event) => setQuery(event.currentTarget.value)}
                    onKeyDown={onInputKey}
                  />
                  {compact && <kbd className="spark-kbd" aria-hidden>/</kbd>}
                  {query && (
                    <button type="button" className="spark-icon-btn" title="Clear search (Esc)" aria-label="Clear search"
                      onClick={() => { setQuery(""); focusSearch(); }}>
                      <CloseIcon size={12} />
                    </button>
                  )}
                </div>
              </div>
              <div className="sp-options">
                <div className="spark-segmented is-wrap sp-scopes" role="tablist" aria-label="Sessions from"
                  onKeyDown={(event) => {
                    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
                    const tabs = [...event.currentTarget.querySelectorAll<HTMLButtonElement>("button:enabled")];
                    const index = tabs.findIndex((tab) => tab === event.target);
                    event.preventDefault();
                    tabs[(index + (event.key === "ArrowRight" ? 1 : -1) + tabs.length) % tabs.length]?.focus();
                  }}>
                  {SESSION_SCOPES.map((entry) => {
                    const disabled = entry.id !== "all" && !hasWorkspace;
                    const isSelected = entry.id === effectiveScope;
                    return (
                      <button
                        key={entry.id}
                        type="button"
                        role="tab"
                        aria-selected={isSelected}
                        disabled={disabled}
                        title={disabled ? "Open a workspace to narrow the search to it" : entry.hint}
                        className={`spark-segmented-item${isSelected ? " is-selected" : ""}`}
                        onClick={() => {
                          setScope(entry.id);
                          focusSearch();
                        }}
                      >
                        {entry.label}
                      </button>
                    );
                  })}
                </div>
                {!launcher && !quick && <LaunchViewSwitch />}
              </div>
              {!compact && <div className="sp-agents" role="group" aria-label="Agent">
                {launcher && <span className="sp-filter-label">Filter by agent</span>}
                {enabledAgents.map((item) => {
                  const on = activeAgents.includes(item);
                  const label = SESSION_SEARCH_AGENT_LABEL[item];
                  return (
                    <button
                      key={item}
                      type="button"
                      className={`sp-agent${on ? " is-on" : ""}`}
                      aria-pressed={on}
                      aria-label={launcher ? `Filter by ${label}` : undefined}
                      title={`Filter by ${label}`}
                      onClick={() => {
                        toggleAgent(item);
                        focusSearch();
                      }}
                    >
                      <SessionAgentMark agent={item} size={launcher ? 14 : 12} />
                      {!launcher && label}
                    </button>
                  );
                })}
                <button
                  type="button"
                  className="spark-icon-btn sp-refresh"
                  aria-label="Refresh sessions"
                  title="Read new sessions now"
                  data-testid="session-picker-refresh"
                  disabled={indexing}
                  onClick={refreshIndex}
                >
                  <span className={indexing ? "ss-spin" : undefined} style={{ display: "inline-flex" }}>
                    <ReloadIcon size={12} />
                  </span>
                </button>
              </div>}
            </div>

            {compact ? <>
              <header className="session-recents"><h2>Recent sessions</h2></header>
              <div className="session-history">
                {rows.map((hit) => {
                  const open = host.isSessionOpen?.(hit);
                  const details = [RECENT_LABELS[hit.agent], hit.branch].filter(Boolean).join(" · ");
                  return (
                    <button type="button" key={hit.key} className="session-choice session-recent"
                      title={`${hit.title}\n${details}`} onClick={() => finish(() => host.openSession?.(hit))}>
                      <SessionAgentMark agent={hit.agent} size={14} />
                      <span>
                        <span>{hit.title}</span>
                        <small>{details}</small>
                      </span>
                      <small className={open ? "session-open" : undefined}>
                        {open ? "Open" : relativeAge(hit.lastAt, now)}
                      </small>
                    </button>
                  );
                })}
                {!rows.length && searched && (
                  <div className="ss-empty" role="status">
                    {firstBuildRunning ? "Indexing your agent sessions…" : "No recent sessions in this workspace."}
                  </div>
                )}
              </div>
            </> : <>
            {offer ? (
              <button
                type="button"
                className={`sp-new${selected ? "" : " is-selected"}`}
                data-testid="session-picker-new"
                onMouseDown={(event) => event.preventDefault()}
                onClick={startNew}
              >
                <SessionAgentMark agent={offer.runtime} />
                <span className="sp-new__title">New session</span>
                <span className="sp-new__where">{folderName(offer.cwd)}</span>
              </button>
            ) : null}

            {correctedQuery && rows.length > 0 ? (
              <p className="sp-correction" data-testid="session-picker-correction">
                Showing results for <strong>{correctedQuery}</strong>
              </p>
            ) : null}

            <div
              ref={listRef}
              id={listId}
              className="sp-list"
              role="listbox"
              aria-label="Agent sessions"
              aria-busy={loading}
              onScroll={onListScroll}
            >
              {rows.length === 0 && currentAnswer && searched ? (
                <div className="ss-empty">
                  {firstBuildRunning ? (
                    <p>Indexing your agent sessions…</p>
                  ) : query.trim() ? (
                    <>
                      <p>No sessions match “{query.trim()}”.</p>
                      {activeAgents.some(summaryOnly) ? (
                        <p className="ss-empty__sub">Antigravity sessions are searched by title and preview only.</p>
                      ) : null}
                      {effectiveScope !== "all" ? (
                        <button type="button" className="ss-link" onClick={() => setScope("all")}>
                          Search every project
                        </button>
                      ) : null}
                    </>
                  ) : (
                    <p>
                      {effectiveScope === "all"
                        ? `No ${sessionsNoun} on this computer yet.`
                        : effectiveScope === "workspace"
                          ? `No ${sessionsNoun} in this workspace yet.`
                          : `No ${sessionsNoun} in this project yet.`}
                    </p>
                  )}
                </div>
              ) : null}
              {rows.map((hit) => {
                const heading = searching ? null : hit.pinned ? "Pinned" : sessionDayGroup(hit.lastAt, now);
                const showHeading = heading !== null && heading !== lastHeading;
                lastHeading = heading;
                const said = hit.matches.find((match) => match.kind !== "name") ?? hit.matches[0] ?? null;
                return (
                  <div key={hit.key} role="presentation" className={quick ? "sp-quick" : undefined}>
                    {showHeading ? (
                      <div className="sp-heading" role="presentation">
                        {heading}
                      </div>
                    ) : null}
                    <div
                      id={`${listId}-${hit.key}`}
                      role="option"
                      aria-selected={hit.key === selectedKey}
                      className={`sp-row${hit.key === selectedKey ? " is-selected" : ""}${isGone(hit) ? " is-gone" : ""}${hit.kept ? " is-kept" : ""}`}
                      data-session-row={hit.key}
                      data-session-agent={hit.agent}
                      data-session-kept={hit.kept ? "true" : undefined}
                      data-match-kinds={hit.matches.map((match) => match.kind).join(" ")}
                      onMouseDown={(event) => event.preventDefault()}
                      onClick={() => {
                        if (quick) return primary(hit);
                        setSelectedKey(hit.key);
                        inputRef.current?.focus();
                      }}
                      onDoubleClick={quick ? undefined : () => primary(hit)}
                    >
                      <span className="sp-row__head">
                        <SessionAgentMark agent={hit.agent} />
                        <span className="sp-row__title">
                          <TermsText text={hit.title} terms={terms} />
                        </span>
                        {hit.pinned && searching ? (
                          <span className="sp-row__pin" aria-label="Pinned">
                            <PinIcon size={10} />
                          </span>
                        ) : null}
                        {hit.kept ? (
                          <span className="sp-row__kept" title={keptNotice(hit)}>
                            Kept copy
                          </span>
                        ) : null}
                        <span className="sp-row__age">{relativeAge(hit.lastAt, now)}</span>
                      </span>
                      {searching && said ? (
                        <span className="sp-row__line">
                          <span className="sp-row__who">{matchLabel(said.kind, hit.agent)}: </span>
                          <SnippetText snippet={said.snippet} />
                        </span>
                      ) : (
                        <span className="sp-row__line sp-row__line--meta">
                          {[isGone(hit) ? "folder gone" : "", hit.cwd && host.workspaceName?.(hit.cwd) || folderName(hit.cwd), hit.branch ?? ""]
                            .filter(Boolean)
                            .join(" · ")}
                        </span>
                      )}
                    </div>
                    {quick && !hit.kept && !isGone(hit) && (
                      <div className="sp-views" role="group" aria-label={`Open ${hit.title} in`} onKeyDown={onViewKey}>
                        {(isRemotePath(hit.cwd) ? ["terminal"] as const : ["chat", "terminal"] as const).map((view) => (
                          <button key={view} type="button" className="spark-btn" tabIndex={hit.key === selectedKey ? 0 : -1}
                            title={view === "chat" ? "Open in Chat" : isRemotePath(hit.cwd)
                              ? "Open in Terminal. Chat runs agents on this computer, so it cannot open a session of an SSH host." : "Open in Terminal"}
                            onMouseDown={(event) => event.preventDefault()}
                            onClick={() => primary(hit, view)}>
                            {view === "chat" ? "Chat" : "Terminal"}
                          </button>
                        ))}
                      </div>
                    )}
                  </div>
                );
              })}
              {hasMore ? <div className="ss-more">{loading ? "Loading…" : ""}</div> : null}
            </div>

            <div className="sp-status" data-session-search-phase={status.phase}>
              <span role="status" aria-live="polite" className={note ? "sp-status__note" : undefined}>{note ?? sessionStatusLine(status)}</span>
              {quick && <span className="sp-keys">↵ open · → Chat or Terminal</span>}
              {quick && <button type="button" className="ss-link" aria-pressed={details} onClick={() => { setDetails(!details); focusSearch(); }}>
                {details ? "Hide details" : "Details"}</button>}
              {!offer && <button type="button" className="ss-link" onClick={() => setTransfer({ source: null })}>Open handoff</button>}
            </div>
            </>}
          </div>

          {compact || !details ? null : selected ? (
            <div className="sp-detail" data-testid="session-picker-detail">
              <header className="sp-detail__head">
                <div className="sp-detail__title">
                  <SessionAgentMark agent={selected.agent} size={15} />
                  {renaming ? (
                    <RenameField
                      key={selected.key}
                      value={selected.title}
                      onSave={(name) => void applyName(selected, name)}
                      onCancel={() => {
                        setRenaming(false);
                        focusSearch();
                      }}
                    />
                  ) : (
                    <>
                      <h2>{selected.title}</h2>
                      <button
                        type="button"
                        className="spark-icon-btn"
                        aria-label="Rename"
                        title="Rename (F2)"
                        onClick={() => setRenaming(true)}
                      >
                        <PencilIcon size={12} />
                      </button>
                      {(!summaryOnly(selected.agent) || selected.kept) && !deleting && !forgetting ? (
                        <button
                          type="button"
                          className="spark-btn sp-delete"
                          disabled={busy || selectedOpen}
                          title={selectedOpen ? "Close the session’s tab before deleting it" : "Delete from this computer"}
                          onClick={() => selected.kept ? setForgetting(selected) : setDeleting(selected)}
                        >
                          {selected.kept ? "Forget kept copy…" : "Delete…"}
                        </button>
                      ) : null}
                    </>
                  )}
                </div>
                {selected.originalTitle ? (
                  <div className="sp-detail__was">
                    <span className="sp-detail__was-text">Was: {selected.originalTitle}</span>
                    <button
                      type="button"
                      className="ss-link"
                      onClick={() => void applyName(selected, selected.originalTitle ?? "")}
                    >
                      Use original
                    </button>
                  </div>
                ) : null}
                <dl className="sp-facts">
                  <div>
                    <dt>Agent</dt>
                    <dd>
                      {[SESSION_SEARCH_AGENT_LABEL[selected.agent], selected.model].filter(Boolean).join(" · ")}
                    </dd>
                  </div>
                  {selected.cwd ? (
                    <div>
                      <dt>Folder</dt>
                      <dd title={selected.cwd}>{folderName(selected.cwd)}</dd>
                    </div>
                  ) : null}
                  {selected.branch ? (
                    <div>
                      <dt>Branch</dt>
                      <dd>{selected.branch}</dd>
                    </div>
                  ) : null}
                  {summaryOnly(selected.agent) ? null : (
                    <div>
                      <dt>Length</dt>
                      <dd>
                        {[
                          `${selected.messageCount} ${selected.messageCount === 1 ? "message" : "messages"}`,
                          sessionLengthLabel(selected.startedAt, selected.lastAt),
                        ]
                          .filter(Boolean)
                          .join(" · ")}
                      </dd>
                    </div>
                  )}
                  <div>
                    <dt>Last</dt>
                    <dd>{relativeAge(selected.lastAt, now) || "unknown"}</dd>
                  </div>
                </dl>
                {selected.kept ? (
                  <p className="sp-detail__notice" data-testid="session-picker-kept">
                    {keptNotice(selected)}
                  </p>
                ) : selectedOpen ? (
                  <p className="sp-detail__notice">Open in a tab now, so resuming goes there.</p>
                ) : selectedLive ? (
                  <p className="sp-detail__notice" role="status" data-testid="session-picker-live">
                    {liveNoticeKey === selected.key
                      ? "Antigravity marks this conversation as busy. If no tab is running it, copy its id from the ⋯ menu and run agy --conversation <id>."
                      : "agy is working in this conversation now, so it is not resumed a second time."}
                  </p>
                ) : isGone(selected) ? (
                  <p className="sp-detail__notice">
                    Its folder is no longer on this computer, so it can be read but not resumed.
                  </p>
                ) : null}
              </header>

              {searching && selected.matches.length > 0 ? (
                <section className="sp-matches" aria-label="What matched" data-testid="session-picker-matches">
                  {selected.matches.map((match) => (
                    <div key={match.kind} className="sp-match" data-match-kind={match.kind}>
                      <span className="sp-match__kind">{matchLabel(match.kind, selected.agent)}</span>
                      <span className="sp-match__text">
                        <SnippetText snippet={match.snippet} lead={MATCH_LEAD_CHARS} />
                      </span>
                    </div>
                  ))}
                </section>
              ) : null}

              <div ref={tailRef} className="sp-tail" data-testid="session-picker-tail">
                {preview?.key === selected.key ? (
                  <>
                    {preview.total > preview.messages.length ? (
                      <div className="sp-earlier">
                        {preview.total - preview.messages.length} earlier{" "}
                        {preview.total - preview.messages.length === 1 ? "message" : "messages"}
                      </div>
                    ) : null}
                    {preview.messages.map((message, index) => (
                      <div key={index} className={`sp-msg is-${message.role}`}>
                        <TermsText text={message.text} terms={terms} />
                      </div>
                    ))}
                  </>
                ) : null}
              </div>

              {forgetting?.key === selected.key ? (
                <footer className="sp-actions sp-actions--confirm" data-testid="session-picker-confirm-forget">
                  <span className="sp-actions__ask">Permanently remove this kept copy, its name and its pin from Studio? This cannot be undone.</span>
                  <button
                    ref={cancelDeleteRef}
                    type="button"
                    className="spark-btn"
                    disabled={busy}
                    onClick={() => {
                      setForgetting(null);
                      focusSearch();
                    }}
                  >
                    Cancel
                  </button>
                  <button
                    type="button"
                    className="spark-btn is-danger"
                    disabled={busy}
                    onClick={() => void forgetKept(forgetting)}
                  >
                    Forget
                  </button>
                </footer>
              ) : deleting?.key === selected.key ? (
                <footer className="sp-actions sp-actions--confirm" data-testid="session-picker-confirm-delete">
                  <span className="sp-actions__ask">
                    <strong>Permanently delete this {SESSION_SEARCH_AGENT_LABEL[selected.agent]} session?</strong>
                    This removes the local transcript, matching history, search copy, name, pin and Catch-up notes.
                    It cannot be undone. Project files and shared memories stay. Logs, backups and remote copies may remain.
                  </span>
                  <button
                    ref={cancelDeleteRef}
                    type="button"
                    className="spark-btn"
                    disabled={busy}
                    onClick={() => {
                      setDeleting(null);
                      focusSearch();
                    }}
                  >
                    Cancel
                  </button>
                  <button
                    type="button"
                    className="spark-btn is-danger"
                    disabled={busy || selectedOpen}
                    onClick={() => void deleteSession(deleting)}
                  >
                    {busy ? "Deleting…" : "Delete permanently"}
                  </button>
                </footer>
              ) : (
                <footer className="sp-actions">
                  <button type="button" className="spark-btn is-primary" onClick={() => primary(selected)}>
                    {selected.kept
                      ? "Read kept copy"
                      : selectedLive
                        ? "Open in Antigravity"
                        : selectedOpen
                          ? "Go to its tab"
                          : isGone(selected)
                            ? "View transcript"
                            : resumesInPane(selected)
                              ? "Resume in a new pane"
                              : "Resume in a new tab"}
                    <kbd className="spark-kbd sp-actions__kbd">Enter</kbd>
                  </button>
                  {canFork(selected) ? (
                    <button
                      type="button"
                      className="spark-btn"
                      title="A new session from this one's history (Alt+Enter)"
                      onClick={() => finish(() => host.forkSession?.(selected))}
                    >
                      Fork
                    </button>
                  ) : null}
                  {!selected.kept && !selectedOpen && !selectedLive && !resumesInPane(selected) && host.canSplitSession?.(selected) ? (
                    <button
                      type="button"
                      className="spark-btn"
                      title="Resume it in a new pane beside this one"
                      onClick={() => finish(() => host.splitSession?.(selected))}
                    >
                      Split here
                    </button>
                  ) : null}
                  <span className="sp-actions__gap" />
                  {summaryOnly(selected.agent) || selected.kept ? null : (
                    <button type="button" className="spark-btn" onClick={() => showTranscript(selected, null)}>
                      Whole transcript
                    </button>
                  )}
                  <button
                    ref={moreRef}
                    type="button"
                    className="spark-icon-btn"
                    aria-label="More actions"
                    aria-haspopup="menu"
                    aria-expanded={menuOpen}
                    onClick={() => setMenuOpen((open) => !open)}
                  >
                    ⋯
                  </button>
                </footer>
              )}
            </div>
          ) : offer ? (
            <div className="sp-detail sp-detail--new">
              <div className="sp-new-detail">
                <SessionAgentMark agent={offer.runtime} size={20} />
                <h2>New {SESSION_SEARCH_AGENT_LABEL[offer.runtime]} session</h2>
                <p title={offer.cwd ?? undefined}>In {folderName(offer.cwd)}</p>
                {hits.length > 0 ? <p>Or press ↓ to pick up an earlier session from the list.</p> : null}
              </div>
              <footer className="sp-actions">
                <button type="button" className="spark-btn is-primary" onClick={startNew}>
                  Start session
                  <kbd className="spark-kbd sp-actions__kbd">Enter</kbd>
                </button>
              </footer>
            </div>
          ) : (
            <div className="sp-detail sp-detail--empty" />
          )}
        </>,
      )}

      <AnchoredMenu
        anchorRef={moreRef}
        open={menuOpen && selected !== null}
        onClose={(reason) => {
          setMenuOpen(false);
          if (reason === "escape") moreRef.current?.focus();
        }}
        className="spark-menu"
        role="menu"
        ariaLabel="Session actions"
        placement="above"
        align="end"
        zIndex={MENU_Z_INDEX}
        menuItems
      >
        {selected ? (
          <div className="ss-menu">
            {[
              {
                label: selected.pinned ? "Unpin" : "Pin",
                run: () => void togglePin(selected),
              },
              { label: "Rename", run: () => setRenaming(true) },
              ...(!selected.kept ? [{ label: "Continue on another machine…", run: () => setTransfer({ source: selected.key }) }] : []),
              { label: "Copy session id", run: () => void copySessionId(selected.sessionId).then(setNote) },
              ...(summaryOnly(selected.agent) || selected.kept
                ? []
                : [{ label: "Reveal transcript", run: () => void revealSessionTranscript(selected.key).then(setNote) }]),
            ].map((item) => (
              <button
                key={item.label}
                type="button"
                role="menuitem"
                className="spark-menu-item"
                onClick={() => {
                  setMenuOpen(false);
                  item.run();
                }}
              >
                {item.label}
              </button>
            ))}
          </div>
        ) : null}
      </AnchoredMenu>

      {transcript ? (
        <SessionTranscriptDialog
          sessionKey={transcript.hit.key}
          sessionId={transcript.hit.sessionId}
          query={correctedQuery ?? query}
          notice={transcript.notice}
          onClose={() => {
            setTranscript(null);
            focusSearch();
          }}
        />
      ) : null}
    </>
  );
}

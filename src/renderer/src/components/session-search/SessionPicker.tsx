import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { KeyboardEvent as ReactKeyboardEvent, UIEvent } from "react";
import { createPortal } from "react-dom";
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
import type { WorkerSessionSummary } from "@shared/types";
import { usePreferences } from "../../preferences/usePreferences";
import { keyBelongsToOtherModal } from "../../shortcuts/modal-keys";
import AnchoredMenu from "../chat/composer/AnchoredMenu";
import { PencilIcon, PinIcon, ReloadIcon } from "../icons";
import { unwrapIpcError } from "../../lib/ipc-error";
import SessionAgentMark from "./SessionAgentMark";
import LaunchViewSwitch from "./LaunchViewSwitch";
import {
  CORA_RUN_KIND_LABEL,
  coraDeleteBlock,
  coraDeleteConfirm,
  coraPrimary,
  coraRunFacts,
  type CoraRunFacts,
} from "./cora-runs";
import { SnippetText, TermsText } from "./SessionHighlight";
import SessionTranscriptDialog from "./SessionTranscriptDialog";
import { copySessionId, revealSessionTranscript } from "./session-actions";
import { sessionHandoffTargets } from "@shared/session-handoff";
import { continueMenuLabel } from "../../workers/session-continue";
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
// highlighted conversation. One box searches names and what either side said,
// and each result says which of those matched. Opened from the + menu and its
// chord, the rail's button (on this workspace), the jump palette (on what was
// typed there), and in front of every worker a + menu opens.
// There, nothing is selected at first and Enter starts the worker, so history
// never costs more than one key and a session is only resumed on purpose.

const PAGE = 50;
const DEBOUNCE_MS = 120;
const PREVIEW_DEBOUNCE_MS = 60;
const LIVE_REFRESH_MS = 3_000;
const PAGE_KEY_ROWS = 8;
const MATCH_LEAD_CHARS = 90;
const MENU_Z_INDEX = 130;

// A kept copy is text the index held on to after the agent removed the
// transcript: there is no file to resume, fork, reveal or delete.
const deletesTranscript = (hit: SessionSearchHit) =>
  !hit.kept && (hit.agent === "claude" || hit.agent === "codex" || hit.agent === "grok");
const canFork = (hit: SessionSearchHit) =>
  !hit.kept && (deletesTranscript(hit) || hit.agent === "pi") && hit.cwdExists;
const keptNotice = (hit: SessionSearchHit) =>
  `Kept copy: ${SESSION_SEARCH_AGENT_LABEL[hit.agent]} removed this session's file, so it can be read here but not resumed.`;
const isGone = (hit: SessionSearchHit) => hit.agent !== "cora" && !hit.cwdExists;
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
}: {
  onClose: () => void;
  initialQuery?: string;
  /** Where this opening looks. Only a click on a scope is remembered for next time. */
  initialScope?: SessionSearchScope;
  offer?: WorkerSessionsOffer | null;
}) {
  const host = useSessionSearchHost();
  const labelsRevision = useSessionLabelsRevision();
  const { status, loaded } = useSessionSearchStatus();
  const { preferences, setPreference } = usePreferences();
  const prefs = normalizeSessionSearchPreferences(preferences.sessionSearch);

  const [query, setQuery] = useState(initialQuery);
  const [scope, setScopeState] = useState<SessionSearchScope>(() => initialScope ?? readSessionScope());
  const [agentFilter, setAgentFilterState] = useState<SessionSearchAgent[]>(() =>
    offer ? [offer.runtime] : readSessionAgents(),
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
  // A Cora run has no session file: its run is deleted, so `session` is null.
  const [deleting, setDeleting] = useState<{ hit: SessionSearchHit; session: WorkerSessionSummary | null } | null>(null);
  const [forgetting, setForgetting] = useState<SessionSearchHit | null>(null);
  // What the selected Cora row is, read from its run: the index only has its words.
  const [coraInfo, setCoraInfo] = useState<{ key: string; facts: CoraRunFacts } | null>(null);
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
  // Deleted here but still in the index until the pass that notices is done.
  const deletedRef = useRef(new Set<string>());

  // A worker opens in its pane's folder, which need not be the workspace's.
  const scopeCwd = offer?.cwd ?? host.workspaceCwd;
  const hasWorkspace = scopeCwd !== null;
  const effectiveScope: SessionSearchScope = hasWorkspace ? scope : "all";
  const enabledAgents = prefs.agents;
  const activeAgents = useMemo(
    () => agentFilter.filter((item) => enabledAgents.includes(item)),
    [agentFilter, enabledAgents],
  );
  const agentsKey = activeAgents.join(",");
  // Hits for corrected words highlight those words, not the typo.
  const correctedQuery = correction?.typed === query ? correction.query : null;
  const terms = useMemo(() => sessionQueryTerms(correctedQuery ?? query), [correctedQuery, query]);
  const searching = terms.length > 0;
  const answerKey = `${query}\n${effectiveScope}\n${agentsKey}\n${scopeCwd ?? ""}`;
  const selected = hits.find((hit) => hit.key === selectedKey) ?? null;
  const selectedOpen = selected ? (host.isSessionOpen?.(selected) ?? false) : false;
  // Antigravity conversations a running agy works in now (agy marks them not
  // fully idle). A pane here that names one is "open"; any other agy has it,
  // so resuming would start a second agy on the same conversation.
  const antigravityOn = enabledAgents.includes("antigravity");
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
  const selectedCora = selected?.agent === "cora" && coraInfo?.key === selected.key ? coraInfo.facts : null;
  const coraNext = selectedCora ? coraPrimary(selectedCora) : null;
  const coraBlock = selectedCora?.exists ? coraDeleteBlock(selectedCora) : null;
  const selectedKeyRef = useRef(selectedKey);
  selectedKeyRef.current = selectedKey;

  const setScope = (next: SessionSearchScope) => {
    setScopeState(next);
    rememberSessionChoice(SESSION_SCOPE_KEY, next);
  };
  const toggleAgent = (item: SessionSearchAgent) => {
    const next = activeAgents.includes(item) ? activeAgents.filter((entry) => entry !== item) : [...activeAgents, item];
    setAgentFilterState(next);
    rememberSessionChoice(SESSION_AGENTS_KEY, JSON.stringify(next));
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

  const run = useCallback(
    async (offset: number) => {
      const id = ++sequence.current;
      setLoading(true);
      try {
        const result = await window.spark.sessionSearch.search({
          query,
          scope: effectiveScope,
          cwd: scopeCwd,
          agents: agentsKey ? (agentsKey.split(",") as SessionSearchAgent[]) : null,
          limit: PAGE,
          offset,
          pinnedFirst: true,
          wideSnippets: true,
        });
        if (id !== sequence.current) return;
        const found = result.hits.filter((hit) => !deletedRef.current.has(hit.key));
        setHits((current) => (offset === 0 ? found : [...current, ...found]));
        if (offset === 0) {
          setCorrection(result.correction ? { typed: query, query: result.correction.query } : null);
          const sameAnswer = hitsAnswerRef.current === answerKey;
          setSelectedKey((current) =>
            sameAnswer && (found.some((hit) => hit.key === current) || (offer !== null && current === null))
              ? current
              : firstToShow(found, sessionQueryTerms(query).length > 0),
          );
          hitsAnswerRef.current = answerKey;
          // An earlier search can answer while this one waits out its debounce.
          if (enterPendingRef.current === answerKey) {
            enterPendingRef.current = null;
            if (found[0]) primaryRef.current(found[0]);
          }
        }
        setHasMore(result.hasMore);
        setSearched(true);
        setNow(Date.now());
        publishSessionSearchStatus(result.status);
      } catch {
        if (id === sequence.current) setSearched(true);
      } finally {
        if (id === sequence.current) setLoading(false);
      }
    },
    [query, effectiveScope, scopeCwd, agentsKey, answerKey, firstToShow, offer],
  );

  useEffect(() => {
    if (enterPendingRef.current !== answerKey) enterPendingRef.current = null;
  }, [answerKey]);

  useEffect(() => {
    if (!status.enabled && loaded) return;
    const timer = window.setTimeout(() => void run(0), query ? DEBOUNCE_MS : 0);
    return () => window.clearTimeout(timer);
  }, [run, query, status.enabled, loaded]);

  useEffect(() => {
    void window.spark.sessionSearch.refresh(false).then(publishSessionSearchStatus, () => undefined);
  }, []);

  const indexing = status.phase === "indexing";
  const pastFirstPage = hits.length > PAGE;
  useEffect(() => {
    if (!indexing || pastFirstPage) return;
    const timer = window.setInterval(() => void run(0), LIVE_REFRESH_MS);
    return () => window.clearInterval(timer);
  }, [indexing, pastFirstPage, run]);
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
    const id = window.requestAnimationFrame(() => inputRef.current?.focus());
    return () => window.cancelAnimationFrame(id);
  }, []);

  useEffect(
    () => () => {
      if (chosenRef.current) return;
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

  // Undefined when the run could not be read: opening then goes the way it always did.
  const loadCoraFacts = useCallback(
    async (hit: SessionSearchHit): Promise<CoraRunFacts | undefined> => {
      const run = await window.spark.orchestration.getRun(hit.sessionId).catch(() => undefined);
      if (run === undefined) return undefined;
      // Null is "could not list the Looms", which blocks Delete rather than reading as "no Loom".
      const loomOwned = !!run?.automationId && !run.workflow;
      const jobs = loomOwned ? await window.spark.scheduler.list().catch(() => null) : [];
      return coraRunFacts(run, jobs, host.isSessionOpen?.(hit) ?? false);
    },
    [host],
  );

  const selectedHit = selected?.agent === "cora" ? selected : null;
  useEffect(() => {
    if (!selectedHit) return;
    let alive = true;
    void loadCoraFacts(selectedHit).then((facts) => {
      if (alive && facts) setCoraInfo({ key: selectedHit.key, facts });
    });
    return () => {
      alive = false;
    };
    // The row's key is its identity; a refreshed hit object for the same run reads nothing new.
  }, [selectedHit?.key, loadCoraFacts]);

  // The end of the conversation is the part worth seeing first.
  useLayoutEffect(() => {
    if (tailRef.current) tailRef.current.scrollTop = tailRef.current.scrollHeight;
  }, [preview]);

  useEffect(() => {
    if (!note) return;
    const timer = window.setTimeout(() => setNote(null), 2_400);
    return () => window.clearTimeout(timer);
  }, [note]);

  useLayoutEffect(() => {
    listRef.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: "nearest" });
  }, [selectedKey]);

  useEffect(() => {
    if (deleting || forgetting) cancelDeleteRef.current?.focus();
  }, [deleting, forgetting]);

  const focusSearch = () => window.requestAnimationFrame(() => inputRef.current?.focus());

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

  const openCora = async (hit: SessionSearchHit) => {
    const facts = coraInfo?.key === hit.key ? coraInfo.facts : await loadCoraFacts(hit);
    const next = facts ? coraPrimary(facts) : null;
    if (next?.action === "view") showTranscript(hit, next.notice);
    else finish(() => host.openSession?.(hit));
  };

  const primary = (hit: SessionSearchHit) => {
    if (hit.kept) {
      showTranscript(hit, keptNotice(hit));
      return;
    }
    if (hit.agent === "cora") {
      void openCora(hit);
      return;
    }
    if (liveElsewhere(hit)) {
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
    finish(() => (resumesInPane(hit) ? host.splitSession?.(hit) : host.openSession?.(hit)));
  };
  primaryRef.current = primary;

  const moveSelection = (delta: number) => {
    if (hits.length === 0) return;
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
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      moveSelection(event.key === "ArrowDown" ? 1 : -1);
    } else if (event.key === "PageDown" || event.key === "PageUp") {
      event.preventDefault();
      moveSelection(event.key === "PageDown" ? PAGE_KEY_ROWS : -PAGE_KEY_ROWS);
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

  const renamingRef = useRef(renaming);
  renamingRef.current = renaming;
  const menuOpenRef = useRef(menuOpen);
  menuOpenRef.current = menuOpen;
  const escapeRef = useRef<() => void>(() => undefined);
  escapeRef.current = () => {
    if (deleting || forgetting) {
      setDeleting(null);
      setForgetting(null);
      focusSearch();
    } else if (query) {
      enterPendingRef.current = null;
      setQuery("");
      focusSearch();
    } else {
      onClose();
    }
  };
  const hasSelectionRef = useRef(false);
  hasSelectionRef.current = selected !== null;
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if ((event.key !== "Escape" && event.key !== "F2") || keyBelongsToOtherModal(event, dialogRef.current)) return;
      // The field and the menu see this key after this capture handler, and it is theirs.
      if (renamingRef.current || menuOpenRef.current) return;
      event.preventDefault();
      event.stopPropagation();
      if (event.key === "Escape") escapeRef.current();
      else if (hasSelectionRef.current) setRenaming(true);
    };
    document.addEventListener("keydown", onKey, true);
    return () => document.removeEventListener("keydown", onKey, true);
  }, []);

  const refreshIndex = () => {
    void window.spark.sessionSearch.refresh(true).then(publishSessionSearchStatus, () => undefined);
    focusSearch();
  };

  const onListScroll = (event: UIEvent<HTMLDivElement>) => {
    const node = event.currentTarget;
    if (!hasMore || loading) return;
    if (node.scrollTop + node.clientHeight >= node.scrollHeight - 120) void run(hits.length);
  };

  // A Cora chat has a name of its own, which other surfaces and agents change
  // too, so a label beside it would go stale and hide theirs. The index learns
  // the new name from the run on the pass this starts, whose end refreshes the rows.
  const renameChat = async (hit: SessionSearchHit, name: string) => {
    setHits((rows) => rows.map((row) => (row.key === hit.key ? { ...row, title: name } : row)));
    try {
      await window.spark.orchestration.renameRun({ runId: hit.sessionId, title: name });
      void window.spark.sessionSearch.refresh(true).then(publishSessionSearchStatus, () => undefined);
    } catch {
      setNote("Could not save the name");
      void run(0);
    }
  };

  const applyName = async (hit: SessionSearchHit, raw: string) => {
    setRenaming(false);
    focusSearch();
    const own = hit.originalTitle ?? hit.title;
    const clean = cleanSessionName(raw);
    if (hit.agent === "cora") {
      if (clean && clean !== hit.title) await renameChat(hit, clean);
      return;
    }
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

  const forgetDeleted = async (hit: SessionSearchHit, message: string) => {
    deletedRef.current.add(hit.key);
    await window.spark.sessionSearch.setLabel(hit.key, { name: null, pinned: false }).catch(() => undefined);
    const index = hits.findIndex((row) => row.key === hit.key);
    const rest = hits.filter((row) => row.key !== hit.key);
    setHits(rest);
    setSelectedKey((rest[index] ?? rest[index - 1])?.key ?? null);
    setNote(message);
    void window.spark.sessionSearch.refresh(true).then(publishSessionSearchStatus, () => undefined);
    bumpSessionLabels();
  };

  // Delete can only remove what Settings' session list resolves, which leaves
  // out archived sessions and other accounts' homes. Found out before asking,
  // so nobody confirms a delete that cannot happen.
  const askToDelete = async (hit: SessionSearchHit) => {
    setBusy(true);
    try {
      if (hit.agent === "cora") {
        const facts = await loadCoraFacts(hit);
        if (selectedKeyRef.current !== hit.key) return;
        const block = facts ? coraDeleteBlock(facts) : "Could not read this run";
        if (facts) setCoraInfo({ key: hit.key, facts });
        if (block) setNote(block);
        else setDeleting({ hit, session: null });
        return;
      }
      const sessions = await window.spark.agentSession.listAll();
      if (selectedKeyRef.current !== hit.key) return;
      const session = sessions.find((item) => item.runtime === hit.agent && item.sessionId === hit.sessionId);
      if (session) setDeleting({ hit, session });
      else setNote("This session can't be deleted from here. Its transcript is unchanged.");
    } catch {
      setNote("Could not check this session's files");
    } finally {
      setBusy(false);
    }
  };

  // Read again at the last moment: the run may have started working since the confirm opened.
  const deleteCoraRun = async (hit: SessionSearchHit): Promise<string | null> => {
    const facts = await loadCoraFacts(hit);
    const block = facts ? coraDeleteBlock(facts) : "Could not read this run";
    if (block) {
      if (facts) setCoraInfo({ key: hit.key, facts });
      setNote(block);
      return null;
    }
    await window.spark.orchestration.deleteRun(hit.sessionId, { refuseLive: true });
    return "Run deleted";
  };

  const deleteSession = async ({ hit, session }: { hit: SessionSearchHit; session: WorkerSessionSummary | null }) => {
    setBusy(true);
    try {
      if (!session) {
        const done = await deleteCoraRun(hit);
        if (done) await forgetDeleted(hit, done);
        return;
      }
      const result = await window.spark.agentSession.delete({
        runtime: session.runtime,
        nativeClaudeProfileId: session.nativeClaudeProfileId,
        nativeCodexProfileId: session.nativeCodexProfileId,
        nativeGrokProfileId: session.nativeGrokProfileId,
        sessionId: session.sessionId,
        cwd: session.cwd,
        transcriptPath: session.transcriptPath,
        memoryScope: "none",
      });
      await forgetDeleted(hit, result.warnings.length > 0 ? result.warnings.join(" ") : "Session deleted");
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
      const index = hits.findIndex((row) => row.key === hit.key);
      const rest = hits.filter((row) => row.key !== hit.key);
      setHits(rest);
      setSelectedKey((rest[index] ?? rest[index - 1])?.key ?? null);
      setNote("Kept copy forgotten");
      bumpSessionLabels();
    } catch {
      setNote("Could not finish forgetting this kept copy. Try again.");
    } finally {
      setBusy(false);
      setForgetting(null);
      focusSearch();
    }
  };

  const layer = (body: React.ReactNode) =>
    createPortal(
      <div className="ss-dialog-layer" role="presentation" onMouseDown={onClose}>
        <div className="spark-scrim spark-scrim--clear spark-scrim--palette" style={{ zIndex: 0 }} />
        <section
          ref={dialogRef}
          role="dialog"
          aria-modal="true"
          aria-label={offer ? `${SESSION_SEARCH_AGENT_LABEL[offer.runtime]} sessions` : "Resume a session"}
          data-testid="session-picker"
          className="ss-dialog sp-dialog spark-glass--strong spark-overlay-surface"
          onMouseDown={(event) => event.stopPropagation()}
        >
          {body}
        </section>
      </div>,
      document.body,
    );

  if (loaded && !status.enabled) {
    return layer(
      <div className="ss-empty sp-off">
        <p>Agent session search is off.</p>
        <p className="ss-empty__sub">
          Turn it on to search past Claude, Codex, Grok, Pi and Antigravity sessions and run history. The index stays on this computer.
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

  return (
    <>
      {layer(
        <>
          <div className="sp-left">
            <div className="sp-controls">
              <input
                ref={inputRef}
                type="text"
                role="combobox"
                className="sp-search"
                aria-label={summariesOnly ? "Search session titles and previews" : "Search session names and what was said"}
                aria-expanded
                aria-controls="sp-listbox"
                aria-activedescendant={selected ? `sp-row-${selected.key}` : undefined}
                placeholder={searchHint}
                spellCheck={false}
                value={query}
                onChange={(event) => setQuery(event.currentTarget.value)}
                onKeyDown={onInputKey}
              />
              <div className="sp-options">
                <div className="spark-segmented is-wrap sp-scopes" role="tablist" aria-label="Sessions from">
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
                <LaunchViewSwitch />
              </div>
              <div className="sp-agents" role="group" aria-label="Agent">
                {enabledAgents.map((item) => {
                  const on = activeAgents.includes(item);
                  const label = item === "cora" ? "Runs" : SESSION_SEARCH_AGENT_LABEL[item];
                  return (
                    <button
                      key={item}
                      type="button"
                      className={`sp-agent${on ? " is-on" : ""}`}
                      aria-pressed={on}
                      title={label}
                      onClick={() => {
                        toggleAgent(item);
                        focusSearch();
                      }}
                    >
                      <SessionAgentMark agent={item} size={12} />
                      {label}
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
              </div>
            </div>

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

            {correctedQuery && hits.length > 0 ? (
              <p className="sp-correction" data-testid="session-picker-correction">
                Showing results for <strong>{correctedQuery}</strong>
              </p>
            ) : null}

            <div
              ref={listRef}
              id="sp-listbox"
              className="sp-list"
              role="listbox"
              aria-label="Agent sessions"
              aria-busy={loading}
              onScroll={onListScroll}
            >
              {hits.length === 0 && searched ? (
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
              {hits.map((hit) => {
                const heading = searching ? null : hit.pinned ? "Pinned" : sessionDayGroup(hit.lastAt, now);
                const showHeading = heading !== null && heading !== lastHeading;
                lastHeading = heading;
                const said = hit.matches.find((match) => match.kind !== "name") ?? hit.matches[0] ?? null;
                return (
                  <div key={hit.key} role="presentation">
                    {showHeading ? (
                      <div className="sp-heading" role="presentation">
                        {heading}
                      </div>
                    ) : null}
                    <div
                      id={`sp-row-${hit.key}`}
                      role="option"
                      aria-selected={hit.key === selectedKey}
                      className={`sp-row${hit.key === selectedKey ? " is-selected" : ""}${isGone(hit) ? " is-gone" : ""}${hit.kept ? " is-kept" : ""}`}
                      data-session-row={hit.key}
                      data-session-agent={hit.agent}
                      data-session-kept={hit.kept ? "true" : undefined}
                      data-match-kinds={hit.matches.map((match) => match.kind).join(" ")}
                      onMouseDown={(event) => event.preventDefault()}
                      onClick={() => {
                        setSelectedKey(hit.key);
                        inputRef.current?.focus();
                      }}
                      onDoubleClick={() => primary(hit)}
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
                          {[isGone(hit) ? "folder gone" : "", folderName(hit.cwd), hit.branch ?? ""]
                            .filter(Boolean)
                            .join(" · ")}
                        </span>
                      )}
                    </div>
                  </div>
                );
              })}
              {hasMore ? <div className="ss-more">{loading ? "Loading…" : ""}</div> : null}
            </div>

            <div className="sp-status" role="status" aria-live="polite" data-session-search-phase={status.phase}>
              {note ?? sessionStatusLine(status)}
            </div>
          </div>

          {selected ? (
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
                    </>
                  )}
                </div>
                {selected.originalTitle ? (
                  <div className="sp-detail__was">
                    <span className="sp-detail__was-text">Was: {selected.originalTitle}</span>
                    {selected.agent !== "cora" ? (
                      <button
                        type="button"
                        className="ss-link"
                        onClick={() => void applyName(selected, selected.originalTitle ?? "")}
                      >
                        Use original
                      </button>
                    ) : null}
                  </div>
                ) : null}
                <dl className="sp-facts">
                  {selectedCora?.exists ? (
                    <div>
                      <dt>Kind</dt>
                      <dd data-testid="session-picker-kind">{CORA_RUN_KIND_LABEL[selectedCora.kind]}</dd>
                    </div>
                  ) : null}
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
                ) : selected.agent === "cora" ? (
                  coraNext?.action === "view" || coraBlock ? (
                    <p className="sp-detail__notice" data-testid="session-picker-cora-notice">
                      {[coraNext?.action === "view" ? coraNext.notice : "", coraBlock ?? ""].filter(Boolean).join(" ")}
                    </p>
                  ) : null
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
                  <span className="sp-actions__ask">Forget this kept copy? Its text leaves this computer for good.</span>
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
              ) : deleting?.hit.key === selected.key ? (
                <footer className="sp-actions sp-actions--confirm" data-testid="session-picker-confirm-delete">
                  <span className="sp-actions__ask">
                    {deleting.session
                      ? "Delete this session's transcript from this computer?"
                      : selectedCora
                        ? coraDeleteConfirm(selectedCora)
                        : "Deletes this run and its saved output from this computer."}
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
                    disabled={busy}
                    onClick={() => void deleteSession(deleting)}
                  >
                    Delete
                  </button>
                </footer>
              ) : (
                <footer className="sp-actions">
                  <button type="button" className="spark-btn is-primary" onClick={() => primary(selected)}>
                    {selected.kept
                      ? "Read kept copy"
                      : selected.agent === "cora"
                        ? (coraNext?.label ?? "Open")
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
        onClose={() => setMenuOpen(false)}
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
              { label: "Copy session id", run: () => void copySessionId(selected.sessionId).then(setNote) },
              ...(summaryOnly(selected.agent) || selected.kept
                ? []
                : [{ label: "Reveal transcript", run: () => void revealSessionTranscript(selected.key).then(setNote) }]),
              // The conversation goes to another provider only on this click, so each entry names it.
              // A kept copy is read here and nowhere else: it is not offered to another agent.
              ...(host.continueSession && !selected.kept ? sessionHandoffTargets(selected) : []).map((target) => ({
                label: continueMenuLabel(target),
                run: () =>
                  void host.continueSession?.(selected, target).then((why) => (why ? setNote(why) : finish(() => undefined))),
              })),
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
            {selected.kept ? (
              <button
                type="button"
                role="menuitem"
                className="spark-menu-item is-danger"
                onClick={() => {
                  setMenuOpen(false);
                  setForgetting(selected);
                }}
              >
                Forget kept copy…
              </button>
            ) : (deletesTranscript(selected) && !selectedOpen) || (selectedCora?.exists && !coraBlock) ? (
              <button
                type="button"
                role="menuitem"
                className="spark-menu-item is-danger"
                onClick={() => {
                  setMenuOpen(false);
                  void askToDelete(selected);
                }}
              >
                Delete…
              </button>
            ) : null}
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

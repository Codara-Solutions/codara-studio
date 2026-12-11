import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type {
  Checkpoint,
  PlanValidation,
  RunMessageAttachment,
  RunQuestionOption,
  RunState,
} from "@shared/types";
import { makeId } from "@shared/ids";
import {
  buildChatTimeline,
  directTurnSearchText,
  findOpenQuestion,
  isToolRowTicking,
  offersSendNow,
  rendersAsDirectTurn,
  runtimeLabel,
  resumedByMessageId,
  stepStatusColor,
  summarizeWorkerWait,
  toolDurationLabel,
  workerAttemptDenominator,
  workerStatusColor,
  workerStatusLabel,
  type ChatTimelineItem,
  type ChatWorker,
} from "./timeline";
import { buildRunMaps, useNowTick, useRunReports, workerModelLabel } from "../runs/run-format";
import { runVerdict, VerdictPill, type StepVerdictKind } from "../runs/GraphNodes";
import Markdown, { MarkdownWorkspaceContext } from "./Markdown";
import { unwrapIpcError } from "../../lib/ipc-error";
import { chordToHint, mod } from "../../shortcuts/chord";
import { findMatchingRows, stepMatch } from "./conversation-search";
import { foldHoldsMatch, shouldCollapseUserMessage, splitSettledTurn } from "./turn-fold";
import { openAccountsSettings } from "./account-readiness";
import { retryableFailedCallId } from "./failed-turn";
import {
  compactPreview,
  formatToolPayload,
  toolActivityKind,
  toolCallHeadline,
  type ToolActivityKind,
  waitForWorkersTaskIds,
} from "./tool-labels";
import { toolFileDiff, type ToolFileChange } from "./tool-file-diff";
import { MemoryLearnedChips } from "./MemoryLearnedChip";
import {
  useRunExecutionRecord,
  type ExecutionBlock,
  type ExecutionToolCall,
  type ExecutionTurn,
} from "../../lib/useRunExecutionRecord";
import { Virtuoso, type VirtuosoHandle } from "react-virtuoso";
import { useEarlyListReveal } from "./list-reveal";
import { pickScrollAnchor, scrollPlaceLocation, useChatPlace, type ChatScrollPlace } from "./chat-place";
import { ConversationMinimap, createVisibleRangeStore, type ConversationMinimapEntry } from "./ConversationMinimap";
const DirectTurnWork = React.lazy(() => import("./DirectTurn"));

// The conversation stream for one chat. Renders human messages, Cora's own
// model/context activity, and worker steps as one ordered chat timeline.

type MessageItem = Extract<ChatTimelineItem, { kind: "message" }>;
export type ToolItem = Extract<ChatTimelineItem, { kind: "tool" }>;
export type StepItem = Extract<ChatTimelineItem, { kind: "step" }>;
type ActivityGroupItem = {
  kind: "activity-group";
  id: string;
  at: string;
  items: ToolItem[];
};
type ConversationItem = ChatTimelineItem | ActivityGroupItem;
// Everything a row reads. The row renderer below is a module function, so
// a value can only reach a row through here; Virtuoso re-renders the mounted
// rows when this object changes, and nothing else does.
type ConversationRenderContext = {
  readOnly: boolean;
  items: ConversationItem[];
  runId: string;
  openQuestionId: string | null;
  latestUndoableCheckpoint: Checkpoint | null;
  doneMarkerSparkMessageId: string | null;
  completionVerdict: StepVerdictKind;
  runBlocked: boolean;
  retryableCallId: string | null;
  sendNowOffered: boolean;
  executionByCallId: Map<string, ExecutionTurn>;
  finalAnswerByCallId: Map<string, string>;
  /** Row of the current find match, or -1. */
  findCurrentIndex: number;
  findQuery: string;
};

// Tool call streamed from a Claude/Codex/Pi backend via `chat.*`
// orchestration events, reconstructed by useRunExecutionRecord.
type LiveToolCall = ExecutionToolCall;

// Live worker composition for a `wait_for_workers` row, resolved against the
// current run. A context rather than a prop: the row sits four components deep
// inside the streamed execution trace, and a context read pierces the memo
// boundaries that keep the rest of the conversation from re-rendering.
const WorkerWaitContext = React.createContext<
  ((taskIds: string[]) => string | null) | null
>(null);

// Goes inside a worker: the panel swaps this conversation for the worker's own
// chat. Takes the row's logical worker id. A context for the same reason as
// WorkerWaitContext: worker rows sit inside memoized step cards.
export const WorkerOpenContext = React.createContext<((workerId: string) => void) | null>(null);

// The standalone worker rows folded into step cards (see foldStepWorkers),
// keyed by logical worker id. A context for the same reason as above.
export const StepWorkerRowsContext = React.createContext<Map<string, ToolItem>>(new Map());

export default function ChatConversation({
  run,
  cwd = null,
  onOpenWorker,
  findRequest = 0,
  readOnly = false,
}: {
  run: RunState;
  readOnly?: boolean;
  /** Workspace that relative file links in Cora's answers resolve against. */
  cwd?: string | null;
  /** Clicking a worker row in a step card goes inside that worker. */
  onOpenWorker?: (workerId: string) => void;
  /** Bumped by the panel's find chord; each change opens and focuses find. */
  findRequest?: number;
}) {
  // One durable projection owns both history hydration and live frames. Build
  // it before the timeline so completed conversational turns can omit their
  // otherwise-empty manager disclosure without guessing from prose.
  const execution = useRunExecutionRecord(run);
  const executionByCallId = useMemo(
    () => new Map(execution.turns.map((turn) => [turn.sparkCallId, turn])),
    [execution.turns],
  );
  // The only thing the timeline filter asks of the execution record is which
  // turns performed inspectable tool work. Reduced to a stable key, that answer
  // holds still across the ~12 stream flushes a second that rebuild
  // `execution.turns`, so a streamed token no longer rebuilds the whole
  // timeline. Same for the run: buildChatTimeline reads exactly the fields
  // below, so status/checkpoint/result churn no longer touches it either.
  const inspectableCallIds = useMemo(
    () =>
      execution.turns
        .filter((turn) => turn.blocks.some((block) => block.kind === "tool" || block.kind === "error"))
        .map((turn) => turn.sparkCallId),
    [execution.turns],
  );
  const inspectableKey = inspectableCallIds.join("\u0000");
  const inspectableCalls = useMemo(
    () => new Set(inspectableCallIds),
    // Keyed on the contents, not the array identity, which is rebuilt per flush.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [inspectableKey],
  );
  // Turns that streamed ANY real content (prose or tool work). A failed turn
  // with content is transcript the user must keep, never a "redundant retry
  // duplicate" — an interrupted long turn shares frozen inputMessageIds with
  // its parked retry, and hiding it would wipe the whole conversation view.
  const contentfulCallIds = useMemo(
    () => execution.turns.filter((turn) => turn.blocks.length > 0).map((turn) => turn.sparkCallId),
    [execution.turns],
  );
  const contentfulKey = contentfulCallIds.join(" ");
  const contentfulCalls = useMemo(
    () => new Set(contentfulCallIds),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [contentfulKey],
  );
  const { items, stepWorkerRows } = useMemo(
    () => {
      const folded = foldStepWorkers(
        buildChatTimeline(run).filter(
          (item) =>
            !isRedundantParkedBackendFailure(item, run, contentfulCalls) &&
            !isSupersededFailedManagerTurn(item, run) &&
            shouldRenderTimelineItem(item, inspectableCalls, execution.hydrated),
        ),
      );
      return { items: groupCompletedActivity(folded.items), stepWorkerRows: folded.workerRows };
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [
      execution.hydrated,
      inspectableCalls,
      contentfulCalls,
      run.humanMessages,
      run.sparkCalls,
      run.workerTasks,
      run.workerAttempts,
      run.steps,
      run.managerTurnRecovery,
      run.conversationEpoch,
      run.createdAt,
    ],
  );
  const openQuestion = useMemo(() => findOpenQuestion(run), [run]);
  // The failed turn the composer's Retry would re-run: the latest manager
  // call, only while the run is parked on it. Its card offers the same Retry.
  const retryableCallId = useMemo(() => retryableFailedCallId(run), [run]);
  // On a completed run, stamp a tiny "done" marker under the LAST Cora prose
  // message so the user sees the run finished without a separate completion
  // turn duplicating the answer. The id-matching keys the marker to that one
  // bubble; everything else renders unchanged.
  const doneMarkerSparkMessageId = useMemo(() => {
    if (run.status !== "complete") return null;
    for (let i = items.length - 1; i >= 0; i -= 1) {
      const item = items[i];
      if (item.kind !== "message") continue;
      if (item.author !== "spark") continue;
      if (item.messageKind === "decision") continue;
      return item.id;
    }
    return null;
  }, [items, run.status]);
  // The run-level verdict that rides alongside the "done" marker on a finished
  // run: a green VERIFIED/PERFECT when the cross-engine verifier confirmed the
  // work, a warn PARTIAL when it found gaps, a red FAILED, or the grey
  // "Unverified — accepted to avoid deadlock" pill when the run-store had to
  // force-accept past verification. Computed from the SAME runVerdict +
  // buildRunMaps + useRunReports the runs canvas uses, so the chat headline and
  // the graph agree byte-for-byte. useRunReports is a hook, so it runs every
  // render; the verdict derivation is memoised and gated on completion.
  const reportByAttempt = useRunReports(run);
  const completionVerdict = useMemo<StepVerdictKind>(() => {
    if (run.status !== "complete") return "none";
    return runVerdict(run, buildRunMaps(run), reportByAttempt);
  }, [run, reportByAttempt]);
  // Undo is only ever offered on the genuinely-last user message — and only
  // once its checkpoint has actually landed. Two reasons:
  //   1. "Undo my last message" is the only mental model that doesn't
  //      surprise: a click peels off exactly one user turn. Successive undos
  //      keep working backwards.
  //   2. Background-created checkpoints take ~a tick to land. If we matched
  //      "latest checkpoint that has a message" instead of "latest message
  //      that has a checkpoint", we'd briefly show the pill on the PREVIOUS
  //      user message right after a send, and a misclick there would wipe
  //      two messages instead of one.
  const latestUndoableCheckpoint = useMemo(() => {
    let lastUserMessageId: string | null = null;
    for (let i = run.humanMessages.length - 1; i >= 0; i -= 1) {
      const message = run.humanMessages[i];
      if (message.author !== "user") continue;
      if (message.resumeNote && resumedByMessageId(run.humanMessages, message)) continue;
      if (message.compaction || message.boardNote) return null;
      lastUserMessageId = message.id;
      break;
    }
    if (!lastUserMessageId) return null;
    return (
      (run.checkpoints ?? []).find(
        (entry) => entry.kind === "user-message" && entry.messageId === lastUserMessageId,
      ) ?? null
    );
  }, [run.checkpoints, run.humanMessages]);
  const virtuosoRef = useRef<VirtuosoHandle>(null);
  const conversationRef = useRef<HTMLDivElement>(null);
  // Where this chat was left when another chat tab replaced it (ChatStack
  // keeps one chat mounted). Held until the execution record hydrates, which
  // can add rows above the saved one and move its index.
  const place = useChatPlace();
  const [savedPlace] = useState(() => {
    const saved = place?.read()?.scroll;
    return saved && !saved.atBottom && saved.runId === run.id ? saved : null;
  });
  const restoreRef = useRef(savedPlace);
  const rowKeys = () => items.map(timelineItemKey);
  const initialPlace = restoreRef.current ? scrollPlaceLocation(restoreRef.current, run.id, rowKeys()) : null;
  const [readerAtBottom, setReaderAtBottom] = useState(() => initialPlace === null);
  const [openedAt] = useState(() => initialPlace?.index ?? null);
  // Virtuoso reads initialTopMostItemIndex for its opening jump a few frames
  // after mount, and the restore below clears initialPlace before then, so
  // the restored row stays the prop's value.
  const [restoredAt, setRestoredAt] = useState<ReturnType<typeof scrollPlaceLocation>>(null);
  // A saved row that only shows once the history loads (a Worked for row) is
  // not in the list yet. Mounted now, the list would open at the end and its
  // opening jump could land after the restore, so it mounts once the history
  // is in, opening on that row.
  const awaitingSavedRow = restoreRef.current !== null && initialPlace === null && !execution.hydrated;
  const readerAtBottomRef = useRef(readerAtBottom);
  readerAtBottomRef.current = readerAtBottom;
  const itemsRef = useRef(items);
  itemsRef.current = items;
  useEffect(() => {
    const saved = restoreRef.current;
    if (!saved || !execution.hydrated) return;
    restoreRef.current = null;
    const location = scrollPlaceLocation(saved, run.id, rowKeys());
    if (location) setRestoredAt(location);
    if (location && location.index !== openedAt) virtuosoRef.current?.scrollToIndex(location);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [execution.hydrated, items]);
  const capturePlace = useCallback((): ChatScrollPlace | null => {
    if (readerAtBottomRef.current) return { runId: run.id, atBottom: true };
    const scroller = conversationRef.current?.querySelector<HTMLElement>(":scope > [data-virtuoso-scroller]");
    const list = scroller?.querySelector<HTMLElement>(':scope > [data-viewport-type] > [data-testid="virtuoso-item-list"]');
    if (!scroller || !list) return null;
    const rows = Array.from(list.children as HTMLCollectionOf<HTMLElement>, (row) => {
      const rect = row.getBoundingClientRect();
      return { index: Number(row.dataset.index), top: rect.top, bottom: rect.bottom };
    }).filter((row) => Number.isInteger(row.index));
    const anchor = pickScrollAnchor(rows, scroller.getBoundingClientRect().top, (index) => {
      const item = itemsRef.current[index];
      return item ? timelineItemKey(item) : null;
    });
    return anchor ? { runId: run.id, atBottom: false, ...anchor } : null;
  }, [run.id]);
  // Read at each scroll stop too: a conversation hidden with display:none
  // (a worker opened over it) measures nothing when it unmounts.
  const lastPlaceRef = useRef<ChatScrollPlace | null>(null);
  // A layout cleanup runs while the rows are still in the document.
  useLayoutEffect(
    () => () => {
      const next = restoreRef.current ?? capturePlace() ?? lastPlaceRef.current;
      if (next) place?.save({ scroll: next });
    },
    [place, capturePlace],
  );
  // Scrolling must not re-render the conversation: both values change on
  // every scroll frame, and as state each change re-rendered this component,
  // the list and every mounted row. data-scrolling (which shows the
  // conversation map while the reader scrolls) is set on the node itself, and
  // the visible range lives in a store only the map reads.
  const handleIsScrolling = useCallback((isScrolling: boolean) => {
    const el = conversationRef.current;
    if (!el) return;
    if (isScrolling) el.dataset.scrolling = "true";
    else {
      delete el.dataset.scrolling;
      lastPlaceRef.current = capturePlace() ?? lastPlaceRef.current;
    }
  }, [capturePlace]);
  const [visibleRangeStore] = useState(createVisibleRangeStore);
  const handleMinimapSelect = useCallback((index: number) => {
    virtuosoRef.current?.scrollToIndex({ index, align: "start", behavior: "smooth" });
  }, []);

  // One durable projection owns history hydration and live frames. It
  // subscribes before loading events, buffers during hydration, merges by id,
  // and rejects stale run-switch loads. Chat, Session Inspector, and other run
  // surfaces now read the same ordered record.
  const finalAnswerByCallId = useMemo(() => {
    const answers = new Map<string, string>();
    for (const message of run.humanMessages) {
      if (message.author === "spark" && message.backendTurnId && message.intent === "answer") {
        answers.set(message.backendTurnId, message.message);
      }
    }
    return answers;
  }, [run.humanMessages]);
  // Virtuoso keeps mounted rows alive while its item count/key are stable.
  // Execution events and the durable answer arrive through independent IPC
  // updates, so a row can otherwise retain the itemContent closure from the
  // event-only render and briefly show the final prose twice. Context is the
  // virtualizer-supported reactive input for data that changes without adding
  // a row; changing it refreshes visible rows without remounting the list or
  // disturbing the reader's scroll position.
  // Find in this chat. Rows are virtualized, so the browser's own find cannot
  // see off-screen ones; this searches the row text in memory and scrolls the
  // match into view. Row text is only built while the bar is open.
  const [findOpen, setFindOpen] = useState(false);
  const [findQuery, setFindQuery] = useState("");
  const [findCurrent, setFindCurrent] = useState(-1);
  const findInputRef = useRef<HTMLInputElement | null>(null);
  const seenFindRequestRef = useRef(findRequest);
  useEffect(() => {
    if (findRequest === seenFindRequestRef.current) return;
    seenFindRequestRef.current = findRequest;
    setFindOpen(true);
    window.requestAnimationFrame(() => {
      findInputRef.current?.focus();
      findInputRef.current?.select();
    });
  }, [findRequest]);
  const findMatches = useMemo(() => {
    if (!findOpen) return [];
    const texts = items.map((item) =>
      conversationRowSearchText(item, executionByCallId, finalAnswerByCallId),
    );
    return findMatchingRows(texts, findQuery);
  }, [findOpen, findQuery, items, executionByCallId, finalAnswerByCallId]);
  const goToMatch = (position: number) => {
    setFindCurrent(position);
    const index = findMatches[position];
    if (index !== undefined) virtuosoRef.current?.scrollToIndex({ index, align: "center" });
  };
  const closeFind = () => {
    setFindOpen(false);
    setFindCurrent(-1);
  };
  const findCurrentIndex = findOpen && findCurrent >= 0 ? findMatches[findCurrent] ?? -1 : -1;
  // The result manifest is the worker's final-report envelope, written for
  // Cora to review, not for the reader. It no longer gets a row here: the
  // conversation keeps its one-line acknowledgement of a finished worker and
  // the full evidence stays on the technical surfaces (the Runs inspector's
  // "Result evidence" section and the RunsView header's checks count).
  const rowCount = items.length;
  const listKey = `${run.id}:${rowCount === 0 ? "empty" : "populated"}`;
  // Hydrating the execution record can add rows and change their heights, so
  // until it lands Virtuoso alone decides when the list shows.
  const listRevealed = useEarlyListReveal(conversationRef, listKey, rowCount > 0 && execution.hydrated);
  const minimapEntries = useMemo(() => buildConversationMinimap(items), [items]);
  // "New activity" only when something arrived after the reader left the
  // bottom; an old chat whose last answer is taller than the viewport opens
  // scrolled up with nothing new. The event count is ignored until history
  // hydrates, or the hydration itself would read as activity.
  const activityMark = execution.hydrated ? `${rowCount}:${execution.events.length}` : null;
  const leftBottomMarkRef = useRef<string | null>(null);
  const [newActivity, setNewActivity] = useState(false);
  useEffect(() => {
    if (readerAtBottom) {
      leftBottomMarkRef.current = null;
      setNewActivity(false);
      return;
    }
    if (activityMark === null) return;
    if (leftBottomMarkRef.current === null) leftBottomMarkRef.current = activityMark;
    else if (leftBottomMarkRef.current !== activityMark) setNewActivity(true);
  }, [readerAtBottom, activityMark]);
  const summarizeWait = useMemo(
    () => (taskIds: string[]) => summarizeWorkerWait(run, taskIds)?.label || null,
    [run],
  );

  const sendNowOffered = useMemo(() => offersSendNow(run), [run]);
  const openQuestionId = openQuestion?.id ?? null;
  const runBlocked = run.status === "blocked";
  const renderContext = useMemo<ConversationRenderContext>(
    () => ({
      items,
      runId: run.id,
      readOnly,
      openQuestionId: readOnly ? null : openQuestionId,
      latestUndoableCheckpoint: readOnly ? null : latestUndoableCheckpoint,
      doneMarkerSparkMessageId,
      completionVerdict,
      runBlocked,
      retryableCallId: readOnly ? null : retryableCallId,
      sendNowOffered,
      executionByCallId,
      finalAnswerByCallId,
      findCurrentIndex,
      findQuery,
    }),
    [
      items,
      run.id,
      readOnly,
      openQuestionId,
      latestUndoableCheckpoint,
      doneMarkerSparkMessageId,
      completionVerdict,
      runBlocked,
      retryableCallId,
      sendNowOffered,
      executionByCallId,
      finalAnswerByCallId,
      findCurrentIndex,
      findQuery,
    ],
  );

  return (
    <WorkerWaitContext.Provider value={summarizeWait}>
      <WorkerOpenContext.Provider value={onOpenWorker ?? null}>
      <StepWorkerRowsContext.Provider value={stepWorkerRows}>
      <MarkdownWorkspaceContext.Provider value={cwd || null}>
      <div
        ref={conversationRef}
        className="cora-conversation"
        style={SCROLL_STYLE}
        data-testid="cora-conversation"
        data-list-revealed={listRevealed ? "true" : undefined}
      >
        {rowCount === 0 ? (
          <div style={{ ...CONVERSATION_COLUMN_STYLE, padding: "24px 18px" }}><ConversationEmpty /></div>
        ) : awaitingSavedRow ? null : (
          <Virtuoso<unknown, ConversationRenderContext>
            // A selected run can first arrive as the empty run.created snapshot
            // and gain its first message a moment later. In an occluded Electron
            // window Virtuoso's zero-item measurement probe may never receive a
            // compositor frame, leaving the populated conversation blank. Remount
            // only across that empty -> populated boundary and seed enough rows
            // to paint without waiting for a probe.
            key={listKey}
            ref={virtuosoRef}
            context={renderContext}
            style={VIRTUOSO_STYLE}
            totalCount={rowCount}
            // Paint a full short conversation even if Electron has not yet
            // delivered Virtuoso a measurement frame. Twelve rows could stop
            // at an older turn (the chat-polish fixture landed on question 6)
            // and leave the actual final answer absent until a later resize.
            initialItemCount={Math.min(rowCount, 24)}
            defaultItemHeight={96}
            initialTopMostItemIndex={restoredAt ?? initialPlace ?? Math.max(0, rowCount - 1)}
            // "auto" (instant) rather than "smooth": while a turn streams, a new
            // frame lands several times a second, and queueing an animated
            // scroll for each one is exactly the compounding jank a pinned
            // reader feels as lag. An instant follow is imperceptible at the
            // bottom edge and never falls behind.
            followOutput={readerAtBottom ? "auto" : false}
            atBottomStateChange={setReaderAtBottom}
            isScrolling={handleIsScrolling}
            rangeChanged={visibleRangeStore.set}
            increaseViewportBy={VIRTUOSO_OVERSCAN}
            computeItemKey={conversationRowKey}
            itemContent={renderConversationRow}
            // "At bottom" must mean "you can actually SEE the last row", not
            // "the scroller is within 4px of its end" (Virtuoso's default):
            // with the tight default a reader a few pixels short of the end
            // would keep being offered the jump button and told there was new
            // activity while the last response sat fully in view.
            atBottomThreshold={72}
            // Holds the last message's hover line (MESSAGE_META_GAP) so it
            // never lands under the composer edge.
            components={VIRTUOSO_COMPONENTS}
          />
        )}
        <ConversationMinimap
          entries={minimapEntries}
          visibleRangeStore={visibleRangeStore}
          onSelect={handleMinimapSelect}
        />
        {findOpen && (
          <div className="cora-find-bar" role="search">
            <input
              ref={findInputRef}
              type="text"
              aria-label="Find in chat"
              placeholder="Find in chat"
              value={findQuery}
              onChange={(event) => {
                setFindQuery(event.currentTarget.value);
                setFindCurrent(-1);
              }}
              onKeyDown={(event) => {
                if (event.key === "Escape") {
                  event.preventDefault();
                  event.stopPropagation();
                  closeFind();
                } else if (event.key === "Enter") {
                  event.preventDefault();
                  goToMatch(stepMatch(findCurrent, event.shiftKey ? -1 : 1, findMatches.length));
                }
              }}
            />
            <span className="cora-find-bar__count" aria-live="polite">
              {findQuery.trim()
                ? findMatches.length === 0
                  ? "No results"
                  : findCurrent >= 0
                    ? `${findCurrent + 1} of ${findMatches.length}`
                    : `${findMatches.length} found`
                : ""}
            </span>
            <button
              type="button"
              aria-label="Previous match"
              title="Previous match (Shift+Enter)"
              disabled={findMatches.length === 0}
              onClick={() => goToMatch(stepMatch(findCurrent, -1, findMatches.length))}
            >
              ↑
            </button>
            <button
              type="button"
              aria-label="Next match"
              title="Next match (Enter)"
              disabled={findMatches.length === 0}
              onClick={() => goToMatch(stepMatch(findCurrent, 1, findMatches.length))}
            >
              ↓
            </button>
            <button type="button" aria-label="Close find" title="Close (Esc)" onClick={closeFind}>
              ×
            </button>
          </div>
        )}
        {rowCount > 0 && <div className="cora-conversation-topfade" aria-hidden />}
        {!readerAtBottom && rowCount > 0 && <div className="cora-conversation-fade" aria-hidden />}
        {!readerAtBottom && rowCount > 0 && (
          <button
            type="button"
            className={`cora-jump-latest${newActivity ? " has-new" : ""}`}
            onClick={() => virtuosoRef.current?.scrollToIndex({ index: rowCount - 1, align: "end", behavior: "smooth" })}
            aria-label={newActivity ? "New activity" : "Jump to latest"}
            title={newActivity ? "New activity, jump to latest" : "Jump to latest"}
          >
            <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden>
              <path d="M8 3v9.5M3.75 8.25 8 12.5l4.25-4.25" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
            {newActivity && <span className="cora-jump-latest__badge" aria-hidden />}
          </button>
        )}
      </div>
      </MarkdownWorkspaceContext.Provider>
      </StepWorkerRowsContext.Provider>
      </WorkerOpenContext.Provider>
    </WorkerWaitContext.Provider>
  );
}

function buildConversationMinimap(items: ConversationItem[]): ConversationMinimapEntry[] {
  const entries: ConversationMinimapEntry[] = [];
  for (let index = 0; index < items.length; index += 1) {
    const item = items[index];
    if (item.kind !== "message" || item.author !== "user") continue;
    let assistantText: string | null = null;
    for (let next = index + 1; next < items.length; next += 1) {
      const candidate = items[next];
      if (candidate.kind !== "message") continue;
      if (candidate.author === "user") break;
      if (candidate.author === "spark") {
        assistantText = minimapText(candidate.text);
        break;
      }
    }
    entries.push({
      id: item.id,
      index,
      userText: minimapText(item.text) || "User message",
      assistantText,
    });
  }
  return entries;
}

function minimapText(value: string): string {
  return value
    .replace(/```[\s\S]*?```/g, " code ")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/^[#>*+-]+\s*/gm, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 220);
}

function conversationRowKey(index: number, _data: unknown, context: ConversationRenderContext): string {
  const item = context.items[index];
  return item ? timelineItemKey(item) : "live";
}

// A module function, not a closure: a row can read only its context, so no
// value the component computes can be left out of what refreshes it.
function renderConversationRow(index: number, _data: unknown, context: ConversationRenderContext) {
  const { items, retryableCallId } = context;
  const item = items[index];
  const rowKind = item?.kind === "activity-group" ? "work" : item?.kind ?? "empty";
  return (
    <div
      className="cora-conversation-column"
      data-cora-conversation-column
      style={{
        ...CONVERSATION_COLUMN_STYLE,
        paddingTop: index === 0 ? 20 : 0,
        // Padding, not margin: the virtualizer measures each row's
        // box, and a child margin would collapse out of it.
        paddingBottom: rowGapBelow(item, items[index + 1]),
      }}
    >
      <div
        className={`cora-timeline-row cora-timeline-row--${rowKind}${
          context.findCurrentIndex === index ? " is-find-current" : ""
        }`}
        data-timeline-kind={rowKind}
      >
        {item?.kind === "message" ? (
          <MessageTurn
            readOnly={context.readOnly}
            item={item}
            runId={context.runId}
            openQuestionId={context.openQuestionId}
            checkpoint={
              context.latestUndoableCheckpoint?.messageId === item.id ? context.latestUndoableCheckpoint : null
            }
            showDoneMarker={context.doneMarkerSparkMessageId === item.id}
            completionVerdict={context.completionVerdict}
            runBlocked={context.runBlocked}
            failureCardShown={retryableCallId !== null}
            sendNowOffered={context.sendNowOffered}
            findCurrent={context.findCurrentIndex === index}
          />
        ) : item?.kind === "tool" ? (
          <ToolActivityRow
            item={item}
            findQuery={context.findCurrentIndex === index ? context.findQuery : ""}
            retryRunId={
              retryableCallId && item.activity === "manager" && timelineSparkCallId(item) === retryableCallId
                ? context.runId
                : undefined
            }
            executionTurn={
              item.activity === "manager" ? context.executionByCallId.get(timelineSparkCallId(item)) : undefined
            }
            // The durable final answer belongs to the turn's LAST
            // slice: earlier slices of a question-split turn ended
            // before the answer streamed.
            finalAnswer={
              item.activity === "manager" && !item.traceWindow?.to
                ? context.finalAnswerByCallId.get(timelineSparkCallId(item))
                : undefined
            }
          />
        ) : item?.kind === "activity-group" ? (
          <ActivityGroup item={item} />
        ) : item ? (
          <StepCard item={item} />
        ) : null}
      </div>
    </div>
  );
}

function timelineItemKey(item: ConversationItem): string {
  return `${item.kind}:${item.id}`;
}

// Everything a reader could see in a row, as one searchable string.
function conversationRowSearchText(
  item: ConversationItem,
  executionByCallId: Map<string, ExecutionTurn>,
  finalAnswerByCallId: Map<string, string>,
): string {
  if (item.kind === "message") return item.text;
  if (item.kind === "step") {
    // A direct turn shows none of its step's title or goal.
    if (item.direct && rendersAsDirectTurn(item)) return directTurnSearchText(item.workers);
    return [item.title, item.goal, ...item.workers.map((worker) => worker.title)].join("\n");
  }
  const tools = item.kind === "activity-group" ? item.items : [item];
  const parts: string[] = [];
  for (const tool of tools) {
    parts.push(tool.title, tool.detail ?? "");
    if (tool.activity !== "manager") continue;
    const callId = timelineSparkCallId(tool);
    for (const block of executionByCallId.get(callId)?.blocks ?? []) {
      if (block.kind === "text") parts.push(block.text);
      else if (block.kind === "tool") parts.push(block.toolName);
      else if (block.kind === "error") parts.push(block.message);
    }
    parts.push(finalAnswerByCallId.get(callId) ?? "");
  }
  return parts.join("\n");
}

// The SparkCall backing a manager row. Rows written since the field existed
// carry it directly; older persisted timelines still derive it from the id.
function timelineSparkCallId(item: ToolItem): string {
  if (item.sparkCallId) return item.sparkCallId;
  return item.id.startsWith("spark-call:")
    ? item.id.slice("spark-call:".length)
    : item.id;
}

// The slice of a turn's execution trace a (possibly question-split) manager
// row owns: a half-open [from, to) window over block timestamps. Rows without
// a window own the whole trace.
function blocksInTraceWindow(
  blocks: ExecutionBlock[],
  window: ToolItem["traceWindow"],
): ExecutionBlock[] {
  if (!window) return blocks;
  return blocks.filter(
    (block) =>
      (!window.from || block.at >= window.from) &&
      (!window.to || block.at < window.to),
  );
}

function shouldRenderTimelineItem(
  item: ChatTimelineItem,
  inspectableCalls: ReadonlySet<string>,
  executionHydrated: boolean,
): boolean {
  if (
    item.kind !== "tool" ||
    item.activity !== "manager" ||
    item.status !== "completed" ||
    toolMetaValue(item, "Mode") !== "chat"
  ) {
    return true;
  }

  // A plain conversational answer (for example "Hello!") has only streamed
  // text plus a backend/session note. Its answer is already a first-class chat
  // message; a separate "Worked for…" disclosure adds empty chrome. Retain
  // completed manager disclosures only when the turn performed inspectable
  // tool work. Failed and in-flight turns are handled by the early return.
  if (!executionHydrated) return false;
  return inspectableCalls.has(timelineSparkCallId(item));
}

// Older builds persisted a synthesized "<backend> backend error" as a Cora
// message as well as the failed SparkCall. A recoverable parked turn already
// has an authoritative failed-call row and a Retry surface; rendering that
// legacy message creates the duplicate error card seen in the original run.
// New failures are never appended as dialogue by run-store, but hide the old
// duplicate while its exact recovery token is still current.
function isRedundantParkedBackendFailure(
  item: ChatTimelineItem,
  run: RunState,
  contentfulCalls: Set<string>,
): boolean {
  const recovery = run.managerTurnRecovery;
  if (!recovery) return false;

  // Each quiet native retry is a separate SparkCall for auditability. Once
  // that lineage parks, show only its final failed row (the one the recovery
  // token names), not one identical "Turn failed" row per bounded attempt.
  if (
    item.kind === "tool" &&
    item.activity === "manager" &&
    item.status === "failed"
  ) {
    const itemCallId = timelineSparkCallId(item);
    if (itemCallId === recovery.failedSparkCallId) return false;
    // A failed turn that streamed real content is a transcript, not one of
    // the identical quiet-retry rows this filter exists to collapse (an
    // interrupted long turn shares its frozen inputMessageIds with the
    // parked retry, and suppressing it hid the whole conversation).
    if (itemCallId && contentfulCalls.has(itemCallId)) return false;
    const itemCall = run.sparkCalls.find((call) => call.id === itemCallId);
    const failedCall = run.sparkCalls.find(
      (call) => call.id === recovery.failedSparkCallId,
    );
    const itemInputs = itemCall?.inputMessageIds;
    const failedInputs = failedCall?.inputMessageIds;
    return Boolean(
      itemCall &&
        failedCall &&
        itemCall.status === "failed" &&
        failedCall.status === "failed" &&
        itemCall.mode === failedCall.mode &&
        (itemCall.conversationEpoch ?? 0) ===
          (failedCall.conversationEpoch ?? 0) &&
        itemInputs &&
        failedInputs &&
        itemInputs.length > 0 &&
        itemInputs.length === failedInputs.length &&
        itemInputs.every((id, index) => id === failedInputs[index]),
    );
  }

  if (item.kind !== "message" || item.author !== "spark") return false;
  if (!backendFailureDetails(cleanLegacySparkOutput(item.text))) return false;
  if (item.backendTurnId) return item.backendTurnId === recovery.failedSparkCallId;
  if (item.targetTurnId) return item.targetTurnId === recovery.failedSparkCallId;
  return true;
}

// Once the user retries a failed turn, the replacement SparkCall carries the
// same frozen inputMessageIds. The old "Turn failed" row is then superseded:
// while the retry runs the live row speaks for the turn, and after it succeeds
// the failure is history the user already acted on. A retry that itself fails
// keeps its own failed row visible.
function isSupersededFailedManagerTurn(
  item: ChatTimelineItem,
  run: RunState,
): boolean {
  if (item.kind !== "tool" || item.activity !== "manager" || item.status !== "failed") {
    return false;
  }
  const itemCall = run.sparkCalls.find(
    (call) => call.id === timelineSparkCallId(item),
  );
  const inputs = itemCall?.inputMessageIds;
  if (!itemCall || !inputs || inputs.length === 0) return false;
  return run.sparkCalls.some(
    (call) =>
      call !== itemCall &&
      call.status !== "failed" &&
      call.mode === itemCall.mode &&
      call.purpose !== "compaction" &&
      (call.conversationEpoch ?? 0) === (itemCall.conversationEpoch ?? 0) &&
      call.createdAt >= itemCall.createdAt &&
      call.inputMessageIds?.length === inputs.length &&
      call.inputMessageIds.every((id, index) => id === inputs[index]),
  );
}

function groupCompletedActivity(items: ChatTimelineItem[]): ConversationItem[] {
  const grouped: ConversationItem[] = [];
  let buffer: ToolItem[] = [];

  const flush = () => {
    if (buffer.length === 1) {
      grouped.push(buffer[0]);
    } else if (buffer.length > 1) {
      const first = buffer[0];
      const last = buffer[buffer.length - 1];
      grouped.push({
        kind: "activity-group",
        id: `${first.id}:${last.id}:${buffer.length}`,
        at: first.at,
        items: buffer,
      });
    }
    buffer = [];
  };

  for (const item of items) {
    if (item.kind === "tool" && item.activity !== "manager" && item.status === "completed" && item.tone === "done") {
      buffer.push(item);
      continue;
    }
    flush();
    grouped.push(item);
  }

  flush();
  return grouped;
}

// One vertical rhythm for the whole stream: a wide gap before each user turn,
// a medium one between the parts of Cora's answer, and almost none between
// consecutive activity rows so they read as one list.
const TURN_GAP = 28;
const IN_TURN_GAP = 14;
const ACTIVITY_GAP = 0;
// A message's hover line (time, copy) is drawn in the gap under it instead of
// reserving height at rest, so that gap must hold it: a 2px offset, the 18px
// line, and 8px clear of whatever row comes next.
const MESSAGE_META_GAP = 28;
const VIRTUOSO_STYLE: React.CSSProperties = { height: "100%", width: "100%" };
const VIRTUOSO_OVERSCAN = { top: 600, bottom: 400 };
const VIRTUOSO_FOOTER_STYLE: React.CSSProperties = { height: MESSAGE_META_GAP };

function ConversationFooter() {
  return <div style={VIRTUOSO_FOOTER_STYLE} />;
}

const VIRTUOSO_COMPONENTS = { Footer: ConversationFooter };

function isActivityRow(item: ConversationItem | undefined): boolean {
  return (
    item?.kind === "step" ||
    item?.kind === "activity-group" ||
    (item?.kind === "tool" && item.activity !== "manager") ||
    isManagerStageRow(item)
  );
}

// A settled manager stage (plan analysis, worker result review) renders as a
// one-line row between the steps it serves; failed and live ones are cards.
function isManagerStageRow(item: ConversationItem | undefined): item is ToolItem {
  return (
    item?.kind === "tool" &&
    item.activity === "manager" &&
    item.tone !== "live" &&
    item.status !== "failed" &&
    item.maintenance !== "compaction" &&
    toolMetaValue(item, "Mode") !== "chat"
  );
}

function rowGapBelow(item: ConversationItem | undefined, next: ConversationItem | undefined): number {
  if (!item || !next) return 0;
  if (next.kind === "message" && next.author === "user") return TURN_GAP;
  // A delivery-state row keeps the hover line inside its own flow.
  if (item.kind === "message" && item.author === "user" && hasDeliveryStatusRow(item)) return IN_TURN_GAP;
  if (item.kind === "message" && item.author !== "system") return MESSAGE_META_GAP;
  if (isActivityRow(item) && isActivityRow(next)) return ACTIVITY_GAP;
  return IN_TURN_GAP;
}

// Only a mid-turn message (intent "steer") genuinely WAITS: it queues behind
// the running turn and can still be pulled back (Unqueue). An ordinary "turn"
// message is also born deliveryState "queued" in the store, but its own turn
// starts within moments, so flashing QUEUED on every fresh send (most visibly
// the first message of a new chat) would be noise. A "turn" message that a
// failed or interrupted turn handed back waits just like a mid-turn one, so it
// shows the same chip and controls. A claimed message (backendTurnId) is being
// delivered now.
function isWaitingInQueue(item: MessageItem): boolean {
  return (
    item.deliveryState === "queued" &&
    !item.backendTurnId &&
    (item.intent === "steer" || (item.deliveryAttempts ?? 0) > 0)
  );
}

function hasDeliveryStatusRow(item: MessageItem): boolean {
  return (
    isWaitingInQueue(item) ||
    Boolean(item.deliveryState && item.deliveryState !== "acknowledged" && item.deliveryState !== "queued")
  );
}

// A worker that belongs to a step is listed inside that step's card, so its
// standalone row would show the same worker twice (and, sorted by creation
// time, after a later step). The standalone row is dropped and kept aside
// for the step's worker row, which reads its elapsed time and failure from it.
function foldStepWorkers(items: ChatTimelineItem[]): {
  items: ChatTimelineItem[];
  workerRows: Map<string, ToolItem>;
} {
  const stepWorkerIds = new Set<string>();
  for (const item of items) {
    if (item.kind === "step") for (const worker of item.workers) stepWorkerIds.add(`worker:${worker.id}`);
  }
  const workerRows = new Map<string, ToolItem>();
  if (stepWorkerIds.size === 0) return { items, workerRows };
  const kept = items.filter((item) => {
    if (item.kind !== "tool" || item.activity !== "worker" || !stepWorkerIds.has(item.id)) return true;
    workerRows.set(item.id.slice("worker:".length), item);
    return false;
  });
  return { items: kept, workerRows };
}

const MessageTurn = React.memo(function MessageTurn({
  readOnly,
  item,
  runId,
  openQuestionId,
  checkpoint,
  showDoneMarker,
  completionVerdict,
  runBlocked,
  failureCardShown,
  sendNowOffered,
  findCurrent,
}: {
  item: MessageItem;
  readOnly: boolean;
  runId: string;
  openQuestionId: string | null;
  checkpoint: Checkpoint | null;
  showDoneMarker: boolean;
  completionVerdict: StepVerdictKind;
  runBlocked: boolean;
  /** The run is parked on a failed turn whose card offers Retry. */
  failureCardShown: boolean;
  /** offersSendNow: a Loom or workflow takes messages through its own driver. */
  sendNowOffered: boolean;
  /** Find landed on this message, so a collapsed one must open. */
  findCurrent: boolean;
}) {
  if (item.author === "system") {
    return (
      <div style={{ display: "flex", justifyContent: "center" }}>
        <div style={SYSTEM_PILL_STYLE} title={item.text}>
          {item.text}
        </div>
      </div>
    );
  }

  if (item.author === "user") {
    const queued = isWaitingInQueue(item);
    const hasPersistentStatus = hasDeliveryStatusRow(item);
    return (
      <div
        className={`cora-user-turn${queued ? " cora-user-turn--queued" : ""}`}
        data-message-intent={item.intent ?? "turn"}
        data-delivery-state={item.deliveryState ?? "acknowledged"}
        style={{ display: "flex", flexDirection: "column", alignItems: "flex-end", gap: 2 }}
      >
        <div
          className={`cora-message cora-message--user${queued ? " cora-message--queued" : ""}`}
          data-message-author="user"
          style={{
            ...USER_BUBBLE_STYLE,
            ...(queued ? USER_QUEUED_BUBBLE_STYLE : null),
          }}
        >
          <CollapsibleUserText id={item.id} text={item.text} findCurrent={findCurrent} />
          <AttachmentStrip attachments={item.attachments} align="end" />
        </div>
        <div
          className={`cora-user-turn__meta${hasPersistentStatus ? " has-status" : ""}`}
          style={USER_HEADER_STYLE}
        >
          {/* Time and copy are reference, shown on hover; only the delivery
              state and its controls stay visible at rest. */}
          <span className="cora-user-turn__hover-meta">
            <time dateTime={item.at} title={formatMessageTitle(item.at)} style={USER_TIME_STYLE}>
              {formatMessageTime(item.at)}
            </time>
            <CopyMessageControl text={item.text} />
          </span>
          {item.repeatCount > 1 && <RepeatChip count={item.repeatCount} />}
          {queued && failureCardShown ? (
            // The failure card below owns what happens next (Connect, Retry),
            // so the message keeps only its state and the way to take it back.
            <>
              <span className="cora-queued-pill" title="Cora reads this once the failed turn is retried">
                <ClockGlyph />
                Queued
              </span>
              <UnqueueControl runId={runId} messageId={item.id} compact />
            </>
          ) : queued ? (
            <span className="cora-queued-pill" title={readOnly ? "Queued at the end of the run" : "Cora reads this when her current turn ends"}>
              <ClockGlyph />
              Queued
            </span>
          ) : (
            item.deliveryState &&
            item.deliveryState !== "acknowledged" &&
            item.deliveryState !== "queued" && (
              <span style={DELIVERY_CHIP_STYLE}>{deliveryStateLabel(item.deliveryState)}</span>
            )
          )}
          {/* A blocked run is waiting for an answer, and the answer carries
              the queue with it; Send now there would only race that answer. */}
          {!readOnly && !failureCardShown && (
            <>
              {queued && !runBlocked && sendNowOffered && <SendNowControl runId={runId} />}
              {queued && runBlocked && (
                <span style={USER_TIME_STYLE}>Delivered with your answer</span>
              )}
              {queued && <UnqueueControl runId={runId} messageId={item.id} />}
            </>
          )}
          {/* Undo is a conversation rewind, meaningful only once the message
              was actually delivered. While it is still queued, Unqueue is the
              whole story: nothing has happened yet to undo. */}
          {checkpoint && !queued && <UndoControl runId={runId} checkpoint={checkpoint} />}
        </div>
        {!readOnly && !queued && <MemoryLearnedChips runId={runId} messageId={item.id} text={item.text} />}
      </div>
    );
  }

  // Cora message: an accent avatar gutter, then the speaker line and prose
  // stacked in one column (see SparkTurn). Questions carry a "Needs you" tag;
  // completions fold their "done" marker into the body.
  const isQuestion = item.messageKind === "question";
  const isCompletion = item.messageKind === "decision";
  const showChoices = isQuestion && item.id === openQuestionId && (item.questionOptions ?? []).length > 0;
  const displayText = cleanLegacySparkOutput(item.text);
  const backendFailure = backendFailureDetails(displayText);
  if (isCompletion) {
    return (
      <SparkTurn repeatCount={item.repeatCount}>
        <div data-message-author="cora">
          <CompletionMessage text={displayText} />
        </div>
        <AssistantMessageMeta text={displayText} at={item.at} />
      </SparkTurn>
    );
  }
  if (backendFailure) {
    const quotaFailure = backendFailure.kind === "quota";
    return (
      <SparkTurn tag={<IssueChip />}>
        <BackendFailureMessage
          detail={backendFailure.detail}
          hint={
            quotaFailure
              ? "Switch the active account for this provider in Settings, or wait for this account’s usage limit to reset, then retry this message."
              : backendFailure.hint
          }
          action={backendFailure.action}
        />
      </SparkTurn>
    );
  }
  // A park on a turn that threw is a failure notice, not a question: it gets
  // no "Needs you" tag, and the composer offers Retry instead of "Answer".
  if (item.backendFailure) {
    return (
      <SparkTurn tag={<IssueChip />}>
        <BackendFailureMessage
          detail="Cora's turn failed before it could answer."
          hint="The failed turn above names the cause. Retry below sends your message again."
        />
      </SparkTurn>
    );
  }
  return (
    <SparkTurn
      repeatCount={item.repeatCount}
      tag={isQuestion && item.id === openQuestionId ? <NeedsYouChip /> : null}
    >
      <div
        className="cora-message cora-message--assistant"
        data-message-author="cora"
        style={SPARK_BUBBLE_STYLE}
      >
        <Markdown text={displayText} />
        <AttachmentStrip attachments={item.attachments} align="start" />
        {isQuestion && item.planValidation && (
          <PlanValidationNotice validation={item.planValidation} />
        )}
        {showChoices && (
          <QuestionChoices
            runId={runId}
            questionMessageId={item.id}
            options={(item.questionOptions ?? []).slice(0, 4)}
          />
        )}
      </div>
      {showDoneMarker && completionVerdict !== "none" && (
        <div style={DONE_MARKER_ROW_STYLE}>
          <VerdictPill kind={completionVerdict} compact />
        </div>
      )}
      <AssistantMessageMeta text={displayText} at={item.at} />
    </SparkTurn>
  );
});

// Built once per time zone: every message on screen formats its time on each
// render, and building an Intl.DateTimeFormat costs far more than using one.
// A formatter keeps the zone it was built in, so when the system's zone
// changes while the app is open (the offset check is the cheap sign of that)
// they are built again.
let messageFormats: { offset: number; time: Intl.DateTimeFormat; title: Intl.DateTimeFormat } | null = null;

function currentMessageFormats(): { time: Intl.DateTimeFormat; title: Intl.DateTimeFormat } {
  const offset = new Date().getTimezoneOffset();
  if (messageFormats?.offset !== offset) {
    messageFormats = {
      offset,
      time: new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit" }),
      // The fields Date.prototype.toLocaleString() shows when given no options.
      title: new Intl.DateTimeFormat(undefined, {
        year: "numeric",
        month: "numeric",
        day: "numeric",
        hour: "numeric",
        minute: "numeric",
        second: "numeric",
      }),
    };
  }
  return messageFormats;
}

export function formatMessageTime(iso: string): string {
  const time = new Date(iso);
  if (!Number.isFinite(time.getTime())) return "";
  return currentMessageFormats().time.format(time);
}

export function formatMessageTitle(iso: string): string {
  const time = new Date(iso);
  if (!Number.isFinite(time.getTime())) return "";
  return currentMessageFormats().title.format(time);
}

function CopyMessageControl({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);
  const timer = useRef<number | null>(null);
  useEffect(() => () => {
    if (timer.current !== null) window.clearTimeout(timer.current);
  }, []);
  return (
    <button
      type="button"
      className="cora-message-ghost-action"
      aria-label="Copy message"
      title={copied ? "Copied" : "Copy message"}
      onClick={() => {
        void window.spark.clipboard.writeText(text).then(() => {
          setCopied(true);
          if (timer.current !== null) window.clearTimeout(timer.current);
          timer.current = window.setTimeout(() => setCopied(false), 1200);
        });
      }}
    >
      {copied ? <CheckGlyph /> : <CopyGlyph />}
    </button>
  );
}

function AssistantMessageMeta({ text, at }: { text: string; at: string }) {
  return (
    <div className="cora-assistant-turn__meta">
      <time dateTime={at} title={formatMessageTitle(at)} style={USER_TIME_STYLE}>
        {formatMessageTime(at)}
      </time>
      <CopyMessageControl text={text} />
    </div>
  );
}

function CopyGlyph() {
  return (
    <svg width="12" height="12" viewBox="0 0 16 16" fill="none" aria-hidden>
      <rect x="5.25" y="5.25" width="7.5" height="7.5" rx="1.5" stroke="currentColor" strokeWidth="1.25" />
      <path d="M10.5 5.25V4A1.75 1.75 0 0 0 8.75 2.25H4A1.75 1.75 0 0 0 2.25 4v4.75A1.75 1.75 0 0 0 4 10.5h1.25" stroke="currentColor" strokeWidth="1.25" />
    </svg>
  );
}

function SendNowGlyph() {
  return (
    <svg width="11" height="11" viewBox="0 0 16 16" fill="none" aria-hidden>
      <path d="M8 13V3.5M3.75 7.5 8 3.25l4.25 4.25" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

function UnqueueGlyph() {
  return (
    <svg width="11" height="11" viewBox="0 0 16 16" fill="none" aria-hidden>
      <path d="M5.5 4 2.75 6.75 5.5 9.5" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
      <path d="M3 6.75h6.5a3.75 3.75 0 0 1 0 7.5H8" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
    </svg>
  );
}

function ClockGlyph() {
  return (
    <svg width="11" height="11" viewBox="0 0 16 16" fill="none" aria-hidden>
      <circle cx="8" cy="8" r="5.75" stroke="currentColor" strokeWidth="1.4" />
      <path d="M8 5.2V8l1.9 1.3" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

function CheckGlyph() {
  return (
    <svg width="12" height="12" viewBox="0 0 16 16" fill="none" aria-hidden>
      <path d="m3 8.2 3.1 3.1L13 4.7" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

function backendFailureDetails(text: string): ProviderFailure | null {
  const match = /^(Codex|Claude Code|Cora Pi) backend error:\s*(.+)$/is.exec(text.trim());
  const source = match?.[1]?.trim();
  const detail = match?.[2]?.trim();
  if (!source || !detail) return null;
  return classifyProviderFailure(source, detail);
}

type ProviderFailure = {
  detail: string;
  hint: string;
  kind: "auth" | "billing" | "capacity" | "quota" | "other";
  /** Opens Settings > Agents, where accounts are connected and switched. */
  action?: "accounts";
};

const PROVIDER_ACCOUNT_NAMES: Record<string, string> = {
  anthropic: "Claude",
  "openai-codex": "ChatGPT",
  xai: "Grok",
};

// Shared by legacy "<backend> backend error:" messages and the raw error a
// failed manager turn records, so both read the same way to the user.
function classifyProviderFailure(source: string, detail: string): ProviderFailure {
  const normalizedDetail = detail.replace(/[_-]+/g, " ");
  // NoConnectedPiAccountError (main): the provider never had an account, so
  // "reconnect" would name something the user never did.
  const neverConnected = /not authenticated with an? (\w+) account/i.exec(detail);
  if (neverConnected) {
    const name = neverConnected[1];
    return {
      detail: `No ${name} account is connected.`,
      hint: `Connect a ${name} account in Settings > Agents, or pick a model from an account you have connected, then retry this message.`,
      kind: "auth",
      action: "accounts",
    };
  }
  const authFailure =
    /OAuth refresh failed|not authenticated|no OAuth access token|OAuth session expired|token (?:has )?expired|invalid api key|missing api key|unauthori[sz]ed|(?:status|code|error|http)[^A-Za-z0-9]{0,10}(?:401|403)\b|authentication failed|please (?:run )?\/?login|log ?in (?:again|required)|credentials?(?: are)? (?:invalid|missing|expired)/i.test(
      normalizedDetail,
    );
  // Billing/Extra Usage declines are tested BEFORE auth and before quota, the
  // same order failure-taxonomy.ts uses for its `subscription` kind. An
  // envelope carrying both a billing phrase and an auth-ish word must not park
  // as "subscription" in main while rendering an "auth" card here. It is also
  // not a quota window: no reset ever clears it, so the quota branch's "usage
  // limit" wording must not claim it and promise a reset that never comes.
  // Vocabulary matches the taxonomy and the Settings note ("Extra Usage",
  // "third-party harness use").
  if (
    /extra usage|claude\.ai\/settings\/usage|credit balance is too low|insufficient credits?\b|billing (?:error|issue|problem)/i.test(
      normalizedDetail,
    )
  ) {
    return {
      detail: "The Claude account has no Extra Usage available for third-party harness use.",
      hint: "Anthropic bills third-party harness use against Extra Usage, and this Claude account has none available. Enable Extra Usage at claude.ai/settings/usage, switch the active Claude account in Settings > Agents, or use Codex-provider workers.",
      kind: "billing",
      action: "accounts",
    };
  }
  for (const [provider, name] of Object.entries(PROVIDER_ACCOUNT_NAMES)) {
    if (authFailure && detail.toLowerCase().includes(provider)) {
      return {
        detail: `The selected ${name} account could not be authenticated.`,
        hint: `Reconnect your ${name} account in Settings > Agents, then retry this message.`,
        kind: "auth",
        action: "accounts",
      };
    }
  }
  if (authFailure) {
    return {
      detail: "The selected provider account could not be authenticated.",
      hint:
        source === "Cora Pi"
          ? "Reconnect the selected account in Settings > Agents, then retry this message."
          : `Reconnect the ${source} account, then retry this message.`,
      kind: "auth",
      action: "accounts",
    };
  }
  // A quota envelope can append generic service/transport prose, so its
  // authoritative 429/usage marker must win over capacity detection.
  if (
    /rate ?limit|(?:status|code|error|http)[^A-Za-z0-9]{0,10}429\b|too many requests|insufficient quota|quota (?:exceeded|exhausted|reached|hit)|usage limit/i.test(
      normalizedDetail,
    )
  ) {
    return {
      detail: "The selected provider account reached a usage limit.",
      hint: "Switch the active account for this provider in Settings, or wait for this account’s usage limit to reset, then retry this message.",
      kind: "quota",
      action: "accounts",
    };
  }
  if (
    /(?:status|code|error|http)[^A-Za-z0-9]{0,10}(?:500|502|503|504|529)\b|overloaded|capacity|high demand|servers? (?:are )?(?:too )?busy|temporarily unavailable|service unavailable/i.test(
      normalizedDetail,
    )
  ) {
    return {
      detail: "The provider is temporarily unavailable or at capacity.",
      hint: "Wait a moment and retry this saved turn, or switch to another compatible account.",
      kind: "capacity",
    };
  }
  return {
    detail: "The provider could not complete this turn.",
    hint: `Retry this message. If the problem continues, inspect the ${source} technical details in Studio.`,
    kind: "other",
  };
}

/** The friendly reading of a failed manager turn's raw error, or null when
 * the error is unclassified and the raw text says more than a generic line. */
function failedTurnExplanation(error: string): ProviderFailure | null {
  const trimmed = error.trim();
  if (!trimmed) return null;
  const failure = classifyProviderFailure("Cora Pi", trimmed);
  return failure.kind === "other" ? null : failure;
}

function BackendFailureMessage({
  detail,
  hint,
  action,
}: {
  detail: string;
  hint: string;
  action?: ProviderFailure["action"];
}) {
  return (
    <div
      className="cora-message cora-message--error cora-turn-error"
      data-message-author="cora"
      role="alert"
    >
      <div className="cora-turn-error__head">
        <ErrorGlyph />
        <span className="cora-turn-error__title">Cora couldn’t complete this turn</span>
      </div>
      <div className="cora-turn-error__lead">{detail}</div>
      <div className="cora-turn-error__hint">{hint}</div>
      {action === "accounts" ? (
        <div className="cora-turn-error__actions">
          <OpenAccountsButton />
        </div>
      ) : null}
    </div>
  );
}

function OpenAccountsButton({ label = "Open accounts" }: { label?: string }) {
  return (
    <button
      type="button"
      className="cora-chip-btn cora-chip-btn--primary"
      onClick={openAccountsSettings}
      title="Open Settings > Agents"
    >
      {label}
    </button>
  );
}

// Asks the open composer to run its own Retry (the same resume or re-answer
// its Retry button performs), so the card never grows a second retry path.
function RetryTurnButton({ runId }: { runId: string }) {
  return (
    <button
      type="button"
      className="cora-chip-btn"
      onClick={() =>
        window.dispatchEvent(new CustomEvent("spark:retry-turn", { detail: { runId } }))
      }
    >
      <RetryGlyph />
      Retry
    </button>
  );
}

// A failed Cora turn or manager stage as a calm card: what failed, the
// friendly reading of the error when it is classified, and what to do next.
// The raw error sits behind Details whenever a friendly reading replaces it,
// and is never truncated there: it is what a user pastes into a bug report.
function TurnErrorCard({
  title,
  error,
  retryRunId,
  details,
}: {
  title: string;
  error: string;
  retryRunId?: string | null;
  details?: React.ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const explanation = error ? failedTurnExplanation(error) : null;
  const rawError = explanation && error ? error : null;
  const hasDetails = Boolean(rawError || details);
  return (
    <div className="cora-turn-error">
      <div className="cora-turn-error__head">
        <ErrorGlyph />
        <span className="cora-turn-error__title">{title}</span>
      </div>
      <div className="cora-turn-error__body">
        <div className="cora-turn-error__lead">{explanation?.detail ?? (error || "The turn failed.")}</div>
        {explanation && <div className="cora-turn-error__hint">{explanation.hint}</div>}
      </div>
      {(explanation?.action === "accounts" || retryRunId || hasDetails) && (
        <div className="cora-turn-error__actions">
          {explanation?.action === "accounts" && (
            <OpenAccountsButton label={explanation.kind === "auth" ? "Connect account" : "Open accounts"} />
          )}
          {retryRunId && <RetryTurnButton runId={retryRunId} />}
          {hasDetails && (
            <button
              type="button"
              className="cora-chip-btn cora-chip-btn--ghost"
              aria-expanded={open}
              onClick={() => setOpen((value) => !value)}
            >
              {open ? "Hide details" : "Details"}
              <Caret open={open} />
            </button>
          )}
        </div>
      )}
      {open && hasDetails ? (
        <div className="cora-turn-error__details">
          {rawError && <div className="cora-turn-error__raw">{rawError}</div>}
          {details}
        </div>
      ) : null}
    </div>
  );
}

function ErrorGlyph() {
  return (
    <svg className="cora-turn-error__icon" width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden>
      <circle cx="8" cy="8" r="6.25" stroke="currentColor" strokeWidth="1.4" />
      <path d="M8 4.9v3.6" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
      <circle cx="8" cy="10.9" r="0.85" fill="currentColor" />
    </svg>
  );
}

function RetryGlyph() {
  return (
    <svg width="11" height="11" viewBox="0 0 16 16" fill="none" aria-hidden>
      <path d="M13 8a5 5 0 1 1-1.6-3.67" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
      <path d="M13.25 2.75v3.1h-3.1" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

function IssueChip() {
  return (
    <span style={ISSUE_PIP_STYLE}>
      <span aria-hidden style={ISSUE_PIP_DOT_STYLE} />
      couldn’t start
    </span>
  );
}

function LiveEllipsis() {
  return (
    <span style={LIVE_ELLIPSIS_STYLE}>
      <span style={LIVE_ELLIPSIS_DOT_STYLE} />
      <span style={{ ...LIVE_ELLIPSIS_DOT_STYLE, animationDelay: "0.15s" }} />
      <span style={{ ...LIVE_ELLIPSIS_DOT_STYLE, animationDelay: "0.3s" }} />
    </span>
  );
}

// `live` marks a row in the turn that is still running. A settled turn can hold
// a call that never reported a result (an aborted turn); it must not tick.
function LiveToolRow({ call, live = false }: { call: LiveToolCall; live?: boolean }) {
  const finished = call.output !== undefined;
  const running = live && !finished;
  const failed = finished && call.isError === true;
  // File-mutating calls (edit/write) carry enough payload to reconstruct a
  // GitHub-style change view locally; everything else yields null and the
  // row stays as it was.
  const fileDiff = useMemo(
    () => toolFileDiff(call.toolName, call.input),
    [call.toolName, call.input],
  );
  // Input describes what the model attempted, not what reached disk. Render
  // a change preview only after the tool confirms success; otherwise a failed
  // edit is visually indistinguishable from an applied one.
  const appliedFileDiff = finished && !failed ? fileDiff : null;
  // Tool payloads are evidence, not the conversation's visual hierarchy.
  // Keep even failures collapsed initially; the clean headline carries the
  // useful cause and raw JSON remains available on demand.
  const [open, setOpen] = useState(false);
  const headline = toolCallHeadline(call.toolName, call.input);
  const readableOutput = finished ? readableToolOutput(call.output ?? "") : "";
  // While a wait is still blocking, the static "all results" says nothing about
  // where the wave actually stands. Swap in the live composition, which counts
  // retry replacements as the workers they are rather than as dead tasks. A
  // settled call keeps its original detail: recomputing from today's state
  // would rewrite history.
  const summarizeWait = React.useContext(WorkerWaitContext);
  const waitTaskIds = useMemo(
    () => waitForWorkersTaskIds(call.toolName, call.input),
    [call.toolName, call.input],
  );
  const liveWait = !finished && waitTaskIds && summarizeWait
    ? summarizeWait(waitTaskIds)
    : null;
  const inlineDetail = failed
    ? compactPreview(readableOutput) || "failed"
    : liveWait ?? headline.detail;

  return (
    <div
      className="cora-live-tool"
      style={{
        ...LIVE_TOOL_ROW_STYLE,
        borderColor: open ? "var(--rule-soft)" : "transparent",
        background: open ? "color-mix(in oklab, var(--ink) 3%, transparent)" : "transparent",
      }}
    >
      <DisclosureButton
        onClick={() => setOpen((value) => !value)}
        baseStyle={LIVE_TOOL_BUTTON_STYLE}
        title={`${headline.title} · ${call.toolName}`}
      >
        {running || failed || !finished ? (
          <ActivityIcon
            state={running ? "running" : failed ? "failed" : "dot"}
            title={failed ? "This action failed" : undefined}
          />
        ) : (
          <ToolKindGlyph kind={toolActivityKind(call.toolName)} />
        )}
        <span style={LIVE_TOOL_TITLE_STYLE}>
          <ToolHeadlineTitle title={headline.title} />
        </span>
        <span
          className={!failed && !liveWait && isCodeArgument(inlineDetail) ? "cora-tool-arg" : undefined}
          style={{ ...TOOL_INLINE_DETAIL_STYLE, color: failed ? "color-mix(in oklch, var(--danger) 70%, var(--ink-dim))" : undefined }}
        >
          {inlineDetail}
        </span>
        {running && (
          <span style={TOOL_STATS_STYLE}>
            <ElapsedSince since={call.at} />
          </span>
        )}
        {appliedFileDiff && (
          <span style={{ ...TOOL_STATS_STYLE, display: "inline-flex", alignItems: "center", gap: 5 }}>
            <span style={{ color: "var(--ok)" }}>+{appliedFileDiff.additions}</span>
            <span style={{ color: "var(--danger)" }}>−{appliedFileDiff.deletions}</span>
          </span>
        )}
        <Caret open={open} />
      </DisclosureButton>
      {appliedFileDiff && <ToolFileDiffPreview change={appliedFileDiff} />}
      {running && call.partialOutput ? <LiveToolOutput text={call.partialOutput} /> : null}
      {open && (
        <div style={TOOL_DETAILS_STYLE}>
          {formatToolPayload(call.input).length > 0 && (
            <div>
              <div style={LIVE_TOOL_LABEL_STYLE}>input</div>
              <pre style={LIVE_TOOL_PRE_STYLE}>{formatToolPayload(call.input)}</pre>
            </div>
          )}
          {finished && (
            <div>
              <div style={{ ...LIVE_TOOL_LABEL_STYLE, color: failed ? "var(--danger)" : "var(--muted)" }}>
                {failed ? "error" : "result"}
              </div>
              <pre
                style={{
                  ...LIVE_TOOL_PRE_STYLE,
                  color: failed ? "color-mix(in oklch, var(--danger) 80%, var(--ink))" : "var(--ink-dim)",
                }}
              >
                {readableOutput}
              </pre>
            </div>
          )}
        </div>
      )}
    </div>
  );
}


// A searched pattern is code: the quoted part of "Searched for “a|b”" takes
// the mono face so its pipes and dashes read as typed.
function ToolHeadlineTitle({ title }: { title: string }) {
  const quoted = /^(.*?)“(.+)”$/.exec(title);
  if (!quoted) return <>{title}</>;
  return (
    <>
      {quoted[1]}
      <span className="cora-tool-arg cora-tool-arg--inline">{quoted[2]}</span>
    </>
  );
}

// Commands, paths and URLs; prose details ("all results") stay in the UI face.
function isCodeArgument(detail: string): boolean {
  return /^\$ |^[a-z]+:\/\/|[\\/]|^[\w.-]+\.[a-z0-9]{1,6}$/i.test(detail.trim());
}

// What a running command has printed so far, shown without expanding the row
// so a slow test run can be told from a hung one. Pinned to the newest line.
function LiveToolOutput({ text }: { text: string }) {
  const ref = useRef<HTMLPreElement | null>(null);
  useLayoutEffect(() => {
    if (ref.current) ref.current.scrollTop = ref.current.scrollHeight;
  }, [text]);
  return (
    <pre ref={ref} className="cora-live-tool-output" aria-live="off" style={LIVE_TOOL_OUTPUT_STYLE}>
      {text}
    </pre>
  );
}

// GitHub-style changed-lines preview for one manager edit/write call, shown
// directly under the tool row (the same treatment worker rows give their
// measured file lists). Clicking the path expands THIS call's change; the
// working-tree diff is a separate action, because it shows whatever the file
// holds now (later edits, staged or committed changes) rather than what this
// call did. Collapsed, it is capped so a whole-file rewrite stays a preview.
const TOOL_DIFF_PREVIEW_LINES = 8;
const TOOL_DIFF_EXPANDED_LINES = 400;

function ToolFileDiffPreview({ change }: { change: ToolFileChange }) {
  const [expanded, setExpanded] = useState(false);
  const visible = change.lines.slice(0, expanded ? TOOL_DIFF_EXPANDED_LINES : TOOL_DIFF_PREVIEW_LINES);
  const remaining = change.additions + change.deletions - visible.length;
  const expandable = change.lines.length > TOOL_DIFF_PREVIEW_LINES;
  return (
    <div
      style={{
        margin: "2px 0 4px 12px",
        padding: "3px 0 3px 12px",
        borderLeft: "1px solid color-mix(in oklab, var(--rule-soft) 66%, transparent)",
        display: "flex",
        flexDirection: "column",
        gap: 3,
      }}
    >
      <div style={{ display: "flex", alignItems: "center", gap: 4, minWidth: 0 }}>
      <button
        type="button"
        className="cora-worker-diff-file"
        title={expandable ? (expanded ? "Show less of this change" : "Show all of this change") : change.path}
        aria-label={`${expanded ? "Collapse" : "Expand"} this change to ${change.path}`}
        aria-expanded={expandable ? expanded : undefined}
        onClick={() => {
          if (expandable) setExpanded((value) => !value);
        }}
        style={{ ...WORKER_DIFF_FILE_BUTTON_STYLE, cursor: expandable ? "pointer" : "default" }}
      >
        <span
          style={{
            color: "var(--ink-dim)",
            fontFamily: "var(--font-mono)",
            fontSize: 10,
            overflow: "hidden",
            textOverflow: "ellipsis",
            whiteSpace: "nowrap",
            flex: 1,
            minWidth: 0,
          }}
        >
          {change.path}
        </span>
        <span style={{ ...TOOL_STATS_STYLE, color: "var(--ok)" }}>+{change.additions}</span>
        <span style={{ ...TOOL_STATS_STYLE, color: "var(--danger)" }}>−{change.deletions}</span>
      </button>
      <button
        type="button"
        className="cora-worker-terminal"
        title={`Open the current working-tree diff of ${change.path}`}
        onClick={() => {
          window.dispatchEvent(
            new CustomEvent("spark:open-diff", { detail: { path: change.path } }),
          );
        }}
      >
        Working tree
      </button>
      </div>
      {visible.map((line, index) => (
        <div
          key={`${index}:${line.kind}`}
          style={{
            fontFamily: "var(--font-mono)",
            fontSize: 10,
            lineHeight: 1.45,
            whiteSpace: "pre-wrap",
            wordBreak: "break-word",
            borderRadius: 3,
            padding: "0 5px",
            color: line.kind === "add" ? "var(--ok)" : "var(--danger)",
            background:
              line.kind === "add"
                ? "color-mix(in oklch, var(--ok) 9%, transparent)"
                : "color-mix(in oklch, var(--danger) 8%, transparent)",
          }}
        >
          {line.kind === "add" ? "+ " : "− "}
          {line.text}
        </div>
      ))}
      {remaining > 0 && (
        <span style={TOOL_INLINE_DETAIL_STYLE}>
          {remaining} more changed {remaining === 1 ? "line" : "lines"}
          {expanded
            ? " · expand the row for the full payload"
            : " · click the path to show them"}
        </span>
      )}
    </div>
  );
}

export type ActivityIconState = "running" | "done" | "failed" | "dot" | "hollow";

// The one status slot every activity row leads with (tool calls, steps,
// workers, manager stages), so state reads down a single left edge and the
// chevron stays the only thing on the right. `color` tints dots and checks;
// running and failed keep their fixed tones.
export function ActivityIcon({
  state,
  color,
  title,
}: {
  state: ActivityIconState;
  color?: string;
  title?: string;
}) {
  return (
    <span
      className="cora-activity-icon"
      data-state={state}
      title={title}
      aria-hidden={title ? undefined : true}
      style={color ? ({ "--cora-activity-color": color } as React.CSSProperties) : undefined}
    >
      {state === "running" ? (
        <span className="cora-activity-icon__spin spark-activity-spin" />
      ) : state === "done" ? (
        <svg width="12" height="12" viewBox="0 0 12 12" fill="none" aria-hidden>
          <path d="m2.6 6.3 2.2 2.2 4.6-4.9" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      ) : state === "failed" ? (
        <svg width="12" height="12" viewBox="0 0 12 12" fill="none" aria-hidden>
          <circle cx="6" cy="6" r="5.25" fill="currentColor" opacity="0.16" />
          <path d="M6 3.4v3.1" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
          <circle cx="6" cy="8.5" r="0.75" fill="currentColor" />
        </svg>
      ) : (
        <span className="cora-activity-icon__dot" />
      )}
    </span>
  );
}

// What a finished call did, in place of a green check on every row: T3 Code's
// quiet log. Running and failed calls keep ActivityIcon, because state outranks
// kind.
function ToolKindGlyph({ kind }: { kind: ToolActivityKind }) {
  return (
    <span className="cora-activity-icon cora-tool-kind" aria-hidden>
      <svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round">
        {kind === "read" ? (
          <>
            <path d="M1.5 7S3.6 3 7 3s5.5 4 5.5 4-2.1 4-5.5 4-5.5-4-5.5-4Z" />
            <circle cx="7" cy="7" r="1.6" />
          </>
        ) : kind === "search" ? (
          <>
            <circle cx="6.2" cy="6.2" r="3.9" />
            <path d="m9.2 9.2 3 3" />
          </>
        ) : kind === "run" ? (
          <path d="m2.5 3.5 3.5 3.5-3.5 3.5M7.5 11h4.5" />
        ) : kind === "edit" ? (
          <>
            <path d="M6.5 2.5h-3a1 1 0 0 0-1 1v7a1 1 0 0 0 1 1h7a1 1 0 0 0 1-1v-3" />
            <path d="M10.2 2.2a1.1 1.1 0 0 1 1.6 1.6L7 8.5l-2 .5.5-2Z" />
          </>
        ) : kind === "web" ? (
          <>
            <circle cx="7" cy="7" r="5.2" />
            <path d="M1.8 7h10.4M7 1.8c1.5 1.4 2.2 3.2 2.2 5.2S8.5 10.8 7 12.2C5.5 10.8 4.8 9 4.8 7S5.5 3.2 7 1.8Z" />
          </>
        ) : kind === "worker" ? (
          <>
            <rect x="2.5" y="4.5" width="9" height="7" rx="1.5" />
            <path d="M7 4.5V2.5M5.2 7.5h.01M8.8 7.5h.01" />
          </>
        ) : (
          <circle cx="7" cy="7" r="2" />
        )}
      </svg>
    </span>
  );
}

function readableToolOutput(output: string): string {
  const trimmed = output.trim();
  if (!trimmed) return "No output";
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const record = parsed as Record<string, unknown>;
      if (typeof record.message === "string" && record.message.trim()) return record.message.trim();
      if (Array.isArray(record.content)) {
        const text = record.content
          .map((item) => item && typeof item === "object" && typeof (item as Record<string, unknown>).text === "string"
            ? String((item as Record<string, unknown>).text)
            : "")
          .filter(Boolean)
          .join("\n")
          .trim();
        if (text) return text;
      }
      return JSON.stringify(parsed, null, 2);
    }
  } catch {
    // Plain CLI output is already the most readable representation.
  }
  return trimmed;
}


function CompletionMessage({ text }: { text: string }) {
  const body = completionBodyText(text);
  if (!body) {
    return (
      <div style={COMPLETION_INLINE_STYLE}>
        <ActivityIcon state="done" color="var(--ok)" />
        <span style={COMPLETION_INLINE_LABEL_STYLE}>Done</span>
      </div>
    );
  }
  return (
    <div style={SPARK_BUBBLE_STYLE}>
      <div style={COMPLETION_INLINE_STYLE}>
        <ActivityIcon state="done" color="var(--ok)" />
        <span style={COMPLETION_INLINE_LABEL_STYLE}>Done</span>
      </div>
      <div style={COMPLETION_BODY_STYLE}>
        <Markdown text={body} />
      </div>
    </div>
  );
}

function completionBodyText(text: string): string {
  return text.replace(/^\s*Run complete\.\s*/i, "").trim();
}

function cleanLegacySparkOutput(text: string): string {
  const prefix = "Done. Here is the relevant output:";
  if (!text.trimStart().startsWith(prefix)) return text;
  const proof = text.trimStart().slice(prefix.length).trim();
  const parsed = parseProofCommandOutput(proof);
  if (!parsed || parsed.exitCode !== 0 || !parsed.output.trim()) return text;
  const target = inferReadCommandTarget(parsed.command);
  if (!target) return text;
  return [
    `\`${displayReadTarget(target)}\` contains:`,
    "",
    fencedMarkdown(parsed.output.trim(), markdownLanguageForPath(target)),
  ].join("\n");
}

function parseProofCommandOutput(
  proof: string,
): { command: string; exitCode: number; output: string } | null {
  const normalized = proof.replace(/\r\n/g, "\n").trim().replace(/\n\.\.\.$/, "");
  const match = normalized.match(/^\$?\s*([^\n]+)\n\[exit=(-?\d+)\]\n*([\s\S]*)$/);
  if (!match) return null;
  return {
    command: match[1].trim(),
    exitCode: Number.parseInt(match[2], 10),
    output: match[3].trim(),
  };
}

function inferReadCommandTarget(command: string): string | null {
  const tokens = shellishTokens(command.replace(/^\$\s*/, ""));
  const readIndex = tokens.findIndex((token) => /^(cat|type|gc|get-content)$/i.test(token));
  if (readIndex < 0) return null;
  for (let i = readIndex + 1; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (!token || token === "|" || token === ";" || token === "&&" || token === "||") break;
    if (token.startsWith("-")) {
      if (/^-path$/i.test(token) || /^-literalpath$/i.test(token)) return tokens[i + 1] ?? null;
      continue;
    }
    return token;
  }
  return null;
}

function shellishTokens(command: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let quote: "'" | "\"" | null = null;
  for (const char of command) {
    if (quote) {
      if (char === quote) quote = null;
      else current += char;
      continue;
    }
    if (char === "'" || char === "\"") {
      quote = char;
      continue;
    }
    if (/\s/.test(char)) {
      if (current) {
        tokens.push(current);
        current = "";
      }
      continue;
    }
    current += char;
  }
  if (current) tokens.push(current);
  return tokens;
}

function displayReadTarget(target: string): string {
  const cleaned = target.trim().replace(/^['"]|['"]$/g, "");
  const normalized = cleaned.replace(/\\/g, "/");
  return normalized.length > 90 ? normalized.split("/").filter(Boolean).pop() || normalized : normalized;
}

function markdownLanguageForPath(path: string): string {
  const lower = path.toLowerCase();
  if (lower.endsWith(".md") || lower.endsWith(".markdown")) return "markdown";
  if (lower.endsWith(".json")) return "json";
  if (lower.endsWith(".ts") || lower.endsWith(".tsx")) return "tsx";
  if (lower.endsWith(".js") || lower.endsWith(".jsx") || lower.endsWith(".mjs") || lower.endsWith(".cjs")) return "javascript";
  if (lower.endsWith(".css")) return "css";
  if (lower.endsWith(".html") || lower.endsWith(".htm")) return "html";
  if (lower.endsWith(".toml")) return "toml";
  if (lower.endsWith(".yaml") || lower.endsWith(".yml")) return "yaml";
  if (lower.endsWith(".ps1")) return "powershell";
  if (lower.endsWith(".sh")) return "bash";
  return "text";
}

function fencedMarkdown(content: string, language: string): string {
  let fence = "```";
  while (content.includes(fence)) fence += "`";
  return `${fence}${language}\n${content.trim()}\n${fence}`;
}

/**
 * Whether the plan being approved was actually proven, shown right above the
 * approve/reject buttons.
 *
 * Approving is the user taking ownership of the plan, so "did anyone check
 * this?" belongs at the moment of the decision rather than in a report they
 * will never open. The unvalidated case is deliberately the loud one: a plan
 * nobody compiled is exactly the plan that cost an hour of rework after it was
 * approved on the strength of six agents agreeing with each other.
 */
function PlanValidationNotice({ validation }: { validation: PlanValidation }) {
  const validated = validation.status === "validated";
  const notApplicable = validation.status === "not_applicable";
  const color = validated ? "var(--ok)" : notApplicable ? "var(--muted-2)" : "var(--warn)";
  const label = validated
    ? "Verified"
    : notApplicable
      ? "Nothing to verify mechanically"
      : "Not verified";
  return (
    <div
      style={{
        display: "flex",
        alignItems: "flex-start",
        gap: 7,
        marginTop: 10,
        padding: "7px 9px",
        borderRadius: 7,
        border: `1px solid color-mix(in oklch, ${color} 34%, transparent)`,
        background: `color-mix(in oklch, ${color} 8%, transparent)`,
        fontFamily: "var(--font-sans)",
        fontSize: 11.5,
        lineHeight: 1.45,
      }}
    >
      <StatusDot color={color} pulse={false} size={5} />
      <span style={{ minWidth: 0 }}>
        <span style={{ color, fontWeight: 600 }}>{label}</span>
        <span style={{ color: "var(--muted-2)" }}> · {validation.evidence}</span>
      </span>
    </div>
  );
}

function QuestionChoices({
  runId,
  questionMessageId,
  options,
}: {
  runId: string;
  questionMessageId: string;
  options: RunQuestionOption[];
}) {
  const [custom, setCustom] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inFlight = useRef(false);
  const rootRef = useRef<HTMLDivElement | null>(null);

  const submitAnswer = async (answer: string) => {
    const message = answer.trim();
    if (!message || inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    setError(null);
    try {
      await window.spark.orchestration.answerRunQuestion({
        runId,
        questionMessageId,
        clientMessageId: makeId("client-msg"),
        message,
      });
      setCustom("");
    } catch (err) {
      setError((err as Error).message);
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  };

  // Number-key shortcuts (1–9) pick an option, mirroring the native popup's
  // keyboard parity — but only when the user isn't typing into a field, so the
  // custom textarea and the main composer never lose a digit to a pick. Bound
  // at the window only while this open question is mounted.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey) return;
      // ChatStack keeps hidden workspaces' conversations mounted, so only the
      // visible card may answer — otherwise a digit aimed at the active
      // workspace resumes another workspace's blocked run. Same gate as
      // CoraWhiteboard's Ctrl+S shortcut.
      const root = rootRef.current;
      if (
        !root ||
        root.closest('[aria-hidden="true"]') ||
        getComputedStyle(root).visibility === "hidden"
      ) {
        return;
      }
      const active = document.activeElement as HTMLElement | null;
      const tag = active?.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA" || active?.isContentEditable) return;
      const digit = Number.parseInt(event.key, 10);
      if (!Number.isInteger(digit) || digit < 1 || digit > options.length) return;
      event.preventDefault();
      void submitAnswer(options[digit - 1].answer);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [options, runId]);

  const canSend = custom.trim().length > 0 && !busy;

  return (
    <div ref={rootRef} style={ASK_CARD_STYLE}>
      <div style={ASK_HEAD_STYLE}>
        <span style={ASK_EYEBROW_STYLE}>Choose an option</span>
        <span style={ASK_HINT_STYLE}>
          press 1 to {options.length} or click
        </span>
      </div>
      <div style={ASK_OPTION_LIST_STYLE}>
        {options.map((option, index) => (
          <QuestionOptionButton
            key={option.id || index}
            option={option}
            index={index}
            disabled={busy}
            onChoose={() => void submitAnswer(option.answer)}
          />
        ))}
      </div>
      <div style={ASK_CUSTOM_STYLE}>
        <textarea
          value={custom}
          disabled={busy}
          onChange={(event) => setCustom(event.target.value)}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing || event.keyCode === 229) return;
            if (event.key === "Enter" && !event.shiftKey) {
              event.preventDefault();
              void submitAnswer(custom);
            }
          }}
          placeholder="Or type your own answer…"
          rows={1}
          style={ASK_CUSTOM_INPUT_STYLE}
        />
        {/* .spark-btn is-primary grants the tactile press settle, accent
            fill, disabled state, and the global focus-visible ring for free
            (an inline box-shadow would silently clobber that ring). The
            button only materializes once there is something to send, so the
            resting card stays one quiet row. */}
        {canSend && (
          <button
            type="button"
            className="spark-btn is-primary"
            disabled={!canSend}
            onClick={() => void submitAnswer(custom)}
          >
            Send
          </button>
        )}
      </div>
      {error && <div style={QUESTION_ERROR_STYLE}>{error}</div>}
    </div>
  );
}

function QuestionOptionButton({
  option,
  index,
  disabled,
  onChoose,
}: {
  option: RunQuestionOption;
  index: number;
  disabled: boolean;
  onChoose: () => void;
}) {
  const [hover, setHover] = useState(false);
  const [pressed, setPressed] = useState(false);
  const [focusRing, setFocusRing] = useState(false);
  const recommended = !!option.recommended;
  const active = hover && !disabled;
  const pressing = pressed && !disabled;
  // The backend often echoes the label as the description (e.g. "1" / "1").
  // Rendering both just doubles the text, so only show a description that
  // genuinely adds something.
  const description = option.description?.trim();
  const showDescription = !!description && description !== option.label.trim();

  return (
    <button
      type="button"
      disabled={disabled}
      onClick={onChoose}
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => {
        setHover(false);
        setPressed(false);
      }}
      onMouseDown={() => setPressed(true)}
      onMouseUp={() => setPressed(false)}
      // Keyboard parity: the global :focus-visible ring is clobbered by this
      // button's inline box-shadow, so compose --focus-ring in ourselves when
      // focus is keyboard-driven.
      onFocus={(event) => setFocusRing(event.target.matches(":focus-visible"))}
      onBlur={() => setFocusRing(false)}
      style={{
        ...QUESTION_OPTION_STYLE,
        background: active
          ? recommended
            ? "color-mix(in oklch, var(--accent) 10%, transparent)"
            : "color-mix(in oklab, var(--ink) 6%, transparent)"
          : "transparent",
        // Flat rows, no per-option borders: depth is the hover ink tint, and
        // transform is reserved for the 0.5px press settle.
        transform: pressing ? "translateY(0.5px)" : "none",
        boxShadow: focusRing ? "var(--focus-ring)" : "none",
        opacity: disabled ? 0.6 : 1,
      }}
    >
      <span
        style={{
          ...QUESTION_OPTION_KEY_STYLE,
          ...(recommended ? QUESTION_OPTION_KEY_REC_STYLE : null),
        }}
      >
        {index + 1}
      </span>
      <span style={QUESTION_OPTION_BODY_STYLE}>
        <span style={QUESTION_OPTION_LABEL_STYLE}>{option.label}</span>
        {recommended && (
          <span aria-label="Recommended" title="Recommended" style={QUESTION_RECOMMENDED_STYLE} />
        )}
        {showDescription && (
          <span style={QUESTION_OPTION_DESCRIPTION_STYLE}>{description}</span>
        )}
      </span>
      <span
        aria-hidden
        style={{
          ...QUESTION_OPTION_GO_STYLE,
          color: recommended ? "var(--accent-text)" : "var(--muted)",
          opacity: active ? 1 : 0,
          transform: active ? "translateX(0)" : "translateX(-3px)",
        }}
      >
        <ChevronRight />
      </span>
    </button>
  );
}

function AttachmentStrip({
  attachments,
  align,
}: {
  attachments: RunMessageAttachment[] | undefined;
  align: "start" | "end";
}) {
  const all = attachments ?? [];
  if (all.length === 0) return null;
  return (
    <div
      style={{
        display: "flex",
        flexWrap: "wrap",
        gap: 6,
        justifyContent: align === "end" ? "flex-end" : "flex-start",
        marginTop: 8,
      }}
    >
      {all.map((attachment) => (
        <a
          key={attachment.id}
          href={fileUrl(attachment.path)}
          onClick={(event) => {
            event.preventDefault();
            void window.spark.openExternal(fileUrl(attachment.path));
          }}
          title={attachment.path}
          style={{
            display: "inline-flex",
            alignItems: "center",
            gap: 6,
            maxWidth: 210,
            border: "1px solid var(--rule-soft)",
            borderRadius: "var(--radius-control, 7px)",
            background: "color-mix(in oklab, var(--ink) 5%, transparent)",
            color: "var(--ink-dim)",
            padding: "4px 7px",
            textDecoration: "none",
            fontSize: 10.5,
          }}
        >
          <span aria-hidden style={{ color: "var(--accent-text)", display: "inline-flex", flex: "0 0 auto" }}>
            <svg width="13" height="13" viewBox="0 0 14 14" fill="none">
              <path d="M4 2.5h4.2L11 5.3v6.2H4z" stroke="currentColor" strokeWidth="1.3" strokeLinejoin="round" />
              <path d="M8.1 2.7v2.8h2.7" stroke="currentColor" strokeWidth="1.3" strokeLinejoin="round" />
              <path d="M5.8 8h3.8M5.8 10h2.8" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" />
            </svg>
          </span>
          <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
            {attachment.name}
          </span>
        </a>
      ))}
    </div>
  );
}

function fileUrl(path: string): string {
  const normalized = path.replace(/\\/g, "/");
  const withoutLead = normalized.replace(/^\/+/, "");
  const parts = withoutLead.split("/");
  if (/^[A-Za-z]:$/.test(parts[0])) {
    return `file:///${parts[0]}/${parts.slice(1).map(encodeURIComponent).join("/")}`;
  }
  return `file:///${parts.map(encodeURIComponent).join("/")}`;
}

// A step is a flat quiet row in the same language as the tool rows — status
// dot, sentence-case title with the index as plain muted text, inline goal,
// and a right-aligned worker progress. No card, no chips.
const StepCard = React.memo(function StepCard({ item }: { item: StepItem }) {
  // Its own chunk, shared with the worker view: only direct chats load it.
  if (item.direct && rendersAsDirectTurn(item)) {
    return (
      <React.Suspense fallback={null}>
        <DirectTurnWork item={item} runId={item.direct.runId} />
      </React.Suspense>
    );
  }
  return <ManagedStepCard item={item} />;
});

const ManagedStepCard = React.memo(function ManagedStepCard({ item }: { item: StepItem }) {
  const live =
    item.status === "running" ||
    item.status === "planning" ||
    item.status === "reviewing" ||
    item.status === "blocked";
  // A live step shows its workers; it folds itself away once it settles,
  // unless the user opened or closed it by hand in the meantime.
  const [open, setOpen] = useState(live);
  const toggledRef = useRef(false);
  const wasLiveRef = useRef(live);
  useEffect(() => {
    if (wasLiveRef.current && !live && !toggledRef.current) setOpen(false);
    wasLiveRef.current = live;
  }, [live]);
  const color = stepStatusColor(item.status);
  const stepDiff = item.workers.reduce(
    (total, worker) => ({
      fileCount: total.fileCount + (worker.diff?.fileCount ?? 0),
      additions: total.additions + (worker.diff?.additions ?? 0),
      deletions: total.deletions + (worker.diff?.deletions ?? 0),
    }),
    { fileCount: 0, additions: 0, deletions: 0 },
  );
  const hasBody = Boolean(item.goal) || item.workers.length > 0;

  return (
    <div
      style={{
        ...TOOL_ROW_STYLE,
        ...TOOL_ROW_STANDALONE_STYLE,
        margin: 0,
        borderColor: "transparent",
        background: open ? "color-mix(in oklab, var(--ink) 2.5%, transparent)" : "transparent",
      }}
    >
      <DisclosureButton
        onClick={() => {
          if (!hasBody) return;
          toggledRef.current = true;
          setOpen((value) => !value);
        }}
        baseStyle={{
          ...TOOL_ROW_BUTTON_STYLE,
          cursor: hasBody ? "pointer" : "default",
        }}
        title={item.goal || item.title}
      >
        <ActivityIcon state={stepIconState(item.status)} color={color} />
        <span style={STEP_INDEX_TEXT_STYLE}>Step {item.index}</span>
        <span style={STEP_TITLE_STYLE}>{item.title}</span>
        {/* Open, the goal reads in full below; repeating it here only
            truncated the same sentence twice. */}
        <span style={STEP_GOAL_INLINE_STYLE}>{open && hasBody ? null : item.goal}</span>
        {stepDiff.fileCount > 0 && (
          <span style={{ ...TOOL_STATS_STYLE, display: "inline-flex", alignItems: "center", gap: 5 }}>
            <span>{stepDiff.fileCount} {stepDiff.fileCount === 1 ? "file" : "files"}</span>
            <span style={{ color: "var(--ok)" }}>+{stepDiff.additions}</span>
            <span style={{ color: "var(--danger)" }}>−{stepDiff.deletions}</span>
          </span>
        )}
        {item.workers.length > 0 && (
          <span style={STEP_PROGRESS_STYLE}>{stepProgressLabel(item.workers)}</span>
        )}
        {hasBody && <Caret open={open} />}
      </DisclosureButton>
      {open && hasBody && (
        <div style={STEP_BODY_STYLE}>
          {item.goal && (
            <div style={{ fontSize: 12, lineHeight: 1.45, color: "var(--ink-dim)" }}>
              {item.goal}
            </div>
          )}
          {item.workers.length > 0 && (
            <div style={{ display: "flex", flexDirection: "column", gap: 2 }}>
              {item.workers.map((worker) => (
                <StepWorkerRow key={worker.id} worker={worker} />
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
});

// "2 running" while workers are live, "1/2 done" otherwise: a count of
// finished workers alone ("0 of 2") reads as failure while both are working.
function stepProgressLabel(workers: StepItem["workers"]): string {
  const done = workers.filter((worker) => worker.status === "accepted").length;
  const running = workers.filter(
    (worker) =>
      worker.runtimeState === "working" || worker.status === "running" || worker.status === "claimed",
  ).length;
  const failed = workers.filter((worker) => worker.status === "failed" || worker.status === "cancelled").length;
  const parts: string[] = [];
  if (running > 0) parts.push(`${running} running`);
  if (failed > 0) parts.push(`${failed} failed`);
  if (running === 0 || done > 0) parts.push(`${done}/${workers.length} done`);
  return parts.join(" · ");
}

function stepIconState(status: StepItem["status"]): ActivityIconState {
  if (status === "running" || status === "planning" || status === "reviewing") return "running";
  if (status === "complete" || status === "completed_unverified") return "done";
  if (status === "failed") return "failed";
  if (status === "blocked") return "dot";
  return "hollow";
}

const ActivityGroup = React.memo(function ActivityGroup({ item }: { item: ActivityGroupItem }) {
  const [open, setOpen] = useState(false);
  const summary = activityGroupSummary(item.items);

  return (
    <div style={ACTIVITY_GROUP_STYLE}>
      <DisclosureButton
        onClick={() => setOpen((value) => !value)}
        baseStyle={ACTIVITY_GROUP_HEADER_STYLE}
        title={summary.detail}
      >
        <ActivityIcon state="done" />
        <span style={ACTIVITY_GROUP_TITLE_STYLE}>{summary.title}</span>
        {summary.detail && <span style={TOOL_INLINE_DETAIL_STYLE}>{summary.detail}</span>}
        <Caret open={open} />
      </DisclosureButton>
      {open && (
        <div style={ACTIVITY_GROUP_BODY_STYLE}>
          {item.items.map((tool) => (
            <ToolActivityRow key={tool.id} item={tool} embedded />
          ))}
        </div>
      )}
    </div>
  );
});

const ToolActivityRow = React.memo(function ToolActivityRow({
  item,
  embedded = false,
  executionTurn,
  finalAnswer,
  retryRunId,
  findQuery = "",
}: {
  item: ToolItem;
  embedded?: boolean;
  executionTurn?: ExecutionTurn;
  finalAnswer?: string;
  /** Set on the failed turn the run is parked on; its card offers Retry. */
  retryRunId?: string;
  /** Find's query while find sits on this row, else empty. */
  findQuery?: string;
}) {
  const live = item.tone === "live";
  // Drives the elapsed readouts (the inline stats and the expanded meta line)
  // off the wall clock while the row is running. Gated on the row itself, so a
  // conversation with nothing in flight never re-renders on a timer.
  useNowTick(1000, isToolRowTicking(item));
  // Failures stay compact by default: the headline already carries the exact
  // error and status, while the verbose manager metadata remains one click
  // away. Auto-expanding every failure produced the oversized red slabs seen
  // in Cora's error state. Manager turns never auto-open at all — while live
  // the turn streams as first-class prose (AssistantLiveTurn below) and the
  // completed disclosure is a single collapsed "Worked for…" line.
  const [open, setOpen] = useState(live && item.activity !== "manager");
  const color = toolToneColor(item);
  const stats = compactToolStats(item);
  const hasDetails =
    item.detail.length > 0 ||
    item.files.length > 0 ||
    item.meta.length > 0 ||
    (executionTurn ? blocksInTraceWindow(executionTurn.blocks, item.traceWindow).length > 0 : false);

  if (item.activity === "manager" && !embedded) {
    if (live) {
      return (
        <AssistantLiveTurn item={item} executionTurn={executionTurn} finalAnswer={finalAnswer} />
      );
    }
    // A settled chat turn folds on its own terms (AssistantSettledTurn).
    // Maintenance rows (compaction) and non-chat manager stages (plan/review)
    // keep the compact disclosure.
    if (item.maintenance !== "compaction" && toolMetaValue(item, "Mode") === "chat") {
      return (
        <AssistantSettledTurn
          item={item}
          executionTurn={executionTurn}
          finalAnswer={finalAnswer}
          retryRunId={retryRunId}
          findQuery={findQuery}
        />
      );
    }
    return (
      <ManagerActivityDisclosure
        retryRunId={retryRunId}
        item={item}
        open={open}
        setOpen={setOpen}
        hasDetails={hasDetails}
        executionTurn={executionTurn}
        finalAnswer={finalAnswer}
      />
    );
  }

  return (
    <div
      style={{
        ...TOOL_ROW_STYLE,
        ...(embedded ? TOOL_ROW_EMBEDDED_STYLE : {}),
        ...(!embedded ? TOOL_ROW_STANDALONE_STYLE : {}),
        // Same chrome discipline as LiveToolRow: transparent until opened;
        // the status icon alone says running, done or failed.
        borderColor: open ? "var(--rule-soft)" : "transparent",
        background: open ? "color-mix(in oklab, var(--ink) 3%, transparent)" : "transparent",
      }}
    >
      <DisclosureButton
        onClick={() => {
          if (hasDetails) setOpen((value) => !value);
        }}
        baseStyle={TOOL_ROW_BUTTON_STYLE}
        title={item.detail || item.title}
      >
        <ActivityIcon
          state={
            live
              ? "running"
              : item.status === "failed"
                ? "failed"
                : item.status === "completed"
                  ? "done"
                  : item.tone === "queued"
                    ? "hollow"
                    : "dot"
          }
          color={item.tone === "queued" ? color : undefined}
        />
        <span style={TOOL_TITLE_STYLE}>{item.title}</span>
        <span style={TOOL_INLINE_DETAIL_STYLE}>{item.detail}</span>
        {stats && <span style={TOOL_STATS_STYLE}>{stats}</span>}
        {hasDetails && <Caret open={open} />}
      </DisclosureButton>
      {open && hasDetails && <ToolDetails item={item} />}
    </div>
  );
});

function ManagerActivityDisclosure({
  item,
  open,
  setOpen,
  hasDetails,
  executionTurn,
  finalAnswer,
  retryRunId,
}: {
  item: ToolItem;
  open: boolean;
  setOpen: React.Dispatch<React.SetStateAction<boolean>>;
  hasDetails: boolean;
  executionTurn?: ExecutionTurn;
  finalAnswer?: string;
  retryRunId?: string;
}) {
  const sparkCallId = timelineSparkCallId(item);
  const windowedBlocks = executionTurn
    ? blocksInTraceWindow(executionTurn.blocks, item.traceWindow)
    : [];
  const actionCount = windowedBlocks.filter((block) => block.kind === "tool").length;
  if (item.status === "failed") {
    return (
      <div
        className="cora-manager-disclosure is-failed"
        data-manager-call-id={sparkCallId}
        data-has-execution={windowedBlocks.length ? "true" : "false"}
      >
        <TurnErrorCard
          title={`${item.title} failed`}
          error={item.detail}
          retryRunId={retryRunId}
          details={
            <>
              {executionTurn && windowedBlocks.length > 0 && (
                <ExecutionTrace turn={executionTurn} finalAnswer={finalAnswer} window={item.traceWindow} />
              )}
              <ToolDetails item={{ ...item, detail: "" }} compact={windowedBlocks.length > 0} />
            </>
          }
        />
      </div>
    );
  }
  const stage = managerStageLabel(item);
  return (
    <div
      className="cora-manager-disclosure"
      data-manager-call-id={sparkCallId}
      data-has-execution={windowedBlocks.length ? "true" : "false"}
      data-open={open ? "true" : "false"}
      style={{
        ...MANAGER_DISCLOSURE_STYLE,
        ...TOOL_ROW_STYLE,
        margin: 0,
        width: "100%",
        borderColor: "transparent",
        background: open ? "color-mix(in oklab, var(--ink) 2.5%, transparent)" : "transparent",
      }}
    >
      <DisclosureButton
        onClick={() => {
          if (hasDetails) setOpen((value) => !value);
        }}
        baseStyle={{
          ...TOOL_ROW_BUTTON_STYLE,
          cursor: hasDetails ? "pointer" : "default",
        }}
        title={item.detail || item.title}
      >
        <ActivityIcon state="done" />
        {stage ? <span style={STEP_INDEX_TEXT_STYLE}>{stage.label}</span> : null}
        <span style={stage ? MANAGER_STAGE_TITLE_STYLE : MANAGER_DISCLOSURE_TITLE_STYLE}>
          {stage?.title ?? item.title}
        </span>
        {actionCount > 0 && (
          <span style={TOOL_INLINE_DETAIL_STYLE}>
            {actionCount === 1 ? "1 action" : `${actionCount} actions`}
          </span>
        )}
        {hasDetails && <Caret open={open} />}
      </DisclosureButton>
      {open && hasDetails && (
        <div className="cora-manager-disclosure__body" style={MANAGER_DISCLOSURE_BODY_STYLE}>
          {executionTurn && windowedBlocks.length > 0 && (
            <ExecutionTrace turn={executionTurn} finalAnswer={finalAnswer} window={item.traceWindow} />
          )}
          <ToolDetails item={item} compact={windowedBlocks.length > 0} />
        </div>
      )}
    </div>
  );
}

// A manager stage row reads like the step rows around it: a muted kind label
// where a step shows "Step N", then what the stage did.
function managerStageLabel(item: ToolItem): { label: string; title: string } | null {
  switch (toolMetaValue(item, "Mode")) {
    case "worker result review":
      return { label: "Review", title: "Worker results" };
    case "plan analysis":
      return { label: "Plan", title: "Request analysis" };
    case "step planning":
      return { label: "Plan", title: "Next step" };
    case "worker prompt generation":
      return { label: "Plan", title: "Worker prompt" };
    case "retry planning":
      return { label: "Retry", title: "Retry plan" };
    case "final summary":
      return { label: "Summary", title: "Final response" };
    default:
      return null;
  }
}

// The in-flight assistant turn, rendered as a first-class chat turn rather
// than a disclosure. Streamed prose is full-size Markdown identical to the
// final persisted message (so completion causes no visual jump); tool calls
// appear as quiet single lines in provider order, with every call visible as
// it happens. Backend/system notes are
// kept in the run record but are never rendered: they are runtime bookkeeping
// ("Cora Pi session ready · …"), not conversation. The slim "Working for Ns"
// line hands off to the settled turn's "Worked for Ns" fold in the same
// position.
function AssistantLiveTurn({
  item,
  executionTurn,
  finalAnswer,
}: {
  item: ToolItem;
  executionTurn?: ExecutionTurn;
  finalAnswer?: string;
}) {
  const sparkCallId = timelineSparkCallId(item);
  const compaction = item.maintenance === "compaction";
  const blocks = executionTurn && !compaction
    ? omitDuplicatedFinalAnswer(
        blocksInTraceWindow(executionTurn.blocks, item.traceWindow),
        finalAnswer,
      )
    : [];
  const segments = liveTurnSegments(blocks);
  const waiting = segments.length === 0;
  // A tool still running (wait_for_workers above all) is legitimately silent
  // for as long as the workers take, so only a turn with nothing in flight
  // can be called stalled.
  const toolInFlight = blocks.some((block) => block.kind === "tool" && block.output === undefined);
  return (
    <SparkTurn>
      <div
        className="cora-live-turn"
        data-manager-call-id={sparkCallId}
        style={{ display: "flex", flexDirection: "column", gap: 7, minWidth: 0 }}
      >
        {item.awaitingReply ? (
          // The turn is open but suspended inside ask_user: the run header
          // already says "Needs you", so this line must agree with it. No
          // pulsing dots, no elapsed ticker — a working timer here would
          // claim activity that is not happening until the user answers.
          <div style={WORKING_LINE_STYLE}>
            <ActivityIcon state="dot" color="var(--warn)" />
            <span style={MANAGER_DISCLOSURE_TITLE_STYLE}>{item.title}</span>
            {item.detail ? (
              <span style={TOOL_INLINE_DETAIL_STYLE}>{item.detail}</span>
            ) : null}
          </div>
        ) : compaction ? (
          <div style={WORKING_LINE_STYLE}>
            <ActivityIcon state="running" />
            <span style={MANAGER_DISCLOSURE_TITLE_STYLE}>
              {item.title}<ElapsedSince since={item.at} />
            </span>
            {item.detail ? (
              <span style={TOOL_INLINE_DETAIL_STYLE}>{item.detail}</span>
            ) : null}
          </div>
        ) : (
          <div className="cora-turn-head cora-turn-head--live">
            <ActivityIcon state="dot" color="var(--accent)" />
            <span>
              Working<ElapsedSince since={item.at} />
            </span>
            {waiting && (item.detail || item.title) ? (
              <span style={TOOL_INLINE_DETAIL_STYLE}>{item.detail || item.title}</span>
            ) : null}
          </div>
        )}
        {!item.awaitingReply && !compaction && !toolInFlight ? (
          <StallHint since={executionTurn?.lastEventAt || item.at} />
        ) : null}
        <TurnSegments segments={segments} live />
      </div>
    </SparkTurn>
  );
}

// A settled (completed or failed) chat turn. A completed turn folds its tool
// work and narration behind "Worked for Ns", one click from open; a failed or
// stopped turn stays open, because that is when the steps matter. The durable
// final answer renders as its own message right below, so the trailing
// streamed copy is deduped away exactly as in the live view.
function AssistantSettledTurn({
  item,
  executionTurn,
  finalAnswer,
  retryRunId,
  findQuery,
}: {
  item: ToolItem;
  executionTurn?: ExecutionTurn;
  finalAnswer?: string;
  retryRunId?: string;
  findQuery: string;
}) {
  const sparkCallId = timelineSparkCallId(item);
  const failed = item.status === "failed";
  const blocks = executionTurn
    ? omitDuplicatedFinalAnswer(
        blocksInTraceWindow(executionTurn.blocks, item.traceWindow),
        finalAnswer,
      )
    : [];
  const segments = liveTurnSegments(blocks);
  const fold = item.turnStatus === "completed"
    ? splitSettledTurn(segments, Boolean(finalAnswer?.trim()))
    : { hidden: [], kept: segments };
  const foldable = fold.hidden.length > 0;
  const [opened, setOpened] = useRememberedOpen(`turn:${item.id}`);
  const findReveals = foldHoldsMatch(fold.hidden, findQuery);
  useEffect(() => {
    if (findReveals) setOpened(true);
  }, [findReveals, setOpened]);
  const open = opened || findReveals;
  return (
    <SparkTurn>
      <div
        className={`cora-settled-turn${failed ? " is-failed" : ""}`}
        data-manager-call-id={sparkCallId}
        data-turn-status={item.status}
        style={{ display: "flex", flexDirection: "column", gap: 7, minWidth: 0 }}
      >
        {failed ? (
          <TurnErrorCard title={item.title} error={item.detail} retryRunId={retryRunId} />
        ) : foldable ? (
          <button
            type="button"
            className="cora-turn-head cora-turn-head--fold"
            aria-expanded={open}
            onClick={() => setOpened(!open)}
          >
            {item.title}
            <ChevronGlyph open={open} />
          </button>
        ) : (
          <div className="cora-turn-head">{item.title}</div>
        )}
        <TurnSegments segments={open ? segments : fold.kept} />
      </div>
    </SparkTurn>
  );
}

// Rows are virtualized, so a row scrolled away unmounts. What the reader opened
// must survive that, or a row would change height as it scrolls back in.
const rememberedOpen = new Set<string>();

export function useRememberedOpen(key: string): [boolean, (open: boolean) => void] {
  const [open, setOpen] = useState(() => rememberedOpen.has(key));
  const set = useCallback((next: boolean) => {
    if (next) rememberedOpen.add(key);
    else rememberedOpen.delete(key);
    setOpen(next);
  }, [key]);
  return [open, set];
}

// A long message folds to a fading excerpt, as T3 Code's does, so it cannot push
// the reply off screen. Find opens the one it lands on.
export function CollapsibleUserText({
  id,
  text,
  findCurrent,
}: {
  id: string;
  text: string;
  findCurrent: boolean;
}) {
  const collapsible = shouldCollapseUserMessage(text);
  const [opened, setOpened] = useRememberedOpen(`message:${id}`);
  const reveal = collapsible && findCurrent;
  useEffect(() => {
    if (reveal) setOpened(true);
  }, [reveal, setOpened]);
  const open = opened || reveal;
  return (
    <>
      <div className={`cora-user-md${collapsible && !open ? " is-collapsed" : ""}`}>
        <Markdown text={text} />
      </div>
      {collapsible && (
        <button
          type="button"
          className="cora-user-more"
          aria-expanded={open}
          onClick={() => setOpened(!open)}
        >
          {open ? "Show less" : "Show full message"}
        </button>
      )}
    </>
  );
}

export function ChevronGlyph({ open }: { open: boolean }) {
  return (
    <svg
      className={`cora-turn-chevron${open ? " is-open" : ""}`}
      width="12"
      height="12"
      viewBox="0 0 12 12"
      fill="none"
      aria-hidden
    >
      <path d="m4.5 2.5 3.5 3.5-3.5 3.5" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

// The one segment renderer both the live and the settled turn share, so a
// turn finishing never changes what its prose and tool rows look like.
export function TurnSegments({ segments, live = false }: { segments: LiveTurnSegment[]; live?: boolean }) {
  const groups: Array<LiveTurnSegment | LiveTurnSegment[]> = [];
  for (const segment of segments) {
    const previous = groups[groups.length - 1];
    if (segment.kind === "tool" && Array.isArray(previous)) previous.push(segment);
    else groups.push(segment.kind === "tool" ? [segment] : segment);
  }
  return (
    <>
      {groups.map((group) => {
        if (Array.isArray(group)) {
          return (
            <div key={`tools:${group[0].id}`} className="cora-tool-stack">
              {group.map((segment) =>
                segment.kind === "tool" ? (
                  <div key={segment.id} data-execution-kind="tool">
                    <LiveToolRow call={segment.call} live={live} />
                  </div>
                ) : null,
              )}
            </div>
          );
        }
        const segment = group;
        if (segment.kind === "text") {
          return (
            <div
              key={segment.id}
              className="cora-message cora-message--assistant"
              data-message-author="cora"
              data-execution-kind="text"
              style={SPARK_BUBBLE_STYLE}
            >
              <Markdown text={segment.text} streaming={live} />
            </div>
          );
        }
        if (segment.kind === "tool") {
          return (
            <div key={segment.id} data-execution-kind="tool">
              <LiveToolRow call={segment.call} live={live} />
            </div>
          );
        }
        return (
          <div key={segment.id} role="alert" data-execution-kind="error" style={LIVE_ERROR_STYLE}>
            {segment.message}
          </div>
        );
      })}
    </>
  );
}

export type LiveTurnSegment =
  | { kind: "text"; id: string; text: string }
  | { kind: "tool"; id: string; call: Extract<ExecutionBlock, { kind: "tool" }> }
  | { kind: "error"; id: string; message: string };

// Preserve provider order exactly. Every tool row remains visible while the
// turn is live, matching the CLI transcript instead of hiding earlier work.
export function liveTurnSegments(blocks: ExecutionBlock[]): LiveTurnSegment[] {
  const segments: LiveTurnSegment[] = [];
  for (const block of blocks) {
    if (block.kind === "note") continue;
    if (block.kind === "text") {
      if (block.text.trim().length === 0) continue;
      segments.push({ kind: "text", id: block.id, text: block.text });
      continue;
    }
    if (block.kind === "error") {
      segments.push({ kind: "error", id: block.id, message: block.message });
      continue;
    }
    segments.push({ kind: "tool", id: block.id, call: block });
  }
  return segments;
}

const STALL_AFTER_MS = 90_000;
const STOP_CHORD_HINT = chordToHint(mod("."));

// Shown once a live turn has produced nothing for STALL_AFTER_MS. Ticks on its
// own so the turn above it does not re-render.
function StallHint({ since }: { since: string }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 5_000);
    return () => window.clearInterval(timer);
  }, []);
  const last = Date.parse(since);
  if (!Number.isFinite(last) || now - last < STALL_AFTER_MS) return null;
  const minutes = Math.floor((now - last) / 60_000);
  const silence = minutes >= 1 ? `${minutes}m` : `${Math.floor((now - last) / 1000)}s`;
  return (
    <div className="cora-stall-hint" role="status" style={STALL_HINT_STYLE}>
      No output for {silence}. Keep waiting, or stop Cora ({STOP_CHORD_HINT}) and retry.
    </div>
  );
}

// Ticks " for 12s" onto the Working header without re-rendering the turn each
// second: the interval writes textContent through a ref (same trick t3code
// uses for its Working timer).
function ElapsedSince({ since }: { since: string }) {
  const ref = useRef<HTMLSpanElement | null>(null);
  useEffect(() => {
    const started = Date.parse(since);
    if (!Number.isFinite(started)) return undefined;
    const update = () => {
      if (!ref.current) return;
      const seconds = Math.max(0, Math.floor((Date.now() - started) / 1000));
      const label = seconds >= 60 ? `${Math.floor(seconds / 60)}m ${seconds % 60}s` : `${seconds}s`;
      ref.current.textContent = seconds > 0 ? ` for ${label}` : "…";
    };
    update();
    const timer = window.setInterval(update, 1000);
    return () => window.clearInterval(timer);
  }, [since]);
  return <span ref={ref} style={{ fontVariantNumeric: "tabular-nums" }}>…</span>;
}

function ExecutionTrace({
  turn,
  finalAnswer,
  window,
}: {
  turn: ExecutionTurn;
  finalAnswer?: string;
  window?: ToolItem["traceWindow"];
}) {
  const visibleBlocks = omitDuplicatedFinalAnswer(
    blocksInTraceWindow(turn.blocks, window),
    finalAnswer,
  );
  // Notes stay in the record and are counted here, but nothing renders them:
  // a slice that holds only notes still means the turn produced something, so
  // the waiting ellipsis below must not claim otherwise.
  const noteCount = visibleBlocks.filter((block) => block.kind === "note").length;
  const primary = visibleBlocks.filter((block) => block.kind !== "note");
  return (
    <div style={EXECUTION_TRACE_STYLE} data-testid={`execution-trace-${turn.sparkCallId}`}>
      {primary.map((block) => {
        if (block.kind === "text") {
          return (
            <div key={block.id} style={EXECUTION_TEXT_STYLE} data-execution-kind="text">
              <Markdown text={block.text} />
            </div>
          );
        }
        if (block.kind === "tool") {
          return (
            <div key={block.id} data-execution-kind="tool">
              <LiveToolRow call={block} />
            </div>
          );
        }
        return (
          <div key={block.id} role="alert" style={LIVE_ERROR_STYLE} data-execution-kind="error">
            {block.message}
          </div>
        );
      })}
      {/* The waiting ellipsis means "nothing streamed YET"; a windowed slice
          of settled history that happens to be empty is not waiting. */}
      {primary.length === 0 && noteCount === 0 && !window && <LiveEllipsis />}
    </div>
  );
}

function omitDuplicatedFinalAnswer(blocks: ExecutionBlock[], finalAnswer?: string): ExecutionBlock[] {
  if (!finalAnswer?.trim()) return blocks;
  const normalizedFinal = normalizeComparableText(finalAnswer);
  let lastTextIndex = -1;
  for (let index = blocks.length - 1; index >= 0; index -= 1) {
    if (blocks[index].kind === "text") {
      lastTextIndex = index;
      break;
    }
  }
  if (lastTextIndex < 0) return blocks;
  const last = blocks[lastTextIndex];
  if (last.kind !== "text" || normalizeComparableText(last.text) !== normalizedFinal) return blocks;
  return blocks.filter((_, index) => index !== lastTextIndex);
}

function normalizeComparableText(text: string): string {
  return text.replace(/\r\n/g, "\n").trim();
}

function ToolDetails({ item, compact = false }: { item: ToolItem; compact?: boolean }) {
  // One quiet sentence-case line replaces the old all-caps meta grid. Labels
  // stay in the data as lookup keys (compactToolStats, shouldRenderTimelineItem
  // match them by string); values are already self-describing. "Files" is
  // skipped — the file list below carries it.
  // Duration reads through the live helper so an open row counts up in step
  // with the collapsed one.
  const liveDuration = toolDurationLabel(item);
  const metaLine = item.meta
    .filter((meta) => meta.label !== "Files")
    .map((meta) => (meta.label === "Duration" ? liveDuration ?? meta.value : meta.value))
    .join(" · ");
  const lineage = item.attempts && item.attempts.length > 1 ? item.attempts : null;
  return (
    <div style={{ ...TOOL_DETAILS_STYLE, ...(compact ? TOOL_DETAILS_COMPACT_STYLE : {}) }}>
      {lineage && (
        <div style={{ display: "flex", flexDirection: "column", gap: 3 }}>
          {lineage.map((attempt, index) => (
            <div
              key={attempt.id}
              style={{
                ...TOOL_META_LINE_STYLE,
                color: attempt.failed
                  ? "var(--danger)"
                  : attempt.pending
                    ? "var(--warn)"
                    : index === lineage.length - 1
                      ? "var(--ink-dim)"
                      : "var(--muted)",
              }}
            >
              Attempt {attempt.number} · {attempt.outcome}
            </div>
          ))}
        </div>
      )}
      {item.detail && !metaLine.includes(item.detail) && (
        <div style={TOOL_DETAIL_STYLE}>{item.detail}</div>
      )}
      {item.files.length > 0 && (
        <div style={TOOL_FILE_LIST_STYLE}>
          {item.files.map((file) => (
            <a
              key={file.path}
              href={fileUrl(file.path)}
              onClick={(event) => {
                event.preventDefault();
                void window.spark.openExternal(fileUrl(file.path));
              }}
              title={file.path}
              style={TOOL_FILE_STYLE}
            >
              <span style={TOOL_FILE_NAME_STYLE}>{file.name}</span>
              <span style={TOOL_FILE_SIZE_STYLE}>{formatBytes(file.size)}</span>
            </a>
          ))}
        </div>
      )}
      {metaLine && <div style={TOOL_META_LINE_STYLE}>{metaLine}</div>}
    </div>
  );
}

function activityGroupSummary(items: ToolItem[]): { title: string; detail: string } {
  // Workers are counted as logical workers (one row per task); attempts are
  // mentioned only when retries make them exceed the worker count.
  let workers = 0;
  let attempts = 0;
  let model = 0;
  let context = 0;
  for (const item of items) {
    if (item.activity === "worker") {
      workers += 1;
      // Only attempts that actually ran; the trailing pending beat is a
      // promise, not a try.
      attempts += item.attempts?.filter((attempt) => !attempt.pending).length ?? 1;
    } else if (item.activity === "manager") {
      model += 1;
    } else {
      context += 1;
    }
  }
  const detail = [
    workers > 0 ? `${workers} ${workers === 1 ? "worker" : "workers"}` : null,
    attempts > workers ? `${attempts} attempts` : null,
    model > 0 ? `${model} model` : null,
    context > 0 ? `${context} context` : null,
  ].filter((part): part is string => Boolean(part)).join(" · ");
  return {
    title: `${items.length} ${items.length === 1 ? "action" : "actions"} completed`,
    detail,
  };
}

function compactToolStats(item: ToolItem): string {
  const duration = toolDurationLabel(item);
  if (item.activity === "context") {
    const files = toolMetaValue(item, "Files");
    return files ? `${files} ${files === "1" ? "file" : "files"}` : "";
  }
  if (item.activity === "manager") {
    const tokens = toolMetaValue(item, "Tokens");
    return [duration, tokens].filter(Boolean).join(" / ");
  }
  // The Exit meta value is already self-describing ("exit 1").
  const exit = toolMetaValue(item, "Exit");
  return [duration, exit].filter(Boolean).join(" · ");
}

function toolMetaValue(item: ToolItem, label: string): string | null {
  return item.meta.find((meta) => meta.label === label)?.value ?? null;
}

function toolToneColor(item: ToolItem): string {
  if (item.tone === "failed") return "var(--danger)";
  if (item.tone === "live") return "var(--accent)";
  // A worker between attempts: warn when it is a retry (something went wrong
  // and is being redone), plain muted when it is simply waiting for its turn.
  if (item.tone === "queued") {
    return (item.pending?.number ?? 1) > 1 ? "var(--warn)" : "var(--muted)";
  }
  if (item.activity === "context") return "var(--info)";
  return "var(--muted-2)";
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${trimByteNumber(bytes / 1024)} KB`;
  return `${trimByteNumber(bytes / (1024 * 1024))} MB`;
}

function trimByteNumber(value: number): string {
  return value >= 10 ? value.toFixed(0) : value.toFixed(1).replace(/\.0$/, "");
}

// One quiet worker section inside the step's single disclosure. Changed files
// stay exposed with the worker detail so opening a step never leads to a
// second nested dropdown.
function StepWorkerRow({ worker }: { worker: ChatWorker }) {
  // runtimeState (from the live terminal poller) wins over the static
  // workerTask status for the dot tone, because it reflects what the agent
  // is doing *right now* — accept ("blocked" → steady red) is more urgent
  // than the task-status colour. Falls back to the task-status colour when
  // no live state has been reported yet. The text still uses the task
  // status so the orchestration lifecycle stays readable.
  const liveColor = runtimeStateColor(worker.runtimeState);
  // A worker owed a retry has no live runtime state (its replacement has not
  // launched), and its task status is a bland "queued". Warn is what says
  // "this one already came back once".
  const retryPending = (worker.pending?.number ?? 1) > 1;
  const color = liveColor
    ?? (retryPending ? "var(--warn)" : workerStatusColor(worker.status));
  // Only animate "working". The other live states (blocked / idle / done)
  // and any non-running task status stay static. Counter-intuitive but
  // herdr-validated: pulsing everything makes nothing read as urgent.
  const pulse = worker.runtimeState === "working";
  const titleSuffix = worker.runtimeState ? ` · ${worker.runtimeState}` : "";
  const attemptCount = worker.attemptCount ?? 0;
  const folded = React.useContext(StepWorkerRowsContext).get(worker.id);
  useNowTick(1000, folded ? isToolRowTicking(folded) : false);
  const elapsed = folded ? toolDurationLabel(folded) : null;
  const failure = folded?.tone === "failed" && folded.detail ? folded.detail : null;
  const iconState: ActivityIconState = pulse
    ? "running"
    : worker.status === "accepted"
      ? "done"
      : worker.status === "failed" || worker.status === "cancelled"
        ? "failed"
        : "dot";
  const detail = [
    // The model, not the runtime: "claude" only names the subscription Pi
    // authenticates against, and two workers wearing it can be very different
    // models. Falls back to the runtime label until an attempt reports one.
    workerModelLabel(worker.model, runtimeLabel(worker.runtime)),
    // The spinner already says running; any other state is worth the words.
    pulse ? null : workerStatusLabel(worker.status),
    retryPending
      ? `retry ${worker.pending?.number} of ${workerAttemptDenominator((worker.pending?.number ?? 1))}`
      : attemptCount > 1
        ? `attempt ${attemptCount} of ${workerAttemptDenominator(attemptCount)}`
        : null,
    elapsed,
  ].filter(Boolean).join(" · ");
  const diff = worker.diff;
  const hasDiff = Boolean(diff && diff.fileCount > 0);
  const openWorker = React.useContext(WorkerOpenContext);
  // A worker that has not launched yet has nothing to go inside: no brief on
  // disk, no steps.
  const canOpen = Boolean(openWorker && worker.attemptId);
  const rowContent = (
    <>
      <ActivityIcon state={iconState} color={iconState === "done" ? "var(--ok)" : color} />
      <span style={{ ...TOOL_TITLE_STYLE, fontWeight: 500 }}>{worker.title}</span>
      <span style={TOOL_INLINE_DETAIL_STYLE}>{detail}</span>
      {hasDiff && diff && (
        <span style={{ ...TOOL_STATS_STYLE, display: "inline-flex", alignItems: "center", gap: 5 }}>
          <span>{diff.fileCount} {diff.fileCount === 1 ? "file" : "files"}</span>
          <span style={{ color: "var(--ok)" }}>+{diff.additions}</span>
          <span style={{ color: "var(--danger)" }}>−{diff.deletions}</span>
        </span>
      )}
    </>
  );
  return (
    <div
      style={{
        display: "flex",
        flexDirection: "column",
        minWidth: 0,
      }}
    >
      {canOpen ? (
        <button
          type="button"
          className="cora-step-worker-open"
          data-worker-row={worker.id}
          title={`${worker.title}: ${worker.status}${titleSuffix}`}
          aria-label={detail ? `Open ${worker.title}, ${detail}` : `Open ${worker.title}`}
          onClick={() => openWorker?.(worker.id)}
        >
          {rowContent}
          <span className="cora-step-worker-open__go" aria-hidden>
            Open
            <svg width="11" height="11" viewBox="0 0 16 16" fill="none">
              <path d="m6 3.5 4.5 4.5L6 12.5" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
          </span>
        </button>
      ) : (
        <div
          title={`${worker.title}: ${worker.status}${titleSuffix}`}
          style={{
            display: "flex",
            alignItems: "center",
            gap: 8,
            minHeight: 26,
            minWidth: 0,
            padding: "1px 0",
          }}
        >
          {rowContent}
        </div>
      )}
      {failure && <div className="cora-step-worker__failure">{failure}</div>}
      {hasDiff && diff && (
        <div
          style={{
            margin: "2px 0 4px 12px",
            padding: "3px 0 3px 12px",
            borderLeft: "1px solid color-mix(in oklab, var(--rule-soft) 66%, transparent)",
            display: "flex",
            flexDirection: "column",
            gap: 3,
          }}
        >
          {diff.files.map((file) => (
            <button
              type="button"
              key={file.path}
              className="cora-worker-diff-file"
              title={`Open the current working-tree diff of ${file.path} (it can include changes made after this worker)`}
              aria-label={`Open changes for ${file.path}`}
              onClick={() => {
                window.dispatchEvent(
                  new CustomEvent("spark:open-diff", { detail: { path: file.path } }),
                );
              }}
              style={WORKER_DIFF_FILE_BUTTON_STYLE}
            >
              <span
                style={{
                  color: "var(--ink-dim)",
                  fontFamily: "var(--font-mono)",
                  fontSize: 10,
                  overflow: "hidden",
                  textOverflow: "ellipsis",
                  whiteSpace: "nowrap",
                  flex: 1,
                  minWidth: 0,
                }}
              >
                {file.path}
              </span>
              <span style={{ ...TOOL_STATS_STYLE, color: "var(--ok)" }}>+{file.additions}</span>
              <span style={{ ...TOOL_STATS_STYLE, color: "var(--danger)" }}>−{file.deletions}</span>
            </button>
          ))}
          {diff.fileCount > diff.files.length && (
            <span style={{ ...TOOL_INLINE_DETAIL_STYLE, flex: "none" }}>
              +{diff.fileCount - diff.files.length} more files
            </span>
          )}
        </div>
      )}
    </div>
  );
}

// Map the renderer-side terminal poller's RuntimeState to design-token
// colors. Reuses the same tokens the rest of the chat uses so a theme swap
// flows through automatically:
//   working → accent (the live "spinner is on" colour).
//   blocked → danger (steady red, no pulse — the "act on this" indicator).
//   stalled → warn   (amber: nothing has been heard from it for a long while).
//   idle    → muted (the agent is between turns, nothing for you to do).
//   done    → ok    (the foreground TUI exited; the attempt may still wrap).
// Returns null when there's no live state yet, so the caller can fall back
// to the orchestration status colour.
function runtimeStateColor(state: ChatWorker["runtimeState"]): string | null {
  switch (state) {
    case "working":
    case "background":
      return "var(--accent)";
    case "blocked":
      return "var(--danger)";
    case "stalled":
      return "var(--warn)";
    case "idle":
      return "var(--muted-2)";
    case "done":
      return "var(--ok)";
    default:
      return null;
  }
}

function deliveryStateLabel(
  state: NonNullable<MessageItem["deliveryState"]>,
): string {
  if (state === "queued") return "Queued";
  if (state === "submitted") return "Submitted";
  if (state === "cancelled") return "Cancelled";
  return "Acknowledged";
}

// Force-deliver the queue: stop Cora's live turn and start a fresh one that
// carries every queued message, in order. What the stopped turn already did
// stays and its workers keep running, but its unfinished answer is abandoned,
// which is why this is an explicit action and never the default.
function SendNowControl({ runId }: { runId: string }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const sendNow = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const run = await window.spark.orchestration.deliverQueuedMessagesNow(runId);
      window.dispatchEvent(new CustomEvent("spark:run-snapshot", { detail: { run } }));
    } catch (err) {
      setError(unwrapIpcError(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <span style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
      <button
        type="button"
        onClick={() => void sendNow()}
        title="Stop Cora's current turn and send every queued message now"
        aria-label="Send queued messages now"
        disabled={busy}
        className="cora-chip-btn"
      >
        <SendNowGlyph />
        <span>Send now</span>
      </button>
      {error && (
        <span style={{ color: "var(--danger)", fontSize: 11 }} title={error}>
          {error}
        </span>
      )}
    </span>
  );
}

// Pull a still-queued message back out of the outbox: cancel it in the store
// (guarded there against the turn having just claimed it) and return its text
// to the composer for editing/resending. Appears only while the message's
// deliveryState is "queued", so it can never un-send delivered text.
function UnqueueControl({
  runId,
  messageId,
  compact = false,
}: {
  runId: string;
  messageId: string;
  compact?: boolean;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Losing the race to the turn that just took the message is not a failure:
  // the message reached Cora, which is what Send already promised.
  const [notice, setNotice] = useState<string | null>(null);

  const unqueue = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const result = await window.spark.orchestration.cancelQueuedMessage({ runId, messageId });
      // Same immediate-rerender channel as UndoControl: the queued row
      // disappears without waiting for the debounced runs refresh.
      window.dispatchEvent(
        new CustomEvent("spark:run-snapshot", { detail: { run: result.run } }),
      );
      const restoredAttachments = result.restoredAttachments ?? [];
      if (result.restoredText || restoredAttachments.length > 0) {
        // Append (no replace): a draft the user is mid-typing must survive.
        // Attachments ride along so pasted images come back with the text.
        window.dispatchEvent(
          new CustomEvent("spark:prefill-composer", {
            detail: { text: result.restoredText, attachments: restoredAttachments },
          }),
        );
      }
    } catch (err) {
      const message = unwrapIpcError(err);
      if (/already picked this message up/.test(message)) setNotice("Already sent to Cora");
      else setError(message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <span style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
      <button
        type="button"
        onClick={() => void unqueue()}
        title={compact ? "Unqueue: remove it and edit it in the composer" : "Remove from the queue and edit it in the composer"}
        aria-label="Unqueue message"
        disabled={busy}
        className={compact ? "cora-message-ghost-action" : "cora-chip-btn"}
      >
        <UnqueueGlyph />
        {compact ? null : <span>Unqueue</span>}
      </button>
      {notice && <span style={{ color: "var(--muted)", fontSize: 11 }}>{notice}</span>}
      {error && (
        <span style={{ color: "var(--danger)", fontSize: 11 }} title={error}>
          {error}
        </span>
      )}
    </span>
  );
}

// A count badge for a message that was sent (or asked) more than once in a
// row — see buildChatTimeline's adjacent-duplicate collapse.
function UndoControl({ runId, checkpoint }: { runId: string; checkpoint: Checkpoint }) {
  const [open, setOpen] = useState(false);
  const [confirmCode, setConfirmCode] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [hover, setHover] = useState(false);
  const [pressed, setPressed] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) setConfirmCode(false);
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onDown = (event: MouseEvent) => {
      if (
        wrapRef.current &&
        event.target instanceof Node &&
        !wrapRef.current.contains(event.target)
      ) {
        setOpen(false);
      }
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  const undo = async (scope: "chat" | "chat+code") => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const result = await window.spark.orchestration.undoToCheckpoint({
        runId,
        checkpointId: checkpoint.id,
        scope,
      });
      // Push the fresh RunState through the renderer's snapshot channel so the
      // chat re-renders immediately (the undo pill goes away, trimmed messages
      // disappear). Without this we'd wait for the 250ms debounced listRuns
      // refresh that the orchestration event channel triggers — long enough
      // for the UI to feel stuck.
      window.dispatchEvent(
        new CustomEvent("spark:run-snapshot", { detail: { run: result.run } }),
      );
      // Drop the undone message back into the composer so the user can edit
      // and resend — same shape as an "edit your last message" UX. Replace,
      // not append, since we're recovering the prior draft verbatim.
      if (result.restoredText) {
        window.dispatchEvent(
          new CustomEvent("spark:prefill-composer", {
            detail: { text: result.restoredText, replace: true },
          }),
        );
      }
      setOpen(false);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const hasCodeSnapshot = !!checkpoint.sha;

  return (
    <div ref={wrapRef} style={{ position: "relative" }}>
      <button
        type="button"
        onClick={() => setOpen((value) => !value)}
        title="Undo to this point"
        aria-label="Undo to this point"
        disabled={busy}
        onMouseEnter={() => setHover(true)}
        onMouseLeave={() => {
          setHover(false);
          setPressed(false);
        }}
        onMouseDown={() => setPressed(true)}
        onMouseUp={() => setPressed(false)}
        style={{
          appearance: "none",
          display: "inline-flex",
          alignItems: "center",
          gap: 4,
          height: 20,
          padding: "0 8px",
          // A quiet ghost control: no resting outline (a border made it read as
          // a heavy box under the bubble). The affordance reveals on hover/open
          // via the soft ink-tint fill alone; a 1px border stays only while the
          // menu is open so the trigger anchors its popover. Borders are 1px in
          // every state — transparent↔colored, never a width change.
          border: open ? "1px solid var(--rule-soft)" : "1px solid transparent",
          borderRadius: "var(--radius-control, 7px)",
          // No inline box-shadow here, so the global :focus-visible ring still
          // renders for keyboard users. Press gets a momentary darker fill.
          background:
            pressed && !busy
              ? "var(--press, color-mix(in oklab, var(--ink) 12%, transparent))"
              : open || hover
                ? "var(--hover)"
                : "transparent",
          color: open || hover ? "var(--ink-dim)" : "var(--muted)",
          fontFamily: "var(--font-sans)",
          fontSize: 10.5,
          fontWeight: 600,
          cursor: "default",
          transition:
            "background var(--motion-fast) var(--ease-out), color var(--motion-fast) var(--ease-out), border-color var(--motion-fast) var(--ease-out)",
        }}
      >
        <UndoGlyph />
        <span>Undo</span>
      </button>
      {open && (
        <div
          className="spark-menu"
          style={{
            position: "absolute",
            top: "calc(100% + 4px)",
            right: 0,
            zIndex: 30,
            minWidth: 196,
            padding: 5,
          }}
        >
          <UndoMenuRow
            label="Undo message"
            sub="Rewind chat only"
            onClick={() => void undo("chat")}
            disabled={busy}
          />
          <UndoMenuRow
            label={confirmCode ? "Click again to restore files" : "Undo message and code"}
            sub={
              !hasCodeSnapshot
                ? checkpoint.snapshotError
                  ? `No workspace snapshot: ${checkpoint.snapshotError}`
                  : "No workspace snapshot available"
                : confirmCode
                  ? "Every file changed since this message goes back, yours included. Your current files are saved first."
                  : "Rewind chat + restore workspace files"
            }
            danger
            onClick={() => {
              // Restoring files is destructive across the whole workspace, so
              // it takes a second, explicit click.
              if (!confirmCode) {
                setConfirmCode(true);
                return;
              }
              void undo("chat+code");
            }}
            disabled={busy || !hasCodeSnapshot}
          />
          {error && (
            <div style={{ color: "var(--danger)", fontSize: 10.5, padding: "5px 8px" }}>
              {error}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function UndoMenuRow({
  label,
  sub,
  danger = false,
  disabled = false,
  onClick,
}: {
  label: string;
  sub: string;
  danger?: boolean;
  disabled?: boolean;
  onClick: () => void;
}) {
  const [hover, setHover] = useState(false);
  const [pressed, setPressed] = useState(false);
  const [focusRing, setFocusRing] = useState(false);
  const live = !disabled;
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => {
        setHover(false);
        setPressed(false);
      }}
      onMouseDown={() => setPressed(true)}
      onMouseUp={() => setPressed(false)}
      onFocus={(event) => setFocusRing(event.target.matches(":focus-visible"))}
      onBlur={() => setFocusRing(false)}
      style={{
        appearance: "none",
        width: "100%",
        display: "flex",
        flexDirection: "column",
        alignItems: "flex-start",
        gap: 1,
        border: "none",
        borderRadius: "var(--radius-control, 7px)",
        background:
          pressed && live
            ? "var(--press, color-mix(in oklab, var(--ink) 12%, transparent))"
            : hover && live
              ? "var(--hover)"
              : "transparent",
        padding: "6px 9px",
        fontFamily: "var(--font-sans)",
        textAlign: "left",
        cursor: live ? "pointer" : "default",
        opacity: disabled ? 0.5 : 1,
        boxShadow: focusRing ? "var(--focus-ring)" : "none",
        transition:
          "background var(--motion-fast) var(--ease-out), opacity var(--motion-fast) var(--ease-out), box-shadow var(--motion-fast) var(--ease-out)",
      }}
    >
      <span
        style={{
          fontSize: 12,
          fontWeight: 600,
          color: danger ? "var(--danger)" : "var(--ink)",
        }}
      >
        {label}
      </span>
      <span style={{ fontSize: 10.5, color: "var(--muted)" }}>{sub}</span>
    </button>
  );
}

function UndoGlyph() {
  return (
    <svg width="10" height="10" viewBox="0 0 12 12" fill="none" aria-hidden>
      <path
        d="M2.5 5.5 L4.5 3.5 M2.5 5.5 L4.5 7.5 M2.5 5.5 H7 a2.5 2.5 0 0 1 0 5 H5"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinecap="round"
        strokeLinejoin="round"
        fill="none"
      />
    </svg>
  );
}

function RepeatChip({ count }: { count: number }) {
  return (
    <span
      title={`Sent ${count} times`}
      style={{
        fontFamily: "var(--font-mono)",
        fontSize: 9.5,
        fontWeight: 600,
        color: "var(--muted)",
        background: "color-mix(in oklab, var(--ink) 6%, transparent)",
        border: "1px solid var(--rule-soft)",
        borderRadius: 999,
        padding: "1px 6px",
        flex: "0 0 auto",
      }}
    >
      {`×${count}`}
    </span>
  );
}

// Idle conversation state — shares the one app-wide empty-state rhythm
// (.spark-empty + .spark-eyebrow) so it reads as a smaller echo of the
// WelcomeState hero rather than a one-off layout.
function ConversationEmpty() {
  return (
    <div className="spark-empty" style={{ margin: "auto", maxWidth: 250 }}>
      <span aria-hidden style={{ color: "var(--accent-text)", display: "inline-flex" }}>
        <SparkMark />
      </span>
      <span className="spark-eyebrow">Getting started</span>
      <span className="spark-empty__body">
        Cora is warming up. Its plan and progress will appear here.
      </span>
    </div>
  );
}

function StatusDot({ color, pulse, size = 7 }: { color: string; pulse: boolean; size?: number }) {
  return (
    <span
      aria-hidden
      style={{
        width: size,
        height: size,
        borderRadius: 999,
        background: color,
        flex: `0 0 ${size}px`,
        animation: pulse ? "spark-pulse 1.3s ease-in-out infinite" : undefined,
      }}
    />
  );
}

// Shared clickable header for every collapsible row (step cards, activity
// groups, tool rows, live-tool rows). Adds the universal hover / press / focus
// beats the rows used to lack: a momentary --press fill on press (a transform
// would break the row seam) and the global focus-visible ring composed back in
// (an inline box-shadow on the button would otherwise clobber it for keyboard
// users). Behaviour is untouched — onClick, title, and children pass straight
// through.
function DisclosureButton({
  baseStyle,
  onClick,
  title,
  children,
}: {
  baseStyle: React.CSSProperties;
  onClick: () => void;
  title?: string;
  children: React.ReactNode;
}) {
  const [hover, setHover] = useState(false);
  const [pressed, setPressed] = useState(false);
  const [focusRing, setFocusRing] = useState(false);
  return (
    <button
      type="button"
      onClick={onClick}
      title={title}
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => {
        setHover(false);
        setPressed(false);
      }}
      onMouseDown={() => setPressed(true)}
      onMouseUp={() => setPressed(false)}
      onFocus={(event) => setFocusRing(event.target.matches(":focus-visible"))}
      onBlur={() => setFocusRing(false)}
      style={{
        ...baseStyle,
        background: pressed
          ? "var(--press, color-mix(in oklab, var(--ink) 12%, transparent))"
          : hover
            ? "var(--hover)"
            : (baseStyle.background ?? "transparent"),
        boxShadow: focusRing ? "var(--focus-ring)" : baseStyle.boxShadow,
        transition:
          "background var(--motion-fast) var(--ease-out), box-shadow var(--motion-fast) var(--ease-out)",
      }}
    >
      {children}
    </button>
  );
}

// Disclosure caret — a crisp 1.5px-stroke SVG chevron sharing the in-file
// ChevronRight geometry so every collapse/expand affordance in the stream
// reads as one family. Rotated rather than swapped so the transform is the
// only motion (reduced-motion-safe via the transition token).
function Caret({ open }: { open: boolean }) {
  return (
    <span
      className="cora-caret"
      aria-hidden
      style={{
        flex: "0 0 auto",
        display: "inline-flex",
        // The chevron always closes the row at its right edge, even when no
        // elastic detail text sits between it and the title.
        marginLeft: "auto",
        color: "var(--muted-2)",
        transform: open ? "rotate(90deg)" : "rotate(0deg)",
        transition: "transform var(--motion-fast) var(--ease-out)",
      }}
    >
      <svg width="12" height="12" viewBox="0 0 16 16" fill="none">
        <path
          d="M6 4l4 4-4 4"
          stroke="currentColor"
          strokeWidth="1.5"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
    </span>
  );
}

function SparkMark() {
  return (
    <span aria-hidden style={{ display: "inline-flex", color: "var(--accent-text)" }}>
      <svg width="11" height="11" viewBox="0 0 16 16" fill="none">
        <path
          d="M8 1.25L9.35 6.05L14.15 7.4L9.35 8.75L8 13.55L6.65 8.75L1.85 7.4L6.65 6.05L8 1.25Z"
          fill="currentColor"
        />
      </svg>
    </span>
  );
}

// One Cora turn. Assistant prose sits directly on the conversation canvas;
// only user turns use message bubbles. Status tags remain available for live,
// blocked, and repeated turns without adding a permanent speaker chrome row.
export function SparkTurn({
  children,
  tag,
  repeatCount,
}: {
  children: React.ReactNode;
  tag?: React.ReactNode;
  repeatCount?: number;
}) {
  return (
    <div className="cora-turn" style={SPARK_TURN_STYLE}>
      <div style={SPARK_MAIN_STYLE}>
        {(tag || (repeatCount && repeatCount > 1)) && (
          <div style={SPARK_HEADER_STYLE}>
            {tag}
            {repeatCount && repeatCount > 1 ? <RepeatChip count={repeatCount} /> : null}
          </div>
        )}
        {children}
      </div>
    </div>
  );
}

function NeedsYouChip() {
  return (
    <span style={NEEDS_YOU_CHIP_STYLE}>
      <span aria-hidden style={NEEDS_YOU_DOT_STYLE} />
      Needs you
    </span>
  );
}

function ChevronRight() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden>
      <path
        d="M6 4l4 4-4 4"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

const SCROLL_STYLE: React.CSSProperties = {
  flex: 1,
  minHeight: 0,
  position: "relative",
  overflow: "hidden",
  background: "var(--panel)",
  containerType: "inline-size",
};

// A readable conversation measure inside wide desktop windows. The workbench
// can span 2K+ pixels, but prose should not: keeping one centered column makes
// user turns, Cora responses, and activity rows feel like one conversation
// instead of unrelated panels pinned to opposite edges.
export const CONVERSATION_COLUMN_STYLE: React.CSSProperties = {
  width: "100%",
  maxWidth: 768,
  margin: "0 auto",
};

// The user bubble is a calm neutral panel-2 surface with a single hairline —
// the accent is reserved for live / needs-you / recommended moments, not for
// every message the user has ever sent. A subtle --lift-hi top highlight gives
// it tint-first depth instead of a hard drop shadow.
const USER_HEADER_STYLE: React.CSSProperties = {
  display: "flex",
  flexWrap: "wrap",
  alignItems: "center",
  justifyContent: "flex-end",
  gap: 6,
  minHeight: 18,
};

const USER_TIME_STYLE: React.CSSProperties = {
  color: "var(--muted)",
  fontSize: 11,
  fontVariantNumeric: "tabular-nums",
};

const DELIVERY_CHIP_STYLE: React.CSSProperties = {
  display: "inline-flex",
  alignItems: "center",
  height: 20,
  padding: "0 8px",
  borderRadius: 999,
  background: "color-mix(in oklab, var(--ink) 6%, transparent)",
  color: "var(--ink-dim)",
  fontSize: 11,
  fontWeight: 500,
};

export const USER_BUBBLE_STYLE: React.CSSProperties = {
  maxWidth: "80%",
  boxSizing: "border-box",
  background: "var(--panel-2)",
  border: "none",
  borderRadius: 16,
  padding: 12,
  color: "var(--ink)",
  wordBreak: "break-word",
  boxShadow: "none",
};

// Waiting, not failed: the bubble is the same surface, only quieter, while
// the Queued pill under it carries the state in words.
const USER_QUEUED_BUBBLE_STYLE: React.CSSProperties = {
  opacity: 0.72,
};

const SPARK_TURN_STYLE: React.CSSProperties = {
  display: "block",
};

const SPARK_MAIN_STYLE: React.CSSProperties = {
  minWidth: 0,
  maxWidth: "100%",
  display: "flex",
  flexDirection: "column",
  gap: 7,
  paddingTop: 2,
};

const SPARK_HEADER_STYLE: React.CSSProperties = {
  display: "flex",
  alignItems: "center",
  gap: 8,
  minHeight: 22,
};

const SPARK_BUBBLE_STYLE: React.CSSProperties = {
  width: "100%",
  maxWidth: "100%",
  boxSizing: "border-box",
  color: "var(--ink)",
  background: "transparent",
  border: "none",
  borderRadius: 0,
  padding: "2px 4px",
  boxShadow: "none",
  overflowWrap: "anywhere",
};

// The run-level verdict pill on its own full-width row under the final Cora
// bubble of a completed run. flexBasis:100% breaks it onto its own line
// within SparkTurn's flex column.
const DONE_MARKER_ROW_STYLE: React.CSSProperties = {
  marginTop: 4,
  flexBasis: "100%",
  display: "flex",
  alignItems: "center",
  gap: 6,
};

const COMPLETION_INLINE_STYLE: React.CSSProperties = {
  display: "inline-flex",
  alignItems: "center",
  gap: 5,
  color: "var(--muted)",
};

const COMPLETION_INLINE_LABEL_STYLE: React.CSSProperties = {
  fontSize: 12,
  fontWeight: 500,
  color: "var(--muted)",
};

const COMPLETION_BODY_STYLE: React.CSSProperties = {
  marginTop: 6,
  color: "var(--ink-dim)",
};

const SYSTEM_PILL_STYLE: React.CSSProperties = {
  maxWidth: "90%",
  padding: "3px 8px",
  borderRadius: 999,
  background: "transparent",
  border: "1px solid color-mix(in oklab, var(--rule-soft) 70%, transparent)",
  color: "var(--muted)",
  fontSize: 10,
  lineHeight: 1.35,
  textAlign: "center",
  overflow: "hidden",
  textOverflow: "ellipsis",
  whiteSpace: "nowrap",
};

const NEEDS_YOU_CHIP_STYLE: React.CSSProperties = {
  display: "inline-flex",
  alignItems: "center",
  gap: 5,
  height: 18,
  padding: "0 8px",
  borderRadius: 999,
  fontSize: 9.5,
  fontWeight: 700,
  letterSpacing: "0.06em",
  textTransform: "uppercase",
  color: "var(--warn)",
  border: "1px solid color-mix(in oklch, var(--warn) 42%, transparent)",
  background: "color-mix(in oklch, var(--warn) 12%, transparent)",
};

const NEEDS_YOU_DOT_STYLE: React.CSSProperties = {
  width: 5,
  height: 5,
  borderRadius: 999,
  background: "var(--warn)",
  flex: "0 0 auto",
};

// ── Ask card ────────────────────────────────────────────────────────────────
// The open-question UI: one quiet bordered surface holding a slim header
// line, flat option rows, and a single custom-answer row. Depth comes from
// hover ink tints, not nested borders — the old three-band card read chunky.
const ASK_CARD_STYLE: React.CSSProperties = {
  marginTop: 4,
  border: "1px solid var(--rule-soft)",
  borderRadius: "var(--radius-surface, 10px)",
  overflow: "hidden",
  background: "color-mix(in oklab, var(--ink) 2%, transparent)",
};

const ASK_HEAD_STYLE: React.CSSProperties = {
  display: "flex",
  alignItems: "baseline",
  gap: 8,
  padding: "8px 12px 2px",
};

const ASK_EYEBROW_STYLE: React.CSSProperties = {
  fontFamily: "var(--font-mono)",
  fontSize: 9,
  fontWeight: 700,
  letterSpacing: "0.16em",
  textTransform: "uppercase",
  color: "var(--muted)",
};

const ASK_HINT_STYLE: React.CSSProperties = {
  marginLeft: "auto",
  fontSize: 10,
  color: "var(--muted-2)",
};

const ASK_OPTION_LIST_STYLE: React.CSSProperties = {
  padding: "4px 6px 6px",
  display: "flex",
  flexDirection: "column",
  gap: 1,
};

const QUESTION_OPTION_STYLE: React.CSSProperties = {
  appearance: "none",
  width: "100%",
  display: "grid",
  gridTemplateColumns: "18px minmax(0, 1fr) auto",
  alignItems: "center",
  gap: 9,
  padding: "6px 8px",
  border: "none",
  borderRadius: "var(--radius-control, 7px)",
  color: "var(--ink)",
  textAlign: "left",
  cursor: "default",
  transition:
    "transform var(--motion-fast) var(--ease-out), background var(--motion-fast) var(--ease-out), box-shadow var(--motion-fast) var(--ease-out)",
};

const QUESTION_OPTION_KEY_STYLE: React.CSSProperties = {
  width: 18,
  height: 18,
  borderRadius: 5,
  display: "inline-flex",
  alignItems: "center",
  justifyContent: "center",
  background: "color-mix(in oklab, var(--ink) 7%, transparent)",
  color: "var(--muted)",
  fontFamily: "var(--font-mono)",
  fontSize: 10.5,
  fontWeight: 600,
  fontVariantNumeric: "tabular-nums",
};

const QUESTION_OPTION_KEY_REC_STYLE: React.CSSProperties = {
  background: "var(--accent-soft)",
  color: "var(--accent-text)",
};

// Single-line body: label, then the recommended star, then the description
// trailing in muted ink — the row stays one text line and ellipsizes.
const QUESTION_OPTION_BODY_STYLE: React.CSSProperties = {
  minWidth: 0,
  display: "flex",
  alignItems: "baseline",
  gap: 7,
  overflow: "hidden",
  whiteSpace: "nowrap",
};

const QUESTION_OPTION_LABEL_STYLE: React.CSSProperties = {
  flex: "0 0 auto",
  fontSize: 12.5,
  fontWeight: 600,
  color: "var(--ink)",
};

// Recommended marker: a 4px accent dot (with a title tooltip), aligned into
// the text baseline gap — the uppercase pill was the loudest thing in the row.
const QUESTION_RECOMMENDED_STYLE: React.CSSProperties = {
  flex: "0 0 auto",
  width: 4,
  height: 4,
  borderRadius: 999,
  background: "var(--accent)",
  alignSelf: "center",
};

const QUESTION_OPTION_DESCRIPTION_STYLE: React.CSSProperties = {
  flex: "0 1 auto",
  color: "var(--muted)",
  fontSize: 11.5,
  overflow: "hidden",
  textOverflow: "ellipsis",
  whiteSpace: "nowrap",
};

const QUESTION_OPTION_GO_STYLE: React.CSSProperties = {
  flex: "0 0 auto",
  display: "inline-flex",
  color: "var(--muted)",
  transition:
    "opacity var(--motion-fast) var(--ease-out), transform var(--motion-fast) var(--ease-out)",
};

// Custom answer: a single hairline-separated row. The textarea is borderless
// and flush; the Send button only appears once there is text, so at rest the
// row reads as a one-line "Or type your own answer…" affordance.
const ASK_CUSTOM_STYLE: React.CSSProperties = {
  padding: "2px 6px 6px",
  borderTop: "1px solid var(--rule-soft)",
  marginTop: 2,
  display: "flex",
  alignItems: "flex-end",
  gap: 8,
};

const ASK_CUSTOM_INPUT_STYLE: React.CSSProperties = {
  flex: "1 1 auto",
  boxSizing: "border-box",
  resize: "none",
  minHeight: 30,
  maxHeight: 120,
  overflowY: "auto",
  border: "none",
  borderRadius: "var(--radius-control, 7px)",
  background: "transparent",
  color: "var(--ink)",
  outline: "none",
  padding: "8px 8px 6px",
  fontFamily: "var(--font-sans)",
  fontSize: 12.5,
  lineHeight: 1.5,
};

const QUESTION_ERROR_STYLE: React.CSSProperties = {
  margin: "0 10px 10px",
  color: "var(--danger)",
  background: "var(--danger-soft)",
  border: "1px solid color-mix(in oklch, var(--danger) 34%, transparent)",
  borderRadius: "var(--radius-control, 7px)",
  padding: "6px 8px",
  fontSize: 11,
  lineHeight: 1.4,
};

// The step index rides in front of the title as plain muted text — never a
// chip.
const STEP_INDEX_TEXT_STYLE: React.CSSProperties = {
  color: "var(--muted)",
  fontSize: 12,
  fontVariantNumeric: "tabular-nums",
  flex: "0 0 auto",
};

const STEP_TITLE_STYLE: React.CSSProperties = {
  flex: "0 1 auto",
  minWidth: 0,
  color: "var(--ink)",
  fontSize: 12.5,
  fontWeight: 600,
  overflow: "hidden",
  textOverflow: "ellipsis",
  whiteSpace: "nowrap",
};

const STEP_GOAL_INLINE_STYLE: React.CSSProperties = {
  flex: 1,
  minWidth: 0,
  color: "var(--muted)",
  fontSize: 12,
  overflow: "hidden",
  textOverflow: "ellipsis",
  whiteSpace: "nowrap",
};

// Right-aligned quiet worker progress ("2 of 3 workers") on the step row.
const STEP_PROGRESS_STYLE: React.CSSProperties = {
  flex: "0 0 auto",
  marginLeft: "auto",
  color: "var(--muted)",
  fontSize: 11,
  fontVariantNumeric: "tabular-nums",
  whiteSpace: "nowrap",
};

// Expanded step content is indentation under the row, not a boxed body.
// Left padding lines the goal up with the header title (4px button padding +
// 14px status slot + 8px gap); worker rows bring their own slot and sit one
// slot further in.
const STEP_BODY_STYLE: React.CSSProperties = {
  padding: "0 8px 8px 26px",
  display: "flex",
  flexDirection: "column",
  gap: 4,
};

const ACTIVITY_GROUP_STYLE: React.CSSProperties = {
  margin: "1px 0",
  borderRadius: "var(--radius-control, 7px)",
};

const ACTIVITY_GROUP_HEADER_STYLE: React.CSSProperties = {
  appearance: "none",
  width: "100%",
  minHeight: 28,
  border: "none",
  borderRadius: "var(--radius-control, 7px)",
  background: "transparent",
  color: "inherit",
  display: "flex",
  alignItems: "center",
  gap: 8,
  padding: "3px 8px 3px 4px",
  cursor: "default",
  textAlign: "left",
};

const ACTIVITY_GROUP_TITLE_STYLE: React.CSSProperties = {
  color: "var(--ink-dim)",
  fontSize: 12,
  fontWeight: 500,
  minWidth: 0,
  flex: "0 1 auto",
  overflow: "hidden",
  textOverflow: "ellipsis",
  whiteSpace: "nowrap",
};

const ACTIVITY_GROUP_BODY_STYLE: React.CSSProperties = {
  marginLeft: 10,
  paddingLeft: 4,
  borderLeft: "1px solid var(--rule-soft)",
  display: "flex",
  flexDirection: "column",
  gap: 1,
};

const TOOL_ROW_STYLE: React.CSSProperties = {
  margin: "1px 0",
  border: "1px solid transparent",
  borderRadius: "var(--radius-control, 7px)",
  overflow: "hidden",
  boxSizing: "border-box",
  transition:
    "background var(--motion-fast) var(--ease-out), border-color var(--motion-fast) var(--ease-out)",
};

const TOOL_ROW_EMBEDDED_STYLE: React.CSSProperties = {
  margin: 0,
  borderRadius: "var(--radius-control, 7px)",
};

const TOOL_ROW_STANDALONE_STYLE: React.CSSProperties = {
  width: "100%",
  maxWidth: 840,
  marginLeft: 0,
};

const MANAGER_DISCLOSURE_STYLE: React.CSSProperties = {
  width: "100%",
  maxWidth: "100%",
  border: "none",
  borderRadius: 0,
  overflow: "visible",
  boxSizing: "border-box",
};

const MANAGER_DISCLOSURE_TITLE_STYLE: React.CSSProperties = {
  color: "var(--muted)",
  fontSize: 12,
  fontWeight: 500,
  whiteSpace: "nowrap",
};

const MANAGER_STAGE_TITLE_STYLE: React.CSSProperties = {
  ...STEP_TITLE_STYLE,
  color: "var(--ink-dim)",
  fontWeight: 500,
};

const MANAGER_DISCLOSURE_BODY_STYLE: React.CSSProperties = {
  margin: "2px 0 5px 8px",
  borderLeft: "1px solid color-mix(in oklab, var(--rule-soft) 66%, transparent)",
  padding: "3px 0 3px 13px",
};

const EXECUTION_TRACE_STYLE: React.CSSProperties = {
  display: "flex",
  flexDirection: "column",
  gap: 5,
  minWidth: 0,
};

const EXECUTION_TEXT_STYLE: React.CSSProperties = {
  color: "var(--ink-dim)",
  fontSize: 12.5,
  lineHeight: 1.55,
};

// Every activity row shares one geometry: the 14px status slot sits on the
// prose's left edge (4px in) and the label starts 8px after it, so icons and
// titles line up down the whole turn.
const TOOL_ROW_BUTTON_STYLE: React.CSSProperties = {
  appearance: "none",
  width: "100%",
  minHeight: 28,
  border: "none",
  background: "transparent",
  color: "inherit",
  display: "flex",
  alignItems: "center",
  gap: 8,
  padding: "3px 8px 3px 4px",
  cursor: "default",
  textAlign: "left",
};

const LIVE_TOOL_BUTTON_STYLE: React.CSSProperties = {
  ...TOOL_ROW_BUTTON_STYLE,
  minHeight: 24,
  gap: 6,
  padding: "0 2px",
};

const TOOL_TITLE_STYLE: React.CSSProperties = {
  color: "var(--ink-dim)",
  fontSize: 12,
  fontWeight: 500,
  minWidth: 0,
  flex: "0 1 auto",
  overflow: "hidden",
  textOverflow: "ellipsis",
  whiteSpace: "nowrap",
};

const LIVE_TOOL_TITLE_STYLE: React.CSSProperties = {
  ...TOOL_TITLE_STYLE,
  fontSize: 14,
  fontWeight: 400,
};

const TOOL_INLINE_DETAIL_STYLE: React.CSSProperties = {
  color: "var(--muted)",
  fontSize: 12,
  minWidth: 0,
  flex: 1,
  overflow: "hidden",
  textOverflow: "ellipsis",
  whiteSpace: "nowrap",
};

const TOOL_STATS_STYLE: React.CSSProperties = {
  color: "var(--muted)",
  fontSize: 11,
  fontVariantNumeric: "tabular-nums",
  flex: "0 0 auto",
  whiteSpace: "nowrap",
};

const WORKER_DIFF_FILE_BUTTON_STYLE: React.CSSProperties = {
  appearance: "none",
  width: "100%",
  border: "none",
  borderRadius: "var(--radius-control, 7px)",
  color: "inherit",
  display: "flex",
  alignItems: "center",
  gap: 8,
  minWidth: 0,
  padding: "3px 6px",
  cursor: "pointer",
  textAlign: "left",
};

const TOOL_DETAILS_STYLE: React.CSSProperties = {
  borderTop: "1px solid color-mix(in oklab, var(--rule-soft) 62%, transparent)",
  padding: "7px 8px 8px 26px",
  display: "flex",
  flexDirection: "column",
  gap: 7,
};

const TOOL_DETAILS_COMPACT_STYLE: React.CSSProperties = {
  marginTop: 9,
  borderTop: "1px solid color-mix(in oklab, var(--rule-soft) 48%, transparent)",
  padding: "8px 0 0",
};

const TOOL_DETAIL_STYLE: React.CSSProperties = {
  color: "var(--ink-dim)",
  fontSize: 11,
  lineHeight: 1.4,
};

const TOOL_FILE_LIST_STYLE: React.CSSProperties = {
  display: "flex",
  flexDirection: "column",
  gap: 5,
};

const TOOL_FILE_STYLE: React.CSSProperties = {
  display: "grid",
  gridTemplateColumns: "minmax(0, 1fr) auto",
  alignItems: "center",
  gap: 8,
  minHeight: 25,
  border: "1px solid var(--rule-soft)",
  borderRadius: "var(--radius-control, 7px)",
  background: "color-mix(in oklab, var(--ink) 2%, transparent)",
  color: "var(--ink-dim)",
  padding: "0 7px",
  textDecoration: "none",
};

const TOOL_FILE_NAME_STYLE: React.CSSProperties = {
  minWidth: 0,
  overflow: "hidden",
  textOverflow: "ellipsis",
  whiteSpace: "nowrap",
  fontFamily: "var(--font-mono)",
  fontSize: 11,
  fontWeight: 600,
};

const TOOL_FILE_SIZE_STYLE: React.CSSProperties = {
  color: "var(--muted)",
  fontFamily: "var(--font-mono)",
  fontSize: 10,
};

// One sentence-case muted line of metadata ("Claude · attempt 2 of 3 ·
// running · 5.7 s") — replaces the old all-caps label/value grid.
const TOOL_META_LINE_STYLE: React.CSSProperties = {
  color: "var(--muted)",
  fontSize: 10.5,
  lineHeight: 1.4,
  fontVariantNumeric: "tabular-nums",
};

const LIVE_TOOL_OUTPUT_STYLE: React.CSSProperties = {
  margin: "2px 0 4px 12px",
  padding: "6px 9px",
  maxHeight: 168,
  overflow: "auto",
  border: "1px solid var(--rule-soft)",
  borderRadius: 7,
  background: "var(--bg)",
  color: "var(--ink-dim)",
  fontFamily: "var(--font-mono)",
  fontSize: 11,
  lineHeight: 1.45,
  whiteSpace: "pre-wrap",
  overflowWrap: "anywhere",
};

const STALL_HINT_STYLE: React.CSSProperties = {
  color: "var(--warn)",
  fontSize: 11.5,
  lineHeight: 1.4,
};

// The one-line state of a turn on hold or compacting. The working and worked
// lines are .cora-turn-head.
const WORKING_LINE_STYLE: React.CSSProperties = {
  display: "flex",
  alignItems: "center",
  gap: 8,
  minHeight: 24,
  padding: "0 4px",
};

const ISSUE_PIP_STYLE: React.CSSProperties = {
  display: "inline-flex",
  alignItems: "center",
  gap: 4,
  fontFamily: "var(--font-mono)",
  fontSize: 8.5,
  fontWeight: 700,
  letterSpacing: "0.07em",
  textTransform: "uppercase",
  color: "var(--danger)",
  border: "1px solid color-mix(in oklch, var(--danger) 34%, transparent)",
  background: "color-mix(in oklch, var(--danger) 7%, transparent)",
  borderRadius: 999,
  padding: "1px 6px",
};

const ISSUE_PIP_DOT_STYLE: React.CSSProperties = {
  width: 5,
  height: 5,
  borderRadius: 999,
  background: "var(--danger)",
  display: "inline-block",
};

const LIVE_ELLIPSIS_STYLE: React.CSSProperties = {
  display: "inline-flex",
  alignItems: "center",
  gap: 4,
  height: 16,
};

const LIVE_ELLIPSIS_DOT_STYLE: React.CSSProperties = {
  width: 5,
  height: 5,
  borderRadius: 999,
  background: "var(--muted)",
  display: "inline-block",
  animation: "spark-pulse 1.3s ease-in-out infinite",
};

const LIVE_TOOL_ROW_STYLE: React.CSSProperties = {
  border: "1px solid transparent",
  borderRadius: "var(--radius-control, 7px)",
  overflow: "hidden",
  boxSizing: "border-box",
  transition:
    "background var(--motion-fast) var(--ease-out), border-color var(--motion-fast) var(--ease-out)",
};

const LIVE_TOOL_LABEL_STYLE: React.CSSProperties = {
  fontFamily: "var(--font-mono)",
  fontSize: 8.5,
  fontWeight: 700,
  letterSpacing: "0.06em",
  textTransform: "uppercase",
  color: "var(--muted)",
  marginBottom: 4,
};

const LIVE_TOOL_PRE_STYLE: React.CSSProperties = {
  margin: 0,
  fontFamily: "var(--font-mono)",
  fontSize: 10.5,
  lineHeight: 1.45,
  color: "var(--ink-dim)",
  background: "color-mix(in oklab, var(--ink) 3%, transparent)",
  border: "1px solid var(--rule-soft)",
  borderRadius: "var(--radius-control, 7px)",
  padding: "6px 8px",
  maxHeight: 180,
  overflow: "auto",
  whiteSpace: "pre-wrap",
  wordBreak: "break-word",
};

const LIVE_ERROR_STYLE: React.CSSProperties = {
  color: "var(--danger)",
  background: "var(--danger-soft)",
  border: "1px solid color-mix(in oklch, var(--danger) 36%, transparent)",
  borderRadius: "var(--radius-control, 7px)",
  padding: "6px 8px",
  fontSize: 11,
  lineHeight: 1.4,
};

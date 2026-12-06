import { memo, useCallback, useEffect, useRef, useState } from "react";
import type {
  InAppNotificationTone,
  NavigationTarget,
  NotifyEvent,
  ResolvedRunQuestion,
} from "@shared/types";
import { accentVar, kindMeta, type NotifyGlyph } from "../notifications/kinds";
import type { NavigateTo } from "../notifications/routing";
import {
  isNotificationTargetViewed,
  notificationViewKey,
  type ActiveNotificationView,
} from "../notifications/viewed";

// In-app toast manager + renderer for the unified notifications pipeline.
// Listens for "notification:in-app" NotifyEvents (sent by the main process
// whenever the notify policy fires) and surfaces them as a stacked
// top-right column of cards.
//
// Each toast auto-dismisses after AUTO_DISMISS_MS on a fixed wall-clock
// window measured from ITS OWN arrival — independent of focus and of when
// other toasts arrive (a burst never resets the countdown of toasts already
// on screen). A missed toast (window elapsed, never clicked) is not lost: its
// center entry stays unread in the bell, so there's no reason to freeze the
// timer while unfocused. The user can also click the close button to drop one
// early. Click anywhere else on the card routes the event's NavigationTarget
// through navigateTo — this lets a "needs you" alert deep-link the user
// straight to the chat, terminal pane, or loom that needs them. Acting on the
// card marks its notification-center row read; visiting the matching run or
// pane does the same. The row itself stays in the center's history. The
// close button and visual timeout only hide the card, so a missed alert
// stays unread in the bell.

// Fallback when the host passes no preference (matches DEFAULT_TOAST_DURATION_MS).
const AUTO_DISMISS_MS = 6_000;
// Cap simultaneous toasts so a misbehaving run that fires many alerts
// in a row can't cover the whole screen. The oldest ones drop off the
// stack while keeping the most recent visible.
const MAX_VISIBLE = 5;

type Toast = NotifyEvent;

// Renderer-local toasts (see the `spark:local-toast` listener below) are
// tagged by their sourceKey. They never came from the notify pipeline, so
// they have no center entry to acknowledge, and only those emitted with a
// workspace target (an agent's new worktree) navigate anywhere.
const LOCAL_SOURCE_PREFIX = "local:";
const LOCAL_NAVIGABLE_PREFIX = "local:nav:";

function isLocalToast(toast: Toast): boolean {
  return toast.sourceKey.startsWith(LOCAL_SOURCE_PREFIX);
}

function isNavigableLocalToast(toast: Toast): boolean {
  return toast.sourceKey.startsWith(LOCAL_NAVIGABLE_PREFIX);
}

function localWorkspaceTarget(value: unknown): NavigationTarget | null {
  const candidate = value as { type?: unknown; workspaceId?: unknown } | null;
  return candidate?.type === "workspace" &&
    typeof candidate.workspaceId === "string" &&
    candidate.workspaceId
    ? { type: "workspace", workspaceId: candidate.workspaceId }
    : null;
}

let localToastSeq = 0;
// The folder a local toast opens when clicked, by toast id.
const localReveals = new Map<string, string>();

export interface ToastHostProps {
  // Routes a clicked card to its target (run chat / terminal pane / loom).
  navigateTo?: NavigateTo;
  // Resolve the manager's open-question options for a run so a "run.blocked"
  // toast can offer one-click answers. The NotifyEvent from main only
  // carries the runId — the options live in the run state, so the App
  // resolves them in the renderer (global runs feed + findOpenQuestion).
  resolveQuestion?: (runId: string) => ResolvedRunQuestion | null;
  // The exact workbench surface currently visible to the user.
  activeView: ActiveNotificationView;
  // On-screen time per toast (AppPreferences.toastDurationMs). 0 = sticky:
  // the card stays until clicked or closed. Applies to toasts arriving after
  // the change; cards already counting down keep their own clock.
  dismissMs?: number;
}

async function markRead(id: string): Promise<void> {
  try {
    await window.spark.notifications.markRead(id);
  } catch {
    // Best-effort: the row stays unread in the bell, which is recoverable.
  }
}

function ToastHost({
  navigateTo,
  resolveQuestion,
  activeView,
  dismissMs = AUTO_DISMISS_MS,
}: ToastHostProps) {
  const [toasts, setToasts] = useState<Toast[]>([]);
  const toastsRef = useRef(toasts);
  toastsRef.current = toasts;
  const activeViewRef = useRef(activeView);
  activeViewRef.current = activeView;
  const acknowledgingIds = useRef<Set<string>>(new Set());
  const acknowledge = useCallback((id: string) => {
    if (acknowledgingIds.current.has(id)) return;
    acknowledgingIds.current.add(id);
    void markRead(id).finally(() => {
      acknowledgingIds.current.delete(id);
    });
  }, []);
  // One pending dismissal timer per on-screen toast, keyed by id. Held in a
  // ref (not state) so re-renders and new arrivals never disturb the timers
  // already ticking.
  const dismissTimers = useRef<Map<string, number>>(new Map());

  useEffect(() => {
    const off = window.spark.notifications.onInAppNotification((payload) => {
      if (isNotificationTargetViewed(payload.target, activeViewRef.current, payload.kind)) {
        acknowledge(payload.id);
        return;
      }
      setToasts((current) => {
        // Drop any toast with the same id (re-entrancy guard if the
        // main process resends a payload while one is still on screen)
        // before appending. We keep MAX_VISIBLE; older ones fall off
        // the top so the newest is always at the bottom-most position
        // of the stack (closest to the user's eye when reading).
        const filtered = current.filter((t) => t.id !== payload.id);
        const next = [...filtered, payload];
        if (next.length > MAX_VISIBLE) {
          return next.slice(next.length - MAX_VISIBLE);
        }
        return next;
      });
    });
    return () => off();
  }, [acknowledge]);

  // Renderer-local feedback (keyboard shortcuts confirming a model / effort
  // change, or explaining why a chord can't act here). Deliberately NOT routed
  // through the main-process notify pipeline: that path suppresses anything
  // whose target is already on screen, which is precisely the case every time
  // the user presses one of these chords. There is no center entry behind a
  // local toast — it is transient, non-clickable, and auto-dismisses on the
  // shared timer like every other card.
  useEffect(() => {
    const handler = (event: Event) => {
      const detail = (
        event as CustomEvent<{
          title?: unknown;
          body?: unknown;
          tone?: unknown;
          target?: unknown;
          reveal?: unknown;
        }>
      ).detail;
      const title = typeof detail?.title === "string" ? detail.title : "";
      if (!title) return;
      const tone: InAppNotificationTone =
        detail?.tone === "warning" || detail?.tone === "danger"
          ? detail.tone
          : "success";
      localToastSeq += 1;
      const target = localWorkspaceTarget(detail?.target);
      const id = `${target ? LOCAL_NAVIGABLE_PREFIX : LOCAL_SOURCE_PREFIX}${localToastSeq}`;
      if (typeof detail?.reveal === "string" && detail.reveal) localReveals.set(id, detail.reveal);
      setToasts((current) => {
        const next = [
          ...current,
          {
            id,
            // Nothing is read off `kind`: a local card always shows the
            // neutral bell, and its title and body are always supplied.
            kind: "app.update-ready",
            sourceKey: id,
            title,
            body: typeof detail?.body === "string" ? detail.body : "",
            tone,
            // Unused for local toasts — nothing in this component plays audio;
            // the sound policy lives on the notify pipeline these bypass.
            soundKind: "done",
            // Without a workspace target this never matches a real run, and
            // the viewed-suppression sweep below skips local toasts anyway.
            target: target ?? { type: "run", runId: id },
            createdAt: new Date().toISOString(),
          } satisfies Toast,
        ];
        return next.length > MAX_VISIBLE ? next.slice(next.length - MAX_VISIBLE) : next;
      });
    };
    window.addEventListener("spark:local-toast", handler);
    return () => window.removeEventListener("spark:local-toast", handler);
  }, []);

  // Once per real change of the surface on screen (keyed, not per render):
  // hide cards for what is now visible, and let main mark the matching center
  // rows read in one call. Main applies the same matcher to its own list, so
  // the renderer never fetches the history for this.
  const activeViewKey = notificationViewKey(activeView);
  useEffect(() => {
    const view = activeViewRef.current;
    const matchingVisible = toastsRef.current.filter(
      (toast) => !isLocalToast(toast) && isNotificationTargetViewed(toast.target, view, toast.kind),
    );
    if (matchingVisible.length > 0) {
      const matchingIds = new Set(matchingVisible.map((toast) => toast.id));
      setToasts((current) => current.filter((toast) => !matchingIds.has(toast.id)));
    }
    if (!view.visibleRunId && !view.terminal && !view.automation) return;
    void window.spark.notifications.markViewed(view).catch(() => undefined);
  }, [activeViewKey]);

  useEffect(() => {
    const timers = dismissTimers.current;
    const liveIds = new Set(toasts.map((t) => t.id));
    // Cancel timers for toasts that are gone — closed early, clicked through,
    // answered, or pushed off the bottom of the MAX_VISIBLE stack.
    for (const [id, timer] of timers) {
      if (!liveIds.has(id)) {
        window.clearTimeout(timer);
        timers.delete(id);
      }
    }
    // Start a fresh dismiss window for any toast that doesn't already have
    // one. Existing timers are left untouched, so a stream of arrivals can't
    // keep older toasts alive forever — each expires on its own clock. A
    // non-positive duration means sticky: no timer, the user closes the card.
    if (dismissMs <= 0) return;
    for (const toast of toasts) {
      if (!timers.has(toast.id)) {
        timers.set(
          toast.id,
          window.setTimeout(() => {
            timers.delete(toast.id);
            setToasts((current) => current.filter((t) => t.id !== toast.id));
          }, dismissMs),
        );
      }
    }
  }, [toasts, dismissMs]);

  // Clear every pending timer on unmount so a teardown can't fire setToasts.
  useEffect(() => {
    const timers = dismissTimers.current;
    return () => {
      for (const timer of timers.values()) window.clearTimeout(timer);
      timers.clear();
    };
  }, []);

  if (toasts.length === 0) return null;

  return (
    <div
      style={{
        position: "fixed",
        top: 48,
        right: 16,
        display: "flex",
        flexDirection: "column",
        gap: 8,
        zIndex: 1000,
        pointerEvents: "none",
        // Constrain so a long body wraps instead of clipping the
        // window. Each card has pointerEvents: auto so click + close
        // still work despite the parent's "none".
        maxWidth: "min(380px, calc(100vw - 32px))",
      }}
      aria-live="polite"
      aria-atomic="false"
    >
      {toasts.map((toast, index) => (
        <ToastCard
          key={toast.id}
          toast={toast}
          // Recede older cards into a tidy deck so a burst reads as a
          // stack, not a wall of identical slabs. The newest card (last
          // in the array, closest to the eye) sits fully forward; each
          // older card above it steps slightly back via scale + opacity.
          depth={toasts.length - 1 - index}
          onClose={() => {
            localReveals.delete(toast.id);
            setToasts((current) => current.filter((t) => t.id !== toast.id));
          }}
          navigateTo={navigateTo}
          resolveQuestion={resolveQuestion}
          onAcknowledge={() => acknowledge(toast.id)}
        />
      ))}
    </div>
  );
}

function ToastCard({
  toast,
  depth,
  onClose,
  navigateTo,
  resolveQuestion,
  onAcknowledge,
}: {
  toast: Toast;
  depth: number;
  onClose: () => void;
  navigateTo?: NavigateTo;
  resolveQuestion?: (runId: string) => ResolvedRunQuestion | null;
  onAcknowledge: () => void;
}) {
  const [hover, setHover] = useState(false);
  const [closeHover, setCloseHover] = useState(false);
  const [closeFocus, setCloseFocus] = useState(false);
  const [cardFocus, setCardFocus] = useState(false);
  // .spark-fade-in owns opacity + transform with fill:both, so its final
  // keyframe (opacity 1) overrides any inline opacity while it plays. We gate
  // the deck-recede dim behind animation completion so the entrance never
  // fights it; until then the entering card is fully forward.
  const [entered, setEntered] = useState(false);

  const meta = kindMeta(toast.kind);
  // Resolve the manager's open-question options for a blocked-run toast.
  // Only "run.blocked" events carry a pending question, and the runId lives
  // on the navigation target; everything else renders no answer buttons.
  // A blocked run OR a blocked loom iteration both carry an answerable question
  // on their runId. The main-process blocker contract preserves the Loom seam.
  const questionRunId =
    toast.kind === "run.blocked" && toast.target.type === "run"
      ? toast.target.runId
      : toast.kind === "automation.blocked" && toast.target.type === "automation"
        ? (toast.target.runId ?? null)
        : null;
  const resolvedQuestion =
    questionRunId && resolveQuestion ? resolveQuestion(questionRunId) : null;
  // Still resolved, so an already-answered or expired question does not claim
  // to be waiting — but the options themselves stay in the run. A toast is a
  // summons, not a ballot: shown here the choices lose the reasoning that gives
  // them meaning, and the fourth option was being dropped outright.
  const waitingOnAnswer = resolvedQuestion !== null;

  // Three semantic treatments, driven by `tone`: an agent ASKING for input
  // (warning, amber) and a genuine FAILURE (danger, red) must not look
  // alike. Falls back to the kind-derived tone for entries missing one.
  // None of the three glow with the workspace accent, so the brand stays
  // rationed. The neutral --notify-surface body carries the card; status
  // lives only in a 3px left status rule plus a ~14%-tinted rounded icon
  // chip. Mirror the herdr "static, never pulse" rule — the surface is solid
  // so urgency reads as gravitas, not a generic spinner.
  const tone = toast.tone ?? meta.tone;
  // The accent token driving the stripe + icon chip. Tone → --danger/--warn/
  // --ok for run/terminal kinds; the automation family overrides to the violet
  // --automation so it reads as a distinct group (see accentVar). The a11y role
  // below still keys off the raw tone.
  const toneVar = accentVar(toast.kind, tone);
  const palette = {
    status: toneVar,
    chipFill: `color-mix(in oklch, ${toneVar} 14%, var(--panel))`,
    chipBorder: `color-mix(in oklch, ${toneVar} 32%, transparent)`,
    title: toast.title || `Cora: ${meta.label.toLowerCase()}`,
  };

  // A local toast has no center entry, and only one emitted with a target
  // has anywhere to go; the rest render as plain, non-interactive cards.
  const reveal = localReveals.get(toast.id) ?? null;
  const clickable =
    reveal !== null || (Boolean(navigateTo) && (!isLocalToast(toast) || isNavigableLocalToast(toast)));

  return (
    <div
      className="spark-fade-in spark-toast edge-mark"
      // Only a genuine failure (danger) is an assertive "alert"; a needs-you /
      // success toast is the calmer "status" live region so a question doesn't
      // shout like an error to assistive tech.
      role={tone === "danger" ? "alert" : "status"}
      data-lifted={hover && clickable ? "true" : undefined}
      onClick={() => {
        if (reveal !== null) {
          void window.spark.fs.revealInOS(reveal).catch(() => undefined);
          onClose();
          return;
        }
        if (!clickable || !navigateTo) return;
        // Opening marks the center row read, unless nothing could be opened
        // (its workspace is gone). A local toast has no center row. The X
        // button and visual timeout do neither.
        const outcome = navigateTo(toast.target);
        if (!isLocalToast(toast) && outcome !== "gone") onAcknowledge();
        onClose();
      }}
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
      onAnimationEnd={() => setEntered(true)}
      onFocus={() => setCardFocus(true)}
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
          setCardFocus(false);
        }
      }}
      style={{
        pointerEvents: "auto",
        position: "relative",
        display: "flex",
        alignItems: "flex-start",
        gap: 10,
        padding: "11px 12px 11px 13px",
        borderRadius: "var(--radius-surface, 7px)",
        // Surface, border and the whole shadow stack belong to .spark-toast:
        // the glass material IS a box-shadow stack (fresnel edges + bloom +
        // drop), and an inline shadow here would replace it wholesale — which
        // is exactly why this card stayed on plain blur while every other
        // floating surface went glass. Only the TONE travels inline, as the
        // colour of the status bar (.edge-mark) beside the content.
        //
        // .spark-fade-in owns transform (the entrance translate), so the hover
        // lift is a shadow swap (data-lifted) rather than a transform, or it
        // would fight the running entrance animation. Older cards recede
        // (deck depth) via opacity below, for the same reason.
        ["--mark-color" as string]: toneVar,
        // Deck recede only after the entrance finishes (see `entered`), so the
        // fade-in's final opacity:1 keyframe never overrides it.
        opacity: !entered || depth === 0 ? 1 : depth === 1 ? 0.92 : 0.82,
        fontFamily: "var(--font-sans)",
        cursor: clickable ? "pointer" : "default",
        outline: cardFocus ? "none" : undefined,
        transition:
          "box-shadow var(--motion-fast) var(--ease-out), opacity var(--motion-fast) var(--ease-out)",
      }}
    >
      {/* Keyboard focus ring — composed as a box-shadow layer so it renders
          over the inline shadow stack (an inline box-shadow would otherwise
          clobber the global :focus-visible rule). */}
      {cardFocus && (
        <span
          aria-hidden
          style={{
            position: "absolute",
            inset: 0,
            borderRadius: "var(--radius-surface, 7px)",
            boxShadow:
              "var(--focus-ring, 0 0 0 2px var(--accent-edge))",
            pointerEvents: "none",
          }}
        />
      )}
      <ToastIcon glyph={isLocalToast(toast) ? "bell" : meta.glyph} color={palette.status} fill={palette.chipFill} border={palette.chipBorder} />
      <div style={{ flex: 1, minWidth: 0, paddingTop: 1 }}>
        <div
          style={{
            fontSize: 12,
            fontWeight: 600,
            color: "var(--ink)",
            letterSpacing: "0.01em",
            marginBottom: 3,
          }}
        >
          {palette.title}
        </div>
        {toast.workspaceName && (
          <div
            data-testid="toast-workspace"
            style={{
              fontSize: 10,
              fontWeight: 600,
              color: "var(--muted)",
              letterSpacing: "0.02em",
              marginTop: -1,
              marginBottom: 4,
              whiteSpace: "nowrap",
              overflow: "hidden",
              textOverflow: "ellipsis",
            }}
          >
            {toast.workspaceName}
          </div>
        )}
        <div
          style={{
            fontSize: 12,
            color: "var(--ink-dim, var(--muted))",
            lineHeight: 1.45,
            overflowWrap: "anywhere",
          }}
        >
          {toast.body}
        </div>
        {waitingOnAnswer && (
          <div
            style={{
              marginTop: 8,
              color: "var(--muted)",
              fontFamily: "var(--font-sans)",
              fontSize: 11,
            }}
          >
            Open the run to answer
          </div>
        )}
      </div>
      <button
        type="button"
        className="spark-icon-btn"
        aria-label="Dismiss notification"
        onClick={(event) => {
          event.stopPropagation();
          onClose();
        }}
        onMouseEnter={() => setCloseHover(true)}
        onMouseLeave={() => setCloseHover(false)}
        onFocus={() => setCloseFocus(true)}
        onBlur={() => setCloseFocus(false)}
        style={{
          // Pre-sized small control aligned to the title's optical center.
          // Background/color track hover; the focus ring is composed inline
          // so keyboard parity matches the global :focus-visible behaviour.
          ["--spark-icon-btn-size" as string]: "20px",
          marginTop: -1,
          marginRight: -3,
          flex: "0 0 20px",
          color: closeHover ? "var(--ink)" : "var(--muted)",
          background: closeHover ? "var(--hover)" : "transparent",
          borderRadius: "var(--radius-control, 5px)",
          boxShadow: closeFocus
            ? "var(--focus-ring, 0 0 0 2px var(--accent-edge))"
            : "none",
        }}
      >
        <svg
          width="12"
          height="12"
          viewBox="0 0 12 12"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.5"
          strokeLinecap="round"
          aria-hidden
        >
          <path d="M3 3 L9 9 M9 3 L3 9" />
        </svg>
      </button>
    </div>
  );
}

// The status icon chip: a ~20px rounded square tinted ~14% over the panel,
// holding a 1.5px-stroke glyph from the kind's metadata — check for
// finishes, alert triangle for needs-input, cross for failures.
function ToastIcon({
  glyph,
  color,
  fill,
  border,
}: {
  glyph: NotifyGlyph;
  color: string;
  fill: string;
  border: string;
}) {
  return (
    <span
      aria-hidden
      style={{
        // Fixed-height chip aligned to the title's optical center — no magic
        // marginTop; the chip and the title row share a flex baseline so the
        // glyph never reflows when the body wraps to multiple lines.
        flex: "0 0 20px",
        width: 20,
        height: 20,
        display: "grid",
        placeItems: "center",
        borderRadius: "var(--radius-control, 5px)",
        background: fill,
        border: `1px solid ${border}`,
        color,
      }}
    >
      <NotifyGlyphSvg glyph={glyph} />
    </span>
  );
}

export function NotifyGlyphSvg({ glyph, size = 13 }: { glyph: NotifyGlyph; size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 14 14"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
    >
      {glyph === "alert" ? (
        <>
          <path d="M7 2.5 L12.5 12 H1.5 Z" />
          <path d="M7 6 V8.5" />
          <path d="M7 10.5 V10.6" />
        </>
      ) : glyph === "cross" ? (
        <>
          <path d="M3.5 3.5 L10.5 10.5" />
          <path d="M10.5 3.5 L3.5 10.5" />
        </>
      ) : glyph === "bell" ? (
        <>
          <path d="M7 2 a3.4 3.4 0 0 1 3.4 3.4 c0 2.6 1 3.4 1 3.4 H2.6 s1 -0.8 1 -3.4 A3.4 3.4 0 0 1 7 2 Z" />
          <path d="M5.9 11.2 a1.2 1.2 0 0 0 2.2 0" />
        </>
      ) : glyph === "loop" ? (
        <>
          {/* Circular-arrow "repeats" mark — the automation family glyph, same
              geometry as the app's reload icon (gap + arrowhead reads clockwise). */}
          <path d="M11 7 A4 4 0 1 1 9.6 3.9" />
          <path d="M11.2 1.8 L11.2 4.2 L8.8 4.2" />
        </>
      ) : glyph === "commit" ? (
        <>
          <circle cx="7" cy="7" r="2.3" />
          <path d="M1.5 7 H4.7 M9.3 7 H12.5" />
        </>
      ) : glyph === "pr" ? (
        <>
          <circle cx="3.8" cy="3.3" r="1.4" />
          <circle cx="3.8" cy="10.7" r="1.4" />
          <circle cx="10.2" cy="10.7" r="1.4" />
          <path d="M3.8 4.7 V9.3" />
          <path d="M10.2 9.3 V5.6 a1.8 1.8 0 0 0 -1.8 -1.8 H6.4" />
          <path d="M7.6 2.6 L6.4 3.8 L7.6 5" />
        </>
      ) : glyph === "download" ? (
        <>
          <path d="M7 2 V9" />
          <path d="M4.2 6.4 L7 9.2 L9.8 6.4" />
          <path d="M2.5 11.8 H11.5" />
        </>
      ) : (
        <path d="M3 7.5 L6 10.5 L11 4" />
      )}
    </svg>
  );
}

export default memo(ToastHost);

import { useCallback, useEffect, useRef, useState } from "react";
import {
  FEATURE_TIPS,
  dueTips,
  isFeatureTipId,
  renderTipText,
  tipWait,
  type FeatureTip,
  type FeatureTipsBoot,
  type FeatureTipsState,
} from "@shared/feature-tips";
import { COMMAND_RAN_EVENT, FEATURE_TIP_ATTRIBUTE, FEATURE_USED_EVENT } from "@shared/feature-tip-events";
import { emitLocalToast } from "../../notifications/local-toast";
import { getAgentBoardSources, subscribeAgentBoardSources } from "../agent-board/agentBoardSources";
import { blockingSurfaceOpen, firstOnScreen, mayBeTyping } from "./feature-tips-dom";
import { PointerCard } from "./PointerCard";
import { tipMoments } from "./tip-moments";
import { useChordHint } from "./useFeatureTips";

// Feature tips, mounted once by App: notes which features were used, and
// offers one tip at a time, at its moment, once the app has settled, nobody is
// typing or clicking and nothing is open. It never polls: a look follows the
// last input, or a change in what the agents are doing.

const INPUT = ["keydown", "pointerdown", "pointermove", "wheel"] as const;

export default function FeatureTipsHost({ onboardingOpen, hasWorkspaces }: {
  onboardingOpen: boolean;
  hasWorkspaces: boolean;
}) {
  const [boot, setBoot] = useState<FeatureTipsBoot | null>(null);
  const [tip, setTip] = useState<FeatureTip | null>(null);
  const chordFor = useChordHint();
  const quietUntil = useRef(Number.POSITIVE_INFINITY);
  const state = boot?.state;
  const stateRef = useRef<FeatureTipsState>();
  stateRef.current = state;

  useEffect(() => {
    const api = window.spark.featureTips;
    if (!api) return;
    let alive = true;
    void api
      .load()
      .then((loaded) => {
        if (!alive) return;
        quietUntil.current = Date.now() + loaded.timing.settleMs;
        setBoot(loaded);
      })
      .catch((error) => console.warn("[feature-tips] Could not load", error));
    const off = api.onChanged((next) => setBoot((current) => current && { ...current, state: next }));
    return () => {
      alive = false;
      off();
    };
  }, []);

  useEffect(() => {
    if (!onboardingOpen || !boot) return;
    return () => {
      quietUntil.current = Date.now() + boot.timing.afterGuideMs;
    };
  }, [onboardingOpen, boot?.timing]);

  useEffect(() => {
    if (!boot) return;
    const record = (id: unknown) => {
      if (!isFeatureTipId(id) || stateRef.current?.used[id] !== undefined) return;
      void window.spark.featureTips.recordUse(id).catch(() => undefined);
    };
    const onClick = (event: MouseEvent) => {
      const control = event.target instanceof Element ? event.target.closest(`[${FEATURE_TIP_ATTRIBUTE}]`) : null;
      if (control) record(control.getAttribute(FEATURE_TIP_ATTRIBUTE));
    };
    const onCommand = (event: Event) => {
      const command = (event as CustomEvent<{ id: string }>).detail?.id;
      for (const entry of FEATURE_TIPS) if (entry.commands?.includes(command)) record(entry.id);
    };
    const onUsed = (event: Event) => record((event as CustomEvent<{ id?: unknown }>).detail?.id);
    document.addEventListener("click", onClick, { capture: true, passive: true });
    window.addEventListener(COMMAND_RAN_EVENT, onCommand);
    window.addEventListener(FEATURE_USED_EVENT, onUsed);
    return () => {
      document.removeEventListener("click", onClick, { capture: true });
      window.removeEventListener(COMMAND_RAN_EVENT, onCommand);
      window.removeEventListener(FEATURE_USED_EVENT, onUsed);
    };
  }, [boot !== null]);

  const looking = !!boot?.autoTips && !!state?.enabled && hasWorkspaces && !onboardingOpen && !tip &&
    FEATURE_TIPS.some(({ id }) => state.used[id] === undefined && state.tips[id] === undefined);

  useEffect(() => {
    if (!looking || !boot) return;
    let timer: number | undefined;
    // Starts out busy, so a tip never lands on input from before the listening began.
    let lastInput = Date.now();
    const look = () => {
      timer = undefined;
      const wait = tipWait(boot.state, Date.now(), quietUntil.current, lastInput, boot.timing);
      if (wait > 0) {
        timer = window.setTimeout(look, wait);
        return;
      }
      // A window behind another app is not being looked at. Coming back to it
      // is input, which starts the next look.
      if (document.visibilityState !== "visible" || !document.hasFocus()) return;
      const due = dueTips(boot.state, tipMoments(getAgentBoardSources()));
      if (due.length === 0 || blockingSurfaceOpen() || mayBeTyping()) return;
      const next = due.find((entry) => renderTipText(entry.body, chordFor) !== null && (!entry.target || firstOnScreen(entry.target)));
      if (!next) return;
      setTip(next);
      void window.spark.featureTips.tipShown(next.id).catch(() => undefined);
    };
    const arm = () => {
      timer ??= window.setTimeout(look, boot.timing.idleMs);
    };
    const onInput = () => {
      lastInput = Date.now();
      arm();
    };
    // Only a new moment is worth a look: the sources change with every
    // agent state, and a tip that found no room before finds none now.
    let known = [...tipMoments(getAgentBoardSources())].join();
    const off = subscribeAgentBoardSources(() => {
      if (timer !== undefined) return;
      const now = [...tipMoments(getAgentBoardSources())].join();
      if (now !== known) arm();
      known = now;
    });
    // The shortcut dispatcher stops a chord before a key listener sees it.
    const signals = [COMMAND_RAN_EVENT, "focus"];
    for (const name of INPUT) window.addEventListener(name, onInput, { capture: true, passive: true });
    for (const name of signals) window.addEventListener(name, onInput);
    arm();
    return () => {
      window.clearTimeout(timer);
      off();
      for (const name of INPUT) window.removeEventListener(name, onInput, { capture: true });
      for (const name of signals) window.removeEventListener(name, onInput);
    };
  }, [looking, boot, chordFor]);

  // Turned off in Settings, or the feature was used: the tip has done its job.
  const over = !!tip && (!state?.enabled || state.used[tip.id] !== undefined);
  useEffect(() => {
    if (over) setTip(null);
  }, [over]);

  const close = useCallback(() => setTip(null), []);
  if (!tip || over) return null;
  const { open } = tip;
  return (
    <PointerCard
      key={tip.id}
      label={`Tip: ${tip.title}`}
      title={tip.title}
      target={tip.target}
      placement={tip.placement}
      onClose={close}
      actions={
        <>
          {open && (
            <button
              type="button"
              className="spark-btn is-primary"
              onClick={() => {
                close();
                window.dispatchEvent(new CustomEvent(open.event));
              }}
            >
              {open.label}
            </button>
          )}
          <button type="button" className={`spark-btn${open ? "" : " is-primary"}`} onClick={close}>
            Got it
          </button>
          <button
            type="button"
            className="pointer-card__off"
            onClick={() => {
              close();
              void window.spark.featureTips.setEnabled(false).catch(() => undefined);
              emitLocalToast("Tips are off", "Turn them back on in Settings, General.");
            }}
          >
            Turn off tips
          </button>
        </>
      }
    >
      <p>{renderTipText(tip.body, chordFor)}</p>
    </PointerCard>
  );
}

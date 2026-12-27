// The status bar's usage panel: one provider, no flyout. Each
// limit as "now → at reset" (or when it runs out first) on a dot-and-circle
// track, the active account with a Switch menu, a nudge to another account
// only when a limit runs out and that account has room, and ChatGPT's banked
// resets with a confirm before one is spent. What it says comes from
// usage-glance.ts; who the accounts are from usage-roster.ts. DESIGN.md,
// "Usage in the status bar", has the rules.
//
// Escape peels one layer at a time: the Switch menu, the reset question,
// then the panel. It is taken in the capture phase so the terminal under
// the panel never sees it.

import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  NativeCliAccountsInspection,
  PiSubscriptionOverview,
  PiSubscriptionProvider,
  PiUsageOverview,
} from "@shared/types";
import { formatClock, type UsageForecastReport } from "@shared/usage-forecast";
import { AntigravityMark, ClaudeMark, CodexMark, GrokMark } from "../BrandMarks";
import { openAccountsSettings } from "../chat/account-readiness";
import {
  expiryWords,
  glanceLimits,
  outlookEnd,
  percentText,
  planCodexReset,
  resetConfirmWords,
  resetTarget,
  sameResetTarget,
  type ResetTarget,
  switchSuggestion,
  type GlanceLimit,
} from "./usage-glance";
import type { ShownUsageProfile } from "./usage-meters";
import {
  buildUsageRoster,
  formatPlan,
  formatResetDuration,
  tightestChip,
  type RosterAccount,
  type RosterProvider,
} from "./usage-roster";

const PANEL_WIDTH = 344;
const GAP = 6;
const EDGE = 8;

interface AppRegionStyle extends React.CSSProperties {
  WebkitAppRegion?: "drag" | "no-drag";
}

export type MeterProvider = PiSubscriptionProvider | "antigravity";

/** The provider marks from the Settings account cards, in currentColor. */
export function ProviderGlyph({ provider, size }: { provider: MeterProvider; size?: number }) {
  if (provider === "antigravity") return <AntigravityMark size={size} />;
  if (provider === "anthropic") return <ClaudeMark size={size} />;
  if (provider === "openai-codex") return <CodexMark size={size} />;
  return <GrokMark size={size} />;
}

/** The subscription's name, as the user pays for it. */
export function providerName(provider: MeterProvider): string {
  if (provider === "antigravity") return "Antigravity";
  if (provider === "anthropic") return "Claude";
  if (provider === "openai-codex") return "ChatGPT";
  return "Grok";
}

function ChevronDown() {
  return (
    <svg width={9} height={9} viewBox="0 0 10 10" aria-hidden focusable="false">
      <path d="M3 4l2 2 2-2" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

function ipcErrorMessage(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  return raw
    .replace(/^Error invoking remote method '[^']*':\s*/, "")
    .replace(/^[A-Za-z]*Error:\s*/, "");
}

/** Ink while fine, warn past 70% used, danger only when it runs out. */
function nowTone(limit: GlanceLimit): string {
  if (limit.risk) return "var(--danger)";
  return limit.usedPercent >= 70 ? "var(--warn)" : "var(--ink)";
}

function trackTone(limit: GlanceLimit): string {
  if (limit.risk) return "var(--danger)";
  return limit.usedPercent >= 70 ? "var(--warn)" : "var(--ink-dim)";
}

function LimitRow({ limit, nowMs, forecastOn }: { limit: GlanceLimit; nowMs: number; forecastOn: boolean }) {
  const end = forecastOn ? outlookEnd(limit) : null;
  const tone = trackTone(limit);
  const reset = limit.resetsAtMs !== null ? formatClock(limit.resetsAtMs, nowMs) : null;
  const outlook = limit.outlook;
  let endCell: React.ReactNode = null;
  let endWords = "";
  if (outlook.kind === "end") {
    endCell = (
      <>
        {outlook.endPercent}%<small>at reset</small>
      </>
    );
    endWords = `ends around ${outlook.endPercent}% at reset`;
  } else if (outlook.kind === "out") {
    const at = formatClock(outlook.atMs, nowMs);
    const early = formatResetDuration(outlook.earlyMs);
    endCell = (
      <>
        out {at}
        <small>{early} early</small>
      </>
    );
    endWords = `runs out ${at}, ${early} before it resets`;
  } else if (outlook.kind === "used-up") {
    endCell = (
      <>
        used up<small>{reset ? `until ${reset}` : "until it resets"}</small>
      </>
    );
    endWords = "used up";
  } else if (outlook.kind === "no-history") {
    endCell = "not enough history yet";
    endWords = "not enough history yet to forecast";
  }
  const endClass =
    outlook.kind === "out" || outlook.kind === "used-up"
      ? " is-danger"
      : outlook.kind === "no-history"
        ? " is-none"
        : "";
  return (
    <div className="usage-limit" data-limit={limit.windowId} data-outlook={outlook.kind}>
      <span className="usage-limit__lab">
        {limit.title}
        {reset ? <small>resets {reset}</small> : null}
      </span>
      <span className="usage-limit__now" style={{ color: nowTone(limit) }}>
        {percentText(limit.usedPercent)}
      </span>
      <span className="usage-limit__arrow" aria-hidden>
        {forecastOn ? "→" : ""}
      </span>
      <span className={`usage-limit__end${endClass}`}>{endCell}</span>
      <span
        className="usage-limit__track"
        role="meter"
        aria-label={`${limit.title} limit used`}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={limit.usedPercent}
        aria-valuetext={`${percentText(limit.usedPercent)} used${endWords ? `, ${endWords}` : ""}`}
      >
        {end !== null ? (
          <b className="usage-limit__ahead" style={{ width: `${end}%`, background: tone, opacity: limit.risk ? 0.45 : 0.28 }} />
        ) : null}
        <b style={{ width: `${limit.usedPercent}%`, background: tone }} />
        <i className="usage-limit__dot" style={{ left: `${Math.max(limit.usedPercent, 0.8)}%`, background: tone }} />
        {end !== null ? (
          <i className="usage-limit__ring" style={{ left: `${Math.min(end, 99.2)}%`, borderColor: tone }} />
        ) : null}
      </span>
    </div>
  );
}

function ProviderSection({
  provider, label, email, switchMenu, limits, nowMs, forecastOn, children,
}: {
  provider: MeterProvider;
  label?: string;
  email?: string | null;
  switchMenu?: React.ReactNode;
  limits: GlanceLimit[];
  nowMs: number;
  forecastOn: boolean;
  children?: React.ReactNode;
}) {
  return (
    <section className="usage-prov" data-provider={provider} aria-label={`${providerName(provider)} usage`}>
      <div className="usage-prov__hd">
        <span className="usage-prov__mark" aria-hidden>
          <ProviderGlyph provider={provider} size={13} />
        </span>
        <span className="usage-prov__name">{providerName(provider)}</span>
        {label ? <span className="usage-prov__acct">{label}</span> : null}
        <span className="usage-prov__right">
          {switchMenu ?? (email ? <span className="usage-prov__email">{email}</span> : null)}
        </span>
      </div>
      <div className="usage-limit usage-limit--head" aria-hidden>
        <span />
        <span className="usage-limit__now">now</span>
        <span />
        <span className="usage-limit__end">{forecastOn ? "at reset" : ""}</span>
      </div>
      {limits.map((limit) => (
        <LimitRow key={limit.windowId} limit={limit} nowMs={nowMs} forecastOn={forecastOn} />
      ))}
      {children}
    </section>
  );
}

function accountSub(account: RosterAccount): string | null {
  if (!account.active && account.blocked) return account.blocked;
  const tightest = tightestChip(account.chips);
  const used = tightest ? `${percentText(tightest.usedPercent)} used` : account.note;
  return [account.email, used].filter(Boolean).join(" · ") || null;
}

function SwitchMenu({
  entry,
  open,
  onOpen,
  busyKey,
  onSwitch,
}: {
  entry: RosterProvider;
  open: boolean;
  onOpen: (open: boolean) => void;
  busyKey: string | null;
  onSwitch: (account: RosterAccount) => void;
}) {
  const menuRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    menuRef.current?.querySelector<HTMLElement>("[role=menuitemradio]:not(:disabled)")?.focus();
  }, [open]);
  const onKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    const items = Array.from(
      menuRef.current?.querySelectorAll<HTMLElement>("[role=menuitemradio]:not(:disabled)") ?? [],
    );
    if (items.length === 0) return;
    event.preventDefault();
    const index = items.indexOf(document.activeElement as HTMLElement);
    const step = event.key === "ArrowDown" ? 1 : -1;
    items[(index + step + items.length) % items.length]?.focus();
  };
  return (
    <span className="usage-switch">
      <button
        type="button"
        className="usage-switch__btn"
        data-switch-open={entry.provider}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={`Switch ${providerName(entry.provider)} account`}
        onClick={() => onOpen(!open)}
      >
        Switch <ChevronDown />
      </button>
      {open ? (
        <div
          ref={menuRef}
          className="usage-switch__menu"
          role="menu"
          aria-label={`${providerName(entry.provider)} accounts`}
          onKeyDown={onKeyDown}
        >
          {entry.accounts.map((account) => {
            const sub = accountSub(account);
            const disabled = !account.active && (account.action === null || busyKey !== null);
            return (
              <button
                key={account.key}
                type="button"
                role="menuitemradio"
                aria-checked={account.active}
                className={`usage-switch__item${account.active ? " is-active" : ""}`}
                data-account-key={account.key}
                disabled={disabled}
                title={
                  account.active
                    ? "New sessions use this account"
                    : account.system
                      ? "New sessions use your own login on this computer"
                      : undefined
                }
                onClick={() => (account.active ? onOpen(false) : onSwitch(account))}
              >
                <span className="usage-switch__text">
                  <span className="usage-switch__label">{account.label}</span>
                  {sub ? <span className="usage-switch__sub">{sub}</span> : null}
                </span>
                <span className="usage-switch__tag">
                  {account.active ? "Active" : busyKey === account.key ? "Switching…" : ""}
                </span>
              </button>
            );
          })}
        </div>
      ) : null}
    </span>
  );
}

const RESET_OUTCOME_TEXT: Record<string, string> = {
  reset: "Limits reset. The new figures load in a moment.",
  nothing_to_reset: "There was nothing to reset, so no reset was used.",
  no_credit: "This account has no resets left.",
  already_redeemed: "That reset was already used.",
};

interface ResetMessage {
  text: string;
  danger: boolean;
}

function ResetStatus({ message }: { message: ResetMessage }) {
  return (
    <span className={`usage-resets__msg${message.danger ? " is-danger" : ""}`} role="status">
      {message.text}
    </span>
  );
}

function ResetBlock({
  entry,
  nowMs,
  confirming,
  onConfirm,
  busy,
  message,
  onReset,
}: {
  entry: RosterProvider;
  nowMs: number;
  /** The reset the open confirm will spend; null while it is closed. */
  confirming: ResetTarget | null;
  onConfirm: (open: boolean) => void;
  busy: boolean;
  message: ResetMessage | null;
  onReset: (target: ResetTarget) => void;
}) {
  const plan = planCodexReset(entry.usage, nowMs);
  if (!plan) return message ? <ResetStatus message={message} /> : null;
  const words = resetConfirmWords(plan, entry.usage, providerName(entry.provider), nowMs);
  return (
    <div className="usage-resets" role="group" aria-label="Banked resets">
      <div className="usage-resets__hd">
        <span className="usage-resets__count">{plan.count}</span>
        <span className="usage-resets__lab">{plan.count === 1 ? "reset banked" : "resets banked"}</span>
      </div>
      {plan.credits.map((credit, index) => (
        <div
          key={credit.id ?? `credit-${index}`}
          className={`usage-credit${credit.soon ? " is-soon" : ""}`}
          data-credit-id={credit.id ?? undefined}
        >
          <span className="usage-credit__dot" aria-hidden />
          <span className="usage-credit__when">
            {credit.expiresAtMs !== null ? `Expires ${expiryWords(credit.expiresAtMs, nowMs)}` : "No expiry given"}
          </span>
          {credit.expiresAtMs !== null ? (
            <span className="usage-credit__in">in {formatResetDuration(credit.expiresAtMs - nowMs)}</span>
          ) : null}
        </div>
      ))}
      {confirming && plan.canUse && plan.next?.id === confirming.creditId ? (
        <div className="usage-resets__confirm" role="group" aria-label="Confirm reset">
          <span className="usage-resets__q">{words.question}</span>
          <span className="usage-resets__d">{words.detail}</span>
          <span className="usage-resets__btns">
            <button type="button" className="spark-btn" disabled={busy} onClick={() => onConfirm(false)}>
              Cancel
            </button>
            <button
              type="button"
              className="spark-btn is-primary"
              data-reset-confirm
              disabled={busy}
              onClick={() => onReset(confirming)}
            >
              {busy ? "Using…" : "Use reset"}
            </button>
          </span>
        </div>
      ) : (
        <div className="usage-resets__act">
          <button
            type="button"
            className="spark-btn"
            data-reset-open
            disabled={busy || !plan.canUse}
            onClick={() => onConfirm(true)}
          >
            {busy ? "Using…" : "Use a reset"}
          </button>
          {plan.why ? <span className="usage-resets__note">{plan.why}</span> : null}
        </div>
      )}
      {message ? <ResetStatus message={message} /> : null}
    </div>
  );
}

/** A provider with nothing to draw, as one line: what it says, and Connect
 * when signing in is what would make limits appear, or Try again after a
 * failed check. */
function ProviderLine({ entry, loading, onConnect, onRetry }: {
  entry: RosterProvider;
  loading: boolean;
  onConnect: () => void;
  onRetry: () => void;
}) {
  const status = entry.status ?? "No limits reported";
  const reading = entry.usage?.status;
  const connect =
    !entry.active ||
    (entry.active.system && entry.active.chips.length === 0 && entry.usage?.status !== "ok") ||
    reading === "not_connected" ||
    reading === "expired";
  return (
    <div className="usage-line" data-provider={entry.provider}>
      <span className="usage-line__mark" aria-hidden>
        <ProviderGlyph provider={entry.provider} size={12} />
      </span>
      <span className="usage-line__text">
        {providerName(entry.provider)}: {status.charAt(0).toLowerCase() + status.slice(1)}
      </span>
      {connect ? (
        <button type="button" className="usage-line__act" onClick={onConnect}>
          Connect
        </button>
      ) : reading === "error" || (!reading && !loading) ? (
        <button type="button" className="usage-line__act" onClick={onRetry}>
          Try again
        </button>
      ) : null}
    </div>
  );
}

export interface UsagePanelProps extends ReturnType<typeof useResetRequests> {
  /** The hairline (or hairline group) it opened from; the panel hangs under it. */
  anchor: DOMRect;
  openFrom: MeterProvider;
  usage: PiUsageOverview | null;
  antigravity: { email?: string; limits: GlanceLimit[]; staleSince?: number } | null;
  usageLoading: boolean;
  accounts: PiSubscriptionOverview | null;
  cli: NativeCliAccountsInspection | null;
  forecast: UsageForecastReport | null;
  forecastOn: boolean;
  /** Checks the limits again now. */
  onRetry: () => void;
  onAccounts: (overview: PiSubscriptionOverview) => void;
  /** Closes the panel; restoreFocus returns focus to the hairline. */
  onClose: (restoreFocus: boolean) => void;
  /** Elements that count as inside for click-away (the hairlines). */
  ownerRef: React.RefObject<HTMLElement | null>;
  onOpenUsage?: () => void;
}

interface SwitchState {
  from: string | undefined;
  key: string;
  error?: string;
}

type ResetState = ResetMessage | "busy";

// The meter outlives the popup. Closing dismisses results, but a pending
// credit stays locked until its reply reaches the same account.
export function useResetRequests(open: boolean) {
  const [resets, setResets] = useState(() => new Map<string, ResetState>());
  useEffect(() => {
    if (!open) setResets(current => current.size
      ? new Map([...current].filter(([, value]) => value === "busy"))
      : current);
  }, [open]);
  function setReset(id: string, value: ResetState | null) {
    setResets(current => {
      const next = new Map(current);
      if (value) next.set(id, value);
      else next.delete(id);
      return next;
    });
  }
  return { resets, setReset };
}

// Changing meters dismisses menus and unconfirmed questions. Requests that
// have already been sent still belong to the original provider and account.
export default function UsagePanel(props: UsagePanelProps) {
  const [switches, setSwitches] = useState<Partial<Record<PiSubscriptionProvider, SwitchState>>>({});
  const { openFrom } = props;
  return (
    <ProviderPanel
      key={openFrom}
      {...props}
      switching={openFrom === "antigravity" ? undefined : switches[openFrom]}
      setSwitching={(value) => setSwitches((current) => ({ ...current, [openFrom]: value }))}
    />
  );
}

function ProviderPanel({
  switching,
  setSwitching,
  resets,
  setReset,
  anchor,
  openFrom,
  usage,
  antigravity: googleAccount,
  usageLoading,
  accounts,
  cli,
  forecast,
  forecastOn,
  onRetry,
  onAccounts,
  onClose,
  ownerRef,
  onOpenUsage,
}: UsagePanelProps & {
  switching?: SwitchState;
  setSwitching: (value: SwitchState | undefined) => void;
}) {
  const panelRef = useRef<HTMLDivElement>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [menu, setMenu] = useState<PiSubscriptionProvider | null>(null);
  // The confirm holds the exact reset it was opened for: account and credit.
  const [confirming, setConfirming] = useState<ResetTarget | null>(null);

  const antigravity = openFrom === "antigravity" ? googleAccount : null;
  const roster = useMemo(() => {
    if (openFrom === "antigravity") return [];
    return buildUsageRoster({ usage, accounts, cli, usageLoading }).filter((entry) => entry.provider === openFrom);
  }, [openFrom, usage, accounts, cli, usageLoading]);

  // Countdowns stay true while the panel is open.
  useEffect(() => {
    const timer = window.setInterval(() => setNowMs(Date.now()), 30_000);
    return () => window.clearInterval(timer);
  }, []);
  useEffect(() => setNowMs(Date.now()), [usage, forecast, antigravity]);

  useEffect(() => {
    panelRef.current?.focus({ preventScroll: true });
  }, []);

  // A meter disappears whenever its account has no reading (a switch to the
  // own login, a failed read), and the panel must stay to say why. It closes
  // by itself only when the provider has nothing left to explain.
  const gone = openFrom === "antigravity" ? !antigravity : !usageLoading && roster.length === 0;
  useEffect(() => {
    if (gone) onClose(panelRef.current?.contains(document.activeElement) ?? false);
  }, [gone, onClose]);

  // A new reading can remove the control that had focus; keep the keyboard
  // in the panel instead of dropping it to the document.
  useEffect(() => {
    if (document.activeElement === document.body) panelRef.current?.focus({ preventScroll: true });
  }, [roster, antigravity]);

  const closeMenu = useCallback((provider: PiSubscriptionProvider | null) => {
    setMenu(null);
    if (!provider) return;
    window.requestAnimationFrame(() => {
      panelRef.current?.querySelector<HTMLElement>(`[data-switch-open="${provider}"]`)?.focus();
    });
  }, []);

  const menuRef = useRef(menu);
  menuRef.current = menu;
  const confirmingRef = useRef(confirming);
  confirmingRef.current = confirming;
  useEffect(() => {
    const inside = (target: EventTarget | null) =>
      target instanceof Node &&
      Boolean(panelRef.current?.contains(target) || ownerRef.current?.contains(target));
    const onPointerDown = (event: PointerEvent) => {
      if (!inside(event.target)) onClose(false);
    };
    const onFocusIn = (event: FocusEvent) => {
      if (!inside(event.target)) onClose(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      if (menuRef.current) {
        closeMenu(menuRef.current);
        return;
      }
      if (confirmingRef.current) {
        setConfirming(null);
        window.requestAnimationFrame(() => {
          panelRef.current?.querySelector<HTMLElement>("[data-reset-open]")?.focus();
        });
        return;
      }
      onClose(true);
    };
    const onResize = () => onClose(false);
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("focusin", onFocusIn);
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("resize", onResize);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("focusin", onFocusIn);
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("resize", onResize);
    };
  }, [closeMenu, onClose, ownerRef]);

  // Clicking inside the panel but outside an open Switch menu closes the menu.
  const onPanelPointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
    if (!menu) return;
    const target = event.target as HTMLElement;
    if (!target.closest(".usage-switch")) setMenu(null);
  };

  const switchTo = (entry: RosterProvider, account: RosterAccount) => {
    // One switch at a time; a failed one can be retried.
    if (switching && switching.error === undefined) return;
    const provider = entry.provider;
    const request =
      account.action === "use-system"
        ? window.spark.piSubscriptions.useSystemLogin(provider)
        : account.profileId
          ? window.spark.piSubscriptions.makeDefault({ provider, profileId: account.profileId })
          : null;
    if (!request) return;
    const change = { from: entry.active?.key, key: account.key };
    setSwitching(change);
    request
      .then((overview) => {
        onAccounts(overview);
        setSwitching(undefined);
        closeMenu(provider);
      })
      .catch((error) => {
        setSwitching({ ...change, error: ipcErrorMessage(error) });
      });
  };

  // The ChatGPT account the reset block belongs to, and the reset it would
  // spend now. While the confirm is open this must keep naming the captured
  // reset; a switch, a refresh or an expiry that changes it closes the confirm.
  const codexEntry = roster.find((entry) => entry.provider === "openai-codex") ?? null;
  const profileId = codexEntry?.active?.profileId;
  const reset = profileId ? resets.get(profileId) : undefined;
  const resetBusy = reset === "busy";
  const resetMessage = reset && reset !== "busy" ? reset : null;
  const liveTarget = resetTarget(codexEntry?.active?.profileId, codexEntry?.usage, nowMs);
  useEffect(() => {
    if (confirming && !resetBusy && !sameResetTarget(confirming, liveTarget)) setConfirming(null);
  }, [confirming, liveTarget, resetBusy]);

  const redeemReset = (entry: RosterProvider, target: ResetTarget) => {
    if (resetBusy) return;
    // Check again at the click itself: the clock may have moved past the
    // reset's expiry since the last render.
    if (!sameResetTarget(target, resetTarget(entry.active?.profileId, entry.usage, Date.now()))) {
      setConfirming(null);
      return;
    }
    setReset(target.profileId, "busy");
    window.spark.piSubscriptions
      .redeemCodexReset(target.profileId, target.creditId)
      .then((result) => {
        setReset(target.profileId, {
          text: RESET_OUTCOME_TEXT[result.outcome] ?? "The reset was sent.",
          danger: result.outcome !== "reset",
        });
      })
      .catch((error) => setReset(target.profileId, { text: ipcErrorMessage(error), danger: true }))
      .finally(() => {
        if (!sameResetTarget(confirmingRef.current, target)) return;
        setConfirming(null);
        window.requestAnimationFrame(() => {
          (panelRef.current?.querySelector<HTMLElement>("[data-reset-open]") ?? panelRef.current)?.focus();
        });
      });
  };

  useEffect(() => {
    if (!confirming) return;
    panelRef.current?.querySelector<HTMLElement>("[data-reset-confirm]")?.focus();
  }, [confirming]);

  const openAccounts = () => {
    onClose(false);
    openAccountsSettings();
  };

  const left = Math.min(
    Math.max(EDGE, anchor.right - PANEL_WIDTH),
    Math.max(EDGE, window.innerWidth - PANEL_WIDTH - EDGE),
  );
  const bottom = window.innerHeight - anchor.top + GAP;

  return (
    <div
      ref={panelRef}
      className="spark-menu usage-pop"
      role="dialog"
      aria-label="Usage"
      tabIndex={-1}
      onPointerDown={onPanelPointerDown}
      style={
        {
          bottom,
          left,
          width: PANEL_WIDTH,
          maxHeight: `calc(100vh - ${bottom + EDGE}px)`,
          WebkitAppRegion: "no-drag",
        } as AppRegionStyle
      }
    >
      {roster.length === 0 && !antigravity ? (
        <p className="usage-pop__empty">{usageLoading ? "Checking limits…" : "No accounts yet. Add one in Accounts."}</p>
      ) : null}
      {roster.filter((entry) => entry.windows.length > 0).map((entry) => {
        const staleReason = (entry.usage as ShownUsageProfile | null)?.staleReason;
        const forecasted = forecastOn && staleReason === undefined;
        const limits = glanceLimits(entry.usage, forecast, forecasted);
        const suggestion = switchSuggestion(entry, limits);
        // A Switch menu only when there is somewhere to switch to.
        const several = entry.accounts.some((account) => !account.active && account.action !== null);
        const plan = formatPlan(entry.usage?.plan);
        const busyKey = switching && switching.error === undefined ? switching.key : null;
        return (
          <ProviderSection
            key={entry.provider}
            provider={entry.provider}
            label={several ? entry.active?.label : (plan ?? entry.active?.label)}
            email={entry.active?.email}
            limits={limits}
            nowMs={nowMs}
            forecastOn={forecasted}
            switchMenu={several ? (
              <SwitchMenu
                entry={entry}
                open={menu === entry.provider}
                onOpen={(open) => (open ? setMenu(entry.provider) : closeMenu(entry.provider))}
                busyKey={busyKey}
                onSwitch={(account) => switchTo(entry, account)}
              />
            ) : null}
          >
            {staleReason !== undefined && entry.usage ? (
              <div className="usage-stale">
                <span>Read at {formatClock(Date.parse(entry.usage.checkedAt), nowMs)}. {staleReason}</span>
                <button type="button" className="usage-line__act" onClick={onRetry}>
                  Try again
                </button>
              </div>
            ) : null}
            {suggestion ? (
              <div className="usage-nudge" role="status">
                <span className="usage-nudge__text">
                  <b>
                    {suggestion.account.label} has {suggestion.leftPercent}% left.
                  </b>{" "}
                  <span>Use it for new sessions.</span>
                </span>
                <button
                  type="button"
                  className="spark-btn is-primary"
                  data-nudge-switch
                  disabled={busyKey !== null}
                  onClick={() => switchTo(entry, suggestion.account)}
                >
                  {busyKey === suggestion.account.key ? "Switching…" : "Switch"}
                </button>
              </div>
            ) : null}
            {entry.provider === "openai-codex" && entry.active?.profileId ? (
              <ResetBlock
                entry={entry}
                nowMs={nowMs}
                confirming={confirming?.profileId === profileId ? confirming : null}
                onConfirm={(open) => {
                  if (profileId) setReset(profileId, null);
                  setConfirming(open ? resetTarget(entry.active?.profileId, entry.usage, nowMs) : null);
                  if (!open) {
                    window.requestAnimationFrame(() => {
                      panelRef.current?.querySelector<HTMLElement>("[data-reset-open]")?.focus();
                    });
                  }
                }}
                busy={resetBusy}
                message={resetMessage}
                onReset={(target) => redeemReset(entry, target)}
              />
            ) : null}
          </ProviderSection>
        );
      })}
      {antigravity?.limits.length ? (
        <ProviderSection
          provider="antigravity"
          email={antigravity.email}
          limits={antigravity.limits}
          nowMs={nowMs}
          forecastOn={false}
        >
          {antigravity.staleSince !== undefined ? (
            <div className="usage-stale">
              <span>Read at {formatClock(antigravity.staleSince, nowMs)}. Could not check the limits.</span>
              <button type="button" className="usage-line__act" onClick={onRetry}>
                Try again
              </button>
            </div>
          ) : null}
        </ProviderSection>
      ) : antigravity ? (
        <div className="usage-line" data-provider="antigravity">
          <span className="usage-line__mark" aria-hidden><AntigravityMark size={12} /></span>
          <span className="usage-line__text" role="status">Antigravity: limits unavailable</span>
          <button type="button" className="usage-line__act" onClick={onRetry}>
            Try again
          </button>
        </div>
      ) : null}
      {roster.filter((entry) => entry.windows.length === 0).map((entry) => (
        <React.Fragment key={entry.provider}>
          <ProviderLine entry={entry} loading={usageLoading} onConnect={openAccounts} onRetry={onRetry} />
          {entry.provider === "openai-codex" && resetMessage ? (
            <div className="usage-line__result">
              <ResetStatus message={resetMessage} />
            </div>
          ) : null}
        </React.Fragment>
      ))}
      {switching?.error && switching.from === roster[0]?.active?.key ? (
        <span className="usage-prov__error" role="alert">{switching.error}</span>
      ) : null}
      <div className="usage-pop__foot">
        {onOpenUsage ? (
          <button
            type="button"
            className="usage-pop__link"
            onClick={() => {
              onClose(false);
              onOpenUsage();
            }}
          >
            Usage details
          </button>
        ) : (
          <span />
        )}
        <button type="button" className="usage-pop__link" onClick={openAccounts}>
          Accounts
        </button>
      </div>
    </div>
  );
}

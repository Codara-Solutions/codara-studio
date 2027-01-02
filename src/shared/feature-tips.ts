// Feature tips: a few short pointers, each offered at the moment it helps and
// never twice. What was used and shown is kept on this computer only
// (feature-tips.json in the Codara home, never uploaded).
//
// The catalog is the one place a tip is described. `when` names the moment
// (tip-moments.ts in the renderer works it out from what the app already
// knows) and `target` the real control the card points at. A click on
// [data-feature-tip="<id>"], a listed command or recordFeatureUse(id) means
// the feature is known, and its tip never comes.

import { FEATURE_TIP_ATTRIBUTE } from "./feature-tip-events";

export type FeatureTipPlacement = "top" | "bottom" | "left" | "right";

export type TipMoment =
  | "waiting" // an agent waits for an answer in a tab that is not in front
  | "together" // two agents work in the same project folder
  | "finished" // an agent finished in a tab that is not in front
  | "working" // an agent is working
  | "many-tabs"
  | "many-worktrees"
  | "any"; // whenever its control is on screen

export interface FeatureTip {
  /** Persisted: never rename or reuse one. */
  id: string;
  title: string;
  /** May name a shortcut as {shortcut:<command id>}. */
  body: string;
  when: TipMoment;
  /** The control the card points at; the tip waits until it is on screen. */
  target?: string;
  placement?: FeatureTipPlacement;
  /** Keyboard commands that count as using the feature. */
  commands?: readonly string[];
  /** For a feature without a control on screen: a button that opens it. */
  open?: { label: string; event: string };
}

const control = (id: string): string => `[${FEATURE_TIP_ATTRIBUTE}="${id}"]`;

/** In offer order. */
export const FEATURE_TIPS: readonly FeatureTip[] = [
  {
    id: "agent-board",
    title: "An agent is waiting for you",
    body: "Agents lists every agent in all your projects. Press the one that needs you to go straight to it.",
    when: "waiting",
    target: control("agent-board"),
    placement: "right",
  },
  {
    id: "isolated-worktree",
    title: "Two agents, one folder",
    body: "They can overwrite each other's work. To give one its own copy, open the ⋯ menu of the project on the left and choose Create isolated worktree.",
    when: "together",
    target: '[data-workspace-id][data-active="true"]',
    placement: "right",
  },
  {
    id: "catch-up-panel",
    title: "An agent finished while you were elsewhere",
    body: "Open its tab, then read Catch-up. It shows what got done, what is next and anything it still needs from you.",
    when: "finished",
    target: '[data-testid="catch-up-panel"]',
    placement: "top",
  },
  {
    id: "worktree-cleanup",
    title: "Tidy up old copies",
    body: "You have several worktrees. See which ones are merged and how much space they take, then remove what you no longer need.",
    when: "many-worktrees",
    commands: ["worktrees.cleanup"],
    open: { label: "Clean up worktrees", event: "spark:open-worktree-cleanup" },
  },
  {
    id: "delegate",
    title: "Get a second agent on it",
    body: "Tell the agent in your own words, for example “ask Codex to review this”. Subagents shows who is at work and who has finished.",
    when: "working",
    target: control("delegate"),
    placement: "top",
  },
  {
    id: "chat-terminal",
    title: "Prefer a chat window?",
    body: "Open this same conversation in Chat. You can switch back to the terminal whenever you like.",
    when: "any",
    target: control("chat-terminal"),
    placement: "bottom",
  },
  {
    id: "jump-palette",
    title: "Lots of tabs open?",
    body: "Press {shortcut:jump.open} and type part of a name to go straight to a tab, project or agent.",
    when: "many-tabs",
    commands: ["jump.open"],
  },
  {
    id: "home-widget",
    title: "Make Home yours",
    body: "Edit widgets adds, moves or removes what Home shows. You can also ask an agent to make a new one.",
    when: "any",
    target: control("home-widget"),
    placement: "top",
  },
  {
    id: "keep-awake",
    title: "Leaving the computer for a while?",
    body: "Keep it awake while agents work, so a long task does not stop when it goes to sleep.",
    when: "working",
    target: control("keep-awake"),
    placement: "bottom",
  },
];

const IDS = new Set(FEATURE_TIPS.map((tip) => tip.id));

export function isFeatureTipId(id: unknown): id is string {
  return typeof id === "string" && IDS.has(id);
}

// ── Shortcut tokens ─────────────────────────────────────────────────────────

const SHORTCUT_TOKEN = /\{shortcut:([\w.]+)\}/g;

/**
 * Replaces each {shortcut:<id>} with the live chord. Null when a named
 * command has no chord (the person unbound it): the text would point at
 * nothing, so the tip is not offered.
 */
export function renderTipText(text: string, chordFor: (command: string) => string | null): string | null {
  let missing = false;
  const out = text.replace(SHORTCUT_TOKEN, (_token, command: string) => {
    const chord = chordFor(command);
    if (!chord) missing = true;
    return chord ?? "";
  });
  return missing ? null : out;
}

// ── Persisted state ─────────────────────────────────────────────────────────

export interface FeatureTipsState {
  version: 1;
  enabled: boolean;
  /** Feature id → first time it was used (ms). */
  used: Record<string, number>;
  /** Tip id → when it was shown. A tip is shown once. */
  tips: Record<string, { shownAt: number }>;
  lastTipAt: number | null;
}

// Ids of removed tips and of a newer build stay in the file, but it stays bounded.
const ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;
const MAX_IDS = 256;

function isTime(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function entriesOf(value: unknown): [string, unknown][] {
  if (!value || typeof value !== "object" || Array.isArray(value)) return [];
  return Object.entries(value).filter(([id]) => ID_PATTERN.test(id));
}

export function normalizeFeatureTipsState(value: unknown): FeatureTipsState {
  const input = (value && typeof value === "object" ? value : {}) as Record<string, unknown>;
  if (input.version !== 1) return { version: 1, enabled: true, used: {}, tips: {}, lastTipAt: null };
  const used = entriesOf(input.used).filter((entry): entry is [string, number] => isTime(entry[1]));
  const tips = entriesOf(input.tips).flatMap(([id, record]) => {
    const shownAt = (record as { shownAt?: unknown } | null)?.shownAt;
    return isTime(shownAt) ? [[id, { shownAt }] as const] : [];
  });
  return {
    version: 1,
    enabled: input.enabled !== false,
    used: Object.fromEntries(used.slice(0, MAX_IDS)),
    tips: Object.fromEntries(tips.slice(0, MAX_IDS)),
    lastTipAt: isTime(input.lastTipAt) ? input.lastTipAt : null,
  };
}

/** Records a first use. Unknown ids and repeat uses change nothing. */
export function withFeatureUsed(state: FeatureTipsState, id: unknown, now: number): FeatureTipsState {
  if (!isFeatureTipId(id) || state.used[id] !== undefined) return state;
  return { ...state, used: { ...state.used, [id]: now } };
}

export function withTipShown(state: FeatureTipsState, id: unknown, now: number): FeatureTipsState {
  if (!isFeatureTipId(id)) return state;
  return { ...state, tips: { ...state.tips, [id]: { shownAt: now } }, lastTipAt: now };
}

export function withTipsEnabled(state: FeatureTipsState, enabled: unknown): FeatureTipsState {
  return { ...state, enabled: enabled === true };
}

// ── When a tip may appear ───────────────────────────────────────────────────

export interface FeatureTipsTiming {
  /** Quiet time after the app opens before any tip. */
  settleMs: number;
  /** Quiet time after the first-run guide closes. */
  afterGuideMs: number;
  /** No key, click, scroll or pointer move for this long. */
  idleMs: number;
  /** At least this long between two tips. */
  gapMs: number;
}

export const FEATURE_TIPS_TIMING: FeatureTipsTiming = {
  settleMs: 3 * 60_000,
  afterGuideMs: 15 * 60_000,
  idleMs: 8_000,
  gapMs: 2 * 60 * 60_000,
};

/** Timing for an e2e spec that asked for tips (CODARA_E2E_FEATURE_TIPS=1). */
export const FEATURE_TIPS_TEST_TIMING: FeatureTipsTiming = {
  settleMs: 1_000,
  afterGuideMs: 60_000,
  idleMs: 1_000,
  gapMs: 2_000,
};

export interface FeatureTipsBoot {
  state: FeatureTipsState;
  /** False under the e2e runner unless the spec asked for tips. */
  autoTips: boolean;
  timing: FeatureTipsTiming;
}

/**
 * Whether tips may appear on their own, from the environment. The e2e runner
 * sets SPARK_E2E_BACKGROUND for every spec (playwright.config.ts) and nothing
 * else ever sets it, so its presence alone means a test is driving the app;
 * a spec opts in with CODARA_E2E_FEATURE_TIPS=1.
 */
export function featureTipsMode(env: Record<string, string | undefined>): Omit<FeatureTipsBoot, "state"> {
  if (env.CODARA_E2E_FEATURE_TIPS === "1") return { autoTips: true, timing: FEATURE_TIPS_TEST_TIMING };
  return { autoTips: env.SPARK_E2E_BACKGROUND === undefined, timing: FEATURE_TIPS_TIMING };
}

/** Tips not shown yet, about features not used yet, whose moment is now. */
export function dueTips(state: FeatureTipsState, moments: ReadonlySet<TipMoment>): FeatureTip[] {
  if (!state.enabled) return [];
  return FEATURE_TIPS.filter(
    (tip) => moments.has(tip.when) && state.used[tip.id] === undefined && state.tips[tip.id] === undefined,
  );
}

/**
 * How long to wait before the next look for a calm moment. Capped at one full
 * wait, so a clock set back cannot push it out of a timer's range.
 */
export function tipWait(
  state: FeatureTipsState,
  now: number,
  quietUntil: number,
  lastInputAt: number,
  timing: FeatureTipsTiming,
): number {
  const gapEnds = state.lastTipAt === null ? 0 : state.lastTipAt + timing.gapMs;
  const wait = Math.max(quietUntil, lastInputAt + timing.idleMs, gapEnds) - now;
  return Math.min(Math.max(0, wait), timing.afterGuideMs + timing.gapMs);
}

// ── Where a card goes ───────────────────────────────────────────────────────

export interface Box {
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface Size {
  width: number;
  height: number;
}

export function boxesOverlap(a: Box, b: Box, pad = 0): boolean {
  return (
    a.left < b.left + b.width + pad &&
    b.left < a.left + a.width + pad &&
    a.top < b.top + b.height + pad &&
    b.top < a.top + a.height + pad
  );
}

export interface CornerInput {
  viewport: Size;
  size: Size;
  /** Boxes the card must not cover: the composer, dialogs, menus, toasts. */
  avoid: readonly Box[];
  margin: number;
  /** Bands at the top and bottom the card stays clear of (title and status bars). */
  topInset: number;
  bottomInset: number;
}

/** A corner for the tip card, bottom right first, or null when none is clear. */
export function placeInCorner(input: CornerInput): { left: number; top: number } | null {
  const { viewport, size, margin, topInset, bottomInset } = input;
  if (size.width + margin * 2 > viewport.width) return null;
  if (size.height + margin * 2 + topInset + bottomInset > viewport.height) return null;
  const right = viewport.width - margin - size.width;
  const bottom = viewport.height - bottomInset - margin - size.height;
  const top = topInset + margin;
  const candidates = [
    { left: right, top: bottom },
    { left: margin, top: bottom },
    { left: right, top },
    { left: margin, top },
  ];
  return (
    candidates.find((spot) => !input.avoid.some((box) => boxesOverlap({ ...spot, ...size }, box, 4))) ?? null
  );
}

export interface BesideInput {
  target: Box;
  size: Size;
  viewport: Size;
  avoid: readonly Box[];
  preferred?: FeatureTipPlacement;
  gap: number;
  margin: number;
  /**
   * Bands at the top and bottom the card never enters (title and status
   * bars). The title bar is a window drag region and holds the window
   * controls on Windows, so a card over it would swallow clicks there.
   */
  topInset?: number;
  bottomInset?: number;
}

const FALLBACKS: Record<FeatureTipPlacement, FeatureTipPlacement[]> = {
  bottom: ["bottom", "top", "right", "left"],
  top: ["top", "bottom", "right", "left"],
  right: ["right", "left", "bottom", "top"],
  left: ["left", "right", "bottom", "top"],
};

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), Math.max(min, max));
}

function containsBox(outer: Box, inner: Box): boolean {
  return (
    inner.left >= outer.left &&
    inner.top >= outer.top &&
    inner.left + inner.width <= outer.left + outer.width &&
    inner.top + inner.height <= outer.top + outer.height
  );
}

/**
 * A spot beside the target that fits the window and covers neither the
 * target nor any avoided box. A target inside an avoided box (a button in
 * the composer) is approached from outside that box. Null when no side works.
 */
export function placeBeside(input: BesideInput): { left: number; top: number; placement: FeatureTipPlacement } | null {
  const { target, size, viewport, gap, margin } = input;
  const anchor = input.avoid.find((box) => containsBox(box, target)) ?? target;
  const centerX = target.left + target.width / 2;
  const centerY = target.top + target.height / 2;
  const minTop = Math.max(margin, input.topInset ?? 0);
  const maxBottom = viewport.height - Math.max(margin, input.bottomInset ?? 0);
  for (const placement of FALLBACKS[input.preferred ?? "bottom"]) {
    let left: number;
    let top: number;
    if (placement === "bottom" || placement === "top") {
      top = placement === "bottom" ? anchor.top + anchor.height + gap : anchor.top - gap - size.height;
      left = clamp(centerX - size.width / 2, margin, viewport.width - margin - size.width);
      if (top < minTop || top + size.height > maxBottom) continue;
    } else {
      left = placement === "right" ? anchor.left + anchor.width + gap : anchor.left - gap - size.width;
      top = clamp(centerY - size.height / 2, minTop, maxBottom - size.height);
      if (top < minTop || top + size.height > maxBottom) continue;
      if (left < margin || left + size.width > viewport.width - margin) continue;
    }
    const box = { left, top, ...size };
    if (boxesOverlap(box, target)) continue;
    if (input.avoid.some((avoided) => boxesOverlap(box, avoided, 4))) continue;
    return { left, top, placement };
  }
  return null;
}

// Keeps installed agent CLIs up to date.
//
// A check reads each tool's installed version, how it was installed and the
// newest published version. An update runs that installer's own command, then
// the tool's version check; when the new build fails it, the previous build's
// own installer puts the previous version back and the user is told.
//
// Invariants:
// - A tool is never updated while a session of it runs. An unreadable process
//   list counts as a running session. The update waits and is retried. The
//   count is taken again right before the installer runs, and Codara does not
//   start the tool while it is being swapped (launch-guard.ts).
// - One update runs at a time, across all tools.
// - No missing package is installed, even during recovery.
// - A version whose update failed or was rolled back is not tried again
//   automatically; the Update button still offers it. Until a newer version
//   is out, the tool's own updater stays off in the terminals Codara opens.
// - A broken new build never runs: the roll back uses the previous build, or
//   relinks to it, or shows the vendor's installer command for it.
// - An update cut short (Codara quit or crashed) is finished on the next
//   start: a record saved before the installer runs says what was there, and
//   a tool that then fails its version check is rolled back.
// - Only one Codara on the machine updates at a time (the update lock); the
//   lock also keeps a second window from "recovering" an update in progress.

import { posix, win32 } from "node:path";

import {
  AGENT_CLI_LABELS,
  AGENT_CLI_TOOL_IDS,
  compareCliVersions,
  isNewerCliVersion,
  type AgentCliToolStatus,
  type AgentCliUpdatesSnapshot,
  type UpdatableAgentCliToolId,
} from "@shared/agent-cli-updates";

import type { InstalledTool } from "./inspect";
import type { CliCommand } from "./install-plan";
import { VENDOR_UPDATER_OFF } from "./launch-guard";
import { PLAIN_VERSION, nativeBuildPath, reinstallCommand } from "./reinstall";

export const UPDATABLE_TOOLS: readonly UpdatableAgentCliToolId[] = AGENT_CLI_TOOL_IDS;
export const CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;
export const WAITING_POLL_MS = 2 * 60 * 1000;
/** The longest wait between retries while the process list cannot be read. */
export const MAX_WAITING_POLL_MS = 30 * 60 * 1000;
export const UPDATE_TIMEOUT_MS = 10 * 60 * 1000;

/** What recovery found for one tool: still missing, working as it is, rolled back or reported, or a bad record dropped. */
type RecoveryOutcome = "missing" | "working" | "handled" | "dropped";

/** What was installed when an update started, saved before its installer runs. */
export interface UpdateInProgress {
  tool: UpdatableAgentCliToolId;
  fromVersion: string;
  fromRealPath: string;
  fromBinaryPath: string;
  toVersion: string | null;
  /** When it was written, in ms. */
  savedAt?: number;
}

/**
 * The saved records, keeping only those whose every field is what Codara
 * writes; recovery checks them again against the install. A file from
 * before one record per tool holds a single record.
 */
export function inProgressFrom(value: unknown): PersistedUpdateState["inProgress"] | undefined {
  if (typeof value !== "object" || !value) return undefined;
  const raw = value as Record<string, unknown>;
  const records: Partial<Record<UpdatableAgentCliToolId, UpdateInProgress>> = {};
  for (const candidate of "tool" in raw ? [raw] : UPDATABLE_TOOLS.map((tool) => raw[tool])) {
    const record = recordFrom(candidate);
    if (record && (candidate === raw || raw[record.tool] === candidate)) records[record.tool] = record;
  }
  return Object.keys(records).length > 0 ? records : undefined;
}

function recordFrom(value: unknown): UpdateInProgress | null {
  const record = (typeof value === "object" && value ? value : {}) as Record<string, unknown>;
  const text = (key: string) => (typeof record[key] === "string" ? (record[key] as string) : null);
  const path = (key: string) => {
    const found = text(key);
    return found && found.length < 4096 && !found.includes("\0") && (posix.isAbsolute(found) || win32.isAbsolute(found)) ? found : null;
  };
  const version = (key: string) => {
    const found = text(key);
    return found && PLAIN_VERSION.test(found) ? found : null;
  };
  const tool = text("tool");
  const fromVersion = version("fromVersion");
  const fromRealPath = path("fromRealPath");
  const fromBinaryPath = path("fromBinaryPath");
  const toVersion = version("toVersion");
  if (record.toVersion != null && !toVersion) return null;
  if (!tool || !(UPDATABLE_TOOLS as readonly string[]).includes(tool) || !fromVersion || !fromRealPath || !fromBinaryPath) return null;
  const savedAt = typeof record.savedAt === "number" && Number.isFinite(record.savedAt) && record.savedAt > 0 ? record.savedAt : undefined;
  return { tool: tool as UpdatableAgentCliToolId, fromVersion, fromRealPath, fromBinaryPath, toVersion, ...(savedAt ? { savedAt } : {}) };
}

/** A record whose tool cannot be found is shown at each start for this long, then dropped. */
export const MISSING_TOOL_RECORD_MS = 7 * 24 * 60 * 60 * 1000;

export interface PersistedUpdateState {
  /** Versions whose update failed or was rolled back, per tool. */
  failed: Partial<Record<UpdatableAgentCliToolId, string>>;
  /** Newer versions the installer itself said it does not offer yet. */
  notOffered: Partial<Record<UpdatableAgentCliToolId, string>>;
  /**
   * Updates whose installer ran and did not finish, one per tool, so that
   * one that cannot be finished (its tool is gone) holds up no other tool.
   */
  inProgress?: Partial<Record<UpdatableAgentCliToolId, UpdateInProgress>>;
  /**
   * Versions that were installed and failed their version check. Only these
   * keep the tool's own updater off; an installer that merely errored does not.
   */
  broken?: Partial<Record<UpdatableAgentCliToolId, string>>;
}

/** The machine-wide update lock, held by this Codara. */
export interface UpdateLock {
  release: () => Promise<void>;
  /** The installer's pid: the lock stays held while it runs, even after Codara quits. */
  installerStarted: (pid: number) => Promise<void>;
}

const NO_LOCK: UpdateLock = { release: async () => {}, installerStarted: async () => {} };

export interface UpdateServiceDependencies {
  /** Re-resolves the binary (no cached answer) and reads its version and install method. */
  inspect: (tool: UpdatableAgentCliToolId) => Promise<InstalledTool | null>;
  latest: (tool: UpdatableAgentCliToolId, method: InstalledTool["plan"]["method"]) => Promise<string>;
  run: (command: CliCommand, timeoutMs: number, onStart?: (pid: number) => void) => Promise<string>;
  /** Running sessions of the tool; null when the process list cannot be read. */
  liveSessions: (tool: UpdatableAgentCliToolId) => Promise<number | null>;
  exists: (path: string) => Promise<boolean>;
  autoUpdate: () => boolean;
  loadState: () => Promise<PersistedUpdateState>;
  saveState: (state: PersistedUpdateState) => Promise<void>;
  emit: (snapshot: AgentCliUpdatesSnapshot) => void;
  schedule: (task: () => void, delayMs: number) => () => void;
  now: () => number;
  log: (line: string) => void;
  /** The tool is being swapped: Codara refuses its launches (launch-guard.ts). */
  toolBusy?: (tool: UpdatableAgentCliToolId, busy: boolean) => void;
  /** Launches that began and may not have a process yet; they count as sessions. */
  launchesStarting?: (tool: UpdatableAgentCliToolId) => number;
  /** Tools whose own updater stays off in Codara's terminals. */
  holdVendorUpdates?: (tools: UpdatableAgentCliToolId[]) => void;
  /** Points a launcher link at another build (Claude's native layout, POSIX). */
  relink?: (link: string, target: string) => Promise<void>;
  platform?: NodeJS.Platform;
  /** The machine-wide update lock; null while another Codara holds it. */
  lock?: () => Promise<UpdateLock | null>;
}

interface ToolEntry {
  installed: InstalledTool | null;
  latest: string | null;
  phase: AgentCliToolStatus["phase"];
  message: string | null;
  liveSessions: number;
  /** "manual" survives the switch being turned off; "auto" does not. */
  pending: "manual" | "auto" | null;
  /** A request is in the queue, and who asked; a click outranks the switch. */
  queued: "manual" | "auto" | null;
  /** Bumped when an update starts, so a check begun earlier keeps its old reading to itself. */
  generation: number;
}

function emptyEntry(): ToolEntry {
  return { installed: null, latest: null, phase: "idle", message: null, liveSessions: 0, pending: null, queued: null, generation: 0 };
}

const IN_PROGRESS: readonly AgentCliToolStatus["phase"][] = ["updating", "verifying", "rolling-back"];

function sessions(count: number, label: string): string {
  return count === 1 ? `a ${label} session is running` : `${count} ${label} sessions are running`;
}

export function createAgentCliUpdateService(deps: UpdateServiceDependencies) {
  const entries = new Map<UpdatableAgentCliToolId, ToolEntry>(UPDATABLE_TOOLS.map((tool) => [tool, emptyEntry()]));
  let persisted: PersistedUpdateState & { broken: NonNullable<PersistedUpdateState["broken"]> } = { failed: {}, notOffered: {}, broken: {} };
  let loaded: Promise<void> | null = null;
  let checking: Promise<AgentCliUpdatesSnapshot> | null = null;
  let lastCheckedAt: string | null = null;
  let checkError: string | null = null;
  let queue: Promise<void> = Promise.resolve();
  let cancelWaitingPoll: (() => void) | null = null;
  let cancelDailyCheck: (() => void) | null = null;
  let stopped = false;
  let heldLock: UpdateLock | null = null;
  let cancelRecoveryRetry: (() => void) | null = null;
  let unreadableRounds = 0;
  const platform = deps.platform ?? process.platform;

  const entry = (tool: UpdatableAgentCliToolId): ToolEntry => entries.get(tool)!;

  function adopt(state: PersistedUpdateState): void {
    persisted = {
      failed: { ...state.failed },
      notOffered: { ...state.notOffered },
      broken: { ...state.broken },
      ...(state.inProgress ? { inProgress: { ...state.inProgress } } : {}),
    };
  }

  function ensureLoaded(): Promise<void> {
    loaded ??= deps
      .loadState()
      .then(adopt)
      .catch((error) => deps.log(`could not read the saved update state: ${(error as Error).message}`));
    return loaded;
  }

  /**
   * Under the lock, the file is what counts: another Codara may have
   * written it since this one read it, and the next save writes it whole.
   */
  async function reloadUnderLock(): Promise<void> {
    await saving;
    const state = await deps.loadState().catch((error) => {
      deps.log(`could not read the saved update state: ${(error as Error).message}`);
      return null;
    });
    if (state) adopt(state);
  }

  let saving: Promise<void> = Promise.resolve();

  /** Saves in order, so an older write never lands after a newer one. */
  function save(): Promise<void> {
    const state = JSON.parse(JSON.stringify(persisted)) as PersistedUpdateState;
    saving = saving
      .then(() => deps.saveState(state))
      .catch((error) => deps.log(`could not save the update state: ${(error as Error).message}`));
    return saving;
  }

  /** A save the caller depends on: it fails when the file could not be written. */
  async function saveOrThrow(): Promise<void> {
    await saving;
    const write = deps.saveState(JSON.parse(JSON.stringify(persisted)) as PersistedUpdateState);
    saving = write.catch(() => undefined);
    await write;
  }

  function updateAvailable(tool: UpdatableAgentCliToolId): boolean {
    const { installed, latest } = entry(tool);
    if (!installed?.version || !latest) return false;
    if (persisted.notOffered[tool] === latest) return false;
    return isNewerCliVersion(latest, installed.version);
  }

  function toolStatus(tool: UpdatableAgentCliToolId): AgentCliToolStatus {
    const current = entry(tool);
    const plan = current.installed?.plan ?? null;
    return {
      id: tool,
      label: AGENT_CLI_LABELS[tool],
      installed: current.installed !== null,
      version: current.installed?.version ?? null,
      latestVersion: current.latest,
      updateAvailable: updateAvailable(tool),
      installMethod: plan?.method ?? "manual",
      installSource: plan?.source ?? null,
      canUpdate: plan?.update != null,
      manualCommand: plan?.manualCommand ?? null,
      phase: current.phase,
      message: current.message,
      liveSessions: current.liveSessions,
    };
  }

  function snapshot(): AgentCliUpdatesSnapshot {
    return {
      autoUpdate: deps.autoUpdate(),
      checking: checking !== null,
      lastCheckedAt,
      checkError,
      tools: UPDATABLE_TOOLS.map(toolStatus),
    };
  }

  /**
   * Tools whose newest offered version failed its version check, while the
   * installed one is older: their own updater would install it again.
   */
  function heldTools(): UpdatableAgentCliToolId[] {
    return UPDATABLE_TOOLS.filter((tool) => {
      const broken = persisted.broken[tool];
      if (broken === undefined) return false;
      const { latest, installed } = entry(tool);
      if (latest && isNewerCliVersion(latest, broken)) return false;
      return !(installed?.version && compareCliVersions(installed.version, broken) >= 0);
    });
  }

  function emit(): void {
    if (stopped) return;
    deps.holdVendorUpdates?.(heldTools());
    deps.emit(snapshot());
  }

  function set(tool: UpdatableAgentCliToolId, patch: Partial<ToolEntry>): void {
    Object.assign(entry(tool), patch);
    emit();
  }

  async function readTool(tool: UpdatableAgentCliToolId): Promise<string | null> {
    const generation = entry(tool).generation;
    const installed = await deps.inspect(tool).catch((error) => {
      deps.log(`${tool}: inspect failed: ${(error as Error).message}`);
      return null;
    });
    // An update started meanwhile has the newer reading.
    if (entry(tool).generation !== generation) return null;
    const current = entry(tool);
    const removed = current.installed !== null && !installed;
    current.installed = installed;
    if (!installed) {
      current.latest = null;
      if (current.pending || removed) set(tool, { pending: null, phase: "idle", message: null, liveSessions: 0 });
      return null;
    }
    try {
      const latest = await deps.latest(tool, installed.plan.method);
      if (entry(tool).generation === generation) entry(tool).latest = latest;
      return null;
    } catch (error) {
      if (entry(tool).generation === generation) entry(tool).latest = null;
      return `${AGENT_CLI_LABELS[tool]}: ${(error as Error).message}`;
    }
  }

  /** Read every tool again, then start the updates that are due. */
  function check(): Promise<AgentCliUpdatesSnapshot> {
    if (checking) return checking;
    checking = (async () => {
      await ensureLoaded();
      emit();
      const busy = new Set(UPDATABLE_TOOLS.filter((tool) => IN_PROGRESS.includes(entry(tool).phase)));
      const errors = await Promise.all(UPDATABLE_TOOLS.filter((tool) => !busy.has(tool)).map(readTool));
      checkError = errors.filter(Boolean).join(" ") || null;
      lastCheckedAt = new Date(deps.now()).toISOString();
    })()
      .then(() => {
        checking = null;
        emit();
        queueAutoUpdates();
        return snapshot();
      })
      .catch((error) => {
        checking = null;
        deps.log(`check failed: ${(error as Error).message}`);
        emit();
        return snapshot();
      });
    return checking;
  }

  function queueAutoUpdates(): void {
    if (!deps.autoUpdate()) return;
    for (const tool of UPDATABLE_TOOLS) {
      const current = entry(tool);
      if (!updateAvailable(tool) || !current.installed?.plan.update) continue;
      if (persisted.failed[tool] === current.latest) continue;
      if (current.pending || current.queued || IN_PROGRESS.includes(current.phase)) continue;
      void requestUpdate(tool, "auto");
    }
  }

  function scheduleWaitingPoll(): void {
    if (cancelWaitingPoll || stopped) return;
    // A process list that keeps failing (Windows without WMI) is asked less often.
    const delay = Math.min(WAITING_POLL_MS * 2 ** Math.max(0, unreadableRounds - 1), MAX_WAITING_POLL_MS);
    cancelWaitingPoll = deps.schedule(() => {
      cancelWaitingPoll = null;
      void pollWaiting();
    }, delay);
  }

  /** Counts the tool's sessions; puts the update back to waiting and returns false when any run. */
  async function noSessions(tool: UpdatableAgentCliToolId, origin: "manual" | "auto"): Promise<boolean> {
    const running = await deps.liveSessions(tool).catch(() => null);
    // A launch whose process already runs is in both counts.
    const live = running === null ? null : Math.max(running, deps.launchesStarting?.(tool) ?? 0);
    unreadableRounds = live === null ? unreadableRounds + 1 : 0;
    if (live === 0) return true;
    const current = entry(tool);
    set(tool, {
      pending: current.pending === "manual" ? "manual" : origin,
      phase: "waiting",
      liveSessions: live ?? 0,
      message:
        live === null
          ? `Waiting: Codara cannot tell whether ${AGENT_CLI_LABELS[tool]} is running right now.`
          : `Waiting: ${sessions(live, AGENT_CLI_LABELS[tool])}. It updates once they end.`,
    });
    scheduleWaitingPoll();
    return false;
  }

  /** Retry every update that is waiting for sessions to end. */
  async function pollWaiting(): Promise<void> {
    for (const tool of UPDATABLE_TOOLS) {
      const pending = entry(tool).pending;
      if (pending) await requestUpdate(tool, pending);
    }
  }

  /**
   * Update now when no session of the tool runs, else wait for them. Resolves
   * once the update finished or is waiting.
   */
  function requestUpdate(tool: UpdatableAgentCliToolId, origin: "manual" | "auto"): Promise<void> {
    // A second click, or a request for a tool already queued or updating, is the same request.
    const queued = entry(tool);
    if (queued.queued || IN_PROGRESS.includes(queued.phase)) {
      if (origin === "manual") queued.queued = queued.queued ? "manual" : null;
      if (origin === "manual" && queued.pending) queued.pending = "manual";
      return queue;
    }
    queued.queued = origin;
    const run = queue.then(async () => {
      const current = entry(tool);
      origin = current.queued ?? origin;
      current.queued = null;
      if (stopped) return;
      if (origin === "auto" && !deps.autoUpdate()) {
        if (current.pending === "auto") set(tool, { pending: null, phase: "idle", message: null, liveSessions: 0 });
        return;
      }
      if (!current.installed?.plan.update) {
        set(tool, {
          pending: null,
          phase: "failed",
          message: current.installed
            ? `Codara does not update this install (${current.installed.plan.source}). Run: ${current.installed.plan.manualCommand}`
            : `${AGENT_CLI_LABELS[tool]} is not installed.`,
        });
        return;
      }
      // Up to date by its turn (an earlier request did it): nothing to do.
      if (!updateAvailable(tool)) {
        if (current.phase === "waiting") set(tool, { pending: null, phase: "idle", message: null, liveSessions: 0 });
        else current.pending = null;
        return;
      }
      if (!(await noSessions(tool, origin))) return;
      const lock = deps.lock ? await deps.lock().catch(() => null) : NO_LOCK;
      if (!lock) {
        set(tool, {
          pending: current.pending === "manual" ? "manual" : origin,
          phase: "waiting",
          message: "Waiting: another Codara window is updating an agent tool.",
        });
        scheduleWaitingPoll();
        return;
      }
      current.pending = null;
      current.liveSessions = 0;
      current.generation += 1;
      heldLock = lock;
      try {
        await reloadUnderLock();
        // Updates cut short earlier (a retry not yet due, or a tool that
        // could not be found) are finished first, under this same lock.
        const recovered = await recoverUnderLock();
        // This tool's own: what recovery did, or that the tool is missing,
        // is what the user sees now. One that still works is updated.
        const own = recovered[tool];
        if (own !== undefined && own !== "working") return;
        await performUpdate(tool, origin);
      } catch (error) {
        set(tool, { phase: "failed", message: `The update stopped: ${(error as Error).message.slice(0, 300)}` });
      } finally {
        deps.toolBusy?.(tool, false);
        heldLock = null;
        await lock.release().catch((error) => deps.log(`could not release the update lock: ${(error as Error).message}`));
      }
    });
    queue = run.catch((error) => deps.log(`${tool}: update failed: ${(error as Error).message}`));
    return queue;
  }

  async function performUpdate(tool: UpdatableAgentCliToolId, origin: "manual" | "auto"): Promise<void> {
    const label = AGENT_CLI_LABELS[tool];
    const target = entry(tool).latest;
    set(tool, { phase: "updating", message: target ? `Updating to ${target}…` : "Updating…" });
    // Read again right before: the install may have changed since the check.
    const before = await deps.inspect(tool);
    if (!before?.plan.update) {
      set(tool, { installed: before, phase: "failed", message: before ? `Run: ${before.plan.manualCommand}` : `${label} is not installed.` });
      return;
    }
    const checked = entry(tool).installed;
    if (!before.version || before.binaryPath !== checked?.binaryPath || before.realPath !== checked.realPath ||
        before.plan.method !== checked.plan.method || !isNewerCliVersion(target, before.version) ||
        (origin === "auto" && !deps.autoUpdate())) {
      set(tool, { installed: before, phase: "idle", message: null });
      return;
    }
    // Launches are refused from here on; one that began earlier, or a
    // session started since the first count, sends the update back to waiting.
    deps.toolBusy?.(tool, true);
    if (!(await noSessions(tool, origin))) {
      deps.toolBusy?.(tool, false);
      return;
    }
    deps.log(`${tool}: updating ${before.version} with ${before.plan.update.display}`);
    // On disk before the installer starts: a quit or crash from here on is
    // finished by the next start (recoverInterrupted).
    setRecord(tool, { tool, fromVersion: before.version, fromRealPath: before.realPath, fromBinaryPath: before.binaryPath, toVersion: target, savedAt: deps.now() });
    try {
      await saveOrThrow();
    } catch (error) {
      setRecord(tool, undefined);
      throw new Error(`Codara could not save its note of the update (${(error as Error).message}), so it did not start it.`);
    }
    try {
      await afterRecord(tool, before, before.plan.update, target);
    } finally {
      if (persisted.inProgress?.[tool]) {
        setRecord(tool, undefined);
        await save();
      }
    }
  }

  /**
   * An installer, its pid written into the lock as soon as it runs. That
   * write is awaited before returning: finishing after the lock's release,
   * it would put the lock back.
   */
  async function runInstaller(command: CliCommand): Promise<string> {
    if (command.requiresPackage && !(await deps.exists(command.requiresPackage))) {
      throw new Error("The npm package is no longer installed.");
    }
    const lock = heldLock;
    let noting: Promise<void> = Promise.resolve();
    try {
      return await deps.run(command, UPDATE_TIMEOUT_MS, (pid) => {
        noting = (lock?.installerStarted(pid) ?? Promise.resolve()).catch((error) =>
          deps.log(`could not note the installer in the update lock: ${(error as Error).message}`),
        );
      });
    } finally {
      await noting;
    }
  }

  /** Runs the installer, checks the new build, and rolls back when it fails. */
  async function afterRecord(tool: UpdatableAgentCliToolId, before: InstalledTool, update: CliCommand, target: string | null): Promise<void> {
    const label = AGENT_CLI_LABELS[tool];
    let updateError: string | null = null;
    try {
      await runInstaller(update);
    } catch (error) {
      updateError = (error as Error).message.trim().split(/\r?\n/).slice(-3).join(" ").slice(0, 300);
    }
    set(tool, { phase: "verifying", message: "Checking the new version…" });
    const after = await deps.inspect(tool).catch(() => null);
    if (after?.version) {
      entry(tool).installed = after;
      if (updateError) {
        if (target) persisted.failed[tool] = target;
        save();
        set(tool, { phase: "failed", message: `The update did not finish (${updateError}). ${label} ${after.version} still works.` });
        return;
      }
      if (before.version && compareCliVersions(after.version, before.version) <= 0) {
        // The installer has nothing newer for this machine yet (a channel or
        // a package manager behind the registry): stop offering that version.
        if (target) persisted.notOffered[tool] = target;
        save();
        set(tool, { phase: "idle", message: `The installer says ${after.version} is the newest it has for now.` });
        return;
      }
      delete persisted.failed[tool];
      delete persisted.notOffered[tool];
      delete persisted.broken[tool];
      save();
      set(tool, { phase: "updated", message: `Updated from ${before.version ?? "an unknown version"} to ${after.version}.` });
      deps.log(`${tool}: updated to ${after.version}`);
      return;
    }

    // The new build failed its version check: put the previous one back.
    if (target) {
      persisted.failed[tool] = target;
      persisted.broken[tool] = target;
    }
    void save();
    // Never install a package to replace a launcher removed outside Studio.
    if (!after || after.binaryPath !== before.binaryPath || after.plan.method !== before.plan.method ||
        (before.plan.method === "npm" && after.realPath !== before.realPath)) {
      set(tool, { installed: after, phase: "failed", message: `${label} was removed or changed during the update. Check your installation.` });
      return;
    }
    if (!before.version || !before.plan.rollback) {
      set(tool, {
        installed: after,
        phase: "failed",
        message: `${label} failed its version check after the update and there is no earlier version to put back. Run: ${before.plan.manualCommand}`,
      });
      return;
    }
    await rollBack(tool, { version: before.version, realPath: before.realPath, binaryPath: before.binaryPath, plan: before.plan }, after, target ?? "the new version", "");
  }

  interface PreviousBuild {
    version: string;
    realPath: string;
    binaryPath: string;
    plan: InstalledTool["plan"];
  }

  async function rollBack(
    tool: UpdatableAgentCliToolId,
    before: PreviousBuild,
    after: InstalledTool | null,
    failedVersion: string,
    lead: string,
  ): Promise<void> {
    const label = AGENT_CLI_LABELS[tool];
    if (!before.plan.rollback) {
      set(tool, { installed: after, phase: "failed", message: `${lead}${label} ${failedVersion} fails its version check. Run: ${before.plan.manualCommand}` });
      return;
    }
    if ((await deps.liveSessions(tool).catch(() => null)) !== 0 || deps.launchesStarting?.(tool)) {
      set(tool, { installed: after, phase: "failed", message: `${lead}Could not confirm ${label} was idle. Check your installation once its sessions end.` });
      return;
    }
    set(tool, { phase: "rolling-back", message: `${lead}${label} ${failedVersion} failed its version check. Putting ${before.version} back…` });
    const restoredMessage = `${lead}${label} ${failedVersion} failed its version check, so Codara put ${before.version} back. ${afterRollBackNote(tool, failedVersion)}`;
    const previousOnDisk = before.realPath !== after?.realPath && (await deps.exists(before.realPath).catch(() => false));
    // A native roll back runs the previous build. When that build was
    // replaced in place or is gone, only the broken one is left to run, so
    // nothing runs: the vendor's installer brings the previous version back.
    if (before.plan.method === "native" && !previousOnDisk) {
      const command = reinstallCommand(tool, before.version, platform);
      const where = after && after.realPath === before.realPath ? "replaced" : "removed";
      set(tool, {
        installed: after,
        phase: "failed",
        message: `${lead}${label} ${failedVersion} failed its version check and ${where} ${before.version} on disk. ${
          command ? `Put ${before.version} back with: ${command}` : `Reinstall ${label} ${before.version} with its installer.`
        }`,
      });
      return;
    }
    // Claude's native launcher is a link to versions/<v>: point it back, no network.
    if (tool === "claude" && before.plan.method === "native" && platform !== "win32" && deps.relink && previousOnDisk && before.binaryPath !== before.realPath) {
      try {
        await deps.relink(before.binaryPath, before.realPath);
        const relinked = await deps.inspect(tool).catch(() => null);
        if (relinked?.version === before.version) {
          entry(tool).installed = relinked;
          set(tool, { phase: "rolled-back", message: restoredMessage });
          return;
        }
      } catch (error) {
        deps.log(`${tool}: relinking to ${before.version} failed: ${(error as Error).message}`);
      }
    }
    const rollback = before.plan.rollback(before.version, before.plan.method === "native" ? before.realPath : before.binaryPath);
    deps.log(`${tool}: rolling back to ${before.version} with ${rollback.display}`);
    let rollbackError: string | null = null;
    try {
      await runInstaller(rollback);
    } catch (error) {
      rollbackError = (error as Error).message.trim().split(/\r?\n/).slice(-2).join(" ").slice(0, 200);
    }
    const restored = await deps.inspect(tool).catch(() => null);
    entry(tool).installed = restored;
    if (restored?.version === before.version) {
      set(tool, { phase: "rolled-back", message: restoredMessage });
      return;
    }
    set(tool, {
      phase: "failed",
      message: `${lead}${label} ${failedVersion} failed its version check and putting ${before.version} back did not work${rollbackError ? ` (${rollbackError})` : ""}. Run: ${rollback.display}`,
    });
  }

  /**
   * An update the last run started and never finished (Codara quit or
   * crashed while its installer ran): a tool that now fails its version
   * check is rolled back; one that works is left as it is. The record comes
   * from disk, so nothing in it is run as it stands: the previous build is
   * derived from what is installed now and must match the record, or
   * nothing runs and the user gets the vendor's installer command.
   */
  async function recoverInterrupted(): Promise<void> {
    await ensureLoaded();
    if (!persisted.inProgress) return;
    const lock = deps.lock ? await deps.lock().catch(() => null) : NO_LOCK;
    // Another Codara, or the installer the last run left behind, holds the
    // lock: the update is still running. Look again later.
    if (!lock) {
      cancelRecoveryRetry ??= deps.schedule(() => {
        cancelRecoveryRetry = null;
        queue = queue.then(recoverInterrupted).catch((error) => deps.log(`recovering the last update failed: ${(error as Error).message}`));
      }, WAITING_POLL_MS);
      return;
    }
    heldLock = lock;
    try {
      await reloadUnderLock();
      await recoverUnderLock();
    } finally {
      heldLock = null;
      await lock.release().catch(() => undefined);
    }
  }

  /** One tool's saved record, or none. */
  function setRecord(tool: UpdatableAgentCliToolId, record: UpdateInProgress | undefined): void {
    const records = { ...persisted.inProgress };
    if (record) records[tool] = record;
    else delete records[tool];
    if (Object.keys(records).length > 0) persisted.inProgress = records;
    else delete persisted.inProgress;
  }

  /**
   * The recovery itself, with the lock held and the state just read, for
   * each saved record. Also run before any update under the lock, so that
   * its record never stands next to an unfinished one of the same tool.
   * Returns what it found per tool.
   */
  async function recoverUnderLock(): Promise<Partial<Record<UpdatableAgentCliToolId, RecoveryOutcome>>> {
    const outcomes: Partial<Record<UpdatableAgentCliToolId, RecoveryOutcome>> = {};
    for (const tool of UPDATABLE_TOOLS) {
      const record = persisted.inProgress?.[tool];
      if (record) outcomes[tool] = await recoverOne(tool, record);
    }
    return outcomes;
  }

  async function recoverOne(tool: UpdatableAgentCliToolId, record: UpdateInProgress): Promise<RecoveryOutcome> {
    const valid =
      record.tool === tool &&
      PLAIN_VERSION.test(record.fromVersion) &&
      (record.toVersion === null || PLAIN_VERSION.test(record.toVersion));
    if (!valid) {
      deps.log("the saved update record is not valid; dropped, nothing run");
      setRecord(tool, undefined);
      await save();
      return "dropped";
    }
    const label = AGENT_CLI_LABELS[tool];
    const lead = "Codara closed during the last update. ";
    const failedVersion = record.toVersion ?? "the new version";
    const reinstall = () => {
      const command = reinstallCommand(tool, record.fromVersion, platform);
      return command ? `Put ${record.fromVersion} back with: ${command}` : `Reinstall ${label} ${record.fromVersion} with its installer.`;
    };
    deps.toolBusy?.(tool, true);
    try {
      const now = await deps.inspect(tool).catch(() => null);
      if (!now) {
        // Cut off after the launcher went, or not readable right now: the
        // record stays for the next start, and the user can act meanwhile.
        // A tool removed on purpose would keep it forever: after a week it
        // is shown this last time and dropped.
        set(tool, { phase: "failed", message: `${lead}${label} cannot be found now. ${reinstall()}` });
        if (record.savedAt === undefined) {
          setRecord(tool, { ...record, savedAt: deps.now() });
          await save();
        } else if (Math.abs(deps.now() - record.savedAt) > MISSING_TOOL_RECORD_MS) {
          deps.log(`${tool}: not found for a week since the update was cut short; its record is dropped`);
          setRecord(tool, undefined);
          await save();
        }
        return "missing";
      }
      entry(tool).installed = now;
      if (now.version) {
        setRecord(tool, undefined);
        await save();
        deps.log(`${tool}: the last update was cut short; ${now.version} is what is there now`);
        return "working";
      }
      setRecord(tool, undefined);
      if (record.toVersion) {
        persisted.failed[tool] = record.toVersion;
        persisted.broken[tool] = record.toVersion;
      }
      await save();
      const native = now.plan.method === "native";
      const previous = native ? nativeBuildPath(tool, now.realPath, record.fromVersion) : now.realPath;
      if (now.binaryPath !== record.fromBinaryPath || !previous || (native && previous !== record.fromRealPath)) {
        deps.log(`${tool}: the saved update record does not match the install; nothing run`);
        set(tool, { phase: "failed", message: `${lead}${label} ${failedVersion} fails its version check. ${reinstall()}` });
        return "handled";
      }
      entry(tool).generation += 1;
      await rollBack(tool, { version: record.fromVersion, realPath: previous, binaryPath: now.binaryPath, plan: now.plan }, now, failedVersion, lead);
      return "handled";
    } finally {
      deps.toolBusy?.(tool, false);
    }
  }

  /** What keeps the bad version away now, in one sentence. */
  function afterRollBackNote(tool: UpdatableAgentCliToolId, failedVersion: string): string {
    if (VENDOR_UPDATER_OFF[tool]) {
      return `Its own updater stays off in the terminals Codara opens until a newer version is out.`;
    }
    return `${AGENT_CLI_LABELS[tool]} has no switch for its own updater: if it offers ${failedVersion} when it starts, say no.`;
  }

  function scheduleDailyCheck(): void {
    if (stopped) return;
    cancelDailyCheck = deps.schedule(() => {
      void check().finally(scheduleDailyCheck);
    }, CHECK_INTERVAL_MS);
  }

  /** Resolves once no update is queued or running. */
  async function settled(): Promise<void> {
    for (;;) {
      const current = queue;
      await current;
      if (current === queue) return;
    }
  }

  return {
    snapshot,
    check,
    pollWaiting,
    settled,
    /** The Update button: now, or as soon as the tool's sessions end. */
    update(tool: unknown): Promise<AgentCliUpdatesSnapshot> {
      if (!UPDATABLE_TOOLS.includes(tool as UpdatableAgentCliToolId)) {
        return Promise.reject(new Error("Unknown agent tool."));
      }
      return ensureLoaded()
        .then(() => requestUpdate(tool as UpdatableAgentCliToolId, "manual"))
        .then(snapshot);
    },
    /** Stop waiting to update a tool. */
    cancel(tool: unknown): AgentCliUpdatesSnapshot {
      const id = tool as UpdatableAgentCliToolId;
      if (entries.has(id) && entry(id).phase === "waiting") {
        set(id, { pending: null, phase: "idle", message: null, liveSessions: 0 });
      }
      return snapshot();
    },
    /** The switch changed: start what is due, or forget automatic waits. */
    autoUpdateChanged(): void {
      if (deps.autoUpdate()) {
        queueAutoUpdates();
      } else {
        for (const tool of UPDATABLE_TOOLS) {
          if (entry(tool).pending === "auto") set(tool, { pending: null, phase: "idle", message: null, liveSessions: 0 });
        }
      }
      emit();
    },
    /** Reads the saved state, so terminals opened before the first check keep a held updater off. */
    async prime(): Promise<void> {
      await ensureLoaded();
      if (!stopped) deps.holdVendorUpdates?.(heldTools());
    },
    /** Check now, then every day. */
    start(): Promise<AgentCliUpdatesSnapshot> {
      stopped = false;
      scheduleDailyCheck();
      const recovered = queue.then(recoverInterrupted).catch((error) => deps.log(`recovering the last update failed: ${(error as Error).message}`));
      queue = recovered;
      return recovered.then(check);
    },
    /** An update or roll back is running (the quit prompt asks first). */
    busy(): boolean {
      return UPDATABLE_TOOLS.some((tool) => IN_PROGRESS.includes(entry(tool).phase));
    },
    stop(): void {
      stopped = true;
      cancelWaitingPoll?.();
      cancelDailyCheck?.();
      cancelRecoveryRetry?.();
      cancelWaitingPoll = null;
      cancelDailyCheck = null;
      cancelRecoveryRetry = null;
    },
  };
}

export type AgentCliUpdateService = ReturnType<typeof createAgentCliUpdateService>;

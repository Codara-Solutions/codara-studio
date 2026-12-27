import { randomUUID } from "node:crypto";

import { isRemotePath } from "@shared/remote";
import * as pty from "../pty-manager";
import { noteTerminalUserInput } from "../terminal-agent-notify";
import { requestTerminalOp } from "../terminal-bridge";
import type {
  RemoteDesktopCloseResult,
  RemoteTerminalLeaseAttachResult,
  RemoteTerminalLeaseDescriptor,
  RemoteTerminalLeaseStore,
  RemoteTerminalLeaseSubscriber,
} from "./terminal-leases";
import type { RemoteTerminalCreateRequest } from "./rpc";
import { isRemoteTerminalProfile } from "./terminal-profiles";

const MAX_REPLAY_BYTES = 1024 * 1024;

interface StudioTerminalInventoryItem {
  paneId: string;
  tabId: string;
  workspaceId: string;
  title?: string;
  cwd?: string;
  profile: RemoteTerminalCreateRequest["profile"];
}

interface ReplayEntry {
  sequence: number;
  data: string;
  bytes: number;
}

interface SharedStudioTerminal {
  paneId: string;
  descriptor: RemoteTerminalLeaseDescriptor;
  replay: ReplayEntry[];
  replayBytes: number;
  acceptedInputs: Map<number, string>;
  subscribers: Map<
    string,
    {
      attachmentId: string;
      callbacks: RemoteTerminalLeaseSubscriber;
    }
  >;
  offData: () => void;
  offExit: () => void;
}

export interface StudioTerminalShareOptions {
  // A tracked PTY dying is the one inventory change the renderer's tab state
  // may never report (an `exit`ed shell can leave its pane on screen), so the
  // store surfaces it here and the service turns it into a terminals.changed
  // push. Attached subscribers still get their sequenced onExit regardless.
  onTerminalsChanged?: () => void;
  // Closes one desktop pane, refusing while its agent works unless forced.
  // Without it no shared terminal is desktopCloseable.
  closeDesktopPane?: (input: { workspaceId: string; paneId: string; force: boolean }) => Promise<RemoteDesktopCloseResult>;
  // Where a failed inventory read is reported. The phone's list then falls
  // back to the last inventory this store synchronised rather than failing.
  log?: (line: string) => void;
}

// Every live store, so agent hibernation can ask whether a paired phone has a
// Studio pane open (studioPaneWatchedFromPhone). Weak: a store the service
// dropped is not kept alive by this list.
const liveStores = new Set<WeakRef<StudioTerminalShareStore>>();

/**
 * True while a paired phone is attached to this Studio pane. Agent
 * hibernation keeps such a pane awake: it is on a screen, just not this one.
 */
export function studioPaneWatchedFromPhone(paneId: string): boolean {
  for (const ref of liveStores) {
    const store = ref.deref();
    if (!store) {
      liveStores.delete(ref);
      continue;
    }
    if (store.paneHasSubscribers(paneId)) return true;
  }
  return false;
}

/**
 * Read/write mirrors for terminals the user opened in Studio itself. The PTY
 * stays desktop-owned: detach and close only remove a phone subscriber, and a
 * phone resize is deliberately ignored so it cannot reflow the desktop TUI.
 * Only closeDesktop ends the pane: shipped phones send close to hide a Studio
 * terminal, and replay it after a reconnect.
 */
export class StudioTerminalShareStore implements RemoteTerminalLeaseStore {
  private readonly records = new Map<string, SharedStudioTerminal>();

  constructor(private readonly options: StudioTerminalShareOptions = {}) {
    liveStores.add(new WeakRef(this));
  }

  /** Whether any phone is attached to the shared terminal of this pane. */
  paneHasSubscribers(paneId: string): boolean {
    for (const record of this.records.values()) {
      if (record.paneId === paneId && record.descriptor.phase !== "ended" && record.subscribers.size > 0) {
        return true;
      }
    }
    return false;
  }

  async createInteractive(
    _ownerKey: string,
    _requestId: string,
    _request: Omit<RemoteTerminalCreateRequest, "onData" | "onExit">,
  ): Promise<RemoteTerminalLeaseDescriptor> {
    throw new Error("Studio terminals are created by the desktop renderer.");
  }

  async list(_ownerKey: string): Promise<RemoteTerminalLeaseDescriptor[]> {
    // The inventory lives in the renderer. A hidden or reloading window can
    // answer late or not at all; that must not empty the phone's list — the
    // PTYs are still alive in main — so a failed read keeps the last
    // synchronised inventory and reports why.
    try {
      const inventory = await requestTerminalOp<StudioTerminalInventoryItem[]>(
        "list",
        {},
        { timeoutMs: 5_000 },
      );
      if (!Array.isArray(inventory)) throw new Error("Studio terminal inventory is unavailable.");
      this.synchronize(inventory);
    } catch (err) {
      this.options.log?.(
        `studio terminal inventory read failed; serving the last ${this.records.size} known: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
    return [...this.records.values()]
      .filter((record) => record.descriptor.phase !== "ended")
      .map((record) => ({ ...record.descriptor }))
      .sort(
        (left, right) =>
          left.createdAt - right.createdAt ||
          left.terminalId.localeCompare(right.terminalId),
      );
  }

  attach(
    _ownerKey: string,
    terminalId: string,
    afterSequence: number,
    subscriberId: string,
    subscriber: RemoteTerminalLeaseSubscriber,
  ): RemoteTerminalLeaseAttachResult {
    const record = this.requireRecord(terminalId);
    if (
      !Number.isSafeInteger(afterSequence) ||
      afterSequence < 0 ||
      afterSequence > record.descriptor.sequence
    ) {
      throw new Error("That Studio terminal resume cursor is not valid.");
    }
    const attachmentId = `sta-${randomUUID()}`;
    record.subscribers.set(subscriberId, { attachmentId, callbacks: subscriber });
    const oldest = record.replay[0]?.sequence;
    return {
      terminal: { ...record.descriptor },
      replay: record.replay
        .filter((entry) => entry.sequence > afterSequence)
        .map(({ sequence, data }) => ({ sequence, data })),
      truncated: oldest !== undefined && afterSequence < oldest - 1,
      attachmentId,
    };
  }

  detach(
    _ownerKey: string,
    terminalId: string,
    subscriberId: string,
    attachmentId: string,
  ): void {
    const record = this.records.get(terminalId);
    const attachment = record?.subscribers.get(subscriberId);
    if (record && attachment?.attachmentId === attachmentId) {
      record.subscribers.delete(subscriberId);
      if (record.descriptor.phase === "ended" && record.subscribers.size === 0) {
        this.removeRecord(record);
      }
    }
  }

  detachSubscriber(subscriberId: string): void {
    for (const record of this.records.values()) {
      record.subscribers.delete(subscriberId);
      if (record.descriptor.phase === "ended" && record.subscribers.size === 0) {
        this.removeRecord(record);
      }
    }
  }

  write(
    _ownerKey: string,
    terminalId: string,
    subscriberId: string,
    attachmentId: string,
    inputSequence: number,
    data: string,
  ): void {
    const record = this.requireAttached(
      terminalId,
      subscriberId,
      attachmentId,
    );
    const accepted = record.acceptedInputs.get(inputSequence);
    if (accepted !== undefined) {
      if (accepted !== data) {
        throw new Error("That terminal input sequence was reused with different data.");
      }
      return;
    }
    if (inputSequence !== record.descriptor.nextInputSequence) {
      throw new Error("That terminal input is out of order. Reattach and retry.");
    }
    pty.write(record.paneId, data);
    // Keys from the phone are the user's too: a half-typed line or an open
    // menu must keep a relayed answer out (session-relay).
    noteTerminalUserInput(record.paneId, data);
    record.acceptedInputs.set(inputSequence, data);
    while (record.acceptedInputs.size > 128) {
      const oldest = record.acceptedInputs.keys().next().value;
      if (typeof oldest !== "number") break;
      record.acceptedInputs.delete(oldest);
    }
    record.descriptor = {
      ...record.descriptor,
      nextInputSequence: inputSequence + 1,
    };
  }

  resize(
    _ownerKey: string,
    terminalId: string,
    subscriberId: string,
    attachmentId: string,
    _cols: number,
    _rows: number,
  ): void {
    this.requireAttached(terminalId, subscriberId, attachmentId);
    // Desktop geometry remains authoritative for a borrowed terminal.
  }

  close(
    ownerKey: string,
    terminalId: string,
    subscriberId: string,
    attachmentId: string,
    _requestId: string,
  ): void {
    this.detach(ownerKey, terminalId, subscriberId, attachmentId);
  }

  async closeDesktop(
    terminalId: string,
    subscriberId: string,
    attachmentId: string,
    force: boolean,
  ): Promise<RemoteDesktopCloseResult> {
    const record = this.requireAttached(terminalId, subscriberId, attachmentId);
    if (!this.options.closeDesktopPane) throw new Error("That Studio terminal cannot be closed from a phone.");
    const { workspaceId } = record.descriptor;
    const result = await this.options.closeDesktopPane({ workspaceId, paneId: record.paneId, force });
    if (result.closed) this.recordExit(record);
    return result;
  }

  revokeOwner(_ownerKey: string): void {
    // The desktop user owns these PTYs, never the paired phone identity.
  }

  shutdown(): void {
    for (const record of [...this.records.values()]) this.removeRecord(record);
  }

  private synchronize(inventory: StudioTerminalInventoryItem[]): void {
    const visibleIds = new Set<string>();
    const resources = new Map(
      pty.resourceSnapshot().sessions.map((session) => [session.id, session]),
    );
    for (const item of inventory) {
      if (!item || typeof item.paneId !== "string" || !pty.exists(item.paneId)) {
        continue;
      }
      // A paired phone reaches this computer, not the SSH hosts it reaches.
      if (resources.get(item.paneId)?.remote || (item.cwd && isRemotePath(item.cwd))) continue;
      const terminalId = this.terminalIdForPane(item.paneId);
      visibleIds.add(terminalId);
      const profile = isRemoteTerminalProfile(item.profile) ? item.profile : "shell";
      const existing = this.records.get(terminalId);
      if (existing) {
        existing.descriptor = {
          ...existing.descriptor,
          workspaceId: item.workspaceId,
          desktopTabId: item.tabId,
          desktopPaneId: item.paneId,
          title: item.title,
          profile,
          phase: "live",
        };
        continue;
      }

      const descriptor: RemoteTerminalLeaseDescriptor = {
        terminalId,
        workspaceId: item.workspaceId,
        kind: "interactive",
        phase: "live",
        profile,
        desktopTabId: item.tabId,
        desktopPaneId: item.paneId,
        title: item.title,
        cols: 100,
        rows: 30,
        createdAt: resources.get(item.paneId)?.createdAt ?? Date.now(),
        sequence: 0,
        nextInputSequence: 1,
        origin: "studio",
        closeable: false,
        ...(this.options.closeDesktopPane ? { desktopCloseable: true } : {}),
      };
      const record = {} as SharedStudioTerminal;
      record.paneId = item.paneId;
      record.descriptor = descriptor;
      record.replay = [];
      record.replayBytes = 0;
      record.acceptedInputs = new Map();
      record.subscribers = new Map();
      record.offData = pty.tap(item.paneId, (chunk) => {
        this.recordData(record, chunk.toString("utf8"));
      });
      record.offExit = pty.onExit(item.paneId, () => this.recordExit(record));
      const tail = pty.readTailChunks(item.paneId, MAX_REPLAY_BYTES);
      if (tail && tail.length > 0) {
        this.recordData(record, Buffer.concat(tail).toString("utf8"), false);
      }
      this.records.set(terminalId, record);
    }

    for (const [terminalId, record] of [...this.records]) {
      // Renderer snapshots can omit a live pane while agent metadata or the
      // workspace layout changes. Only PTY liveness can confirm its exit.
      if (!visibleIds.has(terminalId) && !pty.exists(record.paneId) && record.descriptor.phase !== "ended") {
        this.recordExit(record);
      }
    }
  }

  private recordData(
    record: SharedStudioTerminal,
    data: string,
    notify = true,
  ): void {
    if (!data || record.descriptor.phase === "ended") return;
    const sequence = record.descriptor.sequence + 1;
    const bytes = Buffer.byteLength(data, "utf8");
    record.descriptor = { ...record.descriptor, sequence };
    record.replay.push({ sequence, data, bytes });
    record.replayBytes += bytes;
    while (record.replayBytes > MAX_REPLAY_BYTES && record.replay.length > 1) {
      const removed = record.replay.shift();
      if (removed) record.replayBytes -= removed.bytes;
    }
    if (!notify) return;
    for (const { callbacks } of record.subscribers.values()) {
      callbacks.onData({ terminalId: record.descriptor.terminalId, sequence, data });
    }
  }

  private recordExit(record: SharedStudioTerminal): void {
    if (record.descriptor.phase === "ended") return;
    const sequence = record.descriptor.sequence + 1;
    record.descriptor = { ...record.descriptor, phase: "ended", sequence };
    for (const { callbacks } of record.subscribers.values()) {
      callbacks.onExit({ terminalId: record.descriptor.terminalId, sequence });
    }
    if (record.subscribers.size === 0) this.removeRecord(record);
    this.options.onTerminalsChanged?.();
  }

  private requireRecord(terminalId: string): SharedStudioTerminal {
    const record = this.records.get(terminalId);
    if (!record || record.descriptor.phase === "ended") {
      throw Object.assign(new Error("That Studio terminal is no longer open."), {
        code: "UNKNOWN_TERMINAL",
      });
    }
    return record;
  }

  private requireAttached(
    terminalId: string,
    subscriberId: string,
    attachmentId: string,
  ): SharedStudioTerminal {
    const record = this.requireRecord(terminalId);
    if (record.subscribers.get(subscriberId)?.attachmentId !== attachmentId) {
      throw new Error("That Studio terminal attachment is no longer current.");
    }
    return record;
  }

  private removeRecord(record: SharedStudioTerminal): void {
    record.offData();
    record.offExit();
    this.records.delete(record.descriptor.terminalId);
  }

  private terminalIdForPane(paneId: string): string {
    return `studio-${paneId}`.slice(0, 128);
  }
}

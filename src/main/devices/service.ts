import type { Device, DeviceActivity, DevicePlatform, DevicePoint, DeviceSession, TouchPhase } from "@shared/devices";

// Who uses which device. A device is shared by everyone who opened it and is
// let go with the last of them: shut down when Codara booted it, only
// disconnected from when it already ran.

const CHECK_OWNERS_MS = 5_000;
const TAP_MS = 50;
const SWIPE_MS = 300;
const SWIPE_STEPS = 15;

export class DeviceError extends Error {}

export const NOT_CONNECTED = "Machines not asked because they are not connected: ";

export interface DeviceBackend {
  platform: DevicePlatform;
  /** `machine` also connects that SSH machine; without it only connected ones answer. */
  list(machine?: string): Promise<{ devices: Device[]; notes?: string[] }>;
  open(id: string): Promise<DeviceSession>;
}

export interface DeviceOwner {
  key: string;
  /** False once the chat, run or process that opened the device is gone. */
  alive(): boolean | Promise<boolean>;
}

interface Held {
  session: Promise<DeviceSession>;
  owners: Map<string, { owner: DeviceOwner; missed: number }>;
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export class DeviceService {
  private readonly held = new Map<string, Held>();
  private readonly closing = new Map<string, Promise<void>>();
  private timer: NodeJS.Timeout | null = null;
  private stopped = false;
  private readonly watchers = new Set<(activity: DeviceActivity) => void>();
  private checking = false;

  constructor(private readonly backends: readonly DeviceBackend[]) {}

  async list(machine?: string): Promise<{ devices: Device[]; notes: string[] }> {
    const answers = await Promise.all(this.backends.map((backend) =>
      backend.list(machine).catch((error: unknown) => ({ devices: [], notes: [error instanceof Error ? error.message : String(error)] }))));
    return { devices: answers.flatMap((answer) => answer.devices), notes: answers.flatMap((answer) => answer.notes ?? []) };
  }

  async open(id: string, owner: DeviceOwner): Promise<DeviceSession> {
    await this.closing.get(id);
    if (this.stopped) throw new DeviceError("Codara is closing.");
    let held = this.held.get(id);
    if (!held) {
      const backend = this.backends.find((candidate) => id.startsWith(`${candidate.platform}:`));
      if (!backend) throw new DeviceError(`No device "${id}". List the devices for their ids.`);
      const opened: Held = { session: backend.open(id), owners: new Map() };
      held = opened;
      this.held.set(id, opened);
      const forget = (): void => {
        if (this.held.get(id) === opened) this.held.delete(id);
      };
      opened.session.then((session) => session.onGone(() => {
        if (this.held.get(id) === opened) void this.letGo(id, opened);
      }), forget);
    }
    held.owners.set(owner.key, { owner, missed: 0 });
    this.timer ??= setInterval(() => void this.dropGoneOwners(), CHECK_OWNERS_MS);
    this.timer.unref?.();
    return held.session;
  }

  /** The device, for someone who opened it. */
  session(id: string, ownerKey: string): Promise<DeviceSession> {
    const held = this.held.get(id);
    if (!held?.owners.has(ownerKey)) return Promise.reject(new DeviceError(`Open "${id}" first.`));
    return held.session;
  }

  async close(id: string, ownerKey: string): Promise<void> {
    const held = this.held.get(id);
    if (!held?.owners.delete(ownerKey) || held.owners.size) return;
    await this.letGo(id, held);
  }

  /** The keys of everyone who has this device open. */
  owners(id: string): string[] {
    return [...this.held.get(id)?.owners.keys() ?? []];
  }

  /** Ends the device for everyone who has it open. */
  async turnOff(id: string): Promise<void> {
    const held = this.held.get(id);
    if (held) await this.letGo(id, held, true);
  }

  onActivity(listener: (activity: DeviceActivity) => void): void {
    this.watchers.add(listener);
  }

  /** An agent did this. */
  acted(activity: DeviceActivity): void {
    for (const listener of this.watchers) listener(activity);
  }

  /** Quit: everything Codara booted shuts down. */
  async closeAll(): Promise<void> {
    this.stopped = true;
    await Promise.all([...this.held].map(([id, held]) => this.letGo(id, held)).concat([...this.closing.values()]));
  }

  /** Twice in a row: a pane holds neither agent for a moment while it moves between Chat and a terminal. */
  async dropGoneOwners(): Promise<void> {
    if (this.checking) return;
    this.checking = true;
    try {
      for (const [id, held] of [...this.held]) {
        for (const [key, entry] of [...held.owners]) {
          entry.missed = (await Promise.resolve(entry.owner.alive()).catch(() => true)) ? 0 : entry.missed + 1;
          // Not awaited: a close can take half a minute, and the others are due in five seconds.
          if (entry.missed >= 2 && held.owners.get(key) === entry) void this.close(id, key);
        }
      }
    } finally {
      this.checking = false;
    }
  }

  private letGo(id: string, held: Held, shutDown = false): Promise<void> {
    this.held.delete(id);
    if (!this.held.size && this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    // A device still booting is closed once it is up.
    const done = held.session.then(async (session) => {
      if (shutDown) await session.shutDown().catch(() => undefined);
      await session.close();
    }).catch(() => undefined).finally(() => {
      if (this.closing.get(id) === done) this.closing.delete(id);
    });
    this.closing.set(id, done);
    return done;
  }
}

/** Runs the calls one after another. */
export function inTurn<A extends unknown[]>(act: (...input: A) => Promise<void>): (...input: A) => Promise<void> {
  let last = Promise.resolve();
  return (...input) => {
    const turn = last.then(() => act(...input));
    last = turn.catch(() => undefined);
    return turn;
  };
}

/** A touch may fail before anyone waits for it; whoever waits still hears of it. */
function touch(session: DeviceSession, phase: TouchPhase, at: DevicePoint): Promise<void> {
  const touched = session.touch(phase, at);
  touched.catch(() => undefined);
  return touched;
}

/** Touches keep their order without waiting for each other, so a slow link does not turn a tap into a long press. */
export async function swipe(session: DeviceSession, from: DevicePoint, to: DevicePoint): Promise<void> {
  const touches = [touch(session, "down", from)];
  for (let step = 1; step <= SWIPE_STEPS; step += 1) {
    await sleep(SWIPE_MS / SWIPE_STEPS);
    const part = step / SWIPE_STEPS;
    touches.push(touch(session, "move", { x: from.x + (to.x - from.x) * part, y: from.y + (to.y - from.y) * part }));
  }
  touches.push(touch(session, "up", to));
  await Promise.all(touches);
}

export async function tap(session: DeviceSession, at: DevicePoint): Promise<void> {
  const down = touch(session, "down", at);
  await sleep(TAP_MS);
  await Promise.all([down, touch(session, "up", at)]);
}

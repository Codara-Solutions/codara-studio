import type { DeviceKey, DevicePoint, DeviceSession, SimulatorApi, SimulatorEvent, TouchPhase } from "@shared/devices";
import type { DeviceService } from "./service";

// The simulator panel's side of the devices: it holds one of them at a time,
// under one owner key, and passes its pictures on only as fast as the window
// shows them.

export const PANEL_KEY = "panel";
/** About half a second of pictures. */
const MOST_UNSEEN = 30;
/** A stream that says nothing at all, such as over a dead network, never ends by itself. */
const FIRST_PICTURE_MS = 20_000;

const said = (error: unknown): string => (error instanceof Error ? error.message : String(error));

export class SimulatorPanel {
  private id: string | null = null;
  private watching = false;
  private behind = false;
  private unseen = 0;
  /** Counts streams, so a late answer of an older one is dropped. */
  private round = 0;
  private stop: (() => void) | null = null;
  private silent: NodeJS.Timeout | null = null;

  constructor(private readonly service: DeviceService, private readonly send: (event: SimulatorEvent) => void, private readonly patience = FIRST_PICTURE_MS) {
    service.onActivity((activity) => {
      if (activity.id !== this.id) return activity.action === "open" ? send({ type: "agent", ...activity }) : undefined;
      void this.session().then((session) => send({ type: "agent", turned: session.turned(), ...activity }), () => undefined);
    });
  }

  async open(id: string): ReturnType<SimulatorApi["open"]> {
    if (this.id !== id) void this.letGo();
    this.id = id;
    try {
      const session = await this.service.open(id, { key: PANEL_KEY, alive: () => true });
      if (this.id !== id) {
        // Let go of while it started, maybe before the service knew this owner.
        await this.service.close(id, PANEL_KEY);
        return "";
      }
      session.onGone(() => {
        if (this.id !== id) return;
        this.forget();
        this.send({ type: "gone" });
      });
      return { device: session.device, turned: session.turned() };
    } catch (error) {
      if (this.id === id) this.forget();
      return said(error);
    }
  }

  async watch(on: boolean): Promise<void> {
    this.watching = on;
    await this.stream();
  }

  seen(frames: number): void {
    this.unseen = Math.max(0, this.unseen - frames);
    // A decoder may keep a few pictures back, so this does not wait for none.
    if (this.behind && this.unseen <= MOST_UNSEEN / 2) void this.stream();
  }

  async touch(phase: TouchPhase, at: DevicePoint): Promise<void> {
    await this.act((session) => session.touch(phase, at));
  }
  type = (text: string) => this.act((session) => session.type(text, true));
  press = (key: DeviceKey) => this.act((session) => session.press(key));
  home = () => this.act((session) => session.home());

  async rotate(): ReturnType<SimulatorApi["rotate"]> {
    let turned = false;
    const problem = await this.act(async (session) => {
      await session.rotate();
      turned = session.turned();
    });
    return problem ?? { turned };
  }

  async screenshot(): ReturnType<SimulatorApi["screenshot"]> {
    let picture = new Uint8Array();
    return await this.act(async (session) => { picture = new Uint8Array((await session.screenshot()).data); }) ?? picture;
  }

  async turnOff(force: boolean): ReturnType<SimulatorApi["turnOff"]> {
    const id = this.id;
    if (!id) return null;
    if (!force && this.service.owners(id).some((key) => key !== PANEL_KEY)) return "in-use";
    this.forget();
    await this.service.turnOff(id);
    return null;
  }

  async letGo(): Promise<void> {
    const id = this.id;
    this.forget();
    if (id) await this.service.close(id, PANEL_KEY);
  }

  /** The window that showed it is gone, and its unseen pictures with it. */
  windowGone(): void {
    this.unseen = 0;
    void this.letGo();
  }

  private forget(): void {
    this.id = null;
    this.watching = false;
    this.endStream();
  }

  private session(): Promise<DeviceSession> {
    return this.service.session(this.id ?? "", PANEL_KEY);
  }

  private async act(what: (session: DeviceSession) => Promise<void>): Promise<string | null> {
    try {
      await what(await this.session());
      return null;
    } catch (error) {
      return said(error);
    }
  }

  private endStream(): void {
    this.round += 1;
    if (this.silent) clearTimeout(this.silent);
    this.behind = false;
    this.stop?.();
    this.stop = null;
  }

  private async stream(): Promise<void> {
    this.endStream();
    if (!this.watching || !this.id) return;
    const round = this.round;
    const stopped = (): void => {
      if (round !== this.round) return;
      this.endStream();
      this.send({ type: "stopped" });
    };
    this.silent = setTimeout(stopped, this.patience);
    try {
      const session = await this.session();
      if (round !== this.round) return;
      const stop = await session.watch(({ data, key }) => {
        if (round !== this.round) return;
        if (this.silent) clearTimeout(this.silent);
        if (this.unseen >= MOST_UNSEEN) {
          // A new stream begins with a key frame; the next one of this could be many seconds away.
          this.endStream();
          this.behind = true;
          return;
        }
        this.unseen += 1;
        this.send({ type: "frame", data, key, turned: session.turned() });
      }, stopped);
      if (round === this.round) this.stop = stop;
      else stop();
    } catch {
      stopped();
    }
  }
}

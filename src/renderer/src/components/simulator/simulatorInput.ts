import type { DeviceKey, DevicePoint, TouchPhase } from "@shared/devices";

// From the mouse and keys over the phone to touches and keys on the device.
// "Shown" is where a point is on the phone as the panel draws it; a turned
// device's picture lies on its side and is drawn a quarter turn clockwise.

const WHEEL_REST_MS = 120;
const EDGE = 0.1;

const within = (value: number, edge = 0): number => Math.min(1 - edge, Math.max(edge, value));

export const toPicture = ({ x, y }: DevicePoint, turned: boolean): DevicePoint => (turned ? { x: y, y: 1 - x } : { x, y });
export const toShown = ({ x, y }: DevicePoint, turned: boolean): DevicePoint => (turned ? { x: 1 - y, y: x } : { x, y });

export function shownPoint(event: { clientX: number; clientY: number }, box: { left: number; top: number; width: number; height: number }): DevicePoint {
  return { x: within((event.clientX - box.left) / box.width), y: within((event.clientY - box.top) / box.height) };
}

/** One finger: the mouse, or the wheel as a drag. Moves are sent once per drawn frame, the last one only. */
export class Finger {
  private at: DevicePoint | null = null;
  private moved = false;
  private wheel: ReturnType<typeof setTimeout> | null = null;

  constructor(private readonly touch: (phase: TouchPhase, at: DevicePoint) => void, private readonly nextFrame: (run: () => void) => void) {}

  get isDown(): boolean {
    return this.at !== null;
  }

  down(at: DevicePoint): void {
    this.up();
    this.at = at;
    this.touch("down", at);
  }

  move(at: DevicePoint): void {
    if (!this.at) return;
    this.at = at;
    if (this.moved) return;
    this.moved = true;
    this.nextFrame(() => this.sendMove());
  }

  up(): void {
    if (this.wheel) clearTimeout(this.wheel);
    this.wheel = null;
    if (!this.at) return;
    this.sendMove();
    this.touch("up", this.at);
    this.at = null;
  }

  /** `by` is how far the content moves, as a part of the phone. */
  scroll(pointer: DevicePoint, by: DevicePoint): void {
    if (this.at && !this.wheel) return;
    // Away from the edges, where a drag is the system's: home, back, notifications.
    const start = { x: within(pointer.x, EDGE), y: within(pointer.y, EDGE) };
    const next = { x: (this.at ?? start).x - by.x, y: (this.at ?? start).y - by.y };
    if (!this.at) this.down(start);
    this.move({ x: within(next.x), y: within(next.y) });
    if (this.wheel) clearTimeout(this.wheel);
    this.wheel = setTimeout(() => this.up(), WHEEL_REST_MS);
    // At the end of the phone the finger is lifted, and the next turn of the wheel starts again.
    if (next.x <= 0 || next.x >= 1 || next.y <= 0 || next.y >= 1) this.up();
  }

  private sendMove(): void {
    if (!this.moved || !this.at) return;
    this.moved = false;
    this.touch("move", this.at);
  }
}

const KEYS: Record<string, DeviceKey> = { Enter: "enter", Backspace: "backspace", ArrowLeft: "left", ArrowRight: "right", ArrowUp: "up", ArrowDown: "down" };

/** Null leaves the key to the text field and to Studio's shortcuts. */
export function deviceKey(event: { key: string; ctrlKey: boolean; metaKey: boolean; altKey: boolean }): DeviceKey | null {
  return event.ctrlKey || event.metaKey || event.altKey ? null : KEYS[event.key] ?? null;
}

/** Text and keys in the order they were typed, one call at a time; letters typed meanwhile go together. */
export class Typing {
  private readonly waiting: ({ text: string } | { key: DeviceKey })[] = [];
  private busy = false;

  constructor(private readonly send: (next: { text: string } | { key: DeviceKey }) => Promise<unknown>) {}

  text(text: string): void {
    const last = this.waiting.at(-1);
    if (last && "text" in last) last.text += text;
    else this.waiting.push({ text });
    void this.run();
  }

  key(key: DeviceKey, repeated: boolean): void {
    // A key held down repeats faster than a far device answers.
    if (repeated && this.waiting.length) return;
    this.waiting.push({ key });
    void this.run();
  }

  private async run(): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    for (let next = this.waiting.shift(); next; next = this.waiting.shift()) await this.send(next).catch(() => undefined);
    this.busy = false;
  }
}

import type { DeviceFrame } from "@shared/devices";

// The device's H.264 (Annex B) decoded onto a canvas. Every frame is answered
// with `seen` once, drawn or not, so main knows how far behind this is.

/** The codec string of a key frame's parameter set, null without one. */
export function codecOf(data: Uint8Array): string | null {
  for (let at = 0; at + 6 < data.length; at += 1) {
    if (data[at] === 0 && data[at + 1] === 0 && data[at + 2] === 1 && (data[at + 3] & 0x1f) === 7) {
      return "avc1." + [...data.subarray(at + 4, at + 7)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
    }
  }
  return null;
}

export class DeviceVideo {
  private decoder: VideoDecoder | null = null;
  private codec = "";
  private taken = 0;
  private answered = 0;

  constructor(
    private readonly canvas: HTMLCanvasElement,
    private readonly on: { seen(frames: number): void; drawn(width: number, height: number): void; failed(): void },
  ) {}

  take({ data, key }: DeviceFrame): void {
    this.taken += 1;
    try {
      const codec = key ? codecOf(data) : null;
      if (codec && (!this.decoder || codec !== this.codec)) {
        this.decoder ??= new VideoDecoder({ output: (frame) => this.draw(frame), error: () => this.fail() });
        this.decoder.configure({ codec, optimizeForLatency: true });
        this.codec = codec;
      }
      if (this.decoder) this.decoder.decode(new EncodedVideoChunk({ type: key ? "key" : "delta", timestamp: this.taken, data }));
      else this.answer(this.taken);
    } catch {
      this.fail();
    }
  }

  close(): void {
    if (this.decoder && this.decoder.state !== "closed") this.decoder.close();
    this.decoder = null;
    this.answer(this.taken);
  }

  private draw(frame: VideoFrame): void {
    const { displayWidth: width, displayHeight: height, timestamp } = frame;
    if (this.canvas.width !== width || this.canvas.height !== height) Object.assign(this.canvas, { width, height });
    this.canvas.getContext("2d")?.drawImage(frame, 0, 0);
    frame.close();
    this.on.drawn(width, height);
    this.answer(timestamp);
  }

  private fail(): void {
    this.close();
    this.on.failed();
  }

  private answer(upTo: number): void {
    if (upTo <= this.answered) return;
    this.on.seen(upTo - this.answered);
    this.answered = upTo;
  }
}

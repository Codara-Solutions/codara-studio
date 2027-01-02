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
  /** Kept to draw it again at another size: a still screen sends no new one. */
  private last: VideoFrame | null = null;
  private readonly resized = new ResizeObserver(() => this.paint());

  constructor(
    private readonly canvas: HTMLCanvasElement,
    private readonly on: { seen(frames: number): void; drawn(width: number, height: number): void; failed(): void },
  ) {
    this.resized.observe(canvas);
  }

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
    this.resized.disconnect();
    this.last?.close();
    this.last = null;
    if (this.decoder && this.decoder.state !== "closed") this.decoder.close();
    this.decoder = null;
    this.answer(this.taken);
  }

  private draw(frame: VideoFrame): void {
    this.last?.close();
    this.last = frame;
    this.paint();
    this.on.drawn(frame.displayWidth, frame.displayHeight);
    this.answer(frame.timestamp);
  }

  /** Halved until the page shrinks it less than twice: beyond that small text breaks up. */
  private paint(): void {
    if (!this.last) return;
    let { displayWidth: width, displayHeight: height } = this.last;
    const shown = this.canvas.clientWidth * devicePixelRatio;
    for (; shown && width >= shown * 2; width = Math.round(width / 2)) height = Math.round(height / 2);
    if (this.canvas.width !== width || this.canvas.height !== height) Object.assign(this.canvas, { width, height });
    const context = this.canvas.getContext("2d");
    if (!context) return;
    context.imageSmoothingQuality = "high";
    context.drawImage(this.last, 0, 0, width, height);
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

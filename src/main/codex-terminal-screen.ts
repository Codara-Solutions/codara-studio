import type { Terminal } from "@xterm/headless";
import { classifyCodexScreen, classifyCodexTurnScreen } from "@shared/agent-patterns";
import { readComposer, viewportRows, type ComposerReading } from "./agent-composer-screen";
import { getNativeAccel, type NativeAccel, type NativeVtHandle } from "./native-accel";

const NATIVE_UNICODE_VERSION = "11";

const COALESCE_MS = 50;
const COALESCE_MAX_BYTES = 64 * 1024;

interface NativeTerminalUnicodeShim {
  readonly unicode: { readonly activeVersion: string };
}

// Retain terminal cells, not a concatenation of repaint bytes. A shimmer may
// update one letter or timer digit while the rest of the busy footer stays put.
export class CodexTerminalScreen {
  private readonly terminal: Terminal | NativeTerminalUnicodeShim;
  private readonly accel: NativeAccel | null;
  private nativeVt: NativeVtHandle | null;
  private cols: number;
  private rows: number;
  private pending = 0;
  private disposed = false;
  private revision = 0;
  private completionRevision = 0;
  private completionPending = false;
  private completedFrame: string | null = null;
  private buffered: Array<string | Uint8Array> = [];
  private bufferedBytes = 0;
  private flushTimer: NodeJS.Timeout | null = null;
  private frameDirty = true;
  private cachedFrame: string | null = null;
  private cachedState: "working" | "idle" | null | undefined = undefined;

  constructor(
    cols: number,
    rows: number,
    private readonly onIdleFrame?: () => void,
    private readonly watchIdleFrame?: () => boolean,
  ) {
    this.cols = cols;
    this.rows = rows;
    const accel = getNativeAccel();
    if (
      accel &&
      typeof accel.vtReadViewportLines === "function" &&
      typeof accel.vtReadViewportCells === "function"
    ) {
      this.accel = accel;
      this.nativeVt = accel.vtCreate(cols, rows, 0, 0);
      // Native VT uses Unicode wide-char tables matching Unicode 11.
      this.terminal = { unicode: { activeVersion: NATIVE_UNICODE_VERSION } };
    } else {
      this.accel = null;
      this.nativeVt = null;
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const { Terminal } = require("@xterm/headless") as typeof import("@xterm/headless");
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const { applyUnicode11Widths } = require("@shared/terminal-unicode") as typeof import("@shared/terminal-unicode");
      const term = new Terminal({ cols, rows, scrollback: 0, allowProposedApi: true });
      applyUnicode11Widths(term);
      this.terminal = term;
    }
  }

  private isWatchingIdle(): boolean {
    if (!this.onIdleFrame) return false;
    return this.watchIdleFrame ? this.watchIdleFrame() : true;
  }

  write(data: string | Uint8Array): void {
    if (this.disposed) return;
    if (this.isWatchingIdle()) {
      this.flushWrites();
      this.writeNow(data);
      return;
    }
    const len = typeof data === "string" ? data.length : data.byteLength;
    if (len === 0) return;
    this.buffered.push(data);
    this.bufferedBytes += len;
    if (this.bufferedBytes >= COALESCE_MAX_BYTES) {
      this.flushWrites();
      return;
    }
    if (!this.flushTimer) {
      this.flushTimer = setTimeout(() => {
        this.flushTimer = null;
        this.flushWrites();
      }, COALESCE_MS);
      this.flushTimer.unref?.();
    }
  }

  private flushWrites(): void {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    if (this.disposed || this.buffered.length === 0) {
      this.buffered = [];
      this.bufferedBytes = 0;
      return;
    }
    let payload: string | Uint8Array;
    if (this.buffered.length === 1) {
      payload = this.buffered[0];
    } else {
      const parts: Uint8Array[] = [];
      for (const item of this.buffered) {
        parts.push(typeof item === "string" ? Buffer.from(item, "utf8") : item);
      }
      payload = Buffer.concat(parts);
    }
    this.buffered = [];
    this.bufferedBytes = 0;
    this.writeNow(payload);
  }

  private writeNow(data: string | Uint8Array): void {
    if (this.nativeVt && this.accel) {
      const buf = typeof data === "string" ? Buffer.from(data, "utf8") : data;
      if (buf.byteLength > 0) {
        this.accel.vtIngest(this.nativeVt, buf as Buffer, false);
      }
      this.frameDirty = true;
      this.cachedFrame = null;
      this.cachedState = undefined;
      if (this.isWatchingIdle() && this.readState() === "idle") this.onIdleFrame?.();
      return;
    }
    const revision = this.revision;
    this.pending += 1;
    (this.terminal as Terminal).write(data, () => {
      if (revision !== this.revision) return;
      this.pending -= 1;
      this.frameDirty = true;
      this.cachedFrame = null;
      this.cachedState = undefined;
      if (this.isWatchingIdle() && this.readState() === "idle") this.onIdleFrame?.();
    });
  }

  resize(cols: number, rows: number): void {
    if (this.disposed) return;
    if (cols !== this.cols || rows !== this.rows) {
      this.flushWrites();
      this.cols = cols;
      this.rows = rows;
      if (this.nativeVt && this.accel) {
        this.accel.vtResize(this.nativeVt, cols, rows);
      } else {
        (this.terminal as Terminal).resize(cols, rows);
      }
      this.frameDirty = true;
      this.cachedFrame = null;
      this.cachedState = undefined;
    }
  }

  state(): "working" | "idle" | null {
    if (this.disposed) return null;
    if (this.buffered.length > 0) this.flushWrites();
    if (this.pending > 0) return null;
    return this.readState();
  }

  /** state(), except that a busy line for MCP servers starting reads idle. */
  turnState(): "working" | "idle" | null {
    if (this.disposed) return null;
    if (this.buffered.length > 0) this.flushWrites();
    if (this.pending > 0) return null;
    return classifyCodexTurnScreen(this.readFrame());
  }

  /** Its input box as the screen shows it (agent-composer-screen.ts); null while bytes are still parsed. */
  composer(cols: number, rows: number): ComposerReading | null {
    if (this.disposed) return null;
    if (this.buffered.length > 0) this.flushWrites();
    if (this.pending > 0) return null;
    if (cols !== this.cols || rows !== this.rows) return null;
    if (this.nativeVt && this.accel?.vtReadViewportCells) {
      return readComposer(this.accel.vtReadViewportCells(this.nativeVt), "codex", cols);
    }
    return readComposer(viewportRows(this.terminal as Terminal), "codex", cols);
  }

  settled(): Promise<void> {
    if (this.disposed) return Promise.resolve();
    this.flushWrites();
    if (this.nativeVt) return Promise.resolve();
    return new Promise((resolve) => (this.terminal as Terminal).write("", resolve));
  }

  markCompleted(): void {
    if (this.disposed) return;
    this.flushWrites();
    if (this.nativeVt) {
      this.completionRevision += 1;
      this.completedFrame = this.progressFrame();
      this.completionPending = false;
      return;
    }
    const revision = ++this.completionRevision;
    this.completionPending = true;
    // Completion can share a chunk with the final repaint. Capture after its
    // parser write, so that repaint cannot masquerade as the next turn.
    (this.terminal as Terminal).write("", () => {
      if (this.disposed || revision !== this.completionRevision) return;
      this.completedFrame = this.progressFrame();
      this.completionPending = false;
    });
  }

  hasProgressSinceCompletion(): boolean {
    if (this.disposed) return false;
    if (this.buffered.length > 0) this.flushWrites();
    return this.pending === 0 && !this.completionPending &&
      this.completedFrame !== null && this.progressFrame() !== this.completedFrame;
  }

  private progressFrame(): string {
    // Composer sparkles and reflow are not evidence of another turn. Timer,
    // status and transcript changes are, even if no idle frame was observed.
    const lines = this.readFrame().split("\n");
    let composer = lines.length - 1;
    while (composer >= 0 && !/^\s*›/.test(lines[composer])) composer -= 1;
    return lines.slice(0, composer < 0 ? lines.length : composer)
      .join("\n").replace(/[\s⠁⠂⠄⠈⠐⠠⡀⢀]/g, "");
  }

  private readState(): "working" | "idle" | null {
    if (!this.frameDirty && this.cachedState !== undefined) return this.cachedState;
    const state = classifyCodexScreen(this.readFrame());
    this.cachedState = state;
    return state;
  }

  private readFrame(): string {
    if (!this.frameDirty && this.cachedFrame !== null) return this.cachedFrame;
    const lines: string[] = [];
    if (this.nativeVt && this.accel?.vtReadViewportLines) {
      for (const row of this.accel.vtReadViewportLines(this.nativeVt)) {
        const text = row.text;
        // Cursor-addressed repaints can leave old transcript wrap flags on the
        // composer and footer rows. Keep the composer boundary even when the VT
        // still considers those cells part of an earlier wrapped paragraph.
        if (row.wrapped && lines.length > 0 && !/^\s*›/.test(text) && !/^\s*›/.test(lines[lines.length - 1])) {
          lines[lines.length - 1] += text;
        } else {
          lines.push(text);
        }
      }
    } else {
      const buffer = (this.terminal as Terminal).buffer.active;
      for (let row = buffer.baseY; row < buffer.length; row++) {
        const line = buffer.getLine(row);
        if (!line) continue;
        const text = line.translateToString(true);
        // Cursor-addressed repaints can leave old transcript wrap flags on the
        // composer and footer rows. Keep the composer boundary even when xterm
        // still considers those cells part of an earlier wrapped paragraph.
        if (line.isWrapped && lines.length > 0 && !/^\s*›/.test(text) && !/^\s*›/.test(lines[lines.length - 1])) {
          lines[lines.length - 1] += text;
        } else lines.push(text);
      }
    }
    const frame = lines.join("\n");
    this.cachedFrame = frame;
    this.frameDirty = false;
    return frame;
  }

  dispose(): void {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    this.buffered = [];
    this.bufferedBytes = 0;
    this.disposed = true;
    this.revision += 1;
    if (this.nativeVt && this.accel) {
      const vt = this.nativeVt;
      this.nativeVt = null;
      try {
        this.accel.vtDispose(vt);
      } catch {
        /* best-effort native cleanup */
      }
    } else if ("dispose" in this.terminal && typeof this.terminal.dispose === "function") {
      this.terminal.dispose();
    }
  }
}

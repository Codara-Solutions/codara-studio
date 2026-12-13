import { Terminal } from "@xterm/headless";
import { classifyCodexScreen, classifyCodexTurnScreen } from "@shared/agent-patterns";
import { applyUnicode11Widths } from "@shared/terminal-unicode";
import { codexComposerBox, readComposer, viewportRows, type ComposerReading } from "./agent-composer-screen";

type RewindFrame = "empty" | "selected" | "reverted" | "other";
const flat = (text: string): string => text.replace(/\s+/g, " ").trim();

// Retain terminal cells, not a concatenation of repaint bytes. A shimmer may
// update one letter or timer digit while the rest of the busy footer stays put.
export class CodexTerminalScreen {
  private readonly terminal: Terminal;
  private pending = 0;
  private disposed = false;
  private revision = 0;
  private completionRevision = 0;
  private completionPending = false;
  private completedFrame: string | null = null;
  private readonly frameListeners = new Set<() => void>();

  constructor(cols: number, rows: number, private readonly onIdleFrame?: () => void) {
    this.terminal = new Terminal({ cols, rows, scrollback: 0, allowProposedApi: true });
    applyUnicode11Widths(this.terminal);
  }

  write(data: string | Uint8Array): void {
    if (this.disposed) return;
    const revision = this.revision;
    this.pending += 1;
    this.terminal.write(data, () => {
      if (revision !== this.revision) return;
      this.pending -= 1;
      if (this.readState() === "idle") this.onIdleFrame?.();
      if (!this.pending) for (const listener of this.frameListeners) listener();
    });
  }

  resize(cols: number, rows: number): void {
    if (cols !== this.terminal.cols || rows !== this.terminal.rows) this.terminal.resize(cols, rows);
  }

  state(): "working" | "idle" | null {
    if (this.disposed || this.pending > 0) return null;
    return this.readState();
  }

  /** state(), except that a busy line for MCP servers starting reads idle. */
  turnState(): "working" | "idle" | null {
    if (this.disposed || this.pending > 0) return null;
    return classifyCodexTurnScreen(this.readFrame());
  }

  /** Its input box as the screen shows it (agent-composer-screen.ts); null while bytes are still parsed. */
  composer(cols: number, rows: number): ComposerReading | null {
    if (this.disposed || this.pending > 0) return null;
    if (cols !== this.terminal.cols || rows !== this.terminal.rows) return null;
    return readComposer(viewportRows(this.terminal), "codex", cols);
  }

  inRewindPicker(): boolean {
    if (this.disposed || this.pending) return false;
    const buffer = this.terminal.buffer.active;
    const footer = buffer.getLine(buffer.baseY + this.terminal.rows - 1)?.translateToString(true).trim();
    return buffer.type === "alternate" && !!footer && /^Browsing(?: transcript)? · .*↵ rewind · esc back$/.test(footer);
  }

  matchesSize(cols: number, rows: number): boolean {
    return !this.disposed && this.terminal.cols === cols && this.terminal.rows === rows;
  }

  // The picker's Enter can affect the real conversation. Only the newest
  // visible prompt, highlighted by Codex itself, can confirm Chat's target.
  rewindFrame(prompt: string): RewindFrame | null {
    if (this.disposed || this.pending || this.terminal.buffer.active.type !== "alternate") return null;
    const { cols, buffer } = this.terminal;
    const rows = viewportRows(this.terminal);
    const box = codexComposerBox(rows, cols);
    if (!box || this.readState() !== "idle") return null;
    const lines = rows.map((row) => row.map((cell) => cell.ch).join("").trimEnd());
    if (this.inRewindPicker()) {
      if (!rows[box.first][0].dim || readComposer(rows, "codex", cols) !== "empty") return "other";
      const history = rows.slice(0, box.first - 1);
      let start = history.length - 1;
      while (start >= 0 && history[start][0].ch !== "›") start--;
      if (start < 0 || !history[start][0].dim) return "other";
      const selected = history.slice(start).map((row) => row.filter((cell) => cell.inverse).map((cell) => cell.ch).join(""));
      return selected[0].trim() && flat(selected.join(" ")) === flat(prompt) ? "selected" : "other";
    }
    if (buffer.active.cursorY !== box.last || rows[box.first][0].dim ||
        lines.some((line) => line.trim() === "Resuming session…")) return null;
    if (readComposer(rows, "codex", cols) === "empty" && buffer.active.cursorX === 2) return "empty";
    const draft = lines.slice(box.first, box.last + 1).map((line) => line.slice(2));
    const history = flat(lines.slice(0, box.first - 1).join(" "));
    if (flat(draft.join(" ")) === flat(prompt) &&
        history.endsWith("• Conversation reverted to this point. File changes are unchanged.")) return "reverted";
    return "other";
  }

  waitForRewindFrame(prompt: string, expected: RewindFrame, timeout: number): Promise<boolean> {
    return new Promise((resolve) => {
      const finish = (matched: boolean) => {
        this.frameListeners.delete(check);
        clearTimeout(timer);
        resolve(matched);
      };
      const check = () => {
        if (this.disposed) return finish(false);
        const frame = this.rewindFrame(prompt);
        if (frame === expected) finish(true);
        else if (frame === "other" && expected !== "empty") finish(false);
      };
      const timer = setTimeout(() => finish(false), timeout);
      this.frameListeners.add(check);
      check();
    });
  }

  settled(): Promise<void> {
    if (this.disposed) return Promise.resolve();
    return new Promise((resolve) => this.terminal.write("", resolve));
  }

  markCompleted(): void {
    if (this.disposed) return;
    const revision = ++this.completionRevision;
    this.completionPending = true;
    // Completion can share a chunk with the final repaint. Capture after its
    // parser write, so that repaint cannot masquerade as the next turn.
    this.terminal.write("", () => {
      if (this.disposed || revision !== this.completionRevision) return;
      this.completedFrame = this.progressFrame();
      this.completionPending = false;
    });
  }

  hasProgressSinceCompletion(): boolean {
    return !this.disposed && this.pending === 0 && !this.completionPending &&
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
    return classifyCodexScreen(this.readFrame());
  }

  private readFrame(): string {
    const buffer = this.terminal.buffer.active;
    const lines: string[] = [];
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
    return lines.join("\n");
  }

  dispose(): void {
    this.disposed = true;
    for (const listener of this.frameListeners) listener();
    this.revision += 1;
    this.terminal.dispose();
  }
}

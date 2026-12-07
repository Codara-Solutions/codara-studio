// OSC 133 (FinalTerm) and OSC 633 (VS Code) prompt markers, as printed by
// resources/shell-integration: C before a command runs, D;<exit> after it.
// Kept free of imports so pty-manager can scan every chunk with it.
export const SHELL_MARKER = /\x1b\](?:133|633);([ABCD])(?:;([^\x07\x1b]*))?(?:\x07|\x1b\\)/g;

export type ShellActivity = "running" | "idle" | null;

/** Whether the pane's shell last reported a running command or a prompt. */
export function shellActivity(tail: Buffer | null): ShellActivity {
  if (!tail || tail.length === 0) return null;
  const text = tail.toString("latin1");
  let last: string | null = null;
  SHELL_MARKER.lastIndex = 0;
  for (let match = SHELL_MARKER.exec(text); match; match = SHELL_MARKER.exec(text)) {
    last = match[1];
  }
  if (last === null) return null;
  return last === "C" ? "running" : "idle";
}

const EMPTY_CARRY = Buffer.alloc(0);

// Single-byte memchr scan for `;` (0x3b) at offset >= 5, then check the 5
// preceding bytes for "\x1b]133" or "\x1b]633". Single-byte Buffer.indexOf
// hits libc SIMD memchr instead of multi-byte string search, scanning 40 MiB
// in ~1 to 2 ms with zero allocations.
function hasShellMarkerPrefix(chunk: Buffer): boolean {
  const len = chunk.length;
  if (len < 8) return false;
  let pos = chunk.indexOf(0x3b, 5);
  while (pos >= 5 && pos + 2 < len) {
    if (
      chunk[pos - 1] === 0x33 &&
      chunk[pos - 2] === 0x33 &&
      (chunk[pos - 3] === 0x31 || chunk[pos - 3] === 0x36) &&
      chunk[pos - 4] === 0x5d &&
      chunk[pos - 5] === 0x1b
    ) {
      return true;
    }
    pos = chunk.indexOf(0x3b, pos + 1);
  }
  return false;
}

function hasEscByte(buf: Buffer, start: number, end: number): boolean {
  for (let i = start; i < end; i += 1) {
    if (buf[i] === 0x1b) return true;
  }
  return false;
}

/**
 * A chunk's shell activity, or null when it holds no marker. The single-pass
 * binary OSC search runs first so the regex never sees the bulk of a busy
 * agent's output.
 */
export function chunkShellActivity(chunk: Buffer): ShellActivity {
  if (!hasShellMarkerPrefix(chunk)) return null;
  return shellActivity(chunk);
}

// Long enough for any A/B/C marker and a D with its exit code.
const SHELL_CARRY_BYTES = 16;
const JOIN_HEAD_BYTES = SHELL_CARRY_BYTES * 2;
const joinScratch = Buffer.allocUnsafe(SHELL_CARRY_BYTES + JOIN_HEAD_BYTES);

/**
 * The activity a chunk reports, also catching a marker that started in the
 * previous chunk's last bytes (`carry`), and the carry for the next chunk.
 * A marker wholly inside the chunk is later than one across the join, so it
 * wins; the join is scanned only when the chunk itself holds none and the
 * carry contains ESC (0x1b), since every OSC marker begins with ESC.
 */
export function scanShellChunk(chunk: Buffer, carry: Buffer | null): { activity: ShellActivity; carry: Buffer } {
  let activity = chunkShellActivity(chunk);
  if (activity === null && carry && carry.length > 0 && hasEscByte(carry, 0, carry.length)) {
    const headLen = Math.min(chunk.length, JOIN_HEAD_BYTES);
    const totalLen = carry.length + headLen;
    if (totalLen <= joinScratch.length) {
      carry.copy(joinScratch, 0);
      chunk.copy(joinScratch, carry.length, 0, headLen);
      activity = chunkShellActivity(joinScratch.subarray(0, totalLen));
    } else {
      activity = chunkShellActivity(Buffer.concat([carry, chunk.subarray(0, headLen)], totalLen));
    }
  }
  if (chunk.length >= SHELL_CARRY_BYTES) {
    const tailStart = chunk.length - SHELL_CARRY_BYTES;
    if (!hasEscByte(chunk, tailStart, chunk.length)) {
      return { activity, carry: EMPTY_CARRY };
    }
    return { activity, carry: Buffer.from(chunk.subarray(tailStart)) };
  }
  const hasEscInCarry = carry !== null && carry.length > 0 && hasEscByte(carry, 0, carry.length);
  if (!hasEscInCarry && !hasEscByte(chunk, 0, chunk.length)) {
    return { activity, carry: EMPTY_CARRY };
  }
  const tail = carry && carry.length > 0 ? Buffer.concat([carry, chunk], carry.length + chunk.length) : chunk;
  const tailStart = Math.max(0, tail.length - SHELL_CARRY_BYTES);
  if (!hasEscByte(tail, tailStart, tail.length)) {
    return { activity, carry: EMPTY_CARRY };
  }
  return { activity, carry: Buffer.from(tail.subarray(tailStart)) };
}

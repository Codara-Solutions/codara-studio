// How many dropped slots a ChunkFifo may carry before it compacts, however few
// chunks are live.
const COMPACT_MIN_DROPPED = 1024;

/**
 * Buffers in arrival order, trimmed from the oldest end to a byte cap.
 *
 * Trimming advances a head index instead of shift()ing: a pty that prints a
 * few bytes at a time leaves hundreds of thousands of chunks under a cap of
 * megabytes, and shift() can move all of them for every chunk that arrives
 * once the cap is reached. Invariants:
 *   - live chunks are exactly chunks[head .. chunks.length-1], all non-null;
 *   - byteLength is the exact byte sum of the live chunks;
 *   - dropped slots are null, so their Buffers are released at once;
 *   - after a trim, dropped slots number at most COMPACT_MIN_DROPPED or the
 *     live count, whichever is larger. Compacting only then copies no more
 *     slots than were dropped since the last time.
 */
export class ChunkFifo {
  private chunks: Array<Buffer | null> = [];
  private head = 0;
  private bytes = 0;

  get length(): number {
    return this.chunks.length - this.head;
  }

  get byteLength(): number {
    return this.bytes;
  }

  push(chunk: Buffer): void {
    this.chunks.push(chunk);
    this.bytes += chunk.length;
  }

  /**
   * Drop whole chunks from the oldest end while what remains still exceeds
   * `maxBytes`: up to one chunk of slop stays above the cap, and the newest
   * chunk is never dropped.
   */
  trim(maxBytes: number): void {
    while (this.length > 1) {
      const oldest = this.chunks[this.head]?.length ?? 0;
      if (this.bytes - oldest <= maxBytes) break;
      this.chunks[this.head] = null;
      this.head += 1;
      this.bytes -= oldest;
    }
    if (this.head > COMPACT_MIN_DROPPED && this.head > this.length) {
      this.chunks = this.chunks.slice(this.head);
      this.head = 0;
    }
  }

  clear(): void {
    this.chunks = [];
    this.head = 0;
    this.bytes = 0;
  }

  /** The live chunks, oldest first, in an array of the caller's own. */
  toArray(): Buffer[] {
    return this.chunks.slice(this.head).filter((chunk): chunk is Buffer => chunk !== null);
  }

  /** The live bytes in order. A single chunk is returned as is, not copied. */
  toBuffer(): Buffer {
    const live = this.toArray();
    return live.length === 1 ? live[0] : Buffer.concat(live, this.bytes);
  }
}

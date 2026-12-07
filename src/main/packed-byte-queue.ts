// Compact byte queue backed by detached (unpooled) 32-64 KiB slabs.
//
// Small node-pty chunks (often 30-100 bytes) come out of Node's shared 8 KiB
// Buffer pool. Storing those Buffers directly in an array pins the entire 8 KiB
// backing slab per chunk (up to ~266x memory amplification). Copying small
// writes into contiguous `Buffer.allocUnsafeSlow` blocks eliminates slab
// pinning while keeping O(1) FIFO eviction via a moving head index.

export const PACKED_BLOCK_BYTES = 64 * 1024;
const PACKED_QUEUE_COMPACT_HEAD = 64;
const PACKED_LENS_INITIAL = 256;

interface PackedBlock {
  buf: Buffer;
  used: number;
  lens: Uint16Array | null;
  lensCount: number;
}

export function copyUnpooled(chunk: Buffer): Buffer {
  const copy = Buffer.allocUnsafeSlow(chunk.length);
  copy.set(chunk, 0);
  return copy;
}

export class PackedByteQueue {
  private blocks: Array<PackedBlock | null> = [];
  private head = 0;
  private totalBytes = 0;
  private readonly blockBytes: number;

  constructor(
    private readonly capBytes: number,
    private readonly trackChunks: boolean,
    blockBytes = PACKED_BLOCK_BYTES,
  ) {
    this.blockBytes = Math.max(4096, Math.min(PACKED_BLOCK_BYTES, Math.trunc(blockBytes)));
  }

  get bytes(): number {
    return this.totalBytes;
  }

  get isEmpty(): boolean {
    return this.totalBytes === 0;
  }

  clear(): void {
    this.blocks = [];
    this.head = 0;
    this.totalBytes = 0;
  }

  append(chunk: Buffer): void {
    const len = chunk.length;
    if (len === 0) return;
    if (len >= this.blockBytes || (this.trackChunks && len > 0xffff)) {
      const owned =
        chunk.buffer.byteLength === chunk.byteLength
          ? chunk
          : copyUnpooled(chunk);
      this.blocks.push({ buf: owned, used: len, lens: null, lensCount: 0 });
      this.totalBytes += len;
      this.trim();
      return;
    }

    let tail = this.blocks.length > this.head ? this.blocks[this.blocks.length - 1] : null;
    if (
      !tail ||
      tail.used + len > this.blockBytes ||
      (this.trackChunks && tail.lens === null) ||
      tail.buf.length !== this.blockBytes
    ) {
      tail = {
        buf: Buffer.allocUnsafeSlow(this.blockBytes),
        used: 0,
        lens: this.trackChunks ? new Uint16Array(PACKED_LENS_INITIAL) : null,
        lensCount: 0,
      };
      this.blocks.push(tail);
    }
    tail.buf.set(chunk, tail.used);
    tail.used += len;
    if (tail.lens !== null) {
      if (tail.lensCount === tail.lens.length) {
        const grown = new Uint16Array(tail.lens.length * 2);
        grown.set(tail.lens);
        tail.lens = grown;
      }
      tail.lens[tail.lensCount] = len;
      tail.lensCount += 1;
    }
    this.totalBytes += len;
    this.trim();
  }

  private trim(): void {
    while (this.blocks.length - this.head > 1 && this.totalBytes > this.capBytes) {
      const oldest = this.blocks[this.head];
      this.blocks[this.head] = null;
      this.head += 1;
      if (oldest) this.totalBytes -= oldest.used;
    }
    if (this.head > PACKED_QUEUE_COMPACT_HEAD) {
      this.blocks = this.blocks.slice(this.head);
      this.head = 0;
    }
  }

  forEachBlock(fn: (slice: Buffer) => void): void {
    for (let i = this.head; i < this.blocks.length; i += 1) {
      const block = this.blocks[i];
      if (block && block.used > 0) fn(block.buf.subarray(0, block.used));
    }
  }

  /** Non-copying views of every live packed block in arrival order. */
  toSlices(): Buffer[] {
    if (this.totalBytes === 0) return [];
    const out: Buffer[] = [];
    for (let i = this.head; i < this.blocks.length; i += 1) {
      const block = this.blocks[i];
      if (block && block.used > 0) out.push(block.buf.subarray(0, block.used));
    }
    return out;
  }

  /** Detaches and returns all live packed block slices, resetting the queue in O(1). */
  takeBlocks(): Buffer[] {
    const out = this.toSlices();
    this.clear();
    return out;
  }

  /** Replaces queue contents with a single unpooled buffer. */
  resetTo(buf: Buffer): void {
    this.clear();
    if (buf.length === 0) return;
    const owned = buf.buffer.byteLength === buf.byteLength ? buf : copyUnpooled(buf);
    this.blocks.push({ buf: owned, used: owned.length, lens: null, lensCount: 0 });
    this.totalBytes = owned.length;
  }

  snapshot(): Buffer | null {
    if (this.totalBytes === 0) return null;
    const live = this.blocks.length - this.head;
    if (live === 1) {
      const only = this.blocks[this.head];
      if (!only || only.used === 0) return null;
      if (only.buf.byteLength === only.used) return only.buf;
      return Buffer.from(only.buf.subarray(0, only.used));
    }
    const parts: Buffer[] = [];
    for (let i = this.head; i < this.blocks.length; i += 1) {
      const block = this.blocks[i];
      if (block && block.used > 0) parts.push(block.buf.subarray(0, block.used));
    }
    return Buffer.concat(parts, this.totalBytes);
  }

  readTail(maxBytes: number): Buffer {
    const cap = Math.max(0, Math.min(maxBytes | 0, this.capBytes));
    if (cap === 0 || this.totalBytes === 0) return Buffer.alloc(0);
    const parts: Buffer[] = [];
    let total = 0;
    for (let i = this.blocks.length - 1; i >= this.head && total < cap; i -= 1) {
      const block = this.blocks[i];
      if (!block || block.used === 0) continue;
      if (total + block.used <= cap) {
        parts.push(block.buf.subarray(0, block.used));
        total += block.used;
      } else {
        const need = cap - total;
        parts.push(block.buf.subarray(block.used - need, block.used));
        total = cap;
      }
    }
    if (parts.length === 1) return Buffer.from(parts[0]);
    parts.reverse();
    return Buffer.concat(parts, total);
  }

  readTailChunks(maxBytes: number): Buffer[] {
    const cap = Math.max(0, Math.min(maxBytes | 0, this.capBytes));
    if (cap === 0 || this.totalBytes === 0) return [];
    const out: Buffer[] = [];
    let remaining = cap;
    for (let i = this.blocks.length - 1; i >= this.head && remaining > 0; i -= 1) {
      const block = this.blocks[i];
      if (!block || block.used === 0) continue;
      if (block.lens !== null) {
        let end = block.used;
        for (let c = block.lensCount - 1; c >= 0 && remaining > 0; c -= 1) {
          const chunkLen = block.lens[c];
          const start = end - chunkLen;
          if (chunkLen <= remaining) {
            out.push(Buffer.from(block.buf.subarray(start, end)));
            remaining -= chunkLen;
          } else {
            out.push(Buffer.from(block.buf.subarray(end - remaining, end)));
            remaining = 0;
          }
          end = start;
        }
      } else if (block.used <= remaining) {
        out.push(Buffer.from(block.buf.subarray(0, block.used)));
        remaining -= block.used;
      } else {
        out.push(Buffer.from(block.buf.subarray(block.used - remaining, block.used)));
        remaining = 0;
      }
    }
    out.reverse();
    return out;
  }

  readNewestWholeChunks(maxBytes: number): Buffer | null {
    if (this.totalBytes === 0 || maxBytes <= 0) return null;
    const kept: Buffer[] = [];
    let bytes = 0;
    outer: for (let i = this.blocks.length - 1; i >= this.head; i -= 1) {
      const block = this.blocks[i];
      if (!block || block.used === 0) continue;
      if (block.lens !== null) {
        let end = block.used;
        for (let c = block.lensCount - 1; c >= 0; c -= 1) {
          const chunkLen = block.lens[c];
          const start = end - chunkLen;
          if (kept.length > 0 && bytes + chunkLen > maxBytes) break outer;
          kept.push(block.buf.subarray(start, end));
          bytes += chunkLen;
          end = start;
        }
      } else {
        if (kept.length > 0 && bytes + block.used > maxBytes) break;
        if (kept.length === 0 && !this.trackChunks && block.used > maxBytes) {
          kept.push(block.buf.subarray(block.used - maxBytes, block.used));
          bytes += maxBytes;
          break;
        }
        kept.push(block.buf.subarray(0, block.used));
        bytes += block.used;
      }
    }
    if (bytes === 0) return null;
    if (kept.length === 1) return Buffer.from(kept[0]);
    kept.reverse();
    return Buffer.concat(kept, bytes);
  }
}

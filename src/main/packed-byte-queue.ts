// Compact byte queue backed by detached (unpooled) 32-64 KiB slabs.
// Keeps heap object count O(cap / 64 KiB) with O(1) FIFO eviction.

export const PACKED_BLOCK_BYTES = 64 * 1024;
const COMPACT_HEAD = 64;

interface PackedBlock {
  buf: Buffer;
  used: number;
  lens: Uint16Array | null;
  lensCount: number;
}

function ownBuffer(chunk: Buffer): Buffer {
  if (chunk.buffer.byteLength === chunk.byteLength) return chunk;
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

  get blockCount(): number {
    return this.blocks.length - this.head;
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
      this.blocks.push({ buf: ownBuffer(chunk), used: len, lens: null, lensCount: 0 });
    } else {
      let tail = this.blocks.length > this.head ? this.blocks[this.blocks.length - 1] : null;
      if (!tail || tail.used + len > this.blockBytes || (this.trackChunks && !tail.lens) || tail.buf.length !== this.blockBytes) {
        tail = { buf: Buffer.allocUnsafeSlow(this.blockBytes), used: 0, lens: this.trackChunks ? new Uint16Array(256) : null, lensCount: 0 };
        this.blocks.push(tail);
      }
      tail.buf.set(chunk, tail.used);
      tail.used += len;
      if (tail.lens) {
        if (tail.lensCount === tail.lens.length) {
          const grown = new Uint16Array(tail.lens.length * 2);
          grown.set(tail.lens);
          tail.lens = grown;
        }
        tail.lens[tail.lensCount++] = len;
      }
    }
    this.totalBytes += len;
    while (this.blocks.length - this.head > 1 && this.totalBytes > this.capBytes) {
      const oldest = this.blocks[this.head];
      this.blocks[this.head++] = null;
      if (oldest) this.totalBytes -= oldest.used;
    }
    if (this.head > COMPACT_HEAD) {
      this.blocks = this.blocks.slice(this.head);
      this.head = 0;
    }
  }

  toSlices(): Buffer[] {
    const out: Buffer[] = [];
    for (let i = this.head; i < this.blocks.length; i += 1) {
      const b = this.blocks[i];
      if (b && b.used > 0) out.push(b.buf.subarray(0, b.used));
    }
    return out;
  }

  takeBlocks(): Buffer[] {
    const out = this.toSlices();
    this.clear();
    return out;
  }

  resetTo(buf: Buffer): void {
    this.clear();
    if (buf.length === 0) return;
    const owned = ownBuffer(buf);
    this.blocks.push({ buf: owned, used: owned.length, lens: null, lensCount: 0 });
    this.totalBytes = owned.length;
  }

  snapshot(): Buffer | null {
    if (this.totalBytes === 0) return null;
    if (this.blocks.length - this.head === 1) {
      const only = this.blocks[this.head];
      if (!only || only.used === 0) return null;
      return only.buf.byteLength === only.used ? only.buf : Buffer.from(only.buf.subarray(0, only.used));
    }
    return Buffer.concat(this.toSlices(), this.totalBytes);
  }

  readTail(maxBytes: number): Buffer {
    const cap = Math.max(0, Math.min(maxBytes | 0, this.capBytes));
    if (cap === 0 || this.totalBytes === 0) return Buffer.alloc(0);
    const parts: Buffer[] = [];
    let total = 0;
    for (let i = this.blocks.length - 1; i >= this.head && total < cap; i -= 1) {
      const b = this.blocks[i];
      if (!b || b.used === 0) continue;
      const take = Math.min(b.used, cap - total);
      parts.push(b.buf.subarray(b.used - take, b.used));
      total += take;
    }
    if (parts.length === 1) return Buffer.from(parts[0]);
    parts.reverse();
    return Buffer.concat(parts, total);
  }

  private walkReverseChunks(visit: (slice: Buffer, wholeChunk: boolean) => boolean): void {
    for (let i = this.blocks.length - 1; i >= this.head; i -= 1) {
      const b = this.blocks[i];
      if (!b || b.used === 0) continue;
      if (b.lens) {
        let end = b.used;
        for (let c = b.lensCount - 1; c >= 0; c -= 1) {
          const start = end - b.lens[c];
          if (!visit(b.buf.subarray(start, end), true)) return;
          end = start;
        }
      } else if (!visit(b.buf.subarray(0, b.used), this.trackChunks)) {
        return;
      }
    }
  }

  readTailChunks(maxBytes: number): Buffer[] {
    let remaining = Math.max(0, Math.min(maxBytes | 0, this.capBytes));
    if (remaining === 0 || this.totalBytes === 0) return [];
    const out: Buffer[] = [];
    this.walkReverseChunks((slice) => {
      const take = Math.min(slice.length, remaining);
      out.push(Buffer.from(slice.subarray(slice.length - take)));
      remaining -= take;
      return remaining > 0;
    });
    out.reverse();
    return out;
  }

  readNewestWholeChunks(maxBytes: number): Buffer | null {
    if (this.totalBytes === 0 || maxBytes <= 0) return null;
    const kept: Buffer[] = [];
    let bytes = 0;
    this.walkReverseChunks((slice, wholeChunk) => {
      if (kept.length > 0 && bytes + slice.length > maxBytes) return false;
      const piece = kept.length === 0 && !wholeChunk && slice.length > maxBytes ? slice.subarray(slice.length - maxBytes) : slice;
      kept.push(piece);
      bytes += piece.length;
      return bytes < maxBytes;
    });
    if (bytes === 0) return null;
    if (kept.length === 1) return Buffer.from(kept[0]);
    kept.reverse();
    return Buffer.concat(kept, bytes);
  }
}

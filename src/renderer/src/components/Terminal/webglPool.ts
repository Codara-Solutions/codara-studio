// Shared WebGL2 renderer LRU pool and hardware-GPU probe for terminal panes.
//
// Chromium caps the number of live WebGL contexts per window and evicts the
// oldest silently under pressure. Keeping a bounded LRU pool of recently
// visible panes (8 on standard machines, 4 on <=4 GB devices) avoids shader
// recompiles and glyph atlas rebuilds across tab switches while releasing
// hidden panes deterministically before Chromium evicts a visible one.

export const MAX_WEBGL_PANES = 8;
export const LOW_MEMORY_MAX_WEBGL_PANES = 4;

export interface WebglPoolEntry {
  isVisible: () => boolean;
  release: () => void;
}

export function maxWebglPanesForMemory(deviceMemoryGb: number | undefined): number {
  return typeof deviceMemoryGb === "number" && Number.isFinite(deviceMemoryGb) && deviceMemoryGb <= 4
    ? LOW_MEMORY_MAX_WEBGL_PANES
    : MAX_WEBGL_PANES;
}

export class WebglLruPool {
  private readonly entries = new Map<string, WebglPoolEntry>();
  private readonly getMaxSize: () => number;

  constructor(getMaxSize: () => number) {
    this.getMaxSize = getMaxSize;
  }

  get size(): number {
    return this.entries.size;
  }

  has(sessionId: string): boolean {
    return this.entries.has(sessionId);
  }

  keys(): string[] {
    return [...this.entries.keys()];
  }

  touch(sessionId: string, entry?: WebglPoolEntry): void {
    const next = entry ?? this.entries.get(sessionId);
    if (!next) return;
    this.entries.delete(sessionId);
    this.entries.set(sessionId, next);
  }

  delete(sessionId: string): void {
    this.entries.delete(sessionId);
  }

  evictHiddenForSlot(incomingSessionId: string): number {
    const cap = Math.max(1, this.getMaxSize());
    const targetSize = this.entries.has(incomingSessionId) ? cap : cap - 1;
    let evicted = 0;
    for (const [id, entry] of this.entries) {
      if (this.entries.size <= targetSize) break;
      if (id === incomingSessionId || entry.isVisible()) continue;
      this.entries.delete(id);
      entry.release();
      evicted += 1;
    }
    return evicted;
  }

  releaseAll(): void {
    const snapshot = [...this.entries.entries()];
    this.entries.clear();
    for (const [, entry] of snapshot) {
      entry.release();
    }
  }
}

export const SOFTWARE_WEBGL_RENDERER_RE =
  /swiftshader|llvmpipe|softpipe|software rasterizer|microsoft basic render/i;

export function isSoftwareWebglRenderer(renderer: string): boolean {
  return Boolean(renderer) && SOFTWARE_WEBGL_RENDERER_RE.test(renderer);
}

export interface WebglProbeContext {
  getExtension(name: string): unknown;
  getParameter(pname: number): unknown;
}

export interface WebglHardwareProbeOptions {
  isSoftwareGpu: () => boolean;
  createContext: () => WebglProbeContext | null;
}

// We avoid passing failIfMajorPerformanceCaveat: true because Linux Mesa,
// Intel, AMD, and dual-GPU laptops frequently trip that flag despite real
// hardware acceleration. Instead we skip WebGL only when main reports software
// GPU mode or WEBGL_debug_renderer_info names a software rasterizer, and we
// never latch a transient context-creation failure as software-only.
export function createWebglHardwareProbe(options: WebglHardwareProbeOptions): () => boolean {
  let cached: "hardware" | "software" | null = null;
  return () => {
    if (options.isSoftwareGpu()) return false;
    if (cached === "hardware") return true;
    if (cached === "software") return false;
    try {
      const gl = options.createContext();
      if (!gl) return false;
      const debugInfo = gl.getExtension("WEBGL_debug_renderer_info") as
        | { UNMASKED_RENDERER_WEBGL: number }
        | null;
      const renderer = debugInfo
        ? String(gl.getParameter(debugInfo.UNMASKED_RENDERER_WEBGL) ?? "")
        : "";
      const loseExt = gl.getExtension("WEBGL_lose_context") as { loseContext?: () => void } | null;
      loseExt?.loseContext?.();
      if (isSoftwareWebglRenderer(renderer)) {
        cached = "software";
        return false;
      }
      cached = "hardware";
      return true;
    } catch {
      return false;
    }
  };
}

export const terminalWebglPool = new WebglLruPool(() => {
  const memoryGb =
    typeof navigator !== "undefined"
      ? (navigator as Navigator & { deviceMemory?: number }).deviceMemory
      : undefined;
  return maxWebglPanesForMemory(memoryGb);
});

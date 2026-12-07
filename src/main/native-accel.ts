import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";

export interface NativeGitStatusEntry {
  path: string;
  oldPath?: string;
  status: string;
  staged: boolean;
  untracked: boolean;
}

export interface NativeGitUntrackedFolder {
  path: string;
  count: number;
}

export interface NativeGitUntrackedNotListed {
  count: number;
  folders: NativeGitUntrackedFolder[];
}

export interface NativeGitStatusParsed {
  branch?: string;
  detached: boolean;
  upstream?: string;
  ahead: number;
  behind: number;
  staged: NativeGitStatusEntry[];
  unstaged: NativeGitStatusEntry[];
  hasConflicts: boolean;
  untrackedNotListed?: NativeGitUntrackedNotListed;
}

export interface NativeUntrackedStat {
  path: string;
  insertions: number;
  binary: boolean;
  skipped?: boolean;
}

export interface NativeProcessInfo {
  pid: number;
  ppid: number;
  sessionId: number;
  processGroupId: number;
  zombie: boolean;
  command: string;
  args: string;
  startTicks: number;
}

export interface NativeTtyProcessInfo {
  pid: number;
  ppid: number;
  pgid: number;
  stat: string;
  startTicks?: number;
}

export interface NativeWalkFilesResult {
  files: string[];
  truncated: boolean;
}

export interface NativeSearchFilesOptions {
  root: string;
  tokens?: string[];
  namePart?: string;
  query?: string;
  fuzzy?: boolean;
  includeHidden?: boolean;
  skippedNames?: string[];
  skippedPrefixes?: string[];
  excludeRel?: string | null;
  maxCandidates?: number;
  maxEntries?: number;
  maxDepth?: number;
  timeoutMs?: number;
  sameFilesystem?: boolean;
}

export interface NativeSearchFilesResult {
  matches: string[];
  truncated: boolean;
}

export interface NativeVtScreenLines {
  lines: string[];
  altScreen: boolean;
}

export interface NativeVtHandle {
  readonly __codaraVtHandle: unique symbol;
}

export interface NativeVtViewportLine {
  text: string;
  wrapped: boolean;
}

export interface NativeVtViewportCell {
  ch: string;
  dim: boolean;
  inverse: boolean;
}

export interface NativeVtIngestResult {
  /** Bitmask: 1=osc, 2=shellMarker, 4=altScreenEnter, 8=altScreenExit, 16=titleChange */
  flags: number;
  /** Extracted OSC payloads when bit 1 is set (empty/undefined on fast path). */
  osc?: string[];
}

export interface NativeTranscriptRepairResult {
  repaired: boolean;
  truncatedBytes: number;
  backupTail?: Buffer;
}

export interface NativeAccel {
  readonly version: number;
  /** Zero-copy porcelain v2 (-z) parser + SIMD ASCII case-insensitive sorter. */
  parsePorcelainV2Fast(stdout: Buffer): NativeGitStatusParsed;
  /** Zero-copy porcelain v2 (-z) parser with bounded untracked folder accounting. */
  parsePorcelainV2LimitedFast?(stdout: Buffer, maxListedUntracked?: number): NativeGitStatusParsed;
  /** Bounded parallel line counter for untracked files using memchr + NUL sniff. */
  countUntrackedLinesFast(
    cwd: string,
    relPaths: string[],
    maxFileBytes: number,
    maxFiles: number,
    maxTotalBytes: number,
  ): NativeUntrackedStat[];
  /** Async libuv-threadpool variant of countUntrackedLinesFast. */
  countUntrackedLinesAsync?(
    cwd: string,
    relPaths: string[],
    maxFileBytes: number,
    maxFiles: number,
    maxTotalBytes: number,
  ): Promise<NativeUntrackedStat[]>;
  /** Case-insensitive path sort (ASCII fast path, UTF-8 aware). */
  sortPathsCaseInsensitiveFast(paths: string[]): string[];
  /** Direct OS process table reader (Linux /proc, macOS libproc/sysctl, Windows Toolhelp32). */
  listProcessesFast(includeCmdline: boolean): NativeProcessInfo[] | null;
  /** Direct OS TTY process list (Linux /proc and macOS libproc; returns null on unsupported OS). */
  listTtyProcessesFast(tty: string): NativeTtyProcessInfo[] | null;
  /** Async bounded-parallel workspace file walker (skips symlinks and ignored dirs). */
  walkWorkspaceFilesAsync?(
    root: string,
    ignoredDirs?: string[],
    maxFiles?: number,
  ): Promise<NativeWalkFilesResult>;
  /** Async bounded-parallel breadth-first file search (substring or fuzzy subsequence). */
  searchFilesFuzzyAsync?(options: NativeSearchFilesOptions): Promise<NativeSearchFilesResult>;
  /** Fast positioned tail repair for arbitrarily large JSONL transcripts. */
  repairJsonlTailFast(filePath: string, maxTailBytes: number): NativeTranscriptRepairResult;
  /** Zero-alloc positioned JSONL repair cut finder matching transcriptRepairCut. */
  transcriptRepairCutFast?(window: Buffer, fileSize: number): number | "keep" | "more" | null;
  /** SIMD memchr-accelerated ANSI escape stripper. */
  stripAnsiFast(input: Buffer | string): string;
  /** Opaque Rust VT100/ANSI screen reducer + flat tail ring buffer. */
  vtCreate(cols: number, rows: number, scrollbackLines: number, tailCapBytes: number): NativeVtHandle;
  vtIngest(handle: NativeVtHandle, chunk: Buffer, detached: boolean): number;
  vtResize(handle: NativeVtHandle, cols: number, rows: number): void;
  vtSetDetached(handle: NativeVtHandle, detached: boolean): void;
  vtTakeDetachedReplay(handle: NativeVtHandle, clearScrollback?: boolean): Buffer;
  vtRenderPlainScreen(handle: NativeVtHandle): string;
  vtReadViewportLines?(handle: NativeVtHandle): NativeVtViewportLine[];
  vtReadViewportCells?(handle: NativeVtHandle): NativeVtViewportCell[][];
  vtCompactScrollback?(
    prefix: string,
    rawChunks: ReadonlyArray<Uint8Array | string>,
    cols: number,
    rows: number,
    maxLines: number,
    maxChars: number,
  ): string;
  vtRenderForDisplay?(
    chunks: ReadonlyArray<Uint8Array | string>,
    cols: number,
    rows: number,
    maxLines: number,
    maxChars: number,
  ): string;
  vtRenderScreenLines?(
    bytes: Uint8Array,
    cols: number,
    rows: number,
    maxLines: number,
  ): NativeVtScreenLines;
  vtReadTail(handle: NativeVtHandle, maxBytes: number): Buffer;
  vtClearTail(handle: NativeVtHandle): void;
  vtDetachedBytes(handle: NativeVtHandle): number;
  vtTailBytes(handle: NativeVtHandle): number;
  vtMemoryBytes(handle: NativeVtHandle): number;
  vtDispose(handle: NativeVtHandle): void;
}

let cachedLoaded = false;
let cachedAddon: NativeAccel | null = null;
let cachedAddonPath: string | null = null;

function nativeFilename(): string {
  return `codara-accel.${process.platform}-${process.arch}.node`;
}

function candidateAddonPaths(req: NodeRequire): string[] {
  const candidates: string[] = [];
  const add = (p: string | undefined | null) => {
    if (p && !candidates.includes(p)) candidates.push(p);
  };
  const envPath = process.env.CODARA_ACCEL_PATH?.trim();
  add(envPath);

  const file = nativeFilename();
  // Resolve via Electron app lazily only inside Electron so standalone Node
  // tests and esbuild harnesses with partial electron stubs never touch node_modules/electron.
  if (process.versions?.electron) {
    const electronId = "electron";
    try {
      const electronMod = req(electronId) as {
        app?: { isPackaged?: boolean; getAppPath?: () => string };
      } | null;
      const appObj = electronMod?.app;
      if (appObj?.isPackaged && typeof process.resourcesPath === "string") {
        add(join(process.resourcesPath, "native", file));
      }
      const appPath = typeof appObj?.getAppPath === "function" ? appObj.getAppPath() : null;
      if (appPath) {
        let current = appPath;
        for (let depth = 0; depth <= 4; depth += 1) {
          add(join(current, "resources", "native", file));
          const parent = dirname(current);
          if (parent === current) break;
          current = parent;
        }
      }
    } catch {
      // Plain Node or stubbed test harness without electron.
    }
  }

  if (typeof process.resourcesPath === "string" && process.resourcesPath) {
    add(join(process.resourcesPath, "native", file));
  }

  // Fallback walk from cwd and __filename for standalone Node tests / benches.
  const starts = new Set<string>();
  try {
    starts.add(process.cwd());
  } catch {
    // Ignore unavailable cwd.
  }
  if (typeof __dirname === "string" && __dirname) {
    starts.add(__dirname);
  }
  for (const start of starts) {
    let current = start;
    for (let depth = 0; depth <= 5; depth += 1) {
      add(join(current, "resources", "native", file));
      const parent = dirname(current);
      if (parent === current) break;
      current = parent;
    }
  }
  return candidates;
}

export function getNativeAccelPath(): string | null {
  getNativeAccel();
  return cachedAddonPath;
}

export function resetNativeAccelCacheForTests(): void {
  cachedLoaded = false;
  cachedAddon = null;
  cachedAddonPath = null;
}

/**
 * Loads the optional Rust N-API accelerator if present and enabled.
 * Set CODARA_ACCEL=0 to force pure-JS fallback; CODARA_ACCEL=1 to require it.
 */
export function getNativeAccel(): NativeAccel | null {
  const mode = process.env.CODARA_ACCEL;
  if (mode === "0") return null;
  if (cachedLoaded) {
    if (mode === "1" && !cachedAddon) {
      throw new Error(`CODARA_ACCEL=1 requested but ${nativeFilename()} could not be loaded`);
    }
    return cachedAddon;
  }

  cachedLoaded = true;
  const req = createRequire(typeof __filename === "string" && __filename ? __filename : process.execPath);
  let lastError: unknown = null;

  for (const candidate of candidateAddonPaths(req)) {
    if (!existsSync(candidate)) continue;
    try {
      const loaded = req(candidate) as Partial<NativeAccel>;
      if (
        loaded &&
        typeof loaded.version === "number" &&
        typeof loaded.parsePorcelainV2Fast === "function" &&
        typeof loaded.vtCreate === "function"
      ) {
        cachedAddon = loaded as NativeAccel;
        cachedAddonPath = candidate;
        return cachedAddon;
      }
    } catch (err) {
      lastError = err;
    }
  }

  if (mode === "1") {
    const detail = lastError instanceof Error ? `: ${lastError.message}` : "";
    throw new Error(`CODARA_ACCEL=1 requested but ${nativeFilename()} failed to load${detail}`);
  }
  return null;
}

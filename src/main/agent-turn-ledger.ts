import * as fs from "node:fs";
import { promises as fsp } from "node:fs";
import * as path from "node:path";
import { writeFileAtomic } from "./fs-atomic";

/**
 * When an agent last worked in a folder, for the worktree idle clock: one
 * time per workspace and folder, kept after its pane closes and, through
 * the file persistAgentTurns names, across restarts. Every answer leans
 * towards "worked recently": a time dropped to make room, or a saved file
 * that could not be read, raises the floor every answer is at least.
 */
export const AGENT_TURNS_MAX = 2000;
// Longer than the longest idle span anyone asks about (365 days), so an
// entry that ages out never changes an answer.
export const AGENT_TURNS_MAX_AGE_MS = 400 * 24 * 60 * 60_000;
// A stamp inside a turn is written at most this often; a turn's start and
// end are written at once.
export const AGENT_TURNS_SAVE_EVERY_MS = 60_000;

type Entry = { at: number; workspaceId: string; cwd: string | null };

const entries = new Map<string, Entry>();
let floor = 0;
let file: string | null = null;
let dirEnsured: string | null = null;
let savedAt = 0;
let unsaved = false;
let oldestEntryAt = Infinity;
let asyncWrites = false;
let writeGeneration = 0;
let writeChain: Promise<void> = Promise.resolve();

/**
 * An agent of `workspaceId` worked at `at` in each of `cwds` (none known:
 * the workspace alone). `edge` (a turn's start or end) is written now.
 */
export function noteAgentTurn(workspaceId: string, cwds: readonly string[], at: number, edge: boolean): void {
  for (const cwd of cwds.length ? cwds : [null]) {
    const key = `${workspaceId}\u0000${cwd ?? ""}`;
    const before = entries.get(key);
    if (before && before.at >= at) continue;
    entries.set(key, { at, workspaceId, cwd });
    if (at < oldestEntryAt) oldestEntryAt = at;
    unsaved = true;
    writeGeneration += 1;
  }
  if (!unsaved) return;
  trim(at);
  if (edge || at - savedAt >= AGENT_TURNS_SAVE_EVERY_MS) scheduleSave(at);
}

function trim(now: number): void {
  if (entries.size === 0) {
    oldestEntryAt = Infinity;
    return;
  }
  if (now - oldestEntryAt > AGENT_TURNS_MAX_AGE_MS) {
    let nextOldest = Infinity;
    for (const [key, entry] of entries) {
      if (now - entry.at > AGENT_TURNS_MAX_AGE_MS) {
        entries.delete(key);
      } else if (entry.at < nextOldest) {
        nextOldest = entry.at;
      }
    }
    oldestEntryAt = nextOldest;
  }
  if (entries.size <= AGENT_TURNS_MAX) return;
  // The oldest go first, and the newest of them becomes the floor: the
  // folder it named may have worked as late as that.
  const sorted = [...entries].sort((a, b) => a[1].at - b[1].at);
  const dropCount = entries.size - AGENT_TURNS_MAX;
  for (let i = 0; i < dropCount; i += 1) {
    const [key, entry] = sorted[i];
    entries.delete(key);
    floor = Math.max(floor, entry.at);
  }
  oldestEntryAt = sorted[dropCount]?.[1].at ?? Infinity;
}

function serializePayload(): string {
  return JSON.stringify({ version: 1, floor, entries: [...entries.values()] });
}

function saveSync(now: number): void {
  if (!file) return;
  const temp = `${file}.${process.pid}.tmp`;
  // A failed save is tried again at the next edge or a minute on, not at
  // every stamp.
  savedAt = now;
  // Advance generation so any queued async write does not overwrite a newer sync flush.
  writeGeneration += 1;
  const dir = path.dirname(file);
  try {
    if (dirEnsured !== dir) {
      fs.mkdirSync(dir, { recursive: true });
      dirEnsured = dir;
    }
    fs.writeFileSync(temp, serializePayload(), { mode: 0o600 });
    fs.renameSync(temp, file);
    unsaved = false;
  } catch (err) {
    dirEnsured = null;
    console.warn("[agent-turn-ledger] could not save the agent turn times:", err);
    fs.rmSync(temp, { force: true });
  }
}

function saveAsync(now: number): void {
  const target = file;
  if (!target) return;
  savedAt = now;
  const gen = writeGeneration;
  const payload = serializePayload();
  const dir = path.dirname(target);
  const next = writeChain.then(async () => {
    if (file !== target || gen < writeGeneration) return;
    try {
      if (dirEnsured !== dir) {
        await fsp.mkdir(dir, { recursive: true });
        dirEnsured = dir;
      }
      if (file !== target || gen < writeGeneration) return;
      await writeFileAtomic(target, payload, { mode: 0o600 });
      if (file === target && gen === writeGeneration) {
        unsaved = false;
      }
    } catch (err) {
      dirEnsured = null;
      console.warn("[agent-turn-ledger] could not save the agent turn times:", err);
    }
  });
  writeChain = next.catch(() => undefined);
}

function scheduleSave(now: number): void {
  if (asyncWrites) saveAsync(now);
  else saveSync(now);
}

function mergeLoadedRaw(raw: string, now: number): boolean {
  let parsed: unknown = null;
  try {
    parsed = JSON.parse(raw);
  } catch {
    parsed = null;
  }
  const saved = parsed && typeof parsed === "object" ? (parsed as { floor?: unknown; entries?: unknown }) : null;
  if (!saved || !Array.isArray(saved.entries)) return false;
  const savedFloor = Number(saved.floor);
  if (Number.isFinite(savedFloor) && savedFloor > 0) floor = Math.max(floor, Math.min(savedFloor, now));
  for (const item of saved.entries) {
    const entry = item as Partial<Entry> | null;
    const at = Number(entry?.at);
    if (!entry || !Number.isFinite(at) || at <= 0 || typeof entry.workspaceId !== "string") continue;
    const cwd = typeof entry.cwd === "string" && entry.cwd ? entry.cwd : null;
    const key = `${entry.workspaceId}\u0000${cwd ?? ""}`;
    const current = entries.get(key);
    const clamped = Math.min(at, now);
    if (!current || current.at < at) {
      entries.set(key, { at: clamped, workspaceId: entry.workspaceId, cwd });
      if (clamped < oldestEntryAt) oldestEntryAt = clamped;
    }
  }
  trim(now);
  return true;
}

/**
 * Keeps the times in `target` across restarts: reads what is there now
 * (newer times win) and writes each turn's start and end as they happen. A
 * file that is there but cannot be read raises the floor to when it was
 * last written. No file yet (the first run of a build that keeps them): what
 * agents did before is not known, so the floor is now, saved at once so a
 * later start reads it back instead of starting over.
 */
export function persistAgentTurns(target: string, now = Date.now(), options?: { asyncWrites?: boolean }): void {
  file = target;
  asyncWrites = options?.asyncWrites === true;
  let raw: string;
  try {
    raw = fs.readFileSync(target, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") return lost(target, now);
    floor = Math.max(floor, now);
    unsaved = true;
    writeGeneration += 1;
    scheduleSave(now);
    return;
  }
  if (!mergeLoadedRaw(raw, now)) return lost(target, now);
}

/**
 * Async startup variant used on the main process so loading agent-turns.json
 * and subsequent runtime saves never block the event loop.
 */
export async function persistAgentTurnsAsync(target: string, now = Date.now()): Promise<void> {
  file = target;
  asyncWrites = true;
  let raw: string;
  try {
    raw = await fsp.readFile(target, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
      await lostAsync(target, now);
      return;
    }
    floor = Math.max(floor, now);
    unsaved = true;
    writeGeneration += 1;
    saveAsync(now);
    return;
  }
  if (!mergeLoadedRaw(raw, now)) await lostAsync(target, now);
}

function lost(target: string, now: number): void {
  let at = now;
  try {
    at = Math.min(now, fs.statSync(target).mtimeMs);
  } catch {
    // Unreadable to stat too: as late as now.
  }
  floor = Math.max(floor, at);
  console.warn("[agent-turn-ledger] the saved agent turn times could not be read; nothing reads idle before", new Date(at).toISOString());
}

async function lostAsync(target: string, now: number): Promise<void> {
  let at = now;
  try {
    at = Math.min(now, (await fsp.stat(target)).mtimeMs);
  } catch {
    // Unreadable to stat too: as late as now.
  }
  floor = Math.max(floor, at);
  console.warn("[agent-turn-ledger] the saved agent turn times could not be read; nothing reads idle before", new Date(at).toISOString());
}

/** Writes what a turn in progress stamped since the last write (at quit). */
export function flushAgentTurns(): void {
  if (unsaved) saveSync(Date.now());
}

/**
 * When an agent `include` takes (by its workspace and the folder it worked
 * in, null when not known) last worked; never before the floor; null when
 * none did and there is no floor.
 */
export function lastAgentTurnAt(include: (workspaceId: string, cwd: string | null) => boolean): number | null {
  let latest = floor > 0 ? floor : null;
  for (const entry of entries.values()) {
    if ((latest === null || entry.at > latest) && include(entry.workspaceId, entry.cwd)) latest = entry.at;
  }
  return latest;
}

// Tests only: forget every time, the floor and the file.
export function __resetAgentTurnsForTests(): void {
  entries.clear();
  floor = 0;
  file = null;
  dirEnsured = null;
  savedAt = 0;
  unsaved = false;
  oldestEntryAt = Infinity;
  asyncWrites = false;
  writeGeneration += 1;
  writeChain = Promise.resolve();
}

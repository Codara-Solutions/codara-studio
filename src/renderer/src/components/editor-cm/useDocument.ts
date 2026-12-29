import { useCallback, useEffect, useRef, useState } from "react";
import type { FsReadResult, TextEncoding } from "@shared/types";

// Document state mirrors the discriminated read result: text/binary/toolarge
// are first-class so the editor can render a banner instead of opening with
// garbage. `error` covers IPC + filesystem failures.
export type DocumentState =
  | { status: "loading" }
  // readOnly: the text cannot be written back as it was (TextEncoding "damaged").
  | { status: "ready"; content: string; size: number; readOnly?: boolean }
  | { status: "binary"; size: number }
  | { status: "toolarge"; size: number; limit: number }
  | { status: "error"; message: string };

interface Options {
  path: string;
  onDirtyChange?: (path: string, dirty: boolean) => void;
  // Live autosave preferences, read at schedule time (not captured) so a
  // Settings toggle applies to already-open tabs without remounting them.
  getAutosavePrefs?: () => { enabled: boolean; delayMs: number };
  // Fired after a successful AUTOSAVE write (manual saves notify at the
  // keymap call sites). Lets the workbench refresh git state promptly.
  onAutosaved?: (path: string) => void;
  // True for files rendered by a visual previewer (image/pdf/media): the
  // text-read IPC round-trip is skipped entirely and `doc` stays "loading",
  // which no preview-only render branch ever consults.
  skip?: boolean;
  // Table and source editors share the live buffer instead of a load snapshot.
  syncContent?: boolean;
}

export type DiskConflictKind = "modified" | "deleted";

export interface UseDocumentResult {
  doc: DocumentState;
  dirty: boolean;
  // The file changed (or went away) on disk since load. Nothing is written
  // until the user reloads or force-saves.
  conflict: DiskConflictKind | null;
  onChange: (next: string) => void;
  // True once the text is on disk. False: another version is there, and
  // `conflict` asks which to keep; only `force` writes over it.
  save: (force?: boolean) => Promise<boolean>;
  reload: (force?: boolean) => boolean;
  // Fire a pending autosave debounce immediately (window blur / tab switch).
  flush: () => void;
  // Take what is on disk if it changed there, in place; with unsaved edits,
  // raise `conflict` instead.
  checkDisk: () => Promise<void>;
}

// useDocument — reads `path` once on mount (and on path change), tracks the
// saved buffer vs in-flight content, and exposes save/reload primitives.
// The save call goes through `fs:writeText` (which now does an atomic write
// in the main process). Dirty flag is bubbled up to the workbench so tabs
// can show the unsaved-modification dot.
//
// Autosave: when enabled via preferences, edits schedule a debounced write
// that passes the mtime captured at load/last-save. The main process refuses
// the write if the disk copy changed underneath us (agent edit, git op,
// checkpoint restore) — that flips `conflict` on and autosave stays paused
// for this document until reload(force) or save(force) resolves it.
export function useDocument({
  path,
  onDirtyChange,
  getAutosavePrefs,
  onAutosaved,
  skip = false,
  syncContent = false,
}: Options): UseDocumentResult {
  const [doc, setDoc] = useState<DocumentState>({ status: "loading" });
  const [dirty, setDirty] = useState(false);
  const [conflict, setConflict] = useState<DiskConflictKind | null>(null);
  const [reloadCounter, setReloadCounter] = useState(0);

  const savedRef = useRef<string>("");
  const bufferRef = useRef<string>("");
  const dirtyRef = useRef(false);
  const conflictRef = useRef<DiskConflictKind | null>(null);
  const docStatusRef = useRef<DocumentState["status"]>("loading");
  // mtime of the disk copy the buffer was loaded from / last written to.
  // This is what autosave sends as expectedMtimeMs.
  const mtimeRef = useRef<number | null>(null);
  const encodingRef = useRef<TextEncoding | undefined>(undefined);
  const savingRef = useRef(false);
  const inFlightRef = useRef<Promise<unknown> | null>(null);
  const pathRef = useRef(path);
  pathRef.current = path;
  const autosaveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    dirtyRef.current = dirty;
  }, [dirty]);
  useEffect(() => {
    docStatusRef.current = doc.status;
  }, [doc.status]);

  const onDirtyChangeRef = useRef(onDirtyChange);
  useEffect(() => {
    onDirtyChangeRef.current = onDirtyChange;
  }, [onDirtyChange]);
  const getAutosavePrefsRef = useRef(getAutosavePrefs);
  useEffect(() => {
    getAutosavePrefsRef.current = getAutosavePrefs;
  }, [getAutosavePrefs]);
  const onAutosavedRef = useRef(onAutosaved);
  useEffect(() => {
    onAutosavedRef.current = onAutosaved;
  }, [onAutosaved]);
  // Bubble dirty transitions to the parent. Use both `dirty` and `path` so
  // the parent always knows which file the flip applies to.
  useEffect(() => {
    onDirtyChangeRef.current?.(path, dirty);
  }, [dirty, path]);

  const clearAutosaveTimer = useCallback(() => {
    if (autosaveTimerRef.current !== null) {
      clearTimeout(autosaveTimerRef.current);
      autosaveTimerRef.current = null;
    }
  }, []);

  const setConflictState = useCallback((value: DiskConflictKind | null) => {
    conflictRef.current = value;
    setConflict(value);
  }, []);

  // Load on path change or explicit reload.
  useEffect(() => {
    let cancelled = false;
    setDoc({ status: "loading" });
    setDirty(false);
    setConflictState(null);
    savedRef.current = "";
    bufferRef.current = "";
    mtimeRef.current = null;
    encodingRef.current = undefined;
    if (skip) return;

    void window.spark.fs
      .readEx(path)
      .then((res: FsReadResult) => {
        if (cancelled) return;
        if (res.kind === "text") {
          savedRef.current = res.content;
          bufferRef.current = res.content;
          mtimeRef.current = res.mtimeMs;
          encodingRef.current = res.encoding;
          setDoc({ status: "ready", content: res.content, size: res.size, readOnly: res.encoding === "damaged" });
        } else if (res.kind === "binary") {
          setDoc({ status: "binary", size: res.size });
        } else if (res.kind === "toolarge") {
          setDoc({ status: "toolarge", size: res.size, limit: res.limit });
        }
      })
      .catch((e: unknown) => {
        if (!cancelled) setDoc({ status: "error", message: (e as Error)?.message ?? String(e) });
      });

    return () => {
      cancelled = true;
      // Covers both tab dispose (unmount) and rename-mid-debounce (path
      // change re-runs this effect): a pending autosave for the old path
      // must never fire against the new one.
      clearAutosaveTimer();
    };
  }, [path, reloadCounter, skip, clearAutosaveTimer, setConflictState]);

  // Re-read the file from disk. No-op (silent) if the buffer is dirty —
  // callers shouldn't clobber unsaved user edits — unless `force` is set
  // (the conflict strip's "Reload from disk" explicitly discards the buffer).
  const reload = useCallback(
    (force = false): boolean => {
      if (dirtyRef.current && !force) return false;
      clearAutosaveTimer();
      setConflictState(null);
      setReloadCounter((n) => n + 1);
      return true;
    },
    [clearAutosaveTimer, setConflictState],
  );

  const checkDisk = useCallback(async () => {
    const seen = mtimeRef.current;
    if (seen === null || savingRef.current || conflictRef.current) return;
    try {
      if ((await window.spark.fs.statFile(path)).mtimeMs === seen) return;
      const res = await window.spark.fs.readEx(path);
      // A save, an edit or another file may have come in between.
      if (res.kind !== "text" || mtimeRef.current !== seen || savingRef.current) return;
      if (res.content === savedRef.current) {
        mtimeRef.current = res.mtimeMs;
      } else if (dirtyRef.current) {
        clearAutosaveTimer();
        setConflictState("modified");
      } else {
        savedRef.current = res.content;
        bufferRef.current = res.content;
        mtimeRef.current = res.mtimeMs;
        encodingRef.current = res.encoding;
        setDoc({ status: "ready", content: res.content, size: res.size, readOnly: res.encoding === "damaged" });
      }
    } catch {
      // Deleted or out of reach: the text stays, and a save says what is wrong.
    }
  }, [path, clearAutosaveTimer, setConflictState]);

  // Every write of this document: one at a time, against the disk copy the
  // text came from.
  const write = useCallback(async (force: boolean): Promise<DiskConflictKind | null> => {
    const content = bufferRef.current;
    const put = (expected: number | null) => window.spark.fs.writeText(path, content, {
      ...(expected !== null ? { expectedMtimeMs: expected } : {}),
      encoding: encodingRef.current,
    });
    savingRef.current = true;
    const work = (async () => {
      const result = await put(force ? null : mtimeRef.current);
      if (result.kind === "ok" || result.reason === "deleted") return result;
      // Touched, with the same text in it: nothing to ask about.
      const disk = await window.spark.fs.readEx(path);
      const same = disk.kind === "text" && pathRef.current === path && disk.content === savedRef.current;
      return same ? put(disk.mtimeMs) : result;
    })();
    inFlightRef.current = work;
    try {
      const result = await work;
      if (result.kind === "conflict") return result.reason;
      // The tab may show another file by now.
      if (pathRef.current !== path) return null;
      savedRef.current = content;
      mtimeRef.current = result.mtimeMs;
      encodingRef.current = result.encoding;
      dirtyRef.current = bufferRef.current !== content;
      setDirty(dirtyRef.current);
      return null;
    } finally {
      if (inFlightRef.current === work) {
        inFlightRef.current = null;
        savingRef.current = false;
      }
    }
  }, [path]);

  const attemptAutosave = useCallback(async () => {
    autosaveTimerRef.current = null;
    while (inFlightRef.current) await inFlightRef.current.catch(() => undefined);
    if (pathRef.current !== path || !dirtyRef.current || docStatusRef.current !== "ready" || conflictRef.current) return;
    try {
      const found = await write(false);
      if (pathRef.current !== path) return;
      if (found) setConflictState(found);
      else onAutosavedRef.current?.(path);
    } catch {
      // Transient IO/IPC failure — stay dirty; the next keystroke reschedules
      // and a manual save can always force the issue.
    }
  }, [path, write, setConflictState]);

  const scheduleAutosave = useCallback(() => {
    const prefs = getAutosavePrefsRef.current?.();
    if (!prefs?.enabled || conflictRef.current) return;
    clearAutosaveTimer();
    autosaveTimerRef.current = setTimeout(() => {
      void attemptAutosave();
    }, Math.max(0, prefs.delayMs));
  }, [attemptAutosave, clearAutosaveTimer]);

  const flush = useCallback(() => {
    if (autosaveTimerRef.current !== null) {
      clearAutosaveTimer();
      void attemptAutosave();
    }
  }, [attemptAutosave, clearAutosaveTimer]);

  const onChange = useCallback(
    (next: string) => {
      if (encodingRef.current === "damaged") return;
      bufferRef.current = next;
      if (syncContent) {
        setDoc((current) => current.status === "ready" ? { ...current, content: next } : current);
      }
      const isDirty = next !== savedRef.current;
      dirtyRef.current = isDirty;
      setDirty(isDirty);
      if (isDirty) {
        scheduleAutosave();
      } else {
        // Undo back to the saved content — a pending stale write must not fire.
        clearAutosaveTimer();
      }
    },
    [scheduleAutosave, clearAutosaveTimer, syncContent],
  );

  const save = useCallback(async (force = false): Promise<boolean> => {
    clearAutosaveTimer();
    while (inFlightRef.current) await inFlightRef.current.catch(() => undefined);
    if (pathRef.current !== path) return false;
    if (!dirtyRef.current && !conflictRef.current) return true;
    if (conflictRef.current && !force) return false;
    let found = await write(force);
    // Saving a file that went away puts it back: there is nothing to write over.
    if (found === "deleted" && pathRef.current === path) found = await write(true);
    if (pathRef.current === path) setConflictState(found);
    return found === null;
  }, [path, write, clearAutosaveTimer, setConflictState]);

  return { doc, dirty, conflict, onChange, save, reload, flush, checkDisk };
}

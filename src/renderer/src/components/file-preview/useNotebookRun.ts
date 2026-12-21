import { useEffect, useRef, useState } from "react";
import { FS_READ_TEXT_LIMIT_BYTES } from "@shared/types";
import { isRemotePath } from "@shared/remote";
import { unwrapIpcError } from "../../lib/ipc-error";
import { lines, parseBook, setOutputs, type Book } from "./jupyter";

export function useNotebookRun(path: string, text: string, book: Book | null, onChange: (text: string) => void,
  fail: (message: string) => void) {
  const [busy, setBusy] = useState<number | null>(null);
  const [started, setStarted] = useState(false);
  const [session] = useState(() => crypto.randomUUID());
  const current = useRef(text);
  const rendered = useRef(text);
  // A render can still carry the text from before the cell draft a run started from.
  if (rendered.current !== text) current.current = rendered.current = text;
  const job = useRef<symbol>();
  const timings = useRef(new Map<number, { count: number; elapsed: number; failed: boolean; code: string }>());
  const python = !book?.language || /^python[\d.]*$/i.test(book.language);
  const reason = !python ? "Only Python cells can run here" : isRemotePath(path) ? "Open a local file to run cells"
    : !window.spark.notebook ? "Restart Studio to load Python support" : "";

  useEffect(() => () => {
    job.current = undefined;
    void window.spark.notebook?.stop({ path, session }).catch(() => {});
  }, [path, session]);

  async function stop() {
    job.current = undefined;
    try {
      await window.spark.notebook.stop({ path, session });
      setStarted(false);
    } catch (error) {
      fail(unwrapIpcError(error));
    } finally {
      setBusy(null);
    }
  }

  function timing(index: number) {
    const time = timings.current.get(index);
    const cell = book?.cells[index];
    return cell && time && cell.execution_count === time.count && lines(cell.source) === time.code ? time : undefined;
  }

  async function run(only?: number, from = text) {
    const cells = from === text ? book : parseBook(from);
    if (job.current || !cells || reason) return false;
    const token = job.current = Symbol();
    fail("");
    // A cell draft can already be in the buffer before React renders it.
    current.current = from;
    let next = from;
    try {
      for (const [index, cell] of cells.cells.entries()) {
        if (cell.cell_type !== "code" || (only != null && only !== index)) continue;
        const code = lines(cell.source)!;
        if (!code.trim()) continue;
        setBusy(index);
        const result = await window.spark.notebook.run({ path, session, code });
        if (job.current !== token) return false;
        setStarted(true);
        if (current.current !== next) throw new Error("The notebook changed. Run again to update its outputs.");
        next = setOutputs(next, index, result.outputs, result.executionCount);
        if (new TextEncoder().encode(next).length > FS_READ_TEXT_LIMIT_BYTES) {
          throw new Error("The output would make this file too large to reopen. Clear earlier outputs first.");
        }
        if (result.elapsedMs != null) {
          timings.current.set(index, { count: result.executionCount, elapsed: result.elapsedMs, failed: result.failed, code });
        }
        current.current = next;
        onChange(next);
        if (result.failed) return false;
      }
      return next;
    } catch (error) {
      if (job.current === token) fail(unwrapIpcError(error));
      return false;
    } finally {
      if (job.current === token) {
        job.current = undefined;
        setBusy(null);
      }
    }
  }

  return { busy, started, stop, run, reason, timing, clearTimes: () => timings.current.clear() };
}

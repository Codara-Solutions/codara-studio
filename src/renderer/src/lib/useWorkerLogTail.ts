import { useEffect, useRef, useState } from "react";
import { describeWorkerLogFailure } from "../components/automations/worker-log-tail";

export interface WorkerLogTailOptions {
  /** Absolute path to the worker or steps log. Empty/undefined keeps content blank. */
  logPath: string | null | undefined;
  /** Whether to keep polling every `intervalMs` while the window is visible. */
  poll: boolean;
  /** Tail byte window passed to fs.readTextTail. Defaults to 80_000. */
  maxBytes?: number;
  /** Poll interval in milliseconds. Defaults to 1000. */
  intervalMs?: number;
  /** Clear displayed content immediately when `logPath` switches to a different file. */
  resetOnPathChange?: boolean;
  /** Surface non-ENOENT failures via `failure`. Defaults to true. */
  reportFailure?: boolean;
}

export interface WorkerLogTailResult {
  content: string;
  failure: string | null;
}

// Shared visibility-gated, in-flight-guarded tail poller for worker and steps
// logs. Replaces duplicated 1 Hz fs.readTextTail loops across automations views.
export function useWorkerLogTail({
  logPath,
  poll,
  maxBytes = 80_000,
  intervalMs = 1000,
  resetOnPathChange = false,
  reportFailure = true,
}: WorkerLogTailOptions): WorkerLogTailResult {
  const [content, setContent] = useState("");
  const [failure, setFailure] = useState<string | null>(null);
  const prevPathRef = useRef<string | null | undefined>(logPath);

  useEffect(() => {
    if (resetOnPathChange && prevPathRef.current !== logPath) {
      setContent("");
      setFailure(null);
    }
    prevPathRef.current = logPath;

    if (!logPath) {
      if (resetOnPathChange) {
        setContent("");
        setFailure(null);
      }
      return;
    }

    let disposed = false;
    let inFlight = false;

    const refresh = async (): Promise<void> => {
      if (inFlight || disposed) return;
      inFlight = true;
      try {
        const file = await window.spark.fs.readTextTail(logPath, maxBytes);
        if (disposed) return;
        setContent((prev) => (prev === file.content ? prev : file.content));
        setFailure((prev) => (prev === null ? prev : null));
      } catch (err) {
        if (disposed || !reportFailure) return;
        const described = describeWorkerLogFailure(err);
        if (described) {
          setFailure((prev) => (prev === described ? prev : described));
        }
      } finally {
        inFlight = false;
      }
    };

    void refresh();
    if (!poll) {
      return () => {
        disposed = true;
      };
    }

    const tick = (): void => {
      if (typeof document === "undefined" || document.visibilityState === "visible") {
        void refresh();
      }
    };
    const timer = window.setInterval(tick, intervalMs);
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", tick);
    }
    return () => {
      disposed = true;
      window.clearInterval(timer);
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", tick);
      }
    };
  }, [logPath, poll, maxBytes, intervalMs, resetOnPathChange, reportFailure]);

  return { content, failure };
}

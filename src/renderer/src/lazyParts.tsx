import React, { lazy, useState, type ComponentType } from "react";

// Parts of the workbench that load on first use instead of at start. Each
// part's chunk is fetched once, and React.lazy, the idle preload and the
// shortcuts that must wait for a part all share that one request.

/** A chunk that failed to load (a file missing after an update, a read error). */
export class LazyChunkError extends Error {
  /** Set by the part that failed: its next render asks for the chunk again. */
  reset: () => void = () => undefined;

  constructor(part: string, cause: unknown) {
    super(`${part} did not load: ${cause instanceof Error ? cause.message : String(cause)}`);
    this.name = "LazyChunkError";
  }
}

export interface LazyPart<P> {
  Component: ComponentType<P>;
  preload: () => Promise<unknown>;
}

export function lazyPart<P extends object>(
  name: string,
  load: () => Promise<{ default: ComponentType<P> }>,
): LazyPart<P> {
  let pending: Promise<{ default: ComponentType<P> }> | null = null;
  const preload = () =>
    (pending ??= load().catch((cause: unknown) => {
      pending = null;
      throw new LazyChunkError(name, cause);
    }));
  // React.lazy keeps a rejection forever, so LazyPartBoundary's retry swaps
  // in a fresh lazy component, whose render asks for the chunk again.
  const fresh = () =>
    lazy(() =>
      preload().catch((error: unknown) => {
        if (error instanceof LazyChunkError) {
          error.reset = () => {
            current = fresh();
          };
        }
        throw error;
      }),
    );
  let current = fresh();
  function Component(props: P) {
    const Current = current as unknown as ComponentType<P>;
    return <Current {...props} />;
  }
  Component.displayName = `Lazy(${name})`;
  return { Component, preload };
}

/** True from the first render where `on` is true, for good: a part that has opened stays mounted. */
export function useLatch(on: boolean): boolean {
  const [latched, setLatched] = useState(on);
  if (on && !latched) setLatched(true);
  return latched || on;
}

type IdleScheduler = (run: () => void) => () => void;

const onIdle: IdleScheduler = (run) => {
  if (typeof window.requestIdleCallback === "function") {
    const handle = window.requestIdleCallback(run, { timeout: 5_000 });
    return () => window.cancelIdleCallback(handle);
  }
  const timer = window.setTimeout(run, 1_000);
  return () => window.clearTimeout(timer);
};

/**
 * Loads the chunks one per idle period, in order, so the first open of a
 * part, and a shortcut that needs it, do not wait on a file read. Returns a
 * cancel function.
 */
export function preloadWhenIdle(preloads: Array<() => Promise<unknown>>, schedule: IdleScheduler = onIdle): () => void {
  let cancelled = false;
  let cancelNext: () => void = () => undefined;
  const next = (index: number) => {
    if (cancelled || index >= preloads.length) return;
    cancelNext = schedule(() => {
      if (cancelled) return;
      void preloads[index]()
        .catch(() => undefined)
        .then(() => next(index + 1));
    });
  };
  next(0);
  return () => {
    cancelled = true;
    cancelNext();
  };
}

interface BoundaryState {
  error: Error | null;
}

/**
 * Catches a lazy part whose chunk failed to load and offers a retry, so the
 * rest of the window stays usable. Any other error goes on to the app's
 * ErrorBoundary as before. A `hidden` boundary (a part of a workspace that
 * is not shown) draws nothing in place of the retry.
 */
export class LazyPartBoundary extends React.Component<{ children: React.ReactNode; hidden?: boolean }, BoundaryState> {
  state: BoundaryState = { error: null };

  static getDerivedStateFromError(error: Error): BoundaryState {
    return { error };
  }

  componentDidCatch(error: Error): void {
    if (error instanceof LazyChunkError) console.error(`[lazy-part] ${error.message}`);
  }

  private retry = (): void => {
    if (this.state.error instanceof LazyChunkError) this.state.error.reset();
    this.setState({ error: null });
  };

  render(): React.ReactNode {
    const { error } = this.state;
    if (!error) return this.props.children;
    if (!(error instanceof LazyChunkError)) throw error;
    if (this.props.hidden) return null;
    return (
      <div
        role="alert"
        data-lazy-part-error
        style={{
          margin: 16,
          padding: "12px 14px",
          border: "1px solid var(--rule-soft, #2a2a30)",
          borderRadius: "var(--radius-control, 7px)",
          background: "var(--panel, #141416)",
          color: "var(--ink, #e5e5e5)",
          fontSize: 13,
          display: "flex",
          alignItems: "center",
          gap: 12,
        }}
      >
        <span style={{ flex: 1 }}>This part of Codara did not load.</span>
        <button type="button" className="spark-btn" onClick={this.retry}>
          Retry
        </button>
      </div>
    );
  }
}

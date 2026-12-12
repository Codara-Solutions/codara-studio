// Works around a leak in @xterm/xterm 5: CoreBrowserService builds its
// ScreenDprMonitor without registering it on its Disposable store, so
// Terminal.dispose() leaves the monitor's window resize and matchMedia
// listeners attached for the life of the window. xterm 6 registers the
// monitor itself; delete this file once the app is on @xterm/xterm 6 or later.
interface XtermInternalDisposable {
  dispose?: () => void;
}

export interface DisposableXterm {
  dispose: () => void;
  _core?: {
    _coreBrowserService?: {
      _screenDprMonitor?: XtermInternalDisposable;
    };
  };
}

export function disposeTerminalInstance(term: DisposableXterm | null | undefined): void {
  if (!term) return;
  try {
    term._core?._coreBrowserService?._screenDprMonitor?.dispose?.();
  } catch {
    /* private xterm internals may move across versions */
  }
  try {
    term.dispose();
  } catch {
    /* ignore */
  }
}

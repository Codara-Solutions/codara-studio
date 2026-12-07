// Work around an upstream @xterm/xterm leak in CoreBrowserService: its
// ScreenDprMonitor attaches window.resize and matchMedia listeners but is
// never registered on CoreBrowserService's Disposable store, so
// Terminal.dispose() leaves both listeners pinned for the life of the window.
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

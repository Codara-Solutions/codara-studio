// The window-level composer events (spark:focus-composer, the model and
// effort pickers) are heard only by a visible ChatComposer, and ChatComposer
// lives in the ChatStack chunk, which loads on first use. A shortcut pressed
// before that chunk has loaded and a composer has mounted would broadcast to
// no one, and the keys typed next would go to the terminal. So the shortcut
// waits for a listening composer first.

let listening = 0;
let waiters: Array<() => void> = [];

/** A visible composer attached its window listeners; call the result when it detaches them. */
export function composerListenerMounted(): () => void {
  listening += 1;
  const ready = waiters;
  waiters = [];
  for (const resolve of ready) resolve();
  let released = false;
  return () => {
    if (released) return;
    released = true;
    listening -= 1;
  };
}

/** Resolves once a visible composer listens, or after `timeoutMs` (the event is then sent anyway). */
export function whenComposerListening(timeoutMs = 10_000): Promise<void> {
  if (listening > 0) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      waiters = waiters.filter((waiter) => waiter !== done);
      resolve();
    }, timeoutMs);
    waiters.push(done);
  });
}

/**
 * Sends a composer event once the chat chunk has loaded and a composer
 * listens, on the frame after that, as the shortcuts always did, so the chat
 * tab they just focused has rendered.
 */
export function sendToComposer(eventName: string, loadChat: () => Promise<unknown>): Promise<void> {
  return loadChat()
    .then(() => whenComposerListening())
    .then(
      () =>
        new Promise<void>((resolve) => {
          window.requestAnimationFrame(() => {
            window.dispatchEvent(new CustomEvent(eventName));
            resolve();
          });
        }),
      // The chunk did not load: the chat shows its retry instead, and nothing listens.
      () => undefined,
    );
}

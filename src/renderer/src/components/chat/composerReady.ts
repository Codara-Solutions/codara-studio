// The window-level composer events (spark:focus-composer, the model and
// effort pickers) are heard only by a visible ChatComposer, and ChatComposer
// lives in the ChatStack chunk, which loads on first use. A shortcut pressed
// before that chunk has loaded and a composer has mounted would broadcast to
// no one, and the keys typed next would go to the terminal. So a shortcut
// that no composer heard is sent again once one listens.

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

/** Resolves true once a visible composer listens, or false after `timeoutMs`. */
export function whenComposerListening(timeoutMs = 10_000): Promise<boolean> {
  if (listening > 0) return Promise.resolve(true);
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      resolve(true);
    };
    const timer = setTimeout(() => {
      waiters = waiters.filter((waiter) => waiter !== done);
      resolve(false);
    }, timeoutMs);
    waiters.push(done);
  });
}

function sendOnNextFrame(eventName: string): Promise<boolean> {
  return new Promise((resolve) => {
    window.requestAnimationFrame(() => {
      const heard = listening > 0;
      window.dispatchEvent(new CustomEvent(eventName));
      resolve(heard);
    });
  });
}

/**
 * Sends a composer event on the next frame, as the shortcuts always did, so
 * the chat tab they just focused has rendered. Listeners outside the chat
 * chunk need that first send: the chat surface memory (tabs/chatSurfaces.ts)
 * leaves a remembered worker grid or Runs view on spark:focus-composer, and
 * until it does the chat stays hidden and no composer mounts. When no
 * composer heard it, the event is sent once more after the chat chunk has
 * loaded and a composer listens.
 */
export function sendToComposer(eventName: string, loadChat: () => Promise<unknown>): Promise<void> {
  return sendOnNextFrame(eventName).then((heard) => {
    if (heard) return undefined;
    return loadChat()
      .then(() => whenComposerListening())
      .then(
        (ready) => (ready ? sendOnNextFrame(eventName).then(() => undefined) : undefined),
        // The chunk did not load: the chat shows its retry instead, and nothing listens.
        () => undefined,
      );
  });
}

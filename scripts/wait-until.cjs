"use strict";

// Waits for a state instead of a time: a loaded machine takes longer, never
// fails. The limit only ends a wait for something that is not coming.
async function waitUntil(condition, what, limitMs = 30_000) {
  const end = Date.now() + limitMs;
  for (;;) {
    const value = await condition();
    if (value) return value;
    if (Date.now() > end) throw new Error(`still waiting after ${limitMs / 1000} s: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

module.exports = { waitUntil };

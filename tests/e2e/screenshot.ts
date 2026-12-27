import type { Locator, Page, PageScreenshotOptions } from "@playwright/test";

// Chromium refuses a capture until the window has painted its first frame,
// although the page's controls are already there to assert on. The refusal
// comes back as this protocol error and ends with that first frame, normally
// well within a second of the window opening.
const NO_FRAME_YET = "Protocol error (Page.captureScreenshot): Unable to capture screenshot";

export function isTransientCaptureError(error: unknown): boolean {
  return error instanceof Error && error.message.includes(NO_FRAME_YET);
}

/**
 * Runs `capture` again while Chromium has no frame to copy, for at most
 * `timeout` ms. Any other error (a closed page, a timeout, a failed
 * assertion) is thrown at once, and so is the refusal once time is up.
 */
export async function retryCapture<T>(
  capture: () => Promise<T>,
  { timeout = 5_000, interval = 100, now = Date.now, sleep = wait } = {},
): Promise<T> {
  const deadline = now() + timeout;
  for (;;) {
    try {
      return await capture();
    } catch (error) {
      if (!isTransientCaptureError(error) || now() + interval > deadline) throw error;
    }
    await sleep(interval);
  }
}

/** `target.screenshot(options)` for a page or locator of the Electron app. */
export function takeScreenshot(target: Page | Locator, options?: PageScreenshotOptions): Promise<Buffer> {
  return retryCapture(() => target.screenshot(options));
}

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

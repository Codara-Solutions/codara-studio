"use strict";

// Chat scroll frame times under CDP CPU throttling (default 6x) on a 50-turn rich Markdown chat.
//
// Frame times come in whole vsync intervals, so one sweep's p95 flips between
// 16.7 and 33.3 ms on a single slow frame. Each launch does one cold sweep
// (right after the chat first shows, with no idle time in which the app could
// pre-render) and several warm sweeps; the result is the median and spread
// over all of them, with the count of frames over budget next to the p95.

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { launchApp, prepareWorkspaceHome, spreadAll, summarizeFrames, writeRichRunFixture } = require("./lib.cjs");

// The chat's own scroller: other lists (the file tree, the rail) come first in
// the document and would take the wheel events instead.
const SCROLLER = '[data-testid="cora-conversation"]:visible [data-testid="virtuoso-scroller"]';
const SWEEP_KEYS = ["p50Ms", "p95Ms", "p99Ms", "maxMs", "avgFps", "slowFrames", "slowFramePct", "frames", "scrolledPx"];

async function settledScrollTop(scroller) {
  let last = await scroller.evaluate((el) => el.scrollTop), stable = 0;
  for (let i = 0; i < 60 && stable < 3; i += 1) {
    await new Promise((r) => setTimeout(r, 50));
    const now = await scroller.evaluate((el) => el.scrollTop);
    stable = now === last ? stable + 1 : 0;
    last = now;
  }
  return last;
}

// One sweep: from the bottom of the chat, `steps` wheel notches up, one per
// 16 ms. Frames are recorded during the wheel input only; the distance is
// checked once the scroll has settled, since a throttled renderer lags the input.
async function measureScrollSweep(page, steps, deltaY) {
  const scroller = page.locator(SCROLLER).first();
  const box = await scroller.boundingBox({ timeout: 10_000 });
  if (!box) throw new Error(`scroll target not visible: ${SCROLLER}`);
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  // Upward travel is summed from scroll events: the list also moves the
  // other way on its own when rows above are measured taller than estimated,
  // so start minus end understates what the wheel scrolled.
  const geometry = await scroller.evaluate((el) => {
    let prev = el.scrollTop;
    el.__codaraUpPx = 0;
    el.__codaraOnScroll = () => { const now = el.scrollTop; if (now < prev) el.__codaraUpPx += prev - now; prev = now; };
    el.addEventListener("scroll", el.__codaraOnScroll, { passive: true });
    return { top: el.scrollTop, height: el.scrollHeight, view: el.clientHeight };
  });
  await page.evaluate(() => {
    window.__codaraScrollFrames = [];
    window.__codaraScrollLast = performance.now();
    window.__codaraScrollRunning = true;
    const tick = (now) => {
      if (!window.__codaraScrollRunning) return;
      window.__codaraScrollFrames.push(now - window.__codaraScrollLast);
      window.__codaraScrollLast = now;
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  });
  for (let i = 0; i < steps; i += 1) {
    await page.mouse.wheel(0, -deltaY);
    await page.waitForTimeout(16);
  }
  await page.waitForTimeout(100);
  const frames = await page.evaluate(() => {
    window.__codaraScrollRunning = false;
    return window.__codaraScrollFrames.slice(2);
  });
  // Frames of a chat that did not move say nothing about scrolling.
  await settledScrollTop(scroller);
  const scrolledPx = Math.round(await scroller.evaluate((el) => {
    el.removeEventListener("scroll", el.__codaraOnScroll);
    return el.__codaraUpPx;
  }));
  const expectedPx = Math.min(deltaY * steps, geometry.top);
  if (geometry.top < deltaY * steps * 0.5 || scrolledPx < expectedPx * 0.9) {
    throw new Error(`chat scroll: the conversation moved ${scrolledPx}px, expected about ${Math.round(expectedPx)}px (${JSON.stringify(geometry)})`);
  }
  await scroller.evaluate((el) => { el.scrollTop = el.scrollHeight; });
  await settledScrollTop(scroller);
  return { ...summarizeFrames(frames), scrolledPx };
}

async function openBenchConversation(page) {
  await page.locator('[data-workspace-id="ws-chat"]').first().waitFor({ state: "visible", timeout: 60_000 });
  const coraTab = page.getByRole("tab", { name: "Cora" }).last();
  await coraTab.waitFor({ state: "attached", timeout: 15_000 });
  await coraTab.dispatchEvent("click");
  const histBtn = page.getByRole("button", { name: "Open chat history" }).last();
  await histBtn.waitFor({ state: "attached", timeout: 15_000 });
  await histBtn.dispatchEvent("click");
  const option = page.getByRole("option").filter({ hasText: "Bench conversation" }).first();
  await option.waitFor({ state: "attached", timeout: 15_000 });
  await option.dispatchEvent("click");
  await page.locator('[data-message-author="cora"]').first().waitFor({ state: "visible", timeout: 20_000 });
}

async function measureLaunch(electron, osHome, { cpuThrottle, turns, steps, warmSweeps }) {
  const { root, home, ws, env } = prepareWorkspaceHome("codara-bench-chat-", osHome, "ws-chat", "chat-bench");
  let app = null;
  try {
    writeRichRunFixture(home, "ws-chat", "chat-bench", ws, "run-chat-bench", turns);
    app = await launchApp(electron, env);
    const page = await app.firstWindow({ timeout: 60_000 });
    await page.setViewportSize({ width: 1440, height: 900 });
    const cdp = await page.context().newCDPSession(page);
    await openBenchConversation(page);
    await cdp.send("Emulation.setCPUThrottlingRate", { rate: cpuThrottle });
    const cold = await measureScrollSweep(page, steps, 240);
    const warm = [];
    for (let i = 0; i < warmSweeps; i += 1) {
      await page.waitForTimeout(200);
      warm.push(await measureScrollSweep(page, steps, 240));
    }
    return { cold, warm };
  } finally {
    await app?.close().catch(() => {});
    fs.rmSync(root, { recursive: true, force: true });
  }
}

async function runChatScroll(electron, { runs = 3, cpuThrottle = 6, turns = 50, steps = 40, warmSweeps = 3 } = {}) {
  const osHome = fs.mkdtempSync(path.join(os.tmpdir(), "codara-bench-chat-os-"));
  try {
    const cold = [], warm = [];
    for (let i = 0; i < runs; i += 1) {
      const res = await measureLaunch(electron, osHome, { cpuThrottle, turns, steps, warmSweeps });
      cold.push(res.cold);
      warm.push(...res.warm);
    }
    return { cpuThrottle, turns, steps, coldSweeps: cold, warmSweeps: warm, cold: spreadAll(cold, SWEEP_KEYS), warm: spreadAll(warm, SWEEP_KEYS) };
  } finally {
    fs.rmSync(osHome, { recursive: true, force: true });
  }
}

module.exports = { runChatScroll };

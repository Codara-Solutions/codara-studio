"use strict";

// Chat scroll frame times under CDP CPU throttling (default 6x) on a 50-turn rich Markdown chat.

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { ROOT, prepareWorkspaceHome, summarizeFrames, writeRichRunFixture } = require("./lib.cjs");

async function measureScrollSweep(page, selector, steps, deltaY) {
  const box = await page.locator(selector).first().boundingBox({ timeout: 10_000 });
  if (!box) throw new Error(`scroll target not visible: ${selector}`);
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.evaluate(() => {
    window.__codaraScrollFrames = [];
    window.__codaraScrollMutations = 0;
    window.__codaraScrollLast = performance.now();
    window.__codaraScrollRunning = true;
    window.__codaraScrollMo = new MutationObserver((records) => { window.__codaraScrollMutations += records.length; });
    window.__codaraScrollMo.observe(document.body, { childList: true, subtree: true, attributes: true });
    const tick = (now) => {
      if (!window.__codaraScrollRunning) return;
      window.__codaraScrollFrames.push(now - window.__codaraScrollLast);
      window.__codaraScrollLast = now;
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  });
  for (let i = 0; i < steps; i += 1) {
    await page.mouse.wheel(0, i < steps / 2 ? deltaY : -deltaY);
    await page.waitForTimeout(16);
  }
  await page.waitForTimeout(100);
  const res = await page.evaluate(() => {
    window.__codaraScrollRunning = false;
    window.__codaraScrollMo?.disconnect();
    return { frames: window.__codaraScrollFrames.slice(2), domMutations: window.__codaraScrollMutations };
  });
  return { ...summarizeFrames(res.frames), domMutations: res.domMutations };
}

async function runChatScroll(electron, { cpuThrottle = 6, turns = 50, steps = 60 } = {}) {
  const osHome = fs.mkdtempSync(path.join(os.tmpdir(), "codara-bench-chat-os-"));
  const { root, home, ws, env } = prepareWorkspaceHome("codara-bench-chat-", osHome, "ws-chat", "chat-bench");
  writeRichRunFixture(home, "ws-chat", "chat-bench", ws, "run-chat-bench", turns);

  const app = await electron.launch({ args: [ROOT], env, timeout: 60_000 });
  try {
    const page = await app.firstWindow({ timeout: 60_000 });
    await page.setViewportSize({ width: 1440, height: 900 });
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
    await page.waitForTimeout(600);

    const cdp = await page.context().newCDPSession(page);
    await cdp.send("Emulation.setCPUThrottlingRate", { rate: cpuThrottle });
    const selector = '[data-testid="virtuoso-scroller"], .cora-conversation';
    const cold = await measureScrollSweep(page, selector, steps, -480);
    await page.waitForTimeout(200);
    const warm = await measureScrollSweep(page, selector, steps, -480);
    return { cpuThrottle, turns, steps, cold, warm };
  } finally {
    await app.close().catch(() => {});
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(osHome, { recursive: true, force: true });
  }
}

module.exports = { runChatScroll };

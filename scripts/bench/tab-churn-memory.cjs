"use strict";

// Renderer PSS and V8 JS heap before, at peak, and after opening and closing 20 real tabs.

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { launchApp, prepareWorkspaceHome, round2, sampleAppMemory, spreadAll } = require("./lib.cjs");

const MOD = process.platform === "darwin" ? "Meta" : "Control";

async function gcAndSample(app, cdp) {
  for (let i = 0; i < 2; i += 1) {
    await cdp.send("HeapProfiler.collectGarbage");
    await new Promise((r) => setTimeout(r, 250));
  }
  const [mem, heap] = await Promise.all([sampleAppMemory(app), cdp.send("Runtime.getHeapUsage")]);
  return { rendererPssMb: mem.rendererPssMb, totalPssMb: mem.totalPssMb, heapMb: round2(heap.usedSize / (1024 * 1024)) };
}

async function waitForTabCount(page, expected, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if ((await page.locator("[data-tab-id]").count()) === expected) return;
    await page.waitForTimeout(30);
  }
  throw new Error(`expected ${expected} tabs, got ${await page.locator("[data-tab-id]").count()}`);
}

async function openAndCloseAll(page, files, terminalTabs, expected) {
  for (const filePath of files) {
    await page.evaluate((p) => window.dispatchEvent(new CustomEvent("spark:open-file", { detail: { path: p } })), filePath);
    await waitForTabCount(page, ++expected);
    await page.locator('[data-tab-id][aria-selected="true"]').first().dispatchEvent("dblclick");
    await page.waitForTimeout(60);
  }
  for (let i = 0; i < terminalTabs; i += 1) {
    await page.keyboard.press(`${MOD}+t`);
    await waitForTabCount(page, ++expected);
    await page.waitForTimeout(120);
  }
  await page.waitForTimeout(500);
  return {
    closeAll: async () => {
      for (let i = 0; i < files.length + terminalTabs; i += 1) {
        const closeBtn = page.locator('[data-tab-id][aria-selected="true"] button[aria-label="Close tab"]').first();
        if (await closeBtn.count()) await closeBtn.evaluate((el) => el.click());
        else await page.keyboard.press(`${MOD}+w`);
        await waitForTabCount(page, --expected);
        await page.waitForTimeout(50);
      }
      await page.waitForTimeout(1000);
      return expected;
    },
  };
}

async function measureOnce(electron, osHome, { editorTabs = 10, terminalTabs = 10 } = {}) {
  const { root, ws, env } = prepareWorkspaceHome("codara-bench-churn-", osHome, "ws-churn", "churn");
  let app = null;
  try {
    fs.mkdirSync(path.join(ws, "src"), { recursive: true });
    const files = [];
    for (let i = 0; i < editorTabs; i += 1) {
      const filePath = path.join(ws, "src", `component-${String(i).padStart(2, "0")}.ts`);
      let body = "";
      for (let l = 0; l < 250; l += 1) body += `export function fn_${i}_${l}(v: number): number { return v * ${l + 1} + ${i}; }\n`;
      fs.writeFileSync(filePath, body, "utf8");
      files.push(filePath);
    }

    app = await launchApp(electron, env);
    const page = await app.firstWindow({ timeout: 60_000 });
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.locator('[data-workspace-id="ws-churn"]').first().waitFor({ state: "visible", timeout: 60_000 });
    await page.waitForTimeout(1000);
    const cdp = await page.context().newCDPSession(page);
    let expected = await page.locator("[data-tab-id]").count();

    // One untimed cycle first: the editor and terminal code loads on first
    // use and stays, and counting it as "retained" would blame the churn.
    const warmup = await openAndCloseAll(page, files, terminalTabs, expected);
    expected = await warmup.closeAll();

    const before = await gcAndSample(app, cdp);
    const churn = await openAndCloseAll(page, files, terminalTabs, expected);
    const peak = await gcAndSample(app, cdp);
    await churn.closeAll();
    const after = await gcAndSample(app, cdp);
    return {
      openedTabs: editorTabs + terminalTabs,
      beforePssMb: before.rendererPssMb, peakPssMb: peak.rendererPssMb, afterPssMb: after.rendererPssMb,
      retainedPssDeltaMb: round2(after.rendererPssMb - before.rendererPssMb),
      beforeHeapMb: before.heapMb, peakHeapMb: peak.heapMb, afterHeapMb: after.heapMb,
      retainedHeapDeltaMb: round2(after.heapMb - before.heapMb),
    };
  } finally {
    await app?.close().catch(() => {});
    fs.rmSync(root, { recursive: true, force: true });
  }
}

async function runTabChurnMemory(electron, { runs = 2, editorTabs = 10, terminalTabs = 10 } = {}) {
  const osHome = fs.mkdtempSync(path.join(os.tmpdir(), "codara-bench-churn-os-"));
  try {
    const samples = [];
    for (let i = 0; i < runs; i += 1) samples.push(await measureOnce(electron, osHome, { editorTabs, terminalTabs }));
    const keys = ["beforePssMb", "peakPssMb", "afterPssMb", "retainedPssDeltaMb", "beforeHeapMb", "peakHeapMb", "afterHeapMb", "retainedHeapDeltaMb"];
    return { runs: samples, summary: spreadAll(samples, keys) };
  } finally {
    fs.rmSync(osHome, { recursive: true, force: true });
  }
}

module.exports = { runTabChurnMemory };

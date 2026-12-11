"use strict";

// Count work done by the built app for terminal status. Run after npm run
// build. CODARA_BENCH_ROOT can point at an earlier build for comparison.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { ensureFreshBuild, ensureHeadlessDisplay, prepareWorkspaceHome, launchApp } = require("./bench/lib.cjs");

async function main() {
  if (process.platform !== "linux") throw new Error("this fixture uses Xvfb and a POSIX shell");
  const build = ensureFreshBuild();
  ensureHeadlessDisplay();
  const { _electron: electron } = require("playwright");
  const osHome = fs.mkdtempSync(path.join(os.tmpdir(), "terminal-notify-os-"));
  const { root, ws, env } = prepareWorkspaceHome("terminal-notify-", osHome, "ws-measure", "measure");
  let app;
  try {
    app = await launchApp(electron, env);
    const page = await app.firstWindow({ timeout: 60_000 });
    await page.locator('[data-workspace-id="ws-measure"]').first().waitFor({ state: "visible" });
    await page.waitForTimeout(800);
    const terminals = ".codara-terminal-session[data-pane-id]";
    const count = 12;
    for (let i = await page.locator(terminals).count(); i < count; i++) {
      await page.keyboard.press("Control+t");
      await page.locator(terminals).nth(i).waitFor({ state: "attached" });
    }
    const ids = await page.locator(terminals).evaluateAll((els) => els.map((el) => el.dataset.paneId));
    assert.equal(new Set(ids).size, count);
    // Print the shell's agent launch marker. The real notifier and terminal
    // panes see it, with no agent process, sign-in or model call.
    await page.waitForFunction(async (ids) =>
      (await Promise.all(ids.map((id) => window.spark.pty.exists(id)))).every(Boolean), ids);
    await page.evaluate(async (ids) => {
      for (const id of ids) await window.spark.pty.write(id, "printf '\\033]633;E;claude\\007'\r");
    }, ids);
    await page.waitForFunction(async (ids) => {
      const states = await window.spark.terminalNotify.snapshot();
      return ids.every((id) => states.some((s) => s.paneId === id && s.runtime === "claude"));
    }, ids);
    const rows = await page.evaluate(async (ids) => {
      // Older preloads ignore the pane argument and return every pane.
      const results = await Promise.all(ids.map((id) => window.spark.terminalNotify.snapshot(id)));
      return results.map((list, i) => ({ rows: list.length, own: list.filter((s) => s.paneId === ids[i]).length }));
    }, ids);
    assert.ok(rows.every((entry) => entry.own === 1), "each terminal must recover its own state");
    await page.waitForTimeout(400);

    // Count the actual sync calls and their pane entries. Electron's
    // _invokeHandlers is also used in tests/e2e/terminal-right-click-paste.
    await app.evaluate(({ ipcMain }, nextSize) => {
      const handlers = ipcMain._invokeHandlers;
      const original = handlers.get("terminalNotify:sync");
      if (!original) throw new Error("terminalNotify:sync is unavailable");
      globalThis.registryCalls = [];
      let registered;
      globalThis.nextLayout = new Promise((resolve) => { registered = resolve; });
      handlers.set("terminalNotify:sync", (event, input) => {
        globalThis.registryCalls.push(input.panes.length);
        const reply = original(event, input);
        if (input.panes.length === nextSize) registered(reply);
        return reply;
      });
    }, count + 1);
    const files = 5;
    const tabs = await page.locator("[data-tab-id]").count();
    for (let i = 0; i < files; i++) {
      const file = path.join(ws, "example-" + i + ".txt");
      fs.writeFileSync(file, "sample\n");
      await page.evaluate((path) => window.dispatchEvent(new CustomEvent("spark:open-file", { detail: { path } })), file);
      await page.waitForFunction((n) => document.querySelectorAll("[data-tab-id]").length === n, tabs + 1);
      await page.locator('[data-tab-id][aria-selected="true"] button[aria-label="Close tab"]').first().evaluate((el) => el.click());
      await page.waitForFunction((n) => document.querySelectorAll("[data-tab-id]").length === n, tabs);
    }
    await page.waitForTimeout(100);
    const calls = await app.evaluate(() => globalThis.registryCalls);
    assert.equal(await page.locator(terminals).count(), count);
    // A real terminal layout edit still has to reach main.
    await page.keyboard.press("Control+t");
    await page.locator(terminals).nth(count).waitFor({ state: "attached" });
    await app.evaluate(() => Promise.race([
      globalThis.nextLayout,
      new Promise((_, reject) => setTimeout(() => reject(new Error("new terminal missing from registry")), 5000)),
    ]));
    console.log(JSON.stringify({
      build: build.outSha256, terminals: count, snapshotRows: rows.reduce((sum, item) => sum + item.rows, 0),
      filesOpenedAndClosed: files, registryCalls: calls.length, paneEntriesSent: calls.reduce((a, b) => a + b, 0),
    }));
  } finally {
    await app?.close().catch(() => {});
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(osHome, { recursive: true, force: true });
  }
}

main().then(() => process.exit(0), (error) => { console.error(error); process.exit(1); });

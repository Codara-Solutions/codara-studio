#!/usr/bin/env node
// test-runner: heavy (launches Chromium through Playwright)
"use strict";

// The status bar's usage panel (UsageMeters.tsx, usage/UsagePanel.tsx) when
// its meter disappears under it: switching to the own login, a reset whose
// answer and re-read both fail, and a failed poll keep the panel open with
// the reason and the keyboard inside it. It closes by itself only when the
// provider is gone.
//
//   node scripts/test-usage-panel-ui.cjs

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const esbuild = require("esbuild");
const { chromium, expect } = require("@playwright/test");

const ROOT = path.resolve(__dirname, "..");
const RESET_ERROR = "ChatGPT did not answer. Check the limits before trying again.";

async function launchBrowser() {
  try {
    return await chromium.launch();
  } catch (error) {
    const cache = path.join(os.homedir(), process.platform === "darwin" ? "Library/Caches/ms-playwright" : ".cache/ms-playwright");
    const candidates = [];
    for (const directory of fs.existsSync(cache) ? fs.readdirSync(cache) : []) {
      for (const binary of ["chrome-headless-shell-mac-arm64/chrome-headless-shell", "chrome-headless-shell-mac-x64/chrome-headless-shell", "chrome-headless-shell-linux64/chrome-headless-shell", "chrome-linux/headless_shell"]) {
        const candidate = path.join(cache, directory, binary);
        if (fs.existsSync(candidate)) candidates.push(candidate);
      }
    }
    if (!candidates.length) throw error;
    return chromium.launch({ executablePath: candidates.sort().pop() });
  }
}

const HARNESS = `
  import { createRoot } from "react-dom/client";
  import UsageMeters from "./src/renderer/src/components/UsageMeters";
  import { readAntigravityQuota } from "./src/renderer/src/components/usage/useAntigravityQuota";
  import { DEFAULT_PREFERENCES } from "@shared/types";

  const DAY = 86400000;
  const iso = (offset) => new Date(Date.now() + offset).toISOString();
  const rows = [
    { id: "claude-main", provider: "anthropic", label: "Main", isDefault: true },
    { id: "codex-pro", provider: "openai-codex", label: "Account 1", isDefault: true },
  ].map((row) => ({ ...row, connected: true, expired: false, canRefresh: true, expiresAt: null, coraHalf: "linked", cliProfileId: row.id }));
  const state = (window.state = { rows, failed: {}, antigravity: "signed-in" });
  const listeners = new Set();
  const off = () => () => {};
  const status = () => ({ runtimeInstalled: true, connections: [], systemOffers: {}, profiles: state.rows.map((row) => ({ ...row })) });
  const usage = () => ({
    checkedAt: iso(0),
    providers: [],
    profiles: state.rows.map((row) => {
      const base = { profileId: row.id, provider: row.provider, label: row.label, isDefault: row.isDefault, checkedAt: iso(0) };
      if (state.failed[row.provider]) return { ...base, status: "error", message: "ChatGPT could not be reached.", windows: [] };
      return {
        ...base,
        status: "ok",
        windows: [{ id: "week", label: "7-day", usedPercent: 91, remainingPercent: 9, resetsAt: iso(5 * DAY), scope: { kind: "general" } }],
        ...(row.provider === "openai-codex"
          ? { resetCredits: { available: 1, applicable: 1, nextExpiresAt: iso(DAY), credits: [{ id: "credit-soon", expiresAt: iso(2 * DAY), grantedAt: iso(-DAY) }] } }
          : {}),
      };
    }),
  });
  window.emitUsage = (type = "usage") => listeners.forEach((listener) => listener({ type }));
  window.readAntigravity = readAntigravityQuota;
  window.spark = {
    preferences: { load: async () => ({ ...DEFAULT_PREFERENCES, usageForecast: false }), onChanged: off },
    usageAnalytics: { forecast: async () => null },
    antigravity: {
      account: async () => state.antigravity === "signed-in"
        ? { state: "signed-in", email: "google@example.com", quotas: [{ group: "Gemini Models", window: "weekly", remaining: 0.5, resetAt: Date.now() + DAY }] }
        : { state: state.antigravity },
    },
    nativeCliAccounts: { inspect: async () => ({ runtimes: [] }), onChanged: off },
    piSubscriptions: {
      status: async () => status(),
      usage: async () => usage(),
      onEvent: (listener) => (listeners.add(listener), () => listeners.delete(listener)),
      useSystemLogin: async (provider) => {
        state.rows = state.rows.map((row) => (row.provider === provider ? { ...row, isDefault: false } : row));
        window.emitUsage("changed");
        return status();
      },
      redeemCodexReset: async () => {
        state.failed["openai-codex"] = true;
        window.emitUsage();
        await new Promise((done) => setTimeout(done, 50));
        throw new Error(${JSON.stringify(RESET_ERROR)});
      },
    },
  };
  createRoot(document.getElementById("root")).render(<UsageMeters onOpenUsage={() => {}} />);
`;

async function main() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "codara-usage-panel-"));
  let browser;
  try {
    await esbuild.build({
      stdin: { contents: HARNESS, resolveDir: ROOT, sourcefile: "usage-panel-harness.tsx", loader: "tsx" },
      bundle: true,
      platform: "browser",
      format: "iife",
      outfile: path.join(directory, "view.js"),
      jsx: "automatic",
      alias: { "@shared": path.join(ROOT, "src", "shared") },
      logLevel: "silent",
      define: { "process.env.NODE_ENV": '"production"' },
    });
    fs.writeFileSync(
      path.join(directory, "index.html"),
      '<!doctype html><html><body><div id="root" style="position:fixed;bottom:0;right:0"></div><script src="view.js"></script></body></html>',
    );
    browser = await launchBrowser();
    const errors = [];
    const panelHasFocus = (page) =>
      expect
        .poll(() => page.evaluate(() => Boolean(document.activeElement?.closest("[role=dialog]"))), { message: "focus left the panel" })
        .toBe(true);
    const scenario = async (provider, run) => {
      const page = await browser.newPage();
      page.on("pageerror", (error) => errors.push(error.message));
      await page.goto("file://" + path.join(directory, "index.html"));
      const meter = page.locator(`[data-usage-hairline][data-provider="${provider}"]`);
      const panel = page.getByRole("dialog", { name: "Usage", exact: true });
      await expect(page.locator("[data-usage-hairline]")).toHaveCount(3);
      await meter.click();
      await expect(panel.locator(`.usage-prov[data-provider="${provider}"]`)).toBeVisible();
      await run({ page, meter, panel });
      await page.close();
    };

    // Switching to the own login: the panel says why there are no limits.
    await scenario("anthropic", async ({ page, meter, panel }) => {
      await panel.getByRole("button", { name: "Switch Claude account" }).click();
      await panel.getByRole("menuitemradio", { name: /Claude Code/ }).click();
      await expect(meter).toHaveCount(0);
      await expect(panel).toContainText(/Claude Code keeps these private/i);
      await panelHasFocus(page);
      // With its meter gone, Escape hands focus to one that is left.
      await page.keyboard.press("Escape");
      await expect(panel).toHaveCount(0);
      await expect(page.locator("[data-usage-hairline]").first()).toBeFocused();
    });

    // A reset with no answer, then a failed re-read: the warning stays.
    await scenario("openai-codex", async ({ page, meter, panel }) => {
      await panel.getByRole("button", { name: "Use a reset" }).click();
      await panel.getByRole("button", { name: "Use reset" }).click();
      await expect(meter).toHaveCount(0);
      await expect(panel.getByRole("status")).toHaveText(RESET_ERROR);
      await expect(panel).toContainText("could not be reached");
      await panelHasFocus(page);
    });

    // A failed poll, and the limits again once a read works.
    await scenario("openai-codex", async ({ page, meter, panel }) => {
      await panel.getByRole("button", { name: "Use a reset" }).focus();
      await page.evaluate(() => {
        window.state.failed["openai-codex"] = true;
        window.emitUsage();
      });
      await expect(meter).toHaveCount(0);
      await expect(panel).toContainText("could not be reached");
      await panelHasFocus(page);
      await page.evaluate(() => {
        window.state.failed = {};
        window.emitUsage();
      });
      await expect(meter).toHaveAttribute("aria-expanded", "true");
      await expect(panel.getByRole("meter")).toHaveCount(1);
    });

    // Gone for good: the last account removed, Antigravity signed out.
    await scenario("anthropic", async ({ page, panel }) => {
      await page.evaluate(() => {
        window.state.rows = window.state.rows.filter((row) => row.provider !== "anthropic");
        window.emitUsage("changed");
      });
      await expect(panel).toHaveCount(0);
      await expect(page.locator("[data-usage-hairline]").first()).toBeFocused();
    });
    await scenario("antigravity", async ({ page, panel }) => {
      await page.evaluate(() => {
        window.state.antigravity = "signed-out";
        return window.readAntigravity();
      });
      await expect(panel).toHaveCount(0);
    });

    assert.deepEqual(errors, []);
    console.log("usage panel UI: ok");
  } finally {
    await browser?.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});

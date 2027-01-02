#!/usr/bin/env node
// test-runner: heavy (launches Chromium through Playwright)
"use strict";

// The status bar's usage meters and panel (UsageMeters.tsx,
// usage/UsagePanel.tsx) when there is no live number: a first read that is
// slow or fails, switching to the own login, a reset whose answer and re-read
// both fail, and a failed poll keep the meter in its place and the panel open
// with the reason and the keyboard inside it. A meter goes, and closes its
// panel, only when the provider is gone.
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
    { id: "claude-alt", provider: "anthropic", label: "Other", isDefault: false },
    { id: "codex-pro", provider: "openai-codex", label: "Account 1", isDefault: true },
    { id: "codex-alt", provider: "openai-codex", label: "Account 2", isDefault: false },
  ].map((row) => ({ ...row, connected: true, expired: false, canRefresh: true, expiresAt: null, coraHalf: "linked", cliProfileId: row.id }));
  const state = (window.state = { rows, failed: {}, offers: {}, antigravity: "signed-in", ...window.initialState });
  const listeners = new Set();
  const off = () => () => {};
  const status = () => ({ runtimeInstalled: true, connections: [], systemOffers: state.offers, profiles: state.rows.map((row) => ({ ...row })) });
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
  window.emitUsage = (type = "usage", over = {}) => listeners.forEach((listener) => listener({ type, ...over }));
  window.readAntigravity = readAntigravityQuota;
  window.spark = {
    preferences: { load: async () => ({ ...DEFAULT_PREFERENCES, ...state.preferences }), onChanged: off },
    antigravity: {
      account: async () => state.antigravity === "signed-in"
        ? { state: "signed-in", email: "google@example.com", quotas: state.noQuotas ? [] : [
            { group: "Gemini Models", window: "weekly", remaining: 0.5, resetAt: Date.now() + DAY },
            ...(state.otherModels ? [{ group: "Claude and GPT models", window: "weekly", remaining: 0, resetAt: Date.now() + DAY }] : []),
          ] }
        : { state: state.antigravity },
    },
    nativeCliAccounts: { inspect: async () => ({ runtimes: [] }), onChanged: off },
    piSubscriptions: {
      status: async () => {
        if (state.rejectStatus) throw new Error("No accounts yet");
        if (state.systemClaude) state.rows[0].builtIn = true;
        return status();
      },
      usage: async (force, retryFailed) => {
        state.reads = (state.reads ?? 0) + 1;
        state.lastRead = { force, retryFailed };
        if (state.rejectUsage) throw new Error("No answer.");
        const answer = state.answerEarly ? usage() : null;
        if (state.holdUsage) await new Promise((resolve) => { state.releaseUsage = resolve; });
        return answer ?? usage();
      },
      onEvent: (listener) => (listeners.add(listener), () => listeners.delete(listener)),
      makeDefault: async ({ provider, profileId }) => {
        if (state.deferSwitch) {
          const error = await new Promise((resolve) => { state.finishSwitch = resolve; });
          if (error) throw new Error(error);
        }
        state.rows = state.rows.map((row) => row.provider === provider ? { ...row, isDefault: row.id === profileId } : row);
        window.emitUsage("changed");
        return status();
      },
      useSystemLogin: async (provider) => {
        state.rows = state.rows.map((row) => (row.provider === provider ? { ...row, isDefault: false } : row));
        window.emitUsage("changed");
        return status();
      },
      redeemCodexReset: async () => {
        if (state.deferReset) {
          const failed = await new Promise((resolve) => { state.finishReset = resolve; });
          if (failed) throw new Error(${JSON.stringify(RESET_ERROR)});
          return { outcome: "reset" };
        }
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
      const meter = page.locator(`[data-usage-meter][data-provider="${provider}"]`);
      const panel = page.getByRole("dialog", { name: "Usage", exact: true });
      await expect(page.locator("[data-usage-meter]")).toHaveCount(3);
      await meter.click();
      await expect(panel.locator(`.usage-prov[data-provider="${provider}"]`)).toBeVisible();
      await run({ page, meter, panel });
      await page.close();
    };

    const open = async (initialState) => {
      const page = await browser.newPage();
      page.on("pageerror", (error) => errors.push(error.message));
      await page.clock.install();
      await page.addInitScript((value) => { window.initialState = value; }, initialState);
      await page.goto("file://" + path.join(directory, "index.html"));
      return { page, meter: (provider) => page.locator(`[data-usage-meter][data-provider="${provider}"]`) };
    };

    // Every connected provider has its place before the first read answers,
    // and a first read that fails is tried again in seconds, not at the next
    // five-minute poll.
    {
      const { page, meter } = await open({ holdUsage: true, systemClaude: true, rejectStatus: true, failed: { anthropic: true, "openai-codex": true } });
      await page.evaluate(() => { window.state.rejectStatus = false; });
      await page.clock.runFor(13_000);
      await expect(meter("anthropic")).toHaveAttribute("data-state", "loading");
      await expect(meter("openai-codex")).toHaveAttribute("data-state", "loading");
      await page.evaluate(() => { window.state.holdUsage = false; window.state.releaseUsage(); });
      await expect(meter("anthropic")).toHaveAttribute("data-state", "unread");
      await meter("anthropic").click();
      await expect(page.getByRole("dialog").getByRole("button", { name: "Try again" })).toBeVisible();
      await page.keyboard.press("Escape");
      await page.evaluate(() => { window.state.failed = {}; });
      await page.clock.runFor(13_000);
      await expect(meter("anthropic")).toHaveText("7d91%");
      await expect(meter("openai-codex")).toHaveAttribute("data-state", "limits");
      assert.deepEqual(await page.evaluate(() => window.state.lastRead), { force: false, retryFailed: true }, "a retry is for the failed accounts only");
      const reads = await page.evaluate(() => window.state.reads);
      await page.clock.runFor(120_000);
      assert.equal(await page.evaluate(() => window.state.reads), reads, "a good read ends the quick retries");
      await page.close();
    }

    // A sign-in stored from anywhere forgets the old account's reading, and a
    // read already in flight for it cannot bring the reading back.
    {
      const { page, meter } = await open({});
      await expect(meter("anthropic")).toHaveAttribute("data-state", "limits");
      await page.evaluate(() => {
        Object.assign(window.state, { holdUsage: true, answerEarly: true });
        window.emitUsage();
      });
      await expect.poll(() => page.evaluate(() => typeof window.state.releaseUsage)).toBe("function");
      await page.evaluate(() => {
        Object.assign(window.state, { holdUsage: false, failed: { anthropic: true } });
        window.emitUsage("changed", { provider: "anthropic", signedIn: true });
      });
      await expect(meter("anthropic")).toHaveAttribute("data-state", "unread");
      await page.evaluate(async () => {
        window.state.releaseUsage();
        await Promise.resolve();
      });
      await page.clock.runFor(100);
      await expect(meter("anthropic")).toHaveAttribute("data-state", "unread");
      await page.close();
    }

    // A first read that rejects names no accounts and can still be retried.
    {
      const { page, meter } = await open({ rejectUsage: true });
      await expect(meter("anthropic")).toHaveAttribute("data-state", "unread");
      await meter("anthropic").click();
      await page.evaluate(() => { window.state.rejectUsage = false; });
      await page.getByRole("dialog").getByRole("button", { name: "Try again" }).click();
      await expect(meter("anthropic")).toHaveAttribute("data-state", "limits");
      await page.close();
    }

    // Not connected to Studio: the CLI's own login, an API key and a provider
    // nobody is signed in to have no meter, and with nobody connected the bar
    // is empty.
    {
      const offers = { anthropic: { email: "own@example.com" }, "openai-codex": { apiKey: true } };
      const { page, meter } = await open({ rows: [], offers });
      await expect(meter("antigravity")).toHaveAttribute("data-state", "limits");
      await expect(page.locator("[data-usage-meter]")).toHaveCount(1);
      await page.evaluate(() => {
        window.state.antigravity = "signed-out";
        return window.readAntigravity();
      });
      await expect(page.locator("#root")).toBeEmpty();
      await page.close();
    }

    // Antigravity's own Claude and GPT limits are never shown.
    {
      const { page, meter } = await open({ otherModels: true });
      await expect(meter("antigravity")).toHaveText("7d50%");
      await expect(meter("antigravity")).not.toHaveAttribute("title", /GPT/);
      await meter("antigravity").click();
      await expect(page.getByRole("dialog").getByRole("meter")).toHaveCount(1);
      await page.close();
    }

    // Switching to the own login: the panel says why there are no limits.
    await scenario("anthropic", async ({ page, meter, panel }) => {
      await panel.getByRole("button", { name: "Switch Claude account" }).click();
      await panel.getByRole("menuitemradio", { name: /Claude Code/ }).click();
      await expect(meter).toHaveAttribute("data-state", "unread");
      await expect(meter.locator(".usage-meter__value")).toHaveText("n/a");
      await expect(panel).toContainText(/Claude Code keeps these private/i);
      await expect(panel.getByRole("button", { name: "Connect" })).toBeVisible();
      await panelHasFocus(page);
      await page.keyboard.press("Escape");
      await expect(panel).toHaveCount(0);
      await expect(meter).toBeFocused();
    });

    // A reset with no answer, then a failed re-read: the warning stays.
    await scenario("openai-codex", async ({ page, meter, panel }) => {
      await panel.getByRole("button", { name: "Use a reset" }).click();
      await panel.getByRole("button", { name: "Use reset" }).click();
      await expect(meter).toHaveAttribute("data-state", "stale");
      await expect(panel.getByRole("status")).toHaveText(RESET_ERROR);
      // An old list never offers a reset to spend.
      await expect(panel.getByRole("button", { name: "Use a reset" })).toHaveCount(0);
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
      // The last good number stays, marked as old, with the reason.
      await expect(meter).toHaveAttribute("data-state", "stale");
      await expect(meter.locator(".usage-meter__value")).toHaveText("91%");
      await expect(meter).toHaveAttribute("title", /Read at .*could not be reached/);
      await expect(panel).toContainText("could not be reached");
      await expect(panel.getByRole("meter")).toHaveCount(1);
      await panelHasFocus(page);
      await page.evaluate(() => { window.state.failed = {}; });
      await panel.getByRole("button", { name: "Try again" }).click();
      await expect(meter).toHaveAttribute("data-state", "limits");
      await expect(meter).toHaveAttribute("aria-expanded", "true");
      await expect(panel.getByRole("meter")).toHaveCount(1);
    });

    // A reply belongs to the account that spent the reset. Swapping meters
    // while it is in flight must neither lose it nor steal keyboard focus.
    for (const failed of [false, true]) {
      await scenario("openai-codex", async ({ page, meter, panel }) => {
        await page.evaluate(() => { window.state.deferReset = true; });
        await panel.getByRole("button", { name: "Use a reset" }).click();
        await panel.getByRole("button", { name: "Use reset" }).click();
        await meter.click();
        await expect(panel).toBeHidden();
        await meter.click();
        await expect(panel.getByRole("button", { name: "Using…" })).toBeDisabled();
        const claude = page.locator('[data-usage-meter][data-provider="anthropic"]');
        await claude.click();
        await meter.click();
        await expect(panel.getByRole("button", { name: "Using…" })).toBeDisabled();
        await claude.click();
        const switchButton = panel.getByRole("button", { name: "Switch Claude account" });
        await switchButton.focus();
        await page.evaluate((fail) => window.state.finishReset(fail), failed);
        await expect(switchButton).toBeFocused();
        await expect(panel.getByRole("status")).toHaveCount(0);
        await meter.click();
        const result = failed ? RESET_ERROR : "Limits reset. The new figures load in a moment.";
        await expect(panel.getByRole("status")).toHaveText(result);
        await panel.getByRole("button", { name: "Switch ChatGPT account" }).click();
        await panel.getByRole("menuitemradio", { name: /Account 2/ }).click();
        await expect(panel.locator(".usage-prov__acct")).toHaveText("Account 2");
        await expect(panel.getByRole("status")).toHaveCount(0);
        await panel.getByRole("button", { name: "Switch ChatGPT account" }).click();
        await panel.getByRole("menuitemradio", { name: /Account 1/ }).click();
        await expect(panel.getByRole("status")).toHaveText(result);
        await page.keyboard.press("Escape");
        await meter.click();
        await expect(panel.getByRole("status")).toHaveCount(0);
      });
    }

    for (const error of [null, "Could not switch Claude accounts."]) {
      await scenario("anthropic", async ({ page, meter, panel }) => {
        await page.evaluate(() => { window.state.deferSwitch = true; });
        const switchButton = panel.getByRole("button", { name: "Switch Claude account" });
        await switchButton.click();
        const other = panel.getByRole("menuitemradio", { name: /Other/ });
        await other.click();
        const codex = page.locator('[data-usage-meter][data-provider="openai-codex"]');
        await codex.click();
        await meter.click();
        await switchButton.click();
        await expect(other).toBeDisabled();
        await codex.click();
        await page.evaluate((message) => window.state.finishSwitch(message), error);
        await expect(panel).toBeFocused();
        await expect(panel.getByRole("alert")).toHaveCount(0);
        await meter.click();
        if (error) await expect(panel.getByRole("alert")).toHaveText(error);
        await expect(panel.locator(".usage-prov__acct")).toHaveText(error ? "Main" : "Other");
      });
    }

    await scenario("antigravity", async ({ page, meter, panel }) => {
      for (const state of ["unknown", "signed-in"]) {
        await page.evaluate((value) => {
          window.state.antigravity = value;
          window.state.noQuotas = true;
          return window.readAntigravity();
        }, state);
        // The same login keeps its last limits; an unconfirmed one does not.
        const kept = state === "signed-in";
        await expect(meter).toHaveAttribute("data-state", kept ? "stale" : "unread");
        if (kept) await expect(panel).toContainText("Could not check the limits.");
        else await expect(panel.getByRole("status")).toHaveText("Antigravity: limits unavailable");
        await expect(panel.getByRole("meter")).toHaveCount(kept ? 1 : 0);
        await panelHasFocus(page);
        await page.evaluate(() => {
          window.state.antigravity = "signed-in";
          window.state.noQuotas = false;
        });
        await panel.getByRole("button", { name: "Try again" }).click();
        await expect(meter).toHaveAttribute("data-state", "limits");
        await expect(meter).toHaveAttribute("aria-expanded", "true");
        await expect(panel.getByRole("meter")).toHaveCount(1);
      }
      await page.evaluate(() => {
        window.state.antigravity = "missing";
        return window.readAntigravity();
      });
      await expect(panel).toHaveCount(0);
      await expect(page.locator("[data-usage-meter]").first()).toBeFocused();
    });

    // Gone for good: the last account removed, Antigravity signed out.
    await scenario("anthropic", async ({ page, panel }) => {
      await page.evaluate(() => {
        window.state.rows = window.state.rows.filter((row) => row.provider !== "anthropic");
        window.emitUsage("changed");
      });
      await expect(panel).toHaveCount(0);
      await expect(page.locator("[data-usage-meter]").first()).toBeFocused();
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

import { test, expect, type Locator, type Page } from "@playwright/test";
import { execFileSync } from "node:child_process";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import type { AntigravityAccount } from "../../src/shared/antigravity-account";
import { launchUsageBarApp } from "./usage-bar.fixture";
import { takeScreenshot } from "./screenshot";

// The status bar's usage meters and the panel they open, against a stubbed
// main (DESIGN.md, "Usage in the status bar"). Grok is signed in only through
// its own login, so it has no meter. Fine: every limit in grey, two banked
// ChatGPT resets that cannot be used yet. Busy: Claude's 5-hour limit is at
// 94%, so it is marked and another account with room is offered; ChatGPT's
// week is at 91%, so a reset can be spent, after a confirm that names the
// reset, and the one expiring first is the one sent.

const SHOT_DIR = process.env.CODARA_USAGE_SHOT_DIR ?? "/var/tmp/usage-bar-shots";

async function shoot(page: Page, name: string, target: Locator | { x: number; y: number; width: number; height: number }) {
  await mkdir(SHOT_DIR, { recursive: true });
  const path = join(SHOT_DIR, `${name}.png`);
  if ("screenshot" in target) {
    const box = await target.boundingBox();
    if (!box) throw new Error(`${name}: nothing to shoot`);
    await takeScreenshot(page, {
      path,
      clip: { x: Math.max(0, box.x - 12), y: Math.max(0, box.y - 6), width: box.width + 24, height: box.height + 12 },
    });
  } else {
    await takeScreenshot(page, { path, clip: target });
  }
}

async function statusBar(page: Page) {
  const meters = page.locator("[data-usage-meter]");
  await expect(meters).toHaveCount(2, { timeout: 30_000 });
  const box = await page.locator(".usage-meters").boundingBox();
  return { meters, clip: { x: Math.max(0, box!.x - 380), y: Math.max(0, box!.y - 10), width: 400 + box!.width, height: 38 } };
}

const GEMINI: AntigravityAccount = {
  state: "signed-in",
  email: "google@example.com",
  quotas: [
    { group: "Gemini Models", window: "weekly", remaining: 0.76, resetAt: Date.now() + 6 * 86400000 },
    { group: "Gemini Models", window: "five-hour", remaining: 0.003, resetAt: Date.now() + 3600000 },
    { group: "Claude and GPT models", window: "weekly", remaining: 0 },
  ],
};

test("Antigravity shows only its Gemini limits, in the bar and in its panel", async () => {
  const fixture = await launchUsageBarApp("fine", { antigravity: GEMINI });
  const { page } = fixture;
  try {
    const meters = page.locator("[data-usage-meter]");
    await expect(meters).toHaveCount(3);
    const meter = meters.last();
    await expect(meter).toHaveText("5h>99%7d24%");
    await expect(meter).toHaveAttribute(
      "title",
      /^Antigravity: Gemini 5-hour >99% used, almost used up, resets (tomorrow )?\d\d:\d\d; Gemini week 24% used, resets \w{3} \d\d:\d\d\.$/,
    );
    await shoot(page, "statusbar-antigravity", page.locator(".usage-meters"));
    await page.setViewportSize({ width: 1100, height: 620 });
    await meter.click();
    const panel = page.getByRole("dialog", { name: "Usage", exact: true });
    const section = panel.getByRole("region", { name: "Antigravity usage" });
    await expect(section.locator(".usage-prov__email")).toHaveText("google@example.com");
    await expect(section.getByRole("meter")).toHaveCount(2);
    await expect(section.getByRole("meter", { name: "Gemini week limit used" })).toHaveAttribute("aria-valuenow", "24");
    await expect(section.getByRole("meter", { name: "Gemini 5-hour limit used" })).toHaveAttribute("aria-valuetext", ">99% used, almost used up");
    await expect(section).not.toContainText("GPT");
    await expect(panel.locator("[data-provider]")).toHaveCount(1);
    await expect(section).toBeInViewport({ ratio: 0.99 });
    await shoot(page, "popover-antigravity", panel);
    const claude = meters.first();
    await claude.click();
    await expect(panel).toBeFocused();
    await expect(panel.locator("[data-provider]")).toHaveAttribute("data-provider", "anthropic");
    await expect(meter).toHaveAttribute("aria-expanded", "false");
    await meter.click();
    await page.keyboard.press("Escape");
    await expect(meter).toBeFocused();
    expect((await fixture.requests()).filter((r) => r.channel === "antigravity")).toHaveLength(1);
  } finally {
    await fixture.close();
  }
});

test("Settings chooses which limits the bar shows", async () => {
  test.setTimeout(90_000);
  const fixture = await launchUsageBarApp("busy", { antigravity: GEMINI });
  const { page } = fixture;
  try {
    const meters = page.locator("[data-usage-meter]");
    await expect(meters).toHaveText(["5h94%7d34%", "7d91%", "5h>99%7d24%"], { timeout: 30_000 });
    // ChatGPT has only a weekly limit, so it keeps showing that one.
    const choices = [
      { label: "5-hour", texts: ["5h94%", "7d91%", "5h>99%"] },
      { label: "Weekly", texts: ["7d34%", "7d91%", "7d24%"] },
      { label: "Closest to the limit", texts: ["5h94%", "7d91%", "5h>99%"] },
      { label: "Both limits", texts: ["5h94%7d34%", "7d91%", "5h>99%7d24%"] },
    ];
    for (const { label, texts } of choices) {
      await page.getByRole("button", { name: "Settings", exact: true }).first().click({ force: true });
      const settings = page.getByRole("dialog", { name: "Settings" });
      await settings.getByRole("combobox", { name: "Search settings" }).fill("usage in the status bar");
      await page.keyboard.press("Enter");
      const row = settings.locator('[data-setting="usage-bar-limits"]');
      await row.getByRole("button").click();
      await page.getByRole("option", { name: label, exact: true }).click();
      await expect(row).toContainText(label);
      if (label === "Both limits") await shoot(page, "setting", settings);
      await page.keyboard.press("Escape");
      await expect(settings).toBeHidden();
      await expect(meters).toHaveText(texts);
      await shoot(page, `statusbar-choice-${label.toLowerCase().replaceAll(" ", "-")}`, page.locator(".usage-meters"));
    }
  } finally {
    await fixture.close();
  }
});

test("the meters stay readable in a light theme and fit a narrow window", async () => {
  const fixture = await launchUsageBarApp("busy", { theme: "light", antigravity: GEMINI });
  const { page } = fixture;
  try {
    await expect(page.locator("[data-usage-meter]")).toHaveCount(3, { timeout: 30_000 });
    for (const width of [1512, 1200, 900, 700]) {
      await page.setViewportSize({ width, height: 700 });
      await page.waitForTimeout(300);
      const bar = (await page.locator(".studio-status").boundingBox())!;
      await shoot(page, `statusbar-light-${width}`, bar);
      const fit = await page.locator(".studio-status").evaluate((status) => {
        const box = status.querySelector(".usage-meters")!.getBoundingClientRect();
        const next = status.querySelector(".usage-meters")!.nextElementSibling?.getBoundingClientRect();
        return { overflow: status.scrollWidth - status.clientWidth, covered: next ? box.right - next.left : 0 };
      });
      expect(fit.overflow, `${width}px`).toBeLessThanOrEqual(0);
      expect(fit.covered, `${width}px`).toBeLessThanOrEqual(0.5);
      for (const value of await page.locator(".usage-meter__value").all()) await expect(value).toBeInViewport({ ratio: 1 });
    }
    await page.setViewportSize({ width: 1360, height: 900 });
    await page.locator('[data-usage-meter][data-provider="anthropic"]').click();
    const panel = page.getByRole("dialog", { name: "Usage", exact: true });
    await expect(panel).toBeVisible();
    await page.waitForTimeout(300);
    await shoot(page, "popover-light-claude", panel);
    await page.keyboard.press("Escape");
    await shoot(page, "statusbar-light", page.locator(".usage-meters"));
  } finally {
    await fixture.close();
  }
});

test("the bar's groups keep the workspace and branch readable as the window narrows", async () => {
  const fixture = await launchUsageBarApp("busy", { antigravity: GEMINI });
  const { page } = fixture;
  try {
    const cwd = join((await fixture.app.evaluate(() => process.env.SPARK_USER_DATA_DIR))!, "workspace");
    execFileSync("git", ["init", "-q", "-b", "feat/simple-usage-bar", cwd]);
    await page.reload();
    const field = (name: string) => page.locator(`[data-status-field="${name}"]`);
    await expect(field("BRANCH")).toHaveText("feat/simple-usage-bar", { timeout: 30_000 });
    await expect(page.locator("[data-usage-meter]")).toHaveCount(3, { timeout: 30_000 });
    await expect(field("WORKSPACE")).toHaveAttribute("title", /^Workspace: Usage\nPath: .+\nShell: .+\nOS: \w+$/);
    await expect(page.getByRole("button", { name: /^Status: 0 servers · 0 agents$/ })).toBeVisible();

    const ink = (provider: string) =>
      page.locator(`[data-usage-meter][data-provider="${provider}"]`).evaluate((meter) => {
        return getComputedStyle(meter.querySelector(".usage-meter__mark")!).color;
      });
    const [claude, chatgpt, antigravity] = await Promise.all(["anthropic", "openai-codex", "antigravity"].map(ink));
    expect(new Set([claude, chatgpt, antigravity]).size, "each mark has its own colour").toBe(3);

    for (const width of [2560, 1920, 1440, 1200, 900]) {
      await page.setViewportSize({ width, height: 700 });
      await page.waitForTimeout(200);
      const layout = await page.locator(".studio-status").evaluate((bar) => {
        const edge = bar.getBoundingClientRect();
        const cut = (name: string) => {
          const text = bar.querySelector(`[data-status-field="${name}"] .studio-status__text`)!;
          return text.scrollWidth > text.clientWidth;
        };
        const groups = Array.from(bar.children).map((group) => group.getBoundingClientRect());
        return {
          overflow: bar.scrollWidth - bar.clientWidth,
          cut: cut("WORKSPACE") || cut("BRANCH"),
          pathShown: bar.querySelector('[data-status-field="PATH"]')!.getBoundingClientRect().top < edge.bottom,
          overlap: groups.some((group, index) => index > 0 && group.left < groups[index - 1].right - 0.5),
          end: edge.right - groups[groups.length - 1].right,
        };
      });
      expect(layout, `${width}px`).toMatchObject({ overflow: 0, cut: false, overlap: false, pathShown: width >= 1200 });
      expect(layout.end, `${width}px`).toBeGreaterThanOrEqual(0);
    }
  } finally {
    await fixture.close();
  }
});

test("an expired sign-in keeps its meter and offers to reconnect", async () => {
  const fixture = await launchUsageBarApp("fine", { expiredClaude: true, antigravity: { state: "signed-out" } });
  const { page } = fixture;
  try {
    const claude = page.locator('[data-usage-meter][data-provider="anthropic"]');
    await expect(claude).toHaveText("reconnect");
    await expect(page.locator("[data-usage-meter]")).toHaveCount(2);
    await claude.press("Enter");
    const panel = page.getByRole("dialog", { name: "Usage", exact: true });
    await expect(panel.locator("[data-provider]")).toHaveAttribute("data-provider", "anthropic");
    await expect(panel).toContainText("Claude: sign-in expired");
    await expect(panel.getByRole("button", { name: "Connect" })).toBeVisible();
    await claude.click();
    await expect(panel).toBeHidden();
  } finally {
    await fixture.close();
  }
});

test("with nobody connected the bar shows no usage at all", async () => {
  const fixture = await launchUsageBarApp("fine", { disconnected: true });
  const { page } = fixture;
  try {
    await expect
      .poll(async () => (await fixture.requests()).filter((request) => request.channel === "usage").length, { timeout: 30_000 })
      .toBeGreaterThan(0);
    await page.waitForTimeout(500);
    await expect(page.locator(".studio-status")).toBeVisible();
    await expect(page.locator(".usage-meters")).toHaveCount(0);
    await page.keyboard.press("ControlOrMeta+Shift+U");
    await expect(page.locator("[data-usage-page]")).toBeVisible();
  } finally {
    await fixture.close();
  }
});

test("fine and busy: percentages, a marked limit, switching and a confirmed reset", async () => {
  test.setTimeout(150_000);
  const fixture = await launchUsageBarApp("fine");
  const { page } = fixture;
  try {
    // ── Fine ────────────────────────────────────────────────────────────
    const { meters, clip } = await statusBar(page);
    expect(await meters.evaluateAll((els) => els.map((el) => (el as HTMLElement).dataset.provider))).toEqual([
      "anthropic",
      "openai-codex",
    ]);
    const claudeLine = page.locator('[data-usage-meter][data-provider="anthropic"]');
    // A mark and the numbers, each with its window: no name, no bar. The rest
    // is in the tooltip. A real 0% is a number like any other.
    await expect(meters).toHaveText(["5h42%7d18%", "7d0%"]);
    await expect(claudeLine).toHaveAttribute(
      "title",
      /^Claude · Main: 5-hour 42% used, resets (?:tomorrow )?\d\d:\d\d; Week 18% used, resets \w{3} \d\d:\d\d; Fable week 6% used, resets \w{3} \d\d:\d\d\.$/,
    );
    await expect(meters.locator(".usage-meter__alert")).toHaveCount(0);
    await page.waitForTimeout(400);
    await shoot(page, "statusbar-fine", clip);

    await claudeLine.click();
    const panel = page.getByRole("dialog", { name: "Usage", exact: true });
    await expect(panel).toBeVisible();
    await expect(panel).toHaveClass(/spark-menu/);
    // Missing providers and the other connected meters stay outside.
    await expect(page.locator(".usage-flyout")).toHaveCount(0);
    await expect(panel.locator("[data-provider]")).toHaveAttribute("data-provider", "anthropic");
    const claude = panel.locator('.usage-prov[data-provider="anthropic"]');
    await expect(claude.locator(".usage-prov__acct")).toHaveText("Main");
    const fiveHour = claude.locator('.usage-limit[data-limit="five_hour"]');
    await expect(fiveHour.locator(".usage-limit__lab")).toHaveText("5-hour");
    await expect(fiveHour.locator(".usage-limit__reset")).toHaveText(/^resets (?:tomorrow )?\d\d:\d\d$/);
    await expect(fiveHour.locator(".usage-limit__now")).toHaveText("42%");
    await expect(claude.locator(".usage-limit__lab")).toHaveText(["5-hour", "Week", "Fable week"]);
    await expect(claude.locator(".usage-nudge")).toHaveCount(0);

    await shoot(page, "popover-claude", panel);
    const chatgptLine = page.locator('[data-usage-meter][data-provider="openai-codex"]');
    await chatgptLine.click();
    await expect(panel.locator("[data-provider]")).toHaveAttribute("data-provider", "openai-codex");
    const chatgpt = panel.locator('.usage-prov[data-provider="openai-codex"]');
    await expect(chatgpt.locator(".usage-prov__acct")).toHaveText("Pro");
    await expect(chatgpt.locator(".usage-prov__right")).toHaveText("pro@example.com");
    await expect(chatgpt.locator('.usage-limit[data-limit="secondary"] .usage-limit__now')).toHaveText("0%");
    const resets = chatgpt.getByRole("group", { name: "Banked resets" });
    await expect(resets.locator(".usage-resets__hd")).toHaveText("2resets banked");
    await expect(resets.locator(".usage-credit")).toHaveCount(2);
    await expect(resets.locator(".usage-credit").first()).toHaveAttribute("data-credit-id", "credit-soon");
    await expect(resets.locator(".usage-credit").first()).toHaveClass(/is-soon/);
    await expect(resets.locator(".usage-credit").first()).toContainText(/^Expires (today|tomorrow) \d\d:\d\din 2h 4\dm$/);
    await expect(resets.locator(".usage-credit").nth(1)).toContainText(/^Expires \w{3} \d{1,2} \w{3}, \d\d:\d\din 8d [67]h$/);
    await expect(resets.getByRole("button", { name: "Use a reset" })).toBeDisabled();
    await expect(resets.locator(".usage-resets__note")).toHaveText(
      /^Nothing to reset yet: the week is at 0%\. The one expiring (today|tomorrow) may lapse unused\.$/,
    );

    await expect(panel.getByRole("button", { name: "Usage details" })).toBeVisible();
    await expect(panel.getByRole("button", { name: "Accounts" })).toBeVisible();
    await page.waitForTimeout(300);
    await shoot(page, "popover-fine", panel);

    // The Switch menu lists every account; Escape peels it, then the panel,
    // and focus returns to the meter that opened it.
    await claudeLine.click();
    await claude.getByRole("button", { name: "Switch Claude account" }).click();
    const menu = claude.getByRole("menu", { name: "Claude accounts" });
    await expect(menu.getByRole("menuitemradio")).toHaveCount(3);
    await expect(menu.getByRole("menuitemradio", { name: /Main\b.*Active/ })).toHaveAttribute("aria-checked", "true");
    await expect(menu).toContainText("Claude Code keeps these private");
    await expect(menu).toContainText("main2@example.com · 2% used");
    await page.keyboard.press("ArrowDown");
    await expect(menu.getByRole("menuitemradio").nth(1)).toBeFocused();
    await shoot(page, "popover-switch-menu", panel);
    await page.keyboard.press("Escape");
    await expect(menu).toBeHidden();
    await expect(panel).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(panel).toBeHidden();
    await expect
      .poll(() => page.evaluate(() => (document.activeElement as HTMLElement | null)?.dataset.provider ?? null))
      .toBe("anthropic");
    expect((await fixture.requests()).filter((request) => request.channel === "codex-reset")).toEqual([]);

    // ── Busy ────────────────────────────────────────────────────────────
    await fixture.setState("busy");
    const busyBar = await statusBar(page);
    await expect(busyBar.meters).toHaveText(["5h94%7d34%", "7d91%"]);
    // Only the limit that is nearly used up is marked, and not by colour alone.
    await expect(claudeLine.locator('[data-level="near"]')).toHaveText("5h94%");
    await expect(claudeLine.locator(".usage-meter__alert")).toHaveCount(1);
    await expect(claudeLine).toHaveAttribute("title", /5-hour 94% used, almost used up, resets/);
    await page.waitForTimeout(400);
    await shoot(page, "statusbar-busy", busyBar.clip);

    await claudeLine.click();
    await expect(panel).toBeVisible();
    const busyFive = claude.locator('.usage-limit[data-limit="five_hour"]');
    await expect(busyFive).toHaveAttribute("data-level", "near");
    await expect(busyFive.locator(".usage-limit__now")).toHaveText("94%");
    await expect(busyFive.locator(".usage-limit__reset")).toHaveText(/^almost used upresets (?:tomorrow )?\d\d:\d\d$/);
    await expect(claude.locator(".usage-nudge")).toHaveText(/^Main 2 has 98% left\. Use it for new sessions\.Switch$/);
    await page.waitForTimeout(300);
    await shoot(page, "popover-busy-claude", panel);
    await chatgptLine.click();
    await expect(chatgpt.locator('.usage-limit[data-limit="secondary"]')).toHaveAttribute("data-level", "near");

    // A reset is spent only after the question, which names the reset.
    await resets.getByRole("button", { name: "Use a reset" }).click();
    const confirm = resets.getByRole("group", { name: "Confirm reset" });
    await expect(confirm.locator(".usage-resets__q")).toHaveText("Use 1 of 2 resets now?");
    await expect(confirm.locator(".usage-resets__d")).toHaveText(
      /^ChatGPT's weekly limit goes from 91% back to 0%\. The reset expiring (today|tomorrow) \d\d:\d\d goes first\. This can't be undone\.$/,
    );
    expect((await fixture.requests()).some((request) => request.channel === "codex-reset")).toBe(false);
    // A provider change also dismisses the confirmation. It cannot consume
    // Escape in another panel, or be spent on a later visit without asking.
    await claudeLine.click();
    await page.keyboard.press("Escape");
    await expect(panel).toBeHidden();
    await expect(claudeLine).toBeFocused();
    await chatgptLine.click();
    await expect(confirm).toBeHidden();
    await resets.getByRole("button", { name: "Use a reset" }).click();
    await expect(confirm).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(confirm).toBeHidden();
    await expect(panel).toBeVisible();
    await resets.getByRole("button", { name: "Use a reset" }).click();
    await expect(confirm).toBeVisible();
    await page.waitForTimeout(300);
    await shoot(page, "popover-busy", panel);
    await confirm.getByRole("button", { name: "Use reset" }).click();
    await expect(resets.getByRole("status")).toHaveText("Limits reset. The new figures load in a moment.");
    expect((await fixture.requests()).filter((request) => request.channel === "codex-reset")).toEqual([
      { channel: "codex-reset", input: { profileId: "codex-pro", creditId: "credit-soon" } },
    ]);

    // The nudge's Switch is the same request as Accounts' own.
    await claudeLine.click();
    await claude.locator(".usage-nudge").getByRole("button", { name: "Switch" }).click();
    await expect
      .poll(async () => (await fixture.requests()).filter((request) => request.channel === "make-default"))
      .toEqual([{ channel: "make-default", input: { provider: "anthropic", profileId: "claude-main-2" } }]);
    await expect(claude.locator(".usage-prov__acct")).toHaveText("Main 2");

    // The footer: Accounts in Settings, and the Usage tab.
    await panel.getByRole("button", { name: "Accounts" }).click();
    await expect(panel).toBeHidden();
    const settings = page.getByRole("dialog", { name: "Settings" });
    await expect(settings).toBeVisible();
    await expect(settings.locator('[data-settings-tab="agents"]')).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(settings).toBeHidden();
    await claudeLine.click();
    await panel.getByRole("button", { name: "Usage details" }).click();
    await expect(page.locator("[data-usage-page]")).toBeVisible();

    // A click elsewhere closes the panel.
    await claudeLine.click();
    await expect(panel).toBeVisible();
    await page.mouse.click(10, 400);
    await expect(panel).toBeHidden();
  } finally {
    await fixture.close();
  }
});

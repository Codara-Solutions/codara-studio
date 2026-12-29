import { expect, test, type Page } from "@playwright/test";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";

import { chatRecord } from "./fixtures/inert-chats";
import { launchHome, SESSIONS } from "./home-page.fixture";

// The home page: where nothing runs, and as a tab of its own. HOME_PAGE_SHOTS
// names a folder to keep screenshots in.

const SHOTS = process.env.HOME_PAGE_SHOTS;
const MOD = process.platform === "darwin" ? "Meta" : "Control";

const start = (page: Page) => page.getByRole("region", { name: "Start a session" });
const widgets = (page: Page) => page.getByRole("region", { name: "Widgets" });
const card = (page: Page, name: string) => widgets(page).getByRole("article", { name });
const order = (page: Page) => page.locator("[data-widget]").evaluateAll((cards) => cards.map((item) => item.getAttribute("data-widget")));
const homeTab = (page: Page) => page.getByRole("tab", { name: /^Home/ });

async function shot(page: Page, name: string) {
  if (!SHOTS) return;
  await mkdir(SHOTS, { recursive: true });
  await page.screenshot({ path: join(SHOTS, `${name}.png`), animations: "disabled" });
}

async function ready(page: Page) {
  await expect(start(page).getByRole("combobox")).toBeVisible({ timeout: 30_000 });
  await expect(card(page, "Usage").locator(".home-usage")).toBeVisible({ timeout: 30_000 });
  await expect(card(page, "Claude limits").locator("canvas")).toBeVisible();
}

test("with no tab open, a message starts a chat with it", async () => {
  test.setTimeout(120_000);
  const home = await launchHome();
  try {
    const { page, app } = home;
    await ready(page);
    await expect(start(page).getByRole("heading")).toHaveText("What should we build in sample-shop?");
    const limits = card(page, "Claude limits");
    await expect(limits).toContainText(/\d+%\s*left of week/);
    await expect(limits.getByRole("button", { name: /5-hour/ })).toBeVisible();
    await expect(card(page, "Codex limits")).not.toContainText("5-hour");
    await expect(card(page, "Grok limits")).toHaveCount(0);
    expect((await home.asked()).filter(([channel]) => channel === "home:status")).toEqual([]);
    await expect(start(page).locator(".home-place")).toHaveText(["Current checkout", "feat/coupons"]);
    await shot(page, "home-dark");

    const composer = start(page).getByRole("combobox", { name: "Message Claude Code" });
    await expect(composer).toBeFocused();
    await start(page).getByRole("button", { name: /^Permissions/ }).click();
    await page.getByRole("option", { name: /Bypass permissions/ }).click();
    await expect(start(page).getByRole("button", { name: "Permissions: Bypass permissions (dangerous)" })).toBeVisible();
    await start(page).getByRole("button", { name: /^Model: / }).click();
    await expect(page.getByRole("radiogroup", { name: "Agent" }).getByRole("radio", { name: "Claude Code" })).toBeChecked();
    await shot(page, "home-model-menu");
    await page.getByRole("radiogroup", { name: "Agent" }).getByRole("radio", { name: "Codex" }).click();
    await shot(page, "home-model-menu-codex");
    await page.keyboard.press("Escape");
    await start(page).getByRole("combobox", { name: "Message Codex" }).fill("Add a coupon field to the checkout");
    await page.keyboard.press("Enter");
    await expect.poll(async () => (await chatRecord(app)).sent.map((input) => input.text)).toEqual(["Add a coupon field to the checkout"]);
    const { opened } = await chatRecord(app);
    expect(opened.map((request) => request.runtime)).toEqual(["codex"]);
    await expect(start(page)).toHaveCount(0);
    await expect(page.getByRole("tab", { name: /Codex/ })).toHaveCount(1);
  } finally {
    await home.close();
  }
});

test("Home is one tab per workspace, survives a restart and gives its place to a chat", async () => {
  test.setTimeout(150_000);
  const home = await launchHome();
  try {
    await ready(home.page);
    await start(home.page).getByRole("button", { name: /Open shell/ }).click();
    await expect(start(home.page)).toHaveCount(0);
    const openHome = async () => {
      await home.page.getByRole("button", { name: "New tab", exact: true }).click();
      const menu = home.page.getByRole("menu", { name: "New tab" });
      await expect(menu).toBeVisible();
      await shot(home.page, "new-tab-menu");
      await menu.getByRole("menuitem", { name: "Home" }).click();
    };
    await openHome();
    await expect(homeTab(home.page)).toHaveAttribute("aria-selected", "true");
    await openHome();
    await expect(homeTab(home.page)).toHaveCount(1);
    await home.page.keyboard.press(`${MOD}+Shift+O`);
    await expect(homeTab(home.page)).toHaveCount(1);
    // The layout is saved shortly after it changes.
    await home.page.waitForTimeout(1_500);

    await home.restart();
    await expect(homeTab(home.page)).toHaveCount(1, { timeout: 30_000 });
    await homeTab(home.page).click();
    await ready(home.page);
    const tabs = await home.page.locator("[role=tab][data-tab-id]").count();
    await start(home.page).getByRole("combobox").fill("Say hello");
    await home.page.keyboard.press("Enter");
    await expect.poll(async () => (await chatRecord(home.app)).sent.map((input) => input.text)).toEqual(["Say hello"]);
    await expect(homeTab(home.page)).toHaveCount(0);
    await expect(home.page.locator("[role=tab][data-tab-id]")).toHaveCount(tabs);
  } finally {
    await home.close();
  }
});

test("Past sessions opens a session in Chat or in Terminal", async () => {
  test.setTimeout(120_000);
  const home = await launchHome();
  try {
    const { page, app } = home;
    await ready(page);
    await page.evaluate(() => window.spark.sessionSearch.refresh());
    const list = page.getByRole("dialog", { name: "Past sessions" });
    await start(page).getByRole("button", { name: "Past sessions" }).click();
    await expect(list.locator("[data-session-row]")).toHaveCount(3, { timeout: 30_000 });
    await expect(list.getByRole("tab", { name: "All" })).toBeVisible();
    await shot(page, "past-sessions");
    // By keyboard: the row's Chat button is one ArrowRight from the search box.
    await page.keyboard.type("Checkout rollout");
    await expect(list.locator("[data-session-row]")).toHaveCount(1);
    await page.keyboard.press("ArrowRight");
    await expect(list.getByRole("button", { name: "Chat", exact: true })).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(list).toHaveCount(0);
    await expect.poll(async () => (await chatRecord(app)).opened.map((request) => request.nativeSessionId)).toEqual([SESSIONS.rollout]);

    await page.keyboard.press(`${MOD}+Shift+O`);
    await start(page).getByRole("button", { name: "Past sessions" }).click();
    const invoices = list.locator(`[data-session-row="codex:${SESSIONS.invoices}"]`);
    await invoices.hover();
    await list.getByRole("group", { name: /invoice totals/ }).getByRole("button", { name: "Terminal" }).click();
    await expect(list).toHaveCount(0);
    await expect(page.locator(".xterm")).toBeVisible();
    expect((await chatRecord(app)).opened).toHaveLength(1);
  } finally {
    await home.close();
  }
});

test("widgets are added, removed, moved and resized, and stay so after a restart", async () => {
  test.setTimeout(150_000);
  const home = await launchHome();
  try {
    let page = home.page;
    await ready(page);
    expect(await order(page)).toEqual(["activity", "limits-anthropic", "limits-openai-codex", "usage"]);
    await expect(page.locator(".home-tools")).toHaveCount(0);

    await widgets(page).getByRole("button", { name: "Edit widgets" }).click();
    await card(page, "Activity").getByRole("button", { name: "Make Activity small" }).click();
    await card(page, "Usage").getByRole("button", { name: "Make Usage wide" }).click();
    await card(page, "Usage").getByRole("button", { name: "Move Usage", exact: true }).focus();
    await page.keyboard.press("ArrowLeft");
    await expect(card(page, "Usage").getByRole("button", { name: "Move Usage", exact: true })).toBeFocused();
    expect(await order(page)).toEqual(["activity", "limits-anthropic", "usage", "limits-openai-codex"]);
    await page.waitForTimeout(300);

    // Held by its handle, then by its picture: an open place says where it goes.
    const slot = widgets(page).locator(".home-slot");
    const middle = async (name: string) => {
      const box = (await card(page, name).boundingBox())!;
      return { x: box.x + box.width / 2, y: box.y + box.height / 2, box };
    };
    const still = () => page.waitForFunction(() => document.getAnimations().every((animation) => animation.id !== "home-glide" || animation.playState !== "running"));
    const lift = async (name: string, onto: string, held: "handle" | "picture") => {
      await still();
      const from = await middle(name);
      const to = await middle(onto);
      const grip = held === "handle" ? { x: from.box.x + 40, y: from.box.y + 20 } : { x: from.x, y: from.y + 20 };
      await page.mouse.move(grip.x, grip.y);
      await page.mouse.down();
      await page.mouse.move(grip.x + (to.x - from.x) * 0.9, grip.y + (to.y - from.y) * 0.9, { steps: 12 });
      await expect(slot).toBeVisible();
      await still();
    };
    await lift("Claude limits", "Activity", "handle");
    const open = (await slot.boundingBox())!;
    expect(Math.abs(open.x - (await page.locator(".home-grid").boundingBox())!.x)).toBeLessThan(2);
    await shot(page, "home-dragging");
    await page.keyboard.press("Escape");
    await expect(slot).toHaveCount(0);
    await page.mouse.up();
    expect(await order(page), "Escape puts it back").toEqual(["activity", "limits-anthropic", "usage", "limits-openai-codex"]);
    await expect(widgets(page).getByRole("button", { name: "Done" })).toBeVisible();
    await page.waitForTimeout(300);

    await lift("Claude limits", "Activity", "picture");
    await page.mouse.up();
    await expect(slot).toHaveCount(0);
    expect(await order(page)).toEqual(["limits-anthropic", "activity", "usage", "limits-openai-codex"]);
    await page.waitForTimeout(300);
    await lift("Usage", "Claude limits", "handle");
    await expect(slot).toHaveAttribute("data-size", "wide");
    await page.mouse.up();
    expect(await order(page)).toEqual(["usage", "limits-anthropic", "activity", "limits-openai-codex"]);

    await widgets(page).getByRole("button", { name: "Add widget" }).click();
    const library = page.getByRole("dialog", { name: "Widget library" });
    await library.getByRole("button", { name: "Usage" }).hover();
    await expect(library.locator('.home-card[data-kind="usage"] canvas')).toBeVisible();
    await shot(page, "home-library");
    await library.getByRole("button", { name: "Recent sessions" }).click();
    await expect(library.getByRole("button", { name: "Recent sessions" })).toHaveAttribute("aria-pressed", "true");
    await library.getByRole("button", { name: "Running agents" }).click();
    await library.getByRole("button", { name: "Running agents" }).click();
    await expect(library.getByRole("button", { name: "Running agents" })).toHaveAttribute("aria-pressed", "false");
    await library.getByRole("button", { name: "Done" }).click();
    await expect(library).toHaveCount(0);
    await expect(card(page, "Recent sessions").getByRole("button", { name: /Checkout rollout plan/ })).toBeVisible({ timeout: 30_000 });
    await shot(page, "home-edit");
    await widgets(page).getByRole("button", { name: "Done" }).click();
    const changed = ["usage", "limits-anthropic", "activity", "limits-openai-codex", "sessions"];
    expect(await order(page)).toEqual(changed);
    await page.waitForTimeout(1_000);

    await home.restart();
    page = home.page;
    await ready(page);
    expect(await order(page)).toEqual(changed);
    await expect(card(page, "Usage")).toHaveAttribute("data-size", "wide");
    await widgets(page).getByRole("button", { name: "Edit widgets" }).click();
    await widgets(page).getByRole("button", { name: "Default", exact: true }).click();
    await page.getByRole("menuitem", { name: "Reset to Codara’s default" }).click();
    expect(await order(page)).toEqual(["activity", "limits-anthropic", "limits-openai-codex", "usage"]);
  } finally {
    await home.close();
  }
});

test("each workspace has its own widgets, and a worktree shows its project's", async () => {
  test.setTimeout(150_000);
  const home = await launchHome({ second: true });
  const show = (id: string) => home.page.locator(`[data-workspace-id="${id}"]`).click();
  const title = (name: string) => expect(start(home.page).getByRole("heading")).toHaveText(`What should we build in ${name}?`);
  const all = ["activity", "limits-anthropic", "limits-openai-codex", "usage"];
  const byDefault = async (name: string) => {
    await widgets(home.page).getByRole("button", { name: "Default", exact: true }).click();
    await home.page.getByRole("menuitem", { name }).click();
  };
  try {
    await ready(home.page);
    await widgets(home.page).getByRole("button", { name: "Edit widgets" }).click();
    for (const name of ["Codex limits", "Activity"]) await card(home.page, name).getByRole("button", { name: `Remove ${name}` }).click();
    const own = all.filter((id) => id !== "limits-openai-codex" && id !== "activity");
    await expect.poll(() => order(home.page)).toEqual(own);

    await show("ws-docs");
    await title("docs-site");
    await expect.poll(() => order(home.page)).toEqual(all);
    await widgets(home.page).getByRole("button", { name: "Edit widgets" }).click();
    await card(home.page, "Usage").getByRole("button", { name: "Remove Usage" }).click();
    await show("ws-tree");
    await title("shop-fix");
    await expect.poll(() => order(home.page)).toEqual(own);
    await home.page.waitForTimeout(1_000);

    await home.restart();
    await show("ws-docs");
    await title("docs-site");
    await expect.poll(() => order(home.page), { timeout: 30_000 }).toEqual(all.filter((id) => id !== "usage"));
    await widgets(home.page).getByRole("button", { name: "Edit widgets" }).click();
    await byDefault("Reset to Codara’s default");
    await expect.poll(() => order(home.page)).toEqual(all);
    await show("ws-home");
    await title("sample-shop");
    await expect.poll(() => order(home.page)).toEqual(own);

    // A default of the user's own reaches the pages they never changed, and stays after a restart.
    await widgets(home.page).getByRole("button", { name: "Edit widgets" }).click();
    await widgets(home.page).getByRole("button", { name: "Default", exact: true }).click();
    await shot(home.page, "home-default-menu");
    await home.page.getByRole("menuitem", { name: "Use this page as my default" }).click();
    await expect(widgets(home.page)).toContainText("Workspaces you have not changed show this too.");
    await home.page.waitForTimeout(1_000);
    await home.restart();
    await show("ws-docs");
    await title("docs-site");
    await expect.poll(() => order(home.page), { timeout: 30_000 }).toEqual(own);
    await widgets(home.page).getByRole("button", { name: "Edit widgets" }).click();
    await card(home.page, "Usage").getByRole("button", { name: "Remove Usage" }).click();
    await byDefault("Reset to my default");
    await expect.poll(() => order(home.page)).toEqual(own);
    await byDefault("Reset to Codara’s default");
    await expect.poll(() => order(home.page)).toEqual(all);
  } finally {
    await home.close();
  }
});

test("the page fits a narrow window and the light theme", async () => {
  test.setTimeout(120_000);
  const home = await launchHome({ theme: "light" });
  try {
    const { page } = home;
    await ready(page);
    await shot(page, "home-light");
    await page.setViewportSize({ width: 620, height: 1180 });
    await expect.poll(() => page.locator(".home-card").evaluateAll((cards) => new Set(cards.map((item) => Math.round(item.getBoundingClientRect().left))).size)).toBe(1);
    expect(await page.locator(".home-scroll").evaluate((box) => box.scrollWidth - box.clientWidth)).toBeLessThanOrEqual(0);
    await shot(page, "home-narrow-light");
  } finally {
    await home.close();
  }
});

test("with nothing connected the page says what to do", async () => {
  test.setTimeout(120_000);
  const home = await launchHome({ empty: true });
  try {
    const { page } = home;
    await expect(start(page)).toContainText("Install an agent to get started.", { timeout: 30_000 });
    await expect(start(page).getByRole("combobox")).toHaveCount(0);
    await expect(start(page).getByRole("button", { name: /Open shell/ })).toBeVisible();
    await expect(card(page, "Usage")).toContainText("Nothing used", { timeout: 30_000 });
    expect(await order(page)).toEqual(["activity", "usage"]);
    await shot(page, "home-first-run");
  } finally {
    await home.close();
  }
});

import { expect, type Locator } from "@playwright/test";

/** Picks a row of a browser pane's View menu. */
export async function pickViewRow(pane: Locator, name: string | RegExp): Promise<void> {
  const menu = pane.page().getByRole("menu", { name: "View" });
  // The menu's opening animation can take a click with it: a picked row closes
  // the menu, so ask again while it stays open.
  await expect(async () => {
    if (!(await menu.isVisible())) await pane.locator(".viewer-bar__view").first().click({ timeout: 2_000 });
    await menu.getByRole("menuitem", { name }).click({ timeout: 2_000 });
    await expect(menu).toBeHidden({ timeout: 2_000 });
  }).toPass({ timeout: 20_000 });
}

export const openTabsView = (pane: Locator) => pickViewRow(pane, "Browser tabs and memory");
export const openRecordChoice = (pane: Locator) => pickViewRow(pane, "Record this tab");

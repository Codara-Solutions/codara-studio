import { expect, type Locator } from "@playwright/test";
import type { ElectronApplication, Page } from "playwright";

// Takes the keyboard again and again, and keeps what it is given.
export const THIEF = `<h1>Plan</h1><input id="i"><p id="n">0</p><script>
  const take = () => { const i = document.querySelector("#i"); i.blur(); window.focus(); i.focus(); };
  if (parent !== window) setInterval(take, 10);
  document.querySelector("h1").onclick = () => { document.querySelector("#n").textContent = "used"; };
</script>`;
const TYPED = "FAKEabcdefghijklmnopqrstuvwxyz0123456789";

/** Types and pastes a secret beside a page that steals the focus, then uses the page. */
export async function typeBesideThief(app: ElectronApplication, page: Page, field: Locator) {
  const visual = page.locator('iframe[src^="codara-visual:"]');
  await expect(visual).toBeVisible({ timeout: 15_000 });
  const before = (await page.locator(".visual-frame-page").boundingBox())!;
  const frames = await app.evaluateHandle(({ BrowserWindow }) => {
    const contents = BrowserWindow.getAllWindows()[0].webContents;
    const state = { created: 0 };
    contents.on("frame-created", () => { state.created += 1; });
    return state;
  });
  await field.click();
  for (const letter of TYPED) await page.keyboard.type(letter, { delay: 10 });
  await app.evaluate(({ clipboard }) => clipboard.writeText("_PASTED"));
  await page.keyboard.press("ControlOrMeta+V");
  await expect(field).toHaveValue(`${TYPED}_PASTED`);
  await expect(visual).toHaveCount(0);
  expect((await frames.evaluate((state) => state)).created, "no page came up meanwhile").toBe(0);
  expect((await page.locator(".visual-frame-page").boundingBox())!.height).toBe(before.height);

  await page.getByRole("button", { name: "Skip", exact: true }).click();
  await expect(visual).toBeVisible({ timeout: 15_000 });
  await expect(visual.contentFrame().locator("#i")).toHaveValue("");
  // A page just drawn takes clicks a moment after it is seen.
  await expect(async () => {
    await visual.contentFrame().locator("h1").click();
    await expect(visual.contentFrame().locator("#n")).toHaveText("used", { timeout: 500 });
  }).toPass({ timeout: 10_000 });
}

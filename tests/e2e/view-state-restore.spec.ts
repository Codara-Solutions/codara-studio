import { test, expect, type Page } from "@playwright/test";
import { _electron as electron, type ElectronApplication } from "playwright";
import { createServer, type Server } from "node:http";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Small view state that comes back: Settings reopens on the page it was left
// on (within one run), and after a restart a browser tab keeps its own zoom
// and its Phone, tablet and desktop view, and Find in files keeps its query.
//
// CODARA_VIEW_STATE_SHOTS=<dir> also saves screenshots, at twice the pixels,
// of each view before and after.

const { rpcRaw } = require("../../cli/lib/rpc.cjs");

const SHOTS = process.env.CODARA_VIEW_STATE_SHOTS;
const TITLE = "Restore page";

type Fixture = {
  root: string;
  home: string;
  cwd: string;
  launch: () => Promise<{ app: ElectronApplication; page: Page }>;
};

async function setup(prefix: string): Promise<Fixture> {
  const root = await mkdtemp(join(tmpdir(), prefix));
  const home = join(root, "home");
  const cwd = join(root, "project");
  await mkdir(home, { recursive: true });
  await mkdir(join(cwd, "src"), { recursive: true });
  for (let i = 0; i < 5; i++) {
    await writeFile(join(cwd, "src", `file${i}.ts`), `export const needle${i} = ${i};\n`);
  }
  await writeFile(
    join(home, "spark-state.json"),
    JSON.stringify({ workspaces: [{ id: "ws-view", name: "project", cwd, workers: [] }], activeWorkspaceId: "ws-view" }),
  );
  await writeFile(join(home, "spark-preferences.json"), JSON.stringify({ theme: "dark", onboardingDone: true }));
  const env = {
    ...process.env,
    CODARA_HOME_DIR: home,
    SPARK_HOME_DIR: home,
    SPARK_USER_DATA_DIR: home,
    SPARK_SKIP_LEGACY_MIGRATION: "1",
    SPARK_NO_SHELL_INTEGRATION: "1",
    SPARK_ALLOW_MULTI: "1",
    CODARA_E2E_SEED_TERMINAL: "0",
  };
  const launch = async () => {
    const app = await electron.launch({
      args: [".", ...(SHOTS ? ["--force-device-scale-factor=2"] : [])],
      env,
    });
    const page = await app.firstWindow();
    // Sized as a window, not emulated, so the screenshots keep the window's pixel ratio.
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setContentSize(1400, 900));
    await page.waitForLoadState("domcontentloaded");
    await expect(page.locator('[data-workspace-id="ws-view"]')).toBeVisible({ timeout: 30_000 });
    return { app, page };
  };
  return { root, home, cwd, launch };
}

async function shot(page: Page, name: string): Promise<void> {
  if (!SHOTS) return;
  await mkdir(SHOTS, { recursive: true });
  await page.waitForTimeout(400);
  await page.screenshot({ path: join(SHOTS, `${name}.png`), scale: "device" });
}

/** Waits for a state without failing, so the screenshot that follows shows what came back either way. */
async function settle(check: () => Promise<unknown>, expected: unknown): Promise<void> {
  await expect.poll(check, { timeout: 8_000 }).toEqual(expected).catch(() => undefined);
}

test("Settings reopens on the page it was left on", async () => {
  test.setTimeout(90_000);
  const fixture = await setup("codara-view-settings-");
  let app: ElectronApplication | null = null;
  try {
    let page: Page;
    ({ app, page } = await fixture.launch());
    const nav = page.locator('nav[aria-label="Settings sections"]');
    const current = nav.locator('[aria-current="page"]');
    await page.getByRole("button", { name: "Settings", exact: true }).click();
    await expect(current).toHaveText("General");
    await nav.getByRole("button", { name: "Terminal", exact: true }).click();
    await expect(current).toHaveText("Terminal");
    await shot(page, "settings-left-on-terminal");
    await page.keyboard.press("Escape");
    await expect(nav).toHaveCount(0);

    await page.getByRole("button", { name: "Settings", exact: true }).click();
    await expect(nav).toBeVisible();
    await shot(page, "settings-reopened");
    await expect(current).toHaveText("Terminal");

    // A request for a named page still lands on that page.
    await page.keyboard.press("Escape");
    await expect(nav).toHaveCount(0);
    await page.evaluate(() =>
      window.dispatchEvent(new CustomEvent("spark:open-settings", { detail: { section: "appearance" } })),
    );
    await expect(current).toHaveText("Appearance");
  } finally {
    await app?.close();
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test("a browser tab keeps its zoom and device view after a restart", async () => {
  test.setTimeout(180_000);
  const fixture = await setup("codara-view-browser-");
  const server: Server = createServer((_req, res) =>
    res
      .writeHead(200, { "content-type": "text/html" })
      .end(`<!doctype html><html><head><title>${TITLE}</title></head><body style="font:16px sans-serif;margin:24px"><h1 id="top">${TITLE}</h1><p>Some text to zoom.</p></body></html>`),
  );
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  let app: ElectronApplication | null = null;
  try {
    let page: Page;
    ({ app, page } = await fixture.launch());
    const request = async (method: string, params: Record<string, unknown> = {}) => {
      const response = await rpcRaw({ home: fixture.home }, method, params, { timeoutMs: 15_000 });
      if (response.error) throw new Error(response.error.message);
      return response.result;
    };
    await expect.poll(async () => request("app.info").then(() => true).catch(() => false), { timeout: 30_000 }).toBe(true);
    await request("preview.navigate", { url: `${origin}/` });
    await request("preview.wait_for", { selector: "#top" });
    // Locators of the window on screen: a restart opens a new one.
    const tab = () => page.locator('[role="tab"][data-tab-id]').filter({ hasText: /127\.0\.0\.1|Restore page/ }).first();
    const pane = () => page.locator("[data-browser-pane]:visible");
    const level = () => pane().getByTestId("viewer-zoom-level");
    const chip = () => pane().getByTestId("page-zoom");
    const deviceView = () => page.getByTestId("responsive-view");
    const toggleDeviceView = async () => {
      await pane().getByRole("button", { name: "More browser tools" }).click();
      await page.getByRole("menuitemcheckbox", { name: "Phone, tablet and desktop" }).click();
    };
    // The tab's own page, not one of the device view's frames.
    const pageZoom = () =>
      pane().locator("webview").first().evaluate((el) => {
        const view = el as unknown as { getZoomFactor: () => number };
        return Math.round(view.getZoomFactor() * 1000) / 1000;
      });
    await tab().click();
    await expect(pane()).toHaveCount(1);

    // Two zoom steps in the page: 110%, then 125%.
    const box = (await pane().locator("webview").first().boundingBox())!;
    await page.mouse.click(box.x + box.width - 40, box.y + box.height - 40);
    for (const expected of ["110%", "125%"]) {
      const sent = await app.evaluate(({ webContents }, wanted) => {
        const guest = webContents.getAllWebContents().find((wc) => wc.getType() === "webview" && wc.getTitle() === wanted);
        if (!guest) return false;
        guest.focus();
        const modifiers = [process.platform === "darwin" ? "meta" : "control"] as Array<"meta" | "control">;
        guest.sendInputEvent({ type: "keyDown", keyCode: "=", modifiers });
        guest.sendInputEvent({ type: "keyUp", keyCode: "=", modifiers });
        return true;
      }, TITLE);
      expect(sent).toBe(true);
      await expect(level()).toHaveText(expected);
    }
    await expect.poll(pageZoom).toBe(1.25);
    await toggleDeviceView();
    await expect(deviceView()).toBeVisible();
    await shot(page, "browser-before-restart");

    await app.close();
    app = null;
    ({ app, page } = await fixture.launch());
    await tab().click();
    await expect(pane()).toHaveCount(1);
    await settle(async () => [await level().textContent({ timeout: 500 }).catch(() => null), await deviceView().count()], ["125%", 1]);
    await shot(page, "browser-after-restart");
    await expect(level()).toHaveText("125%");
    await expect.poll(pageZoom).toBe(1.25);
    await expect(deviceView()).toBeVisible();

    // Back to 100% and the device view off: that is what the next start shows.
    await chip().click();
    await expect(chip()).toHaveCount(0);
    await toggleDeviceView();
    await expect(deviceView()).toHaveCount(0);
    await app.close();
    app = null;
    ({ app, page } = await fixture.launch());
    await tab().click();
    await expect(pane()).toHaveCount(1);
    await expect.poll(pageZoom).toBe(1);
    await expect(chip()).toHaveCount(0);
    await expect(deviceView()).toHaveCount(0);
  } finally {
    await app?.close();
    await new Promise<void>((done) => server.close(() => done()));
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test("Find in files keeps its query after a restart", async () => {
  test.setTimeout(120_000);
  const fixture = await setup("codara-view-search-");
  let app: ElectronApplication | null = null;
  try {
    let page: Page;
    ({ app, page } = await fixture.launch());
    // Locators of the window on screen: a restart opens a new one.
    const dialog = () => page.getByRole("dialog", { name: "Search in files" });
    const input = () => page.getByPlaceholder("Search in files…");
    await page.keyboard.press("Control+Shift+F");
    await input().fill("export const needle");
    await expect(dialog()).toContainText("file4.ts");
    await shot(page, "search-before-restart");
    await page.keyboard.press("Escape");
    await expect(dialog()).toHaveCount(0);

    await app.close();
    app = null;
    ({ app, page } = await fixture.launch());
    await page.keyboard.press("Control+Shift+F");
    await expect(input()).toBeVisible();
    await settle(async () => (await dialog().textContent())?.includes("file4.ts") ?? false, true);
    await shot(page, "search-after-restart");
    await expect(input()).toHaveValue("export const needle");
    // The search runs again, so its results are back too.
    await expect(dialog()).toContainText("file4.ts");
  } finally {
    await app?.close();
    await rm(fixture.root, { recursive: true, force: true });
  }
});

import { test, expect, type ElectronApplication, type Page } from "@playwright/test";
import { _electron as electron } from "playwright";
import { createServer, type Server } from "node:http";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

// The browser's zoom settings (Settings, Browser, Zoom; DESIGN.md "Browser
// default zoom"). With Default zoom at 110% a new browser tab opens at 110%,
// on its chip and in the page, and a reset goes back to 110%. An agent's
// screenshot and a click at a point in it are not shifted by that zoom. With
// a zoom applying to this tab, a second tab on the same site opens at the
// default, and a tab keeps its own level (100% too) when the default changes
// and after a restart. With the whole site, a level set on a site is there in a new tab
// on it and after a restart, and another site opens at the default.
//
// BROWSER_ZOOM_SETTINGS_SHOTS=<dir> also saves the Settings rows, dark and
// light, at the default and the minimum window width.

const { rpcRaw } = require("../../cli/lib/rpc.cjs");

const SHOTS = process.env.BROWSER_ZOOM_SETTINGS_SHOTS;

function pageHtml(title: string): string {
  return `<!doctype html><html><head><title>${title}</title></head>
<body style="font:16px sans-serif;margin:24px;background:#fff">
<h1>${title}</h1><p id="hits">0</p>
<button id="hit" style="position:absolute;left:400px;top:200px;width:40px;height:80px;border:0;padding:0;background:#ff0000"
  onclick="document.getElementById('hits').textContent = String(Number(document.getElementById('hits').textContent) + 1)"></button>
</body></html>`;
}

interface Launched {
  app: ElectronApplication;
  page: Page;
}

async function launch(home: string): Promise<Launched> {
  const app = await electron.launch({
    args: ["."],
    env: {
      ...process.env,
      CODARA_HOME_DIR: home,
      SPARK_HOME_DIR: home,
      SPARK_USER_DATA_DIR: home,
      SPARK_SKIP_LEGACY_MIGRATION: "1",
      SPARK_NO_SHELL_INTEGRATION: "1",
      SPARK_ALLOW_MULTI: "1",
      CODARA_E2E_SEED_TERMINAL: "0",
    },
  });
  const page = await app.firstWindow();
  await expect(page.locator('[data-workspace-id="ws-default-zoom"]')).toBeVisible({ timeout: 30_000 });
  await sizeWindow(app, page, 1400);
  return { app, page };
}

/** Sizes the real window: a browser tab's page keeps the window's real size. */
async function sizeWindow(app: ElectronApplication, page: Page, width: number, height = 900): Promise<void> {
  await app.evaluate(({ BrowserWindow }, [w, h]) => BrowserWindow.getAllWindows()[0]?.setContentSize(w, h), [width, height]);
  await expect.poll(() => page.evaluate(() => window.innerWidth)).toBe(width);
}

async function guestZoom(app: ElectronApplication, title: string): Promise<number | null> {
  return app.evaluate(({ webContents }, wanted) => {
    const guest = webContents.getAllWebContents().find((wc) => wc.getType() === "webview" && wc.getTitle() === wanted);
    return guest ? Math.round(guest.getZoomFactor() * 1000) / 1000 : null;
  }, title);
}

async function inGuest<T>(app: ElectronApplication, title: string, script: string): Promise<T> {
  return app.evaluate(
    async ({ webContents }, [wanted, js]) => {
      const guest = webContents.getAllWebContents().find((wc) => wc.getType() === "webview" && wc.getTitle() === wanted);
      if (!guest) throw new Error(`no page titled ${wanted}`);
      return guest.executeJavaScript(js);
    },
    [title, script] as const,
  ) as Promise<T>;
}

/** Opens a browser tab from New tab, as a person does; returns its tab id. */
async function openBrowserTab(app: ElectronApplication, page: Page, url: string, title: string): Promise<string> {
  await page.getByRole("button", { name: "New tab", exact: true }).dispatchEvent("click");
  await page.getByText("Browser", { exact: true }).dispatchEvent("click");
  const tabId = (await page.locator('[data-tab-id][role="tab"][aria-selected="true"]').getAttribute("data-tab-id"))!;
  const address = page.locator(`[data-tab-content="${tabId}"]`).getByPlaceholder("http://localhost:3000");
  await expect(address).toBeVisible({ timeout: 10_000 });
  await address.fill(url);
  await address.press("Enter");
  await expect.poll(() => guestZoom(app, title), { timeout: 20_000 }).not.toBeNull();
  return tabId;
}

function chipOf(page: Page, tabId: string) {
  return page.locator(`[data-tab-content="${tabId}"]`).getByTestId("viewer-zoom-level");
}

async function showTab(page: Page, tabId: string): Promise<void> {
  await page.locator(`[role="tab"][data-tab-id="${tabId}"]`).click();
  await expect(page.locator(`[role="tab"][data-tab-id="${tabId}"]`)).toHaveAttribute("aria-selected", "true");
}

async function zoomIn(page: Page, tabId: string, level: string, row: "Zoom in" | "Zoom out" = "Zoom in"): Promise<void> {
  const toolbar = page.locator(`[data-tab-content="${tabId}"]`).getByTestId("preview-toolbar");
  const menu = page.getByRole("menu", { name: "View" });
  await toolbar.locator(".viewer-bar__view").click();
  await expect(menu).toBeVisible();
  await menu.getByRole("menuitem", { name: row }).click();
  await expect(chipOf(page, tabId)).toHaveText(level);
  await page.keyboard.press("Escape");
  await expect(menu).toHaveCount(0);
}

async function openBrowserSettings(page: Page) {
  await page.getByRole("button", { name: "Settings", exact: true }).click({ force: true });
  const dialog = page.getByRole("dialog", { name: "Settings" });
  await expect(dialog).toBeVisible();
  await dialog.getByRole("combobox", { name: "Search settings" }).fill("default zoom");
  await page.keyboard.press("Enter");
  await expect(dialog.locator(".st-topbar__title")).toHaveText("Browser");
  return dialog;
}

async function choose(page: Page, setting: string, option: string, pref: string, value: unknown): Promise<void> {
  const dialog = await openBrowserSettings(page);
  const control = dialog.locator(`[data-setting="${setting}"]`);
  await control.scrollIntoViewIfNeeded();
  await control.getByRole("button").click();
  await control.getByRole("option", { name: option, exact: true }).click();
  await expect(control.getByRole("button")).toHaveText(new RegExp(option));
  await expect
    .poll(async () => ((await page.evaluate(() => window.spark.preferences.load())) as unknown as Record<string, unknown>)[pref])
    .toBe(value);
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
}

async function setTheme(page: Page, mode: "light" | "dark"): Promise<void> {
  const id = mode === "light" ? "codara-daylight" : "codara-classic";
  await page.evaluate(
    ([themeMode, themeId]) => {
      const root = document.documentElement;
      root.classList.remove("light", "dark", "theme-codara-daylight", "theme-codara-classic");
      root.classList.add(themeMode, `theme-${themeId}`);
      root.dataset.theme = themeId;
      root.dataset.themeMode = themeMode;
      root.style.setProperty("color-scheme", themeMode);
    },
    [mode, id] as const,
  );
}

test("a browser tab opens at the default zoom, resets to it, and a zoom can belong to the whole site", async () => {
  test.setTimeout(300_000);
  const root = await mkdtemp(join(tmpdir(), "codara-browser-default-zoom-"));
  const home = join(root, "home");
  const cwd = join(root, "project");
  await mkdir(home, { recursive: true });
  await mkdir(cwd, { recursive: true });
  await writeFile(
    join(home, "spark-state.json"),
    JSON.stringify({
      workspaces: [{ id: "ws-default-zoom", name: "Zoom web", cwd, color: "#42D6C7", workers: [] }],
      activeWorkspaceId: "ws-default-zoom",
    }),
  );
  await writeFile(join(home, "spark-preferences.json"), JSON.stringify({ theme: "dark" }));
  const server: Server = createServer((req, res) => {
    if (req.url === "/favicon.ico") return void res.writeHead(404).end();
    // A page that takes its time, to step the zoom before it is ready.
    if (req.url === "/slow")
      return void setTimeout(() => res.writeHead(200, { "content-type": "text/html" }).end(pageHtml("Page /slow")), 8_000);
    res.writeHead(200, { "content-type": "text/html" }).end(pageHtml(`Page ${req.url}`));
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const port = (server.address() as { port: number }).port;
  // Two sites on one server: Chromium keys a zoom by host.
  const siteOne = `http://127.0.0.1:${port}`;
  const siteTwo = `http://localhost:${port}`;
  let launched: Launched | null = await launch(home);
  try {
    let { app, page } = launched;

    // Settings, Browser: the two rows, at their defaults.
    const dialog = await openBrowserSettings(page);
    const defaultRow = dialog.locator('[data-setting="browser-default-zoom"]');
    const scopeRow = dialog.locator('[data-setting="browser-zoom-scope"]');
    await defaultRow.scrollIntoViewIfNeeded();
    await expect(defaultRow.getByRole("button")).toHaveText(/100%/);
    await expect(scopeRow.getByRole("button")).toHaveText(/This tab/);
    if (SHOTS) {
      await mkdir(SHOTS, { recursive: true });
      const section = dialog.locator('[data-setting-anchor="Zoom"]');
      for (const mode of ["dark", "light"] as const) {
        await setTheme(page, mode);
        for (const [label, width, height] of [["default", 1400, 900], ["min", 720, 600]] as const) {
          await sizeWindow(app, page, width, height);
          await section.scrollIntoViewIfNeeded();
          await page.waitForTimeout(300);
          await page.screenshot({ path: join(SHOTS, `browser-zoom-settings-${mode}-${label}.png`) });
        }
      }
      await setTheme(page, "dark");
      await sizeWindow(app, page, 1400);
    }
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    await choose(page, "browser-default-zoom", "110%", "browserDefaultZoom", 1.1);

    // A new tab opens at the default, on its chip and in the page.
    const a = await openBrowserTab(app, page, `${siteOne}/a`, "Page /a");
    await expect(chipOf(page, a)).toHaveText("110%");
    await expect.poll(() => guestZoom(app, "Page /a")).toBe(1.1);
    const webview = page.locator(`[data-tab-content="${a}"] webview`);
    const viewWidth = (await webview.boundingBox())!.width;
    const cssWidth = await inGuest<number>(app, "Page /a", "window.innerWidth");
    expect(Math.abs(cssWidth * 1.1 - viewWidth)).toBeLessThan(2);
    await expect(chipOf(page, a)).toHaveAttribute("title", /Click to reset to 110%$/);

    // The agent's tools at 110%: a screenshot shows the button where the page
    // has it, and a click at that point lands on it (the button is narrow
    // enough that an unscaled click misses it).
    const request = async (method: string, params: Record<string, unknown> = {}) => {
      const response = await rpcRaw({ home }, method, params, { timeoutMs: 15_000 });
      if (response.error) throw new Error(response.error.message);
      return response.result;
    };
    await expect.poll(async () => request("app.info").then(() => true).catch(() => false), { timeout: 30_000 }).toBe(true);
    const box = await inGuest<{ x: number; y: number }>(
      app,
      "Page /a",
      "(() => { const r = document.getElementById('hit').getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()",
    );
    const shot = (await request("preview.screenshot", { tabId: a, format: "png" })) as {
      dataUrl: string;
      viewport: { width: number; height: number };
      scale: { x: number; y: number };
    };
    expect(shot.viewport.width).toBe(cssWidth);
    const red = (x: number, y: number) =>
      app.evaluate(
        ({ nativeImage }, [url, px, py]) => {
          const image = nativeImage.createFromDataURL(url);
          const bitmap = image.toBitmap();
          const i = (Math.round(py) * image.getSize().width + Math.round(px)) * 4;
          // BGRA.
          return bitmap[i + 2] > 200 && bitmap[i + 1] < 60 && bitmap[i] < 60;
        },
        [shot.dataUrl, x * shot.scale.x, y * shot.scale.y] as const,
      );
    expect(await red(box.x, box.y)).toBe(true);
    expect(await red(box.x + 60, box.y)).toBe(false);
    await request("preview.mouse", { tabId: a, x: box.x, y: box.y, action: "click" });
    await expect.poll(() => inGuest<string>(app, "Page /a", "document.getElementById('hits').textContent")).toBe("1");

    // A reset goes back to the default, not to 100%.
    await zoomIn(page, a, "125%");
    await expect.poll(() => guestZoom(app, "Page /a")).toBe(1.25);
    await chipOf(page, a).click();
    await expect(chipOf(page, a)).toHaveText("110%");
    await expect.poll(() => guestZoom(app, "Page /a")).toBe(1.1);
    // Ctrl+0 too, from the address bar.
    await zoomIn(page, a, "125%");
    await page.locator(`[data-tab-content="${a}"]`).getByPlaceholder("http://localhost:3000").click();
    await page.keyboard.press(process.platform === "darwin" ? "Meta+0" : "Control+0");
    await expect(chipOf(page, a)).toHaveText("110%");
    await expect.poll(() => guestZoom(app, "Page /a")).toBe(1.1);

    // This tab: a level is not shared with another tab on the same site.
    await zoomIn(page, a, "125%");
    const b = await openBrowserTab(app, page, `${siteOne}/b`, "Page /b");
    await expect(chipOf(page, b)).toHaveText("110%");
    await expect.poll(() => guestZoom(app, "Page /b")).toBe(1.1);
    await showTab(page, a);
    await expect(chipOf(page, a)).toHaveText("125%");
    await expect.poll(() => guestZoom(app, "Page /a")).toBe(1.25);

    // A tab that has its own level keeps it when the default changes, 100%
    // too; only a new tab opens at the new default.
    await showTab(page, b);
    await zoomIn(page, b, "100%", "Zoom out");
    await choose(page, "browser-default-zoom", "125%", "browserDefaultZoom", 1.25);
    await expect(chipOf(page, b)).toHaveText("100%");
    await expect.poll(() => guestZoom(app, "Page /b")).toBe(1);
    await expect(chipOf(page, b)).toHaveAttribute("title", /Click to reset to 125%$/);
    const h = await openBrowserTab(app, page, `${siteTwo}/h`, "Page /h");
    await expect(chipOf(page, h)).toHaveText("125%");
    await expect.poll(() => guestZoom(app, "Page /h")).toBe(1.25);
    await choose(page, "browser-default-zoom", "110%", "browserDefaultZoom", 1.1);
    await expect(chipOf(page, h)).toHaveText("125%");

    // After a restart each tab comes back at its own level, 100% included,
    // not at the default.
    await app.close();
    launched = null;
    launched = await launch(home);
    ({ app, page } = launched);
    await showTab(page, b);
    await expect(chipOf(page, b)).toHaveText("100%");
    await expect.poll(() => guestZoom(app, "Page /b")).toBe(1);
    await showTab(page, h);
    await expect(chipOf(page, h)).toHaveText("125%");
    await expect.poll(() => guestZoom(app, "Page /h")).toBe(1.25);
    await showTab(page, a);
    await expect(chipOf(page, a)).toHaveText("125%");
    await expect.poll(() => guestZoom(app, "Page /a")).toBe(1.25);

    // The whole site: a site with no level of its own shows the default; a
    // level set there is there in a new tab on it; another site opens at
    // the default.
    await choose(page, "browser-zoom-scope", "The whole site", "browserZoomScope", "site");
    await expect(chipOf(page, a)).toHaveText("110%");
    await expect.poll(() => guestZoom(app, "Page /a")).toBe(1.1);
    await zoomIn(page, a, "125%");
    const c = await openBrowserTab(app, page, `${siteOne}/c`, "Page /c");
    await expect(chipOf(page, c)).toHaveText("125%");
    await expect.poll(() => guestZoom(app, "Page /c")).toBe(1.25);
    const d = await openBrowserTab(app, page, `${siteTwo}/d`, "Page /d");
    await expect(chipOf(page, d)).toHaveText("110%");
    await expect.poll(() => guestZoom(app, "Page /d")).toBe(1.1);
    await showTab(page, b);
    await expect(chipOf(page, b)).toHaveText("125%");

    // After a restart the site keeps its level; the other site has none.
    await app.close();
    launched = null;
    launched = await launch(home);
    ({ app, page } = launched);
    const e = await openBrowserTab(app, page, `${siteOne}/e`, "Page /e");
    await expect(chipOf(page, e)).toHaveText("125%");
    await expect.poll(() => guestZoom(app, "Page /e")).toBe(1.25);
    const f = await openBrowserTab(app, page, `${siteTwo}/f`, "Page /f");
    await expect(chipOf(page, f)).toHaveText("110%");
    await expect.poll(() => guestZoom(app, "Page /f")).toBe(1.1);

    // A reset on the site forgets its level: the next tab there opens at the default.
    await showTab(page, e);
    await expect(chipOf(page, e)).toHaveText("125%");
    await chipOf(page, e).click();
    await expect(chipOf(page, e)).toHaveText("110%");
    const g = await openBrowserTab(app, page, `${siteOne}/g`, "Page /g");
    await expect(chipOf(page, g)).toHaveText("110%");
    await expect.poll(() => guestZoom(app, "Page /g")).toBe(1.1);

    // A step taken while the page is still loading is the site's once it
    // loads, not lost to the site's own level.
    await page.getByRole("button", { name: "New tab", exact: true }).dispatchEvent("click");
    await page.getByText("Browser", { exact: true }).dispatchEvent("click");
    const slow = (await page.locator('[data-tab-id][role="tab"][aria-selected="true"]').getAttribute("data-tab-id"))!;
    const slowAddress = page.locator(`[data-tab-content="${slow}"]`).getByPlaceholder("http://localhost:3000");
    await expect(slowAddress).toBeVisible({ timeout: 10_000 });
    await slowAddress.fill(`${siteOne}/slow`);
    await slowAddress.press("Enter");
    await expect(chipOf(page, slow)).toHaveText("110%");
    await zoomIn(page, slow, "125%");
    expect(await guestZoom(app, "Page /slow")).toBeNull();
    await expect.poll(() => guestZoom(app, "Page /slow"), { timeout: 20_000 }).toBe(1.25);
    await expect(chipOf(page, slow)).toHaveText("125%");
    const later = await openBrowserTab(app, page, `${siteOne}/later`, "Page /later");
    await expect(chipOf(page, later)).toHaveText("125%");
  } finally {
    await launched?.app.close();
    server.closeAllConnections();
    await new Promise((done) => server.close(done));
    await rm(root, { recursive: true, force: true });
  }
});

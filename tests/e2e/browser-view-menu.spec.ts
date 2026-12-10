import { test, expect, type ElectronApplication, type Page } from "@playwright/test";
import { _electron as electron } from "playwright";
import { createServer, type Server } from "node:http";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

// The browser pane's bar and View menu (DESIGN.md, "Viewer bar and View
// menu"): the address bar and its tools stay, More became View, full screen
// moved into it, and the zoom chip shows at 100% too. Every action the old
// More menu, bar button, Shift-click and keys offered is a row that works:
// the zoom steps and the chip's reset, the sizes view and its colour scheme,
// full screen, both tab id copies, the system browser, find, reload without
// cache and developer tools. The menu by keyboard, focus back on View after
// Escape and on the page after a zoom step, the menu going with its hidden
// tab, and the narrow pane where View is its eye and arrow. The tab id shows
// on its row; the chip and the zoom row say a click resets to 100%, and show
// while the page loads and after it crashed; a mouse open after Escape draws
// no focus ring on the first row. A zoom step taken before the tab's zoom
// has loaded runs once it has, instead of being lost. With
// BROWSER_MENU_SHOTS set to a folder it saves the bar and the open menu,
// dark and light, at the default width and in a 480 px pane.

const SHOTS = process.env.BROWSER_MENU_SHOTS;
const TITLE = "Northwind Labs";

function html(title: string): string {
  return `<!doctype html><html><head><title>${title}</title><style>
    body { margin: 0; font-family: Inter, system-ui, sans-serif; background: #0e1118; color: #e8eaf0; }
    header { padding: 22px 48px; font-size: 20px; font-weight: 700; color: #6fe0cc; border-bottom: 1px solid #2a2f3a; }
    h1 { margin: 64px 48px 12px; font-size: 44px; } p { margin: 0 48px; color: #9aa3b2; font-size: 18px; }
  </style></head><body><header>${title}</header><h1>Ship small, ship often</h1>
  <p>A made-up landing page served on localhost, with a needle to find.</p></body></html>`;
}

interface Fixture {
  app: ElectronApplication;
  page: Page;
  url: string;
  /** The Cache-Control of each request for the page, in order. */
  loads: string[];
  /** Requests for /held waiting for an answer. */
  waiting: () => number;
  /** Answers the requests for /held, which wait until this is called. */
  release: () => void;
  close: () => Promise<void>;
}

async function launch(): Promise<Fixture> {
  const root = await mkdtemp(join(tmpdir(), "codara-browser-view-menu-"));
  const home = join(root, "home");
  const workspaceDir = join(root, "workspace");
  await mkdir(home);
  await mkdir(workspaceDir);
  await writeFile(
    join(home, "spark-state.json"),
    JSON.stringify({
      activeWorkspaceId: "ws-menu",
      workspaces: [{ id: "ws-menu", name: "Menu web", cwd: workspaceDir, color: "#42D6C7", workers: [] }],
    }),
  );
  const loads: string[] = [];
  const held: Array<() => void> = [];
  const server: Server = createServer((req, res) => {
    if (req.url === "/favicon.ico") return void res.writeHead(404).end();
    if (req.url === "/held") {
      held.push(() => res.writeHead(200, { "content-type": "text/html" }).end(html("Held page")));
      return;
    }
    loads.push(String(req.headers["cache-control"] ?? ""));
    res.writeHead(200, { "content-type": "text/html", "cache-control": "max-age=3600" });
    res.end(html(req.url === "/other" ? "Other page" : TITLE));
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/`;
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
    },
  });
  const page = await app.firstWindow();
  await expect(page.getByText("Menu web", { exact: true }).first()).toBeVisible({ timeout: 30_000 });
  const fixture = {
    app,
    page,
    url,
    loads,
    waiting: () => held.length,
    release: () => held.splice(0).forEach((answer) => answer()),
    close: async () => {
      await app.close();
      held.splice(0);
      server.closeAllConnections();
      await new Promise((done) => server.close(done));
      await rm(root, { recursive: true, force: true });
    },
  };
  await sizeWindow(fixture, 1400);
  return fixture;
}

/**
 * Sizes the real window. Playwright's viewport is an emulation of the app's
 * page only: a browser tab's own page keeps the window's real size and is
 * drawn shifted, so this spec never uses it.
 */
async function sizeWindow(fixture: Pick<Fixture, "app" | "page">, width: number, height = 900) {
  await fixture.app.evaluate(({ BrowserWindow }, [w, h]) => BrowserWindow.getAllWindows()[0]?.setContentSize(w, h), [width, height]);
  await expect.poll(() => fixture.page.evaluate(() => window.innerWidth)).toBe(width);
}

async function openBrowserTab(fixture: Fixture, path: string, title: string | null): Promise<string> {
  const { page } = fixture;
  await page.getByRole("button", { name: "New tab", exact: true }).dispatchEvent("click");
  await page.getByText("Browser", { exact: true }).dispatchEvent("click");
  const tabId = (await page.locator('[data-tab-id][role="tab"][aria-selected="true"]').getAttribute("data-tab-id"))!;
  const address = page.locator(`[data-tab-content="${tabId}"]`).getByPlaceholder("http://localhost:3000");
  await expect(address).toBeVisible({ timeout: 10_000 });
  await address.fill(fixture.url + path);
  await address.press("Enter");
  if (title) await expect.poll(() => guestZoom(fixture.app, title), { timeout: 20_000 }).not.toBeNull();
  return tabId;
}

/** A page's zoom factor, read from main. Null until the page is there. */
function guestZoom(app: ElectronApplication, title: string): Promise<number | null> {
  return app.evaluate(({ webContents }, wanted) => {
    const guest = webContents.getAllWebContents().find((wc) => wc.getType() === "webview" && wc.getTitle() === wanted);
    return guest ? Math.round(guest.getZoomFactor() * 1000) / 1000 : null;
  }, title);
}

async function setTheme(page: Page, mode: "dark" | "light") {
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

test("a zoom step taken before the tab's zoom has loaded is kept, not lost", async () => {
  test.setTimeout(90_000);
  const fixture = await launch();
  const { app, page } = fixture;
  try {
    // The tab's zoom loads on its own (BrowserPageZoom is a separate chunk).
    // Held here, as a slow disk or a busy machine holds it, the chip and the
    // zoom row already show the tab's level. Right after boot a main-process
    // evaluate can fail ("Resulting promise was garbage collected") although
    // its body ran, as crash-diagnostics.spec.ts notes: this one keeps its
    // state on globalThis, so it is repeated until it answers.
    await expect(async () => {
      await app.evaluate(({ BrowserWindow }) => {
        const g = globalThis as unknown as { __zoomChunk?: { asked: number; waiting: Array<() => void>; release: () => void } };
        const held = (g.__zoomChunk ??= {
          asked: 0,
          waiting: [],
          release: () => held.waiting.splice(0).forEach((go) => go()),
        });
        BrowserWindow.getAllWindows()[0]!.webContents.session.webRequest.onBeforeRequest((details, callback) => {
          if (!/\/BrowserPageZoom-[^/]*\.js$/.test(details.url)) return callback({});
          held.asked += 1;
          held.waiting.push(() => callback({}));
        });
      });
    }).toPass({ timeout: 10_000 });
    const asked = () => app.evaluate(() => (globalThis as unknown as { __zoomChunk: { asked: number } }).__zoomChunk.asked);
    const tabId = await openBrowserTab(fixture, "", TITLE);
    await expect.poll(asked, { message: "the zoom chunk was asked for, and is held" }).toBeGreaterThan(0);
    const toolbar = page.locator(`[data-tab-content="${tabId}"]`).getByTestId("preview-toolbar");
    const chip = toolbar.getByTestId("viewer-zoom-level");
    const menu = page.getByRole("menu", { name: "View" });
    await expect(chip).toHaveText("100%");
    await toolbar.locator(".viewer-bar__view").click();
    await menu.getByRole("menuitem", { name: "Zoom in" }).click();
    expect(await guestZoom(app, TITLE)).toBe(1);
    // Once the zoom is there, the step runs: the click was not lost.
    await expect(async () => {
      await app.evaluate(() => (globalThis as unknown as { __zoomChunk: { release: () => void } }).__zoomChunk.release());
    }).toPass({ timeout: 10_000 });
    await expect(chip).toHaveText("110%");
    await expect(menu.getByRole("menuitem", { name: "Zoom 110%, reset" })).toBeVisible();
    await expect.poll(() => guestZoom(app, TITLE)).toBe(1.1);
  } finally {
    await fixture.close();
  }
});

test("the browser pane's bar and View menu: every old action is a row that works", async () => {
  test.setTimeout(240_000);
  const fixture = await launch();
  const { app, page } = fixture;
  try {
    const menu = page.getByRole("menu", { name: "View" });

    // A new tab's page is not ready yet (the server holds it): the chip and
    // the zoom row show already, at 100%, and nothing on the bar moves when
    // the page comes.
    const heldTab = await openBrowserTab(fixture, "held", null);
    await expect.poll(fixture.waiting, { timeout: 20_000 }).toBe(1);
    const heldBar = page.locator(`[data-tab-content="${heldTab}"]`).getByTestId("preview-toolbar");
    const heldChip = heldBar.getByTestId("viewer-zoom-level");
    const heldView = heldBar.locator(".viewer-bar__view");
    const heldTabsChip = heldBar.getByTestId("preview-tabs-chip");
    await expect(heldChip).toHaveText("100%");
    expect(await guestZoom(app, "Held page")).toBeNull();
    const barBefore = [(await heldView.boundingBox())!.x, (await heldTabsChip.boundingBox())!.x];
    await heldView.click();
    await expect(menu.getByRole("menuitem", { name: "Zoom 100%, reset" })).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(menu).toHaveCount(0);
    fixture.release();
    await expect.poll(() => guestZoom(app, "Held page"), { timeout: 20_000 }).toBe(1);
    await expect(heldChip).toHaveText("100%");
    expect([(await heldView.boundingBox())!.x, (await heldTabsChip.boundingBox())!.x]).toEqual(barBefore);

    const other = await openBrowserTab(fixture, "other", "Other page");
    const tabId = await openBrowserTab(fixture, "", TITLE);
    const pane = page.locator(`[data-tab-content="${tabId}"]`);
    const toolbar = pane.getByTestId("preview-toolbar");
    const view = toolbar.locator(".viewer-bar__view");
    const chip = toolbar.getByTestId("viewer-zoom-level");
    const row = (name: string | RegExp) => menu.getByRole("menuitem", { name });
    const openMenu = async () => {
      await view.click();
      await expect(menu).toBeVisible();
      await expect(menu.locator(":focus")).toHaveCount(1);
    };
    const webviewFocused = () => page.evaluate(() => document.activeElement?.tagName === "WEBVIEW");
    // One click on a zoom step was lost on a cold run and never explained. The
    // page keeps its last pointer events, so a step that does not show on the
    // chip fails with where the click went.
    await page.evaluate(() => {
      const seen: string[] = [];
      (window as unknown as { __pointerLog: string[] }).__pointerLog = seen;
      for (const type of ["pointerdown", "mousedown", "mouseup", "click"]) {
        document.addEventListener(
          type,
          (event) => {
            const target = event.target instanceof Element ? event.target : null;
            const named = target?.closest("[aria-label]");
            seen.push(`${type} ${named?.getAttribute("aria-label") ?? target?.tagName ?? "?"}`);
            if (seen.length > 16) seen.shift();
          },
          true,
        );
      }
    });
    const zoomStep = async (name: string, level: string) => {
      await menu.getByRole("menuitem", { name }).click();
      try {
        await expect(chip).toHaveText(level);
      } catch (error) {
        const state = await page.evaluate(() => ({
          pointer: (window as unknown as { __pointerLog: string[] }).__pointerLog,
          focus: document.activeElement?.getAttribute("aria-label") ?? document.activeElement?.tagName ?? null,
          menuLevel: document.querySelector(".view-menu__level")?.textContent ?? "no menu",
        }));
        const pageZoom = await guestZoom(app, TITLE);
        throw new Error(
          `${(error as Error).message}\nThe zoom step "${name}" did not show. Page zoom ${pageZoom}. ${JSON.stringify(state)}`,
        );
      }
    };

    // The bar: the tools stay with their words, More and the full screen
    // button are gone, the chip shows 100% and View has its word.
    for (const word of ["Point", "Comment", "Record", "View"]) {
      await expect(toolbar.locator(".bp-tool__label", { hasText: word })).toBeVisible();
    }
    await expect(toolbar.locator(".bp-tool__label", { hasText: "More" })).toHaveCount(0);
    await expect(toolbar.getByTestId("preview-fullscreen")).toHaveCount(0);
    await expect(chip).toHaveText("100%");
    // A browser tab has no file to go back to: a click resets to 100%.
    await expect(chip).toHaveAttribute("title", "Zoom. Ctrl + wheel, Ctrl + and Ctrl −. Click to reset to 100%");
    // Order on the bar: Record, the chip, View, then the tabs chip.
    const xs: number[] = [];
    for (const part of [toolbar.getByTestId("preview-record"), chip, view, toolbar.getByTestId("preview-tabs-chip")]) {
      xs.push((await part.boundingBox())!.x);
    }
    expect(xs).toEqual([...xs].sort((a, b) => a - b));

    // The menu, in the order every View menu follows.
    await openMenu();
    expect(await menu.locator('[role="group"]').evaluateAll((els) => els.map((el) => el.getAttribute("aria-label")))).toEqual([
      "Zoom",
      "View",
      "Share",
      "Tools",
    ]);
    expect(
      await menu
        .locator('[role="menuitem"], [role="menuitemcheckbox"]')
        .evaluateAll((els) => els.map((el) => el.getAttribute("aria-label") ?? el.textContent ?? "")),
    ).toEqual([
      "Zoom out",
      "Zoom 100%, reset",
      "Zoom in",
      "Phone, tablet and desktop",
      "Full screen",
      "Copy tab id for an agent",
      "Copy id, URL and session",
      "Open in system browser",
      "Find",
      "Reload without cache",
      "Developer tools",
    ]);
    // Keys where they are bound today; none on Reload without cache.
    await expect(row("Full screen")).toHaveAttribute("aria-keyshortcuts", "F11");
    await expect(row("Developer tools")).toHaveAttribute("aria-keyshortcuts", "F12");
    await expect(row("Find")).toHaveAttribute("aria-keyshortcuts", /^(Control|Meta)\+F$/);
    await expect(row("Reload without cache")).not.toHaveAttribute("aria-keyshortcuts", /.+/);
    await expect(row("Copy tab id for an agent")).toHaveAttribute("title", `Copies ${tabId}, which agents pass as tabId`);
    // The id is on its row, readable without the pointer: muted, monospace,
    // cut with an ellipsis rather than pushing the row wider.
    const idValue = row("Copy tab id for an agent").locator(".view-menu__value");
    await expect(idValue).toHaveText(tabId);
    await expect(row("Copy tab id for an agent")).toHaveAccessibleDescription(tabId);
    expect(
      await idValue.evaluate((el) => {
        const style = getComputedStyle(el);
        const rowBox = el.parentElement!.getBoundingClientRect();
        return {
          mono: style.fontFamily.includes("monospace"),
          ellipsis: style.textOverflow === "ellipsis" && style.overflow === "hidden",
          inside: el.getBoundingClientRect().right <= rowBox.right,
        };
      }),
    ).toEqual({ mono: true, ellipsis: true, inside: true });
    await expect(menu.getByRole("menuitem", { name: "Zoom 100%, reset" })).toHaveAttribute("title", "Zoom level. Click to reset to 100%");
    // Solid over the page, whatever the glass setting.
    expect(await menu.evaluate((el) => getComputedStyle(el).backdropFilter)).toBe("none");

    // By keyboard: Escape gives focus back to View; Enter opens it again and
    // the arrows walk the rows.
    await page.keyboard.press("Escape");
    await expect(menu).toHaveCount(0);
    await expect(view).toBeFocused();
    // A mouse open from there draws no keyboard focus ring on the first row.
    const ringed = () => menu.evaluate((el) => el.querySelectorAll(":focus-visible").length);
    await view.click();
    await expect(menu.getByRole("menuitem", { name: "Zoom out" })).toBeFocused();
    expect(await ringed()).toBe(0);
    await page.keyboard.press("Escape");
    await expect(view).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(menu).toBeVisible();
    await expect(menu.getByRole("menuitem", { name: "Zoom out" })).toBeFocused();
    // A keyboard open keeps it.
    expect(await ringed()).toBe(1);
    for (let i = 0; i < 3; i += 1) await page.keyboard.press("ArrowDown");
    await expect(menu.getByRole("menuitemcheckbox", { name: "Phone, tablet and desktop" })).toBeFocused();
    await page.keyboard.press("ArrowDown");
    await expect(row("Full screen")).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(view).toBeFocused();

    // Zoom: the steps stay open, the page zooms (not the window), and the
    // page has focus once the menu closes, so the next key zooms it too.
    await openMenu();
    await zoomStep("Zoom in", "110%");
    await zoomStep("Zoom in", "125%");
    await expect(menu.getByRole("menuitem", { name: "Zoom 125%, reset" })).toBeVisible();
    await expect.poll(() => guestZoom(app, TITLE)).toBe(1.25);
    await zoomStep("Zoom out", "110%");
    await page.keyboard.press("Escape");
    await expect(menu).toHaveCount(0);
    await expect.poll(webviewFocused).toBe(true);
    // The chip resets, and the page keeps focus.
    await chip.click();
    await expect(chip).toHaveText("100%");
    await expect.poll(() => guestZoom(app, TITLE)).toBe(1);
    await expect.poll(webviewFocused).toBe(true);
    // The level in the menu resets too.
    await openMenu();
    await zoomStep("Zoom in", "110%");
    await menu.getByRole("menuitem", { name: "Zoom 110%, reset" }).click();
    await expect(chip).toHaveText("100%");
    await page.keyboard.press("Escape");

    // Phone, tablet and desktop, and the colour scheme that comes with it.
    await openMenu();
    await expect(row(/^Color scheme/)).toHaveCount(0);
    await menu.getByRole("menuitemcheckbox", { name: "Phone, tablet and desktop" }).click();
    await expect(menu).toHaveCount(0);
    const sizes = page.getByTestId("responsive-view");
    await expect(sizes).toBeVisible();
    await openMenu();
    await expect(menu.getByRole("menuitemcheckbox", { name: "Phone, tablet and desktop" })).toHaveAttribute("aria-checked", "true");
    await row("Color scheme, Auto").click();
    const schemes = page.getByRole("menu", { name: "Color scheme" });
    await expect(schemes.getByRole("menuitemradio", { name: "Auto" })).toBeFocused();
    await schemes.getByRole("menuitemradio", { name: "Dark" }).click();
    await expect(menu).toHaveCount(0);
    await expect(sizes.getByRole("radiogroup", { name: "Color scheme" }).getByRole("radio", { name: "Dark" })).toHaveAttribute("aria-checked", "true");
    // The sizes view's own switch moves the row too.
    await sizes.getByRole("radiogroup", { name: "Color scheme" }).getByRole("radio", { name: "Auto" }).click();
    await openMenu();
    await expect(row("Color scheme, Auto")).toBeVisible();
    await menu.getByRole("menuitemcheckbox", { name: "Phone, tablet and desktop" }).click();
    await expect(sizes).toHaveCount(0);

    // Full screen moved into the menu; once on, the row says how to leave.
    await openMenu();
    await row("Full screen").click();
    await expect(pane).toHaveClass(/bp-fullscreen/);
    await openMenu();
    const leave = row("Leave full screen");
    await expect(leave).toHaveAttribute("aria-keyshortcuts", "Escape");
    // Above the full screen pane.
    expect(
      await leave.evaluate((item) => {
        const box = item.getBoundingClientRect();
        return item.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2));
      }),
    ).toBe(true);
    await leave.click();
    await expect(pane).not.toHaveClass(/bp-fullscreen/);

    // Both tab id copies.
    const clipboard = () => app.evaluate(({ clipboard }) => clipboard.readText());
    await openMenu();
    await row("Copy tab id for an agent").click();
    await expect(menu).toHaveCount(0);
    if (process.platform === "linux") await expect.poll(clipboard).toBe(tabId);
    await openMenu();
    await row("Copy id, URL and session").click();
    if (process.platform === "linux") {
      await expect.poll(clipboard).toContain(`tabId: ${tabId}`);
      expect(await clipboard()).toContain(`url: ${fixture.url}`);
    }

    // The system browser, caught in main so nothing opens.
    const stubbed = await app.evaluate(({ shell }) => {
      const g = globalThis as unknown as { __opened?: string[] };
      g.__opened = [];
      try {
        (shell as unknown as { openExternal: (url: string) => Promise<void> }).openExternal = async (url: string) => {
          g.__opened!.push(url);
        };
      } catch {
        return false;
      }
      return (shell.openExternal as unknown as { name?: string }).toString().includes("__opened");
    });
    // Not clicked unless caught: a real browser must not open.
    expect(stubbed, "shell.openExternal is caught").toBe(true);
    await openMenu();
    await row("Open in system browser").click();
    await expect
      .poll(() => app.evaluate(() => (globalThis as unknown as { __opened?: string[] }).__opened ?? []))
      .toEqual([fixture.url]);

    // Find opens the page's find bar.
    await openMenu();
    await row("Find").click();
    const find = pane.locator(".codara-find:visible");
    await expect(find).toHaveCount(1);
    await find.getByRole("textbox", { name: "Find", exact: true }).fill("needle");
    await expect(find.getByRole("status")).toHaveText("1 of 1");
    await page.keyboard.press("Escape");
    await expect(find).toHaveCount(0);

    // Reload without cache: the page is asked for again, past the cache.
    const before = fixture.loads.length;
    await openMenu();
    await row("Reload without cache").click();
    await expect.poll(() => fixture.loads.length).toBeGreaterThan(before);
    expect(fixture.loads[fixture.loads.length - 1]).toContain("no-cache");

    // Developer tools.
    const devToolsOpen = () =>
      app.evaluate(({ webContents }) => webContents.getAllWebContents().some((wc) => wc.getType() === "webview" && wc.isDevToolsOpened()));
    await openMenu();
    await row("Developer tools").click();
    await expect.poll(devToolsOpen).toBe(true);
    await app.evaluate(({ webContents }) => {
      for (const wc of webContents.getAllWebContents()) if (wc.getType() === "webview" && wc.isDevToolsOpened()) wc.closeDevTools();
    });
    await expect.poll(devToolsOpen).toBe(false);

    // Hidden with its menu open (a tab switch by its keys), the tab takes its
    // menu with it, and it is still closed when the tab comes back.
    const tabPill = page.locator(`[data-tab-id="${tabId}"][role="tab"]`);
    await openMenu();
    await page.keyboard.press("Control+PageUp");
    await expect(tabPill).toHaveAttribute("aria-selected", "false");
    await expect(page.locator(".view-menu")).toHaveCount(0);
    await page.keyboard.press("Control+PageDown");
    await expect(tabPill).toHaveAttribute("aria-selected", "true");
    await expect(view).toHaveAttribute("aria-expanded", "false");
    await expect(page.locator(".view-menu")).toHaveCount(0);
    expect(other).not.toBe(tabId);

    // A 480 px pane: the words drop, View is its eye and arrow, every tool stays.
    // The window narrows until the pane is that wide, so the page inside
    // resizes as it does in a split.
    const narrow = async (width: number | null) => {
      await sizeWindow(fixture, 1400);
      if (width) {
        const wide = (await pane.boundingBox())!.width;
        await sizeWindow(fixture, Math.round(1400 - (wide - width)));
        await expect.poll(async () => Math.round((await pane.boundingBox())!.width)).toBe(width);
      }
    };
    await narrow(480);
    await expect(toolbar.locator(".bp-tool__label").first()).toBeHidden();
    await expect(view).toBeVisible();
    expect((await view.boundingBox())!.width).toBeGreaterThan(30);
    await expect(chip).toBeVisible();
    await expect(toolbar.getByTestId("preview-tabs-chip")).toBeVisible();
    await openMenu();
    const menuBox = (await menu.boundingBox())!;
    const paneBox = (await pane.boundingBox())!;
    expect(menuBox.x).toBeGreaterThanOrEqual(paneBox.x);
    await page.keyboard.press("Escape");
    await narrow(null);
    await expect(toolbar.locator(".bp-tool__label").first()).toBeVisible();

    // A crashed page keeps the chip and the zoom row at the tab's level; a
    // click resets the level the page takes once it is back.
    await openMenu();
    await zoomStep("Zoom in", "110%");
    await zoomStep("Zoom in", "125%");
    await page.keyboard.press("Escape");
    await expect.poll(() => guestZoom(app, TITLE)).toBe(1.25);
    const onGuest = (action: "crash" | "reload") =>
      app.evaluate(
        ({ webContents }, [wanted, what]) => {
          const guest = webContents.getAllWebContents().find((wc) => wc.getType() === "webview" && wc.getTitle() === wanted);
          if (what === "crash") guest?.forcefullyCrashRenderer();
          else guest?.reload();
          return Boolean(guest);
        },
        [TITLE, action] as const,
      );
    expect(await onGuest("crash")).toBe(true);
    await expect(pane.getByText("Preview renderer exited", { exact: false })).toBeVisible();
    await expect(chip).toHaveText("125%");
    await openMenu();
    await expect(menu.getByRole("menuitem", { name: "Zoom 125%, reset" })).toBeVisible();
    await page.keyboard.press("Escape");
    await chip.click();
    await expect(chip).toHaveText("100%");
    expect(await onGuest("reload")).toBe(true);
    await expect.poll(() => guestZoom(app, TITLE), { timeout: 20_000 }).toBe(1);

    if (SHOTS) {
      await mkdir(SHOTS, { recursive: true });
      // Whole-window shots: a clipped one draws the tab's page offset. The
      // pane's box goes beside them, to crop by.
      const boxes: Record<string, unknown> = {};
      const save = async (name: string) => {
        boxes[name] = await pane.boundingBox();
        await page.screenshot({ path: join(SHOTS, `${name}.png`) });
      };
      // As a mouse user: a click in the page first, so the keyboard steps
      // above leave no focus ring on View or the first row.
      const settle = async () => {
        const box = (await pane.locator("webview").first().boundingBox())!;
        await page.mouse.click(box.x + 20, box.y + box.height - 20);
        await page.mouse.move(0, 0);
        await page.waitForTimeout(300);
      };
      const openByMouse = async () => {
        await view.click();
        await expect(menu).toBeVisible();
        await page.mouse.move(0, 0);
        await page.waitForTimeout(150);
      };
      for (const mode of ["dark", "light"] as const) {
        await setTheme(page, mode);
        for (const width of ["default", "480"] as const) {
          await narrow(width === "480" ? 480 : null);
          await settle();
          await save(`browser-${mode}-${width}-bar`);
          await openByMouse();
          await save(`browser-${mode}-${width}-menu`);
          await page.keyboard.press("Escape");
          await expect(menu).toHaveCount(0);
        }
      }
      await narrow(null);
      await setTheme(page, "dark");
      // With the sizes view on, its colour scheme is a row too.
      await openMenu();
      await menu.getByRole("menuitemcheckbox", { name: "Phone, tablet and desktop" }).click();
      await expect(sizes).toBeVisible();
      await settle();
      await openByMouse();
      await save("browser-dark-default-menu-sizes");
      await page.keyboard.press("Escape");
      await writeFile(join(SHOTS, "browser-boxes.json"), JSON.stringify(boxes, null, 2));
    }
  } finally {
    await fixture.close();
  }
});

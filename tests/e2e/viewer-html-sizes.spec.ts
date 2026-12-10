import { test, expect, type ElectronApplication, type Page } from "@playwright/test";
import { _electron as electron } from "playwright";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

// An HTML file's View menu in Preview: Phone, tablet and desktop shows the page
// at the three widths with the browser pane's own sizes view. Each size loads
// the file with no more rights than the normal preview (no Node, no preload's
// API). The choice is kept on the tab through a tab switch, a workspace
// switch and a restart, and comes back when the closed file opens again.
// With VIEWER_HTML_SIZES_SHOTS set to a folder it saves the view and its
// menu, dark and light, at the default width and with a 480 px pane.

const SHOTS = process.env.VIEWER_HTML_SIZES_SHOTS;

const HTML = `<!doctype html>
<html>
<head>
<meta name="viewport" content="width=device-width, initial-scale=1">
<style>
  body { font: 16px system-ui, sans-serif; margin: 0; padding: 24px; background: #f6f4ef; color: #1d1d1d; }
  .grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(220px, 1fr)); gap: 16px; }
  .card { background: #fff; border-radius: 10px; padding: 16px; box-shadow: 0 1px 3px rgba(0,0,0,.12); }
  @media (prefers-color-scheme: dark) { body { background: #16181c; color: #eee; } .card { background: #23262d; } }
</style>
</head>
<body>
<h1 id="title">Launch page</h1>
<p id="width"></p>
<div class="grid">
  <div class="card">Plans</div><div class="card">Pricing</div><div class="card">Docs</div>
  <div class="card">Blog</div><div class="card">Support</div><div class="card">Status</div>
</div>
<script>
  const show = () => { document.getElementById("width").textContent = "Laid out at " + innerWidth + " px"; };
  show();
  addEventListener("resize", show);
</script>
</body>
</html>
`;

const WIDTHS = [390, 820, 1440];

interface Studio {
  app: ElectronApplication;
  page: Page;
  open: (name: string) => Promise<void>;
  close: (name: string) => Promise<void>;
  visitBetaAndBack: (name: string) => Promise<void>;
  relaunch: () => Promise<void>;
}

async function studio(): Promise<Studio> {
  const root = await mkdtemp(join(tmpdir(), "codara-html-sizes-"));
  const home = join(root, "home");
  const cwdA = join(root, "alpha");
  const cwdB = join(root, "beta");
  for (const dir of [home, cwdA, cwdB]) await mkdir(dir, { recursive: true });
  await writeFile(join(cwdA, "page.html"), HTML);
  await writeFile(join(cwdA, "other.html"), "<!doctype html><h1>Other</h1>\n");
  await writeFile(join(cwdA, "notes.md"), "# Notes\n\nShort.\n");
  await writeFile(join(cwdB, "beta.txt"), "the other workspace\n");
  await writeFile(
    join(home, "spark-state.json"),
    JSON.stringify({
      activeWorkspaceId: "ws-alpha",
      workspaces: [
        { id: "ws-alpha", name: "Alpha", cwd: cwdA, color: "#42D6C7", workers: [] },
        { id: "ws-beta", name: "Beta", cwd: cwdB, color: "#E2A33B", workers: [] },
      ],
    }),
  );
  await writeFile(join(home, "spark-preferences.json"), JSON.stringify({ theme: "dark" }));
  const launch = async () => {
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
    await windowWidth(app, 1400);
    await expect(page.locator('[data-workspace-id="ws-alpha"]')).toBeVisible({ timeout: 30_000 });
    return { app, page };
  };
  const fsRow = (page: Page, path: string) => page.locator(`[data-fs-path="${path.replace(/\\/g, "\\\\")}"]`);
  const s = { ...(await launch()) } as Studio;
  s.open = async (name) => {
    await expect(fsRow(s.page, join(cwdA, name))).toBeVisible({ timeout: 15_000 });
    await fsRow(s.page, join(cwdA, name)).dispatchEvent("click");
    await expect(s.page.getByRole("tab", { name })).toBeVisible();
    // Pinned, so the next file opens beside it instead of in its place.
    await s.page.getByRole("tab", { name }).dblclick();
  };
  s.close = async (name) => {
    const tab = s.page.getByRole("tab", { name });
    await tab.hover();
    await tab.getByRole("button", { name: "Close tab" }).click();
    await expect(s.page.getByRole("tab", { name })).toHaveCount(0);
  };
  s.visitBetaAndBack = async (name) => {
    await s.page.locator('[data-workspace-id="ws-beta"]').click();
    await expect(s.page.getByRole("tab", { name })).toHaveCount(0, { timeout: 15_000 });
    await expect(fsRow(s.page, join(cwdB, "beta.txt"))).toBeVisible({ timeout: 15_000 });
    await s.page.locator('[data-workspace-id="ws-alpha"]').click();
    await expect(s.page.getByRole("tab", { name })).toBeVisible({ timeout: 15_000 });
    await s.page.getByRole("tab", { name }).click();
  };
  s.relaunch = async () => {
    await s.page.waitForTimeout(1_000);
    await s.app.close();
    Object.assign(s, await launch());
  };
  return s;
}

function bar(page: Page) {
  const view = page.locator(".viewer-bar__view:visible");
  const menu = page.getByRole("menu", { name: "View" });
  return {
    view,
    menu,
    sizes: menu.getByRole("menuitemcheckbox", { name: "Phone, tablet and desktop" }),
    async open() {
      await view.click();
      await expect(menu).toBeVisible();
    },
  };
}

const sizesView = (page: Page) => page.getByTestId("responsive-view").filter({ visible: true });
const frames = (page: Page) => page.locator("webview[data-responsive-frame]");

/** What each size's page sees: its layout width, its address, and what a script there can reach. */
const frameState = (page: Page) =>
  page.evaluate(async () => {
    const all = Array.from(document.querySelectorAll("webview[data-responsive-frame]")) as Array<
      HTMLElement & { executeJavaScript(code: string): Promise<unknown> }
    >;
    return Promise.all(
      all.map((frame) =>
        frame
          .executeJavaScript(
            `({ width: innerWidth, file: location.pathname.split("/").pop(), text: document.getElementById("width")?.textContent ?? "",
                node: typeof require + "," + typeof process + "," + typeof module, spark: typeof window.spark })`,
          )
          .catch(() => null),
      ),
    );
  });

/** The page at the three widths, each with a plain web page's rights only. */
async function expectThreeSizes(page: Page) {
  await expect(sizesView(page)).toBeVisible({ timeout: 15_000 });
  await expect(sizesView(page).getByTestId("responsive-frame")).toHaveCount(3);
  await expect(frames(page)).toHaveCount(3);
  await expect
    .poll(async () => (await frameState(page)).map((state) => (state as { text?: string } | null)?.text ?? null), { timeout: 20_000 })
    .toEqual(WIDTHS.map((width) => `Laid out at ${width} px`));
  for (const [index, state] of (await frameState(page)).entries()) {
    expect(state).toEqual({
      width: WIDTHS[index],
      file: "page.html",
      text: `Laid out at ${WIDTHS[index]} px`,
      node: "undefined,undefined,undefined",
      spark: "undefined",
    });
  }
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

/**
 * The window's own size. Playwright's viewport emulation would reach the
 * sizes view's guests too and lay each page out at the window's width.
 */
async function windowWidth(app: ElectronApplication, width: number) {
  await app.evaluate(({ BrowserWindow }, w) => BrowserWindow.getAllWindows()[0]?.setContentSize(w, 900), width);
}

/** The window, dark and light, at the default width and with a 480 px pane. */
async function shot(app: ElectronApplication, page: Page, name: string, before?: () => Promise<void>) {
  if (!SHOTS) return;
  await mkdir(SHOTS, { recursive: true });
  for (const mode of ["dark", "light"] as const) {
    await setTheme(page, mode);
    for (const width of ["default", "480"] as const) {
      await windowWidth(app, 1400);
      if (width === "480") {
        await page.waitForTimeout(300);
        const pane = await page.locator(".viewer-bar:visible").evaluate((el) => el.getBoundingClientRect().width);
        await windowWidth(app, Math.round(1400 - (pane - 480)));
      }
      await page.waitForTimeout(800);
      await before?.();
      // Past the menu's fade in.
      await page.waitForTimeout(400);
      // The window's own capture: Playwright's screenshot resizes the guests
      // to the window while it shoots, so each page would show at its width.
      const png = await app.evaluate(async ({ BrowserWindow }) =>
        (await BrowserWindow.getAllWindows()[0].webContents.capturePage()).toPNG().toString("base64"),
      );
      await writeFile(join(SHOTS, `${name}-${mode}-${width}.png`), Buffer.from(png, "base64"));
      if ((await bar(page).menu.count()) > 0) {
        await page.keyboard.press("Escape");
        await expect(bar(page).menu).toHaveCount(0);
      }
    }
  }
  await windowWidth(app, 1400);
  await setTheme(page, "dark");
}

test("HTML Phone, tablet and desktop: the browser's sizes view on the file, kept through tab and workspace switches, a restart and a reopen", async () => {
  test.setTimeout(240_000);
  const s = await studio();
  try {
    let b = bar(s.page);
    await s.open("page.html");
    await expect(s.page.getByRole("button", { name: "Preview", exact: true })).toHaveAttribute("aria-pressed", "true", { timeout: 15_000 });
    await b.open();
    await expect(b.sizes).toHaveAttribute("aria-checked", "false");
    await b.sizes.click();
    await expect(b.menu).toHaveCount(0);
    await expectThreeSizes(s.page);
    // The zoom chip stays, as it does over the browser pane's sizes view.
    await expect(s.page.getByTestId("viewer-zoom-level").filter({ visible: true })).toHaveText("100%");
    await b.open();
    await expect(b.sizes).toHaveAttribute("aria-checked", "true");
    await s.page.keyboard.press("Escape");
    if (SHOTS) {
      await shot(s.app, s.page, "html-sizes");
      await shot(s.app, s.page, "html-sizes-menu", () => b.open());
      // Each page still laid out at its own width after the window moved.
      await expectThreeSizes(s.page);
    }

    // Edit has no row and no sizes; Preview brings them back.
    await s.page.getByRole("button", { name: "Edit", exact: true }).click();
    await expect(s.page.locator(".cm-content:visible")).toBeVisible({ timeout: 15_000 });
    await expect(frames(s.page)).toHaveCount(0);
    await b.open();
    await expect(b.sizes).toHaveCount(0);
    await s.page.keyboard.press("Escape");
    await s.page.getByRole("button", { name: "Preview", exact: true }).click();
    await expectThreeSizes(s.page);

    // A tab switch: another HTML file opens in its plain preview, and a hidden
    // tab runs no sizes; back, they are there again.
    await s.open("other.html");
    await expect(frames(s.page)).toHaveCount(0);
    await b.open();
    await expect(b.sizes).toHaveAttribute("aria-checked", "false");
    await s.page.keyboard.press("Escape");
    // A Markdown preview has no such row.
    await s.open("notes.md");
    await s.page.getByRole("button", { name: "Preview", exact: true }).click();
    await expect(s.page.locator(".spark-markdown:visible")).toBeVisible({ timeout: 15_000 });
    await b.open();
    await expect(b.sizes).toHaveCount(0);
    await s.page.keyboard.press("Escape");
    await s.page.getByRole("tab", { name: "page.html" }).click();
    await expectThreeSizes(s.page);

    // A workspace switch and back.
    await s.visitBetaAndBack("page.html");
    await expectThreeSizes(s.page);

    // A restart.
    await s.relaunch();
    b = bar(s.page);
    await s.page.getByRole("tab", { name: "page.html" }).click();
    await expectThreeSizes(s.page);

    // Closed and opened again: Remember the view per file is on by default.
    await s.close("page.html");
    await expect(frames(s.page)).toHaveCount(0);
    await s.open("page.html");
    await expectThreeSizes(s.page);

    // Off from the menu, and still off after a workspace switch.
    await b.open();
    await b.sizes.click();
    await expect(sizesView(s.page)).toHaveCount(0);
    await expect(frames(s.page)).toHaveCount(0);
    await s.visitBetaAndBack("page.html");
    await expect(s.page.locator("webview:visible")).not.toHaveCount(0, { timeout: 15_000 });
    await expect(frames(s.page)).toHaveCount(0);

    // The view's own close button turns the row off too.
    await b.open();
    await b.sizes.click();
    await expectThreeSizes(s.page);
    await sizesView(s.page).getByRole("button", { name: "Close the responsive view" }).click();
    await expect(frames(s.page)).toHaveCount(0);
    await b.open();
    await expect(b.sizes).toHaveAttribute("aria-checked", "false");
    await s.page.keyboard.press("Escape");
  } finally {
    await s.app.close();
  }
});

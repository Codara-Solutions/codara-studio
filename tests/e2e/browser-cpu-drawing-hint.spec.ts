import { test, expect, type ElectronApplication, type Page } from "@playwright/test";
import { _electron as electron } from "playwright";
import { createServer } from "node:http";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTheme } from "./viewer-bar-kit";

// The browser pane's line about a page heavy to draw without the graphics
// card (src/shared/browser-cpu-hint.ts). The run plans as on native Wayland
// with the switch off (CODARA_E2E_GPU_DRAWING_OPT_IN, honoured only in an e2e
// run). A local page redrawing a full-window canvas every frame shows the
// line; its button opens Settings at the row; a relaunch with the same home
// never shows it again. CPU_HINT_SHOTS=<folder> saves the line, dark and
// light, at the default width and in a 480 px pane.

const SHOTS = process.env.CPU_HINT_SHOTS;
const SETTING_TITLE = "Draw with the graphics card (hardware acceleration)";

// Soft shapes over the whole window each frame, a blur, and a few ms of
// script per frame so the page stays busy on a fast machine too.
const HEAVY_PAGE = `<!doctype html><title>Aurora</title>
<body style="margin:0;height:100vh;overflow:hidden;background:#0b0f19"><canvas id="c"></canvas>
<h1 style="position:fixed;left:40px;top:30px;margin:0;padding:8px 14px;font:700 34px sans-serif;color:#e8eaf0;backdrop-filter:blur(12px)">Aurora</h1>
<script>
  const c = document.getElementById("c"), ctx = c.getContext("2d");
  let t = 0;
  (function frame() {
    if (c.width !== innerWidth || c.height !== innerHeight) [c.width, c.height] = [innerWidth, innerHeight];
    t += 1;
    ctx.fillStyle = "rgba(11,15,25,0.25)";
    ctx.fillRect(0, 0, c.width, c.height);
    for (let i = 0; i < 1500; i += 1) {
      ctx.fillStyle = "hsla(" + ((i * 7 + t) % 360) + ", 80%, 60%, 0.35)";
      ctx.beginPath();
      ctx.arc((Math.sin(i * 12.9898 + t * 0.013) * 0.5 + 0.5) * c.width, (Math.cos(i * 78.233 + t * 0.017) * 0.5 + 0.5) * c.height, 6 + (i % 23), 0, Math.PI * 2);
      ctx.fill();
    }
    for (const until = performance.now() + 8; performance.now() < until; );
    requestAnimationFrame(frame);
  })();
</script></body>`;

async function launch(home: string): Promise<{ app: ElectronApplication; page: Page }> {
  const env = {
    ...process.env,
    CODARA_HOME_DIR: home,
    SPARK_HOME_DIR: home,
    SPARK_USER_DATA_DIR: home,
    SPARK_SKIP_LEGACY_MIGRATION: "1",
    SPARK_NO_SHELL_INTEGRATION: "1",
    SPARK_ALLOW_MULTI: "1",
    CODARA_E2E_GPU_DRAWING_OPT_IN: "1",
  } as Record<string, string>;
  // The developer's own override would decide the drawing instead of the plan.
  delete env.CODARA_WAYLAND_HARDWARE_ACCELERATION;
  const app = await electron.launch({ args: ["."], env });
  try {
    const page = await app.firstWindow();
    await expect(page.getByText("Heavy web", { exact: true }).first()).toBeVisible({ timeout: 30_000 });
    await sizeWindow(app, page, 1400);
    return { app, page };
  } catch (error) {
    // The caller never got the app, so nothing else would close it.
    await app.close().catch(() => undefined);
    throw error;
  }
}

async function sizeWindow(app: ElectronApplication, page: Page, width: number) {
  await app.evaluate(({ BrowserWindow }, w) => BrowserWindow.getAllWindows()[0]?.setContentSize(w, 900), width);
  await expect.poll(() => page.evaluate(() => window.innerWidth)).toBe(width);
}

/** Opens a browser tab on `url`; returns its pane. */
async function openBrowserTab(page: Page, url: string) {
  await page.getByRole("button", { name: "New tab", exact: true }).dispatchEvent("click");
  await page.getByText("Browser", { exact: true }).dispatchEvent("click");
  const tabId = await page.locator('[data-tab-id][role="tab"][aria-selected="true"]').getAttribute("data-tab-id");
  const pane = page.locator(`[data-tab-content="${tabId}"]`);
  const address = pane.getByPlaceholder("http://localhost:3000");
  await expect(address).toBeVisible({ timeout: 10_000 });
  await address.fill(url);
  await address.press("Enter");
  return pane;
}

const prefs = (page: Page) => page.evaluate(() => window.spark.preferences.load());

test("a page heavy to draw on the CPU says so once, opens the setting, and stays quiet once closed", async () => {
  test.skip(process.env.SPARK_E2E_BACKGROUND !== "1", "the drawing plan this spec needs is honoured only in a background e2e run");
  test.setTimeout(180_000);
  const root = await mkdtemp(join(tmpdir(), "codara-cpu-hint-"));
  const home = join(root, "home");
  await mkdir(join(root, "workspace"), { recursive: true });
  await mkdir(home);
  await writeFile(
    join(home, "spark-state.json"),
    JSON.stringify({
      activeWorkspaceId: "ws-heavy",
      workspaces: [{ id: "ws-heavy", name: "Heavy web", cwd: join(root, "workspace"), color: "#42D6C7", workers: [] }],
    }),
  );
  const server = createServer((req, res) => {
    if (req.url === "/favicon.ico") return void res.writeHead(404).end();
    res.writeHead(200, { "content-type": "text/html" }).end(HEAVY_PAGE);
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/`;
  let fixture: { app: ElectronApplication; page: Page } | null = null;
  try {
    fixture = await launch(home);
    const { app, page } = fixture;
    expect(await page.evaluate(() => window.spark.gpuDrawing.status())).toMatchObject({
      availability: "opt-in",
      activeNow: false,
      envOverride: null,
      turnedOff: null,
    });
    const pane = await openBrowserTab(page, url);
    const hint = pane.getByTestId("cpu-drawing-hint");
    // About ten seconds of readings, 2.5 s apart, once the page is up.
    await expect(hint).toBeVisible({ timeout: 45_000 });
    await expect(hint).toContainText("Busy page");
    await expect(hint).toContainText("Drawing with the graphics card may make it smoother.");
    // A quiet line, not a dialog: nothing took the focus.
    expect(await page.evaluate(() => !!document.activeElement?.closest("[data-testid='cpu-drawing-hint']"))).toBe(false);

    if (SHOTS) {
      await mkdir(SHOTS, { recursive: true });
      for (const mode of ["dark", "light"] as const) {
        await setTheme(page, mode);
        for (const width of ["default", "480"] as const) {
          await sizeWindow(app, page, 1400);
          if (width === "480") await sizeWindow(app, page, Math.round(1400 - ((await pane.boundingBox())!.width - 480)));
          // Over the empty file tree: no tooltip in the picture.
          await page.mouse.move((await page.evaluate(() => window.innerWidth)) - 150, 600);
          await page.waitForTimeout(300);
          await page.screenshot({ path: join(SHOTS, `cpu-hint-${mode}-${width}.png`) });
        }
      }
      await sizeWindow(app, page, 1400);
      await setTheme(page, "dark");
    }

    // The button takes the person to the row and turns nothing on.
    await hint.getByRole("button", { name: "Open setting" }).click();
    const row = page.locator(`[data-setting-anchor="${SETTING_TITLE}"]`);
    await expect(row).toBeInViewport({ timeout: 15_000 });
    await expect(row.getByRole("switch", { name: SETTING_TITLE })).toHaveAttribute("aria-checked", "false");
    if (SHOTS) await page.screenshot({ path: join(SHOTS, "cpu-hint-settings-row.png") });
    await expect(hint).toHaveCount(0);
    await expect.poll(async () => (await prefs(page)).browserCpuHintDismissed).toBe(true);
    expect((await prefs(page)).waylandHardwareAcceleration).toBe(false);
    await app.close();

    // The next run, the same heavy page on screen longer than it took to
    // show: the line never comes back.
    fixture = await launch(home);
    expect((await prefs(fixture.page)).browserCpuHintDismissed).toBe(true);
    const again = await openBrowserTab(fixture.page, url);
    await fixture.page.waitForTimeout(20_000);
    await expect(again.getByTestId("cpu-drawing-hint")).toHaveCount(0);
  } finally {
    await fixture?.app.close();
    server.closeAllConnections();
    await new Promise((done) => server.close(done));
    await rm(root, { recursive: true, force: true });
  }
});

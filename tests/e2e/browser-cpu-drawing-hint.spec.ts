import { test, expect, type ElectronApplication, type Page } from "@playwright/test";
import { _electron as electron } from "playwright";
import { createServer, type Server } from "node:http";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

// The browser pane's line about a page heavy to draw without the graphics
// card (src/shared/browser-cpu-hint.ts). The run plans as on native Wayland
// with the switch off (CODARA_E2E_GPU_DRAWING_OPT_IN, honoured only in an e2e
// run), so Codara draws on the CPU by its own default. A local page that
// redraws a full-window canvas every frame keeps its process busy; the line
// shows under the toolbar, its button opens Settings at the row, and after a
// relaunch with the same home the same page never shows it again. With
// CPU_HINT_SHOTS set to a folder it saves the line, dark and light, at the
// default width and in a 480 px pane.

const SHOTS = process.env.CPU_HINT_SHOTS;
const TITLE = "Aurora canvas";
const SETTING_TITLE = "Draw with the graphics card (hardware acceleration)";

// A moving full-window canvas: many soft shapes each frame, plus a few
// milliseconds of script per frame so the page stays busy on a fast machine.
const HEAVY_PAGE = `<!doctype html><html><head><title>${TITLE}</title><style>
  html, body { margin: 0; height: 100%; overflow: hidden; background: #0b0f19; }
  canvas { position: fixed; inset: 0; width: 100%; height: 100%; }
  h1 { position: fixed; left: 40px; top: 30px; margin: 0; font: 700 34px system-ui, sans-serif; color: #e8eaf0;
       backdrop-filter: blur(12px); padding: 8px 14px; border-radius: 10px; background: rgba(255,255,255,0.06); }
</style></head><body><canvas id="c"></canvas><h1>Aurora</h1><script>
  const canvas = document.getElementById("c");
  const ctx = canvas.getContext("2d");
  function size() { canvas.width = innerWidth; canvas.height = innerHeight; }
  size(); addEventListener("resize", size);
  let t = 0;
  function frame() {
    t += 1;
    ctx.fillStyle = "rgba(11,15,25,0.25)";
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    for (let i = 0; i < 1500; i += 1) {
      const x = (Math.sin(i * 12.9898 + t * 0.013) * 0.5 + 0.5) * canvas.width;
      const y = (Math.cos(i * 78.233 + t * 0.017) * 0.5 + 0.5) * canvas.height;
      ctx.fillStyle = "hsla(" + ((i * 7 + t) % 360) + ", 80%, 60%, 0.35)";
      ctx.beginPath(); ctx.arc(x, y, 6 + (i % 23), 0, Math.PI * 2); ctx.fill();
    }
    const until = performance.now() + 8;
    while (performance.now() < until) {}
    requestAnimationFrame(frame);
  }
  requestAnimationFrame(frame);
  setInterval(() => { const until = performance.now() + 8; while (performance.now() < until) {} }, 16);
</script></body></html>`;

interface Fixture {
  app: ElectronApplication;
  page: Page;
}

async function launch(home: string): Promise<Fixture> {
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
      CODARA_E2E_GPU_DRAWING_OPT_IN: "1",
    },
  });
  const page = await app.firstWindow();
  await expect(page.getByText("Heavy web", { exact: true }).first()).toBeVisible({ timeout: 30_000 });
  await sizeWindow({ app, page }, 1400);
  return { app, page };
}

async function sizeWindow(fixture: Fixture, width: number, height = 900) {
  await fixture.app.evaluate(({ BrowserWindow }, [w, h]) => BrowserWindow.getAllWindows()[0]?.setContentSize(w, h), [width, height]);
  await expect.poll(() => fixture.page.evaluate(() => window.innerWidth)).toBe(width);
}

async function openBrowserTab(page: Page, url: string): Promise<string> {
  await page.getByRole("button", { name: "New tab", exact: true }).dispatchEvent("click");
  await page.getByText("Browser", { exact: true }).dispatchEvent("click");
  const tabId = (await page.locator('[data-tab-id][role="tab"][aria-selected="true"]').getAttribute("data-tab-id"))!;
  const address = page.locator(`[data-tab-content="${tabId}"]`).getByPlaceholder("http://localhost:3000");
  await expect(address).toBeVisible({ timeout: 10_000 });
  await address.fill(url);
  await address.press("Enter");
  return tabId;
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

test("a page heavy to draw on the CPU says so once, opens the setting, and stays quiet once closed", async () => {
  test.setTimeout(180_000);
  const root = await mkdtemp(join(tmpdir(), "codara-cpu-hint-"));
  const home = join(root, "home");
  const workspaceDir = join(root, "workspace");
  await mkdir(home);
  await mkdir(workspaceDir);
  await writeFile(
    join(home, "spark-state.json"),
    JSON.stringify({
      activeWorkspaceId: "ws-heavy",
      workspaces: [{ id: "ws-heavy", name: "Heavy web", cwd: workspaceDir, color: "#42D6C7", workers: [] }],
    }),
  );
  const server: Server = createServer((req, res) => {
    if (req.url === "/favicon.ico") return void res.writeHead(404).end();
    res.writeHead(200, { "content-type": "text/html" }).end(HEAVY_PAGE);
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/`;
  let fixture: Fixture | null = null;
  try {
    fixture = await launch(home);
    const { page } = fixture;
    // The opt-in plan is in force: the Settings row has a switch, and it is off.
    const status = await page.evaluate(() => window.spark.gpuDrawing.status());
    expect(status).toMatchObject({ availability: "opt-in", activeNow: false, envOverride: null, turnedOff: null });

    const tabId = await openBrowserTab(page, url);
    const pane = page.locator(`[data-tab-content="${tabId}"]`);
    const hint = pane.getByTestId("cpu-drawing-hint");
    // About ten seconds of readings once the page is up, at 2.5 s apart.
    await expect(hint).toBeVisible({ timeout: 45_000 });
    await expect(hint).toContainText(/heavy to draw/i);
    await expect(hint).toContainText("without the graphics card");
    // A quiet line, not a dialog: nothing took the focus.
    expect(await page.evaluate(() => !!document.activeElement?.closest("[data-testid='cpu-drawing-hint']"))).toBe(false);

    if (SHOTS) {
      await mkdir(SHOTS, { recursive: true });
      const narrow = async (width: number | null) => {
        await sizeWindow(fixture!, 1400);
        if (!width) return;
        const wide = (await pane.boundingBox())!.width;
        await sizeWindow(fixture!, Math.round(1400 - (wide - width)));
        await expect.poll(async () => Math.round((await pane.boundingBox())!.width)).toBe(width);
      };
      for (const mode of ["dark", "light"] as const) {
        await setTheme(page, mode);
        for (const width of ["default", "480"] as const) {
          await narrow(width === "480" ? 480 : null);
          // Over the empty file tree: no tooltip in the picture.
          await page.mouse.move((await page.evaluate(() => window.innerWidth)) - 150, 600);
          await page.waitForTimeout(300);
          await page.screenshot({ path: join(SHOTS, `cpu-hint-${mode}-${width}.png`) });
        }
      }
      await narrow(null);
      await setTheme(page, "dark");
    }

    // The button takes the person to the row and turns nothing on.
    await hint.getByRole("button", { name: "Open setting" }).click();
    const row = page.locator(`[data-setting-anchor="${SETTING_TITLE}"]`);
    await expect(row).toBeVisible({ timeout: 15_000 });
    await expect(row).toBeInViewport();
    await expect(row.getByRole("switch", { name: SETTING_TITLE })).toHaveAttribute("aria-checked", "false");
    if (SHOTS) await page.screenshot({ path: join(SHOTS, "cpu-hint-settings-row.png") });
    await expect(hint).toHaveCount(0);
    await expect
      .poll(() => page.evaluate(async () => (await window.spark.preferences.load()).browserCpuHintDismissed))
      .toBe(true);
    expect(await page.evaluate(async () => (await window.spark.preferences.load()).waylandHardwareAcceleration)).toBe(false);
  } finally {
    await fixture?.app.close();
  }

  // The next run, the same heavy page on screen as long as it took to show:
  // the line never comes back.
  try {
    fixture = await launch(home);
    const { page } = fixture;
    expect(await page.evaluate(async () => (await window.spark.preferences.load()).browserCpuHintDismissed)).toBe(true);
    const tabId = await openBrowserTab(page, url);
    const hint = page.locator(`[data-tab-content="${tabId}"]`).getByTestId("cpu-drawing-hint");
    await page.waitForTimeout(20_000);
    await expect(hint).toHaveCount(0);
  } finally {
    await fixture?.app.close();
    server.closeAllConnections();
    await new Promise((done) => server.close(done));
    await rm(root, { recursive: true, force: true });
  }
});

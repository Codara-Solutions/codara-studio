import { expect, test, type ElectronApplication, type Page } from "@playwright/test";
import { _electron as electron } from "playwright";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

// The Explorer is remounted on every workspace switch (key={cwd} in
// WorkspaceRail), so whatever it holds only in component state is gone when
// the person comes back: the list used to return at the top with the
// selection cleared, and the folders they had opened came back folded after
// a restart. This walks both: scroll and a Ctrl+click selection across a
// workspace switch, opened folders (one nested) across a quit and relaunch,
// and an opened folder deleted while Studio was closed is dropped quietly.
//
// EXPLORER_STATE_SHOTS=<dir> saves the Explorer section at 2x before and
// after each step.

const SHOTS = process.env.EXPLORER_STATE_SHOTS;
const OPEN_FOLDERS_KEY = "spark.explorer.openFolders";

function pad(n: number): string {
  return String(n).padStart(2, "0");
}

async function launch(env: Record<string, string>): Promise<{ app: ElectronApplication; page: Page }> {
  const app = await electron.launch({ args: [".", ...(SHOTS ? ["--force-device-scale-factor=2"] : [])], env });
  const page = await app.firstWindow();
  await page.setViewportSize({ width: 1400, height: 900 });
  await page.waitForLoadState("domcontentloaded");
  await expect(page.locator('[data-workspace-id="ws-alpha"]')).toBeVisible({ timeout: 30_000 });
  return { app, page };
}

async function shot(page: Page, name: string): Promise<void> {
  if (!SHOTS) return;
  await mkdir(SHOTS, { recursive: true });
  await page.waitForTimeout(300);
  const cdp = await page.context().newCDPSession(page);
  const panel = (await page.locator('[data-panel-section="explorer"]').boundingBox())!;
  const { data } = await cdp.send("Page.captureScreenshot", { format: "png", clip: { ...panel, scale: 1 } });
  await writeFile(join(SHOTS, `explorer-${name}-2x.png`), Buffer.from(data, "base64"));
  await cdp.detach();
}

// scrollTop of the Explorer list's scroller, or null while nothing scrolls.
function explorerScrollTop(page: Page): Promise<number | null> {
  return page.evaluate(() => {
    const viewport = document.querySelector<HTMLElement>("[data-fs-row-count]");
    const scroller = Array.from(viewport?.querySelectorAll<HTMLElement>("*") ?? []).find((el) => {
      const overflow = getComputedStyle(el).overflowY;
      return (overflow === "auto" || overflow === "scroll") && el.scrollHeight > el.clientHeight;
    });
    return scroller ? scroller.scrollTop : null;
  });
}

function selectedPaths(page: Page): Promise<string[]> {
  return page.evaluate(() =>
    Array.from(document.querySelectorAll<HTMLElement>('[data-fs-row][aria-selected="true"]'))
      .map((el) => el.dataset.fsPath ?? "")
      .sort(),
  );
}

test("the Explorer keeps scroll and selection across a workspace switch, and opened folders across a restart", async () => {
  test.setTimeout(120_000);
  const root = await mkdtemp(join(tmpdir(), "codara-explorer-state-"));
  const home = join(root, "home");
  const alpha = join(root, "alpha");
  const beta = join(root, "beta");
  const nested = join(alpha, "dir05", "inner");
  await Promise.all([mkdir(home, { recursive: true }), mkdir(nested, { recursive: true }), mkdir(beta)]);
  await Promise.all([
    ...Array.from({ length: 60 }, async (_, i) => {
      await mkdir(join(alpha, `dir${pad(i)}`), { recursive: true });
      await writeFile(join(alpha, `dir${pad(i)}`, "file.ts"), `export const v${i} = ${i};\n`);
    }),
    writeFile(join(nested, "deep.txt"), "deep\n"),
    writeFile(join(beta, "only-beta.txt"), "beta\n"),
    writeFile(
      join(home, "spark-state.json"),
      JSON.stringify({
        activeWorkspaceId: "ws-alpha",
        workspaces: [
          { id: "ws-alpha", name: "alpha", cwd: alpha, color: "#2AA298", workers: [] },
          { id: "ws-beta", name: "beta", cwd: beta, color: "#78A8FF", workers: [] },
        ],
      }),
    ),
  ]);
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) if (value !== undefined) env[key] = value;
  Object.assign(env, {
    CODARA_HOME_DIR: home,
    SPARK_HOME_DIR: home,
    SPARK_USER_DATA_DIR: home,
    SPARK_SKIP_LEGACY_MIGRATION: "1",
    SPARK_NO_SHELL_INTEGRATION: "1",
    SPARK_ALLOW_MULTI: "1",
  });

  let app: ElectronApplication | null = null;
  try {
    let page: Page;
    ({ app, page } = await launch(env));
    const row = (path: string) => page.locator(`[data-fs-path="${path}"]`);

    // Open dir05, then dir05/inner inside it, and dir10.
    await expect(row(join(alpha, "dir05"))).toBeVisible({ timeout: 15_000 });
    await row(join(alpha, "dir05")).click();
    await expect(row(nested)).toBeVisible();
    await row(nested).click();
    await expect(row(join(nested, "deep.txt"))).toBeVisible();
    await row(join(alpha, "dir10")).click();
    await expect(row(join(alpha, "dir10", "file.ts"))).toBeVisible();

    // Ctrl+click two folders, then scroll the list down.
    const picked = [join(alpha, "dir18"), join(alpha, "dir19")].sort();
    for (const path of picked) await row(path).click({ modifiers: ["Control"] });
    await expect.poll(() => selectedPaths(page)).toEqual(picked);
    const list = (await page.locator("[data-fs-row-count]").boundingBox())!;
    await page.mouse.move(list.x + list.width / 2, list.y + list.height / 2);
    await page.mouse.wheel(0, 400);
    await expect.poll(() => explorerScrollTop(page)).toBeGreaterThan(200);
    await page.waitForTimeout(300);
    const scrolled = (await explorerScrollTop(page))!;
    await shot(page, "1-before-switch");

    // Away to beta and back.
    await page.locator('[data-workspace-id="ws-beta"]').first().dispatchEvent("click");
    await expect(row(join(beta, "only-beta.txt"))).toBeVisible();
    await page.locator('[data-workspace-id="ws-alpha"]').first().dispatchEvent("click");
    await expect(row(join(alpha, "dir00"))).toBeAttached();
    await shot(page, "2-after-switch");
    // Soft, so one run reports every piece of state that was lost.
    const soft = expect.configure({ soft: true });
    await soft
      .poll(() => explorerScrollTop(page), { message: "the list comes back where it was scrolled" })
      .toBe(scrolled);
    await soft
      .poll(() => selectedPaths(page), { message: "the Ctrl+click selection comes back" })
      .toEqual(picked);

    // Quit with the folders open; dir10 disappears while Studio is closed.
    await app.close();
    app = null;
    await rm(join(alpha, "dir10"), { recursive: true, force: true });
    ({ app, page } = await launch(env));
    await expect(row(join(alpha, "dir05"))).toBeAttached({ timeout: 15_000 });
    await soft(row(join(alpha, "dir05", "file.ts")), "dir05 comes back open").toBeAttached();
    await soft(row(join(nested, "deep.txt")), "the nested folder comes back open").toBeAttached();
    await shot(page, "3-after-restart");
    await expect(row(join(alpha, "dir10"))).toHaveCount(0);
    await expect(page.locator('[data-panel-section="explorer"] [role="alert"]')).toHaveCount(0);
    await expect
      .poll(
        () =>
          page.evaluate((key) => {
            const saved = JSON.parse(localStorage.getItem(key) ?? "{}") as Record<string, string[]>;
            return Object.values(saved).flat().map((path) => path.split(/[\\/]/).slice(-2).join("/")).sort();
          }, OPEN_FOLDERS_KEY),
        { message: "the deleted folder is dropped from the saved record" },
      )
      .toEqual(["alpha/dir05", "dir05/inner"]);
  } finally {
    await app?.close();
    await rm(root, { recursive: true, force: true });
  }
});

// Above DIRECT_TREE_RENDER_LIMIT rows the list is virtualized, and a file
// open in the editor used to pull the list back to its row on every mount.
test("a long, virtualized Explorer with an open file keeps its scroll across a workspace switch", async () => {
  test.setTimeout(90_000);
  const root = await mkdtemp(join(tmpdir(), "codara-explorer-scroll-"));
  const home = join(root, "home");
  const big = join(root, "alpha");
  const other = join(root, "beta");
  await Promise.all([mkdir(home, { recursive: true }), mkdir(big), mkdir(other)]);
  const files = Array.from({ length: 300 }, (_, i) => join(big, `item-${String(i).padStart(3, "0")}.txt`));
  await Promise.all([
    ...files.map((path) => writeFile(path, "item\n")),
    writeFile(join(other, "only-beta.txt"), "beta\n"),
    writeFile(
      join(home, "spark-state.json"),
      JSON.stringify({
        activeWorkspaceId: "ws-alpha",
        workspaces: [
          { id: "ws-alpha", name: "alpha", cwd: big, color: "#2AA298", workers: [] },
          { id: "ws-beta", name: "beta", cwd: other, color: "#78A8FF", workers: [] },
        ],
      }),
    ),
  ]);
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) if (value !== undefined) env[key] = value;
  Object.assign(env, {
    CODARA_HOME_DIR: home,
    SPARK_HOME_DIR: home,
    SPARK_USER_DATA_DIR: home,
    SPARK_SKIP_LEGACY_MIGRATION: "1",
    SPARK_NO_SHELL_INTEGRATION: "1",
    SPARK_ALLOW_MULTI: "1",
  });

  let app: ElectronApplication | null = null;
  try {
    let page: Page;
    ({ app, page } = await launch(env));
    const row = (path: string) => page.locator(`[data-fs-path="${path}"]`);
    await expect(row(files[0])).toBeVisible({ timeout: 15_000 });
    await row(files[1]).click();
    await expect(page.locator("[data-virtuoso-scroller]")).toBeAttached();

    const list = (await page.locator("[data-fs-row-count]").boundingBox())!;
    await page.mouse.move(list.x + list.width / 2, list.y + list.height / 2);
    await page.mouse.wheel(0, 3000);
    await expect.poll(() => explorerScrollTop(page)).toBeGreaterThan(2000);
    await page.waitForTimeout(300);
    const scrolled = (await explorerScrollTop(page))!;
    await expect(row(files[1])).toHaveCount(0);

    await page.locator('[data-workspace-id="ws-beta"]').first().dispatchEvent("click");
    await expect(row(join(other, "only-beta.txt"))).toBeVisible();
    await page.locator('[data-workspace-id="ws-alpha"]').first().dispatchEvent("click");
    await expect(page.locator("[data-virtuoso-scroller]")).toBeAttached();
    await page.waitForTimeout(500);
    await expect
      .poll(() => explorerScrollTop(page), { message: "the list stays where it was scrolled, not on the open file" })
      .toBe(scrolled);
  } finally {
    await app?.close();
    await rm(root, { recursive: true, force: true });
  }
});

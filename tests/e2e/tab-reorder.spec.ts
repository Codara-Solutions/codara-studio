import { test, expect, type ElectronApplication, type Page } from "@playwright/test";
import { _electron as electron } from "playwright";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dragTab as dragWithMouse, waitForStableLayout, type DragAnchor } from "./drag";

// Drag-to-reorder on the top tab strip, driven with the mouse in the
// Electron window. The pure index math is covered by
// scripts/test-tab-reorder.cjs; what only a live window can prove is that the
// gesture reaches the strip at all — every case here is a position that used to
// swallow the drop or land it one slot off:
//
//   - a multi-slot rightward move (indices were resolved against the list that
//     still contained the dragged tab, so it landed one short);
//   - a drop in the empty run past the last tab (no drop target existed there,
//     so the release silently cancelled);
//   - a drop in the 4px gap BETWEEN two tabs (same dead ground);
//   - a drop on the tab's own home slot (must be a no-op, not a shuffle).

test("tabs reorder from anywhere in the strip, including the gaps and the empty end", async () => {
  test.setTimeout(120_000);
  const { app, page } = await launchWithTabs();
  try {
    // Park the pointer away from the "+" picker before the first gesture and
    // let the strip settle. dragTab verifies its own press target, but starting
    // from a neutral position keeps the first drag of a run out of the picker's
    // click coordinates entirely.
    await page.mouse.move(4, 4);
    await page.emulateMedia({ reducedMotion: "no-preference" });
    const start = await tabIds(page);
    expect(start.length).toBeGreaterThanOrEqual(4);

    // ── Two slots to the right ────────────────────────────────────────────
    // The right edge ends up past the third tab's middle, short of the fourth's.
    await dragTab(page, start[0], { selector: tabSelector(start[2]), fx: 0.75 });
    await expect
      .poll(() => tabIds(page), { timeout: 5_000 })
      .toEqual([start[1], start[2], start[0], ...start.slice(3)]);

    const moved = page.locator(tabSelector(start[0]));
    await expect(moved).toHaveAttribute("aria-keyshortcuts", process.platform === "darwin" ? "Meta+3" : "Control+3");
    await moved.click();
    await expect(moved).toHaveCSS("animation-name", "studio-lift");
    await page.emulateMedia({ reducedMotion: "reduce" });
    await expect(moved).toHaveCSS("animation-name", "none");

    // ── The empty run past the last tab ───────────────────────────────────
    // The most natural "send it to the end" gesture, and previously a silent
    // cancel: the strip's empty space had no drop target.
    const afterRight = await tabIds(page);
    await dragTab(page, afterRight[0], {
      selector: tabSelector(afterRight[afterRight.length - 1]),
      fx: 1,
      dx: 40,
    });
    await expect
      .poll(() => tabIds(page), { timeout: 5_000 })
      .toEqual([...afterRight.slice(1), afterRight[0]]);

    // ── The 4px gap between two tabs ──────────────────────────────────────
    const afterEnd = await tabIds(page);
    await dragTab(page, afterEnd[afterEnd.length - 1], {
      selector: tabSelector(afterEnd[0]),
      fx: 1,
      dx: 10,
    });
    await expect
      .poll(() => tabIds(page), { timeout: 5_000 })
      .toEqual([
        afterEnd[0],
        afterEnd[afterEnd.length - 1],
        ...afterEnd.slice(1, afterEnd.length - 1),
      ]);

    // ── The home slot is a no-op ──────────────────────────────────────────
    // Anywhere from the left neighbour's midpoint to the right neighbour's
    // midpoint means "stay": no marker, no shuffle.
    const settled = await tabIds(page);
    await dragTab(page, settled[1], { selector: tabSelector(settled[1]), fx: 0.9 });
    expect(await tabIds(page)).toEqual(settled);
    // And the drag left nothing stuck behind it.
    await expect(page.locator("[data-dragging], [data-reordering]")).toHaveCount(0);
    expect(
      await page.$$eval(".spark-tabbar-scroll [data-tab-id]", (nodes) =>
        nodes.map((n) => getComputedStyle(n as HTMLElement).transform),
      ),
    ).toEqual(settled.map(() => "none"));
  } finally {
    await app.close();
  }
});

test("a dragged tab stays under the pointer, its neighbours give way at their middle, and it settles without a jump", async () => {
  test.setTimeout(120_000);
  const { app, page } = await launchWithTabs();
  const box = async (id: string) => (await page.locator(tabSelector(id)).boundingBox())!;
  const shift = (id: string) => page.locator(tabSelector(id)).evaluate((node: HTMLElement) => node.style.transform);
  const held = page.locator('[data-dragging="strip"]');
  try {
    await page.emulateMedia({ reducedMotion: "no-preference" });
    const [a, b, c, d] = await tabIds(page);
    await page.locator(tabSelector(d)).click();
    await waitForStableLayout(page, ".spark-tabbar-scroll [data-tab-id]");
    const [homeA, homeB, homeC] = [await box(a), await box(b), await box(c)];
    const y = homeA.y + homeA.height / 2;
    const grab = homeA.x + 20;

    // A press that slips two pixels is still a click.
    await page.mouse.move(grab, y);
    await page.mouse.down();
    await page.mouse.move(grab + 2, y + 1);
    await expect(held).toHaveCount(0);
    await page.mouse.up();
    await expect(page.locator(tabSelector(a))).toHaveAttribute("aria-selected", "true");
    await waitForStableLayout(page, ".spark-tabbar-scroll [data-tab-id]");

    // The middle of B, reached by A's right edge and not by the pointer.
    const swap = homeB.x + homeB.width / 2 - homeA.x - homeA.width;
    await page.mouse.move(grab, y);
    await page.mouse.down();
    for (const by of [10, 25, swap - 2]) {
      await page.mouse.move(grab + by, y);
      expect(Math.abs((await box(a)).x - homeA.x - by)).toBeLessThan(2);
      expect(await shift(b)).toBe("");
    }
    await page.mouse.move(grab + swap + 2, y);
    expect(await shift(b)).not.toBe("");
    await page.mouse.move(grab + swap - 1, y);
    expect(await shift(b), "no flicker on the boundary").not.toBe("");
    expect(await shift(c)).toBe("");
    await page.mouse.move(grab + swap + 30, y);
    await page.waitForTimeout(250);

    // Let go: every tab travels from where it was painted to its new place.
    const strip = async (gesture: () => Promise<void>) => {
      await page.evaluate(() => {
        const rows: Record<string, number>[] = [];
        (window as never as { rows: typeof rows }).rows = rows;
        const sample = () => {
          rows.push(Object.fromEntries(Array.from(document.querySelectorAll<HTMLElement>(".spark-tabbar-scroll [data-tab-id]"),
            (node) => [node.dataset.tabId!, node.getBoundingClientRect().left])));
          if (rows.length < 90) requestAnimationFrame(sample);
        };
        sample();
      });
      await gesture();
      await expect.poll(() => page.evaluate(() => (window as never as { rows: unknown[] }).rows.length)).toBe(90);
      const rows = await page.evaluate(() => (window as never as { rows: Record<string, number>[] }).rows);
      for (const id of Object.keys(rows[0])) {
        const way = Math.sign(rows.at(-1)![id] - rows[0][id]);
        const back = rows.slice(1).filter((row, at) => (row[id] - rows[at][id]) * way < -1 || (!way && Math.abs(row[id] - rows[at][id]) > 1));
        expect(back, `${id} never jumps`).toEqual([]);
      }
      const between = rows.filter((row) => Math.abs(row[a] - rows[0][a]) > 1 && Math.abs(row[a] - rows.at(-1)![a]) > 1);
      expect(between.length, "it travels rather than jumps").toBeGreaterThan(1);
      return rows.at(-1)!;
    };
    const landed = await strip(() => page.mouse.up());
    expect(await tabIds(page)).toEqual([b, a, c, d]);
    expect(Math.abs(landed[b] - homeA.x)).toBeLessThan(2);
    expect(Math.abs(landed[a] - (homeA.x + homeB.width + homeB.x - homeA.x - homeA.width))).toBeLessThan(2);

    // Escape sends it back the same way, and the late release selects nothing.
    await page.locator(tabSelector(d)).click();
    await waitForStableLayout(page, ".spark-tabbar-scroll [data-tab-id]");
    const start = await box(a);
    const press = { x: start.x + 20, y };
    await page.mouse.move(press.x, press.y);
    await page.mouse.down();
    await page.mouse.move(press.x + homeC.width, y, { steps: 5 });
    await page.waitForTimeout(250);
    const home = await strip(() => page.keyboard.press("Escape"));
    await page.mouse.up();
    expect(await tabIds(page)).toEqual([b, a, c, d]);
    expect(Math.abs(home[a] - start.x)).toBeLessThan(2);
    await expect(page.locator(tabSelector(d))).toHaveAttribute("aria-selected", "true");

    // Pulled down it leaves the strip as a chip; back up it reorders again.
    await page.mouse.move(press.x, press.y);
    await page.mouse.down();
    await page.mouse.move(press.x + 60, y + 150, { steps: 5 });
    await expect(page.locator(".spark-tab-drag-chip")).toBeVisible();
    await expect(page.locator('[data-dragging="out"]')).toHaveCount(1);
    expect(await page.evaluate(() => String(getSelection()))).toBe("");
    await page.mouse.move(press.x + homeC.width, y, { steps: 5 });
    await expect(page.locator(".spark-tab-drag-chip")).toHaveCount(0);
    await expect(held).toHaveCount(1);
    await page.mouse.up();
    await expect.poll(() => tabIds(page)).toEqual([b, c, a, d]);

    // Held at the end of an overflowing strip, it scrolls to the last place.
    await page.setViewportSize({ width: 760, height: 800 });
    const list = page.locator(".spark-tabbar-scroll");
    await page.locator(tabSelector(b)).click();
    await expect.poll(() => list.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeGreaterThan(40);
    await list.evaluate((el) => { el.scrollLeft = 0; });
    await waitForStableLayout(page, ".spark-tabbar-scroll [data-tab-id]");
    const first = await box(b);
    const area = (await list.boundingBox())!;
    await page.mouse.move(first.x + 20, y);
    await page.mouse.down();
    await page.mouse.move(area.x + area.width - 6, y, { steps: 5 });
    await expect.poll(() => list.evaluate((el) => el.scrollWidth - el.clientWidth - el.scrollLeft)).toBeLessThan(2);
    await page.mouse.up();
    await expect.poll(async () => (await tabIds(page)).at(-1)).toBe(b);
  } finally {
    await app.close();
  }
});

async function launchWithTabs(): Promise<{ app: ElectronApplication; page: Page }> {
  const { userDataDir } = await prepareWorkspace();
  const app = await electron.launch({
    args: ["."],
    env: {
      ...process.env,
      SPARK_USER_DATA_DIR: userDataDir,
      CODARA_HOME_DIR: userDataDir,
      SPARK_HOME_DIR: userDataDir,
      SPARK_SKIP_LEGACY_MIGRATION: "1",
      SPARK_NO_SHELL_INTEGRATION: "1",
    },
  });
  const page = await app.firstWindow();
  // Wide enough that four tabs fit without scrolling.
  await page.setViewportSize({ width: 1800, height: 800 });
  await page.waitForLoadState("domcontentloaded");
  await expect(page.getByRole("button", { name: "New tab", exact: true })).toBeAttached();
  // Four tabs is the smallest strip that can tell a one-slot move from a
  // two-slot one and still have an interior gap to aim at.
  await expect.poll(() => tabIds(page), { timeout: 20_000 }).not.toHaveLength(0);
  while ((await tabIds(page)).length < 4) {
    const before = (await tabIds(page)).length;
    await page.getByRole("button", { name: "New tab", exact: true }).dispatchEvent("click");
    await page.getByRole("menuitem", { name: "Terminal", exact: true }).click();
    await expect.poll(() => tabIds(page), { timeout: 20_000 }).toHaveLength(before + 1);
  }
  return { app, page };
}

function tabIds(page: Page): Promise<string[]> {
  return page.$$eval(".spark-tabbar-scroll [data-tab-id]", (nodes) =>
    nodes.map((node) => (node as HTMLElement).dataset.tabId ?? ""),
  );
}

async function dragTab(page: Page, id: string, to: DragAnchor): Promise<void> {
  await dragWithMouse(page, tabSelector(id), to);
}

const tabSelector = (id: string): string => `.spark-tabbar-scroll [data-tab-id="${id}"]`;

async function prepareWorkspace(): Promise<{ userDataDir: string; workspaceDir: string }> {
  const root = await mkdtemp(join(tmpdir(), "codara-tab-reorder-e2e-"));
  const userDataDir = join(root, "user-data");
  const workspaceDir = join(root, "workspace");
  await Promise.all([
    mkdir(userDataDir, { recursive: true }),
    mkdir(workspaceDir, { recursive: true }),
  ]);
  await writeFile(join(workspaceDir, "README.md"), "# Tab reorder probe\n", "utf8");
  await writeFile(
    join(userDataDir, "spark-state.json"),
    JSON.stringify(
      {
        workspaces: [
          {
            id: "ws-tab-reorder",
            name: "workspace",
            cwd: workspaceDir,
            color: "#34D3C3",
            workers: [],
          },
        ],
        activeWorkspaceId: "ws-tab-reorder",
      },
      null,
      2,
    ),
    "utf8",
  );
  return { userDataDir, workspaceDir };
}

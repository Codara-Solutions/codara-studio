import { expect, test, type Page } from "@playwright/test";
import { _electron as electron, type ElectronApplication } from "playwright";
import { rm } from "node:fs/promises";
import { APP_THEME_IDS } from "../../src/shared/types";
import { workspaceColorContrast } from "../../src/shared/workspace-colors";
import { git, prepare, roomy, shots } from "./source-control-fixture";

// The history graph on the Changes tab (DESIGN.md, "Source Control"): open by
// default under the lists, a commit click opens its files in place under its
// row, a file opens its diff in that commit as a tab, and the full inspector
// is still one click away.

const commit = (page: Page, subject: string) => page.getByTestId("commit-row").filter({ hasText: subject });

test("History is open by default and a commit opens its files in place", async () => {
  test.skip(process.platform === "win32", "the fake gh is a POSIX script");
  test.setTimeout(180_000);
  const fixture = await prepare();
  const { repo, env } = fixture;
  let app: ElectronApplication | null = null;
  try {
    app = await electron.launch({ args: ["."], env });
    const page = await app.firstWindow();
    await page.waitForLoadState("domcontentloaded");
    await expect(page.getByRole("tablist", { name: "Source Control views" })).toBeVisible({ timeout: 45_000 });
    await roomy(app, page);

    await test.step("a clean tree shows the graph open, newest commit first", async () => {
      await expect(page.getByText("No changes, working tree clean.")).toBeVisible({ timeout: 15_000 });
      await expect(page.getByTestId("commit-row")).toHaveCount(2, { timeout: 15_000 });
      await expect(page.getByTestId("commit-row").first()).toContainText("fix(theme): calmer colours");
    });

    await test.step("history hashes and dates stay behind the open branch menu", async () => {
      for (let i = 0; i < 20; i++) git(repo, ["branch", "feature/preview-" + i], env);
      const trigger = page.locator(".scm-branch-trigger");
      await trigger.click();
      const filter = page.getByPlaceholder("Filter branches…");
      const menu = filter.locator("xpath=ancestor::div[contains(@class,'spark-glass')]");
      await expect(menu.getByText("feature/preview-19", { exact: true })).toBeVisible();
      await expect(filter).toBeFocused();
      const coverage = () => menu.evaluate(el => {
        const bounds = el.getBoundingClientRect();
        const hits = [];
        for (const span of Array.from(document.querySelectorAll('[data-testid="commit-row"] span'))) {
          if (span.children.length || !span.textContent) continue;
          const box = span.getBoundingClientRect();
          const x = box.left + box.width / 2;
          const y = box.top + box.height / 2;
          if (x > bounds.left && x < bounds.right && y > bounds.top && y < bounds.bottom) {
            hits.push(el.contains(document.elementFromPoint(x, y)));
          }
        }
        return hits;
      });
      // Hit testing alone cannot detect icons showing through a glass menu.
      const initial = await page.locator("html").getAttribute("data-theme");
      for (const theme of new Set(["dracula" as const, ...APP_THEME_IDS])) {
        await page.evaluate(id => window.spark.preferences.set("theme", id), theme);
        await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
        if (process.env.CODARA_PROOF_DIR) await menu.screenshot({
          path: process.env.CODARA_PROOF_DIR + "/branches-" + theme + ".png", animations: "disabled",
        });
        const alpha = await menu.evaluate(el => {
          const ctx = document.createElement("canvas").getContext("2d")!;
          ctx.fillStyle = getComputedStyle(el).backgroundColor;
          ctx.fillRect(0, 0, 1, 1);
          return ctx.getImageData(0, 0, 1, 1).data[3];
        });
        expect(alpha, theme + " branch picker must be opaque").toBe(255);
        await expect(menu).toHaveCSS("backdrop-filter", "none");
      }
      const original = APP_THEME_IDS.find(id => id === initial);
      if (original) await page.evaluate(id => window.spark.preferences.set("theme", id), original);
      const hits = await coverage();
      expect(hits.length).toBeGreaterThanOrEqual(4);
      expect(hits).not.toContain(false);
      await filter.fill("preview-19");
      await filter.press("Escape");
      await expect(filter).toHaveValue("");
      await filter.press("Escape");
      await expect(trigger).toBeFocused();
      await expect(menu).toHaveCount(0);
    });

    await test.step("branch names stay readable on their tinted badges in every theme", async () => {
      const row = page.getByTestId("commit-row").first();
      const badges = row.locator('span[title="main"], span[title="origin/main"]');
      await expect(badges.first()).toBeVisible();
      const initial = await page.locator("html").getAttribute("data-theme");
      const original = APP_THEME_IDS.find(id => id === initial);
      for (const theme of APP_THEME_IDS) {
        await page.evaluate(id => window.spark.preferences.set("theme", id), theme);
        await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
        const colors = await badges.evaluateAll(nodes => nodes.map(node => {
          const ctx = document.createElement("canvas").getContext("2d")!;
          const paint = (color: string) => {
            ctx.fillStyle = color;
            ctx.fillRect(0, 0, 1, 1);
            const rgb = ctx.getImageData(0, 0, 1, 1).data.slice(0, 3);
            return "#" + Array.from(rgb, v => v.toString(16).padStart(2, "0")).join("");
          };
          const style = getComputedStyle(node);
          paint(style.getPropertyValue("--panel"));
          return [paint(style.backgroundColor), paint(style.color)];
        }));
        expect(colors.length).toBeGreaterThan(0);
        for (const [surface, text] of colors) expect(workspaceColorContrast(surface, text), theme).toBeGreaterThanOrEqual(4.5);
      }
      if (original) await page.evaluate(id => window.spark.preferences.set("theme", id), original);
    });

    await test.step("a click opens the commit's files under its row", async () => {
      const row = commit(page, "fix(theme): calmer colours");
      await row.click();
      await expect(row).toHaveAttribute("aria-expanded", "true");
      const files = page.getByTestId("commit-files");
      await expect(files.getByTestId("commit-file")).toHaveCount(1, { timeout: 15_000 });
      const file = files.locator('[data-testid="commit-file"][data-path="src/theme.ts"]');
      await expect(file).toContainText("theme.ts");
      await expect(file).toContainText("+1");
      await expect(file.getByTestId("change-letter")).toHaveAttribute("title", "M: modified since the last commit");
      // In place: the lists and the other commit stay where they were.
      await expect(page.getByText("No changes, working tree clean.")).toBeVisible();
      await expect(commit(page, "feat: first widgets")).toBeVisible();
      await shots(page, "commit-opened");
    });

    await test.step("a file opens its diff in that commit as a tab", async () => {
      await page.locator('[data-testid="commit-file"][data-path="src/theme.ts"]').click();
      await expect(page.locator(".spark-tab--active").filter({ hasText: "theme.ts" })).toBeVisible({ timeout: 15_000 });
    });

    await test.step("Open full view still reaches the inspector, and Back returns", async () => {
      await page.getByTestId("commit-files").getByRole("button", { name: /Open full view/ }).click();
      await expect(page.getByTitle("Back to history")).toBeVisible({ timeout: 15_000 });
      await page.getByTitle("Back to history").click();
      // It comes back as it was left: still open.
      await expect(commit(page, "fix(theme): calmer colours")).toHaveAttribute("aria-expanded", "true");
      await expect(page.getByTestId("commit-file")).toHaveCount(1);
    });

    await test.step("opening another commit moves the files there; a second click folds", async () => {
      const first = commit(page, "feat: first widgets");
      await first.click();
      await expect(first).toHaveAttribute("aria-expanded", "true");
      await expect(commit(page, "fix(theme): calmer colours")).toHaveAttribute("aria-expanded", "false");
      await expect(page.getByTestId("commit-file")).toHaveCount(4, { timeout: 15_000 });
      await first.press("Enter");
      await expect(first).toHaveAttribute("aria-expanded", "false");
      await expect(page.getByTestId("commit-files")).toHaveCount(0);
    });

    await test.step("a double-click opens a commit and leaves it open", async () => {
      const first = commit(page, "feat: first widgets");
      await first.dblclick();
      await expect(first).toHaveAttribute("aria-expanded", "true");
      await first.click();
      await expect(first).toHaveAttribute("aria-expanded", "false");
    });

    await test.step("the graph is one Tab stop, and arrows move between commits", async () => {
      const rows = page.getByTestId("commit-row");
      await expect(page.locator('[data-testid="commit-row"][tabindex="0"]')).toHaveCount(1);
      await rows.first().focus();
      await page.keyboard.press("ArrowDown");
      await expect(rows.nth(1)).toBeFocused();
      await expect(rows.nth(1)).toHaveAttribute("tabindex", "0");
      await expect(rows.first()).toHaveAttribute("tabindex", "-1");
      await page.keyboard.press("Home");
      await expect(rows.first()).toBeFocused();
      await page.keyboard.press("End");
      await expect(rows.last()).toBeFocused();
    });

    await test.step("the graph header fetches and reads the history again", async () => {
      await page.locator("#source-control-tabpanel-changes").getByText("History", { exact: true }).dispatchEvent("mouseover");
      // A commit made outside the app shows once the history is read again.
      git(repo, ["commit", "-q", "--allow-empty", "-m", "chore: made in a terminal"], env);
      // Main keeps a log read for 3 s, so a click right after a poll can get
      // that read back; the next click reads git again.
      await expect(async () => {
        await page.locator("#source-control-tabpanel-changes").getByText("History", { exact: true }).dispatchEvent("mouseover");
        await page.getByTitle("Read the history again").click();
        await expect(page.getByTestId("commit-row")).toHaveCount(3, { timeout: 2_000 });
      }).toPass({ timeout: 20_000 });
      await expect(page.getByTestId("commit-row").first()).toContainText("chore: made in a terminal");
      // Fetch is the same action as the branch line's (covered there); the
      // fixture's origin is not a reachable remote, so it is not clicked here.
    });
  } finally {
    await app?.close().catch(() => undefined);
    await rm(fixture.root, { recursive: true, force: true }).catch(() => undefined);
  }
});

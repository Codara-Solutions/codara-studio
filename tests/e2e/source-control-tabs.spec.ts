import { expect, test } from "@playwright/test";
import { _electron as electron, type ElectronApplication } from "playwright";
import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { chooseMore, git, openCommitBox, prepare, roomy, shots, tab } from "./source-control-fixture";

// Source Control's three views (DESIGN.md, "Source Control"): the tree with
// the work of every branch, the open pull requests and the open issues. What
// is rarely needed waits in the "..." menu.

test("Source Control keeps work in place across the tree, pull requests and issues", async () => {
  test.skip(process.platform === "win32", "the fake gh is a POSIX script");
  test.setTimeout(180_000);
  const fixture = await prepare();
  let app: ElectronApplication | null = null;
  try {
    await writeFile(join(fixture.repo, "README.md"), "# widgets\n\nNotes.\n");
    // Enough loose new files for the tree to scroll.
    for (let i = 1; i <= 50; i += 1) {
      await writeFile(join(fixture.repo, `note-${String(i).padStart(2, "0")}.md`), `${i}\n`);
    }
    app = await electron.launch({ args: ["."], env: fixture.env });
    const page = await app.firstWindow();
    await page.waitForLoadState("domcontentloaded");
    const tabs = page.getByRole("tablist", { name: "Source Control views" });
    await expect(tabs).toBeVisible({ timeout: 45_000 });
    await roomy(app, page);

    await test.step("the tree is the first view and says what is not saved yet", async () => {
      await expect(tab(page, "Tree")).toHaveAttribute("aria-selected", "true");
      await expect(page.getByTestId("source-changes")).toContainText("51 files not saved yet", { timeout: 15_000 });
      await expect(page.getByTestId("pull-area")).toHaveText("You have the latest");
      await openCommitBox(page);
      await expect(page.getByTitle(/README\.md/).first()).toBeVisible();
      await shots(page, "changes");
    });

    await test.step("the branch name takes focus and opens the picker", async () => {
      const branch = page.getByTitle(/^On branch main\./);
      await page.getByRole("button", { name: "Reload", exact: true }).focus();
      await page.keyboard.press("Shift+Tab");
      await expect(branch).toBeFocused();
      await expect(branch).toHaveCSS("box-shadow", /rgb|oklch|color/);
      await branch.hover();
      await expect(branch).not.toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
      await branch.click();
      await expect(branch).toHaveAttribute("aria-expanded", "true");
      await expect(page.getByPlaceholder("Find a branch")).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(branch).toHaveAttribute("aria-expanded", "false");
    });

    await test.step("all three tabs stay on screen on the narrowest rails", async () => {
      await expect(tabs.getByRole("tab")).toHaveCount(3);
      for (const width of [240, 196]) {
        const fits = await tabs.evaluate((strip, w) => {
          const el = strip as HTMLElement;
          el.style.width = `${w}px`;
          el.style.flex = "none";
          const right = el.getBoundingClientRect().right;
          const last = el.lastElementChild!.getBoundingClientRect().right;
          return { overflow: el.scrollWidth - el.clientWidth, past: last - right };
        }, width);
        expect(fits.overflow, `strip at ${width}px`).toBeLessThanOrEqual(0);
        expect(fits.past, `Issues at ${width}px`).toBeLessThanOrEqual(0.5);
      }
      await tabs.evaluate((strip) => {
        (strip as HTMLElement).style.width = "";
        (strip as HTMLElement).style.flex = "";
      });
    });

    await test.step("the tree keeps its scroll across a trip to another view", async () => {
      const scroller = page.locator("#source-control-tabpanel-tree");
      await expect(page.getByTitle(/note-30\.md/).first()).toBeAttached({ timeout: 15_000 });
      const room = await scroller.evaluate((el) => el.scrollHeight - el.clientHeight);
      expect(room).toBeGreaterThan(100);
      await scroller.evaluate((el) => {
        el.scrollTop = 100;
      });
      await tab(page, "Pull requests").click();
      await expect(scroller).toBeHidden();
      await tab(page, "Tree").click();
      await expect.poll(() => scroller.evaluate((el) => el.scrollTop)).toBe(100);
    });

    await test.step("Issues lists the repository's open issues", async () => {
      await tab(page, "Issues").click();
      await expect(page.getByTitle(/README\.md/).first()).toBeHidden();
      await expect(tab(page, "Issues")).toHaveAttribute("aria-selected", "true");
      await expect(tab(page, "Issues")).toHaveAccessibleName("Issues, 2", { timeout: 30_000 });
      await expect(page.getByText("Rows jump when a file is staged")).toBeVisible();
      await expect(page.getByText("Explain what U means in the change list")).toBeVisible();
      await expect(page.getByTestId("commit-box")).toBeHidden();
      await shots(page, "issues");
    });

    await test.step("Pull requests offers to share this work, and lists no issue", async () => {
      await tab(page, "Pull requests").click();
      await expect(page.getByRole("button", { name: "Share for review" })).toBeVisible({ timeout: 30_000 });
      await expect(page.getByTitle(/README\.md/).first()).toBeHidden();
      await expect(page.getByText("Rows jump when a file is staged")).toBeHidden();
      await shots(page, "pull-requests");
    });

    await test.step("Stashes saves and lists a stash", async () => {
      await chooseMore(page, "Stashes");
      await expect(page.getByText(/^No stashes\./)).toBeVisible();
      await page.getByTitle("Stash all changes (including untracked)").click();
      await page.getByPlaceholder("Stash message (optional), Enter to stash").fill("parked notes");
      await page.getByPlaceholder("Stash message (optional), Enter to stash").press("Enter");
      await expect(page.getByText("parked notes")).toBeVisible({ timeout: 15_000 });
      await page.getByRole("button", { name: "‹ Back" }).click();
      await expect(tab(page, "Tree")).toHaveAttribute("aria-selected", "true");
      await page.getByRole("button", { name: "More", exact: true }).click();
      await expect(page.getByRole("menuitem", { name: "Stashes" })).toContainText("1");
      await page.keyboard.press("Escape");
      expect(git(fixture.repo, ["status", "--porcelain"], fixture.env)).toBe("");
    });

    await test.step("arrow keys move between views and the tree comes back as it was", async () => {
      await tab(page, "Issues").focus();
      await page.keyboard.press("Enter");
      await page.keyboard.press("Home");
      await expect(tab(page, "Tree")).toHaveAttribute("aria-selected", "true");
      await expect(tab(page, "Tree")).toBeFocused();
      await page.keyboard.press("ArrowLeft");
      await expect(tab(page, "Issues")).toHaveAttribute("aria-selected", "true");
    });

    await test.step("commit by hand opens from the menu, and a chosen amend survives a trip to another view", async () => {
      await chooseMore(page, "Commit by hand");
      await expect(tab(page, "Tree")).toHaveAttribute("aria-selected", "true");
      const box = page.getByTestId("commit-box");
      await expect(box.getByRole("textbox", { name: "Commit message" })).toBeFocused();
      await box.getByRole("button", { name: "More commit options" }).click();
      await page.getByRole("menuitemcheckbox", { name: "Amend last commit" }).click();
      await expect(box.getByRole("button", { name: "Amend Last Commit" })).toBeVisible();
      await tab(page, "Pull requests").click();
      await tab(page, "Tree").click();
      await expect(box.getByRole("button", { name: "Amend Last Commit" })).toBeVisible();
    });

    await test.step("folding the row keeps the message box as it was", async () => {
      const row = page.getByTestId("source-changes").getByRole("button");
      await row.click();
      await expect(page.getByTestId("commit-box")).toHaveCount(0);
      await row.click();
      await expect(page.getByTestId("commit-box").getByRole("button", { name: "Amend Last Commit" })).toBeVisible();
    });

    await test.step("from a focused box, the arrow opens its menu and Commit commits", async () => {
      await writeFile(join(fixture.repo, "README.md"), "# widgets\n\nMore notes.\n");
      // Main keeps a status read for 2 s; refresh until the edit shows.
      await expect(async () => {
        await page.getByRole("button", { name: "Reload", exact: true }).click();
        await expect(page.getByTestId("source-changes")).toContainText("1 file not saved yet", { timeout: 2_000 });
      }).toPass({ timeout: 20_000 });
      const box = page.getByTestId("commit-box");
      const message = box.getByRole("textbox", { name: "Commit message" });
      const arrow = box.getByRole("button", { name: "More commit options" });
      // The arrow's place inside the box: it moves if the message folds or
      // unfolds (the panel itself may scroll to bring the arrow into view).
      const offset = async () => (await arrow.boundingBox())!.y - (await box.boundingBox())!.y;
      await message.click();
      await expect(box).toHaveAttribute("data-writing", "true");
      const before = await offset();
      // Focus leaving the message for the arrow must not fold the box, or
      // the arrow jumps between press and release and the click misses.
      await arrow.click();
      await expect(page.getByRole("menuitemcheckbox", { name: "Amend last commit" })).toBeVisible();
      expect(await offset()).toBe(before);
      await expect(box).toHaveAttribute("data-writing", "true");
      // Unfocused and empty, the box is one line again, and its arrow still
      // opens the menu without the box growing under the pointer.
      await page.keyboard.press("Escape");
      await tab(page, "Tree").focus();
      await expect(box).not.toHaveAttribute("data-writing", "true");
      const resting = await offset();
      await arrow.click();
      await expect(page.getByRole("menuitemcheckbox", { name: "Amend last commit" })).toBeVisible();
      expect(await offset()).toBe(resting);
      await page.getByRole("menuitemcheckbox", { name: "Amend last commit" }).click();
      const commit = box.getByRole("button", { name: /^Commit All/ });
      await expect(commit).toBeVisible({ timeout: 15_000 });
      await message.fill("docs: more notes");
      await commit.click();
      await expect.poll(() => git(fixture.repo, ["log", "-1", "--format=%s"], fixture.env), { timeout: 15_000 }).toBe(
        "docs: more notes",
      );
    });
  } finally {
    await app?.close().catch(() => undefined);
    await rm(fixture.root, { recursive: true, force: true }).catch(() => undefined);
  }
});

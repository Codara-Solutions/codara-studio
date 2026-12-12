import { expect, test, type ElectronApplication, type Locator, type Page } from "@playwright/test";
import { _electron as electron } from "playwright";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, realpath, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

// The diff, review, Automations and Usage tabs are drawn only while their
// workspace is on screen, so going to another workspace unmounts them, as it
// does a file tab's viewer. Each comes back as the person left it: a diff
// scrolled down, a review with a file folded and its list scrolled, a half
// filled New automation form and a search word, the Usage window, and an HTML
// file's zoom and scroll in Preview.

interface Studio {
  app: ElectronApplication;
  page: Page;
  alpha: string;
  root: string;
  visitBetaAndBack: (tab: RegExp) => Promise<void>;
}

function git(cwd: string, args: string[], env: NodeJS.ProcessEnv): void {
  execFileSync("git", ["-C", cwd, ...args], { env, stdio: "ignore" });
}

const HTML = [
  "<!doctype html><html><head><title>Long page</title></head><body>",
  ...Array.from({ length: 300 }, (_, i) => `<p>Paragraph ${i + 1} keeps this page long enough to scroll.</p>`),
  "</body></html>",
].join("\n");

// Alpha: a repository with a long change to README.md and forty changed
// files, and a long HTML page. Beta: only something else to look at.
async function studio(): Promise<Studio> {
  const root = await realpath(await mkdtemp(join(tmpdir(), "codara-tabs-state-")));
  const home = join(root, "codara-home");
  const userHome = join(root, "user-home");
  const alpha = join(root, "projects", "alpha");
  const beta = join(root, "projects", "beta");
  await Promise.all([home, userHome, alpha, beta].map((dir) => mkdir(dir, { recursive: true })));
  const gitConfig = join(root, "gitconfig");
  await writeFile(gitConfig, "[user]\n\tname = Codara E2E\n\temail = e2e@example.invalid\n");
  const base: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) if (value !== undefined) base[key] = value;
  delete base.ELECTRON_RUN_AS_NODE;
  delete base.ELECTRON_RENDERER_URL;
  const gitEnv = { ...base, GIT_CONFIG_GLOBAL: gitConfig, GIT_CONFIG_NOSYSTEM: "1" };

  execFileSync("git", ["init", "-q", "-b", "main", alpha], { env: gitEnv });
  for (let i = 0; i < 40; i += 1) {
    const dir = join(alpha, `dir${String(i).padStart(2, "0")}`);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "file.ts"), Array.from({ length: 12 }, (_, n) => `export const v${i}_${n} = ${n};\n`).join(""));
  }
  await writeFile(join(alpha, "README.md"), "# readme\n" + "line\n".repeat(400));
  git(alpha, ["add", "-A"], gitEnv);
  git(alpha, ["commit", "-q", "-m", "feat: first"], gitEnv);
  for (let i = 0; i < 40; i += 1) {
    await writeFile(
      join(alpha, `dir${String(i).padStart(2, "0")}`, "file.ts"),
      Array.from({ length: 12 }, (_, n) => `export const v${i}_${n} = ${n + 100};\n`).join(""),
    );
  }
  await writeFile(join(alpha, "README.md"), "# readme changed\n" + Array.from({ length: 400 }, (_, i) => `changed line ${i}\n`).join(""));
  await writeFile(join(alpha, "guide.html"), HTML);
  await writeFile(join(beta, "other.txt"), "the other workspace\n");

  await writeFile(
    join(home, "spark-state.json"),
    JSON.stringify({
      activeWorkspaceId: "ws-alpha",
      workspaces: [
        { id: "ws-alpha", name: "Alpha", cwd: alpha, color: "#42D6C7", workers: [] },
        { id: "ws-beta", name: "Beta", cwd: beta, color: "#E2A33B", workers: [] },
      ],
    }),
  );
  await writeFile(
    join(home, "spark-preferences.json"),
    JSON.stringify({ gitAutoFetchEnabled: false, theme: "codara-classic", onboardingDone: true }),
  );
  const app = await electron.launch({
    args: ["."],
    env: {
      ...gitEnv,
      HOME: userHome,
      USERPROFILE: userHome,
      SHELL: "/bin/bash",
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
  await page.waitForLoadState("domcontentloaded");
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setSize(1400, 1000));
  await expect(page.locator('[data-workspace-id="ws-alpha"]').first()).toBeVisible({ timeout: 30_000 });
  const otherRow = page.locator(`[data-fs-path="${join(beta, "other.txt")}"]`);
  return {
    app,
    page,
    alpha,
    root,
    // Beta shows none of Alpha's tabs, so every surface of Alpha unmounts.
    visitBetaAndBack: async (tab: RegExp) => {
      await page.locator('[data-workspace-id="ws-beta"]').first().dispatchEvent("click");
      await expect(page.getByRole("tab", { name: tab })).toHaveCount(0, { timeout: 15_000 });
      await expect(otherRow).toBeVisible({ timeout: 15_000 });
      await page.locator('[data-workspace-id="ws-alpha"]').first().dispatchEvent("click");
      await expect(page.getByRole("tab", { name: tab })).toBeVisible({ timeout: 15_000 });
      await page.getByRole("tab", { name: tab }).click();
    },
  };
}

async function close(s: Studio): Promise<void> {
  await s.app.close();
  await rm(s.root, { recursive: true, force: true });
}

const scrollTopOf = (scroller: Locator) => scroller.evaluate((el) => Math.round(el.scrollTop));

// Again until it holds: a list still measuring its rows is not tall enough yet.
async function scrollTo(scroller: Locator, top: number): Promise<void> {
  await expect
    .poll(async () => {
      await scroller.evaluate((el, y) => el.scrollTo(0, y), top);
      return scrollTopOf(scroller);
    })
    .toBe(top);
  // The page reports a scroll on its next frame: let it land before moving on,
  // as it always has by the time a person reaches for another workspace.
  await scroller.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
}

test("a diff tab keeps its scroll across a workspace switch", async () => {
  test.skip(process.platform === "win32", "the fixture repository uses POSIX paths");
  test.setTimeout(120_000);
  const s = await studio();
  try {
    const { page } = s;
    await page.getByRole("list", { name: "Changes", exact: true }).getByTitle(/README\.md/).first().click();
    await expect(page.getByRole("tab", { name: /README\.md/ })).toBeVisible({ timeout: 15_000 });
    // Pinned, so it stays the README diff.
    await page.getByRole("tab", { name: /README\.md/ }).dblclick();
    await expect(page.getByText("changed line 0", { exact: true }).first()).toBeVisible({ timeout: 15_000 });
    await scrollTo(await scrollerHandle(page), 2400);

    await s.visitBetaAndBack(/README\.md/);
    await expect(page.getByText("changed line 0", { exact: true }).first()).toBeAttached({ timeout: 15_000 });
    await expect.poll(async () => scrollTopOf(await scrollerHandle(page)), { timeout: 10_000 }).toBe(2400);
  } finally {
    await close(s);
  }
});

// The diff's scroller, which has no handle of its own: the visible element in
// the workbench that scrolls furthest, marked so a locator can find it again.
async function scrollerHandle(page: Page): Promise<Locator> {
  await expect
    .poll(() =>
      page.evaluate(() => {
        document.querySelectorAll("[data-e2e-scroller]").forEach((el) => el.removeAttribute("data-e2e-scroller"));
        const main = document.querySelector("main");
        let best: HTMLElement | null = null;
        for (const el of Array.from(main?.querySelectorAll<HTMLElement>("*") ?? [])) {
          if (el.closest('[aria-hidden="true"]') || el.closest(".xterm")) continue;
          const style = getComputedStyle(el);
          if (style.visibility === "hidden" || !(style.overflowY === "auto" || style.overflowY === "scroll")) continue;
          if (el.scrollHeight <= el.clientHeight + 40) continue;
          const rect = el.getBoundingClientRect();
          if (rect.width < 100 || rect.height < 100) continue;
          if (!best || el.scrollHeight > best.scrollHeight) best = el;
        }
        best?.setAttribute("data-e2e-scroller", "");
        return !!best;
      }),
    )
    .toBe(true);
  return page.locator("[data-e2e-scroller]");
}

test("a review tab keeps its folded file and its scroll across a workspace switch", async () => {
  test.skip(process.platform === "win32", "the fixture repository uses POSIX paths");
  test.setTimeout(120_000);
  const s = await studio();
  try {
    const { page } = s;
    await page.getByTitle("Review all changes and leave notes for an agent").first().click();
    const review = page.getByTestId("review-tab");
    await expect(review.getByTestId("review-file").first()).toBeVisible({ timeout: 20_000 });
    const foldedPath = await review.getByTestId("review-file").first().getAttribute("data-path");
    const folded = review.locator(`[data-testid="review-file"][data-path="${foldedPath}"] [aria-expanded]`);
    await folded.click();
    await expect(folded).toHaveAttribute("aria-expanded", "false");
    const scroller = review.locator("[data-virtuoso-scroller]");
    await scrollTo(scroller, 1500);

    await s.visitBetaAndBack(/Review changes/);
    await expect(review.getByTestId("review-file").first()).toBeVisible({ timeout: 20_000 });
    // The list measures its rows as they come into view, so its height is not
    // the one saved: the restore lands at the same proportion, a few pixels off.
    await expect.poll(async () => Math.abs((await scrollTopOf(scroller)) - 1500), { timeout: 10_000 }).toBeLessThan(40);
    // Wheel back to the top, as a person would (a wheel ends the restore).
    const box = await scroller.boundingBox();
    expect(box).not.toBeNull();
    await page.mouse.move(box!.x + box!.width / 2, box!.y + box!.height / 2);
    await expect
      .poll(async () => {
        await page.mouse.wheel(0, -5000);
        return scrollTopOf(scroller);
      })
      .toBe(0);
    await expect(folded).toHaveAttribute("aria-expanded", "false");
  } finally {
    await close(s);
  }
});

test("Automations keeps a half-filled New automation form and its search word across a workspace switch", async () => {
  test.setTimeout(120_000);
  const s = await studio();
  try {
    const { page } = s;
    await page.getByRole("button", { name: "Open the Automations tab" }).first().click();
    const search = page.getByLabel("Find an automation");
    await expect(search).toBeVisible({ timeout: 15_000 });
    await search.fill("nightly");
    await page.locator('button[aria-label="New automation"]').click();
    const builder = page.getByTestId("automation-builder");
    await expect(builder).toBeVisible({ timeout: 15_000 });
    await builder.getByLabel("Name").fill("Tidy the changelog");
    await builder.getByLabel("What it should do").fill("Merge duplicate entries and sort by date.");

    await s.visitBetaAndBack(/^Automations/);
    await expect(search).toHaveValue("nightly");
    await expect(builder.getByLabel("Name")).toHaveValue("Tidy the changelog");
    await expect(builder.getByLabel("What it should do")).toHaveValue("Merge duplicate entries and sort by date.");

    // Cancelled, the form is gone for good.
    await builder.getByRole("button", { name: "Cancel", exact: true }).click();
    await builder.getByRole("button", { name: "Discard changes?", exact: true }).click();
    await expect(builder).toHaveCount(0);
    await s.visitBetaAndBack(/^Automations/);
    await expect(search).toHaveValue("nightly");
    await expect(page.getByTestId("automation-builder")).toHaveCount(0);
  } finally {
    await close(s);
  }
});

test("Usage keeps its window across a workspace switch", async () => {
  test.setTimeout(120_000);
  const s = await studio();
  try {
    const { page } = s;
    await page.getByRole("button", { name: "Usage analytics" }).first().click();
    const windows = page.getByRole("group", { name: "Usage window" });
    await expect(windows).toBeVisible({ timeout: 15_000 });
    await windows.getByRole("button", { name: "1y" }).click();
    await expect(windows.getByRole("button", { name: "1y" })).toHaveAttribute("aria-pressed", "true");

    await s.visitBetaAndBack(/^Usage/);
    await expect(windows.getByRole("button", { name: "1y" })).toHaveAttribute("aria-pressed", "true");
  } finally {
    await close(s);
  }
});

async function guest(app: ElectronApplication, script: string): Promise<unknown> {
  return app.evaluate(async ({ webContents }, code) => {
    const page = webContents.getAllWebContents().find((wc) => wc.getType() === "webview" && wc.getTitle() === "Long page");
    return page ? page.executeJavaScript(code) : null;
  }, script);
}

test("an HTML file in Preview keeps its zoom and scroll across a workspace switch", async () => {
  test.setTimeout(120_000);
  const s = await studio();
  try {
    const { page, app } = s;
    const row = page.locator(`[data-fs-path="${join(s.alpha, "guide.html")}"]`);
    await expect(row).toBeVisible({ timeout: 15_000 });
    await row.dispatchEvent("click");
    await expect(page.getByRole("tab", { name: "guide.html" })).toBeVisible();
    await page.getByRole("tab", { name: "guide.html" }).dblclick();
    await expect(page.getByRole("button", { name: "Preview", exact: true })).toHaveAttribute("aria-pressed", "true");
    await expect.poll(() => guest(app, "document.readyState"), { timeout: 15_000 }).toBe("complete");
    // The page's zoom is stepped from the tab's View menu, which stays open
    // across steps.
    await page.getByRole("button", { name: "View", exact: true }).filter({ visible: true }).click();
    const zoomIn = page.getByRole("menuitem", { name: "Zoom in" });
    await zoomIn.click();
    await zoomIn.click();
    await page.keyboard.press("Escape");
    const level = page.getByTestId("viewer-zoom-level").filter({ visible: true });
    await expect(level).toHaveText("125%");
    await expect
      .poll(async () => {
        await guest(app, "scrollTo(0, 1800)");
        return guest(app, "Math.round(scrollY)");
      })
      .toBe(1800);
    // The page reports its scroll a moment after the last scroll event.
    await page.waitForTimeout(500);

    await s.visitBetaAndBack(/guide\.html/);
    await expect(page.getByRole("button", { name: "Preview", exact: true })).toHaveAttribute("aria-pressed", "true");
    await expect(level).toHaveText("125%", { timeout: 15_000 });
    await expect.poll(() => guest(app, "Math.round(scrollY)"), { timeout: 15_000 }).toBe(1800);

    // The file saved again on disk (written aside and moved over it, as
    // editors do) loads at the top, with no scroll event to say so: that
    // place is the one kept, not the old one.
    await writeFile(join(s.alpha, "guide.html.saving"), HTML.replace("</body>", "<p>Saved again.</p></body>"));
    await rename(join(s.alpha, "guide.html.saving"), join(s.alpha, "guide.html"));
    await expect.poll(() => guest(app, "document.body.textContent.includes('Saved again.')"), { timeout: 15_000 }).toBe(
      true,
    );
    await expect.poll(() => guest(app, "Math.round(scrollY)")).toBe(0);
    await page.waitForTimeout(500);
    await s.visitBetaAndBack(/guide\.html/);
    await expect(level).toHaveText("125%", { timeout: 15_000 });
    await expect.poll(() => guest(app, "document.readyState"), { timeout: 15_000 }).toBe("complete");
    await page.waitForTimeout(500);
    expect(await guest(app, "Math.round(scrollY)")).toBe(0);
  } finally {
    await close(s);
  }
});

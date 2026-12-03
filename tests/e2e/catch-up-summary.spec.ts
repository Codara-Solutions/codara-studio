import { test, expect, type Page } from "@playwright/test";
import { _electron as electron, type ElectronApplication } from "playwright";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Finished as a summary, against a throwaway Codara home holding invented
// reports: one line per subject with where it stands now, a header line
// with how many reports from how many sessions, a line that opens on its
// newest report with the older ones under "Earlier", links through the
// app's link routing, the keyboard, "and N more", the height a closed
// summary takes, and Got it.
//
// CATCH_UP_SHOTS=<dir> saves the pictures (2x, and a 4x close-up),
// CATCH_UP_THEME=<theme id> picks the theme, CATCH_UP_NARROW=1 the side
// panels' smallest width.

const MIN = 60_000;
const WS = "ws-almanac";
const SHOTS = process.env.CATCH_UP_SHOTS;
const THEME = process.env.CATCH_UP_THEME;
const NARROW = process.env.CATCH_UP_NARROW === "1";
const SET = `${THEME || "default"}${NARROW ? "-narrow" : ""}`;

interface Report {
  text: string;
  ago: number;
  items?: string[];
  proof?: string[];
}

function item(report: Report, now: number) {
  const at = now - report.ago * MIN;
  return {
    key: `${report.text.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim()}@${at}`,
    text: report.text,
    at,
    ...(report.items ? { items: report.items } : {}),
    ...(report.proof ? { proof: report.proof } : {}),
  };
}

function pane(id: string, title: string, reports: Report[], now: number, gotItAgo: number, questions: string[] = []) {
  return {
    paneId: `pane-${id}`,
    workspaceId: WS,
    tabId: `tab-${id}`,
    title,
    sessionId: `session-${id}`,
    questions: questions.map((text) => ({ key: text.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim(), text, asked: 1, firstAt: now - 5 * MIN, lastAt: now - 5 * MIN, seenAt: null })),
    finished: reports.map((report) => item(report, now)).sort((a, b) => a.at - b.at),
    running: [],
    answered: false,
    updatedAt: now,
    gotItAt: now - gotItAgo * MIN,
  };
}

// One coordinator session, an hour of work: 7 reports, 9 results about 4 subjects.
const DESK: Report[] = [
  {
    text: "The checks on #48 were red; the date parser is fixed",
    ago: 60,
    items: ["The checks on [#48](https://github.com/acme/almanac/pull/48) were red; the date parser is fixed", "Two slow tests are pinned"],
    proof: ["The almanac suite passes, 212 tests"],
  },
  { text: "A builder fixed six review findings on #48. The seventh is a note.", ago: 50 },
  {
    text: "The reviewer approved #48. Two notes are left for a later round.",
    ago: 40,
    items: ["The reviewer approved #48. Two notes are left for a later round.", "**Notes**: a clearer error text, one test name"],
  },
  { text: "Seed export writes one file per bed", ago: 30, items: ["**Seed export** writes one file per bed"] },
  { text: "Seed export is waiting for the second builder", ago: 22, items: ["**Seed export** is waiting for the second builder"] },
  { text: "#51 is through its review rounds and merged.", ago: 15 },
  { text: "What the night builder left: a draft of the watering schedule and two open questions.", ago: 8 },
];

// Three sessions: 12 reports about 8 subjects.
const BUSY = {
  desk: [
    { text: "The checks on #48 were red; the date parser is fixed", ago: 70 },
    { text: "A builder fixed six review findings on #48.", ago: 55 },
    { text: "The reviewer approved #48.", ago: 41 },
    { text: "#51 is merged.", ago: 33 },
  ],
  garden: [
    { text: "Seed export writes one file per bed", ago: 65, items: ["**Seed export** writes one file per bed"] },
    { text: "Seed export reads the old format too", ago: 44, items: ["**Seed export** reads the old format too"] },
    { text: "Seed export is waiting for the second builder", ago: 21, items: ["**Seed export** is waiting for the second builder"] },
    { text: "Bed sizes are in centimetres now", ago: 12, items: ["**Bed sizes** are in centimetres now"] },
  ],
  night: [
    { text: "acme/almanac#60 has its first draft", ago: 50 },
    { text: "acme/weather#60 failed on the frost table", ago: 30 },
    { text: "Frost alerts go out at six", ago: 18, items: ["**Frost alerts** go out at six"] },
    { text: "Left the pruning notes in the shared folder.", ago: 4 },
  ],
} satisfies Record<string, Report[]>;

const ASK = "Should the watering schedule skip the beds under the greenhouse roof when the forecast says rain for the whole day?";

interface Fixture {
  root: string;
  home: string;
  env: Record<string, string>;
}

async function prepare(panes: unknown[]): Promise<Fixture> {
  const root = await mkdtemp(join(tmpdir(), "codara-catch-up-summary-"));
  const home = join(root, "codara-home");
  const userHome = join(root, "user-home");
  const project = join(root, "projects", "almanac");
  await Promise.all([mkdir(home, { recursive: true }), mkdir(userHome, { recursive: true }), mkdir(project, { recursive: true })]);
  await Promise.all([
    writeFile(join(project, "README.md"), "# Almanac\n", "utf8"),
    writeFile(
      join(home, "spark-state.json"),
      JSON.stringify({ workspaces: [{ id: WS, name: "Almanac", cwd: project, color: "#7FB069", icon: "code", workers: [] }], activeWorkspaceId: WS }),
      "utf8",
    ),
    writeFile(join(home, "spark-preferences.json"), JSON.stringify({ catchUpPanel: true, ...(THEME ? { theme: THEME } : {}) }), "utf8"),
    writeFile(join(home, "catch-up.json"), JSON.stringify({ version: 1, panes }), "utf8"),
  ]);
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) if (value !== undefined && !/^(SPARK|CODARA)_/.test(key)) env[key] = value;
  for (const key of ["SPARK_E2E_BACKGROUND", "CODARA_CHROME_LINK", "CODARA_E2E_SEED_TERMINAL", "CODARA_DISABLE_KEYCHAIN"]) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  Object.assign(env, {
    HOME: userHome,
    USERPROFILE: userHome,
    CLAUDE_CONFIG_DIR: join(userHome, ".claude"),
    CODEX_HOME: join(userHome, ".codex"),
    CODARA_HOME_DIR: home,
    SPARK_HOME_DIR: home,
    SPARK_USER_DATA_DIR: home,
    SPARK_SKIP_LEGACY_MIGRATION: "1",
    SPARK_NO_SHELL_INTEGRATION: "1",
    SPARK_ALLOW_MULTI: "1",
  });
  return { root, home, env };
}

async function launch(fixture: Fixture, height: number): Promise<{ app: ElectronApplication; page: Page }> {
  const app = await electron.launch({ args: [".", ...(SHOTS ? ["--force-device-scale-factor=2"] : [])], env: fixture.env });
  const page = await app.firstWindow();
  await page.setViewportSize({ width: 1400, height: 900 });
  await page.waitForLoadState("domcontentloaded");
  await expect(page.getByText("README.md", { exact: true })).toBeVisible({ timeout: 30_000 });
  await page.evaluate(
    ({ narrow, height }) => {
      const saved = JSON.parse(localStorage.getItem("spark.panels:v1") ?? "{}");
      localStorage.setItem("spark.panels:v1", JSON.stringify({ ...saved, ...(narrow ? { leftWidth: 196, rightWidth: 300 } : {}), catchUpHeight: height }));
    },
    { narrow: NARROW, height },
  );
  await page.reload();
  await expect(page.locator('[data-testid="catch-up-panel"]')).toBeVisible({ timeout: 30_000 });
  // The pointer off the panel, so the list takes what comes in.
  await page.mouse.move(700, 450);
  return { app, page };
}

function clock(page: Page, at: number): Promise<string> {
  return page.evaluate((value) => new Date(value).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hour12: false }), at);
}

async function shots(page: Page, name: string, closeUp?: string): Promise<void> {
  if (!SHOTS) return;
  await mkdir(SHOTS, { recursive: true });
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await page.mouse.move(700, 6);
  await page.waitForTimeout(350);
  const cdp = await page.context().newCDPSession(page);
  const capture = async (file: string, clip: { x: number; y: number; width: number; height: number }, scale: number) => {
    const { data } = await cdp.send("Page.captureScreenshot", { format: "png", clip: { ...clip, scale } });
    await writeFile(join(SHOTS, `${SET}-${name}-${file}.png`), Buffer.from(data, "base64"));
  };
  // The window runs at a device scale of 2: a clip at scale 1 is 2x, at 2 is 4x.
  const panel = (await page.locator('[data-panel-section="catchUp"]').boundingBox())!;
  await capture("2x", panel, 1);
  if (closeUp) {
    const part = (await page.locator(closeUp).first().boundingBox())!;
    const list = (await page.locator(".catch-up__scroll").boundingBox())!;
    const top = Math.max(part.y - 4, list.y);
    const bottom = Math.min(part.y + part.height + 4, list.y + list.height);
    await capture("4x", { x: panel.x, y: top, width: panel.width, height: bottom - top }, 2);
  }
  await cdp.detach();
}

test("Finished is a summary by subject; a line opens its newest report and the earlier ones", async () => {
  test.setTimeout(180_000);
  const now = Date.now();
  const fixture = await prepare([pane("desk", "Release desk", DESK, now, 65, [ASK])]);
  const { app, page } = await launch(fixture, SHOTS ? 520 : 300);
  try {
    // The app's handler for a plain link open, replaced once the window is up.
    await app.evaluate(({ ipcMain }) => {
      const opened: string[] = [];
      (globalThis as { __catchUpOpened?: string[] }).__catchUpOpened = opened;
      ipcMain.removeHandler("app:openLink");
      ipcMain.handle("app:openLink", (_event, url: string) => {
        opened.push(url);
      });
    });
    const opened = () => app.evaluate(() => (globalThis as { __catchUpOpened?: string[] }).__catchUpOpened ?? []);
    const panel = page.locator('[data-testid="catch-up-panel"]');
    const finished = panel.getByRole("region", { name: "Finished" });
    const lines = finished.getByTestId("catch-up-subject");

    await test.step("the header and one line per subject, newest first", async () => {
      // 9 results in 7 reports: "Two slow tests are pinned" and the notes join the session's own line.
      await expect(finished.getByTestId("catch-up-summary-count")).toHaveText(`9 updates from 1 session, since ${await clock(page, now - 65 * MIN)}`);
      await expect(lines).toHaveCount(4);
      await expect(lines.nth(0)).toContainText("What the night builder left: a draft of the watering schedule and two open questions.");
      await expect(lines.nth(0)).toContainText("3 updates");
      await expect(lines.nth(1)).toContainText("#51 is through its review rounds and merged.");
      await expect(lines.nth(1)).toContainText("merged");
      await expect(lines.nth(2)).toContainText("Seed export is waiting for the second builder");
      await expect(lines.nth(2)).toContainText("waiting");
      await expect(lines.nth(2)).toContainText("2 updates");
      // Where #48 stands now: its newest report's first sentence.
      await expect(lines.nth(3).locator(".catch-up__line-text")).toHaveText("The reviewer approved #48.");
      await expect(lines.nth(3)).toContainText("approved");
      await expect(lines.nth(3)).toContainText("3 updates");
      // The words wrap to two lines at most, then an ellipsis.
      await expect(lines.nth(0).locator(".catch-up__line-text")).toHaveCSS("white-space", "normal");
      await expect(lines.nth(0).locator(".catch-up__line-text")).toHaveCSS("-webkit-line-clamp", "2");
      // One session listed: the count says so, and no line names it.
      await expect(finished).not.toContainText("Release desk");
    });

    await test.step("closed, a line is no taller than a Needs you row", async () => {
      // A Needs you row: two lines of text and one of where it came from. A
      // Finished line: two lines of words and one of its state and count.
      const row = (await panel.getByRole("region", { name: "Needs you" }).locator(".catch-up__row").first().boundingBox())!;
      expect(row.height).toBeGreaterThanOrEqual(52);
      for (let i = 0; i < 4; i += 1) {
        const line = (await lines.nth(i).boundingBox())!;
        expect(line.height).toBeLessThanOrEqual(row.height + 1);
      }
    });
    await shots(page, "1-summary", '[aria-label="Finished"]');

    const pr = lines.nth(3).getByRole("button").first();
    await test.step("keyboard: arrows move between lines, Space and Enter open and close", async () => {
      await lines.nth(0).getByRole("button").focus();
      for (let i = 0; i < 3; i += 1) await page.keyboard.press("ArrowDown");
      await expect(pr).toBeFocused();
      await page.keyboard.press("ArrowDown");
      await expect(pr).toBeFocused();
      await page.keyboard.press("ArrowUp");
      await expect(lines.nth(2).getByRole("button").first()).toBeFocused();
      await page.keyboard.press("ArrowDown");
      await page.keyboard.press("Space");
      await expect(pr).toHaveAttribute("aria-expanded", "true");
      await page.keyboard.press("Enter");
      await expect(pr).toHaveAttribute("aria-expanded", "false");
    });

    await test.step("a press opens the newest report, then Earlier with the older ones", async () => {
      const section = page.locator('[data-panel-section="catchUp"]');
      const before = (await section.boundingBox())!.height;
      await pr.click();
      await expect(pr).toHaveAttribute("aria-expanded", "true");
      const detail = lines.nth(3).locator("> .catch-up__detail");
      await expect(pr).toContainText("The reviewer approved #48. Two notes are left for a later round.");
      await expect(detail.locator("strong", { hasText: "Notes" })).toBeVisible();
      await expect(detail.getByRole("button", { name: "Got it" }).first()).toBeVisible();
      await expect(detail.getByRole("heading", { name: "Earlier" })).toBeVisible();
      const earlier = detail.locator(".is-earlier > .catch-up__row");
      await expect(earlier).toHaveCount(2);
      await expect(earlier.nth(0)).toContainText(await clock(page, now - 50 * MIN));
      await expect(earlier.nth(0)).toContainText("A builder fixed six review findings on #48.");
      await expect(earlier.nth(0)).not.toContainText("The seventh is a note.");
      await expect(earlier.nth(1)).toContainText("The checks on #48 were red; the date parser is fixed");
      // The open line scrolls inside the section, which keeps its height.
      expect((await section.boundingBox())!.height).toBe(before);
      await shots(page, "2-open", '[data-testid="catch-up-subject"].is-open');

      // An earlier report opens the same way, on a key.
      const oldest = earlier.nth(1).getByRole("button").first();
      await oldest.focus();
      await page.keyboard.press("ArrowUp");
      await expect(earlier.nth(0).getByRole("button").first()).toBeFocused();
      await page.keyboard.press("ArrowDown");
      await page.keyboard.press("Enter");
      await expect(oldest).toHaveAttribute("aria-expanded", "true");
      await expect(pr).toHaveAttribute("aria-expanded", "true");
      await expect(earlier.nth(1).getByText("The almanac suite passes, 212 tests")).toBeVisible();
      await expect(earlier.nth(1).getByRole("button", { name: "Got it" })).toBeVisible();
      await expect(panel.locator("button a, button [href]")).toHaveCount(0);

      // Its pull request link goes through the link routing.
      const link = earlier.nth(1).getByRole("link", { name: "#48" });
      await link.click();
      await expect(page.getByRole("menu")).toBeVisible();
      await page.keyboard.press("Escape");
      await link.click({ modifiers: ["Control"] });
      await expect.poll(opened).toEqual(["https://github.com/acme/almanac/pull/48"]);
    });

    await test.step("Got it clears the summary and its history", async () => {
      await page.mouse.move(700, 450);
      await panel.locator(".catch-up__ack").click();
      await expect(finished).toHaveCount(0);
      await expect(panel.getByRole("region", { name: "Needs you" })).toBeVisible();
    });
  } finally {
    await app.close();
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test("past five subjects: four lines and 'and N more', which opens the rest", async () => {
  test.setTimeout(120_000);
  const now = Date.now();
  const fixture = await prepare([
    pane("desk", "Release desk", BUSY.desk, now, 90),
    pane("garden", "Garden map", BUSY.garden, now, 80),
    pane("night", "Night builder", BUSY.night, now, 75),
  ]);
  const { app, page } = await launch(fixture, SHOTS ? 520 : 400);
  try {
    const finished = page.locator('[data-testid="catch-up-panel"]').getByRole("region", { name: "Finished" });
    const lines = finished.getByTestId("catch-up-subject");
    await expect(finished.getByTestId("catch-up-summary-count")).toHaveText(`12 updates from 3 sessions, since ${await clock(page, now - 75 * MIN)}`);
    await expect(lines).toHaveCount(4);
    await expect(lines.nth(0)).toContainText("Left the pruning notes in the shared folder.");
    await expect(lines.nth(1)).toContainText("Bed sizes are in centimetres now");
    await expect(lines.nth(2)).toContainText("Frost alerts go out at six");
    await expect(lines.nth(3)).toContainText("Seed export is waiting for the second builder");
    await expect(lines.nth(3)).toContainText("3 updates");
    // Three sessions listed: each line says which one it came from.
    await expect(lines.nth(0).locator(".catch-up__line-meta")).toHaveText("Night builder");
    await expect(lines.nth(3).locator(".catch-up__line-meta")).toContainText("Garden map");
    const more = finished.getByRole("button", { name: "and 4 more" });
    await expect(more).toHaveAttribute("aria-expanded", "false");
    await shots(page, "3-more-closed");
    await more.focus();
    await page.keyboard.press("Enter");
    const fewer = finished.getByRole("button", { name: "Show fewer" });
    await expect(fewer).toHaveAttribute("aria-expanded", "true");
    await expect(lines).toHaveCount(8);
    // Two repositories with the same number are two lines, each with its repository.
    await expect(lines.nth(4)).toContainText("acme/weather#60 failed on the frost table");
    await expect(lines.nth(4)).toContainText("failed");
    await expect(lines.nth(5)).toContainText("#51 is merged.");
    await expect(lines.nth(7)).toContainText("acme/almanac#60 has its first draft");
    await expect(lines.nth(6)).toContainText("The reviewer approved #48.");
    await shots(page, "4-more-open", '[aria-label="Finished"]');
    await fewer.click();
    await expect(lines).toHaveCount(4);
  } finally {
    await app.close();
    await rm(fixture.root, { recursive: true, force: true });
  }
});

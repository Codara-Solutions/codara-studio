import { test, expect, type Page } from "@playwright/test";
import { _electron as electron, type ElectronApplication } from "playwright";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { build } from "esbuild";

// Finished as a summary of what was done, and asks answerable from their
// rows, against a throwaway Codara home. The state file is written by the
// store itself (src/main/catch-up.ts, as checked out) from an hour of
// invented end-of-turn messages in the shapes a coordinator writes: a full
// report with three results and two asks with options and a pick, then
// wake-ups that report no result, a "Still waiting" line inside a status
// sentence naming a pull request, a result with a raw address, and Still
// waiting lines that repeat the asks in fewer words.
//
// CATCH_UP_SHOTS=<dir> saves the pictures (2x and 4x close-ups),
// CATCH_UP_THEME=<theme id> picks the theme, CATCH_UP_NARROW=1 the side
// panels' smallest width. CATCH_UP_BEFORE=1 only takes the pictures, for the
// code before this change.

const MIN = 60_000;
const WS = "ws-almanac";
const ROOT = resolve(__dirname, "..", "..");
const SHOTS = process.env.CATCH_UP_SHOTS;
const THEME = process.env.CATCH_UP_THEME;
const NARROW = process.env.CATCH_UP_NARROW === "1";
const BEFORE = process.env.CATCH_UP_BEFORE === "1";
const SET = `${BEFORE ? "before" : "after"}-${THEME || "default"}${NARROW ? "-narrow" : ""}`;

const PULL = (n: number) => `https://github.com/acme/almanac/pull/${n}`;

/** An hour of one coordinator session, oldest first: minutes ago and the message. */
const MESSAGES: Array<[number, string]> = [
  [
    80,
    [
      "**Changed**",
      `- **Frost alerts**: the night builder's fix is merged in [#176](${PULL(176)}); alerts go out at six again.`,
      `- **Seed export** writes one file per bed ([#182](${PULL(182)})), waiting for review.`,
      "- **Watering schedule**: a first draft is in the shared folder (https://example.com/drafts/watering).",
      "",
      "**Verified**",
      "- 212 almanac tests pass",
      "",
      "**Need from you**",
      "1. **Approve #182** (seed export): merge now, or wait for the second review?",
      "   - (a) Merge now: the export is behind a flag",
      "   - (b) Wait for the second review, about an hour",
      "   - My pick: (a)",
      "2. **Bucket name** for the nightly backups: `almanac-nightly` or `backups-eu`? My pick: `backups-eu`, it says where the data lives.",
    ].join("\n"),
  ],
  [70, "Nothing finished yet since the last report."],
  [60, `The watch is re-armed for the three builders; nothing new since the last report. Still waiting: your Approve on [#182](${PULL(182)}), the bucket name.`],
  [50, "The frost table fix is live (https://example.com/releases/48). The release passed its gates."],
  [40, `Builder 2 is done: the planting calendar reads the new frost dates, in [#191](${PULL(191)}), and CI is green.`],
  [20, "Still waiting: your Approve on #182 and the bucket name."],
  [10, "Nothing new since the last report. Still running: the three builders. Still waiting: your Approve on #182, the bucket name."],
  [
    5,
    [
      "**Changed**",
      `- **Bed sizes** are in centimetres now ([#193](${PULL(193)}))`,
      `- Merged the [#176](${PULL(176)}) follow-up: the alert text names the bed`,
      "",
      "**Still running**",
      "- The night builder on #194",
      "",
      "Still waiting: your Approve on #182, the bucket name.",
    ].join("\n"),
  ],
];

interface Fixture {
  root: string;
  home: string;
  env: Record<string, string>;
}

/** The state file as the checked-out store writes it from MESSAGES. */
async function writeState(root: string, home: string, now: number): Promise<void> {
  const outfile = join(root, "store.cjs");
  await build({
    entryPoints: [join(ROOT, "src", "main", "catch-up.ts")],
    outfile,
    bundle: true,
    platform: "node",
    format: "cjs",
    alias: { "@shared": join(ROOT, "src", "shared") },
    external: ["electron"],
    logLevel: "silent",
  });
  type Listener = (event: Record<string, unknown>) => void;
  // Typed here, not imported: the main process's sources are no part of the e2e program.
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { CatchUpStore } = require(outfile) as {
    CatchUpStore: new (deps: { file: string; now: () => number; subscribe: (listener: Listener) => () => void; changed: () => void }) => { setEnabled(on: boolean): void };
  };
  const clock = { at: now - 90 * MIN };
  const listeners = new Set<Listener>();
  const store = new CatchUpStore({
    file: join(home, "catch-up.json"),
    now: () => clock.at,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    changed: () => {},
  });
  store.setEnabled(true);
  for (const [ago, message] of MESSAGES) {
    clock.at = now - ago * MIN;
    const event = { kind: "report", message, paneId: "pane-coord", workspaceId: WS, tabId: "tab-coord", tabTitle: "Coordinator", sessionId: "session-coord", at: clock.at };
    for (const listener of listeners) listener(event);
  }
  store.setEnabled(false);
}

async function prepare(now: number): Promise<Fixture> {
  const root = await mkdtemp(join(tmpdir(), "codara-catch-up-done-"));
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
    writeState(root, home, now),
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
  await page.mouse.move(700, 450);
  return { app, page };
}

async function shots(page: Page, name: string, closeUp: string): Promise<void> {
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
  const panel = (await page.locator('[data-panel-section="catchUp"]').boundingBox())!;
  await capture("2x", panel, 1);
  const part = (await page.locator(closeUp).first().boundingBox())!;
  const list = (await page.locator(".catch-up__scroll").boundingBox())!;
  const top = Math.max(part.y - 4, list.y);
  const bottom = Math.min(part.y + part.height + 4, list.y + list.height);
  await capture("4x", { x: panel.x, y: top, width: panel.width, height: bottom - top }, 2);
  await cdp.detach();
}

test("Finished says what was done, by result; an ask shows its options and pick on its row", async () => {
  test.setTimeout(180_000);
  const now = Date.now();
  const fixture = await prepare(now);
  const { app, page } = await launch(fixture, 720);
  try {
    const panel = page.locator('[data-testid="catch-up-panel"]');
    const finished = panel.getByRole("region", { name: "Finished" });
    const needs = panel.getByRole("region", { name: "Needs you" });
    await expect(finished).toBeVisible();
    await shots(page, "finished", '[aria-label="Finished"]');
    await shots(page, "needs", '[aria-label="Needs you"]');
    if (BEFORE) return;

    await test.step("one line per thing done, each in its own words, no addresses", async () => {
      const lines = finished.getByTestId("catch-up-subject");
      const text = await lines.locator(".catch-up__line-text").allInnerTexts();
      expect(text.join("\n")).not.toMatch(/https?:|example\.com|nothing new|Nothing finished|re-armed/i);
      // Six things, newest first: #193, #176 (its follow-up, then the fix), #191, the frost
      // table fix (no number: the session's own line), then the seed export and the watering draft.
      await expect(lines).toHaveCount(4);
      await expect(finished.getByText("and 2 more", { exact: true })).toBeVisible();
      await expect(lines.nth(0)).toContainText("#193");
      await expect(lines.nth(0)).toContainText("Bed sizes are in centimetres now");
      await expect(lines.nth(1)).toContainText("Merged the #176 follow-up: the alert text names the bed");
      await expect(lines.nth(1)).toContainText("2 updates");
      await expect(lines.nth(2)).toContainText("#191");
      await expect(lines.nth(3)).toContainText("The frost table fix is live.");
      // The count is what is listed: 7 updates about 6 things.
      await expect(finished.getByTestId("catch-up-summary-count")).toContainText("7 updates from 1 session");
      // One session listed: no line names it.
      await expect(finished).not.toContainText("Coordinator");
    });

    await test.step("a long line wraps to two lines before it is cut", async () => {
      // "Builder 2 is done: ...": cut on one line, it read as a fragment.
      const words = finished.getByTestId("catch-up-subject").nth(2).locator(".catch-up__line-text");
      const box = await words.evaluate((element) => ({
        height: element.getBoundingClientRect().height,
        line: parseFloat(getComputedStyle(element).lineHeight),
        cut: element.scrollHeight > element.clientHeight + 1,
      }));
      expect(box.height).toBeGreaterThanOrEqual(2 * box.line - 1);
      expect(box.height).toBeLessThanOrEqual(2 * box.line + 1);
      // At the wide width the whole sentence fits in its two lines.
      if (!NARROW) expect(box.cut).toBe(false);
      // The state chip and the count sit under the words, never beside them.
      const merged = finished.getByTestId("catch-up-subject").nth(1);
      const text = (await merged.locator(".catch-up__line-text").boundingBox())!;
      const chip = (await merged.locator(".catch-up__state").boundingBox())!;
      expect(chip.y).toBeGreaterThanOrEqual(text.y + text.height - 1);
      expect(Math.abs(chip.x - text.x)).toBeLessThanOrEqual(1);
    });

    await test.step("an ask's row holds its options and the pick; the shorter repeats add no row", async () => {
      const rows = needs.locator(".catch-up__row");
      await expect(rows).toHaveCount(2);
      await expect(rows.nth(0)).toContainText("Approve #182 (seed export): merge now, or wait for the second review?");
      await expect(rows.nth(0)).toContainText("(a) Merge now: the export is behind a flag");
      await expect(rows.nth(0)).toContainText("(b) Wait for the second review, about an hour");
      await expect(rows.nth(0)).toContainText("My pick: (a)");
      await expect(rows.nth(1)).toContainText("My pick: backups-eu, it says where the data lives.");
      // Asked in the report, then again by the three Still waiting lines and the last report; the wake-up names none.
      await expect(rows.nth(0)).toContainText("asked 5 times");
      await expect(needs).not.toContainText("your Approve on");
    });
  } finally {
    await app.close();
    await rm(fixture.root, { recursive: true, force: true });
  }
});

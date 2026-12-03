import { test, expect, type Page } from "@playwright/test";
import { _electron as electron, type ElectronApplication } from "playwright";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { build } from "esbuild";

// Catch-up lists only outcomes and blockers, what needs a decision and the
// answers to what was asked, against a throwaway Codara home. The state file
// is written by the store itself (src/main/catch-up.ts, as checked out) from
// one invented end-of-turn report in the shape a coordinator writes: results
// that only say work started next to one ready to judge, a monitor and a
// builder still running, then under Need from you a line that says nothing is
// needed and a long "Still waiting:" question. The narrowest side panel the
// owner uses (320 to 360 px), in a dark and a light theme: the ask shows its
// subject, what a yes changes and every condition on its closed row.
//
// CATCH_UP_SHOTS=<dir> saves a picture of the panel for each width and theme.

const MIN = 60_000;
const WS = "ws-bakery";
const ROOT = resolve(__dirname, "..", "..");
const SHOTS = process.env.CATCH_UP_SHOTS;

const ASK_PARTS = [
  "Is the wider photo-licence rule OK?",
  "A yes lets me also use public-domain recipe photos and open nutrition tables whose licence allows it;",
  "still nothing from customers.",
  "Copies of rival menus stay reference-only unless you say otherwise.",
];

const MESSAGE = [
  "**Changed**",
  "- A builder agent is now drafting the menu mock-up for the spring card",
  "- Recipe board: an agent is collecting 25 sample recipes for the tasting",
  "- **Tasting board** is ready for you to judge: twelve dishes, each with its photo",
  "",
  "**Still running**",
  "- The monitor for builders and checks",
  "- The night builder on #44",
  "",
  "**Need from you**",
  "Nothing right now; the tasting board is the next thing you get.",
  "",
  `Still waiting: ${ASK_PARTS.join(" ").replace(/^Is/, "is")}`,
].join("\n");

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
  const at = now - 10 * MIN;
  const listeners = new Set<Listener>();
  const store = new CatchUpStore({
    file: join(home, "catch-up.json"),
    now: () => at,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    changed: () => {},
  });
  store.setEnabled(true);
  const event = { kind: "report", message: MESSAGE, paneId: "pane-coord", workspaceId: WS, tabId: "tab-coord", tabTitle: "Coordinator", sessionId: "session-coord", at };
  for (const listener of listeners) listener(event);
  store.setEnabled(false);
}

async function launch(width: number, theme: string): Promise<{ app: ElectronApplication; page: Page; root: string }> {
  const now = Date.now();
  const root = await mkdtemp(join(tmpdir(), "codara-catch-up-matters-"));
  const home = join(root, "codara-home");
  const userHome = join(root, "user-home");
  const project = join(root, "projects", "bakery");
  await Promise.all([mkdir(home, { recursive: true }), mkdir(userHome, { recursive: true }), mkdir(project, { recursive: true })]);
  await Promise.all([
    writeFile(join(project, "README.md"), "# Bakery\n", "utf8"),
    writeFile(
      join(home, "spark-state.json"),
      JSON.stringify({ workspaces: [{ id: WS, name: "Bakery", cwd: project, color: "#7FB069", icon: "code", workers: [] }], activeWorkspaceId: WS }),
      "utf8",
    ),
    writeFile(join(home, "spark-preferences.json"), JSON.stringify({ catchUpPanel: true, theme }), "utf8"),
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
  const app = await electron.launch({ args: [".", ...(SHOTS ? ["--force-device-scale-factor=2"] : [])], env });
  const page = await app.firstWindow();
  await page.setViewportSize({ width: 1400, height: 900 });
  await page.waitForLoadState("domcontentloaded");
  await expect(page.getByText("README.md", { exact: true })).toBeVisible({ timeout: 30_000 });
  await page.evaluate((rightWidth) => {
    const saved = JSON.parse(localStorage.getItem("spark.panels:v1") ?? "{}");
    localStorage.setItem("spark.panels:v1", JSON.stringify({ ...saved, rightWidth, catchUpHeight: 640 }));
  }, width);
  await page.reload();
  await expect(page.locator('[data-testid="catch-up-panel"]')).toBeVisible({ timeout: 30_000 });
  await page.mouse.move(700, 450);
  return { app, page, root };
}

for (const theme of ["codara-classic", "codara-daylight"]) {
  for (const width of [320, 360]) {
    test(`only what matters at ${width} px, ${theme}: the ask whole, no no-action line, no routine row`, async () => {
      test.setTimeout(120_000);
      const { app, page, root } = await launch(width, theme);
      try {
        const side = (await page.locator('[data-panel-section="catchUp"]').boundingBox())!;
        expect(Math.abs(side.width - width)).toBeLessThanOrEqual(2);
        const panel = page.locator('[data-testid="catch-up-panel"]');
        const needs = panel.getByRole("region", { name: "Needs you" });
        const finished = panel.getByRole("region", { name: "Finished" });
        const running = panel.getByRole("region", { name: "Running" });

        // One ask, the question, from its subject; the no-action line is on no row.
        const rows = needs.locator(".catch-up__row");
        await expect(rows).toHaveCount(1);
        await expect(panel).not.toContainText("Nothing right now");
        await expect(panel).not.toContainText("Still waiting");
        const words = rows.first().locator(".catch-up__what");
        await expect(words).toHaveText(ASK_PARTS.join(" "));
        // Readable without opening it: nothing of the ask is cut off.
        const box = await words.evaluate((element) => {
          const line = parseFloat(getComputedStyle(element).lineHeight);
          return { cut: element.scrollHeight > element.clientHeight + 1, lines: Math.round(element.clientHeight / line), needs: Math.round(element.scrollHeight / line) };
        });
        expect(box.cut, `the ask is cut at ${box.lines} of its ${box.needs} lines`).toBe(false);
        await expect(rows.first().locator("[aria-expanded]").first()).toHaveAttribute("aria-expanded", "false");

        // Finished: the board ready to judge, not the work that only started.
        await expect(finished).toContainText("Tasting board is ready for you to judge");
        await expect(finished).not.toContainText("is now drafting");
        await expect(finished).not.toContainText("is collecting");
        // Running: the builder, not the monitor.
        await expect(running).toContainText("The night builder on #44");
        await expect(running).not.toContainText("monitor");

        if (SHOTS) {
          await mkdir(SHOTS, { recursive: true });
          await page.mouse.move(700, 6);
          await page.waitForTimeout(300);
          // Measured again now: the section settles its height after the first paint.
          const clip = (await page.locator('[data-panel-section="catchUp"]').boundingBox())!;
          await page.screenshot({ path: join(SHOTS, `catch-up-${width}-${theme}.png`), clip });
        }
      } finally {
        await app.close();
        await rm(root, { recursive: true, force: true });
      }
    });
  }
}

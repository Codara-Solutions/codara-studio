import { expect, test, type ElectronApplication, type Locator, type Page } from "@playwright/test";
import { _electron as electron } from "playwright";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Terminal fixes, end to end in a real pane:
// - emoji take two cells, measured by the cursor position xterm reports back
//   to the program (the same answer a TUI lays itself out by)
// - an OSC 52 copy reaches the clipboard, a clipboard read is never answered,
//   and the Terminal setting turns copies off
// - raw URLs and OSC 8 links ask for a browser even with Ctrl/Cmd held
//   or the old terminal link preference off
// - "Copy terminal context" copies the recent output and working directory
//
// The clipboard and both browser routes are stubbed in main, so nothing here
// touches the real clipboard or opens a browser.

const LINK = "https://example.test/codara-link";
const HIDDEN_LINK = "https://example.test/codex-osc8";
const MARKER = "CONTEXT-MARKER-4821";

const PROGRAM = String.raw`
const fs = require("node:fs");
const [statsFile, mode, payload] = process.argv.slice(2);
const stats = { mode, cpr: null, answered: false, cols: process.stdout.columns, rows: process.stdout.rows, buttons: [] };
const save = () => fs.writeFileSync(statsFile, JSON.stringify(stats));
const b64 = (text) => Buffer.from(text, "utf8").toString("base64");
let input = "";
process.stdin.setRawMode(true);
process.stdin.resume();
process.stdin.on("data", (data) => {
  input += data.toString("latin1");
  if (mode === "capture" && data.includes("r")) {
    process.stdout.write("\x1b[5;1H\x1b]8;;${HIDDEN_LINK}\x07Open report\x1b]8;;\x07");
    stats.repainted = true;
  }
  const cpr = /\x1b\[(\d+);(\d+)R/.exec(input);
  if (cpr && stats.cpr === null) stats.cpr = Number(cpr[2]);
  if (input.includes("]52;")) stats.answered = true;
  stats.buttons = [...input.matchAll(/\x1b\[<(\d+);\d+;(\d+)([Mm])/g)]
    .filter(([, button]) => (Number(button) & 195) === 0)
    .map(([, , row, state]) => row + state);
  save();
});
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
(async () => {
  if (mode === "capture") {
    process.stdout.write("\x1b[?1003h\x1b[?1006h\x1b[2J\x1b[H\r\n\r\n");
    process.stdout.write("${LINK}\r\n\r\n\x1b]8;;${HIDDEN_LINK}\x1b\\Open report\x1b]8;;\x1b\\\r\n\r\nNormal button");
    save();
    return;
  }
  if (mode === "full") {
    process.stdout.write("\x1b[2J\x1b[H");
    process.stdout.write("\u{1F600}X\x1b[6n");
    await wait(400);
    process.stdout.write("\r\n\r\n" + "${LINK}" + "\r\n${MARKER}\r\n");
    process.stdout.write("\x1b]8;;${HIDDEN_LINK}\x07Open report\x1b]8;;\x07\r\n");
  }
  process.stdout.write("\x1b]52;c;?\x07");
  process.stdout.write("\x1b]52;c;" + b64(payload) + "\x07");
  await wait(600);
  save();
  process.exit(0);
})();
`;

interface Stats {
  repainted?: boolean;
  buttons: string[];
  mode: string;
  cpr: number | null;
  answered: boolean;
  cols: number;
  rows: number;
}

interface Calls {
  clipboard: string[];
  system: string[];
  links: string[];
}

test("emoji widths, OSC 52 copies, the link menu and terminal context", async () => {
  test.setTimeout(120_000);
  const fixture = await prepareFixture();
  let app: ElectronApplication | null = null;
  try {
    app = await electron.launch({
      args: ["."],
      env: {
        ...process.env,
        CODEX_HOME: join(fixture.userDataDir, "codex-home"),
        GROK_HOME: join(fixture.userDataDir, "grok-home"),
        CLAUDE_CONFIG_DIR: join(fixture.userDataDir, "claude-home"),
        SPARK_USER_DATA_DIR: fixture.userDataDir,
        CODARA_HOME_DIR: fixture.userDataDir,
        SPARK_HOME_DIR: fixture.userDataDir,
        SPARK_SKIP_LEGACY_MIGRATION: "1",
        SPARK_NO_SHELL_INTEGRATION: "1",
      },
    });
    const page = await app.firstWindow();
    await page.waitForLoadState("domcontentloaded");
    // Main registers its handlers before it opens the window; replacing them
    // any earlier would collide with that registration.
    await stubClipboardAndBrowsers(app);
    await page.getByRole("tab", { name: /terminals/i }).first().evaluate((tab) => (tab as HTMLElement).click());
    const pane = page.locator("[data-terminal-pane-id]:visible").first();
    await expect(pane.locator(".xterm-host")).toBeVisible({ timeout: 15_000 });

    // Widths and OSC 52.
    await runProgram(pane, fixture, "full", "copied over OSC 52");
    const stats = await waitForStats(fixture, "full");
    expect(stats.cpr, "the cursor sits after a two-cell emoji and one letter").toBe(4);
    await expect.poll(async () => (await calls(app!)).clipboard).toContain("copied over OSC 52");
    expect((await readStats(fixture))!.answered, "a clipboard read is never answered").toBe(false);

    // A plain click opens the menu.
    const link = await cellCenter(pane, stats, 2, 2);
    const menu = page.locator("[data-terminal-link-menu]");
    await clickAt(page, link);
    await expect(menu).toBeVisible();
    await expect(menu.getByRole("menuitem")).toHaveText([
      "Open in Codara browser",
      "Open in default browser",
      "Copy link",
    ]);
    await expect(menu.getByRole("menuitem").first()).toBeFocused();
    await expect(menu).toContainText(LINK);
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("ArrowDown");
    await expect(menu.getByRole("menuitem", { name: "Copy link" })).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(menu).toHaveCount(0);
    await expect.poll(async () => (await calls(app!)).clipboard).toContain(LINK);
    await expect(pane.locator(".xterm-helper-textarea")).toBeFocused();

    await clickAt(page, link);
    await expect(menu).toBeVisible();
    await menu.getByRole("menuitem", { name: "Open in default browser" }).click();
    await expect(menu).toHaveCount(0);
    await expect.poll(async () => (await calls(app!)).system).toEqual([LINK]);

    await clickAt(page, link);
    await expect(menu).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(menu).toHaveCount(0);
    await expect(pane.locator(".xterm-helper-textarea")).toBeFocused();

    // A modifier cannot bypass the chooser.
    await clickAt(page, link, process.platform === "darwin" ? "Meta" : "Control");
    await expect(menu).toBeVisible();
    await expect(menu).not.toContainText("+click opens links right away");
    expect((await calls(app)).links).toEqual([]);
    await page.keyboard.press("Escape");
    await expect(menu).toHaveCount(0);

    // Copy terminal context.
    await page.getByRole("button", { name: "Copy terminal context" }).first().dispatchEvent("click");
    await expect.poll(async () => (await calls(app!)).clipboard.some((text) => text.includes(MARKER))).toBe(true);
    const copied = (await calls(app!)).clipboard.find((text) => text.includes(MARKER))!;
    expect(copied).toMatch(/^Terminal context\n/);
    expect(copied).toContain(`Working directory: ${fixture.workspaceDir}\n`);
    expect(copied).toContain(LINK);
    expect(copied).toMatch(/\n```text\n[\s\S]*\n```\n$/);
    await expect(page.getByText("Terminal context copied").first()).toBeVisible();

    // An existing preference cannot bypass the menu for an OSC 8 target.
    await page.evaluate(() => window.spark.preferences.set("terminalLinkMenu", false));
    await clickAt(page, await cellCenter(pane, stats, 4, 2));
    await expect(menu).toContainText(HIDDEN_LINK);
    expect((await calls(app)).links).toEqual([]);
    expect((await calls(app)).system).toEqual([LINK]);
    await menu.getByRole("menuitem", { name: "Open in default browser" }).click();
    await expect.poll(async () => (await calls(app!)).system).toEqual([LINK, HIDDEN_LINK]);
    await expect(menu).toHaveCount(0);
    await page.evaluate(() => window.spark.preferences.set("terminalLinkMenu", true));

    // The OSC 52 setting off, saved from the Terminal page.
    await page.getByRole("button", { name: "Settings", exact: true }).first().click({ force: true });
    const settings = page.getByRole("dialog", { name: "Settings" });
    await expect(settings).toBeVisible();
    await settings
      .getByRole("navigation", { name: "Settings sections" })
      .getByRole("button", { name: "Terminal", exact: true })
      .click();
    const toggle = settings.locator('[data-setting-anchor="Let programs copy to the clipboard"]').getByRole("switch");
    await expect(toggle).toBeChecked();
    await toggle.click();
    await settings.getByRole("button", { name: "Save" }).click();
    await expect(settings).toHaveCount(0);
    await runProgram(pane, fixture, "osc52", "blocked copy");
    await waitForStats(fixture, "osc52");
    await expect(page.getByText("Terminal copy blocked").first()).toBeVisible();
    expect((await calls(app!)).clipboard).not.toContain("blocked copy");

    // A live TUI can open links through its own desktop handler. Checking
    // Studio's IPC alone misses the duplicate click delivered to the PTY.
    await runProgram(pane, fixture, "capture", "mouse");
    await expect.poll(async () => (await readStats(fixture))?.mode).toBe("capture");
    const live = (await readStats(fixture))!;
    await clickAt(page, await cellCenter(pane, live, 2, 2));
    await expect(menu).toContainText(LINK);
    await page.keyboard.press("Escape");
    await clickAt(page, await cellCenter(pane, live, 4, 2), "Control");
    await expect(menu).toContainText(HIDDEN_LINK);
    if (process.env.CODARA_PROOF_DIR) await menu.screenshot({ path: join(process.env.CODARA_PROOF_DIR, "browser-choice.png") });
    await page.keyboard.press("Escape");
    const label = await cellCenter(pane, live, 4, 4);
    await page.mouse.move(label.x, label.y);
    await page.mouse.down();
    await page.keyboard.press("r");
    await expect.poll(async () => (await readStats(fixture))?.repainted).toBe(true);
    await page.mouse.up();
    await expect(menu).toContainText(HIDDEN_LINK);
    await page.keyboard.press("Escape");
    await page.mouse.move(label.x, label.y);
    await page.mouse.down();
    await page.mouse.move(label.x + 18, label.y, { steps: 3 });
    await page.mouse.up();
    await expect(menu).toHaveCount(0);
    const normal = await cellCenter(pane, live, 6, 2);
    await page.mouse.click(normal.x, normal.y);
    await expect.poll(async () => (await readStats(fixture))?.buttons).toContain("7m");
    expect((await readStats(fixture))?.buttons).toEqual(["7M", "7m"]);
    expect((await calls(app)).system).toEqual([LINK, HIDDEN_LINK]);
    expect((await calls(app)).links).toEqual([]);
  } finally {
    await app?.close();
    await rm(fixture.root, { recursive: true, force: true });
  }
});

async function stubClipboardAndBrowsers(app: ElectronApplication): Promise<void> {
  await app.evaluate(({ ipcMain }) => {
    const state = globalThis as typeof globalThis & { __terminalFixCalls?: Calls };
    const recorded: Calls = { clipboard: [], system: [], links: [] };
    state.__terminalFixCalls = recorded;
    ipcMain.removeHandler("clipboard:writeText");
    ipcMain.handle("clipboard:writeText", (_event, text: string) => {
      recorded.clipboard.push(text);
    });
    ipcMain.removeHandler("app:openExternal");
    ipcMain.handle("app:openExternal", (_event, url: string) => {
      recorded.system.push(url);
    });
    ipcMain.removeHandler("app:openLink");
    ipcMain.handle("app:openLink", (_event, url: string) => {
      recorded.links.push(url);
    });
  });
}

async function calls(app: ElectronApplication): Promise<Calls> {
  return app.evaluate(() => {
    const state = globalThis as typeof globalThis & { __terminalFixCalls?: Calls };
    return state.__terminalFixCalls ?? { clipboard: [], system: [], links: [] };
  });
}

async function runProgram(pane: Locator, fixture: Fixture, mode: string, payload: string): Promise<void> {
  const input = pane.locator(".xterm-helper-textarea").first();
  await input.focus();
  await input.pressSequentially(
    `"${process.execPath}" "${fixture.program}" "${fixture.statsFile}" ${mode} "${payload}"`,
    { delay: 2 },
  );
  await input.press("Enter");
}

async function readStats(fixture: Fixture): Promise<Stats | null> {
  try {
    return JSON.parse(await readFile(fixture.statsFile, "utf8")) as Stats;
  } catch {
    return null;
  }
}

async function waitForStats(fixture: Fixture, mode: string): Promise<Stats> {
  await expect
    .poll(async () => (await readStats(fixture))?.mode, { timeout: 20_000 })
    .toBe(mode);
  // The program saves once more right before it exits.
  await new Promise((resolve) => setTimeout(resolve, 900));
  return (await readStats(fixture))!;
}

// The center of a cell, from the screen's size and the grid the program saw.
async function cellCenter(pane: Locator, stats: Stats, row: number, col: number) {
  const box = await pane.locator(".xterm-screen").first().boundingBox();
  expect(box).toBeTruthy();
  const cellWidth = box!.width / stats.cols;
  const cellHeight = box!.height / stats.rows;
  return { x: box!.x + (col + 0.5) * cellWidth, y: box!.y + (row + 0.5) * cellHeight, cellHeight };
}

async function clickAt(page: Page, point: Awaited<ReturnType<typeof cellCenter>>, modifier?: "Control" | "Meta"): Promise<void> {
  // Leaving for the menu clears xterm's link but keeps its last cell.
  // Approach through another cell, then wait for the provider to resolve.
  await page.mouse.move(point.x, point.y - point.cellHeight);
  await page.mouse.move(point.x, point.y);
  await expect(page.locator("[data-terminal-pane-id]:visible .xterm-screen").first()).toHaveClass(/xterm-cursor-pointer/);
  if (modifier) await page.keyboard.down(modifier);
  await page.mouse.down();
  await page.mouse.up();
  if (modifier) await page.keyboard.up(modifier);
}

interface Fixture {
  root: string;
  userDataDir: string;
  workspaceDir: string;
  program: string;
  statsFile: string;
}

async function prepareFixture(): Promise<Fixture> {
  const root = await mkdtemp(join(tmpdir(), "codara-terminal-fixes-"));
  const userDataDir = join(root, "user-data");
  const workspaceDir = join(root, "workspace");
  await mkdir(userDataDir, { recursive: true });
  await mkdir(workspaceDir, { recursive: true });
  const program = join(root, "program.cjs");
  await writeFile(program, PROGRAM, "utf8");
  await writeFile(
    join(userDataDir, "spark-state.json"),
    JSON.stringify(
      {
        workspaces: [{ id: "ws-term", name: "workspace", cwd: workspaceDir, color: "#34D3C3", workers: [] }],
        activeWorkspaceId: "ws-term",
      },
      null,
      2,
    ),
    "utf8",
  );
  return { root, userDataDir, workspaceDir, program, statsFile: join(root, "stats.json") };
}

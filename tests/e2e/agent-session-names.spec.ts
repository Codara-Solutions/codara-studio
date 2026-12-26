import { test, expect, type Page } from "@playwright/test";
import { _electron as electron, type ElectronApplication } from "playwright";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { takeScreenshot } from "./screenshot";

// Session names in the rail's Agents list (DESIGN.md, "Session names in the
// Agents list (2026-12)") against a throwaway Codara home. Main's per-pane
// activity is stood in for from the main process, with the titles main's
// title cache would hand out: an awake session goes by its program's title,
// and the line under it says what it asks or does. Every name is invented.
//
// AGENT_NAMES_SHOTS=<dir> saves the list's screenshot for the pull request.

const MIN = 60_000;
const SHOTS = process.env.AGENT_NAMES_SHOTS;

const WORKSPACES = [
  { id: "ws-garden", name: "Garden", branch: "spring-beds", icon: "layers", color: "#2AA298" },
  { id: "ws-shed", name: "Tool shed", branch: "main", icon: "package", color: "#C99BFF" },
];

async function prepare(): Promise<{ root: string; env: Record<string, string> }> {
  const root = await mkdtemp(join(tmpdir(), "codara-session-names-"));
  const home = join(root, "codara-home");
  const userHome = join(root, "user-home");
  await Promise.all([mkdir(home, { recursive: true }), mkdir(userHome, { recursive: true })]);
  const cwd: Record<string, string> = {};
  for (const workspace of WORKSPACES) {
    const dir = join(root, "projects", workspace.id);
    await mkdir(dir, { recursive: true });
    const git = (...args: string[]) =>
      execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", ...args], { cwd: dir, stdio: "ignore" });
    git("init", "-q", "-b", workspace.branch);
    git("commit", "-q", "--allow-empty", "-m", "start");
    cwd[workspace.id] = dir;
  }
  await writeFile(
    join(home, "spark-state.json"),
    JSON.stringify({
      workspaces: WORKSPACES.map(({ id, name, icon, color }) => ({ id, name, icon, color, cwd: cwd[id], workers: [] })),
      activeWorkspaceId: "ws-shed",
    }),
    "utf8",
  );
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) if (value !== undefined) env[key] = value;
  return {
    root,
    env: {
      ...env,
      HOME: userHome,
      USERPROFILE: userHome,
      CLAUDE_CONFIG_DIR: join(userHome, ".claude"),
      CODEX_HOME: join(userHome, ".codex"),
      GROK_HOME: join(userHome, ".grok"),
      CODARA_HOME_DIR: home,
      SPARK_HOME_DIR: home,
      SPARK_USER_DATA_DIR: home,
      SPARK_SKIP_LEGACY_MIGRATION: "1",
      SPARK_NO_SHELL_INTEGRATION: "1",
      SPARK_ALLOW_MULTI: "1",
      CODARA_E2E_SEED_TERMINAL: "0",
    },
  };
}

function activity(now: number) {
  const pane = (paneId: string, workspaceId: string, state: string, since: number, extra: Record<string, unknown> = {}) => ({
    paneId,
    workspaceId,
    tabId: `tab-${paneId}`,
    // Every tab keeps Codara's default name: it must never win over a real one.
    tabTitle: "terminals",
    runtime: "claude",
    state,
    stateSince: since,
    workingSince: state === "working" ? since : undefined,
    sessionSince: since - 30 * MIN,
    turnStartedAt: state === "working" ? since : null,
    tool: null,
    prompt: null,
    message: null,
    question: null,
    accountProfileId: null,
    ...extra,
  });
  return [
    pane("p-plan", "ws-garden", "blocked", now - 4 * MIN, {
      prompt: "can you look at bed 4 again",
      programTitle: { text: "Spring planting plan", renamed: false },
      question: "Plant the tomatoes in bed 2 or bed 4?",
    }),
    pane("p-probe", "ws-garden", "working", now - 9 * MIN, {
      prompt: "why does probe 3 drift at night",
      programTitle: { text: "Calibrate the soil probe", renamed: false },
      step: "Reading sensor_log.csv",
    }),
    pane("p-rota", "ws-shed", "done", now - 25 * MIN, {
      programTitle: { text: "Compost rota", renamed: true },
      prompt: "write the compost rota",
      message: "Rota written for December, Sundays stay free.",
    }),
    pane("p-quiet", "ws-shed", "idle", now - 50 * MIN),
  ];
}

async function standIn(app: ElectronApplication): Promise<void> {
  const panes = activity(Date.now());
  await expect(async () => {
    await app.evaluate(({ ipcMain }, panes) => {
      ipcMain.removeHandler("agentBoard:activity");
      ipcMain.handle("agentBoard:activity", async () => panes);
    }, panes);
  }).toPass({ timeout: 20_000 });
  await app.evaluate(({ BrowserWindow }) => {
    for (const window of BrowserWindow.getAllWindows()) window.webContents.send("agent-board:changed");
  });
}

const row = (page: Page, paneId: string) => page.locator(`[data-agent-card="pane:${paneId}"]`);

test("an awake session goes by its own name, and says what it asks or does", async () => {
  test.setTimeout(120_000);
  const fixture = await prepare();
  const app = await electron.launch({ args: ["."], env: fixture.env });
  try {
    const page = await app.firstWindow();
    await page.waitForLoadState("domcontentloaded");
    await expect(page.getByRole("button", { name: "New tab", exact: true })).toBeAttached({ timeout: 30_000 });
    await standIn(app);
    const sourceControl = page.getByTitle(/^Collapse source control$/i);
    if (await sourceControl.count()) await sourceControl.first().click();
    await page.getByRole("tablist", { name: "Rail view" }).getByRole("tab", { name: /^Agents/ }).click();
    await expect(row(page, "p-plan")).toBeVisible({ timeout: 15_000 });

    await test.step("the program's title names the row, not the prompt or the tab", async () => {
      await expect(row(page, "p-plan").locator(".agent-inbox-row__title")).toHaveText("Spring planting plan");
      await expect(row(page, "p-probe").locator(".agent-inbox-row__title")).toHaveText("Calibrate the soil probe");
      await expect(row(page, "p-rota").locator(".agent-inbox-row__title")).toHaveText("Compost rota");
    });

    await test.step("the line under it: what it asks or does, no state word; Done is one line", async () => {
      // The lane's heading says the state: the line is the text alone, in
      // grey, and the state is in the row's spoken name.
      const asks = row(page, "p-plan").locator(".agent-inbox-row__says");
      await expect(asks).toHaveText("Plant the tomatoes in bed 2 or bed 4?");
      const warn = await page.evaluate(() => {
        const probe = document.createElement("span");
        probe.style.color = "var(--warn)";
        document.body.append(probe);
        const color = getComputedStyle(probe).color;
        probe.remove();
        return color;
      });
      await expect(asks).not.toHaveCSS("color", warn);
      await expect(row(page, "p-plan").locator("[data-agent-card-open]")).toHaveAttribute(
        "aria-label",
        /, needs your input, asks: Plant the tomatoes in bed 2 or bed 4\?,/,
      );
      await expect(row(page, "p-probe").locator(".agent-inbox-row__says")).toHaveText("Reading sensor_log.csv");
      await expect(row(page, "p-probe").locator("[data-agent-card-open]")).toHaveAttribute(
        "aria-label",
        /, working: Reading sensor_log\.csv,/,
      );
      // A row in Done is one line (DESIGN.md, "State lanes"): its last
      // report is its tooltip and is spoken. Marked unread it stays one
      // line, its name in the strong ink and weight.
      const rota = row(page, "p-rota");
      const rotaName = rota.locator(".agent-inbox-row__title");
      await expect(rota).toHaveClass(/is-one/);
      await expect(rota.locator(".agent-inbox-row__says")).toHaveCount(0);
      await expect(rota.locator("[data-agent-card-open]")).toHaveAttribute(
        "title",
        /^Rota written for December, Sundays stay free\./,
      );
      await expect(rota.locator("[data-agent-card-open]")).toHaveAttribute(
        "aria-label",
        /Rota written for December, Sundays stay free\./,
      );
      await expect(rota).toHaveClass(/is-read/);
      await expect(rotaName).toHaveCSS("font-weight", "400");
      await rota.locator("[data-agent-card-open]").click({ button: "right" });
      await page.getByRole("menuitem", { name: "Mark unread" }).click();
      await expect(rota).not.toHaveClass(/is-read/);
      await expect(rota).toHaveClass(/is-one/);
      await expect(rotaName).toHaveCSS("font-weight", "500");
      await expect(rota.locator(".agent-inbox-row__says")).toHaveCount(0);
      // The question is still the row's tooltip, with the branch the line gave way to.
      await expect(row(page, "p-plan").locator("[data-agent-card-open]")).toHaveAttribute(
        "title",
        "Plant the tomatoes in bed 2 or bed 4?\nBranch: spring-beds",
        { timeout: 15_000 },
      );
    });

    await test.step("nothing known: the tab's default name, the branch in its tooltip", async () => {
      await expect(row(page, "p-quiet").locator(".agent-inbox-row__title")).toHaveText("terminals");
      await expect(row(page, "p-quiet").locator(".agent-inbox-row__says")).toHaveCount(0);
      // In Done it is one line: the branch is its tooltip and is spoken.
      await expect(row(page, "p-quiet").locator("[data-agent-card-open]")).toHaveAttribute("title", "terminals\nBranch: main", {
        timeout: 15_000,
      });
      await expect(row(page, "p-quiet").locator("[data-agent-card-open]")).toHaveAttribute("aria-label", /, branch main/);
    });

    if (SHOTS) {
      await mkdir(SHOTS, { recursive: true });
      const box = await page.locator(".agent-inbox").boundingBox();
      if (box) {
        await page.waitForTimeout(250);
        await takeScreenshot(page, {
          path: join(SHOTS, "agents-session-names.png"),
          clip: { x: Math.max(0, box.x - 8), y: Math.max(0, box.y - 44), width: box.width + 16, height: Math.min(box.height, 420) + 52 },
        });
      }
    }
  } finally {
    await app.close().catch(() => undefined);
    await rm(fixture.root, { recursive: true, force: true });
  }
});

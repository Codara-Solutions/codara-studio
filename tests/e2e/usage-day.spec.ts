import { expect, test, type ElectronApplication } from "@playwright/test";
import { _electron as electron } from "playwright";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

// One day of the Usage page, through the real renderer, preload bridge, scan
// worker and limit history. Every home is a temp folder with made-up data.
//
// What this proves:
//  - The + menu opens Usage, and focuses the tab that is already open.
//  - Today is shown by the hour; a day can be picked from the daily chart by
//    keyboard, from its date field and with previous/next, and left again.
//  - A limit that rose while nothing ran here is marked "used elsewhere", one
//    that rose beside local use is not, and a day from before the limit
//    history says so.
//  - The hours can be read by keyboard, nothing on the page has to be opened,
//    and a narrow pane does not scroll sideways.
//  - A plan with only a weekly limit shows that one and no other.

const HOUR = 3_600_000;
const NOW = Date.now();
// A zone in which it is mid-afternoon now: today then has past and future
// hours whenever the suite runs.
const OFFSET = ((15 - new Date(NOW).getUTCHours() + 36) % 24) - 12;
const TIME_ZONE = OFFSET === 0 ? "UTC" : `Etc/GMT${OFFSET > 0 ? "-" : "+"}${Math.abs(OFFSET)}`;
const TODAY_START = Math.floor((NOW + OFFSET * HOUR) / (24 * HOUR)) * 24 * HOUR - OFFSET * HOUR;
const dayStart = (ago: number) => TODAY_START - ago * 24 * HOUR;
const dayName = (ago: number) => new Date(dayStart(ago) + OFFSET * HOUR).toISOString().slice(0, 10);

/** Tokens as [hour, millions] per agent. */
const CLAUDE: Record<number, [number, number][]> = {
  0: [[8, 3], [9, 9], [10, 14], [11, 6], [13, 11], [14, 8]],
  1: [[9, 5], [10, 12], [11, 7], [14, 4], [15, 9], [16, 6]],
  4: [[10, 6], [11, 9], [15, 4]],
};
const CODEX: Record<number, [number, number][]> = { 0: [[9, 2], [10, 5], [14, 3]], 1: [[10, 3], [16, 5]], 4: [[11, 2]] };

for (const theme of ["codara-classic", "codara-daylight"] as const) {
  test(`a day by the hour, and what was used elsewhere (${theme})`, async ({}, testInfo) => {
    test.setTimeout(120_000);
    const root = await mkdtemp(join(tmpdir(), "codara-usage-day-"));
    const shots = process.env.SPARK_USAGE_DAY_SHOTS || testInfo.outputPath("shots");
    await mkdir(shots, { recursive: true });
    let app: ElectronApplication | null = null;
    try {
      await seed(root, theme);
      app = await launch(root);
      const page = await app.firstWindow();
      await page.setViewportSize({ width: 1280, height: 1250 });
      await page.waitForLoadState("domcontentloaded");
      const shot = (name: string) => page.screenshot({ path: join(shots, `${name}-${theme}.png`), animations: "disabled" });

      // From the + menu, twice: the second time finds the same tab.
      const menu = page.getByRole("menu", { name: "New tab" });
      for (let round = 0; round < 2; round += 1) {
        await page.getByRole("button", { name: "New tab", exact: true }).click();
        await expect(menu).toBeVisible();
        if (round === 0) await shot("plus-menu");
        await menu.getByRole("menuitem", { name: "Usage" }).click();
        await expect(page.locator("[data-usage-page]")).toBeVisible();
      }
      await expect(page.getByRole("tab", { name: /Usage/ })).toHaveCount(1);

      // Today.
      const range = page.getByRole("group", { name: "Usage window" });
      await range.getByRole("button", { name: "Today" }).click();
      const day = page.locator("[data-usage-day]");
      await expect(day).toHaveAttribute("data-usage-day", dayName(0), { timeout: 30_000 });
      await expect(page.locator('[data-usage-stat="Busiest hour"]')).toContainText("10");
      await expect(page.locator("[data-usage-day-sentence]")).toContainText("Claude’s 5-hour limit rose");
      await expect(page.getByRole("button", { name: "Next day" })).toBeDisabled();
      const tokens = page.getByRole("slider", { name: "Tokens by hour" });
      await tokens.focus();
      await page.keyboard.press("End");
      await expect(tokens).toHaveAttribute("aria-valuetext", /not yet$/);
      await page.keyboard.press("Home");
      await expect(tokens).toHaveAttribute("aria-valuetext", /no tokens on this computer/);
      for (let hour = 0; hour < 10; hour += 1) await page.keyboard.press("ArrowRight");
      await expect(tokens).toHaveAttribute("aria-valuetext", /19(\.\d+)?M tokens.*Claude 5-hour limit up \d+ points\. This computer, and maybe other devices/s);
      await expect(page.locator("[data-usage-day-tip]")).toBeVisible();
      await shot("today-hour");
      await page.mouse.move(5, 5);
      await tokens.blur();
      await shot("today");

      // Yesterday: the evening's rise happened with nothing running here.
      await page.getByRole("button", { name: "Previous day" }).click();
      await expect(day).toHaveAttribute("data-usage-day", dayName(1), { timeout: 30_000 });
      await expect(page.locator("[data-usage-day-sentence]")).toContainText(/\d+ of them while no agent used Claude on this computer\./);
      const claude = page.locator('[data-usage-day-limit="anthropic"]');
      const marked = await claude.locator("[data-usage-elsewhere]").evaluateAll((nodes) => nodes.map((node) => Number(node.getAttribute("data-usage-elsewhere"))));
      expect(marked).toEqual([19, 20, 21]);
      expect(await claude.locator("[data-usage-reset]").count()).toBeGreaterThan(0);
      await expect(page.locator('[data-usage-day-limit="openai-codex"] [data-usage-elsewhere]')).toHaveCount(0);
      await shot("elsewhere");
      const hours = claude.getByRole("slider");
      const bounds = (await hours.boundingBox())!;
      await page.mouse.move(bounds.x + (bounds.width * 20.5) / 24, bounds.y + 40);
      await expect(page.locator("[data-usage-day-tip]")).toContainText("Used elsewhere");
      await shot("elsewhere-hour");
      await page.mouse.move(5, 5);

      // One plan has two windows, the other only a weekly one.
      const windows = (provider: string) => page.locator(`[data-usage-day-limit="${provider}"] [data-usage-day-window]`)
        .evaluateAll((nodes) => nodes.map((node) => node.getAttribute("data-usage-day-window")));
      expect(await windows("anthropic")).toEqual(["5-hour", "30-day"]);
      expect(await windows("openai-codex")).toEqual(["7-day"]);

      // The same hour by keyboard, and the day as sessions.
      await hours.focus();
      await page.keyboard.press("Home");
      for (let hour = 0; hour < 20; hour += 1) await page.keyboard.press("ArrowRight");
      await expect(hours).toHaveAttribute("aria-valuetext", /Claude 5-hour limit up \d+ points\. Used elsewhere\. Claude 30-day limit at \d+%\. Codex weekly limit at \d+%$/);
      await hours.blur();
      await expect(page.locator("[data-usage-day-key]")).toContainText("Used elsewhere");
      await expect(page.locator("[data-usage-page] details")).toHaveCount(0);
      await page.getByRole("group", { name: "Breakdown grouping" }).getByRole("button", { name: "Session" }).click();
      await expect(page.locator("[data-usage-table]").first()).toContainText("claude-opus-5");
      await page.locator("[data-usage-page]").evaluate((node) => { node.scrollTop = node.scrollHeight; });
      await shot("sessions");
      await page.locator("[data-usage-page]").evaluate((node) => { node.scrollTop = 0; });

      // A narrow pane.
      await page.setViewportSize({ width: 430, height: 1250 });
      await expect.poll(() => page.locator("[data-usage-page]").evaluate((node) => node.scrollWidth - node.clientWidth)).toBe(0);
      await shot("narrow");
      await page.setViewportSize({ width: 1280, height: 1250 });

      // Before the limit history, by its date.
      await page.getByLabel("Day to show").fill(dayName(4));
      await expect(day).toHaveAttribute("data-usage-day", dayName(4), { timeout: 30_000 });
      await expect(page.locator("[data-usage-day-missing]")).toContainText("Limit history starts on");
      await shot("no-limit-history");

      // Nothing at all that day.
      await page.getByRole("button", { name: "Previous day" }).click();
      await expect(page.locator("[data-usage-empty]")).toContainText("No agent ran on this computer that day.", { timeout: 30_000 });
      await shot("empty");

      // Back to the range, and into a day from its chart.
      await page.getByRole("button", { name: "Back to 30 days" }).click();
      await expect(day).toHaveCount(0);
      const chart = page.getByRole("slider", { name: "Day to open by the hour" });
      await expect(chart).toBeVisible();
      await chart.focus();
      await page.keyboard.press("End");
      await page.keyboard.press("ArrowLeft");
      await shot("range");
      await page.keyboard.press("Enter");
      await expect(day).toHaveAttribute("data-usage-day", dayName(1), { timeout: 30_000 });
      await range.getByRole("button", { name: "7d" }).click();
      const box = (await chart.boundingBox())!;
      await chart.click({ position: { x: box.width - 4, y: 60 } });
      await expect(day).toHaveAttribute("data-usage-day", dayName(0));
      await expect(range.getByRole("button", { name: "Today" })).toHaveAttribute("aria-pressed", "true");
    } finally {
      await app?.close().catch(() => undefined);
      await rm(root, { recursive: true, force: true }).catch(() => undefined);
    }
  });
}

async function launch(root: string): Promise<ElectronApplication> {
  const data = join(root, "data");
  return electron.launch({
    args: ["."],
    env: {
      ...process.env,
      TZ: TIME_ZONE,
      SPARK_USER_DATA_DIR: data,
      CODARA_HOME_DIR: data,
      SPARK_HOME_DIR: data,
      SPARK_SKIP_LEGACY_MIGRATION: "1",
      SPARK_NO_SHELL_INTEGRATION: "1",
      CODARA_E2E_SEED_TERMINAL: "0",
      HOME: root,
      USERPROFILE: root,
      XDG_DATA_HOME: join(root, "xdg"),
      PI_CONFIG_DIR: ".omp",
      PI_CODING_AGENT_DIR: "",
      CLAUDE_CONFIG_DIR: join(root, "claude"),
      CODEX_HOME: join(root, "codex"),
      GROK_HOME: join(root, "grok"),
    },
  });
}

const jsonl = (rows: unknown[]) => `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`;

async function seed(root: string, theme: string): Promise<void> {
  const data = join(root, "data");
  const workspace = join(root, "shop-website");
  const claude = join(root, "claude", "projects", "shop");
  const codex = join(root, "codex", "sessions");
  const history = join(data, "limit-history");
  for (const dir of [data, workspace, claude, codex, history, join(root, "grok")]) await mkdir(dir, { recursive: true });
  await writeFile(join(data, "spark-state.json"), JSON.stringify({
    workspaces: [{ id: "ws", name: "shop-website", cwd: workspace, color: "#34D3C3", workers: [] }],
    activeWorkspaceId: "ws",
  }));
  await writeFile(join(data, "spark-preferences.json"), JSON.stringify({ theme }));

  // Every turn sits in the first 40 minutes of its hour, eight to the hour.
  const turns = (ago: number, hours: [number, number][] | undefined) => (hours ?? []).flatMap(([hour, millions]) =>
    [0, 1, 2, 3, 4, 5, 6, 7].map((step) => ({ t: dayStart(ago) + hour * HOUR + step * 5 * 60_000 + 60_000, tokens: (millions * 1e6) / 8 })))
    .filter(({ t }) => t < NOW);
  for (const ago of [0, 1, 4]) {
    const claudeTurns = turns(ago, CLAUDE[ago]);
    for (const [part, project] of [[0, "shop-website"], [1, "recipe-app"]] as const) {
      const id = `aaaaaaa${ago}-000${part}-4000-8000-000000000000`;
      await writeFile(join(claude, `${id}.jsonl`), jsonl(claudeTurns.filter((_, index) => (index % 3 === 0 ? 1 : 0) === part).map(({ t, tokens }) => ({
        type: "assistant", timestamp: new Date(t).toISOString(), sessionId: id, cwd: `/work/${project}`, requestId: `r${t}`,
        message: {
          id: `m${t}`, model: "claude-opus-5", role: "assistant",
          usage: {
            input_tokens: Math.round(tokens * 0.02), output_tokens: Math.round(tokens * 0.02),
            cache_creation_input_tokens: Math.round(tokens * 0.06), cache_read_input_tokens: Math.round(tokens * 0.9),
          },
        },
      }))));
    }
    await writeFile(join(codex, `rollout-${ago}.jsonl`), jsonl([
      { type: "session_meta", payload: { id: `codex-${ago}`, cwd: "/work/recipe-app" } },
      { type: "turn_context", payload: { model: "gpt-5.5" } },
      // Codex repeats a count it has already logged, so equal ones are one turn.
      ...turns(ago, CODEX[ago]).map(({ t, tokens }, turn) => ({
        timestamp: new Date(t).toISOString(), type: "event_msg",
        payload: { type: "token_count", info: { last_token_usage: { input_tokens: Math.round(tokens * 0.97) + turn, cached_input_tokens: Math.round(tokens * 0.85), output_tokens: Math.round(tokens * 0.03) } } },
      })),
    ]));
  }

  // The limits, read every five minutes from yesterday morning on, except
  // while "Studio was closed" for the night.
  const rows = new Map<string, [number, number, number, number, number][]>();
  const levels = { five: 0, month: 21, codexWeek: 9 };
  const resets = [dayStart(1) + 13 * HOUR, dayStart(1) + 18 * HOUR, dayStart(1) + 23 * HOUR, dayStart(0) + 13 * HOUR, dayStart(0) + 18 * HOUR];
  const ran = (table: typeof CLAUDE, ago: number, hour: number) => table[ago]?.find(([at]) => at === hour)?.[1] ?? 0;
  let window = 0;
  for (let t = dayStart(1) + 8 * HOUR; t < NOW; t += 5 * 60_000) {
    const ago = t >= dayStart(0) ? 0 : 1;
    const hour = Math.floor((t - dayStart(ago)) / HOUR);
    const minute = ((t - dayStart(ago)) % HOUR) / 60_000;
    while (t >= resets[window]) { window += 1; levels.five = 0; }
    const busy = minute >= 5 && minute <= 40;
    const elsewhere = ago === 1 && hour >= 19 && hour <= 21 && minute % 15 === 0;
    levels.five += (busy ? ran(CLAUDE, ago, hour) * 0.16 : 0) + (elsewhere ? 2 : 0);
    levels.month += (busy ? ran(CLAUDE, ago, hour) * 0.02 : 0) + (elsewhere ? 0.3 : 0);
    levels.codexWeek += busy ? ran(CODEX, ago, hour) * 0.04 : 0;
    if ((ago === 1 && hour >= 22) || (ago === 0 && hour < 7)) continue;
    const day = new Date(t).toISOString().slice(0, 10);
    const week = dayStart(0) + 3 * 24 * HOUR;
    rows.set(day, [...(rows.get(day) ?? []),
      [t, 0, Math.round(levels.five), resets[window], 1], [t, 1, Math.round(levels.month), dayStart(0) + 20 * 24 * HOUR, 1],
      [t, 2, Math.round(levels.codexWeek), week, 1]]);
  }
  for (const [day, samples] of rows) {
    await writeFile(join(history, `${day}.json`), JSON.stringify({
      version: 1,
      series: [["anthropic", "demo-a", "five_hour", "5-hour"], ["anthropic", "demo-a", "month", "30-day"],
        ["openai-codex", "demo-b", "secondary", "7-day"]],
      samples,
    }));
  }
}

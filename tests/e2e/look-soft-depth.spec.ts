import { expect, test, type Page } from "@playwright/test";
import { _electron as electron, type ElectronApplication } from "playwright";
import { execFileSync } from "node:child_process";
import { appendFile, chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";

// The soft depth look (DESIGN.md, "Soft depth, edge to edge"). Two checks on
// the real app with made-up projects at one fixed window size:
//   1. the look shows as much as the look before it: rail rows and the
//      terminal's rows and columns never drop under what main showed, and
//      Graphite can be picked in Settings, survives a restart and goes back.
//   2. with LOOK_SHOTS=<dir> (and LOOK_SET=<name>, LOOK_THEME=<theme id>), the
//      screens, close-ups and states the owner compares, plus every text
//      whose contrast against its surface is under 4.5:1. LOOK_QUICK=1 stops
//      after the window and the two 2x close-ups.

const WIDTH = 2000;
const HEIGHT = 1126;

// Measured on main (fd104419) at WIDTH x HEIGHT with this fixture. WebGL
// floors cell widths (195 columns), DOM keeps fractional widths (175).
// Both grids occupied 1365px. For a different font, measure main with
// LOOK_BASELINE=1 and pass the counts as LOOK_BEFORE="rail,rows,cols".
function baseline(dom: boolean) {
  const [railRows, termRows, termCols] = (process.env.LOOK_BEFORE ?? (dom ? "10,51,175" : "10,51,195")).split(",").map(Number);
  return { railRows, termRows, termCols };
}

interface Fixture {
  root: string;
  home: string;
  env: Record<string, string>;
  claude: string;
}

function git(cwd: string, args: string[], env: NodeJS.ProcessEnv): string {
  return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", env }).trim();
}

async function writeExecutable(file: string, content: string): Promise<void> {
  await writeFile(file, content, "utf8");
  await chmod(file, 0o755);
}

// A stand-in agent: it paints a Claude Code screen and reports itself working.
const FAKE_CLAUDE = String.raw`
const out = (text) => process.stdout.write(text);
const dim = (t) => "\x1b[2m" + t + "\x1b[22m";
const bold = (t) => "\x1b[1m" + t + "\x1b[22m";
const orange = (t) => "\x1b[38;5;209m" + t + "\x1b[39m";
const green = (t) => "\x1b[32m" + t + "\x1b[39m";
const red = (t) => "\x1b[31m" + t + "\x1b[39m";
const lines = [
  orange("╭────────────────────────────────────────────────╮"),
  orange("│") + " " + orange("✻") + " Welcome to " + bold("Claude Code") + "                       " + orange("│"),
  orange("│") + dim("   cwd: ~/projects/orbit/trees/billing-export   ") + orange("│"),
  orange("╰────────────────────────────────────────────────╯"),
  "",
  "> Add a CSV export to the billing page, with one total per month",
  "",
  "⏺ I'll read how the billing table is built before adding the export.",
  "",
  "⏺ " + bold("Read") + "(src/billing/table.ts)",
  "  ⎿  Read 142 lines",
  "",
  "⏺ " + bold("Update") + "(src/billing/export.ts)",
  "  ⎿  Added 31 lines, removed 2",
  "      12 " + green("+ export function toCsv(rows: InvoiceRow[]): string {"),
  "      13 " + green("+   const header = [\"month\", \"customer\", \"amount\"];"),
  "      14 " + green("+ }"),
  "      41 " + red("- const rounding = 2;"),
  "",
  "⏺ " + bold("Bash") + "(npm test -- billing)",
  "  ⎿  " + green("✓") + " 14 passed " + dim("(1.8s)"),
  "",
  "⏺ The export works for one month. Now the totals: each month gets one row.",
  "",
  orange("✻") + " Adding month totals… " + dim("(2m 14s · esc to interrupt)"),
  "",
  dim("╭──────────────────────────────────────────────────────────────────────────╮"),
  dim("│") + " > " + "                                                                        " + dim("│"),
  dim("╰──────────────────────────────────────────────────────────────────────────╯"),
];
out("\x1b[2J\x1b[H" + lines.join("\r\n"));
out("\x1b]7501;app=claude:state=working\x07");
process.stdin.setRawMode(true);
process.stdin.resume();
process.stdin.on("data", (data) => { if (data.includes("\x03")) process.exit(0); });
setTimeout(() => process.exit(0), 600000);
`;

const at = (minutesAgo: number) => new Date(Date.now() - minutesAgo * 60_000).toISOString();

async function writeClaudeSession(home: string, cwd: string, id: string, title: string, turns: [string, string][], minutesAgo: number, branch: string) {
  const lines: unknown[] = [];
  turns.forEach(([user, reply], index) => {
    lines.push({ type: "user", cwd, gitBranch: branch, timestamp: at(minutesAgo - index * 4), message: { role: "user", content: user } });
    lines.push({
      type: "assistant",
      timestamp: at(minutesAgo - index * 4 - 2),
      message: { role: "assistant", model: "claude-sample", content: [{ type: "text", text: reply }] },
    });
  });
  lines.push({ type: "ai-title", aiTitle: title });
  const dir = join(home, ".claude", "projects", cwd.replace(/[^a-zA-Z0-9]/g, "-"));
  await mkdir(dir, { recursive: true });
  await appendFile(
    join(home, ".claude", "history.jsonl"),
    `${JSON.stringify({ display: turns[0][0], project: cwd, sessionId: id, timestamp: Date.now() })}\n`,
    "utf8",
  );
  await writeFile(join(dir, `${id}.jsonl`), lines.map((line) => `${JSON.stringify(line)}\n`).join(""), "utf8");
}

async function prepare(theme: string): Promise<Fixture> {
  const root = await realpath(await mkdtemp(join(tmpdir(), "codara-look-")));
  const home = join(root, "codara-home");
  const userHome = join(root, "user-home");
  const binDir = join(root, "bin");
  const projects = join(root, "projects");
  const repo = join(projects, "orbit");
  const trees = join(projects, "orbit-trees");
  const others = ["harbor-api", "field-notes", "dotfiles", "playground", "brand-site"].map((name) => join(projects, name));
  await Promise.all([home, userHome, binDir, repo, trees, ...others].map((dir) => mkdir(dir, { recursive: true })));
  const gitConfig = join(root, "gitconfig");
  await writeFile(gitConfig, "[user]\n\tname = Sample Dev\n\temail = dev@example.invalid\n");
  const base: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) if (value !== undefined) base[key] = value;
  delete base.ELECTRON_RUN_AS_NODE;
  delete base.ELECTRON_RENDERER_URL;
  const gitEnv = { ...base, GIT_CONFIG_GLOBAL: gitConfig, GIT_CONFIG_NOSYSTEM: "1" };

  execFileSync("git", ["init", "-q", "-b", "main", repo], { env: gitEnv });
  const files: Record<string, string> = {
    "README.md": "# orbit\n\nInvoices and billing for small shops.\n",
    "package.json": '{ "name": "orbit", "private": true }\n',
    "tsconfig.json": "{}\n",
    ".gitignore": "node_modules\n",
    "src/billing/table.ts": "export const table = 1;\n",
    "src/billing/export.ts": "export const rounding = 2;\n",
    "src/billing/totals.ts": "export const totals = 1;\n",
    "src/index.ts": "export {};\n",
    "tests/billing.test.ts": "test;\n",
    "docs/architecture.md": "# Architecture\n",
  };
  for (const [file, content] of Object.entries(files)) {
    await mkdir(join(repo, file, ".."), { recursive: true });
    await writeFile(join(repo, file), content);
  }
  git(repo, ["add", "-A"], gitEnv);
  git(repo, ["commit", "-q", "-m", "feat: first invoices"], gitEnv);
  git(repo, ["remote", "add", "origin", "https://github.com/acme/orbit.git"], gitEnv);
  const addTree = async (name: string, branch: string, file: string) => {
    const dir = join(trees, name);
    git(repo, ["worktree", "add", "-q", "-b", branch, dir], gitEnv);
    await mkdir(join(dir, file, ".."), { recursive: true });
    await writeFile(join(dir, file), `${name} work\n`);
    git(dir, ["add", file], gitEnv);
    git(dir, ["commit", "-q", "-m", `${name} work`], gitEnv);
    return dir;
  };
  const billing = await addTree("billing-export", "feat/billing-export", "src/billing/csv.ts");
  await writeFile(join(billing, "src", "billing", "export.ts"), "export function toCsv() {}\nexport const rounding = 2;\n");
  await writeFile(join(billing, "src", "billing", "totals.ts"), "export const totals = 2;\n");
  await writeFile(join(billing, "src", "billing", "month.ts"), "export const month = 1;\n");
  const login = await addTree("login-redirect", "fix/login-redirect", "src/auth/redirect.ts");
  const deps = await addTree("bump-deps", "chore/bump-deps", "deps.txt");
  git(repo, ["update-ref", "refs/remotes/origin/main", "main"], gitEnv);
  for (const dir of others) {
    execFileSync("git", ["init", "-q", "-b", "main", dir], { env: gitEnv });
    await writeFile(join(dir, "README.md"), "# sample\n");
    git(dir, ["add", "-A"], gitEnv);
    git(dir, ["commit", "-q", "-m", "initial"], gitEnv);
  }

  const claude = join(binDir, "fake-claude.js");
  await writeFile(claude, FAKE_CLAUDE, "utf8");
  const shell = join(binDir, "bash");
  await writeExecutable(shell, `#!/bin/sh\nexport PATH='${binDir}':"$PATH"\nexport PS1='$ '\nexec /bin/bash --noprofile --norc "$@"\n`);
  // gh is absent on purpose: no pull request lookups, so nothing moves.
  await writeExecutable(join(binDir, "gh"), "#!/bin/sh\nexit 1\n");

  await writeClaudeSession(userHome, billing, "aaaaaaaa-1111-4111-8111-111111111111", "CSV export for billing", [
    ["Add a CSV export to the billing page, with one total per month", "Started with the table: each invoice row becomes one line, and months get a total row."],
    ["Round once on the total, not per line", "Done. Totals now round once, so the cents add up to what the invoice says."],
  ], 25, "feat/billing-export");
  await writeClaudeSession(userHome, billing, "bbbbbbbb-2222-4222-8222-222222222222", "Login redirect after refresh", [
    ["People land on the home page after logging in again", "The redirect target was dropped on refresh. It is now kept in the session."],
  ], 140, "fix/login-redirect");
  await writeClaudeSession(userHome, billing, "cccccccc-3333-4333-8333-333333333333", "Dependency bumps", [
    ["Bump the minor versions and run the tests", "Eleven packages bumped, all tests pass."],
  ], 60 * 24 * 3, "chore/bump-deps");

  const before = new Date(Date.now() - 3 * 60 * 60_000).toISOString();
  const tree = (id: string, cwd: string, branch: string) => ({
    id,
    name: `orbit · ${branch}`,
    cwd,
    color: "#E0679A",
    groupId: "group-clients",
    workers: [],
    copyBranch: { repoCwd: repo, branch, baseBranch: "main", city: id, mode: "fork", createdAt: before },
  });
  const ws = (id: string, name: string, dir: string, color: string, groupId?: string) => ({
    id,
    name,
    cwd: dir,
    color,
    workers: [],
    ...(groupId ? { groupId } : {}),
  });
  await writeFile(
    join(home, "spark-state.json"),
    JSON.stringify({
      activeWorkspaceId: "wt-billing",
      workspaceGroups: [
        { id: "group-clients", name: "Client work", collapsed: false, color: "#E0679A" },
        { id: "group-personal", name: "Personal", collapsed: false, color: "#78A8FF" },
      ],
      workspaces: [
        ws("ws-orbit", "orbit", repo, "#E0679A", "group-clients"),
        tree("wt-billing", billing, "feat/billing-export"),
        tree("wt-login", login, "fix/login-redirect"),
        tree("wt-deps", deps, "chore/bump-deps"),
        ws("ws-harbor", "harbor-api", others[0], "#E8B45A", "group-clients"),
        ws("ws-brand", "brand-site", others[4], "#B48CFF", "group-clients"),
        ws("ws-notes", "field-notes", others[1], "#78A8FF", "group-personal"),
        ws("ws-dotfiles", "dotfiles", others[2], "#5FC9A8", "group-personal"),
        ws("ws-play", "playground", others[3], "#F0A26B"),
      ],
    }),
  );
  await writeFile(join(home, "spark-preferences.json"), JSON.stringify({ gitAutoFetchEnabled: false, theme }));

  return {
    root,
    home,
    claude,
    env: {
      ...gitEnv,
      HOME: userHome,
      USERPROFILE: userHome,
      SHELL: shell,
      PATH: `${binDir}${delimiter}${process.env.PATH ?? ""}`,
      CLAUDE_CONFIG_DIR: join(userHome, ".claude"),
      CODEX_HOME: join(userHome, ".codex"),
      GROK_HOME: join(userHome, ".grok"),
      CODARA_HOME_DIR: home,
      SPARK_HOME_DIR: home,
      SPARK_USER_DATA_DIR: home,
      SPARK_SKIP_LEGACY_MIGRATION: "1",
      SPARK_ALLOW_MULTI: "1",
      CODARA_CHROME_LINK: "0",
    },
  };
}

async function launch(fixture: Fixture, args: string[] = []): Promise<{ app: ElectronApplication; page: Page }> {
  const app = await electron.launch({ args: [".", ...args], env: fixture.env });
  const page = await app.firstWindow();
  await page.waitForLoadState("domcontentloaded");
  await app.evaluate(({ BrowserWindow }, size) => {
    BrowserWindow.getAllWindows()[0]?.setContentSize(size.width, size.height);
  }, { width: WIDTH, height: HEIGHT });
  await expect.poll(() => page.evaluate(() => [window.innerWidth, window.innerHeight])).toEqual([WIDTH, HEIGHT]);
  await expect(page.locator('[data-workspace-id="wt-billing"]')).toBeVisible({ timeout: 30_000 });
  return { app, page };
}

async function terminalInput(page: Page) {
  await page.getByRole("tab", { name: /terminals/i }).first().evaluate((tab) => (tab as HTMLElement).click());
  const pane = page.locator("[data-terminal-pane-id]:visible").first();
  await expect(pane).toBeVisible({ timeout: 30_000 });
  const input = pane.locator(".xterm-helper-textarea");
  await expect(async () => {
    await input.focus();
    await expect(input).toBeFocused({ timeout: 1_000 });
  }).toPass({ timeout: 10_000 });
  return input;
}

// Rows of the workspace list wholly inside its scroller: folder headers,
// workspaces and worktrees.
async function railRows(page: Page): Promise<number> {
  return page.evaluate(() => {
    const list = document.querySelector<HTMLElement>("[data-rail-list]");
    if (!list) return -1;
    const box = list.getBoundingClientRect();
    const rows = list.querySelectorAll<HTMLElement>("[data-workspace-id], .spark-workspace-folder > .spark-rail-row");
    let seen = 0;
    for (const row of Array.from(rows)) {
      const r = row.getBoundingClientRect();
      if (r.height > 0 && r.top >= box.top - 0.5 && r.bottom <= box.bottom + 0.5) seen += 1;
    }
    return seen;
  });
}

async function openAppearance(page: Page) {
  await page.getByRole("button", { name: "Settings", exact: true }).first().click({ force: true });
  const settings = page.getByRole("dialog", { name: "Settings" });
  await expect(settings).toBeVisible();
  await settings.locator(".st-nav").getByText("Appearance", { exact: true }).first().click();
  return settings;
}

async function closeSettings(page: Page) {
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog", { name: "Settings" })).toHaveCount(0);
}

async function rootTokens(page: Page) {
  return page.evaluate(() => {
    const s = getComputedStyle(document.documentElement);
    return {
      theme: document.documentElement.dataset.theme,
      accent: s.getPropertyValue("--accent").trim().toLowerCase(),
      bg: s.getPropertyValue("--bg").trim().toLowerCase(),
    };
  });
}

test("the look shows as much as before, and Graphite survives a restart", async () => {
  test.skip(process.platform !== "linux", "measured on the Linux virtual display");
  test.setTimeout(180_000);
  const fixture = await prepare("dracula");
  let app: ElectronApplication | null = null;
  try {
    let page: Page;
    ({ app, page } = await launch(fixture));
    const input = await terminalInput(page);
    // A terminal measured before the mono font finished loading keeps the
    // fallback's cell size until its next fit, so the count would depend on
    // load timing. Once the fonts are in, a window resize refits it.
    await page.evaluate(() => document.fonts.ready.then(() => undefined));
    for (const height of [HEIGHT - 40, HEIGHT]) {
      await app.evaluate(({ BrowserWindow }, size) => {
        BrowserWindow.getAllWindows()[0]?.setContentSize(size.width, size.height);
      }, { width: WIDTH, height });
      await expect.poll(() => page.evaluate(() => window.innerHeight)).toBe(height);
      await page.waitForTimeout(600);
    }
    await input.focus();
    // The refit is debounced, so on a busy machine the shell may still have
    // the smaller size: read it until two reads in a row agree.
    let read = 0;
    const sttySize = async (): Promise<string> => {
      const file = join(fixture.root, `size-${++read}.txt`);
      await input.pressSequentially(`stty size > '${file}'`, { delay: 2 });
      await input.press("Enter");
      await expect.poll(() => readFile(file, "utf8").catch(() => ""), { timeout: 15_000 }).toMatch(/^\d+ \d+/);
      return (await readFile(file, "utf8")).trim();
    };
    let last = await sttySize();
    for (let tries = 0; tries < 5; tries++) {
      await page.waitForTimeout(400);
      const next = await sttySize();
      if (next === last) break;
      last = next;
    }
    const [termRows, termCols] = last.split(/\s+/).map(Number);
    const rail = await railRows(page);
    const pane = page.locator("[data-terminal-pane-id]:visible").first();
    const { dom, clearance } = await pane.locator(".xterm-viewport").evaluate((viewport) => {
      const screen = viewport.parentElement!.querySelector(".xterm-screen")!;
      return {
        dom: !!screen.closest('[class*="xterm-dom-renderer-"]'),
        clearance: viewport.getBoundingClientRect().left + viewport.clientWidth - screen.getBoundingClientRect().right,
      };
    });
    const before = baseline(dom);
    console.log(`content counts: rail rows ${rail}, terminal ${dom ? "DOM" : "WebGL"} ${termRows} rows x ${termCols} cols (before: ${before.railRows}, ${before.termRows} x ${before.termCols})`);
    if (process.env.LOOK_BASELINE) return;
    expect(rail).toBeGreaterThanOrEqual(before.railRows);
    expect(termRows).toBeGreaterThanOrEqual(before.termRows);
    expect(termCols).toBeGreaterThanOrEqual(before.termCols);
    expect(clearance, "last column clears the scrollbar").toBeGreaterThanOrEqual(-0.5);

    // The rail, folder and selected worktree each have their own tone.
    const workspaceAccent = (await rootTokens(page)).accent;
    expect(workspaceAccent).not.toBe("#818cf0");
    let settings = await openAppearance(page);
    await settings.getByRole("button", { name: "Use Graphite theme" }).click();
    await expect.poll(async () => (await rootTokens(page)).theme).toBe("graphite");
    await expect.poll(async () => (await rootTokens(page)).accent).toBe("#818cf0");
    await expect(settings.getByRole("button", { name: "Use Graphite theme" })).toHaveAttribute("aria-pressed", "true");
    await closeSettings(page);
    await expect(page.locator(".xterm-host:visible").first()).toHaveCSS("background-color", "rgb(28, 29, 32)");
    const start = page.locator(".spark-tabbar-session:visible").first();
    await expect(start).toHaveCSS("background-color", "rgb(36, 36, 36)");
    await start.hover();
    await expect(start).toHaveCSS("background-color", "rgb(48, 48, 48)");
    const clients = page.locator('[data-workspace-group-id="group-clients"]');
    await expect(clients).toHaveCSS("background-color", "rgb(30, 30, 30)");
    await expect(page.locator(".spark-workspace-folder-label").first()).toHaveCSS("text-transform", "none");
    await expect(page.locator('[data-workspace-id="wt-billing"][data-active]')).toHaveCSS("background-color", "rgb(48, 48, 48)");
    await expect(page.locator('[data-workspace-id="ws-orbit"] .spark-workspace-tile'))
      .toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
    const selectedIcon = '[data-workspace-id="ws-orbit"] .spark-workspace-tile';
    const selectedColor = await page.locator(selectedIcon).evaluate((icon) => getComputedStyle(icon).color);
    const coloredIcon = '[data-workspace-id="ws-harbor"] .spark-workspace-tile';
    const iconColor = () => page.locator(coloredIcon).evaluate((icon) => getComputedStyle(icon).color);
    const tinted = await iconColor();
    const label = "Color only the selected workspace icon";
    settings = await openAppearance(page);
    const toggle = settings.getByRole("switch", { name: label });
    await expect(toggle).not.toBeChecked();
    await toggle.click();
    await expect(toggle).toBeChecked();
    await closeSettings(page);
    await expect(page.locator(coloredIcon)).toHaveCSS("color", "rgb(171, 171, 171)");
    expect(await iconColor()).not.toBe(tinted);
    await expect(page.locator(selectedIcon)).toHaveCSS("color", selectedColor);
    expect(await iconColor()).not.toBe(selectedColor);
    await expect.poll(() => railRows(page)).toBe(rail);
    await input.focus();
    await expect.poll(sttySize).toBe(last);
    await expect
      .poll(async () => JSON.parse(await readFile(join(fixture.home, "spark-preferences.json"), "utf8")).theme)
      .toBe("graphite");

    await app.close();
    app = null;
    ({ app, page } = await launch(fixture));
    await expect.poll(async () => (await rootTokens(page)).theme).toBe("graphite");
    await expect.poll(async () => (await rootTokens(page)).accent).toBe("#818cf0");
    expect((await rootTokens(page)).bg).toBe("#181818");

    await expect(page.locator(coloredIcon)).toHaveCSS("color", "rgb(171, 171, 171)");
    settings = await openAppearance(page);
    const restored = settings.getByRole("switch", { name: label });
    await expect(restored).toBeChecked();
    await settings.getByRole("button", { name: "Use Dracula theme" }).click();
    await expect.poll(async () => (await rootTokens(page)).theme).toBe("dracula");
    await expect.poll(async () => (await rootTokens(page)).accent).toBe(workspaceAccent);
    await expect(restored).toBeChecked();
    await expect(page.locator(coloredIcon)).toHaveCSS("color", "rgb(185, 192, 218)");
    await restored.click();
    await expect(restored).not.toBeChecked();
    await closeSettings(page);
    await expect(page.locator(coloredIcon)).not.toHaveCSS("color", "rgb(185, 192, 218)");
    await expect(page.locator(".spark-workspace-folder").first()).toHaveCSS("box-shadow", "none");
    await expect(page.locator(".spark-workspace-folder-label").first()).toHaveCSS("text-transform", "none");

    for (const [name, step] of [["Resize the workspaces panel", 16], ["Resize the right panel", -16]] as const) {
      const resize = page.getByRole("separator", { name });
      const grip = resize.locator("div").first();
      await expect(grip).toHaveCSS("opacity", "0.5");
      await expect(grip).toHaveCSS("height", "32px");
      await resize.hover();
      await expect(grip).toHaveCSS("opacity", "1");
      await page.mouse.move(4, 4);
      const width = Number(await resize.getAttribute("aria-valuenow"));
      await resize.press("ArrowRight");
      await expect(resize).toHaveAttribute("aria-valuenow", String(width + step));
      await resize.press("ArrowLeft");
      await expect(resize).toHaveAttribute("aria-valuenow", String(width));
    }
  } finally {
    await app?.close().catch(() => undefined);
    await rm(fixture.root, { recursive: true, force: true }).catch(() => undefined);
  }
});

// Every visible text whose colour is under 4.5:1 against the surface behind
// it, the surfaces composited up the tree through a canvas so color-mix and
// oklch values come back as plain sRGB.
async function lowContrast(page: Page, scope = "body") {
  return page.evaluate((scopeSelector) => {
    const canvas = document.createElement("canvas");
    canvas.width = 1;
    canvas.height = 1;
    const ctx = canvas.getContext("2d", { willReadFrequently: true })!;
    const rgba = (css: string): [number, number, number, number] => {
      ctx.clearRect(0, 0, 1, 1);
      ctx.fillStyle = "rgba(0,0,0,0)";
      ctx.fillStyle = css;
      ctx.fillRect(0, 0, 1, 1);
      const d = ctx.getImageData(0, 0, 1, 1).data;
      return [d[0], d[1], d[2], d[3] / 255];
    };
    const over = (top: [number, number, number, number], under: [number, number, number]): [number, number, number] => [
      top[0] * top[3] + under[0] * (1 - top[3]),
      top[1] * top[3] + under[1] * (1 - top[3]),
      top[2] * top[3] + under[2] * (1 - top[3]),
    ];
    const lum = ([r, g, b]: [number, number, number]) => {
      const f = (c: number) => {
        const v = c / 255;
        return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
      };
      return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
    };
    const surface = (el: Element): [number, number, number] => {
      const chain: Element[] = [];
      for (let node: Element | null = el; node; node = node.parentElement) chain.push(node);
      let color: [number, number, number] = [0, 0, 0];
      for (const node of chain.reverse()) {
        const bg = rgba(getComputedStyle(node).backgroundColor);
        if (bg[3] > 0) color = over(bg, color);
        // The lanes and commit surfaces are painted behind their content by a
        // pseudo-element.
        const card = getComputedStyle(node, "::before");
        const painted = ["lane", "lane-head", "scm-own-commit"].some((name) => node.classList.contains(name));
        if (painted && card.content !== "none" && card.display !== "none") {
          const fill = rgba(card.backgroundColor);
          if (fill[3] > 0) color = over(fill, color);
        }
      }
      return color;
    };
    const out: { text: string; ratio: number; color: string; where: string }[] = [];
    const walker = document.createTreeWalker(document.querySelector(scopeSelector) ?? document.body, NodeFilter.SHOW_TEXT);
    const seen = new Set<Element>();
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const text = node.textContent?.trim() ?? "";
      const el = node.parentElement;
      if (!text || !el || seen.has(el) || el.closest(".xterm, [aria-hidden='true'], svg, canvas")) continue;
      seen.add(el);
      const r = el.getBoundingClientRect();
      if (r.width < 2 || r.height < 2 || r.bottom < 0 || r.top > innerHeight || r.right < 0 || r.left > innerWidth) continue;
      const s = getComputedStyle(el);
      if (s.visibility === "hidden" || Number(s.opacity) < 0.99) continue;
      let faded = false;
      for (let p: Element | null = el; p; p = p.parentElement) if (Number(getComputedStyle(p).opacity) < 0.99) faded = true;
      if (faded) continue;
      const back = surface(el);
      const ink = over(rgba(s.color), back);
      const [hi, lo] = [lum(ink), lum(back)].sort((a, b) => b - a);
      const ratio = (hi + 0.05) / (lo + 0.05);
      if (ratio < 4.5) {
        out.push({
          text: text.slice(0, 40),
          ratio: Math.round(ratio * 100) / 100,
          color: s.color,
          where: (el.closest("[data-testid]") as HTMLElement | null)?.dataset.testid ?? el.className.toString().slice(0, 40),
        });
      }
    }
    return out;
  }, scope);
}

type Clip = { x: number; y: number; width: number; height: number };

// The box around the given elements, padded, in CSS pixels.
async function around(page: Page, selectors: string[], pad = 8, fullWidth = false): Promise<Clip | null> {
  return page.evaluate(
    ({ selectors, pad, fullWidth }) => {
      const rects = selectors
        .map((selector) => document.querySelector<HTMLElement>(selector)?.getBoundingClientRect())
        .filter((r): r is DOMRect => Boolean(r && r.height > 0));
      if (rects.length === 0) return null;
      const panel = document.querySelector<HTMLElement>('[data-responsive-panel="left"]')?.getBoundingClientRect();
      const left = fullWidth && panel ? panel.left : Math.min(...rects.map((r) => r.left)) - pad;
      const right = fullWidth && panel ? panel.right + 2 : Math.max(...rects.map((r) => r.right)) + pad;
      const top = Math.min(...rects.map((r) => r.top)) - pad;
      const bottom = Math.max(...rects.map((r) => r.bottom)) + pad;
      return { x: Math.max(0, Math.floor(left)), y: Math.max(0, Math.floor(top)), width: Math.ceil(right - left), height: Math.ceil(bottom - top) };
    },
    { selectors, pad, fullWidth },
  );
}

// Moves this checkout's lane among the lanes ("first" or "middle"), or back
// where it was ("back"). Only for pictures: in the app the checkout's lane
// comes after the others, so the marker is checked in every row position.
async function moveOwnLane(page: Page, where: "first" | "middle" | "back") {
  await page.evaluate((where) => {
    const own = document.querySelector<HTMLElement>('[data-testid="source-lane"][data-own]');
    const list = own?.parentElement;
    if (!own || !list) return;
    const w = window as unknown as { __ownNext?: Node | null };
    if (!("__ownNext" in w)) w.__ownNext = own.nextSibling;
    const others = Array.from(list.querySelectorAll<HTMLElement>(':scope > [data-testid="source-lane"]:not([data-own])'));
    if (where === "first") list.insertBefore(own, others[0] ?? null);
    else if (where === "middle") list.insertBefore(own, others[others.length - 1] ?? null);
    else list.insertBefore(own, w.__ownNext ?? null);
  }, where);
  await page.waitForTimeout(200);
}

// The pictures the owner compares (DESIGN.md, "Soft depth, edge to edge"):
// the window, Settings and the session picker at 1x; the rail and Source
// Control at 2x; this checkout's lane as the last, a middle and the first row
// of the lanes surface at 4x, and hover and press on a lane row and a rail
// row; then Source Control showing a repository line and its picker. Each set
// also writes every text under 4.5:1 to <set>-contrast.json.
test("look pictures: screens, close-ups and states", async () => {
  const dir = process.env.LOOK_SHOTS;
  test.skip(!dir, "set LOOK_SHOTS=<dir> to render the pictures");
  test.skip(process.platform !== "linux", "rendered on the Linux virtual display");
  test.setTimeout(300_000);
  const set = process.env.LOOK_SET ?? "new";
  await mkdir(dir!, { recursive: true });
  const fixture = await prepare(process.env.LOOK_THEME ?? "dracula");
  let app: ElectronApplication | null = null;
  try {
    let page: Page;
    ({ app, page } = await launch(fixture, ["--force-device-scale-factor=2"]));
    const input = await terminalInput(page);
    await input.pressSequentially(`"${process.execPath}" "${fixture.claude}"`, { delay: 2 });
    await input.press("Enter");
    await expect(page.locator('[data-workspace-id="wt-billing"]').getByTestId("worktree-agent-line")).toHaveAttribute("data-state", "working", {
      timeout: 20_000,
    });
    // A window drawn in the background only advances a transition when it
    // draws a frame, so a capture would show where it starts: the pictures
    // show each hover and press as it settles. (Inline style tags are blocked
    // by the app's content policy; the motion tokens are not.)
    await page.evaluate(() => {
      for (const token of ["--motion-fast", "--motion"]) document.documentElement.style.setProperty(token, "0s");
    });
    await page.mouse.move(WIDTH / 2, 6);
    await page.waitForTimeout(1500);
    const cdp = await page.context().newCDPSession(page);
    // 4x: the window draws at 2x and the capture doubles it again. The test
    // window is drawn in the background, where a hover or press changes the
    // style but is not repainted until something else is: the capture pins
    // each hovered or pressed fill, as the style computes it, for its frame.
    const shot4 = async (name: string, clip: Clip | null) => {
      if (!clip) return;
      await page.evaluate(() => {
        for (const el of Array.from(document.querySelectorAll<HTMLElement>(":hover, :active"))) {
          const fill = getComputedStyle(el).backgroundColor;
          if (fill !== "rgba(0, 0, 0, 0)") {
            el.dataset.pinnedFill = el.style.backgroundColor;
            el.style.backgroundColor = fill;
          }
        }
      });
      const { data } = await cdp.send("Page.captureScreenshot", { format: "png", clip: { ...clip, scale: 2 } });
      await writeFile(join(dir!, `${set}-${name}.png`), Buffer.from(data, "base64"));
      await page.evaluate(() => {
        for (const el of Array.from(document.querySelectorAll<HTMLElement>("[data-pinned-fill]"))) {
          el.style.backgroundColor = el.dataset.pinnedFill ?? "";
          delete el.dataset.pinnedFill;
        }
      });
    };
    const shot = async (name: string, clip?: Clip | null) => {
      if (clip === null) return;
      await page.screenshot({ path: join(dir!, `${set}-${name}.png`), ...(clip ? { clip, scale: "device" as const } : { scale: "css" as const }) });
    };

    const report: Record<string, unknown> = { set, theme: (await rootTokens(page)).theme, rail: await railRows(page) };
    await shot("1-main");
    report.main = await lowContrast(page);
    const panelWidth = await page.evaluate(() => {
      const r = document.querySelector<HTMLElement>('[data-responsive-panel="left"]')?.getBoundingClientRect();
      return Math.min(Math.round((r?.right ?? 270) + 10), 420);
    });
    await shot("crop-rail", { x: 0, y: 0, width: panelWidth, height: 630 });
    const scmTop = await page.evaluate(() => {
      const head = Array.from(document.querySelectorAll<HTMLElement>("button[aria-expanded]")).find((b) => /source cont/i.test(b.textContent ?? ""));
      return Math.max(0, Math.floor(head?.getBoundingClientRect().top ?? 600) - 4);
    });
    const scmClip = { x: 0, y: scmTop, width: panelWidth, height: HEIGHT - 24 - scmTop };
    await shot("crop-scm", scmClip);
    if (process.env.LOOK_QUICK) {
      await writeFile(join(dir!, `${set}-contrast.json`), JSON.stringify(report, null, 1));
      return;
    }

    // 4x: this checkout's lane as the last row of the lanes surface (where
    // the old stripe bent around the corner), with the row above it.
    await page.locator("#source-control-tab-agents").click();
    const lanes = '[data-testid="source-lane"]';
    const own = `${lanes}[data-own]`;
    const ownRow = `${own} .lane-row`;
    const lastOther = `${lanes}:not([data-own]):nth-last-child(1 of ${lanes}:not([data-own]))`;
    const ownHead = `${own} :is(.lane-head, .lane-row)`;
    const ownActions = `${own} .lane-own-actions`;
    await shot4("x4-own-last", await around(page, [lastOther, ownHead, ownActions], 6, true));
    await page.hover(ownRow);
    await page.waitForTimeout(250);
    await shot4("x4-own-hover", await around(page, [lastOther, ownHead, ownActions], 6, true));

    // Hover and press on a lane row in the middle of the surface.
    const middleRow = `${lanes}[data-lane-branch="fix/login-redirect"] .lane-row`;
    const allLanes = [`${lanes}:not([data-own])`, ownHead, ownActions];
    await page.hover(middleRow);
    await page.waitForTimeout(250);
    await shot4("x4-lane-hover", await around(page, [...allLanes, lastOther], 6, true));
    await page.mouse.down();
    await page.waitForTimeout(150);
    await shot4("x4-lane-press", await around(page, [...allLanes, lastOther], 6, true));
    // Released off the row, so nothing unfolds.
    await page.mouse.move(WIDTH / 2, 6);
    await page.mouse.up();

    // Folded, the checkout's lane is one row.
    await page.locator(ownRow).click();
    await page.mouse.move(WIDTH / 2, 6);
    await page.waitForTimeout(400);
    await shot("crop-scm-folded", scmClip);
    // Folded and last, its row ends the surface: the tint's bottom corners
    // follow the surface's.
    await shot4("x4-own-folded", await around(page, [lastOther, ownHead], 6, true));
    await moveOwnLane(page, "middle");
    await shot4("x4-own-middle", await around(page, [`${lanes}:not([data-own])`, ownHead], 6, true));
    await moveOwnLane(page, "first");
    await shot4("x4-own-first", await around(page, [`${lanes}:not([data-own])`, ownHead], 6, true));
    await moveOwnLane(page, "back");
    await page.locator(ownRow).click();
    await page.mouse.move(WIDTH / 2, 6);
    await page.waitForTimeout(400);

    // Hover and press on a rail row inside a folder, beside the selected one.
    const railRow = '[data-workspace-id="wt-login"]';
    const folder = await around(page, ['[data-workspace-id="ws-orbit"]', '[data-workspace-id="wt-deps"]'], 10, false);
    const railClip = folder ? { ...folder, x: 0, width: panelWidth } : null;
    await page.hover(railRow);
    await page.waitForTimeout(300);
    await shot4("x4-rail-hover", railClip);
    await page.mouse.down();
    await page.waitForTimeout(150);
    await shot4("x4-rail-press", railClip);
    await page.mouse.move(WIDTH / 2, 6);
    await page.mouse.up();

    await openAppearance(page);
    await page.waitForTimeout(600);
    await shot("2-settings");
    report.settings = await lowContrast(page, ".settings-dialog-surface");
    await closeSettings(page);

    await page.locator("body").click({ position: { x: WIDTH / 2, y: 2 } }).catch(() => undefined);
    await page.keyboard.press("Control+Shift+H");
    const picker = page.getByTestId("session-picker");
    await expect(picker).toBeVisible({ timeout: 15_000 });
    await expect(picker.locator("[data-session-row]").first()).toBeVisible({ timeout: 30_000 });
    await page.keyboard.press("ArrowDown");
    await page.waitForTimeout(800);
    await shot("3-picker");
    report.picker = await lowContrast(page, "[data-testid=session-picker]");
    await page.keyboard.press("Escape");

    // The pane moves to another project: Source Control names the repository
    // it shows in a line under its header, with a picker.
    const shell = await terminalInput(page);
    await shell.press("Control+C");
    await shell.pressSequentially(`cd '${join(fixture.root, "projects", "harbor-api")}'`, { delay: 2 });
    await shell.press("Enter");
    const repoLine = page.getByTestId("scm-repo");
    await expect(async () => {
      await page.evaluate(() => window.dispatchEvent(new Event("focus")));
      await expect(repoLine).toBeVisible({ timeout: 2_000 });
    }).toPass({ timeout: 30_000 }).catch(() => undefined);
    report.repoLine = await repoLine.isVisible();
    if (report.repoLine) {
      await page.mouse.move(WIDTH / 2, 6);
      await page.waitForTimeout(400);
      await shot("crop-scm-repo", scmClip);
      await repoLine.locator(".scm-repo-line").click();
      await expect(page.getByRole("menu", { name: "Repositories" })).toBeVisible();
      await page.waitForTimeout(300);
      await shot("crop-scm-repo-menu", scmClip);
      report.repoMenu = await lowContrast(page, "[data-testid=scm-repo]");
      await page.keyboard.press("Escape");
    }
    await writeFile(join(dir!, `${set}-contrast.json`), JSON.stringify(report, null, 1));
  } finally {
    await app?.close().catch(() => undefined);
    await rm(fixture.root, { recursive: true, force: true }).catch(() => undefined);
  }
});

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
//      three screens and two close-ups the owner compares, plus every text
//      whose contrast against its surface is under 4.5:1.

const WIDTH = 2000;
const HEIGHT = 1126;

// Measured on main before the look (5569c7e8) at WIDTH x HEIGHT with this
// fixture: the rail list and the shell's own `stty size`. Cell counts depend
// on the machine's mono font, so another machine measures main with
// LOOK_BASELINE=1 and passes its own numbers as LOOK_BEFORE="rail,rows,cols".
const BEFORE = (() => {
  const [railRows, termRows, termCols] = (process.env.LOOK_BEFORE ?? "10,51,195").split(",").map(Number);
  return { railRows, termRows, termCols };
})();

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
  // TEMPORARY (look pick): LOOK_VARIANT=v1|v2|v3 switches the rail and Source
  // Control variants in look-variants.temp.css. Goes with that file.
  const variant = process.env.LOOK_VARIANT;
  if (variant) await page.evaluate((v) => document.documentElement.setAttribute("data-look-variant", v), variant);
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
    console.log(`content counts: rail rows ${rail}, terminal ${termRows} rows x ${termCols} cols (before: ${BEFORE.railRows}, ${BEFORE.termRows} x ${BEFORE.termCols})`);
    if (process.env.LOOK_BASELINE) return;
    expect(rail).toBeGreaterThanOrEqual(BEFORE.railRows);
    expect(termRows).toBeGreaterThanOrEqual(BEFORE.termRows);
    expect(termCols).toBeGreaterThanOrEqual(BEFORE.termCols);

    // Graphite: the workspace's pink gives way to the one teal accent.
    const workspaceAccent = (await rootTokens(page)).accent;
    expect(workspaceAccent).not.toBe("#2aa298");
    let settings = await openAppearance(page);
    await settings.getByRole("button", { name: "Use Graphite theme" }).click();
    await expect.poll(async () => (await rootTokens(page)).theme).toBe("graphite");
    await expect.poll(async () => (await rootTokens(page)).accent).toBe("#2aa298");
    await expect(settings.getByRole("button", { name: "Use Graphite theme" })).toHaveAttribute("aria-pressed", "true");
    await closeSettings(page);
    await expect
      .poll(async () => JSON.parse(await readFile(join(fixture.home, "spark-preferences.json"), "utf8")).theme)
      .toBe("graphite");

    await app.close();
    app = null;
    ({ app, page } = await launch(fixture));
    await expect.poll(async () => (await rootTokens(page)).theme).toBe("graphite");
    await expect.poll(async () => (await rootTokens(page)).accent).toBe("#2aa298");
    expect((await rootTokens(page)).bg).toBe("#121214");

    settings = await openAppearance(page);
    await settings.getByRole("button", { name: "Use Dracula theme" }).click();
    await expect.poll(async () => (await rootTokens(page)).theme).toBe("dracula");
    await expect.poll(async () => (await rootTokens(page)).accent).toBe(workspaceAccent);
    await closeSettings(page);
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
        // A lane's card is painted behind its content by a pseudo-element.
        const card = getComputedStyle(node, "::before");
        if (node.classList.contains("lane") && card.content !== "none" && card.display !== "none") {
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

test("look pictures: three screens and two close-ups", async () => {
  const dir = process.env.LOOK_SHOTS;
  test.skip(!dir, "set LOOK_SHOTS=<dir> to render the pictures");
  test.skip(process.platform !== "linux", "rendered on the Linux virtual display");
  test.setTimeout(240_000);
  const set = process.env.LOOK_SET ?? "new";
  await mkdir(dir!, { recursive: true });
  const fixture = await prepare(process.env.LOOK_THEME ?? "dracula");
  let app: ElectronApplication | null = null;
  try {
    let page: Page;
    // Drawn at 2x so the close-ups are sharp; the full screens are saved at 1x.
    ({ app, page } = await launch(fixture, ["--force-device-scale-factor=2"]));
    const input = await terminalInput(page);
    await input.pressSequentially(`"${process.execPath}" "${fixture.claude}"`, { delay: 2 });
    await input.press("Enter");
    await expect(page.locator('[data-workspace-id="wt-billing"]').getByTestId("worktree-agent-line")).toHaveAttribute("data-state", "working", {
      timeout: 20_000,
    });
    await page.mouse.move(WIDTH / 2, 6);
    await page.waitForTimeout(1500);
    const shot = (name: string, clip?: { x: number; y: number; width: number; height: number }) =>
      page.screenshot({ path: join(dir!, `${set}-${name}.png`), ...(clip ? { clip, scale: "device" as const } : { scale: "css" as const }) });

    const report: Record<string, unknown> = { set, theme: (await rootTokens(page)).theme, rail: await railRows(page) };
    await shot("1-main");
    report.main = await lowContrast(page);
    const scm = await page.evaluate(() => {
      const left = document.querySelector<HTMLElement>('[data-responsive-panel="left"]');
      const r = left?.getBoundingClientRect();
      return { width: Math.round((r?.right ?? 270) + 10) };
    });
    await shot("crop-rail", { x: 0, y: 0, width: Math.min(scm.width, 420), height: 630 });
    const scmBox = await page.evaluate(() => {
      const head = Array.from(document.querySelectorAll<HTMLElement>("button[aria-expanded]")).find((b) => /source cont/i.test(b.textContent ?? ""));
      const top = head?.getBoundingClientRect().top ?? 600;
      return { top: Math.max(0, Math.floor(top) - 4) };
    });
    await shot("crop-scm", { x: 0, y: scmBox.top, width: Math.min(scm.width, 420), height: HEIGHT - 24 - scmBox.top });
    if (process.env.LOOK_QUICK) {
      await writeFile(join(dir!, `${set}-contrast.json`), JSON.stringify(report, null, 1));
      return;
    }
    await shot("crop-top-left", { x: 0, y: 0, width: 760, height: 80 });
    await shot("crop-top-right", { x: WIDTH - 760, y: 0, width: 760, height: 80 });

    const settings = await openAppearance(page);
    await page.waitForTimeout(600);
    await shot("2-settings");
    report.settings = await lowContrast(page, ".settings-dialog-surface");
    void settings;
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
    await writeFile(join(dir!, `${set}-contrast.json`), JSON.stringify(report, null, 1));
  } finally {
    await app?.close().catch(() => undefined);
    await rm(fixture.root, { recursive: true, force: true }).catch(() => undefined);
  }
});

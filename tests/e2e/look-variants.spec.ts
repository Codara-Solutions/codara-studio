import { expect, test, type Page } from "@playwright/test";
import { _electron as electron, type ElectronApplication } from "playwright";
import { execFileSync } from "node:child_process";
import { appendFile, chmod, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";

// TEMPORARY design exploration (branch explore/look-variants, never merged).
// Renders today's look and each look of src/renderer/src/look-variants.css on
// the same three screens of the real app, with invented data only:
//   1. the main window: rail with folders and worktrees, an agent pane, Explorer and Source Control
//   2. Settings, Appearance
//   3. the session picker over the window
// LOOK_VARIANTS_SHOTS=<dir> turns it on; without it the spec is skipped.
// LOOK_VARIANTS=today,quiet,... picks the looks (default: all five).

const SHOTS = process.env.LOOK_VARIANTS_SHOTS;
const LOOKS = (process.env.LOOK_VARIANTS ?? "today,quiet,graphite,soft,dense,surface").split(",").filter(Boolean);
const WIDTH = 2000;
const HEIGHT = 1126;

interface Fixture {
  root: string;
  env: Record<string, string>;
  claude: string;
  billing: string;
}

function git(cwd: string, args: string[], env: NodeJS.ProcessEnv): string {
  return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", env }).trim();
}

async function writeExecutable(file: string, content: string): Promise<void> {
  await writeFile(file, content, "utf8");
  await chmod(file, 0o755);
}

const FAKE_CLAUDE = String.raw`
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const out = (text) => process.stdout.write(text);
const status = (fields) => out("\x1b]7501;app=claude:" + fields + "\x07");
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
  "      14 " + green("+   return [header, ...rows.map(toCells)].map(line).join(\"\\n\");"),
  "      15 " + green("+ }"),
  "      41 " + red("- const rounding = 2;"),
  "",
  "⏺ " + bold("Bash") + "(npm test -- billing)",
  "  ⎿  " + green("✓") + " 14 passed " + dim("(1.8s)"),
  "",
  "⏺ The export works for one month. Now the totals: each month gets one row,",
  "  rounded once on the total so the cents add up.",
  "",
  orange("✻") + " Adding month totals… " + dim("(2m 14s · ↓ 3.1k tokens · esc to interrupt)"),
  "",
  dim("╭──────────────────────────────────────────────────────────────────────────╮"),
  dim("│") + " > " + "                                                                        " + dim("│"),
  dim("╰──────────────────────────────────────────────────────────────────────────╯"),
  dim("  ⏵⏵ accept edits on (shift+tab to cycle)"),
];
out("\x1b[2J\x1b[H" + lines.join("\r\n"));
status("state=working");
process.stdin.setRawMode(true);
process.stdin.resume();
process.stdin.on("data", (data) => { if (data.includes("\x03")) process.exit(0); });
function postNote(note) {
  try {
    const handshake = JSON.parse(fs.readFileSync(path.join(process.env.SPARK_HOME_DIR, "agent-socket.json"), "utf8"));
    const body = JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "workspace.status",
      params: { status: "in_progress", note, callerPaneId: process.env.SPARK_PANE_ID, callerPid: process.pid, callerClient: "claude-code" },
    });
    const target = new URL(handshake.url + "/rpc");
    const req = http.request({
      hostname: target.hostname,
      port: target.port,
      path: target.pathname,
      method: "POST",
      headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body), Authorization: "Bearer " + handshake.token },
    }, (res) => res.resume());
    req.on("error", () => undefined);
    req.end(body);
  } catch {}
}
setTimeout(() => postNote("CSV export, month totals next"), 400);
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

async function prepare(): Promise<Fixture> {
  const root = await realpath(await mkdtemp(join(tmpdir(), "codara-look-variants-")));
  const home = join(root, "codara-home");
  const userHome = join(root, "user-home");
  const binDir = join(root, "bin");
  const ghDir = join(root, "gh");
  const projects = join(root, "projects");
  const repo = join(projects, "orbit");
  const trees = join(projects, "orbit-trees");
  const others = ["harbor-api", "field-notes", "dotfiles", "playground", "brand-site"].map((name) => join(projects, name));
  await Promise.all([home, userHome, binDir, ghDir, repo, trees, ...others].map((dir) => mkdir(dir, { recursive: true })));
  await writeFile(join(userHome, ".zprofile"), `export PATH='${binDir}':$PATH\n`, "utf8");
  const gitConfig = join(root, "gitconfig");
  await writeFile(gitConfig, "[user]\n\tname = Sample Dev\n\temail = dev@example.invalid\n");
  const base: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) if (value !== undefined) base[key] = value;
  delete base.ELECTRON_RUN_AS_NODE;
  delete base.ELECTRON_RENDERER_URL;
  delete base.SPARK_NO_SHELL_INTEGRATION;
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
    "src/auth/login.ts": "export const login = 1;\n",
    "src/auth/session.ts": "export const session = 1;\n",
    "src/ui/Button.tsx": "export const Button = 1;\n",
    "src/ui/Table.tsx": "export const Table = 1;\n",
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
  for (const message of ["fix(auth): keep the session after a refresh", "feat(ui): table with sticky header", "docs: how billing rounds"]) {
    await appendFile(join(repo, "docs", "architecture.md"), `${message}\n`);
    git(repo, ["commit", "-q", "-am", message], gitEnv);
  }
  git(repo, ["remote", "add", "origin", "https://github.com/acme/orbit.git"], gitEnv);
  const commitIn = async (dir: string, file: string, message: string) => {
    await mkdir(join(dir, file, ".."), { recursive: true });
    await writeFile(join(dir, file), `${message}\n`);
    git(dir, ["add", file], gitEnv);
    git(dir, ["commit", "-q", "-m", message], gitEnv);
  };
  const addTree = async (name: string, branch: string, file: string) => {
    const dir = join(trees, name);
    git(repo, ["worktree", "add", "-q", "-b", branch, dir], gitEnv);
    await commitIn(dir, file, `${name} work`);
    return dir;
  };
  const billing = await addTree("billing-export", "feat/billing-export", "src/billing/csv.ts");
  // Uncommitted work so Source Control has files to list.
  await writeFile(join(billing, "src", "billing", "export.ts"), "export function toCsv() {}\nexport const rounding = 2;\n");
  await writeFile(join(billing, "src", "billing", "totals.ts"), "export const totals = 2;\n");
  await writeFile(join(billing, "src", "billing", "month.ts"), "export const month = 1;\n");
  const login = await addTree("login-redirect", "fix/login-redirect", "src/auth/redirect.ts");
  git(repo, ["update-ref", "refs/remotes/origin/fix/login-redirect", "fix/login-redirect"], gitEnv);
  git(repo, ["config", "branch.fix/login-redirect.remote", "origin"], gitEnv);
  git(repo, ["config", "branch.fix/login-redirect.merge", "refs/heads/fix/login-redirect"], gitEnv);
  const loginHead = git(login, ["rev-parse", "HEAD"], gitEnv);
  const deps = await addTree("bump-deps", "chore/bump-deps", "deps.txt");
  const merged = await addTree("dark-charts", "feat/dark-charts", "charts.txt");
  git(repo, ["merge", "-q", "--no-ff", "-m", "merge feat/dark-charts", "feat/dark-charts"], gitEnv);
  git(repo, ["update-ref", "refs/remotes/origin/main", "main"], gitEnv);
  git(repo, ["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main"], gitEnv);
  git(repo, ["config", "branch.main.remote", "origin"], gitEnv);
  git(repo, ["config", "branch.main.merge", "refs/heads/main"], gitEnv);
  for (const dir of others) {
    execFileSync("git", ["init", "-q", "-b", "main", dir], { env: gitEnv });
    await writeFile(join(dir, "README.md"), "# sample\n");
    git(dir, ["add", "-A"], gitEnv);
    git(dir, ["commit", "-q", "-m", "initial"], gitEnv);
  }

  const now = new Date().toISOString();
  await writeFile(
    join(ghDir, "pulls.json"),
    JSON.stringify([
      {
        number: 42,
        title: "Send people back where they were after login",
        html_url: "https://github.com/acme/orbit/pull/42",
        state: "open",
        draft: false,
        merged_at: null,
        head: { sha: loginHead, ref: "fix/login-redirect", label: "acme:fix/login-redirect" },
      },
    ]),
  );
  await writeFile(join(ghDir, "none.json"), "[]");
  await writeFile(
    join(ghDir, "runs.json"),
    JSON.stringify({
      total_count: 1,
      check_runs: [{ name: "build", status: "completed", conclusion: "success", started_at: now, completed_at: now }],
    }),
  );
  await writeFile(join(ghDir, "status.json"), JSON.stringify({ state: "success", statuses: [] }));
  await writeFile(
    join(ghDir, "issues.json"),
    JSON.stringify([
      { number: 7, title: "CSV export for invoices", url: "https://github.com/acme/orbit/issues/7", labels: [], updatedAt: "2026-11-15T10:00:00Z" },
    ]),
  );
  await writeExecutable(
    join(binDir, "gh"),
    `#!/bin/sh
case "$1" in
  --version) echo "gh version 2.102.1 (2026-10-20)"; exit 0 ;;
  auth) echo "github.com: Logged in to github.com account sample"; exit 0 ;;
  api) ;;
  pr) [ "$2" = "list" ] && { printf '[]'; exit 0; }; echo "no pull requests found" >&2; exit 1 ;;
  issue) [ "$2" = "list" ] && { cat '${join(ghDir, "issues.json")}'; exit 0; }; exit 1 ;;
  repo) printf '%s' '{"nameWithOwner":"acme/orbit","url":"https://github.com/acme/orbit","defaultBranchRef":{"name":"main"}}'; exit 0 ;;
  *) echo "unknown command: $*" >&2; exit 1 ;;
esac
shift
path=""
while [ $# -gt 0 ]; do
  case "$1" in
    --header|--jq|--method) shift 2 ;;
    --include|-i) shift ;;
    *) path="$1"; shift ;;
  esac
done
case "$path" in
  repos/acme/orbit/pulls\\?*head=acme%3Afix%2Flogin-redirect*) file='${join(ghDir, "pulls.json")}' ;;
  repos/acme/orbit/pulls\\?*) file='${join(ghDir, "none.json")}' ;;
  repos/acme/orbit/commits/*/check-runs*) file='${join(ghDir, "runs.json")}' ;;
  repos/acme/orbit/commits/*/status*) file='${join(ghDir, "status.json")}' ;;
  *) printf 'HTTP/2.0 404 Not Found\\r\\n\\r\\n{"message":"Not Found"}'; exit 1 ;;
esac
printf 'HTTP/2.0 200 OK\\r\\nEtag: "%s"\\r\\nContent-Type: application/json\\r\\n\\r\\n' "$(cksum < "$file" | cut -d' ' -f1)"
cat "$file"
`,
  );
  const claude = join(binDir, "fake-claude.js");
  await writeFile(claude, FAKE_CLAUDE, "utf8");
  const shell = join(binDir, "bash");
  await writeExecutable(shell, `#!/bin/sh\nexport PATH='${binDir}':"$PATH"\nexport PS1='$ '\nexec /bin/bash --noprofile --norc "$@"\n`);

  await writeClaudeSession(userHome, billing, "aaaaaaaa-1111-4111-8111-111111111111", "CSV export for billing", [
    ["Add a CSV export to the billing page, with one total per month", "Started with the table: each invoice row becomes one line, and months get a total row."],
    ["Round once on the total, not per line", "Done. Totals now round once, so the cents add up to what the invoice says."],
    ["Write the release note", "Billing can now be exported as CSV, one total per month."],
  ], 25, "feat/billing-export");
  await writeClaudeSession(userHome, billing, "bbbbbbbb-2222-4222-8222-222222222222", "Login redirect after refresh", [
    ["People land on the home page after logging in again", "The redirect target was dropped on refresh. It is now kept in the session."],
  ], 140, "fix/login-redirect");
  await writeClaudeSession(userHome, billing, "cccccccc-3333-4333-8333-333333333333", "Table sticky header", [
    ["Keep the table header visible while scrolling", "The header is sticky now, with a hairline under it once the list scrolls."],
  ], 60 * 26, "main");
  await writeClaudeSession(userHome, billing, "dddddddd-4444-4444-8444-444444444444", "Dependency bumps", [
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
        tree("wt-merged", merged, "feat/dark-charts"),
        ws("ws-harbor", "harbor-api", others[0], "#E8B45A", "group-clients"),
        ws("ws-brand", "brand-site", others[4], "#B48CFF", "group-clients"),
        ws("ws-notes", "field-notes", others[1], "#78A8FF", "group-personal"),
        ws("ws-dotfiles", "dotfiles", others[2], "#5FC9A8", "group-personal"),
        ws("ws-play", "playground", others[3], "#F0A26B"),
      ],
    }),
  );
  await writeFile(join(home, "spark-preferences.json"), JSON.stringify({ gitAutoFetchEnabled: false, theme: "dracula" }));

  return {
    root,
    claude,
    billing,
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
      SPARK_E2E_PR_WATCH_TICK_MS: "1000",
      CODARA_CHROME_LINK: "0",
    },
  };
}

async function setLook(page: Page, look: string): Promise<void> {
  await page.evaluate((value) => {
    const root = document.documentElement;
    if (value === "today") delete root.dataset.look;
    else root.dataset.look = value;
    // The terminal reads its colours from the tokens when <html>'s class,
    // data-theme or style changes; a class flip makes it read them again.
    root.classList.toggle("look-refresh");
    window.dispatchEvent(new Event("resize"));
  }, look);
  await page.waitForTimeout(700);
}

// Every token a text colour or a surface could use, resolved to sRGB through a
// canvas, so oklch and color-mix values come back as plain numbers.
async function tokens(page: Page): Promise<Record<string, number[]>> {
  return page.evaluate(() => {
    const names = ["--bg", "--panel", "--panel-2", "--panel-3", "--ink", "--ink-dim", "--muted", "--muted-2", "--rule", "--rule-soft", "--accent"];
    const canvas = document.createElement("canvas");
    canvas.width = 1;
    canvas.height = 1;
    const ctx = canvas.getContext("2d", { willReadFrequently: true })!;
    const probe = document.createElement("div");
    document.body.appendChild(probe);
    const result: Record<string, number[]> = {};
    for (const name of names) {
      probe.style.color = `var(${name})`;
      ctx.clearRect(0, 0, 1, 1);
      ctx.fillStyle = "#000";
      ctx.fillStyle = getComputedStyle(probe).color;
      ctx.fillRect(0, 0, 1, 1);
      result[name] = Array.from(ctx.getImageData(0, 0, 1, 1).data);
    }
    probe.remove();
    return result;
  });
}

// Every drawn box on screen (a border, a shadow or its own fill), to see which
// selectors a look has to reach.
async function boxes(page: Page) {
  return page.evaluate(() => {
    const out: Record<string, unknown>[] = [];
    for (const el of Array.from(document.querySelectorAll<HTMLElement>("body *"))) {
      const rect = el.getBoundingClientRect();
      if (rect.width < 12 || rect.height < 12 || rect.bottom < 0 || rect.top > innerHeight) continue;
      const s = getComputedStyle(el);
      const border = ["Top", "Right", "Bottom", "Left"]
        .map((side) => (s.getPropertyValue(`border-${side.toLowerCase()}-style`) !== "none" ? s.getPropertyValue(`border-${side.toLowerCase()}-width`) : "0"))
        .join(" ");
      const bg = s.backgroundColor;
      const drawn = border !== "0 0 0 0" || s.boxShadow !== "none" || (bg !== "rgba(0, 0, 0, 0)" && bg !== "transparent");
      if (!drawn) continue;
      out.push({
        tag: el.tagName.toLowerCase(),
        cls: typeof el.className === "string" ? el.className : "",
        testid: el.dataset.testid ?? "",
        inline: el.getAttribute("style")?.slice(0, 160) ?? "",
        rect: [Math.round(rect.x), Math.round(rect.y), Math.round(rect.width), Math.round(rect.height)],
        border,
        borderColor: s.borderTopColor,
        radius: s.borderRadius,
        bg,
        shadow: s.boxShadow === "none" ? "" : s.boxShadow.slice(0, 120),
        font: `${s.fontSize}/${s.lineHeight}`,
      });
    }
    return out;
  });
}

test("look variants: today and each look on the same three screens", async () => {
  test.skip(!SHOTS, "set LOOK_VARIANTS_SHOTS=<dir> to render the looks");
  test.skip(process.platform !== "linux", "rendered on the Linux virtual display");
  test.setTimeout(600_000);
  const dir = SHOTS!;
  await mkdir(dir, { recursive: true });
  const fixture = await prepare();
  let app: ElectronApplication | null = null;
  try {
    app = await electron.launch({ args: ["."], env: fixture.env });
    const page = await app.firstWindow();
    await page.waitForLoadState("domcontentloaded");
    await app.evaluate(({ BrowserWindow }, size) => {
      const win = BrowserWindow.getAllWindows()[0];
      win?.setContentSize(size.width, size.height);
    }, { width: WIDTH, height: HEIGHT });
    await expect.poll(() => page.evaluate(() => [window.innerWidth, window.innerHeight])).toEqual([WIDTH, HEIGHT]);
    await expect(page.locator('[data-workspace-id="wt-billing"]')).toBeVisible({ timeout: 30_000 });

    // The agent pane: the worktree's terminal runs the stand-in Claude Code.
    await page.getByRole("tab", { name: /terminals/i }).first().evaluate((tab) => (tab as HTMLElement).click());
    const pane = page.locator("[data-terminal-pane-id]:visible").first();
    await expect(pane).toBeVisible({ timeout: 30_000 });
    const input = pane.locator(".xterm-helper-textarea");
    await expect(async () => {
      await input.focus();
      await expect(input).toBeFocused({ timeout: 1_000 });
    }).toPass({ timeout: 10_000 });
    await input.pressSequentially(`"${process.execPath}" "${fixture.claude}"`, { delay: 2 });
    await input.press("Enter");
    await expect(page.locator('[data-workspace-id="wt-billing"]').getByTestId("worktree-agent-line")).toHaveAttribute("data-state", "working", {
      timeout: 20_000,
    });
    await expect(page.locator('[data-workspace-id="wt-login"]').getByTestId("workspace-pull-request")).toHaveAttribute("data-checks", /.+/, {
      timeout: 20_000,
    });
    await page.waitForTimeout(1500);

    if (process.env.LOOK_VARIANTS_DUMP) await writeFile(join(dir, "boxes.json"), JSON.stringify(await boxes(page), null, 1));

    const contrast: Record<string, Record<string, number[]>> = {};
    for (const look of LOOKS) {
      await setLook(page, look);
      contrast[look] = await tokens(page);
      await page.mouse.move(WIDTH / 2, 6);
      await page.waitForTimeout(300);
      await page.screenshot({ path: join(dir, `${look}-1-main.png`) });

      await page.getByTitle("Settings").first().click({ force: true });
      const settings = page.getByRole("dialog", { name: "Settings" });
      await expect(settings).toBeVisible();
      await settings.locator(".st-nav").getByText("Appearance", { exact: true }).first().click();
      await page.waitForTimeout(600);
      await page.screenshot({ path: join(dir, `${look}-2-settings.png`) });
      await page.keyboard.press("Escape");
      await expect(settings).toHaveCount(0);

      await page.locator("body").click({ position: { x: WIDTH / 2, y: 2 } }).catch(() => undefined);
      await page.keyboard.press("Control+Shift+H");
      const picker = page.getByTestId("session-picker");
      await expect(picker).toBeVisible({ timeout: 15_000 });
      await expect(picker.locator("[data-session-row]").first()).toBeVisible({ timeout: 30_000 });
      await page.keyboard.press("ArrowDown");
      await page.waitForTimeout(800);
      await page.screenshot({ path: join(dir, `${look}-3-picker.png`) });
      await page.keyboard.press("Escape");
      await expect(picker).toHaveCount(0);
    }
    await writeFile(join(dir, "tokens.json"), JSON.stringify(contrast, null, 2));
  } finally {
    await app?.close().catch(() => undefined);
    await rm(fixture.root, { recursive: true, force: true }).catch(() => undefined);
  }
});

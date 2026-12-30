import { expect, test, type Page } from "@playwright/test";
import { _electron as electron, type ElectronApplication } from "playwright";
import { chmod, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { git, prepare, roomy, setRailWidth, shots, tab, type Fixture } from "./source-control-fixture";

// Source Control's tree (DESIGN.md, "Source Control"): main on the left, open
// branches with their agent and pull request, merged ones as loops, HEAD marked
// and the commits Pull brings hollow. Real git, a scripted `gh` and a stand-in
// for Claude Code that stays at work. SOURCE_CONTROL_SHOTS=<dir> saves the
// panel at 257, 320 and 420 px in a dark and a light theme.

const FAKE_CLAUDE = String.raw`#!/usr/bin/env node
const fs = require("node:fs");
const out = (text) => process.stdout.write(text);
for (const name of ["orders.ts", "page.ts", "list.ts"]) fs.writeFileSync(name, "export const " + name[0] + " = 1;\n");
out("Claude Code v2.1.300\r\n> ");
out("\x1b]7501;app=claude:state=idle\x07");
process.stdin.setRawMode(true);
process.stdin.resume();
setInterval(() => out("\x1b]7501;app=claude:state=working\x07"), 1000);
process.stdin.on("data", (data) => { if (data.includes("\x03")) process.exit(0); });
setTimeout(() => process.exit(0), 170000);
`;

function pullRequest(number: number, title: string, branch: string, head: string, conclusion: "FAILURE" | "SUCCESS") {
  return {
    number, title, url: `https://github.com/acme/widgets/pull/${number}`, state: "OPEN", isDraft: false,
    baseRefName: "main", headRefName: branch, isCrossRepository: false, updatedAt: "2026-11-15T10:00:00Z",
    reviewDecision: "APPROVED", mergeStateStatus: conclusion === "SUCCESS" ? "CLEAN" : "BLOCKED", headRefOid: head,
    statusCheckRollup: [{ __typename: "CheckRun", name: "build", workflowName: "CI", status: "COMPLETED", conclusion, detailsUrl: "https://github.com/acme/widgets/actions/runs/1/job/1" }],
  };
}

async function history(fixture: Fixture): Promise<void> {
  const { repo, env, root } = fixture;
  let minute = 0;
  const run = (cwd: string, ...args: string[]) => {
    // Apart in time, so git lists them in the order they were made.
    const at = new Date(Date.now() - (300 - minute) * 60_000).toISOString();
    return git(cwd, args, { ...env, GIT_AUTHOR_DATE: at, GIT_COMMITTER_DATE: at });
  };
  const commit = async (cwd: string, file: string, text: string, message: string) => {
    minute += 10;
    await writeFile(join(cwd, file), text);
    run(cwd, "add", "-A");
    run(cwd, "commit", "-q", "-m", message);
    return git(cwd, ["rev-parse", "HEAD"], env);
  };
  await commit(repo, "search.ts", "export const search = 1;\n", "Speed up the search");
  run(repo, "checkout", "-q", "-b", "photos");
  await commit(repo, "photos.ts", "export const photos = 1;\n", "Load photos on scroll");
  await commit(repo, "photos.ts", "export const photos = 2;\n", "Show a grey box while loading");
  run(repo, "checkout", "-q", "main");
  minute += 10;
  run(repo, "merge", "-q", "--no-ff", "-m", "Load product photos later", "photos");
  run(repo, "branch", "-q", "-D", "photos");
  await commit(repo, "cart.ts", "export const cart = 1;\n", "Keep the cart after sign in\n\nThe cart is read again after the sign in.\n\nCo-Authored-By: Claude Opus <noreply@example.invalid>");
  // A pull request nobody has checked out here.
  run(repo, "checkout", "-q", "-b", "cart-tax");
  await commit(repo, "tax.ts", "export const tax = 1;\n", "Read the tax of each country");
  const tax = await commit(repo, "tax.ts", "export const tax = 2;\nexport const rate = 3;\n", "Show the tax");
  run(repo, "update-ref", "refs/remotes/origin/cart-tax", tax);
  run(repo, "checkout", "-q", "main");
  run(repo, "branch", "-q", "-D", "cart-tax");
  // One in a worktree of its own, with a failed check.
  const tree = join(root, "trees", "mail");
  run(repo, "worktree", "add", "-q", "-b", "email-receipt", tree);
  const mail = await commit(tree, "receipt.ts", "export const receipt = 1;\n", "Send a receipt");
  run(repo, "update-ref", "refs/remotes/origin/email-receipt", mail);
  // Two commits on the remote this checkout does not have yet.
  run(repo, "checkout", "-q", "-b", "incoming");
  await commit(repo, "date.ts", "export const date = 1;\n", "Use one date format");
  const next = await commit(repo, "total.ts", "export const total = 1;\n", "Fix rounding in the total");
  run(repo, "update-ref", "refs/remotes/origin/main", next);
  run(repo, "checkout", "-q", "main");
  run(repo, "branch", "-q", "-D", "incoming");
  await writeFile(join(repo, "src", "theme.ts"), "export const theme = 3;\n");
  await writeFile(join(repo, "notes.md"), "my own notes\n");
  await writeFile(
    join(root, "pulls.json"),
    JSON.stringify([
      pullRequest(43, "Show the tax on the cart", "cart-tax", tax, "SUCCESS"),
      pullRequest(42, "Send a receipt by email", "email-receipt", mail, "FAILURE"),
    ]),
  );
  const home = env.CODARA_HOME_DIR;
  const state = JSON.parse(await readFile(join(home, "spark-state.json"), "utf8")) as { workspaces: object[] };
  state.workspaces.push({
    id: "wt-mail", name: "widgets · email-receipt", cwd: tree, color: "#2AA298", workers: [],
    copyBranch: { repoCwd: repo, branch: "email-receipt", baseBranch: "main", city: "wt-mail", mode: "fork", createdAt: new Date(Date.now() - 60_000).toISOString() },
  });
  await writeFile(join(home, "spark-state.json"), JSON.stringify(state));
  const claude = join(root, "bin", "claude");
  await writeFile(claude, FAKE_CLAUDE);
  await chmod(claude, 0o755);
}

const tip = (page: Page, branch: string) => page.locator(`[data-testid="source-lane"][data-lane-branch="${branch}"]`);
const commitRow = (page: Page, subject: string) => page.getByTestId("commit-row").filter({ hasText: subject });

test("the tree shows what each branch is doing and what Pull brings", async () => {
  test.skip(process.platform === "win32", "the fake gh is a POSIX script");
  test.setTimeout(240_000);
  const fixture = await prepare();
  await history(fixture);
  const dir = process.env.SOURCE_CONTROL_SHOTS;
  if (dir) await mkdir(dir, { recursive: true });
  // The stand-in is found and watched through the real shell integration.
  const { SPARK_NO_SHELL_INTEGRATION: _off, ...env } = fixture.env;
  let app: ElectronApplication | null = null;
  try {
    app = await electron.launch({ args: [".", ...(dir ? ["--force-device-scale-factor=2"] : [])], env });
    const page = await app.firstWindow();
    // Lanes are read only for a visible document; the window stays off screen.
    await page.addInitScript(() => {
      Object.defineProperty(document, "hidden", { value: false });
      Object.defineProperty(document, "visibilityState", { value: "visible" });
    });
    await page.reload();
    await page.waitForLoadState("domcontentloaded");
    const tree = page.getByTestId("source-tree");
    await expect(tree).toBeVisible({ timeout: 45_000 });
    await roomy(app, page);

    await test.step("three views, with what waits on GitHub counted", async () => {
      await expect(tab(page, "Tree")).toHaveAttribute("aria-selected", "true");
      await expect(page.getByRole("tab", { name: "Pull requests, 2" })).toBeVisible({ timeout: 30_000 });
      await expect(page.getByRole("tab", { name: "Issues, 2" })).toBeVisible();
    });

    await test.step("an open branch says its state, and what can be done is inside", async () => {
      await expect(tip(page, "email-receipt")).toContainText("Send a receipt by email");
      await expect(tip(page, "email-receipt")).toContainText("A check failed");
      await expect(tip(page, "email-receipt").getByRole("button")).toHaveCount(1);
      await expect(tip(page, "cart-tax")).toContainText("Ready to merge");
      const row = tip(page, "cart-tax").getByRole("button");
      await expect(row).toHaveAttribute("aria-expanded", "false");
      await row.focus();
      await page.keyboard.press("Enter");
      await expect(row).toHaveAttribute("aria-expanded", "true");
      await expect(page.getByTestId("source-lane-detail").getByRole("button", { name: "Merge into main" })).toBeVisible();
      await page.keyboard.press("Enter");
    });

    await test.step("HEAD is marked, and what Pull brings is above it", async () => {
      const here = tree.locator("[data-here]");
      await expect(here).toHaveCount(1);
      await expect(here).toContainText("Keep the cart after sign in");
      await expect(tree.locator("[data-hollow]")).toHaveCount(2);
      await expect(page.getByTestId("pull-button")).toHaveText("Pull 2 new changes");
      await expect(commitRow(page, "Load photos on scroll")).toBeVisible();
    });

    await test.step("an agent at work gets its own row", async () => {
      await page.evaluate(() =>
        window.spark.review.startAgent({ workspace: "ws-widgets", brief: "Make the order list faster", runtime: "claude", worktree: { base: "main", purpose: "Make the order list faster" } }));
      const working = tree.locator('[data-testid="source-lane"][data-tone="work"]');
      await expect(working).toContainText("Working, 3 files so far", { timeout: 60_000 });
      await expect(working).toContainText("Claude");
    });

    for (const width of dir ? [257, 420, 320] : [320]) {
      await setRailWidth(page, width);
      await page.mouse.move(1000, 400);
      await shots(page, `tree-${width}`);
      await tab(page, "Pull requests").click();
      await shots(page, `pull-requests-${width}`);
      await tab(page, "Issues").click();
      await shots(page, `issues-${width}`);
      await tab(page, "Tree").click();
    }

    await test.step("a commit unfolds its files, and a file its lines", async () => {
      await commitRow(page, "Keep the cart after sign in").click();
      const files = page.getByTestId("commit-files");
      await expect(files).toContainText("The cart is read again after the sign in.");
      await expect(files).not.toContainText("Co-Authored-By");
      await expect(files).toContainText("Claude for Codara E2E");
      await files.locator('[data-testid="commit-file"][data-path="cart.ts"]').click();
      await expect(files.getByTestId("file-lines")).toContainText("export const cart = 1;");
      // The lines follow the rows a detail pushed down.
      await expect.poll(() => page.evaluate(() => {
        const row = Array.from(document.querySelectorAll<HTMLElement>("[data-tree-row]")).pop()!;
        const dot = Array.from(document.querySelectorAll<SVGCircleElement>(".tree-graph circle")).pop()!;
        const a = row.getBoundingClientRect(), b = dot.getBoundingClientRect();
        return Math.abs(a.top + 13 - (b.top + b.height / 2)) < 1.5;
      })).toBe(true);
      await shots(page, "commit-open");
      await commitRow(page, "Keep the cart after sign in").click();
    });

    await test.step("a branch in a worktree unfolds everything it changed", async () => {
      await tip(page, "email-receipt").getByTestId("source-lane-row").click();
      const detail = page.getByTestId("source-lane-detail");
      await detail.locator('[data-path="receipt.ts"]').click();
      await expect(detail.getByTestId("file-lines")).toContainText("export const receipt = 1;");
      await expect(detail.getByRole("button", { name: "Ask an agent to fix it" })).toBeVisible();
      await shots(page, "branch-open");
      await tip(page, "email-receipt").getByTestId("source-lane-row").click();
    });

    await test.step("work not saved yet is the first row, and discarding asks first", async () => {
      const changes = page.getByTestId("source-changes");
      await expect(changes).toContainText("2 files not saved yet");
      expect(await tree.locator("[data-tree-row]").first().getAttribute("data-tree-row")).toBe("changes");
      await changes.getByRole("button").click();
      const detail = page.getByTestId("source-changes-detail");
      await expect(detail.getByRole("button", { name: "Ask an agent to commit" })).toBeVisible();
      await detail.locator('[data-testid="change-row"][data-path="notes.md"]').hover();
      await shots(page, "changes-open");
      await detail.getByRole("button", { name: "Commit by hand" }).click();
      await expect(detail.getByRole("textbox", { name: "Commit message" })).toBeFocused();
      await shots(page, "commit-by-hand");
      await changes.getByRole("button").click();
    });

    await test.step("the menu keeps the rest, without titles", async () => {
      await page.getByRole("button", { name: "More", exact: true }).click();
      const menu = page.getByRole("menu", { name: "More" });
      await expect(menu.getByRole("menuitem")).toHaveText(["Fetch", "Pull", "Push", "Commit by hand", "Stashes", "New agent"]);
      if (dir) await page.screenshot({ path: join(dir, "menu.png") });
      await page.keyboard.press("Escape");
      await expect(menu).toHaveCount(0);
    });

    await test.step("with reduced motion nothing pulses", async () => {
      await page.emulateMedia({ reducedMotion: "reduce" });
      const still = await page.locator(".tree-graph [data-live]").first().evaluate((node) => {
        const style = getComputedStyle(node);
        return style.animationName === "none" || parseFloat(style.animationDuration) < 0.01;
      });
      expect(still).toBe(true);
    });
  } finally {
    await app?.close().catch(() => undefined);
    await rm(fixture.root, { recursive: true, force: true }).catch(() => undefined);
  }
});

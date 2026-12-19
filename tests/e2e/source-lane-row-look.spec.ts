import { expect, test, type Page } from "@playwright/test";
import { _electron as electron, type ElectronApplication } from "playwright";
import { execFileSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";

// A Source Control lane's row (DESIGN.md, "Source Control"): this checkout's
// tint, the focus outline and the hover band are one shape, at the panel's
// narrowest and default widths, with a long count at the right edge, in one
// dark and one light theme. ROW_SHOTS=<dir> (and ROW_THEME=<theme id> for one
// theme, ROW_SET=<name>) also saves the lanes in each state at 4x.

const lines = (count: number, word: string) => Array.from({ length: count }, (_, index) => `${word}${index}`).join("\n") + "\n";

async function prepare(theme: string) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "codara-lane-row-")));
  const home = join(root, "codara-home");
  const userHome = join(root, "user-home");
  const binDir = join(root, "bin");
  const repo = join(root, "projects", "orbit");
  const own = join(root, "trees", "price-history");
  const other = join(root, "trees", "chart-labels");
  const dump = join(root, "trees", "raw-dump");
  await Promise.all([home, userHome, binDir, repo, join(root, "trees")].map((dir) => mkdir(dir, { recursive: true })));
  const gitConfig = join(root, "gitconfig");
  await writeFile(gitConfig, "[user]\n\tname = Codara E2E\n\temail = e2e@example.invalid\n");
  const base: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) if (value !== undefined) base[key] = value;
  delete base.ELECTRON_RUN_AS_NODE;
  delete base.ELECTRON_RENDERER_URL;
  const gitEnv = { ...base, GIT_CONFIG_GLOBAL: gitConfig, GIT_CONFIG_NOSYSTEM: "1" };
  const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", env: gitEnv });

  execFileSync("git", ["init", "-q", "-b", "main", repo], { env: gitEnv });
  await mkdir(join(repo, "src"));
  await writeFile(join(repo, "src", "old-prices.ts"), lines(797, "row"));
  await writeFile(join(repo, "src", "chart.ts"), lines(40, "chart"));
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "initial");
  git(repo, "update-ref", "refs/remotes/origin/main", "main");

  // This checkout: a long count, +783,968 −797, all of it code.
  git(repo, "worktree", "add", "-q", "-b", "feat/price-history", own);
  await mkdir(join(own, "data"));
  await writeFile(join(own, "data", "prices.json"), lines(783_968, ""));
  git(own, "rm", "-q", join("src", "old-prices.ts"));
  git(own, "add", "-A");
  git(own, "commit", "-q", "-m", "price history");

  git(repo, "worktree", "add", "-q", "-b", "fix/chart-labels", other);
  await writeFile(join(other, "src", "chart.ts"), lines(52, "chart"));
  git(other, "commit", "-q", "-am", "labels");

  // Only an untracked file too big to read: the row still says there is something, "+0+".
  git(repo, "worktree", "add", "-q", "-b", "chore/raw-dump", dump);
  // A change of its own, so the branch does not read as merged; a binary file counts no lines.
  await writeFile(join(dump, "logo.png"), Buffer.from([137, 80, 78, 71, 0, 1, 2, 3]));
  git(dump, "add", "logo.png");
  git(dump, "commit", "-q", "-m", "logo");
  await writeFile(join(dump, "dump.json"), lines(40_000, "dump-row-"));

  const gh = join(binDir, "gh");
  await writeFile(gh, `#!/bin/sh\n[ "$1" = "--version" ] && { echo "gh version 2.102.1 (2026-10-20)"; exit 0; }\necho "offline" >&2\nexit 1\n`);
  await chmod(gh, 0o755);
  const shell = join(binDir, "bash");
  await writeFile(shell, `#!/bin/sh\nexport PATH='${binDir}':"$PATH"\nexec /bin/bash --noprofile --norc "$@"\n`);
  await chmod(shell, 0o755);

  const copy = (branch: string, city: string) => ({ repoCwd: repo, branch, baseBranch: "origin/main", city, mode: "fork", createdAt: new Date(Date.now() - 60_000).toISOString() });
  await writeFile(
    join(home, "spark-state.json"),
    JSON.stringify({
      activeWorkspaceId: "wt-own",
      workspaces: [
        { id: "ws-orbit", name: "orbit", cwd: repo, color: "#E8B45A", workers: [] },
        { id: "wt-own", name: "orbit · feat/price-history", cwd: own, color: "#E8B45A", workers: [], copyBranch: copy("feat/price-history", "wt-own") },
        { id: "wt-other", name: "orbit · fix/chart-labels", cwd: other, color: "#E8B45A", workers: [], copyBranch: copy("fix/chart-labels", "wt-other") },
        { id: "wt-dump", name: "orbit · chore/raw-dump", cwd: dump, color: "#E8B45A", workers: [], copyBranch: copy("chore/raw-dump", "wt-dump") },
      ],
    }),
  );
  await writeFile(join(home, "spark-preferences.json"), JSON.stringify({ gitAutoFetchEnabled: false, theme }));
  return {
    root,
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
      SPARK_NO_SHELL_INTEGRATION: "1",
      SPARK_ALLOW_MULTI: "1",
      CODARA_CHROME_LINK: "0",
    },
  };
}

interface Painted {
  left: number;
  top: number;
  right: number;
  bottom: number;
  radii: string;
}

// The box and corners of what paints a lane row: the row's own background or
// shadow, and its ::after tint. Rectangles in CSS pixels; radii as computed.
async function paint(page: Page, branch: string) {
  return page.evaluate((branch) => {
    const row = document.querySelector<HTMLElement>(`[data-testid="source-lane"][data-lane-branch="${branch}"] .lane-row`)!;
    const r = row.getBoundingClientRect();
    const style = getComputedStyle(row);
    const after = getComputedStyle(row, "::after");
    const radii = (s: CSSStyleDeclaration) =>
      [s.borderTopLeftRadius, s.borderTopRightRadius, s.borderBottomRightRadius, s.borderBottomLeftRadius].join(" ");
    const px = (value: string) => Number.parseFloat(value) || 0;
    const tint =
      after.content !== "none" && after.backgroundColor !== "rgba(0, 0, 0, 0)"
        ? {
            left: r.left + px(after.left),
            top: r.top + px(after.top),
            right: r.right - px(after.right),
            bottom: r.bottom - px(after.bottom),
            radii: radii(after),
            ring: after.boxShadow,
            image: after.backgroundImage,
          }
        : null;
    return {
      row: { left: r.left, top: r.top, right: r.right, bottom: r.bottom, radii: radii(style), ring: style.boxShadow, fill: style.backgroundColor },
      tint,
      focusVisible: row.matches(":focus-visible"),
      // The size laid over the row, and the panel that could clip it.
      size: (() => {
        const size = row.parentElement?.querySelector<HTMLElement>('[data-testid="source-lane-size"]')?.getBoundingClientRect();
        return size ? { left: size.left, right: size.right } : null;
      })(),
    };
  }, branch);
}

/** `inner` is `outer` brought in by `by` on every side. */
const insetBy = (outer: Painted, inner: Painted, by: number) =>
  [inner.left - outer.left, inner.top - outer.top, outer.right - inner.right, outer.bottom - inner.bottom].every((gap) => Math.abs(gap - by) < 0.5);

// The panel is the list plus its resize handle; the handle is dragged, as a user would.
async function setRailWidth(page: Page, width: number) {
  const listWidth = () =>
    page.evaluate(() => {
      const panel = document.querySelector<HTMLElement>("[data-responsive-panel=left]")!;
      const handle = panel.querySelector<HTMLElement>('[aria-label="Resize the workspaces panel"]')!;
      return Math.round(panel.getBoundingClientRect().width - handle.getBoundingClientRect().width);
    });
  const box = (await page.getByRole("separator", { name: "Resize the workspaces panel" }).boundingBox())!;
  const x = box.x + box.width / 2;
  const y = box.y + box.height / 2;
  const delta = width - (await listWidth());
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + delta, y, { steps: 6 });
  await page.mouse.up();
  await expect.poll(listWidth, { timeout: 10_000 }).toBe(width);
}

for (const theme of process.env.ROW_THEME ? [process.env.ROW_THEME] : ["graphite", "codara-daylight"])
test(`${theme}: this checkout's tint, the focus outline and the hover band are one shape`, async () => {
  test.skip(process.platform === "win32", "the fake gh is a POSIX script");
  test.setTimeout(240_000);
  const set = process.env.ROW_SET ?? "after";
  const dir = process.env.ROW_SHOTS;
  if (dir) await mkdir(dir, { recursive: true });
  const fixture = await prepare(theme);
  let app: ElectronApplication | null = null;
  try {
    app = await electron.launch({ args: [".", ...(dir ? ["--force-device-scale-factor=2"] : [])], env: fixture.env });
    const page = await app.firstWindow();
    await page.waitForLoadState("domcontentloaded");
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setContentSize(1400, 900));
    const cdp = dir ? await page.context().newCDPSession(page) : null;

    for (const width of [196, 240]) {
      await setRailWidth(page, width);
      await page.locator("#source-control-tab-agents").click({ timeout: 45_000 });
      const lanes = page.getByTestId("source-lanes");
      const own = page.locator('[data-testid="source-lane"][data-own]');
      const ownRow = own.locator(".lane-row");
      await expect(own.getByTestId("source-lane-size")).toHaveText("+783,968−797*", { timeout: 60_000 });
      await expect(own.locator(".lane-tag")).toHaveText("this checkout");
      const first = lanes.locator(".lane:has(~ .lane)").first();
      const divider = await first.evaluate(row => {
        const surface = row.hasAttribute("data-own") ? row.querySelector(".lane-head")! : row;
        return getComputedStyle(surface, "::before").boxShadow;
      });
      expect(divider).toContain("inset");
      await expect(page.locator('[data-testid="source-lane"][data-lane-branch="chore/raw-dump"]').getByTestId("source-lane-size")).toHaveText("+0+*");
      await page.evaluate(() => {
        for (const token of ["--motion-fast", "--motion"]) document.documentElement.style.setProperty(token, "0s");
      });
      await page.mouse.move(1000, 400);

      // A window drawn in the background repaints a hover only when something
      // else draws, so each capture pins the computed fill (look-soft-depth.spec.ts).
      const shot = async (name: string) => {
        if (!dir || !cdp) return;
        await page.evaluate(() => {
          for (const el of Array.from(document.querySelectorAll<HTMLElement>(":hover"))) {
            const fill = getComputedStyle(el).backgroundColor;
            if (fill !== "rgba(0, 0, 0, 0)") {
              el.dataset.pinnedFill = el.style.backgroundColor;
              el.style.backgroundColor = fill;
            }
          }
        });
        await page.waitForTimeout(150);
        const box = (await lanes.boundingBox())!;
        const panel = await page.evaluate(() => document.querySelector<HTMLElement>('[data-responsive-panel="left"]')!.getBoundingClientRect().right);
        const clip = { x: Math.max(0, box.x - 2), y: Math.max(0, box.y - 6), width: Math.ceil(panel - box.x + 6), height: Math.ceil(Math.min(box.height, 250) + 12), scale: 2 };
        const { data } = await cdp.send("Page.captureScreenshot", { format: "png", clip });
        await writeFile(join(dir, `${set}-${theme}-${width}-${name}.png`), Buffer.from(data, "base64"));
        await page.evaluate(() => {
          for (const el of Array.from(document.querySelectorAll<HTMLElement>("[data-pinned-fill]"))) {
            el.style.backgroundColor = el.dataset.pinnedFill ?? "";
            delete el.dataset.pinnedFill;
          }
        });
      };

      await shot("rest");

      await test.step(`${width}px: the outline on this checkout's row is the tint's own shape`, async () => {
        await ownRow.focus();
        // Focus from the keyboard, so the row matches :focus-visible.
        await page.keyboard.press("Shift+Tab");
        await page.keyboard.press("Tab");
        const painted = await paint(page, "feat/price-history");
        expect.soft(painted.focusVisible).toBe(true);
        expect.soft(painted.tint).not.toBeNull();
        // The tint draws the ring, so it has the tint's box and corners; the
        // button's square box around it draws none.
        expect.soft(painted.row.ring, `the button draws no ring: ${JSON.stringify(painted)}`).toBe("none");
        expect.soft(painted.tint!.ring, "the tint draws the ring").not.toBe("none");
        expect.soft(insetBy(painted.row, painted.tint!, 2), JSON.stringify(painted)).toBe(true);
        // The count stays inside the tint, so the outline never runs into it.
        expect.soft(painted.size!.right).toBeLessThanOrEqual(painted.tint!.right + 0.5);
        await shot("focus");
      });

      await test.step(`${width}px: hovering this checkout's row fills the tint's shape`, async () => {
        await ownRow.blur();
        const rest = await paint(page, "feat/price-history");
        await ownRow.hover();
        const painted = await paint(page, "feat/price-history");
        expect.soft(painted.row.fill, "the hover band is not a second box around the tint").toBe("rgba(0, 0, 0, 0)");
        expect.soft(painted.tint?.image, "the tint shows the hover").not.toBe(rest.tint?.image);
        await shot("hover");
        await page.mouse.down();
        const pressed = await paint(page, "feat/price-history");
        expect.soft(pressed.row.fill, "nor is the press").toBe("rgba(0, 0, 0, 0)");
        expect.soft(pressed.tint?.image, "the tint shows the press").not.toBe(painted.tint?.image);
        // Released off the row, so it does not fold.
        await page.mouse.move(1000, 400);
        await page.mouse.up();
        await ownRow.focus();
        await page.keyboard.press("Shift+Tab");
        await page.keyboard.press("Tab");
        await ownRow.hover();
        await shot("hover-focus");
      });

      await test.step(`${width}px: another lane's outline and hover band share its box`, async () => {
        const other = page.locator('[data-testid="source-lane"][data-lane-branch="fix/chart-labels"] .lane-row');
        await page.mouse.move(1000, 400);
        await other.focus();
        await page.keyboard.press("Shift+Tab");
        await page.keyboard.press("Tab");
        await expect(other).toBeFocused();
        await other.hover();
        const painted = await paint(page, "fix/chart-labels");
        expect.soft(painted.tint).toBeNull();
        expect.soft(painted.row.ring).not.toBe("none");
        await shot("other-hover-focus");
        await page.mouse.move(1000, 400);
        await other.blur();
      });

      await test.step(`${width}px: the split says what the number counts`, async () => {
        await own.getByTestId("source-lane-size").hover();
        const box = page.getByTestId("source-lane-size-box");
        await expect(box).toContainText("Lines changed on this branch since it left origin/main, plus uncommitted changes. The row shows Code.");
        // Placed after it is measured: hidden until then.
        await expect(box).toBeVisible();
        if (dir && cdp) {
          // A background window paints the placed box only on its next frame.
          await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
          await page.waitForTimeout(300);
          const lanesBox = (await lanes.boundingBox())!;
          const sizeBox = (await box.boundingBox())!;
          const top = Math.min(lanesBox.y + 120, sizeBox.y) - 60;
          const right = Math.max(lanesBox.x + lanesBox.width, sizeBox.x + sizeBox.width) + 6;
          const { data } = await cdp.send("Page.captureScreenshot", {
            format: "png",
            clip: { x: Math.max(0, lanesBox.x - 2), y: top, width: right - lanesBox.x + 2, height: sizeBox.y + sizeBox.height + 8 - top, scale: 2 },
          });
          await writeFile(join(dir, `${set}-${theme}-${width}-split.png`), Buffer.from(data, "base64"));
        }
        await page.mouse.move(1000, 400);
      });
    }
  } finally {
    await app?.close().catch(() => undefined);
    await rm(fixture.root, { recursive: true, force: true }).catch(() => undefined);
  }
});

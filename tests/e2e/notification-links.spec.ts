import { test, expect, type Locator, type Page } from "@playwright/test";
import { _electron as electron, type ElectronApplication } from "playwright";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

const { rpcRaw } = require("../../cli/lib/rpc.cjs");

// A notification about something on the web (a pull request, a push, a CI
// run) keeps a shortcut to the saved browser. A plain press shows the link
// menu (Codara browser, default browser, copy), Ctrl or Cmd+press opens it
// where Settings says links open, and with the link menu off a plain press
// opens it at once. A row without a link still goes to its pane or
// workspace. The pages come from a local server, the default browser and
// the clipboard are stubbed in main, and the Codara home is a throwaway, so
// nothing here touches the network, a real browser or the real clipboard.

const MINUTE = 60_000;
const WORKSPACES = [
  { id: "ws-api", name: "atlas-api", color: "#42D6C7" },
  { id: "ws-web", name: "orbit-web", color: "#78A8FF" },
];
const MODIFIER = process.platform === "darwin" ? "Meta" : "Control";

type Entry = Record<string, unknown> & { id: string };

function entry(id: string, minutesAgo: number, fields: Record<string, unknown>): Entry {
  return {
    id,
    tone: "success",
    soundKind: "done",
    read: false,
    body: "",
    createdAt: new Date(Date.now() - minutesAgo * MINUTE).toISOString(),
    ...fields,
  };
}

// `base` is the origin the links point at: the local server in the behaviour
// test, an invented GitHub address in the pictures.
function rows(base: string): Entry[] {
  return [
    entry("pr-42", 2, {
      kind: "git.pull-request",
      sourceKey: "github-pr:acme/atlas-api#42",
      title: "dana opened PR #42 in atlas-api",
      workspaceName: "atlas-api",
      body: "Retry webhook deliveries with backoff",
      target: { type: "workspace", workspaceId: "ws-api", panel: "git" },
      url: `${base}/acme/atlas-api/pull/42`,
    }),
    entry("pr-41", 4, {
      kind: "git.pull-request",
      sourceKey: "github-pr:acme/atlas-api#41",
      title: "lee opened PR #41 in atlas-api",
      workspaceName: "atlas-api",
      body: "Cache the session lookup",
      target: { type: "workspace", workspaceId: "ws-api", panel: "git" },
      url: `${base}/acme/atlas-api/pull/41`,
    }),
    entry("ci-40", 6, {
      kind: "git.ci-failed",
      sourceKey: "github-ci:acme/atlas-api#40",
      tone: "danger",
      soundKind: "failed",
      title: "CI failed on pull request #40",
      workspaceName: "atlas-api",
      body: "unit, lint · Split the billing worker",
      target: { type: "workspace", workspaceId: "ws-api", panel: "git" },
      url: `${base}/acme/atlas-api/pull/40/checks`,
    }),
    entry("done-1", 9, {
      kind: "terminal.agent.done",
      sourceKey: "pane:pane-api-agent",
      title: "Claude Code finished · agent",
      workspaceName: "atlas-api",
      body: "Refactored the session middleware",
      target: { type: "terminal", workspaceId: "ws-api", tabId: "term-api-agent", paneId: "pane-api-agent" },
    }),
    entry("push-1", 12, {
      kind: "git.teammate-push",
      sourceKey: "github-push:acme/orbit-web",
      title: "release-bot pushed to orbit-web",
      workspaceName: "orbit-web",
      body: "2 commits to main · Bump the icon set",
      target: { type: "workspace", workspaceId: "ws-web", panel: "git" },
      url: `${base}/acme/orbit-web/compare/1111111...2222222`,
    }),
    // A link that is not a web page is never offered or opened.
    entry("pr-bad", 15, {
      kind: "git.pull-request",
      sourceKey: "github-pr:acme/orbit-web#7",
      title: "sam opened PR #7 in orbit-web",
      workspaceName: "orbit-web",
      body: "Odd link",
      target: { type: "workspace", workspaceId: "ws-web", panel: "git" },
      url: "javascript:alert(1)",
    }),
  ];
}

function page(title: string): string {
  return `<!doctype html><title>${title}</title><body>${title}</body>`;
}

const PAGES: Record<string, string> = {
  "/acme/atlas-api/pull/42": page("Pull request 42"),
  "/acme/atlas-api/pull/41": page("Pull request 41"),
  "/acme/atlas-api/pull/40/checks": page("Checks of 40"),
  "/acme/orbit-web/compare/1111111...2222222": page("Compare"),
};

function terminalTab(id: string, title: string, paneId: string, cwd: string) {
  return { id, kind: "terminal", title, activePaneId: paneId, root: { kind: "leaf", paneId, cwd } };
}

interface Launched {
  app: ElectronApplication;
  page: Page;
  root: string;
  home: string;
}

async function launch(
  entries: Entry[],
  opts: { theme?: string; args?: string[]; size?: { width: number; height: number } } = {},
): Promise<Launched> {
  const root = await mkdtemp(join(tmpdir(), "codara-nlinks-"));
  const home = join(root, "codara-home");
  const userHome = join(root, "user-home");
  await mkdir(home, { recursive: true });
  await mkdir(userHome, { recursive: true });
  const workspaces = [];
  for (const ws of WORKSPACES) {
    const cwd = join(root, "projects", ws.name);
    await mkdir(cwd, { recursive: true });
    workspaces.push({ ...ws, cwd, workers: [] });
  }
  await writeFile(join(home, "spark-state.json"), JSON.stringify({ workspaces, activeWorkspaceId: "ws-api" }), "utf8");
  await writeFile(join(home, "notifications.json"), JSON.stringify(entries), "utf8");
  await writeFile(
    join(home, "spark-preferences.json"),
    JSON.stringify({ gitAutoFetchEnabled: false, ...(opts.theme ? { theme: opts.theme } : {}) }),
    "utf8",
  );
  const cwd = join(root, "projects");
  const layouts = {
    "ws-api": {
      v: 6,
      activeId: "term-api-home",
      tabs: [
        terminalTab("term-api-home", "shell", "pane-api-home", cwd),
        terminalTab("term-api-agent", "agent", "pane-api-agent", cwd),
      ],
    },
    "ws-web": { v: 6, activeId: "term-web-home", tabs: [terminalTab("term-web-home", "shell", "pane-web-home", cwd)] },
  };
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) if (value !== undefined) env[key] = value;
  const app = await electron.launch({
    args: [".", ...(opts.args ?? [])],
    env: {
      ...env,
      HOME: userHome,
      CODARA_HOME_DIR: home,
      SPARK_HOME_DIR: home,
      SPARK_USER_DATA_DIR: home,
      SPARK_SKIP_LEGACY_MIGRATION: "1",
      SPARK_NO_SHELL_INTEGRATION: "1",
      SPARK_ALLOW_MULTI: "1",
    },
  });
  const page = await app.firstWindow();
  await page.waitForLoadState("domcontentloaded");
  if (opts.size) {
    const size = opts.size;
    // Repeated until the window has the size: a main-process evaluate this early can lose its answer (see below).
    await expect(async () => {
      await app.evaluate(({ BrowserWindow }, wanted) => {
        BrowserWindow.getAllWindows()[0]?.setContentSize(wanted.width, wanted.height);
      }, size);
      expect(await page.evaluate(() => [window.innerWidth, window.innerHeight])).toEqual([size.width, size.height]);
    }).toPass({ timeout: 15_000 });
  }
  const ready = () =>
    expect(page.getByRole("button", { name: "New tab", exact: true })).toBeAttached({ timeout: 30_000 });
  await ready();
  // Never the real browser or the real clipboard. Only once the app is up: replacing the clipboard handler before the
  // main process has registered its own makes that registration throw, and the app then never opens a window (seen
  // on a slow runner, where this ran 0.3 s after the launch).
  // Right after boot a main-process evaluate can fail ("Resulting promise was garbage collected") although its body
  // ran, as crash-diagnostics.spec.ts notes. So this one may run twice (the record is made once and the handler is
  // replaced each time) and is repeated until it answers.
  await expect(async () => {
    const stubbed = await app.evaluate(({ ipcMain, shell }) => {
      const state = globalThis as typeof globalThis & { __nlinks?: { system: string[]; clipboard: string[] } };
      const recorded = (state.__nlinks ??= { system: [], clipboard: [] });
      shell.openExternal = async (url: string) => {
        recorded.system.push(url);
      };
      ipcMain.removeHandler("clipboard:writeText");
      ipcMain.handle("clipboard:writeText", (_event, text: string) => {
        recorded.clipboard.push(text);
      });
      return true;
    });
    expect(stubbed).toBe(true);
  }).toPass({ timeout: 15_000 });
  await page.addInitScript((saved) => {
    for (const [workspaceId, layout] of Object.entries(saved)) {
      localStorage.setItem(`spark.tabs:${workspaceId}`, JSON.stringify(layout));
    }
  }, layouts);
  await page.reload();
  await page.waitForLoadState("domcontentloaded");
  await ready();
  return { app, page, root, home };
}

async function recorded(app: ElectronApplication): Promise<{ system: string[]; clipboard: string[] }> {
  return app.evaluate(() => {
    const state = globalThis as typeof globalThis & { __nlinks?: { system: string[]; clipboard: string[] } };
    return state.__nlinks ?? { system: [], clipboard: [] };
  });
}

const bell = (page: Page) => page.locator("button.nc-bell");
const panel = (page: Page) => page.getByRole("dialog", { name: "Notifications" });
const row = (page: Page, id: string) => panel(page).locator(`[data-entry-id="${id}"]`);
const menu = (page: Page) => page.locator("[data-terminal-link-menu]");

// Rows opened here leave for History, which opens folded; links work the
// same there, so the panel is opened with History unfolded.
async function openPanel(page: Page): Promise<void> {
  if (await panel(page).isVisible()) return;
  await bell(page).click();
  await expect(panel(page)).toBeVisible();
  const toggle = panel(page).locator('section[data-section="history"] .nc-section-toggle[aria-expanded="false"]');
  if (await toggle.count()) await toggle.click();
}

// A press on the row's body text, away from its controls.
async function pressRow(target: Locator, modifier?: "Control" | "Meta"): Promise<void> {
  await target.locator(".nc-body").click(modifier ? { modifiers: [modifier] } : undefined);
}

test.describe.configure({ mode: "serial" });

test("notification links offer both browsers and respect notification shortcuts", async () => {
  test.setTimeout(180_000);
  const server: Server = createServer((req, res) => {
    const body = PAGES[req.url ?? "/"];
    res.writeHead(body ? 200 : 404, { "content-type": "text/html" });
    res.end(body ?? "missing");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const { app, page, root, home } = await launch(rows(origin));
  const request = async (method: string, params: Record<string, unknown> = {}) => {
    const response = await rpcRaw({ home }, method, params, { timeoutMs: 15_000 });
    if (response.error) throw new Error(response.error.message);
    return response.result;
  };
  const tabTitles = async () =>
    ((await request("preview.list")).tabs as Array<{ title: string }>).map((tab) => tab.title).sort();
  const ci = `${origin}/acme/atlas-api/pull/40/checks`;
  const setPref = (key: string, value: unknown) =>
    page.evaluate(([k, v]) => window.spark.preferences.set(k as never, v as never), [key, value] as const);
  try {
    await test.step("rows with a web link show it; others do not", async () => {
      await openPanel(page);
      await expect(row(page, "ci-40").locator(".nc-link-mark")).toHaveCount(1);
      await expect(row(page, "pr-42").locator(".nc-link-mark")).toHaveCount(1);
      await expect(row(page, "done-1").locator(".nc-link-mark")).toHaveCount(0);
      await expect(row(page, "pr-bad").locator(".nc-link-mark")).toHaveCount(0);
    });

    await test.step("a plain press shows the link menu; Copy link copies by keyboard", async () => {
      await pressRow(row(page, "ci-40"));
      await expect(menu(page)).toBeVisible();
      await expect(menu(page).getByRole("menuitem")).toHaveText([
        "Open in Codara browser",
        "Open in default browser",
        "Copy link",
      ]);
      await expect(menu(page)).toContainText(ci);
      await expect(menu(page)).toContainText(`${MODIFIER === "Meta" ? "Cmd" : "Ctrl"}+click opens links right away`);
      await expect(menu(page).getByRole("menuitem").first()).toBeFocused();
      await page.keyboard.press("ArrowDown");
      await page.keyboard.press("ArrowDown");
      await expect(menu(page).getByRole("menuitem", { name: "Copy link" })).toBeFocused();
      await page.keyboard.press("Enter");
      await expect(menu(page)).toHaveCount(0);
      await expect.poll(async () => (await recorded(app)).clipboard).toEqual([ci]);
      await expect(panel(page)).toBeVisible();
      await expect(row(page, "ci-40")).toBeFocused();
    });

    await test.step("Enter on a row opens the menu, Escape closes only the menu", async () => {
      await row(page, "ci-40").focus();
      await page.keyboard.press("Enter");
      await expect(menu(page)).toBeVisible();
      await expect(menu(page).getByRole("menuitem").first()).toBeFocused();
      await page.keyboard.press("Escape");
      await expect(menu(page)).toHaveCount(0);
      await expect(panel(page)).toBeVisible();
      await expect(row(page, "ci-40")).toBeFocused();
    });

    await test.step("Open in default browser hands the link to the system", async () => {
      await pressRow(row(page, "ci-40"));
      await menu(page).getByRole("menuitem", { name: "Open in default browser" }).click();
      await expect(menu(page)).toHaveCount(0);
      await expect.poll(async () => (await recorded(app)).system).toEqual([ci]);
      // Opening the page is opening the row: read, and the panel closes.
      await expect(panel(page)).toHaveCount(0);
      await openPanel(page);
      await expect(row(page, "ci-40")).toHaveAttribute("data-unread", "false");
      expect(await tabTitles()).toEqual([]);
    });

    await test.step("Open in Codara browser opens a browser tab on the link", async () => {
      await openPanel(page);
      await pressRow(row(page, "ci-40"));
      await menu(page).getByRole("menuitem", { name: "Open in Codara browser" }).click();
      await expect(menu(page)).toHaveCount(0);
      await expect(panel(page)).toHaveCount(0);
      await expect.poll(tabTitles, { timeout: 15_000 }).toEqual(["Checks of 40"]);
      expect((await recorded(app)).system).toEqual([ci]);
    });

    await test.step("in a stack each row opens its own link", async () => {
      await openPanel(page);
      const stack = panel(page).locator(".nc-stack").filter({ has: page.locator('[data-entry-id="pr-42"]') });
      await stack.locator(".nc-stack-more").click();
      await expect(row(page, "pr-41")).toBeVisible();
      await pressRow(row(page, "pr-41"));
      await expect(menu(page)).toContainText(`${origin}/acme/atlas-api/pull/41`);
      await page.keyboard.press("Escape");
      await pressRow(row(page, "pr-42"));
      await expect(menu(page)).toContainText(`${origin}/acme/atlas-api/pull/42`);
      await page.keyboard.press("Escape");
      await expect(menu(page)).toHaveCount(0);
    });

    await test.step(`${MODIFIER}+press opens where links open, for both settings`, async () => {
      await setPref("linkOpenTarget", "system");
      await pressRow(row(page, "pr-41"), MODIFIER);
      await expect.poll(async () => (await recorded(app)).system).toEqual([ci, `${origin}/acme/atlas-api/pull/41`]);
      await expect(menu(page)).toHaveCount(0);
      await expect(panel(page)).toHaveCount(0);

      await setPref("linkOpenTarget", "studio");
      await openPanel(page);
      await pressRow(row(page, "push-1"), MODIFIER);
      await expect(menu(page)).toHaveCount(0);
      // Every page here is on one origin, so the Codara tab already showing
      // it is reused rather than a second one opened.
      await expect.poll(tabTitles, { timeout: 15_000 }).toEqual(["Compare"]);
      expect((await recorded(app)).system).toHaveLength(2);
    });

    await test.step("with the link menu off a plain press opens where links open", async () => {
      await setPref("terminalLinkMenu", false);
      await openPanel(page);
      await pressRow(row(page, "pr-42"));
      await expect(menu(page)).toHaveCount(0);
      await expect.poll(tabTitles, { timeout: 15_000 }).toEqual(["Pull request 42"]);
      expect((await recorded(app)).system).toHaveLength(2);

      await setPref("linkOpenTarget", "system");
      await openPanel(page);
      await row(page, "pr-41").focus();
      await page.keyboard.press("Enter");
      await expect(menu(page)).toHaveCount(0);
      await expect.poll(async () => (await recorded(app)).system).toEqual([
        ci,
        `${origin}/acme/atlas-api/pull/41`,
        `${origin}/acme/atlas-api/pull/41`,
      ]);
      await setPref("terminalLinkMenu", true);
    });

    await test.step("a row without a link goes to its pane, as before", async () => {
      await openPanel(page);
      await pressRow(row(page, "done-1"));
      await expect(menu(page)).toHaveCount(0);
      await expect(panel(page)).toHaveCount(0);
      await expect(page.locator('[data-terminal-pane-id="pane-api-agent"]')).toBeVisible();

      // A link that is not a web page is dropped: the row opens its workspace.
      await openPanel(page);
      await pressRow(row(page, "pr-bad"));
      await expect(menu(page)).toHaveCount(0);
      await expect(panel(page)).toHaveCount(0);
      expect((await recorded(app)).system).toHaveLength(3);
      expect((await recorded(app)).clipboard).toEqual([ci]);
    });

    await test.step("a newer push folds in under the open menu: the row opens the activity page", async () => {
      await openPanel(page);
      await pressRow(row(page, "push-1"));
      await expect(menu(page)).toContainText("/compare/1111111...2222222");
      await request("app.notify", {
        kind: "git.teammate-push",
        sourceKey: "github-push:acme/orbit-web",
        title: "release-bot pushed to orbit-web",
        body: "1 commit to docs · Fix a typo",
        workspaceId: "ws-web",
        panel: "git",
        url: `${origin}/acme/orbit-web/compare/2222222...3333333`,
        foldUrl: `${origin}/acme/orbit-web/activity`,
      });
      await expect(row(page, "push-1")).toHaveCount(0);
      // The menu offered the replaced row's page, so it closes; focus stays in
      // the panel.
      await expect(menu(page)).toHaveCount(0);
      await expect(page.locator(".nc-list")).toBeFocused();
      await pressRow(panel(page).locator('.nc-row[data-link="true"]', { hasText: "release-bot pushed" }));
      await expect(menu(page)).toContainText(`${origin}/acme/orbit-web/activity`);
      await page.keyboard.press("Escape");
    });
  } finally {
    await app.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  }
});

// Pictures and row heights for the pull request, only with
// NOTIFY_SHOTS=<dir> (NOTIFY_SET=<name>, NOTIFY_THEME=<theme id>,
// NOTIFY_WIDTH=<window width>). The window draws at 2x; close-ups are 4x.
// <set>-rows.json holds every row's height, at rest and hovered, to compare
// against the same run on main.
test("notification link pictures and row heights", async () => {
  const dir = process.env.NOTIFY_SHOTS;
  test.skip(!dir, "set NOTIFY_SHOTS=<dir> to render the pictures");
  test.skip(process.platform !== "linux", "rendered on the Linux virtual display");
  test.setTimeout(180_000);
  const set = process.env.NOTIFY_SET ?? "new";
  const width = Number(process.env.NOTIFY_WIDTH ?? 1280);
  await mkdir(dir!, { recursive: true });
  const { app, page, root } = await launch(rows("https://github.com"), {
    theme: process.env.NOTIFY_THEME,
    args: ["--force-device-scale-factor=2"],
    size: { width, height: 800 },
  });
  try {
    await page.evaluate(() => {
      for (const token of ["--motion-fast", "--motion"]) document.documentElement.style.setProperty(token, "0s");
    });
    await openPanel(page);
    await page.mouse.move(2, 400);
    await page.waitForTimeout(400);
    const heights = () =>
      page.evaluate(() =>
        Object.fromEntries(
          Array.from(document.querySelectorAll<HTMLElement>(".nc-panel [data-entry-id]")).map((el) => [
            el.dataset.entryId,
            Math.round(el.getBoundingClientRect().height * 100) / 100,
          ]),
        ),
      );
    const report: Record<string, unknown> = { set, width, rest: await heights() };
    const box = await panel(page).boundingBox();
    await page.screenshot({ path: join(dir!, `${set}-panel.png`), clip: box!, scale: "device" });

    const cdp = await page.context().newCDPSession(page);
    const shot4 = async (name: string, locators: Locator[], pad = 6) => {
      const boxes = [];
      for (const l of locators) if ((await l.count()) > 0) boxes.push(await l.first().boundingBox());
      const real = boxes.filter((b): b is NonNullable<typeof b> => b !== null);
      if (real.length === 0) return;
      const x = Math.max(0, Math.min(...real.map((b) => b.x)) - pad);
      const y = Math.max(0, Math.min(...real.map((b) => b.y)) - pad);
      const right = Math.max(...real.map((b) => b.x + b.width)) + pad;
      const bottom = Math.max(...real.map((b) => b.y + b.height)) + pad;
      const { data } = await cdp.send("Page.captureScreenshot", {
        format: "png",
        clip: { x, y, width: right - x, height: bottom - y, scale: 2 },
      });
      await writeFile(join(dir!, `${set}-${name}.png`), Buffer.from(data, "base64"));
    };
    await shot4("x4-rows", [row(page, "ci-40"), row(page, "done-1")]);
    await row(page, "ci-40").hover();
    await page.waitForTimeout(250);
    report.hover = await heights();
    await shot4("x4-rows-hover", [row(page, "ci-40"), row(page, "done-1")]);
    await pressRow(row(page, "ci-40"));
    if ((await menu(page).count()) > 0) {
      await page.waitForTimeout(250);
      await shot4("x4-menu", [row(page, "ci-40"), menu(page)]);
      // The panel only: the rest of the window shows the shell, whose prompt
      // names the machine.
      await page.screenshot({ path: join(dir!, `${set}-panel-menu.png`), clip: box!, scale: "device" });
    }
    await writeFile(join(dir!, `${set}-rows.json`), JSON.stringify(report, null, 1));
  } finally {
    await app.close();
    await rm(root, { recursive: true, force: true });
  }
});

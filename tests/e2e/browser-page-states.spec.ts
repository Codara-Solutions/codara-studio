import { test, expect, type ElectronApplication, type Locator, type Page } from "@playwright/test";
import { _electron as electron } from "playwright";
import { createServer } from "node:http";
import { mkdirSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { openTabsView, pickViewRow } from "./browser-view-row";

// What a browser tab shows without a page (DESIGN.md, "Browser pane"): the
// empty tab's dev servers and recent pages, a page that failed, one that
// crashed, and a slept tab that comes back with its history and scroll
// position. Screenshots of each, at 1000 and 480 px in both themes, land in
// test-results/browser-page-states/.

const SHOTS = join(resolve(__dirname, "../.."), "test-results", "browser-page-states");
const html = (title: string) => `<!doctype html><html><head><title>${title}</title><style>
  body { margin: 0; font: 15px/1.6 system-ui, sans-serif; background: #fafaf8; color: #1b1b1b; } header { padding: 24px 32px; font-size: 22px; font-weight: 600; }
  p { margin: 0 32px 18px; max-width: 60ch; }</style></head><body><header>${title}</header>${"<p>Orders for the week, with what shipped, what waits and who asked.</p>".repeat(60)}</body></html>`;

function serve(port = 0) {
  const server = createServer((req, res) => res.writeHead(200, { "content-type": "text/html" }).end(html(req.url === "/orders" ? "Acme orders" : "Acme home")));
  return new Promise<{ port: number; close: () => Promise<void> }>((done) => server.listen(port, "127.0.0.1", () => done({
    port: (server.address() as AddressInfo).port,
    close: () => { server.closeAllConnections(); return new Promise((closed) => server.close(() => closed())); },
  })));
}

const tabPane = (page: Page, id: string) => page.locator(`[data-tab-content="${id}"]`);

async function newTab(page: Page): Promise<string> {
  await page.getByRole("button", { name: "New tab", exact: true }).dispatchEvent("click");
  await page.getByText("Browser", { exact: true }).dispatchEvent("click");
  const id = (await page.locator('[data-tab-id][role="tab"][aria-selected="true"]').getAttribute("data-tab-id"))!;
  await expect(tabPane(page, id).getByTestId("preview-empty")).toBeVisible();
  return id;
}

async function open(pane: Locator, url: string) {
  const address = pane.getByPlaceholder("http://localhost:3000");
  await address.fill(url);
  await address.press("Enter");
}

const inPage = (pane: Locator, code: string) => pane.locator("webview").evaluate(
  (view, script) => (view as HTMLElement & { executeJavaScript(code: string): Promise<unknown> }).executeJavaScript(script), code).catch(() => null);

async function shots(page: Page, pane: Locator, name: string) {
  mkdirSync(SHOTS, { recursive: true });
  const { width, height } = page.viewportSize()!;
  for (const size of [1000, 480]) {
    await page.setViewportSize({ width: width + size - Math.round((await pane.boundingBox())!.width), height });
    await expect.poll(async () => Math.round((await pane.boundingBox())!.width)).toBe(size);
    if (name === "menu") await pane.locator(".viewer-bar__view").click();
    for (const mode of ["dark", "light"]) {
      await page.evaluate((next) => {
        document.documentElement.dataset.theme = next === "light" ? "codara-daylight" : "codara-classic";
        document.documentElement.dataset.themeMode = next;
        document.documentElement.classList.toggle("light", next === "light");
      }, mode);
      await page.waitForTimeout(250);
      // The whole window: a clipped capture draws the page off its place.
      await page.screenshot({ path: join(SHOTS, `${name}-${size}-${mode}.png`) });
    }
    if (name === "menu") await page.keyboard.press("Escape");
    await page.setViewportSize({ width, height });
  }
}

test("a browser tab without a page: empty, failed, crashed and slept", async () => {
  test.setTimeout(240_000);
  const root = await mkdtemp(join(tmpdir(), "codara-page-states-"));
  const home = join(root, "home");
  const cwd = join(root, "workspace");
  const site = await serve();
  const spare = await serve();
  await spare.close();
  const url = `http://localhost:${site.port}`;
  await mkdir(join(home, "workspace-data", "ws-states", "servers"), { recursive: true });
  await mkdir(cwd);
  await writeFile(join(home, "workspace-data", "ws-states", "servers", "servers.json"), JSON.stringify({ servers: [
    { id: "docs", command: "npm run docs", cwd, port: spare.port },
    { id: "web", command: "npm run dev", cwd, port: site.port },
  ] }));
  await writeFile(join(home, "spark-state.json"), JSON.stringify({ activeWorkspaceId: "ws-states", workspaces: [{ id: "ws-states", name: "Acme web", cwd, color: "#42D6C7", workers: [] }] }));
  const app: ElectronApplication = await electron.launch({ args: ["."], env: {
    ...process.env, CODARA_HOME_DIR: home, SPARK_HOME_DIR: home, SPARK_USER_DATA_DIR: home,
    SPARK_SKIP_LEGACY_MIGRATION: "1", SPARK_NO_SHELL_INTEGRATION: "1", SPARK_ALLOW_MULTI: "1",
  } });
  let late: Awaited<ReturnType<typeof serve>> | null = null;
  try {
    const page = await app.firstWindow();
    await page.setViewportSize({ width: 1400, height: 900 });
    await expect(page.getByText("Acme web", { exact: true }).first()).toBeVisible({ timeout: 30_000 });

    // The dev servers Studio knows, the one that answers first.
    const first = await newTab(page);
    const pane = tabPane(page, first);
    const servers = pane.getByRole("group", { name: "Dev servers" }).getByRole("button");
    await expect(servers).toHaveText([/^web/, /^docs.*not running$/]);
    await servers.first().click();
    await expect.poll(() => inPage(pane, "document.title")).toBe("Acme home");
    await open(pane, `${url}/orders`);
    await expect.poll(() => inPage(pane, "document.title")).toBe("Acme orders");
    expect(await app.evaluate(({ webContents }) => webContents.getAllWebContents().find((wc) => wc.getType() === "webview")!.navigationHistory.getAllEntries().map((entry) => new URL(entry.url).pathname))).toEqual(["/", "/orders"]);
    await shots(page, pane, "page");
    await shots(page, pane, "menu");

    // Asleep: no page process; back with its history and where it was scrolled.
    const savedState = () => app.evaluate(({ webContents }) => {
      const history = webContents.getAllWebContents().find((wc) => wc.getType() === "webview")!.navigationHistory;
      return history.getEntryAtIndex(history.getActiveIndex()).pageState;
    });
    const unscrolled = await savedState();
    await inPage(pane, "scrollTo(0, 700)");
    await expect.poll(() => inPage(pane, "scrollY")).toBe(700);
    // Chromium writes a scroll into the history a moment after it.
    await expect.poll(savedState, { timeout: 15_000 }).not.toBe(unscrolled);
    const second = await newTab(page);
    const other = tabPane(page, second);
    await openTabsView(other);
    const row = page.locator(`[data-testid="preview-tab-row"][data-tab-id="${first}"]`);
    await row.getByRole("button", { name: /^Sleep / }).click();
    await expect(pane.locator("webview")).toHaveCount(0);
    await row.locator(".bp-tab__open").click();
    await expect.poll(() => inPage(pane, "document.title + ' ' + scrollY"), { timeout: 15_000 }).toBe("Acme orders 700");
    await pane.getByRole("button", { name: "Back" }).click();
    await expect.poll(() => inPage(pane, "document.title")).toBe("Acme home");
    await expect(pane.getByRole("button", { name: "Forward" })).toBeEnabled();

    // The pages looked at, in the next empty tab, until cleared.
    await page.locator(`[data-tab-id="${second}"][role="tab"]`).click();
    const recent = other.getByRole("group", { name: "Recent pages" });
    await expect(recent.getByRole("button", { name: /^Acme/ })).toHaveText([/^Acme home/, /^Acme orders/]);
    await shots(page, other, "empty");
    await recent.getByRole("button", { name: "Clear recent pages" }).click();
    await expect(recent).toHaveCount(0);

    // Nothing answers: a plain reason, and Try again loads it once it does.
    await open(other, `http://localhost:${spare.port}`);
    const failed = other.getByTestId("preview-failed");
    await expect(failed).toContainText(`Nothing answers at localhost:${spare.port}`);
    await shots(page, other, "failed");
    late = await serve(spare.port);
    await failed.getByRole("button", { name: "Try again" }).click();
    await expect.poll(() => inPage(other, "document.title")).toBe("Acme home");
    await expect(failed).toHaveCount(0);

    // Its process dies: the pane says so, and brings the page back.
    await app.evaluate(({ webContents }, wanted) => {
      webContents.getAllWebContents().find((wc) => wc.getType() === "webview" && wc.getURL().startsWith(wanted))?.forcefullyCrashRenderer();
    }, `http://localhost:${spare.port}`);
    await expect(failed).toContainText("This page crashed");
    await shots(page, other, "crashed");
    await failed.getByRole("button", { name: "Reload the page" }).click();
    await expect(failed).toHaveCount(0);
    await expect.poll(() => inPage(other, "document.title")).toBe("Acme home");
    await pickViewRow(other, /^Reload without cache/);
    await expect.poll(() => inPage(other, "document.title")).toBe("Acme home");
  } finally {
    await app.close();
    await Promise.all([site.close(), late?.close()]);
    await rm(root, { recursive: true, force: true });
  }
});

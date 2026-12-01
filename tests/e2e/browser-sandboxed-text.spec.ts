import { test, expect, type Page } from "@playwright/test";
import { _electron as electron, type ElectronApplication } from "playwright";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

// In a dark system scheme Chromium's text and XML viewers draw light text and
// set no background of their own, so the page must paint its own dark canvas
// (BrowserPane's transparent=no): a plain-text page served with a sandbox
// policy (raw file hosts send one) runs no script that could tell the pane
// which colour to paint. The pictures are taken from the window itself, not
// from the page.

const TEXT = "Plain words on a sandboxed page.\n".repeat(12);
const SANDBOXED = {
  "content-type": "text/plain; charset=utf-8",
  "x-content-type-options": "nosniff",
  "x-frame-options": "deny",
  "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; sandbox",
  "cache-control": "no-store",
};
const LIGHT_PAGE = '<!doctype html><html><head><title>Local</title><style>body{background:#fafafa;color:#222}</style></head><body><h1>A light local page</h1></body></html>';

const LOOKS = [
  { theme: "codara-classic", look: "dark" },
  { theme: "codara-daylight", look: "light" },
] as const;

async function openTab(page: Page, url: string): Promise<string> {
  await page.getByRole("button", { name: "New tab", exact: true }).dispatchEvent("click");
  await page.getByText("Browser", { exact: true }).dispatchEvent("click");
  const tabId = (await page.locator('[data-tab-id][role="tab"][aria-selected="true"]').getAttribute("data-tab-id"))!;
  await go(page, tabId, url);
  return tabId;
}

async function go(page: Page, tabId: string, url: string) {
  const address = page.locator(`[data-tab-content="${tabId}"]`).getByPlaceholder("http://localhost:3000");
  await expect(address).toBeVisible({ timeout: 10_000 });
  await address.fill(url);
  await address.press("Enter");
}

async function guestUrl(page: Page, tabId: string): Promise<string> {
  return page.evaluate((id) => {
    const webview = document.querySelector(`[data-tab-content="${id}"] webview`) as unknown as { getURL(): string } | null;
    try { return webview?.getURL() ?? ""; } catch { return ""; }
  }, tabId);
}

// The system scheme as the page and the window see it. A headless display
// reports light whatever the app asks for, so the test sets it where a real
// change lands: on the tab's page (it holds across its navigations), then on
// the window.
async function setSystemScheme(app: ElectronApplication, page: Page, tabId: string, scheme: "dark" | "light") {
  const id = await page.evaluate((tab) =>
    (document.querySelector(`[data-tab-content="${tab}"] webview`) as unknown as { getWebContentsId(): number }).getWebContentsId(), tabId);
  await app.evaluate(async ({ webContents }, { id, scheme }) => {
    const guest = webContents.fromId(id)!;
    if (!guest.debugger.isAttached()) guest.debugger.attach();
    await guest.debugger.sendCommand("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: scheme }] });
  }, { id, scheme });
  await page.emulateMedia({ colorScheme: scheme });
}

interface Shot { background: number[]; inked: number; total: number; png: string }

// What the window shows inside the tab's page area: the most common colour and
// how many pixels differ from it clearly (the text).
async function captureTab(app: ElectronApplication, page: Page, tabId: string): Promise<Shot> {
  const rect = await page.evaluate((id) => {
    const webview = document.querySelector(`[data-tab-content="${id}"] webview`) as HTMLElement;
    const r = webview.getBoundingClientRect();
    return { x: Math.round(r.x), y: Math.round(r.y), width: Math.round(r.width), height: Math.round(r.height) };
  }, tabId);
  return app.evaluate(async ({ BrowserWindow }, rect) => {
    const win = BrowserWindow.getAllWindows().find((w) => !w.isDestroyed() && w.isVisible()) ?? BrowserWindow.getAllWindows()[0];
    const image = await win.webContents.capturePage(rect);
    const { width, height } = image.getSize();
    const bitmap = image.toBitmap();
    const counts = new Map<number, number>();
    for (let i = 0; i < bitmap.length; i += 4) {
      const key = (bitmap[i + 2] << 16) | (bitmap[i + 1] << 8) | bitmap[i];
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    let top = 0;
    let topCount = -1;
    for (const [key, n] of counts) if (n > topCount) { top = key; topCount = n; }
    const background = [(top >> 16) & 255, (top >> 8) & 255, top & 255];
    let inked = 0;
    for (let i = 0; i < bitmap.length; i += 4) {
      const d = Math.abs(bitmap[i + 2] - background[0]) + Math.abs(bitmap[i + 1] - background[1]) + Math.abs(bitmap[i] - background[2]);
      if (d > 120) inked += 1;
    }
    return { background, inked, total: width * height, png: image.toPNG().toString("base64") };
  }, rect);
}

for (const { theme, look } of LOOKS) {
  test(`a sandboxed plain-text page is readable after a light page, Studio ${look}, system dark and light`, async () => {
    test.setTimeout(150_000);
    const root = await mkdtemp(join(tmpdir(), "codara-sandboxed-text-"));
    const home = join(root, "home");
    const cwd = join(root, "workspace");
    await mkdir(home);
    await mkdir(cwd);
    await writeFile(join(home, "spark-preferences.json"), JSON.stringify({ theme }));
    await writeFile(join(home, "spark-state.json"), JSON.stringify({
      activeWorkspaceId: "ws-pane",
      workspaces: [{ id: "ws-pane", name: "Acme web", cwd, color: "#42D6C7", workers: [] }],
    }));
    const server: Server = createServer((req, res) => {
      if (req.url === "/README.md") {
        res.writeHead(200, SANDBOXED);
        res.end(TEXT);
        return;
      }
      if (req.url === "/feed.xml") {
        res.writeHead(200, { "content-type": "text/xml", "cache-control": "no-store" });
        res.end(`<?xml version="1.0"?><feed>${"<entry>Plain words in a feed.</entry>".repeat(12)}</feed>`);
        return;
      }
      res.writeHead(200, { "content-type": "text/html", "cache-control": "no-store" });
      res.end(LIGHT_PAGE);
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const app = await electron.launch({ args: ["."], env: {
      ...process.env,
      CODARA_HOME_DIR: home, SPARK_HOME_DIR: home, SPARK_USER_DATA_DIR: home,
      SPARK_SKIP_LEGACY_MIGRATION: "1", SPARK_NO_SHELL_INTEGRATION: "1", SPARK_ALLOW_MULTI: "1",
    } });
    const outDir = process.env.CODARA_E2E_SHOTS;
    try {
      const page = await app.firstWindow();
      await page.setViewportSize({ width: 1400, height: 900 });
      await expect(page.getByText("Acme web", { exact: true }).first()).toBeVisible({ timeout: 30_000 });
      expect(await page.evaluate(() => document.documentElement.dataset.themeMode)).toBe(look);

      const expectReadable = async (tab: string, system: "dark" | "light", name: string) => {
        let shot = await captureTab(app, page, tab);
        const readable = await expect.poll(async () => {
          shot = await captureTab(app, page, tab);
          const [r, g, b] = shot.background;
          return shot.inked > 500 && (r + g + b > 382) === (system === "light");
        }, { timeout: 15_000 }).toBe(true).then(() => true, () => false);
        if (outDir) {
          await writeFile(join(outDir, `${name}.png`), Buffer.from(shot.png, "base64"));
          const whole = await app.evaluate(async ({ BrowserWindow }) =>
            (await BrowserWindow.getAllWindows()[0].webContents.capturePage()).toPNG().toString("base64"));
          await writeFile(join(outDir, `${name}-window.png`), Buffer.from(whole, "base64"));
        }
        expect(readable, `${name}: ${shot.inked} text pixels of ${shot.total} on rgb(${shot.background}), wanted text on a ${system} page`).toBe(true);
      };

      for (const system of ["dark", "light"] as const) {
        const tab = await openTab(page, `${base}/local`);
        await expect.poll(() => guestUrl(page, tab), { timeout: 20_000 }).toBe(`${base}/local`);
        await setSystemScheme(app, page, tab, system);
        await go(page, tab, `${base}/README.md`);
        await expect.poll(() => guestUrl(page, tab), { timeout: 20_000 }).toBe(`${base}/README.md`);
        await expectReadable(tab, system, `sandboxed-text-studio-${look}-system-${system}`);
        if (system === "dark") {
          // Chromium's XML viewer is just as bare.
          await go(page, tab, `${base}/feed.xml`);
          await expect.poll(() => guestUrl(page, tab), { timeout: 20_000 }).toBe(`${base}/feed.xml`);
          await expectReadable(tab, "dark", `xml-studio-${look}-system-dark`);
        } else {
          // The system turns dark with the page open: it follows with no reload.
          await setSystemScheme(app, page, tab, "dark");
          await expectReadable(tab, "dark", `sandboxed-text-studio-${look}-system-turns-dark`);
        }
      }
    } finally {
      await app.close().catch(() => undefined);
      server.closeAllConnections();
      await new Promise((done) => server.close(done));
      await rm(root, { recursive: true, force: true });
    }
  });
}

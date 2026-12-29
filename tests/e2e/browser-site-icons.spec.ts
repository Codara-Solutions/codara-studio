import { test, expect, type ElectronApplication, type Page } from "@playwright/test";
import { _electron as electron } from "playwright";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { mkdirSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { deflateSync, crc32 } from "node:zlib";
import { openTabsView } from "./browser-view-row";

// Browser tabs wear their site's icon. Every site here is a made-up server on
// this computer; the "public" one is reached through a proxy, so no name is
// looked up. Screenshots in both themes land in test-results/browser-site-icons/.

const SHOTS = join(resolve(__dirname, "../.."), "test-results", "browser-site-icons");

function png(side: number, [r, g, b]: number[], shape: "disc" | "full" = "disc"): Buffer {
  const rows = Buffer.alloc(side * (side * 4 + 1));
  for (let y = 0; y < side; y += 1) for (let x = 0; x < side; x += 1) {
    const inside = shape === "full" || Math.hypot(x - side / 2 + 0.5, y - side / 2 + 0.5) < side / 2;
    rows.set(inside ? [r, g, b, 255] : [0, 0, 0, 0], y * (side * 4 + 1) + 1 + x * 4);
  }
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
    const out = Buffer.alloc(body.length + 8);
    out.writeUInt32BE(data.length, 0);
    body.copy(out, 4);
    out.writeUInt32BE(crc32(body), body.length + 4);
    return out;
  };
  const head = Buffer.alloc(13);
  head.writeUInt32BE(side, 0);
  head.writeUInt32BE(side, 4);
  head.set([8, 6, 0, 0, 0], 8);
  return Buffer.concat([Buffer.from("\x89PNG\r\n\x1a\n", "latin1"), chunk("IHDR", head), chunk("IDAT", deflateSync(rows)), chunk("IEND", Buffer.alloc(0))]);
}

/** An .ico whose one picture is an uncompressed 32-bit bitmap, as old ones are. */
function ico(side: number, [r, g, b]: number[]): Buffer {
  const mask = Buffer.alloc((Math.ceil(side / 32) * 4) * side);
  const dib = Buffer.alloc(40);
  dib.writeUInt32LE(40, 0);
  dib.writeInt32LE(side, 4);
  dib.writeInt32LE(side * 2, 8);
  dib.writeUInt16LE(1, 12);
  dib.writeUInt16LE(32, 14);
  const pixels = Buffer.concat(Array.from({ length: side * side }, () => Buffer.from([b, g, r, 255])));
  const image = Buffer.concat([dib, pixels, mask]);
  const head = Buffer.alloc(22);
  head.set([0, 0, 1, 0, 1, 0, side, side, 0, 0, 1, 0, 32, 0]);
  head.writeUInt32LE(image.length, 14);
  head.writeUInt32LE(22, 18);
  return Buffer.concat([head, image]);
}

const RED = [220, 40, 40];
const GREEN = [30, 160, 80];
const files: Record<string, [type: string, body: Buffer]> = {
  "/red-32x32.png": ["image/png", png(32, RED)],
  "/blue.svg": ["image/svg+xml", Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><script>document.documentElement.remove()</script><rect width="10" height="10" rx="2" fill="#2850dc"/></svg>`)],
  "/green.ico": ["image/x-icon", ico(32, GREEN)],
  "/dark.png": ["image/png", png(64, [36, 41, 47])],
  "/light.png": ["image/png", png(64, [255, 255, 255])],
  "/huge.png": ["image/png", Buffer.concat([png(32, RED), Buffer.alloc(700_000)])],
  "/page.png": ["text/html", Buffer.from("<html>Sign in</html>")],
};

interface Site { port: number; origin: string; hits: string[]; close: () => Promise<void> }

function serve(icon: string | null, extra?: (req: IncomingMessage, res: ServerResponse) => boolean): Promise<Site> {
  const hits: string[] = [];
  const server = createServer((req, res) => {
    // A proxied request carries the whole address.
    const path = new URL(req.url!, "http://site.test").pathname;
    hits.push(req.url!);
    if (extra?.(req, res)) return;
    const file = files[path];
    if (file) return void res.writeHead(200, { "content-type": file[0], "cache-control": "no-store" }).end(file[1]);
    if (/\.(ico|png|svg)$/.test(path)) return void res.writeHead(404).end();
    res.writeHead(200, { "content-type": "text/html" }).end(`<!doctype html><title>${path === "/" ? "Acme home" : `Acme ${path.slice(1)}`}</title>${icon ? `<link rel="icon" href="${icon}">` : ""}<body style="font:16px system-ui;padding:32px">Orders for the week</body>`);
  });
  return new Promise((done) => server.listen(0, "127.0.0.1", () => {
    const { port } = server.address() as AddressInfo;
    done({ port, origin: `http://localhost:${port}`, hits, close: () => { server.closeAllConnections(); return new Promise((closed) => server.close(() => closed())); } });
  }));
}

const tabButton = (page: Page, id: string) => page.locator(`[data-tab-id="${id}"][role="tab"]`);
const tabIcon = (page: Page, id: string) => tabButton(page, id).locator("img.site-icon");

async function newTab(page: Page): Promise<string> {
  await page.getByRole("button", { name: "New tab", exact: true }).dispatchEvent("click");
  await page.getByText("Browser", { exact: true }).dispatchEvent("click");
  const id = (await page.locator('[data-tab-id][role="tab"][aria-selected="true"]').getAttribute("data-tab-id"))!;
  await expect(page.locator(`[data-tab-content="${id}"]`).getByTestId("preview-empty")).toBeVisible();
  return id;
}

async function open(page: Page, id: string, url: string, title: string) {
  const address = page.locator(`[data-tab-content="${id}"]`).getByPlaceholder("http://localhost:3000");
  await address.fill(url);
  await address.press("Enter");
  await expect.poll(() => page.locator(`[data-tab-content="${id}"] webview`).evaluate(
    (view) => (view as HTMLElement & { executeJavaScript(code: string): Promise<unknown> }).executeJavaScript("location.href + ' ' + document.title")).catch(() => null), { timeout: 15_000 }).toBe(`${new URL(url).href} ${title}`);
}

/** The colour in the middle of the icon, and its size. */
const middle = (page: Page, id: string) => tabIcon(page, id).evaluate(async (node) => {
  const image = node as HTMLImageElement;
  await image.decode();
  const canvas = new OffscreenCanvas(image.naturalWidth, image.naturalHeight);
  const context = canvas.getContext("2d")!;
  context.drawImage(image, 0, 0);
  return { size: [canvas.width, canvas.height], rgb: [...context.getImageData(canvas.width / 2, canvas.height / 2, 1, 1).data.slice(0, 3)], png: image.src.startsWith("data:image/png;base64,") };
});

async function shots(page: Page, name: string) {
  mkdirSync(SHOTS, { recursive: true });
  for (const mode of ["dark", "light"]) {
    await page.evaluate((next) => {
      document.documentElement.dataset.theme = next === "light" ? "codara-daylight" : "codara-classic";
      document.documentElement.dataset.themeMode = next;
      document.documentElement.classList.toggle("light", next === "light");
    }, mode);
    await page.waitForTimeout(250);
    await page.screenshot({ path: join(SHOTS, `${name}-${mode}.png`) });
  }
}

test("browser tabs wear their site's icon, from safe addresses only, and keep it across a restart", async () => {
  test.setTimeout(240_000);
  const root = await mkdtemp(join(tmpdir(), "codara-site-icons-"));
  const home = join(root, "home");
  const cwd = join(root, "workspace");
  await mkdir(home, { recursive: true });
  await mkdir(cwd);
  await writeFile(join(home, "spark-state.json"), JSON.stringify({ activeWorkspaceId: "ws-icons", workspaces: [{ id: "ws-icons", name: "Acme web", cwd, color: "#42D6C7", workers: [] }] }));
  const sites = {
    png: await serve("/red-32x32.png"),
    svg: await serve("/blue.svg"),
    ico: await serve("/green.ico"),
    dark: await serve("/dark.png"),
    light: await serve("/light.png"),
    none: await serve(null),
    failing: await serve("/missing.png"),
    large: await serve("/huge.png"),
    html: await serve("/page.png"),
  };
  const local = await serve(null);
  // An advert that never finishes loading must not hold the icon back.
  const slow = await serve(null, (req, res) => {
    if (req.url === "/advert.jpg") return true;
    if (req.url !== "/") return false;
    res.writeHead(200, { "content-type": "text/html" }).end(`<!doctype html><title>Acme news</title><link rel="shortcut icon" href="/red-32x32.png"><img src="/advert.jpg">`);
    return true;
  });
  // Stands in for the internet: whatever name a page has, this answers for it.
  const proxy = await serve("/red-32x32.png", (req, res) => {
    const url = new URL(req.url!, "http://none.test");
    const page = (icon: string) => res.writeHead(200, { "content-type": "text/html" }).end(`<!doctype html><title>${url.hostname}</title><link rel="icon" href="${icon}">`);
    if (url.hostname === "direct.test" && url.pathname === "/") page(`${local.origin}/direct.png`);
    else if (url.hostname === "turned.test" && url.pathname === "/") page("/turn.png");
    else if (url.pathname === "/turn.png") res.writeHead(302, { location: `${local.origin}/turned.png` }).end();
    else return false;
    return true;
  });
  const launch = () => electron.launch({ args: ["--host-resolver-rules=MAP *.test ~NOTFOUND", "."], env: {
    ...process.env, CODARA_HOME_DIR: home, SPARK_HOME_DIR: home, SPARK_USER_DATA_DIR: home,
    SPARK_SKIP_LEGACY_MIGRATION: "1", SPARK_NO_SHELL_INTEGRATION: "1", SPARK_ALLOW_MULTI: "1",
  } });
  let app: ElectronApplication = await launch();
  try {
    let page = await app.firstWindow();
    // The window itself asks no site for anything.
    const asked: string[] = [];
    page.on("request", (request) => asked.push(request.url()));
    await page.setViewportSize({ width: 1500, height: 800 });
    await expect(page.getByText("Acme web", { exact: true }).first()).toBeVisible({ timeout: 30_000 });

    const ids: Record<string, string> = {};
    for (const [name, site] of Object.entries(sites)) {
      ids[name] = await newTab(page);
      await open(page, ids[name], `${site.origin}/`, "Acme home");
    }
    for (const [name, rgb] of [["png", RED], ["svg", [40, 80, 220]], ["ico", GREEN], ["dark", [36, 41, 47]], ["light", [255, 255, 255]]] as const) {
      await expect(tabIcon(page, ids[name]), name).toHaveCount(1);
      expect(await middle(page, ids[name]), name).toEqual({ size: [32, 32], rgb: [...rgb], png: true });
    }
    await expect(tabIcon(page, ids.dark)).toHaveAttribute("data-tone", "dark");
    await expect(tabIcon(page, ids.light)).toHaveAttribute("data-tone", "light");
    await expect(tabIcon(page, ids.png)).not.toHaveAttribute("data-tone");
    await expect.poll(() => [sites.none.hits, sites.failing.hits, sites.large.hits, sites.html.hits].map((hits) => hits.length)).toEqual([2, 2, 2, 2]);
    await page.waitForTimeout(500);
    for (const name of ["none", "failing", "large", "html"]) {
      await expect(tabIcon(page, ids[name]), name).toHaveCount(0);
      await expect(tabButton(page, ids[name]).locator("svg").first(), name).toBeVisible();
    }
    // The icon sits in the globe's box.
    const box = async (id: string) => (await tabButton(page, id).locator("span").filter({ has: page.locator("img.site-icon, svg") }).first().boundingBox())!.width;
    expect(await box(ids.png)).toBe(await box(ids.none));
    await tabButton(page, ids.svg).click();
    await expect(tabIcon(page, ids.dark)).toBeInViewport();
    await shots(page, "strip");
    await tabButton(page, ids.html).click();
    await page.getByRole("button", { name: "Search tabs" }).click();
    await expect(page.getByRole("listbox", { name: "Open tabs" }).locator("img.site-icon")).toHaveCount(5);
    await shots(page, "search");
    await page.keyboard.press("Escape");
    await openTabsView(page.locator(`[data-tab-content="${ids.html}"]`));
    await expect(page.getByTestId("preview-tabs-view").locator("img.site-icon")).toHaveCount(5);
    await shots(page, "tabs-view");
    await page.keyboard.press("Escape");

    // Within the site the icon stays in place; on another site it never does.
    await tabButton(page, ids.png).click();
    await tabIcon(page, ids.png).evaluate((node) => { (window as unknown as { kept: Element }).kept = node; });
    const pngHits = sites.png.hits.length;
    await open(page, ids.png, `${sites.png.origin}/orders`, "Acme orders");
    await page.waitForTimeout(500);
    expect(await tabIcon(page, ids.png).evaluate((node) => (window as unknown as { kept: Element }).kept === node)).toBe(true);
    // Chromium asks for no icon of its own here, and neither does Studio again.
    expect(sites.png.hits.slice(pngHits)).toEqual(["/orders"]);
    await open(page, ids.png, `${sites.none.origin}/`, "Acme home");
    await expect(tabIcon(page, ids.png)).toHaveCount(0);
    await open(page, ids.png, `${sites.ico.origin}/`, "Acme home");
    await expect(tabIcon(page, ids.png)).toHaveCount(1);
    expect((await middle(page, ids.png)).rgb).toEqual(GREEN);

    const news = await newTab(page);
    const newsAddress = page.locator(`[data-tab-content="${news}"]`).getByPlaceholder("http://localhost:3000");
    await newsAddress.fill(`${slow.origin}/`);
    await newsAddress.press("Enter");
    await expect(tabIcon(page, news)).toHaveCount(1);
    expect(slow.hits).toContain("/advert.jpg");

    // The page's proxy serves its icon too, and a page out there reaches
    // nothing on this computer through its icon, named or by a redirect.
    await app.evaluate(({ session }, port) => session.defaultSession.setProxy({ proxyRules: `http=127.0.0.1:${port}` }), proxy.port);
    const out = await newTab(page);
    await open(page, out, "http://shop.test/", "Acme home");
    await expect(tabIcon(page, out)).toHaveCount(1);
    await open(page, out, "http://direct.test/", "direct.test");
    await open(page, out, "http://turned.test/", "turned.test");
    await expect.poll(() => proxy.hits).toContain("http://turned.test/turn.png");
    await page.waitForTimeout(1_500);
    await expect(tabIcon(page, out)).toHaveCount(0);
    expect(local.hits).toEqual([]);
    await app.evaluate(({ session }) => session.defaultSession.setProxy({ mode: "direct" }));
    expect(asked.filter((url) => /^https?:/.test(url))).toEqual([]);
    // The page that draws SVG and ICO files is gone again.
    await expect.poll(() => app.evaluate(({ webContents }) => webContents.getAllWebContents().filter((wc) => wc.getURL() === "about:blank" && wc.getType() !== "webview").length), { timeout: 15_000 }).toBe(0);

    // After a restart with every site down, the icons are still there.
    await page.waitForTimeout(1_000);
    await app.close();
    await Promise.all(Object.values(sites).map((site) => site.close()));
    app = await launch();
    page = await app.firstWindow();
    await page.setViewportSize({ width: 1500, height: 800 });
    await expect(tabIcon(page, ids.svg)).toHaveCount(1, { timeout: 30_000 });
    expect((await middle(page, ids.svg)).rgb).toEqual([40, 80, 220]);
    await expect(tabIcon(page, ids.dark)).toHaveCount(1);
    await expect(tabIcon(page, ids.none)).toHaveCount(0);

    // Recent pages show them too, until cleared.
    const empty = page.locator(`[data-tab-content="${await newTab(page)}"]`);
    await expect(empty.locator(".bp-empty__icon img").first()).toBeVisible();
    await shots(page, "recent");
    await empty.getByRole("button", { name: "Clear recent pages" }).click();
    expect(await page.evaluate(() => localStorage.getItem("codara.browser.siteIcons"))).toBeNull();
  } finally {
    await app.close().catch(() => {});
    await Promise.all([...Object.values(sites), local, proxy, slow].map((site) => site.close().catch(() => {})));
    await rm(root, { recursive: true, force: true });
  }
});

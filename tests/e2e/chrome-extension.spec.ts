import { test, expect, type Page } from "@playwright/test";
import { _electron as electron, chromium, type BrowserContext, type Worker } from "playwright";
import { execFile, spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { cp, mkdtemp, mkdir, readFile, writeFile, rm } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createServer as createNetServer } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";

const { rpcRaw } = require("../../cli/lib/rpc.cjs");

const EXTENSION = resolve(__dirname, "../../extensions/chrome");
const CORA = resolve(__dirname, "../../cli/cora.cjs");
const MCP_SERVER = resolve(__dirname, "../../resources/codara-studio-mcp/server.js");
const SESSION = "ada-session-7f3c";

// The extension API inside the service worker and its pages.
declare const chrome: any;

// A site the user is signed in to: the session lives in an HttpOnly cookie,
// and /account only shows who is signed in when the browser sends it.
function accountSite(request: IncomingMessage, response: ServerResponse): void {
  const url = new URL(request.url ?? "/", "http://fixture");
  const signedIn = (request.headers.cookie ?? "").split(/;\s*/).includes(`session=${SESSION}`);
  if (url.pathname === "/login") {
    response.writeHead(302, { "Set-Cookie": `session=${SESSION}; HttpOnly; Path=/; SameSite=Lax`, Location: "/account" });
    response.end();
    return;
  }
  if (url.pathname === "/api/save") {
    response.writeHead(signedIn ? 200 : 401, { "Content-Type": "application/json" });
    response.end(JSON.stringify({ saved: url.searchParams.get("note") }));
    return;
  }
  if (url.pathname === "/strict") {
    // A strict page: no inline styles or scripts, Trusted Types, and a fixed
    // link at the bottom centre, where the agent's pill sits.
    response.writeHead(200, {
      "Content-Type": "text/html; charset=utf-8",
      "Content-Security-Policy": "default-src 'none'; style-src 'nonce-n0nce'; require-trusted-types-for 'script'",
    });
    response.end(`<!doctype html><title>Strict</title><style nonce="n0nce">#fixed{position:fixed;left:50%;bottom:14px;transform:translateX(-50%);width:320px;height:40px;display:block;background:#ddd}</style>
      <h1>Strict page</h1><a id="fixed" href="#clicked">Fixed link</a>`);
    return;
  }
  response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
  if (url.pathname === "/account") {
    response.end(signedIn
      ? `<!doctype html><title>Account</title><h1>Signed in as Ada</h1>
        <label>Note <input id="note"></label>
        <label>Attachment <input id="attachment" type="file"></label>
        <button id="save" onclick="fetch('/api/save?note='+encodeURIComponent(note.value)).then(r=>r.json()).then(j=>{out.innerHTML='<b id=done></b>';done.textContent='saved '+j.saved;console.warn('saved',j.saved)})">Save</button>
        <p id="out"></p><p id="keys"></p>
        <script>note.addEventListener('keydown',e=>{if(e.key==='Enter')keys.textContent='enter pressed'})</script>`
      : `<!doctype html><title>Sign in</title><h1>Please sign in</h1>`);
    return;
  }
  response.end(`<!doctype html><title>Public ${url.pathname}</title><h1>Public page</h1>`);
}

interface McpContent {
  type: string;
  text?: string;
  data?: string;
  mimeType?: string;
}

// The codara-studio MCP server over stdio, as Claude Code, Codex, Grok and
// Cora launch it: one JSON-RPC object per line each way.
function mcpClient(home: string): { call(method: string, params?: Record<string, unknown>): Promise<any>; tool(name: string, args: Record<string, unknown>): Promise<{ isError?: boolean; content: McpContent[] }>; close(): void } {
  const child: ChildProcessWithoutNullStreams = spawn(process.execPath, [MCP_SERVER], {
    env: { ...process.env, CODARA_HOME_DIR: home, SPARK_HOME_DIR: home, SPARK_USER_DATA_DIR: home, SPARK_MCP_MODE: "" },
    stdio: ["pipe", "pipe", "pipe"],
  });
  const waiting = new Map<number, { resolve(value: any): void; reject(error: Error): void }>();
  let buffered = "";
  let nextId = 1;
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    buffered += chunk;
    let index;
    while ((index = buffered.indexOf("\n")) >= 0) {
      const line = buffered.slice(0, index).trim();
      buffered = buffered.slice(index + 1);
      if (!line) continue;
      const message = JSON.parse(line);
      const waiter = typeof message.id === "number" ? waiting.get(message.id) : undefined;
      if (!waiter) continue;
      waiting.delete(message.id);
      if (message.error) waiter.reject(new Error(message.error.message));
      else waiter.resolve(message.result);
    }
  });
  const call = (method: string, params: Record<string, unknown> = {}) =>
    new Promise<any>((done, fail) => {
      const id = nextId++;
      waiting.set(id, { resolve: done, reject: fail });
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
  return {
    call,
    tool: (name, args) => call("tools/call", { name, arguments: args }),
    close: () => child.kill(),
  };
}

const textOf = (result: { content: McpContent[] }): string => result.content.filter((part) => part.type === "text").map((part) => part.text).join("\n");

// Extensions load only in a full Chromium: the headless shell Playwright also
// installs ignores --load-extension.
function fullChromium(): string | null {
  const expected = chromium.executablePath();
  if (existsSync(expected) && !expected.includes("headless_shell")) return expected;
  const cache = join(homedir(), process.platform === "darwin" ? "Library/Caches/ms-playwright" : ".cache/ms-playwright");
  const found = (existsSync(cache) ? readdirSync(cache) : [])
    .filter((name) => /^chromium-\d+$/.test(name))
    .flatMap((name) => ["chrome-linux64/chrome", "chrome-linux/chrome", "chrome-mac/Chromium.app/Contents/MacOS/Chromium", "chrome-mac-arm64/Chromium.app/Contents/MacOS/Chromium"].map((binary) => join(cache, name, binary)))
    .filter((candidate) => existsSync(candidate))
    .sort();
  return found.pop() ?? null;
}

// Chromium keeps an unpacked extension enabled only while chrome://extensions
// has Developer mode on, which a person's Load unpacked needs in the first
// place. One loaded over the protocol skips that check until it reloads
// itself, and then stays disabled in a fresh profile (codara-studio issue
// 240), so a profile that reloads one starts with Developer mode on.
async function developerModeProfile(dir: string): Promise<string> {
  await mkdir(join(dir, "Default"), { recursive: true });
  await writeFile(join(dir, "Default", "Preferences"), JSON.stringify({ extensions: { ui: { developer_mode: true } } }));
  return dir;
}

// The worker ignores a storage change made before it has loaded its own
// state, and Connect then pairs on the default ports, where the Codara of
// whoever runs the tests may be listening. So wait for the state, set the
// test's port, and see the worker took it before anything connects.
async function useLinkPort(worker: Worker, port: number, blockLocalhost = false): Promise<void> {
  await expect.poll(() => worker.evaluate(() => Boolean((self as unknown as { codara?: any }).codara?.state()))).toBe(true);
  await worker.evaluate(async ({ port, blockLocalhost }) => {
    const { blockedSites } = await chrome.storage.local.get({ blockedSites: "" });
    await chrome.storage.local.set(blockLocalhost ? { ports: [port], blockedSites: `${blockedSites}\nlocalhost` } : { ports: [port] });
  }, { port, blockLocalhost });
  await expect.poll(() => worker.evaluate(() => (self as unknown as { codara: any }).codara.state().ports)).toEqual([port]);
}

function freePort(): Promise<number> {
  return new Promise((done) => {
    const server = createNetServer();
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as { port: number };
      server.close(() => done(port));
    });
  });
}

async function tabIdOf(worker: Worker, urlPart: string): Promise<number> {
  return worker.evaluate(async (part) => {
    const tabs = await chrome.tabs.query({});
    const tab = tabs.find((candidate: { id?: number; url?: string }) => (candidate.url ?? "").includes(part));
    if (!tab?.id) throw new Error(`no tab on ${part}`);
    return tab.id;
  }, urlPart);
}

test("the Chrome extension pairs, shares one tab with agents, refuses the rest and unpairs", async () => {
  test.setTimeout(180_000);
  const executablePath = fullChromium();
  test.skip(!executablePath, "no Playwright Chromium installed");

  const root = await mkdtemp(join(tmpdir(), "codara-chrome-ext-"));
  const userDataDir = join(root, "home");
  const workspaceDir = join(root, "workspace");
  const profile = join(root, "chromium");
  await mkdir(userDataDir);
  await mkdir(workspaceDir);
  await writeFile(join(userDataDir, "spark-state.json"), JSON.stringify({
    activeWorkspaceId: "ws-chrome",
    workspaces: [{ id: "ws-chrome", name: "Chrome link", cwd: workspaceDir, color: "#42D6C7", workers: [] }],
  }));
  const site = createServer(accountSite);
  await new Promise<void>((done) => site.listen(0, "127.0.0.1", done));
  const sitePort = (site.address() as { port: number }).port;
  const origin = `http://127.0.0.1:${sitePort}`;
  const linkPort = await freePort();

  const app = await electron.launch({ args: ["."], env: {
    ...process.env,
    CODARA_HOME_DIR: userDataDir, SPARK_HOME_DIR: userDataDir, SPARK_USER_DATA_DIR: userDataDir,
    SPARK_SKIP_LEGACY_MIGRATION: "1", SPARK_NO_SHELL_INTEGRATION: "1", SPARK_ALLOW_MULTI: "1",
    CODARA_CHROME_LINK: "1", CODARA_CHROME_LINK_PORTS: String(linkPort),
  } });
  let browser: BrowserContext | null = null;
  const request = async (method: string, params: Record<string, unknown> = {}) => {
    const response = await rpcRaw({ home: userDataDir }, method, params, { timeoutMs: 20_000 });
    if (response.error) throw new Error(response.error.message);
    return response.result;
  };
  try {
    const codara: Page = await app.firstWindow();
    await codara.waitForLoadState("domcontentloaded");
    await expect(codara.getByText("Chrome link", { exact: true }).first()).toBeVisible();
    await expect.poll(async () => request("app.info").then(() => true).catch(() => false)).toBe(true);

    browser = await chromium.launchPersistentContext(await developerModeProfile(profile), {
      executablePath: executablePath ?? undefined,
      headless: true,
      args: [`--disable-extensions-except=${EXTENSION}`, `--load-extension=${EXTENSION}`],
    });
    const worker = browser.serviceWorkers()[0] ?? (await browser.waitForEvent("serviceworker", { timeout: 15_000 }));
    const extensionId = new URL(worker.url()).host;
    await useLinkPort(worker, linkPort, true);

    // The user signs in, and has two other tabs open.
    const account = await browser.newPage();
    await account.goto(`${origin}/login`);
    await expect(account.getByText("Signed in as Ada")).toBeVisible();
    const other = await browser.newPage();
    await other.goto(`${origin}/elsewhere`);
    const blocked = await browser.newPage();
    await blocked.goto(`http://localhost:${sitePort}/bank`);
    const accountTab = await tabIdOf(worker, "/account");
    const otherTab = await tabIdOf(worker, "/elsewhere");
    const blockedTab = await tabIdOf(worker, "localhost");

    // Pairing: Connect in the popup, the same code in Codara, Allow.
    const popupUrl = `chrome-extension://${extensionId}/popup.html?tab=${accountTab}`;
    let popup = await browser.newPage();
    await popup.goto(popupUrl);
    await popup.locator("#connect-button").click();
    await expect(popup.locator("#pairing-code")).toHaveText(/^\d{3} \d{3}$/, { timeout: 10_000 });
    const code = (await popup.locator("#pairing-code").textContent()) ?? "";
    const prompt = codara.locator("[data-chrome-pairing]");
    await expect(prompt).toBeVisible();
    await expect(prompt.getByLabel("Pairing code")).toHaveText(code);
    await prompt.getByRole("button", { name: "Allow" }).click();
    await expect(prompt).toHaveCount(0);
    await expect(popup.locator("#status-text")).toHaveText(/^Studio \d/);
    await expect(popup.locator("#status")).toHaveAttribute("title", /Connected to Codara/);

    // The service worker loses its socket (suspended, or Codara restarted):
    // it reconnects on its own, both sides proving the pairing.
    expect(await worker.evaluate(() => {
      const { link } = (self as unknown as { codara: any }).codara;
      link.lost();
      return link.status.state;
    })).toBe("offline");
    await expect.poll(() => worker.evaluate(() => (self as unknown as { codara: any }).codara.link.status.state), { timeout: 15_000 }).toBe("connected");

    // Nothing is shared yet.
    await expect(request("preview.snapshot", { tabId: `chrome:${accountTab}` })).rejects.toThrow(/is not shared with agents/);

    // The user shares the signed-in tab from the popup.
    // The tab's id shows under its title: one button shares the tab and copies it.
    await expect(popup.locator("#tab-id")).toHaveText(`chrome:${accountTab}`);
    await expect(popup.locator("#copy-id")).toHaveText("Share and copy id");
    await popup.locator("#copy-id").click();
    await expect(popup.locator("#share-tab")).toBeChecked();
    await expect(popup.locator("#copy-id")).toHaveText(/Copy tab id|Copied/);
    await expect(popup.locator("#tab-id")).toHaveText(`chrome:${accountTab}`);

    // Sharing every tab asks inside the popup (a native confirm is clipped
    // by the popup's size); cancelling leaves it off.
    const everything = popup.getByRole("radio", { name: "Everything" });
    await everything.click();
    await expect(popup.locator("#ask")).toBeVisible();
    await popup.locator("#ask-no").click();
    await expect(popup.locator("#ask")).toBeHidden();
    await expect(everything).toHaveAttribute("aria-checked", "false");
    // Allowing after the popup's 1 s refresh redrew the choice still picks it.
    await everything.click();
    await popup.waitForTimeout(1_500);
    await popup.locator("#ask-yes").click();
    await expect(everything).toHaveAttribute("aria-checked", "true");
    await expect.poll(() => popup.evaluate(() => chrome.runtime.sendMessage({ type: "state" }).then((view: { shareAll: boolean }) => view.shareAll))).toBe(true);
    await popup.getByRole("radio", { name: "Tabs I pick" }).click();
    await expect.poll(() => popup.evaluate(() => chrome.runtime.sendMessage({ type: "state" }).then((view: { shareAll: boolean }) => view.shareAll))).toBe(false);
    await expect.poll(async () => {
      const { tabs } = await request("preview.list");
      return tabs.filter((tab: { kind?: string }) => tab.kind === "chrome").map((tab: { id: string }) => tab.id);
    }).toEqual([`chrome:${accountTab}`]);

    // The agent drives it with the browser tools, signed in as the user.
    const tabId = `chrome:${accountTab}`;
    const snapshot = await request("preview.snapshot", { tabId });
    expect(JSON.stringify(snapshot)).toContain("Signed in as Ada");
    await request("preview.type", { tabId, selector: "#note", text: "from the agent" });
    await request("preview.click", { tabId, selector: "#save" });
    await request("preview.wait_for", { tabId, selector: "#done" });
    await expect(account.locator("#out")).toHaveText("saved from the agent");
    await request("preview.press_key", { tabId, selector: "#note", key: "Enter" });
    expect(await request("preview.evaluate", { tabId, code: "document.querySelector('#keys').textContent" })).toMatchObject({ value: "enter pressed" });
    // Signed in, yet the session cookie itself stays out of reach.
    expect(await request("preview.evaluate", { tabId, code: "document.cookie" })).toMatchObject({ value: "" });
    const consoleResult = await request("preview.console", { tabId });
    expect(JSON.stringify(consoleResult)).toContain("saved");
    const network = await request("preview.network", { tabId });
    expect(JSON.stringify(network)).toContain("/api/save");
    expect(JSON.stringify(network)).not.toContain(SESSION);
    // Screenshots default to a compact JPEG (docs/mcp-tools.md).
    const shot = await request("preview.screenshot", { tabId });
    expect(shot.dataUrl).toMatch(/^data:image\/jpeg;base64,/);
    expect(await worker.evaluate((id) => chrome.action.getBadgeText({ tabId: id }), accountTab)).toBe("AI");

    // The same tools from a shell agent, through cora tool.
    const { stdout } = await promisify(execFile)(process.execPath, [CORA, "tool", "preview_screenshot", "--tabId", tabId, "--home", userDataDir], {
      env: { ...process.env, CODARA_HOME_DIR: userDataDir },
      timeout: 30_000,
    });
    const saved = JSON.parse(stdout.trim().split("\n")[0]);
    expect(saved).toMatchObject({ tabId, url: `${origin}/account`, mimeType: "image/jpeg" });
    expect(existsSync(saved.path), stdout).toBe(true);

    // The same tools through the MCP server over stdio, on the tab while it
    // sits in the background of its window: another tab is in front.
    const mcp = mcpClient(userDataDir);
    try {
      await mcp.call("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "e2e", version: "1" } });
      const roster = await mcp.call("tools/list");
      const names = roster.tools.map((tool: { name: string }) => tool.name);
      expect(names).toEqual(expect.arrayContaining(["codara_preview_chrome", "codara_preview_list", "codara_preview_snapshot", "codara_preview_screenshot", "codara_preview_run"]));
      expect(JSON.stringify(roster.tools.filter((tool: { name: string }) => tool.name.startsWith("codara_preview_")))).not.toMatch(/claude/i);

      const windowId = await worker.evaluate((id) => chrome.tabs.get(id).then((tab: { windowId: number }) => tab.windowId), accountTab);
      await worker.evaluate((id) => chrome.tabs.create({ windowId: id, url: "about:blank", active: true }), windowId);
      const isActive = () => worker.evaluate((id) => chrome.tabs.get(id).then((tab: { active: boolean }) => tab.active), accountTab);
      await expect.poll(isActive).toBe(false);

      const status = await mcp.tool("codara_preview_chrome", { action: "status" });
      expect(status.isError).toBeFalsy();
      expect(JSON.parse(textOf(status))).toMatchObject({ connected: true, tabs: [{ id: tabId, kind: "chrome", url: `${origin}/account` }] });
      const listedTabs = JSON.parse(textOf(await mcp.tool("codara_preview_list", {}))).tabs;
      expect(listedTabs).toEqual(expect.arrayContaining([expect.objectContaining({ id: tabId, kind: "chrome", title: "Account", url: `${origin}/account` })]));

      const typed = await mcp.tool("codara_preview_type", { tabId, selector: "#note", text: "in the background", clearFirst: true });
      expect(typed.isError, textOf(typed)).toBeFalsy();
      const batch = await mcp.tool("codara_preview_run", {
        tabId,
        steps: [
          { action: "click", selector: "#save" },
          { action: "wait_for", selector: "#done" },
          { action: "evaluate", code: "document.querySelector('#out').textContent" },
        ],
      });
      expect(batch.isError, textOf(batch)).toBeFalsy();
      expect(textOf(batch)).toContain("saved in the background");
      expect(await isActive()).toBe(false);

      const picture = await mcp.tool("codara_preview_screenshot", { tabId });
      expect(picture.isError, textOf(picture)).toBeFalsy();
      const image = picture.content.find((part) => part.type === "image");
      expect(image?.data?.length ?? 0).toBeGreaterThan(100);
      const pictureMeta = JSON.parse(textOf(picture));
      expect(pictureMeta).toMatchObject({ tabId, url: `${origin}/account` });
      expect(pictureMeta.path.startsWith(join(userDataDir, "workspace-data"))).toBe(true);
      expect(existsSync(pictureMeta.path)).toBe(true);
      expect(JSON.stringify(picture)).not.toContain(SESSION);
    } finally {
      mcp.close();
    }

    // The agent on the page: pointer, glow and pill in a closed shadow root
    // hung off <html>, in the user's view and never in the agent's.
    const overlays = () => account.evaluate(() => Array.from(document.documentElement.children).filter((el) => el.tagName === "DIV" && el.getAttribute("aria-hidden") === "true" && el.shadowRoot === null).length);
    const agentShot = async () => (await request("preview.screenshot", { tabId, format: "png" })).dataUrl as string;
    // No caret blinking between the pictures compared below.
    await request("preview.evaluate", { tabId, code: "document.activeElement?.blur(); true" });
    await request("preview.click", { tabId, selector: "h1" });
    await expect.poll(overlays).toBe(1);
    expect(JSON.stringify(await request("preview.snapshot", { tabId }))).not.toContain("working");
    expect(JSON.stringify(await request("preview.evaluate", { tabId, code: "document.body.innerText" }))).not.toContain("working");
    const shown = { agent: await agentShot(), user: await account.screenshot() };
    await codara.evaluate(() => (window as unknown as { spark: any }).spark.chromeLink.setPresence({ overlay: false }));
    await expect.poll(overlays).toBe(0);
    expect(await agentShot()).toBe(shown.agent);
    expect((await account.screenshot()).equals(shown.user)).toBe(false);
    // Back on: it survives a reload, and Stop on the pill refuses this agent
    // on this tab until the user gives it back from the popup.
    await codara.evaluate(() => (window as unknown as { spark: any }).spark.chromeLink.setPresence({ overlay: true }));
    await expect.poll(() => worker.evaluate(() => (self as unknown as { codara: any }).codara.state().presence.overlay)).toBe(true);
    await request("preview.click", { tabId, selector: "h1" });
    await account.reload();
    await expect.poll(overlays, { timeout: 5_000 }).toBe(1);
    // The user's own mouse and keys go through it to the page.
    await account.locator("#note").click();
    await account.keyboard.type("mine");
    await expect(account.locator("#note")).toHaveValue("mine");
    const pillButton = async () => {
      const page = await browser!.newCDPSession(account);
      const { root } = await page.send("DOM.getDocument", { depth: -1, pierce: true });
      // The style the extension's DOM event filter knows the host by (isPresenceNode).
      const html: any = (root as any).children.find((node: any) => node.nodeName === "HTML");
      const host: any = html.children.find((node: any) => node.shadowRoots?.[0]?.shadowRootType === "closed");
      expect(host.attributes[host.attributes.indexOf("style") + 1]).toContain("z-index: 2147483647 !important");
      const find = (node: any): any => node.nodeName === "BUTTON" && node.attributes?.includes("tabindex") ? node : [...(node.children ?? []), ...(node.shadowRoots ?? [])].map(find).find(Boolean);
      const button = find(root);
      const box = button ? await page.send("DOM.getBoxModel", { backendNodeId: button.backendNodeId }).catch(() => null) : null;
      await page.detach();
      const content = box?.model.content;
      return content ? { x: (content[0] + content[2]) / 2, y: (content[1] + content[5]) / 2 } : null;
    };
    const stop = await pillButton();
    await account.mouse.click(stop!.x, stop!.y);
    // Pressing Stop leaves the user's focus where it was.
    await expect(account.locator("#note")).toBeFocused();
    const asAgent = (params: Record<string, unknown> = {}) => request("preview.snapshot", { tabId, ...params }).then(() => "allowed", (error) => String(error));
    await expect.poll(() => asAgent()).toMatch(/The user stopped .* from using browser tab chrome:\d+ and took it back/);
    // Once Codara confirms, the pill has no button (no Undo on the page) and says where to give it back.
    await expect.poll(pillButton).toBeNull();
    // Another agent on the same tab is not stopped, and gets its own pill.
    expect(await asAgent({ callerPid: 999991 })).toBe("allowed");
    expect(await pillButton()).not.toBeNull();
    // The stop survives the link dropping and coming back.
    await worker.evaluate(() => (self as unknown as { codara: any }).codara.link.socket?.close());
    await expect.poll(async () => (await request("preview.chrome", { action: "status" })).connected, { timeout: 15_000 }).toBe(true);
    expect(await asAgent()).toMatch(/The user stopped/);
    // Give back lives in the popup (and Settings > Browser).
    await popup.reload();
    await expect(popup.locator("#tab-stopped")).toContainText("You stopped");
    await popup.locator("#tab-stopped button", { hasText: "Give back" }).click();
    await expect.poll(() => asAgent()).toBe("allowed");
    await expect(popup.locator("#tab-stopped")).toBeHidden();

    // Codara owns the stop list; the extension's copy follows it.
    const extension = () => worker.evaluate((id) => {
      const state = (self as unknown as { codara: any }).codara.state();
      return { stopped: (state.stoppedAgents[id] ?? []).length, pending: state.pendingStops.length };
    }, accountTab);
    const stopOnPage = async () => {
      await request("preview.click", { tabId, selector: "h1" });
      await expect.poll(pillButton, { timeout: 5_000 }).not.toBeNull();
      const button = await pillButton();
      await account.mouse.click(button!.x, button!.y);
    };
    // Unshare then reshare ends the stop on both sides: the agent works with its pointer again.
    await stopOnPage();
    await expect.poll(() => asAgent()).toMatch(/The user stopped/);
    await expect.poll(extension).toEqual({ stopped: 1, pending: 0 });
    await popup.reload();
    await popup.locator("#share-tab").uncheck();
    await expect.poll(extension).toEqual({ stopped: 0, pending: 0 });
    await popup.locator("#share-tab").check();
    await expect.poll(() => asAgent()).toBe("allowed");
    await request("preview.click", { tabId, selector: "h1" });
    await expect.poll(pillButton, { timeout: 5_000 }).not.toBeNull();
    // Stop pressed while Codara cannot be reached: kept, the tab relays nothing,
    // and Codara gets it first thing after the reconnect.
    await worker.evaluate(() => {
      const link = (self as unknown as { codara: any }).codara.link;
      link.realSend = link.send;
      link.send = () => false;
    });
    const button = await pillButton();
    await account.mouse.click(button!.x, button!.y);
    await expect.poll(extension).toEqual({ stopped: 0, pending: 1 });
    await worker.evaluate(() => {
      const link = (self as unknown as { codara: any }).codara.link;
      link.send = link.realSend;
      link.disconnect("idle");
      void link.connect();
    });
    await expect.poll(extension, { timeout: 15_000 }).toEqual({ stopped: 1, pending: 0 });
    await expect.poll(() => asAgent()).toMatch(/The user stopped/);
    // Give back from Codara while the extension is away: its copy is replaced on reconnect.
    await worker.evaluate(() => (self as unknown as { codara: any }).codara.link.disconnect("idle"));
    const studioState = () => codara.evaluate(() => (window as unknown as { spark: any }).spark.chromeLink.state());
    await expect.poll(async () => (await studioState()).browsers[0].connected).toBe(false);
    const key = (await studioState()).browsers[0].linkId as string;
    expect(await extension()).toEqual({ stopped: 1, pending: 0 });
    const agentKey = await worker.evaluate((id) => (self as unknown as { codara: any }).codara.state().stoppedAgents[id][0].key as string, accountTab);
    await codara.evaluate(([linkId, tab, agent]) => (window as unknown as { spark: any }).spark.chromeLink.giveBack(linkId, tab, agent), [key, accountTab, agentKey] as const);
    await worker.evaluate(() => void (self as unknown as { codara: any }).codara.link.connect());
    await expect.poll(extension, { timeout: 15_000 }).toEqual({ stopped: 0, pending: 0 });
    await expect.poll(() => asAgent()).toBe("allowed");

    // A strict page (CSP without inline styles, Trusted Types) still gets a
    // styled pill, and a click by selector on a fixed link under the pill lands.
    await request("preview.navigate", { tabId, url: `${origin}/strict` });
    await request("preview.snapshot", { tabId });
    await expect.poll(overlays, { timeout: 5_000 }).toBe(1);
    const pill = await pillButton();
    const viewport = account.viewportSize()!;
    expect(pill!.y).toBeGreaterThan(viewport.height - 60);
    expect(Math.abs(pill!.x - viewport.width / 2)).toBeLessThan(120);
    await request("preview.click", { tabId, selector: "#fixed" });
    await expect.poll(() => account.evaluate(() => location.hash)).toBe("#clicked");
    // A recording that outlives the pill's idle clear stays overlay-free until it stops.
    await request("preview.record", { tabId });
    await expect.poll(overlays).toBe(0);
    await account.waitForTimeout(9_500);
    await request("preview.click", { tabId, selector: "h1" });
    await account.waitForTimeout(800);
    expect(await overlays()).toBe(0);
    await request("preview.record", { tabId, stop: true });
    await expect.poll(overlays, { timeout: 5_000 }).toBe(1);
    // A full-page capture leaves it out too.
    const full = await request("preview.screenshot", { tabId, format: "png", fullPage: true });
    expect(String(full.dataUrl ?? "").length).toBeGreaterThan(100);
    await expect.poll(overlays).toBe(1);
    // The overlay's own world is not the agent's.
    const frameId = (await request("preview.cdp", { tabId, method: "Page.getFrameTree" })).result?.frameTree?.frame?.id ?? "main";
    expect(await request("preview.cdp", { tabId, method: "Page.createIsolatedWorld", params: { frameId, worldName: "codara-presence" } }).then(() => "allowed", (error) => String(error))).toMatch(/reserved by the Codara extension|not available on a tab of your own browser/);
    await request("preview.navigate", { tabId, url: `${origin}/account` });
    await agentShot();

    // Codara logs who did what, and the popup names the agent.
    const state = await codara.evaluate(() => (window as unknown as { spark: any }).spark.chromeLink.state());
    const tools = state.activity.filter((entry: { tab: string }) => entry.tab === tabId).map((entry: { tool: string }) => entry.tool);
    expect(tools).toEqual(expect.arrayContaining(["codara_preview_snapshot", "codara_preview_type", "codara_preview_click", "codara_preview_screenshot"]));
    await expect(popup.locator("#tab-usage")).toContainText("took a screenshot");
    await expect(popup.locator("#tab-agent-name")).not.toBeEmpty();

    // Tabs in the user's browser: opening needs the popup's switch, and an
    // agent closes only tabs it opened or the user shared.
    expect(await request("preview.chrome", { action: "status" })).toMatchObject({ connected: true, browsers: [{ sharedTabs: 1, mayOpenTabs: false }] });
    await expect(request("preview.chrome", { action: "open", url: `${origin}/opened` })).rejects.toThrow(/Open new tabs in a group/);
    await popup.locator("#allow-open").check();
    await expect.poll(async () => (await request("preview.chrome", { action: "status" })).browsers[0].mayOpenTabs).toBe(true);
    const opened = await request("preview.chrome", { action: "open", url: `${origin}/opened` });
    expect(opened).toMatchObject({ ok: true, url: `${origin}/opened`, title: "Public /opened" });
    // Without a group the tab still lands in one, named like the workspace.
    const groupTitle = await worker.evaluate(async (id) => {
      const tab = await chrome.tabs.get(id);
      return tab.groupId >= 0 ? (await chrome.tabGroups.get(tab.groupId)).title : null;
    }, Number(String(opened.tabId).replace(/^chrome:/, "")));
    expect(groupTitle).toBe("Chrome link");
    expect(opened.group).toBe("Chrome link");
    expect(JSON.stringify(await request("preview.snapshot", { tabId: opened.tabId }))).toContain("Public page");
    await request("preview.chrome", { action: "activate", tabId });
    expect(await worker.evaluate((id) => chrome.tabs.get(id).then((tab: { active: boolean }) => tab.active), accountTab)).toBe(true);
    await expect(request("preview.chrome", { action: "close", tabId: `chrome:${otherTab}` })).rejects.toThrow(/not shared with agents/);
    // codara_preview_close takes a chrome: tabId too.
    expect(await request("preview.close", { tabId: opened.tabId })).toMatchObject({ ok: true, tabId: opened.tabId, closed: true });
    await expect.poll(() => browser?.pages().some((page) => page.url().endsWith("/opened"))).toBe(false);
    await expect(account.getByText("Signed in as Ada")).toBeVisible();
    const spare = await browser.newPage();
    await spare.goto(`${origin}/spare`);
    const spareTab = await tabIdOf(worker, "/spare");
    await worker.evaluate((id) => (self as unknown as { codara: any }).codara.handlePopup({ type: "shareTab", tabId: id, on: true }), spareTab);
    await expect.poll(async () => (await request("preview.list")).tabs.some((tab: { id: string }) => tab.id === `chrome:${spareTab}`)).toBe(true);
    expect(await request("preview.chrome", { action: "close", tabId: `chrome:${spareTab}` })).toMatchObject({ ok: true, closed: true });
    await expect.poll(() => spare.isClosed()).toBe(true);

    // An unshared tab, and a shared tab on a blocked site, are refused.
    await expect(request("preview.snapshot", { tabId: `chrome:${otherTab}` })).rejects.toThrow(/is not shared with agents/);
    await worker.evaluate((id) => (self as unknown as { codara: any }).codara.handlePopup({ type: "shareTab", tabId: id, on: true }), blockedTab);
    await expect(request("preview.snapshot", { tabId: `chrome:${blockedTab}` })).rejects.toThrow(/blocked/);
    await expect(request("preview.close", { tabId: `chrome:${blockedTab}` })).rejects.toThrow(/blocked/);
    await expect(request("preview.navigate", { tabId, url: `http://localhost:${sitePort}/bank` })).rejects.toThrow(/blocked/);
    await expect(account.getByText("Signed in as Ada")).toBeVisible();

    // A navigation answers once the page loaded, not after a timeout.
    const navigateStarted = Date.now();
    expect(await request("preview.navigate", { tabId, url: `${origin}/account?again` })).toMatchObject({ url: `${origin}/account?again`, title: "Account" });
    expect(Date.now() - navigateStarted).toBeLessThan(8_000);

    // A page that sends the shared tab to a blocked site loses the agent
    // there, and gets it back once the tab is on an allowed site again.
    await request("preview.evaluate", { tabId, code: `setTimeout(() => { location.href = "http://localhost:${sitePort}/bank"; }, 50); true` });
    await expect.poll(() => request("preview.snapshot", { tabId }).then(() => "allowed", (error) => String(error))).toMatch(/blocked/);
    // Playwright's own client stays attached to every page, so the extension's
    // record says whether the agent's debugger let go.
    const agentAttached = () => worker.evaluate((id) => (self as unknown as { codara: any }).codara.state().attached.includes(id), accountTab);
    await expect.poll(agentAttached).toBe(false);
    await account.goto(`${origin}/account`);
    await expect.poll(async () => JSON.stringify(await request("preview.snapshot", { tabId }).catch((error) => String(error))), { timeout: 15_000 }).toContain("Signed in as Ada");
    expect(await agentAttached()).toBe(true);

    // Chrome stops an idle MV3 service worker. The extension comes back on
    // its own (the alarm or the next event), pairs again with its stored
    // token and the shared tab works without the user doing anything.
    const browserCdp = await browser.newCDPSession(other);
    const { targetInfos } = await browserCdp.send("Target.getTargets");
    const serviceWorker = targetInfos.find((info: { type: string; url: string }) => info.type === "service_worker" && info.url.startsWith(`chrome-extension://${extensionId}/`));
    expect(serviceWorker).toBeTruthy();
    await browserCdp.send("Target.closeTarget", { targetId: (serviceWorker as { targetId: string }).targetId });
    await expect.poll(async () => (await codara.evaluate(() => (window as unknown as { spark: any }).spark.chromeLink.state())).browsers[0].connected, { timeout: 15_000 }).toBe(false);
    await popup.reload();
    await expect.poll(async () => (await codara.evaluate(() => (window as unknown as { spark: any }).spark.chromeLink.state())).browsers[0].connected, { timeout: 60_000 }).toBe(true);
    await expect.poll(async () => JSON.stringify(await request("preview.snapshot", { tabId }).catch((error) => String(error))), { timeout: 15_000 }).toContain("Signed in as Ada");

    // Unpacked extensions start with file access. Changing the switch
    // reloads the worker and clears the tabs shared for this session.
    const details = await browser.newPage();
    await details.goto(`chrome://extensions/?id=${extensionId}`);
    const fileAccess = details.locator("extensions-detail-view #allow-on-file-urls");
    const path = join(workspaceDir, "attachment.txt");
    await writeFile(path, "example attachment");
    const upload = () => request("preview.upload", { tabId, selector: "#attachment", paths: [path] });
    for (const allowed of [false, true]) {
      const restarted = browser.waitForEvent("serviceworker", { predicate: (w) => w.url() === worker.url(), timeout: 15_000 });
      await fileAccess.click();
      await restarted;
      popup = await browser.newPage();
      await popup.goto(popupUrl);
      await expect(popup.locator("#status-text")).toHaveText(/^Studio \d/, { timeout: 15_000 });
      expect(await popup.evaluate(() => chrome.extension.isAllowedFileSchemeAccess())).toBe(allowed);
      await popup.locator("#share-tab").check();
      await expect.poll(async () => (await request("preview.list")).tabs.some((tab: { id: string }) => tab.id === tabId)).toBe(true);
      if (!allowed) {
        await expect(upload()).rejects.toThrow(/Allow access to file URLs/);
        expect(await account.locator("#attachment").evaluate((el: HTMLInputElement) => el.files?.length)).toBe(0);
      } else {
        await upload();
        expect(await account.locator("#attachment").evaluate((el: HTMLInputElement) => el.files?.[0].text())).toBe("example attachment");
      }
    }

    // Disconnect in Codara: the extension forgets its token and every tab is out of reach.
    const linkId = state.browsers[0].linkId;
    await codara.evaluate((id) => (window as unknown as { spark: any }).spark.chromeLink.disconnect(id), linkId);
    await expect(popup.locator("#status-text")).toHaveText("Not connected");
    // Playwright does not hand over a restarted worker; the popup reaches the same extension APIs.
    expect(await popup.evaluate(() => chrome.storage.local.get({ token: null }).then((stored: { token: string | null }) => stored.token))).toBeNull();
    await expect(request("preview.snapshot", { tabId })).rejects.toThrow(/No Chrome browser is connected/);
    const { tabs } = await request("preview.list");
    expect(tabs.some((tab: { kind?: string }) => tab.kind === "chrome")).toBe(false);
    await expect.poll(() => popup.evaluate((id) => chrome.action.getBadgeText({ tabId: id }), accountTab)).not.toBe("AI");
  } finally {
    await browser?.close().catch(() => undefined);
    await app.close();
    await new Promise((done) => site.close(done));
    await rm(root, { recursive: true, force: true });
  }
});

// The shots of Settings > Browser for an older extension, at the minimum and
// the default width; CODARA_CHROME_UPDATE_SHOTS=<dir> keeps them.
const UPDATE_WIDTHS = [720, 1280] as const;

for (const theme of ["codara-daylight", "codara-classic"] as const) {
  test(`an older extension is never changed by itself: Settings asks, and Update extension updates it (${theme})`, async ({}, testInfo) => {
    test.setTimeout(150_000);
    const executablePath = fullChromium();
    test.skip(!executablePath, "no Playwright Chromium installed");

    const root = await mkdtemp(join(tmpdir(), "codara-chrome-update-"));
    const userDataDir = join(root, "home");
    const workspaceDir = join(root, "workspace");
    const profile = join(root, "chromium");
    // The user loaded Codara's folder some time ago; this Codara ships a newer extension.
    const folder = join(userDataDir, "chrome-extension");
    await mkdir(workspaceDir, { recursive: true });
    await cp(EXTENSION, folder, { recursive: true });
    const manifest = JSON.parse(await readFile(join(EXTENSION, "manifest.json"), "utf8"));
    await writeFile(join(folder, "manifest.json"), JSON.stringify({ ...manifest, version: "1.0.0" }));
    const folderVersion = async () => JSON.parse(await readFile(join(folder, "manifest.json"), "utf8")).version;
    await writeFile(join(userDataDir, "spark-state.json"), JSON.stringify({
      activeWorkspaceId: "ws-chrome",
      workspaces: [{ id: "ws-chrome", name: "Chrome link", cwd: workspaceDir, color: "#42D6C7", workers: [] }],
    }));
    await writeFile(join(userDataDir, "spark-preferences.json"), JSON.stringify({ theme }));
    const shots = process.env.CODARA_CHROME_UPDATE_SHOTS || testInfo.outputPath("shots");
    await mkdir(shots, { recursive: true });
    const site = createServer(accountSite);
    await new Promise<void>((done) => site.listen(0, "127.0.0.1", done));
    const origin = `http://127.0.0.1:${(site.address() as { port: number }).port}`;
    const linkPort = await freePort();

    const app = await electron.launch({ args: ["."], env: {
      ...process.env,
      CODARA_HOME_DIR: userDataDir, SPARK_HOME_DIR: userDataDir, SPARK_USER_DATA_DIR: userDataDir,
      SPARK_SKIP_LEGACY_MIGRATION: "1", SPARK_NO_SHELL_INTEGRATION: "1", SPARK_ALLOW_MULTI: "1",
      CODARA_CHROME_LINK: "1", CODARA_CHROME_LINK_PORTS: String(linkPort),
    } });
    let browser: BrowserContext | null = null;
    const linkState = (codara: Page) => codara.evaluate(() => (window as unknown as { spark: any }).spark.chromeLink.state());
    try {
      const codara: Page = await app.firstWindow();
      await codara.setViewportSize({ width: 1280, height: 860 });
      await codara.waitForLoadState("domcontentloaded");
      await expect(codara.getByText("Chrome link", { exact: true }).first()).toBeVisible();
      await expect.poll(async () => (await linkState(codara)).port).toBe(linkPort);
      // Starting Codara left the folder as it was.
      expect(await folderVersion()).toBe("1.0.0");

      // Loaded the way the user's Load unpacked does, from Codara's folder.
      browser = await chromium.launchPersistentContext(await developerModeProfile(profile), {
        executablePath: executablePath ?? undefined,
        headless: true,
        ignoreDefaultArgs: ["--disable-extensions"],
        args: ["--enable-unsafe-extension-debugging"],
      });
      const cdp = await browser.browser()!.newBrowserCDPSession();
      const { id: extensionId } = (await cdp.send("Extensions.loadUnpacked" as any, { path: folder })) as { id: string };
      const ours = (candidate: Worker) => candidate.url().startsWith(`chrome-extension://${extensionId}/`);
      const worker = browser.serviceWorkers().find(ours) ?? (await browser.waitForEvent("serviceworker", { predicate: ours, timeout: 15_000 }));
      await useLinkPort(worker, linkPort);

      const popup = await browser.newPage();
      await popup.goto(`chrome-extension://${extensionId}/popup.html`);
      await popup.locator("#connect-button").click();
      await expect(popup.locator("#pairing-code")).toHaveText(/^\d{3} \d{3}$/, { timeout: 10_000 });
      await codara.locator("[data-chrome-pairing]").getByRole("button", { name: "Allow" }).click();
      await expect.poll(() => worker.evaluate(() => (self as unknown as { codara: any }).codara.link.status.state), { timeout: 15_000 }).toBe("connected");

      // Connected, and nothing asked it to reload: the same worker, no reload remembered, the folder unchanged.
      await codara.waitForTimeout(3_000);
      expect(browser.serviceWorkers().filter(ours)).toEqual([worker]);
      expect((await worker.evaluate(() => (self as unknown as { codara: any }).codara.state())).lastReload).toBeNull();
      expect(await folderVersion()).toBe("1.0.0");
      // The id Codara works out for its folder is the one Chromium gave it.
      const state = await linkState(codara);
      expect(state.browsers[0]).toMatchObject({ connected: true, extensionId, extensionVersion: "1.0.0", extensionUpdate: "available" });

      // The user shares a tab, which the extension keeps only for this browser session.
      const page = await browser.newPage();
      await page.goto(`${origin}/shared`);
      const sharedTab = await tabIdOf(worker, "/shared");
      await worker.evaluate((id) => (self as unknown as { codara: any }).codara.handlePopup({ type: "shareTab", tabId: id, on: true }), sharedTab);
      const sharedUrls = async (linkId: string) =>
        ((await linkState(codara)).browsers as { linkId: string; tabs: { url: string }[] }[]).find((entry) => entry.linkId === linkId)?.tabs.map((tab) => tab.url);
      await expect.poll(() => sharedUrls(state.browsers[0].linkId)).toEqual([`${origin}/shared`]);

      // Settings > Browser shows both versions and asks.
      await codara.getByRole("button", { name: "Settings", exact: true }).first().click({ force: true });
      const settings = codara.getByRole("dialog", { name: "Settings" });
      await settings.getByRole("combobox", { name: "Search settings" }).fill("paired browsers");
      await expect(settings.locator("[data-search-result]").first()).toBeVisible();
      await codara.keyboard.press("Enter");
      await expect(settings.locator(".st-topbar__title")).toHaveText("Browser");
      const row = settings.locator('[data-setting-anchor="Paired browsers"]');
      const notice = row.locator('[data-chrome-extension-update="available"]');
      await expect(notice).toContainText(`This browser runs extension 1.0.0, Codara ships ${manifest.version}.`);
      await expect(notice).toContainText(`Update extension copies ${manifest.version} into Codara's extension folder, which every browser that loaded it uses, and restarts the extension in this browser`);
      expect(await notice.textContent()).not.toMatch(/[\u2013\u2014]/);
      for (const width of UPDATE_WIDTHS) {
        await codara.setViewportSize({ width, height: 860 });
        await row.evaluate((el) => el.scrollIntoView({ block: "start" }));
        await row.screenshot({ path: join(shots, `extension-update-${width}-${theme}.png`), animations: "disabled" });
      }
      await codara.setViewportSize({ width: 1280, height: 860 });

      // A second browser loaded the same folder (same path, same id) and paired too.
      const second = await chromium.launchPersistentContext(await developerModeProfile(join(root, "chromium-2")), {
        executablePath: executablePath ?? undefined,
        headless: true,
        ignoreDefaultArgs: ["--disable-extensions"],
        args: ["--enable-unsafe-extension-debugging"],
      });
      try {
        const secondCdp = await second.browser()!.newBrowserCDPSession();
        expect(((await secondCdp.send("Extensions.loadUnpacked" as any, { path: folder })) as { id: string }).id).toBe(extensionId);
        const secondWorker = second.serviceWorkers().find(ours) ?? (await second.waitForEvent("serviceworker", { predicate: ours, timeout: 15_000 }));
        await useLinkPort(secondWorker, linkPort);
        const secondPopup = await second.newPage();
        await secondPopup.goto(`chrome-extension://${extensionId}/popup.html`);
        await secondPopup.locator("#connect-button").click();
        await expect(secondPopup.locator("#pairing-code")).toHaveText(/^\d{3} \d{3}$/, { timeout: 10_000 });
        await codara.getByRole("button", { name: "Allow" }).first().click();
        await expect.poll(async () => (await linkState(codara)).browsers.filter((entry: { connected: boolean }) => entry.connected).length, { timeout: 15_000 }).toBe(2);
        const firstLink = state.browsers[0].linkId as string;
        const secondLink = ((await linkState(codara)).browsers as { linkId: string }[]).find((entry) => entry.linkId !== firstLink)!.linkId;

        // Update extension in the first browser's row: the folder gets the
        // shipped version and that extension reloads itself once into it.
        const gone = new Promise<void>((done) => worker.once("close", () => done()));
        const replaced = browser.waitForEvent("serviceworker", { predicate: ours, timeout: 30_000 });
        await row.locator(`[data-chrome-link="${firstLink}"]`).getByRole("button", { name: "Update extension" }).click();
        await expect.poll(folderVersion).toBe(manifest.version);
        await gone;
        const updated = await replaced;
        expect(updated).not.toBe(worker);
        expect(await updated.evaluate(() => chrome.runtime.getManifest().version)).toBe(manifest.version);

        // It came back paired, with the tab still shared, and it remembers the
        // reload so it does not ask for another one.
        await expect.poll(() => updated.evaluate(() => (self as unknown as { codara: any }).codara.link.status.state), { timeout: 30_000 }).toBe("connected");
        const afterUpdate = await updated.evaluate(() => (self as unknown as { codara: any }).codara.state());
        expect(afterUpdate.token).toBeTruthy();
        expect(afterUpdate.shareTabs).toContain(sharedTab);
        expect(afterUpdate.lastReload).toMatchObject({ version: manifest.version });
        expect(await updated.evaluate(() => chrome.storage.local.get("reloadCarry"))).toEqual({});
        await expect.poll(() => sharedUrls(firstLink)).toEqual([`${origin}/shared`]);
        await expect.poll(async () => ((await linkState(codara)).browsers as { linkId: string }[]).find((entry) => entry.linkId === firstLink), { timeout: 15_000 })
          .toMatchObject({ connected: true, extensionVersion: manifest.version, extensionUpdate: null });
        await expect(row.locator(`[data-chrome-link="${firstLink}"] [data-chrome-extension-update]`)).toHaveCount(0);

        // The second browser was not touched, and its row says the folder changed under it.
        expect(second.serviceWorkers().filter(ours)).toEqual([secondWorker]);
        const reloadNotice = row.locator(`[data-chrome-link="${secondLink}"] [data-chrome-extension-update="reload"]`);
        await expect(reloadNotice).toContainText(`Codara's extension folder now holds ${manifest.version}: reload the extension in this browser.`);
        for (const width of UPDATE_WIDTHS) {
          await codara.setViewportSize({ width, height: 860 });
          await row.evaluate((el) => el.scrollIntoView({ block: "start" }));
          await row.screenshot({ path: join(shots, `extension-reload-${width}-${theme}.png`), animations: "disabled" });
        }
        await codara.setViewportSize({ width: 1280, height: 860 });
        const secondGone = new Promise<void>((done) => secondWorker.once("close", () => done()));
        const secondReplaced = second.waitForEvent("serviceworker", { predicate: ours, timeout: 30_000 });
        await reloadNotice.getByRole("button", { name: "Reload extension" }).click();
        await secondGone;
        const secondUpdated = await secondReplaced;
        expect(await secondUpdated.evaluate(() => chrome.runtime.getManifest().version)).toBe(manifest.version);
        await expect.poll(async () => ((await linkState(codara)).browsers as { linkId: string }[]).find((entry) => entry.linkId === secondLink), { timeout: 30_000 })
          .toMatchObject({ connected: true, extensionVersion: manifest.version, extensionUpdate: null });
        await expect(row.locator("[data-chrome-extension-update]")).toHaveCount(0);

        // Once: a few seconds on, each browser still runs the worker it came back with.
        await codara.waitForTimeout(3_000);
        expect(browser.serviceWorkers().filter(ours)).toEqual([updated]);
        expect(second.serviceWorkers().filter(ours)).toEqual([secondUpdated]);
      } finally {
        await second.close().catch(() => undefined);
      }
    } finally {
      await browser?.close().catch(() => undefined);
      await app.close();
      await new Promise((done) => site.close(done));
      await rm(root, { recursive: true, force: true });
    }
  });
}

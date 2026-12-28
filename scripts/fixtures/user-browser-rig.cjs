"use strict";
// The user's-browser path end to end without the app's window: Codara's link
// server, tab backend and browser tools (runPreviewTool, what the agent
// socket calls), bundled from source, paired with the real extension in a
// headless Chromium or Firefox on a throwaway profile. Never the user's own
// browser, and nothing shows on screen.
//
//   const rig = await startRig("chrome");   // or "firefox"; null when not installed
//   const tab = await rig.open(url);
//   await rig.tool("snapshot", { tabId: tab });
//   await rig.close();

const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const esbuild = require("esbuild");
const { unusedPort } = require("../unused-port.cjs");

const ROOT = path.resolve(__dirname, "../..");

function bundle(contents, resolveDir) {
  const out = esbuild.buildSync({
    stdin: { contents, resolveDir: path.join(ROOT, resolveDir), loader: "ts" },
    alias: { "@shared": path.join(ROOT, "src/shared") },
    bundle: true,
    write: false,
    platform: "node",
    format: "cjs",
    packages: "external",
    logLevel: "error",
  });
  const image = (buffer) => ({ getSize: () => ({ width: 1, height: 1 }), crop: () => image(buffer), resize: () => image(buffer), toPNG: () => buffer, toJPEG: () => buffer });
  const quit = [];
  const electron = {
    app: { isPackaged: false, getAppPath: () => ROOT, getPath: () => process.env.CODARA_HOME_DIR, getVersion: () => "9.0.0", on() {}, whenReady: async () => {}, once: (event, fn) => event === "will-quit" && quit.push(fn) },
    BrowserWindow: { getAllWindows: () => [] },
    ipcMain: { on() {}, handle() {} },
    nativeImage: { createFromBuffer: image },
    shell: {},
    webContents: { fromId: () => null },
  };
  const mod = { exports: {} };
  new Function("module", "exports", "require", "__dirname", out.outputFiles[0].text)(mod, mod.exports, (name) => (name === "electron" ? electron : require(name)), ROOT);
  return { ...mod.exports, quit: () => quit.forEach((fn) => fn()) };
}

async function until(check, label, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await Promise.resolve().then(check).catch(() => null);
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

/** Headless Chromium with the extension: `extension(expression)` runs in its service worker. */
async function chromeSide(root, port) {
  const executablePath = bundle(`export * from "./full-chromium";`, "tests/e2e").fullChromium();
  if (!executablePath) return null;
  const { chromium } = require("playwright");
  const dir = path.join(ROOT, "extensions/chrome");
  const context = await chromium.launchPersistentContext(path.join(root, "profile"), {
    executablePath,
    headless: true,
    args: [`--disable-extensions-except=${dir}`, `--load-extension=${dir}`],
  });
  // With a listener, Playwright leaves the page's dialogs to Codara instead of dismissing them.
  context.on("dialog", () => {});
  const worker = context.serviceWorkers()[0] ?? (await context.waitForEvent("serviceworker", { timeout: 15_000 }));
  const extension = (expression) => worker.evaluate(expression);
  await until(() => extension("Boolean(globalThis.codara?.state())"), "the extension's state");
  await extension(`chrome.storage.local.set({ ports: [${port}] })`);
  await until(() => extension("codara.state().ports !== null"), "the test port");
  return {
    kind: "chrome",
    context,
    worker,
    extension,
    ask: (request) => extension(`codara.handlePopup(${JSON.stringify(request)})`),
    async newTab(url) {
      const page = await context.newPage();
      await page.goto(url, { waitUntil: "commit" });
    },
    close: () => context.close(),
  };
}

/** Headless Firefox with the extension: `extension(expression)` runs in its popup page. */
async function firefoxSide(root, port) {
  const { FIREFOX_EXTENSION_UUID, findFirefox, launchFirefox } = bundle(`export * from "./firefox-headless";`, "tests/e2e");
  const binary = findFirefox();
  if (!binary) return null;
  const dir = path.join(root, "extension");
  execFileSync(process.execPath, [path.join(ROOT, "extensions/firefox/build/assemble.mjs"), "--out", dir]);
  const firefox = await launchFirefox(binary);
  await firefox.install(dir);
  const popup = await firefox.openExtensionPage(`moz-extension://${FIREFOX_EXTENSION_UUID}/popup.html`);
  const extension = (expression) => firefox.evaluate(popup, expression);
  await extension(`browser.storage.local.set({ ports: [${port}] })`);
  // Firefox grants only from a click in the extension's own page.
  await extension(`document.body.insertAdjacentHTML("beforeend", "<button id=grant style='position:fixed;inset:0;z-index:9'>grant</button>"), document.querySelector("#grant").onclick = async () => { document.title = String(await browser.permissions.request({ origins: ["<all_urls>"] })) }, 1`);
  await firefox.click(popup, "#grant");
  await until(async () => (await extension("document.title")) === "true", "site access");
  await extension(`document.title = "", document.querySelector("#grant").onclick = async () => { document.title = String(await browser.permissions.request({ permissions: ["userScripts"] })) }, 1`);
  await firefox.click(popup, "#grant");
  await until(async () => (await extension("document.title")) === "true", "the scripts permission");
  return {
    kind: "firefox",
    extension,
    ask: (request) => extension(`browser.runtime.sendMessage(${JSON.stringify(request)})`),
    newTab: (url) => firefox.call("browsingContext.create", { type: "tab" }).then(({ context }) => firefox.call("browsingContext.navigate", { context, url, wait: "none" })),
    close: () => firefox.close(),
  };
}

async function startRig(kind = "chrome") {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `codara-rig-${kind}-`));
  const port = await unusedPort();
  Object.assign(process.env, { CODARA_HOME_DIR: path.join(root, "home"), CODARA_CHROME_LINK: "1", CODARA_CHROME_LINK_PORTS: String(port) });
  const lib = bundle(`export { runPreviewTool } from "./preview-tools"; export * from "./browser/chrome";`, "src/main");
  let side = null;
  const stop = async () => {
    await side?.close();
    lib.quit();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  };
  try {
    lib.startChromeLink();
    const ipc = new Map();
    lib.registerChromeLinkIpc((channel, fn) => ipc.set(channel, fn));
    await until(() => lib.chromeLinkState().port === port, "the link server");
    side = await (kind === "firefox" ? firefoxSide : chromeSide)(root, port);
    if (!side) {
      await stop();
      return null;
    }
    await side.ask({ type: "connect" });
    const pending = await until(() => lib.chromeLinkState().pending[0], "the pairing request");
    await ipc.get("chromeLink:approve")({}, pending.id);
    await until(() => lib.chromeLinkState().browsers.some((browser) => browser.connected), "the connected browser");
    await side.ask({ type: "setReach", reach: "all" });
    if (kind === "chrome") await side.ask({ type: "setAllowOpen", on: true });
    const host = { scopeToCaller: async (params) => void (params.workspaceId ??= "ws-rig"), getRun: async () => null, mayUseUserBrowser: async () => true, workspaceName: async () => "Rig" };
    // What an agent gets back: a result's bytes and the call's time are kept for the measurements.
    const calls = [];
    const tool = async (name, params = {}) => {
      const started = performance.now();
      const result = await lib.runPreviewTool(`preview.${name}`, { callerPid: process.pid, ...params }, host);
      calls.push({ name, ms: performance.now() - started, bytes: JSON.stringify(result ?? null).length });
      return result;
    };
    const tabs = async () => (await tool("chrome", { action: "status" })).tabs;
    return {
      ...side,
      root,
      tool,
      calls,
      tabs,
      /** A tab the user opened and shared; its id. */
      async open(url) {
        await side.newTab(url);
        return (await until(async () => (await tabs()).find((tab) => tab.url === url), url)).id;
      },
      close: stop,
    };
  } catch (error) {
    await stop();
    throw error;
  }
}

module.exports = { startRig, until };

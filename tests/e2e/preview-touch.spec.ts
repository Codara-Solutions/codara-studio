import { test, expect } from "@playwright/test";
import { _electron as electron } from "playwright";
import { execFileSync } from "node:child_process";
import { createServer } from "node:http";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { AddressInfo } from "node:net";

const { rpcRaw } = require("../../cli/lib/rpc.cjs");

// An agent that puts a tab in phone mode makes the page a touch device and
// taps and swipes it, and never changes the pointer the user sees. Chromium's
// own mouse-to-touch switch (Emulation.setEmitTouchEventsForMouse) drew the
// user's pointer as a touch circle over the whole window, and it stayed after
// the tab closed. The pointer is read from the run's private Xvfb display.

const X_CURSOR = resolve(__dirname, "fixtures/x-cursor.py");
// Set it to a folder to keep each pointer as a PNG.
const SAVE_POINTERS = process.env.CODARA_E2E_POINTER_DIR ?? "";

const TOUCH_PAGE = `<!doctype html><meta name="viewport" content="width=device-width"><title>Touch</title>
  <style>body { margin: 0 } #tap { position: absolute; left: 40px; top: 60px; width: 200px; height: 80px }
  #track { position: absolute; left: 20px; top: 200px; width: 320px; height: 80px; background: #ddd }</style>
  <button id="tap">Tap</button><div id="track"></div>
  <script>
    window.log = [];
    window.moves = 0;
    const note = (event) => log.push(event.type + (event.pointerType ? ":" + event.pointerType : "") + (event.isTrusted ? "" : ":synthetic"));
    for (const type of ["touchstart", "touchend", "pointerdown", "mousedown", "click"]) document.getElementById("tap").addEventListener(type, note);
    const track = document.getElementById("track");
    track.addEventListener("touchstart", note);
    track.addEventListener("touchmove", () => { moves += 1; });
    track.addEventListener("touchend", note);
  </script>`;

// The pointer can only be read on the run's own Xvfb display: on a desktop,
// xdotool would move the real mouse of the person at the machine.
function pointerReadable(): boolean {
  const display = process.env.CODARA_E2E_DISPLAY;
  if (process.platform !== "linux" || !display || process.env.DISPLAY !== display) return false;
  try {
    execFileSync("xdotool", ["version"], { stdio: "ignore" });
    execFileSync("python3", ["-I", "-c", "import Xlib.ext.xfixes"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

interface Pointer { width: number; height: number; xhot: number; yhot: number; hash: string }

test("phone mode taps and swipes the page and leaves the user's pointer alone", async () => {
  test.setTimeout(150_000);
  const root = await mkdtemp(join(tmpdir(), "codara-preview-touch-"));
  const userDataDir = join(root, "home");
  const workspaceDir = join(root, "workspace");
  await mkdir(userDataDir);
  await mkdir(workspaceDir);
  await writeFile(join(userDataDir, "spark-state.json"), JSON.stringify({
    activeWorkspaceId: "ws-touch",
    workspaces: [{ id: "ws-touch", name: "Touch test", cwd: workspaceDir, color: "#42D6C7", workers: [] }],
  }));
  const server = createServer((_request, response) => {
    response.setHeader("content-type", "text/html");
    response.end(TOUCH_PAGE);
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const app = await electron.launch({ args: ["."], env: {
    ...process.env,
    CODARA_HOME_DIR: userDataDir, SPARK_HOME_DIR: userDataDir, SPARK_USER_DATA_DIR: userDataDir,
    SPARK_SKIP_LEGACY_MIGRATION: "1", SPARK_NO_SHELL_INTEGRATION: "1", SPARK_ALLOW_MULTI: "1",
  } });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const request = async (method: string, params: Record<string, unknown> = {}): Promise<any> => {
    const response = await rpcRaw({ home: userDataDir }, method, params, { timeoutMs: 20_000 });
    if (response.error) throw new Error(response.error.message);
    return response.result;
  };
  try {
    const page = await app.firstWindow();
    await page.waitForLoadState("domcontentloaded");
    await expect(page.getByText("Touch test", { exact: true }).first()).toBeVisible();
    await expect.poll(async () => request("app.info").then(() => true).catch(() => false)).toBe(true);
    const createRun = async (title: string) => {
      let id = "";
      await expect.poll(async () => {
        id = await page.evaluate(async ({ cwd, title }) => {
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const spark = (window as unknown as { spark: any }).spark;
          return (await spark.orchestration.createRun({ workspaceId: "ws-touch", workspaceName: "Touch test", cwd, title })).id as string;
        }, { cwd: workspaceDir, title }).catch(() => "");
        return id;
      }, { timeout: 20_000 }).not.toBe("");
      return id;
    };
    const runId = await createRun("Phone");
    const watcher = await createRun("Watcher");
    const tabId: string = (await request("preview.navigate", { url: `${origin}/`, runId })).tabId;
    const evaluate = async (code: string) => (await request("preview.evaluate", { tabId, runId: watcher, code, awaitPromise: true })).value;
    const events = async () => (await evaluate("window.log.splice(0)")) as string[];
    const emulation = async () => (await request("preview.emulate", { tabId, runId: watcher })).emulation;

    // The pointer over the tab and over the rest of the window, before and
    // after the agent emulates a phone.
    if (pointerReadable()) {
      await app.evaluate(({ BrowserWindow }) => {
        const window = BrowserWindow.getAllWindows()[0];
        // Only on the private display: the e2e window ignores the mouse elsewhere.
        window.setIgnoreMouseEvents(false);
        window.setBounds({ x: 0, y: 0, width: 1600, height: 1000 });
      });
      const content = await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].getContentBounds());
      const view = await page.evaluate(() => {
        const rect = Array.from(document.querySelectorAll("webview")).map((webview) => webview.getBoundingClientRect()).find((box) => box.width > 100);
        return rect ? { x: rect.x, y: rect.y, width: rect.width } : null;
      });
      expect(view).not.toBeNull();
      const overTab = { x: content.x + view!.x + view!.width / 2, y: content.y + view!.y + 150 };
      const outside = { x: content.x + 20, y: content.y + content.height / 2 };
      const pointerAt = async (at: { x: number; y: number }, name: string): Promise<Pointer> => {
        // Two moves: X reports the new pointer once Chromium has set it.
        for (const offset of [4, 0]) {
          execFileSync("xdotool", ["mousemove", String(Math.round(at.x + offset)), String(Math.round(at.y + offset))]);
          await page.waitForTimeout(250);
        }
        const args = ["-I", X_CURSOR, ...(SAVE_POINTERS ? [join(SAVE_POINTERS, `${name}.png`)] : [])];
        return JSON.parse(execFileSync("python3", args).toString());
      };
      const arrow = await pointerAt(outside, "before-outside");
      expect(await pointerAt(overTab, "before-over-tab")).toEqual(arrow);
      await request("preview.emulate", { tabId, runId, device: "phone" });
      for (const [at, name] of [[overTab, "phone-over-tab"], [outside, "phone-outside"], [overTab, "phone-over-tab-again"]] as const) {
        const pointer = await pointerAt(at, name);
        // Chromium's touch circle is drawn around a centered hotspot.
        expect(pointer, `${name}: the pointer is still the arrow`).toEqual(arrow);
      }
    } else {
      test.info().annotations.push({ type: "skip", description: "pointer not read: needs the run's Xvfb display, xdotool and python3-xlib" });
      await request("preview.emulate", { tabId, runId, device: "phone" });
    }
    expect((await emulation()).touch).toBe(true);
    await request("preview.navigate", { url: `${origin}/?phone`, runId, tabId });
    await app.evaluate(({ BrowserWindow }) => { for (const window of BrowserWindow.getAllWindows()) window.hide(); });

    // The page is a touch device.
    expect(await evaluate("({ points: navigator.maxTouchPoints, coarse: matchMedia('(pointer: coarse)').matches, touch: 'ontouchstart' in window })"))
      .toEqual({ points: 5, coarse: true, touch: true });

    // A click is a tap: touch events, then the click. A Codara tab takes no
    // protocol touch, so the finger is played as page events.
    const tap = ["pointerdown:touch:synthetic", "touchstart:synthetic", "touchend:synthetic", "mousedown:synthetic", "click:synthetic"];
    const clicked = await request("preview.click", { tabId, runId, selector: "#tap" });
    expect(clicked.touch).toBe(true);
    expect(await events()).toEqual(tap);
    expect((await request("preview.mouse", { tabId, runId, selector: "#tap" })).touch).toBe(true);
    expect(await events()).toEqual(tap);
    // A drag is a swipe.
    const swiped = await request("preview.drag", { tabId, runId, from: { x: 40, y: 240 }, to: { x: 320, y: 240 }, steps: 6 });
    expect(swiped.touch).toBe(true);
    expect(await events()).toEqual(["touchstart:synthetic", "touchend:synthetic"]);
    expect(await evaluate("window.moves")).toBe(6);
    // A page that cancels the touch gets no click, as on a phone.
    await evaluate("document.getElementById('tap').addEventListener('touchend', (event) => event.preventDefault())");
    expect((await request("preview.mouse", { tabId, runId, selector: "#tap" })).touch).toBe(true);
    expect(await events()).toEqual(tap.slice(0, 3));

    // Off again, input is the mouse it always was.
    expect((await request("preview.emulate", { tabId, runId, device: "none" })).emulation).toEqual({});
    await request("preview.navigate", { url: `${origin}/?desktop`, runId, tabId });
    expect(await evaluate("navigator.maxTouchPoints")).toBe(0);
    expect((await request("preview.click", { tabId, runId, selector: "#tap" })).touch).toBeUndefined();
    expect(await events()).toEqual(["pointerdown:mouse:synthetic", "mousedown:synthetic", "click:synthetic"]);
    expect((await request("preview.mouse", { tabId, runId, selector: "#tap" })).touch).toBeUndefined();
    await expect.poll(async () => (await evaluate("window.log.slice()")).includes("click:mouse")).toBe(true);
    expect(await events()).toEqual(["pointerdown:mouse", "mousedown", "click:mouse"]);

    // What an agent emulated ends with it.
    await request("preview.emulate", { tabId, runId, device: "phone", colorScheme: "dark" });
    expect((await emulation()).device).toBe("phone");
    await page.evaluate(async (id) => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      await (window as unknown as { spark: any }).spark.orchestration.deleteRun(id);
    }, runId);
    await expect.poll(emulation).toEqual({});
    await request("preview.navigate", { url: `${origin}/?after`, runId: watcher, tabId });
    expect(await evaluate("({ points: navigator.maxTouchPoints, width: innerWidth > 390, dark: matchMedia('(prefers-color-scheme: dark)').matches })"))
      .toEqual({ points: 0, width: true, dark: await app.evaluate(({ nativeTheme }) => nativeTheme.shouldUseDarkColors) });
  } finally {
    await app.close();
    server.close();
    await rm(root, { recursive: true, force: true });
  }
});

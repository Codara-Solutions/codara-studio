import { test, expect, _electron as electron } from "@playwright/test";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

// The simulator panel against a fake device behind the same channels: main's
// own side is in scripts/test-simulator-panel.cjs.

/** One H.264 key frame of 72 by 160: the left half red, the right half blue. */
const KEY_FRAME = "AAAAAWdCwArZBRXl8BEAAAMAAQAAAwAyDxImSAAAAAFoy4PLIAAAAWWIhArxGKAAJAMcAAQ644AAl8ScZBQA4BMYAqYIAAdAAEByIAAYAAEBGDgQOxg4EDsQcEGYwcEGYkgpk666euuuunrrrrp66666euuuunrrrrp66666euuuunrrrrp668A=";

test("a phone beside the chat is seen, clicked, typed into and turned off", async () => {
  const home = await mkdtemp(join(tmpdir(), "studio-simulator-"));
  await writeFile(join(home, "spark-preferences.json"), JSON.stringify({ theme: "graphite" }));
  await writeFile(join(home, "spark-state.json"), JSON.stringify({
    activeWorkspaceId: "ws-demo",
    workspaces: [{ id: "ws-demo", name: "Phone app", cwd: home, color: "#34D3C3", workers: [] }],
  }));
  const app = await electron.launch({ args: ["."], env: {
    ...process.env, SPARK_USER_DATA_DIR: home, SPARK_HOME_DIR: home, CODARA_HOME_DIR: home,
    SPARK_SKIP_LEGACY_MIGRATION: "1", SPARK_NO_SHELL_INTEGRATION: "1", CODARA_E2E_SEED_TERMINAL: "0",
  } });
  try {
    const page = await app.firstWindow();
    await page.setViewportSize({ width: 1280, height: 800 });
    await app.evaluate(({ ipcMain, BrowserWindow }, keyFrame) => {
      const fake = { calls: [] as string[], turned: false, inUse: true, connected: false };
      (globalThis as Record<string, unknown>).fakePhone = fake;
      const phone = { id: "ios:mac:1", name: "iPhone 17", platform: "ios", machine: "mac", running: true };
      const send = (event: object) => BrowserWindow.getAllWindows()[0].webContents.send("simulator:event", event);
      const answers: Record<string, (...args: never[]) => unknown> = {
        list: (machine?: string) => {
          fake.connected ||= machine === "mac";
          return { devices: fake.connected ? [phone] : [], machines: fake.connected ? [] : ["mac"], notes: [], inUse: [] };
        },
        open: () => ({ device: phone, turned: false }),
        watch: (on: boolean) => { if (on) send({ type: "frame", key: true, turned: fake.turned, data: Buffer.from(keyFrame, "base64") }); },
        seen: () => undefined,
        rotate: () => {
          fake.turned = true;
          send({ type: "frame", key: true, turned: true, data: Buffer.from(keyFrame, "base64") });
          return { turned: true };
        },
        turnOff: (force: boolean) => (force ? null : "in-use"),
        letGo: () => send({ type: "closed" }),
      };
      for (const method of ["list", "open", "watch", "seen", "touch", "type", "press", "home", "rotate", "screenshot", "turnOff", "letGo"]) {
        ipcMain.removeHandler("simulator:" + method);
        ipcMain.handle("simulator:" + method, (_event, ...args) => {
          fake.calls.push([method, ...args.map((arg) => (typeof arg === "number" ? arg.toFixed(1) : arg))].join(" "));
          return answers[method]?.(...args as never[]) ?? null;
        });
      }
    }, KEY_FRAME);
    const calls = (method: string) => app.evaluate((_electron, name) =>
      ((globalThis as Record<string, unknown>).fakePhone as { calls: string[] }).calls.filter((call) => call.split(" ")[0] === name), method);
    const openFromMenu = async (name: string) => {
      await page.getByRole("button", { name: "New tab", exact: true }).click();
      await page.getByRole("menuitem", { name, exact: true }).click();
    };

    await openFromMenu("Terminal");
    const terminal = page.locator(".codara-terminal-session").first();
    await expect(terminal).toBeVisible();
    await openFromMenu("Simulator");
    const panel = page.getByRole("region", { name: "Simulator" });
    await expect(panel).toContainText("Pick a Mac to see its iPhones.");
    await expect(terminal).toBeVisible();
    expect(await calls("list"), "a Mac is connected only when picked").not.toContain("list mac");

    await panel.getByRole("button", { name: "Choose" }).click();
    await page.getByRole("option", { name: "mac Connect" }).click();
    await page.getByRole("option", { name: "iPhone 17" }).click();
    const screen = panel.getByRole("textbox", { name: /^Phone screen/ });
    await expect(screen).toBeVisible();
    const corner = () => panel.locator("canvas").evaluate((canvas: HTMLCanvasElement) => {
      const [red, , blue] = canvas.getContext("2d")!.getImageData(4, 4, 1, 1).data;
      return [canvas.width, canvas.height, red > 200 && blue < 60];
    });
    expect(await corner()).toEqual([72, 160, true]);

    const click = async (x: number, y: number) => {
      const box = (await screen.boundingBox())!;
      await page.mouse.click(box.x + box.width * x, box.y + box.height * y);
    };
    await click(0.2, 0.7);
    await expect.poll(() => calls("touch")).toEqual(["touch down 0.2 0.7", "touch up 0.2 0.7"]);
    await expect(screen).toBeFocused();
    await page.keyboard.type("hi");
    await page.keyboard.press("Enter");
    await expect.poll(async () => (await calls("type")).map((call) => call.slice(5)).join("")).toBe("hi");
    await expect.poll(() => calls("press")).toEqual(["press enter"]);

    // On its side: what is shown at the left near the top lies near the picture's bottom.
    await panel.getByRole("button", { name: "Rotate" }).click();
    await expect.poll(async () => { const box = (await screen.boundingBox())!; return box.width > box.height; }).toBe(true);
    await click(0.2, 0.3);
    await expect.poll(async () => (await calls("touch")).slice(2)).toEqual(["touch down 0.3 0.8", "touch up 0.3 0.8"]);

    const agentDoes = (action: string) => app.evaluate(({ BrowserWindow }, name) => {
      BrowserWindow.getAllWindows()[0].webContents.send("simulator:event", { type: "agent", id: "ios:mac:1", action: name, turned: true, from: { x: 0.5, y: 0.5 }, to: { x: 0.5, y: 0.5 } });
    }, action);
    await agentDoes("tap");
    await expect(panel.locator(".sim-ring")).toBeVisible();
    await expect(panel.locator(".sim-ring")).toHaveCount(0);

    await panel.getByRole("button", { name: "Turn off" }).click();
    await expect(panel.getByRole("alertdialog")).toContainText("An agent is using this phone.");
    await panel.getByRole("alertdialog").getByRole("button", { name: "Turn off" }).click();
    await expect(panel).toContainText("Pick a phone to see it here.");
    expect(await calls("turnOff")).toEqual(["turnOff false", "turnOff true"]);

    const letGo = (await calls("letGo")).length;
    await page.locator(".spark-dock-chrome").getByRole("button", { name: /^Close/ }).click();
    await expect(panel).toHaveCount(0);
    await expect.poll(async () => (await calls("letGo")).length).toBe(letGo + 1);

    await agentDoes("open");
    await openFromMenu("Simulator");
    await expect(panel).toContainText("Pick a phone to see it here.");
    await agentDoes("open");
    await expect(screen).toBeVisible();
  } finally {
    await app.close();
  }
});

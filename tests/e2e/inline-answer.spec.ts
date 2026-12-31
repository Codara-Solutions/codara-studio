import { test, expect } from "@playwright/test";
import { _electron as electron } from "playwright";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stubPanes } from "./fixtures/inert-panes";
import { takeScreenshot } from "./screenshot";

test("An inline comparison stays with its pane, beside the terminal", async () => {
  const home = await mkdtemp(join(tmpdir(), "studio-answer-"));
  await writeFile(join(home, "spark-state.json"), JSON.stringify({
    activeWorkspaceId: "ws",
    workspaces: [{ id: "ws", name: "Example", cwd: home, color: "#34D3C3", workers: [] }],
  }));
  const app = await electron.launch({
    args: ["."],
    env: {
      ...process.env, SPARK_USER_DATA_DIR: home, CODARA_HOME_DIR: home, SPARK_HOME_DIR: home,
      SPARK_SKIP_LEGACY_MIGRATION: "1", SPARK_NO_SHELL_INTEGRATION: "1", CODARA_E2E_SEED_TERMINAL: "0",
    },
  });
  try {
    const page = await app.firstWindow();
    await stubPanes(app);
    const launcher = page.getByRole("region", { name: "Start a session" });
    await launcher.getByRole("button", { name: "Terminal", exact: true }).click();
    await launcher.getByRole("button", { name: "Codex", exact: true }).click();
    const id = await page.locator(".codara-terminal-session").first().getAttribute("data-pane-id");
    expect(id).toBeTruthy();
    const send = (paneId: string) => app.evaluate(({ BrowserWindow }, paneId) => {
      for (const window of BrowserWindow.getAllWindows()) window.webContents.send("paneAgent:answer", {
        paneId,
        answer: { title: "Plan <img>", columns: ["Seats"], quantities: [3], unit: "USD",
          rows: [{ label: "Standard", values: [4] }] },
      });
    }, paneId);
    const card = page.getByRole("region", { name: "Plan <img>" });
    await send(id!);
    await expect(card).toContainText("12 USD");
    await expect(card.locator("img")).toHaveCount(0);
    await card.getByRole("spinbutton").fill("5");
    await send("different");
    await expect(card).toContainText("20 USD");
    const panel = page.locator(".inline-answer-terminal");
    await expect(panel).toBeVisible();
    await expect(panel).toContainText("20 USD");
    const screen = page.locator(".xterm-screen").first();
    const size = await screen.boundingBox();
    await card.getByRole("button", { name: "Plan <img>" }).click();
    await expect(panel).toHaveCount(0);
    await page.getByRole("button", { name: "Show comparison: Plan <img>" }).click();
    await card.getByText("Reset").click();
    await expect(card).toContainText("12 USD");
    await card.getByRole("button", { name: "Close", exact: true }).click();
    await expect(card).toHaveCount(0);
    expect(await screen.boundingBox()).toEqual(size);
    await send(id!);
    await card.getByRole("spinbutton").fill("7");
    await send(id!);
    // The newest opens by itself. Closing keeps it, and the earlier ones, to open again.
    await expect(card).toContainText("12 USD");
    await card.getByRole("spinbutton").press("Escape");
    await expect(card).toHaveCount(0);
    await page.getByRole("button", { name: "Show comparison: Plan <img>" }).click();
    await card.getByRole("button", { name: "Earlier visual" }).click();
    await expect(card).toContainText("28 USD");
    // Moving, clicking and typing in the terminal leave it.
    const left = (await screen.boundingBox())!;
    await page.mouse.move(left.x + 40, left.y + 200, { steps: 5 });
    await page.mouse.click(left.x + 40, left.y + 200);
    await page.keyboard.type("a");
    await expect(panel).toBeVisible();
    await card.getByRole("button", { name: "Close", exact: true }).click();
    await expect(card).toHaveCount(0);
    await expect(page.locator("[role=tab][data-tab-id]")).toHaveCount(1);

    await app.evaluate(({ BrowserWindow }, paneId) => {
      for (const window of BrowserWindow.getAllWindows()) window.webContents.send("paneAgent:answer", {
        paneId, answer: { title: "Changes by feature", columns: ["Files", "Lines added", "Lines removed"],
          rows: [
            { label: "Paper reader", values: [24, 593, 84] },
            { label: "Agent update", values: [128, 1003, 228] },
            { label: "Shared skills", values: [12, 240, 104] },
            { label: "Window controls", values: [5, 48, 3] },
          ] },
      });
    }, id!);
    const comparison = page.getByRole("region", { name: "Changes by feature" });
    await comparison.getByRole("button", { name: "Lines added" }).click();
    await expect(comparison).toContainText("593");
    await test.info().attach("Comparison beside the terminal", {
      body: await takeScreenshot(panel), contentType: "image/png",
    });

    // Once the line it came with has scrolled away it folds into its button, but not while it is in use.
    const print = (lines: number) => app.evaluate(({ BrowserWindow }, [paneId, text]) => {
      for (const window of BrowserWindow.getAllWindows()) window.webContents.send(`pty:data:${paneId}`, text);
    }, [id!, "more output\r\n".repeat(lines)] as const);
    await panel.hover();
    await print(3);
    await print(200);
    await page.waitForTimeout(500);
    await expect(panel).toBeVisible();
    await page.mouse.click(left.x + 40, left.y + left.height - 10);
    await expect(panel).toHaveCount(0);
    const toggle = page.getByRole("button", { name: "Show comparison: Changes by feature" });
    await expect(toggle).toHaveAttribute("aria-pressed", "false");
    // Opened by hand it does not fold right away.
    await toggle.click();
    await expect(panel).toBeVisible();
    await page.mouse.move(left.x + 40, left.y + left.height - 10);
    await print(200);
    await page.waitForTimeout(1_000);
    await expect(panel).toBeVisible();
    await expect(panel).toHaveCount(0, { timeout: 15_000 });
  } finally {
    await app.close();
  }
});

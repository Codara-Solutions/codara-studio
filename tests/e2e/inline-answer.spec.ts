import { test, expect } from "@playwright/test";
import { _electron as electron } from "playwright";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stubPanes } from "./fixtures/inert-panes";
import { takeScreenshot } from "./screenshot";

test("An inline comparison follows its pane across views without changing the chat draft", async () => {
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
    await page.getByRole("region", { name: "Start a session" })
      .getByRole("button", { name: "Codex", exact: true }).click();
    const composer = page.getByRole("textbox", { name: "Message Codex" });
    await composer.fill("Keep this");
    const id = await page.locator(".codara-terminal-session").first().getAttribute("data-pane-id");
    expect(id).toBeTruthy();
    const send = (paneId: string) => app.evaluate(({ BrowserWindow }, paneId) => {
      for (const window of BrowserWindow.getAllWindows()) window.webContents.send("paneChat:answer", {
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
    await page.locator(".pane-chat-tools").getByRole("button", { name: "Terminal", exact: true }).click();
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
    await card.getByRole("button", { name: "Dismiss answer" }).click();
    await expect(card).toHaveCount(0);
    expect(await screen.boundingBox()).toEqual(size);
    await page.locator(".spark-pane-toolbar").getByRole("button", { name: /^(Chat|Transcript)$/ }).click();
    await expect(composer).toHaveValue("Keep this");
    await expect(card).toHaveCount(0);
    await send(id!);
    await card.getByRole("spinbutton").fill("7");
    await send(id!);
    await expect(card).toHaveCount(2);
    await card.last().getByRole("spinbutton").press("Escape");
    await expect(card).toHaveCount(1);
    await expect(card).toContainText("28 USD");
    await card.getByRole("button", { name: "Plan <img>" }).click();
    await expect(card.getByRole("spinbutton")).toHaveCount(0);
    await card.getByRole("button", { name: "Dismiss answer" }).click();
    await expect(card).toHaveCount(0);
    await expect(composer).toHaveValue("Keep this");
    await expect(page.locator("[role=tab][data-tab-id]")).toHaveCount(1);

    await app.evaluate(({ ipcMain, BrowserWindow }, paneId) => {
      const now = Date.now();
      ipcMain.removeHandler("paneChat:read");
      ipcMain.handle("paneChat:read", () => ({
        identity: "fixture", activity: null, refusal: null, state: "done",
        messages: [
          { role: "user", text: "Which review will take the longest?", at: now - 2400 },
          { role: "assistant", text: "The agent update touches the most files.", at: now - 1000 },
          { role: "user", text: "Show me the smallest change.", at: now + 60000 },
          { role: "assistant", text: "The window controls changed in five files.", at: now + 62000 },
        ],
      }));
      for (const window of BrowserWindow.getAllWindows()) window.webContents.send("paneChat:answer", {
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
    await expect(page.locator(".pane-chat-body > article + .inline-answer + article"))
      .toContainText("Show me the smallest change.");
    await comparison.getByRole("button", { name: "Lines added" }).click();
    await expect(comparison).toContainText("593");
    await test.info().attach("Comparison in the conversation", {
      body: await takeScreenshot(page.locator(".pane-chat-body")), contentType: "image/png",
    });
  } finally {
    await app.close();
  }
});

import { test, expect } from "@playwright/test";
import { _electron as electron } from "playwright";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stubPanes } from "./fixtures/inert-panes";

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
    await expect(page.locator(".inline-answer-dock")).toContainText("20 USD");
    await card.getByText("Reset").click();
    await expect(card).toContainText("12 USD");
    await card.getByRole("button", { name: "Dismiss answer" }).click();
    await expect(card).toHaveCount(0);
    await page.locator(".spark-pane-toolbar").getByRole("button", { name: /^(Chat|Transcript)$/ }).click();
    await expect(composer).toHaveValue("Keep this");
    await expect(card).toHaveCount(0);
    await expect(page.locator("[role=tab][data-tab-id]")).toHaveCount(1);
  } finally {
    await app.close();
  }
});

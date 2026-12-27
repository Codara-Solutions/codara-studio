import { test, expect } from "@playwright/test";
import { _electron as electron } from "playwright";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stubPanes } from "./fixtures/inert-panes";
import { takeScreenshot } from "./screenshot";

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");

test("Cards an agent shows reach its pane, open beside the terminal and survive a restart", async ({}, info) => {
  const home = await realpath(await mkdtemp(join(tmpdir(), "studio-cards-")));
  const repo = join(home, "repo");
  await mkdir(repo);
  await writeFile(join(repo, "shot.png"), PNG);
  await writeFile(join(home, "spark-state.json"), JSON.stringify({
    activeWorkspaceId: "ws",
    workspaces: [{ id: "ws", name: "Example", cwd: repo, color: "#34D3C3", workers: [] }],
  }));
  const launch = () => electron.launch({
    args: ["."],
    env: {
      ...process.env, SPARK_USER_DATA_DIR: home, CODARA_HOME_DIR: home, SPARK_HOME_DIR: home,
      SPARK_SKIP_LEGACY_MIGRATION: "1", SPARK_NO_SHELL_INTEGRATION: "1", CODARA_E2E_SEED_TERMINAL: "0",
    },
  });
  let app = await launch();
  try {
    let page = await app.firstWindow();
    await stubPanes(app);
    await page.getByRole("region", { name: "Start a session" })
      .getByRole("button", { name: "Codex", exact: true }).click();
    await page.getByRole("textbox", { name: "Message Codex" }).waitFor();
    const paneId = await page.locator(".codara-terminal-session").first().getAttribute("data-pane-id");
    const save = (n: number, title: string, card: unknown) => writeFile(join(home, "chat-visuals", `00000000-0000-4000-8000-00000000000${n}.json`),
      JSON.stringify({ version: 1, paneId, sessionId: null, chatId: null,
        visual: { id: `00000000-0000-4000-8000-00000000000${n}`, title, at: Date.now() + n, kind: "card", card } }), { mode: 0o600 });

    const chart = { type: "chart", chart: "bar", x: ["a", "b"], series: [{ name: "Runs", values: [3, 5] }] };
    await app.evaluate(({ BrowserWindow }, [paneId, card]) => {
      for (const window of BrowserWindow.getAllWindows()) window.webContents.send("paneChat:answer", {
        paneId, visual: { id: "00000000-0000-4000-8000-000000000001", title: "Runs", at: Date.now(), kind: "card", card },
      });
    }, [paneId, chart] as const);
    const runs = page.getByRole("region", { name: "Runs", exact: true });
    await expect(runs.locator("svg text", { hasText: "5" }).first()).toBeVisible();
    await takeScreenshot(page, { path: info.outputPath("chat.png") });
    await page.locator(".pane-chat-tools").getByRole("button", { name: "Terminal", exact: true }).click();
    await expect(page.locator(".inline-answer-terminal")).toBeVisible();
    await takeScreenshot(page, { path: info.outputPath("terminal.png") });

    // Records as a previous run of the app left them.
    await app.close();
    await mkdir(join(home, "chat-visuals"), { recursive: true });
    await save(1, "Runs", chart);
    await save(2, "Screens", { type: "gallery", images: [{ path: join(repo, "shot.png"), caption: "Start" }, { path: join(repo, "gone.png") }] });
    app = await launch();
    page = await app.firstWindow();
    const saved = await page.evaluate(paneId => (window as any).spark.chatVisuals.list(paneId, null), paneId);
    expect(saved.map((visual: { title: string }) => visual.title)).toEqual(["Runs", "Screens"]);
    const image = (index: unknown) => page.evaluate(index =>
      (window as any).spark.chatVisuals.image("00000000-0000-4000-8000-000000000002", index), index);
    expect(await image(0)).toMatch(/^data:image\/png;base64,/);
    expect(await image(1)).toBeNull();
    expect(await image("../../x")).toBeNull();
    await page.evaluate(paneId => (window as any).spark.chatVisuals.list(paneId, "learned"), paneId);
    expect(JSON.parse(await readFile(join(home, "chat-visuals", "00000000-0000-4000-8000-000000000001.json"), "utf8")).sessionId).toBe("learned");
    await page.evaluate(() => (window as any).spark.chatVisuals.remove("00000000-0000-4000-8000-000000000001"));
    expect(await readdir(join(home, "chat-visuals"))).toEqual(["00000000-0000-4000-8000-000000000002.json"]);
  } finally {
    await app.close().catch(() => undefined);
    await rm(home, { recursive: true, force: true }).catch(() => undefined);
  }
});

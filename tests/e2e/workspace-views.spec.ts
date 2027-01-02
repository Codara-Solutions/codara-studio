import { test, expect, _electron as electron } from "@playwright/test";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("Catch-up opens as a tab and beside a terminal", async () => {
  const home = await mkdtemp(join(tmpdir(), "studio-views-"));
  await writeFile(join(home, "spark-preferences.json"), JSON.stringify({ theme: "graphite" }));
  await writeFile(join(home, "spark-state.json"), JSON.stringify({
    activeWorkspaceId: "ws-demo",
    workspaces: [{ id: "ws-demo", name: "Release", cwd: home, color: "#34D3C3", workers: [] }],
  }));
  const app = await electron.launch({ args: ["."], env: {
    ...process.env, SPARK_USER_DATA_DIR: home, SPARK_HOME_DIR: home, CODARA_HOME_DIR: home,
    SPARK_SKIP_LEGACY_MIGRATION: "1", SPARK_NO_SHELL_INTEGRATION: "1", CODARA_E2E_SEED_TERMINAL: "0",
  } });
  try {
    const page = await app.firstWindow();
    await page.setViewportSize({ width: 1720, height: 900 });
    const panel = page.getByTestId("catch-up-panel");
    const catchUp = page.locator('[data-workspace-tool="catchUp"]');
    const tab = (name: string) => page.locator("[data-tab-id]").filter({ hasText: name });
    const checkSidebar = async () => expect(panel.getByText("Catch-up", { exact: true })).toBeVisible();
    const shot = async (name: string) => {
      if (process.env.VIEWER_BAR_SHOTS) await page.screenshot({ path: join(process.env.VIEWER_BAR_SHOTS, name + ".png") });
    };
    const newTab = page.getByRole("button", { name: "New tab", exact: true });
    const shortcut = async (name: string) => {
      await newTab.click();
      await page.getByRole("menuitem", { name, exact: true }).click();
    };
    await newTab.click();
    const menu = page.getByRole("menu", { name: "New tab" });
    await expect(menu.getByRole("menuitem")).toHaveCount(6);
    await expect(menu).not.toContainText(/New file|Jupyter notebook|Markdown|CSV table/);
    for (const name of ["Home", "Terminal", "Browser", "Catch-up", "Simulator", "Usage"]) {
      await expect(menu.getByRole("menuitem", { name, exact: true })).toBeVisible();
    }
    if (process.env.VIEWER_BAR_SHOTS) {
      await menu.screenshot({ path: join(process.env.VIEWER_BAR_SHOTS, "new-tab.png") });
    }
    await page.keyboard.press("Escape");
    await expect(newTab).toBeFocused();
    await app.evaluate(({ ipcMain }) => {
      ipcMain.removeHandler("agentCliUpdates:installed");
      ipcMain.handle("agentCliUpdates:installed", () => ["claude", "codex", "grok", "pi", "omp", "antigravity"]);
    });
    await shortcut("Terminal");
    const addPane = page.getByRole("button", { name: "Add pane…" });
    await page.evaluate(() => {
      const observer = new MutationObserver(() => {
        const menu = document.querySelector('[aria-label="Add terminal pane"]');
        if (menu && (!menu.textContent?.includes("Terminal") || !menu.textContent.includes("Browser")
          || menu.textContent.includes("Checking machines"))) document.body.dataset.partialMenu = "true";
      });
      observer.observe(document.body, { childList: true, subtree: true });
      document.addEventListener("click", event => {
        if ((event.target as Element).closest('[role="menuitem"]')) observer.disconnect();
      }, { capture: true });
    });
    await addPane.click();
    const paneMenu = page.getByRole("menu", { name: "Add terminal pane" });
    await expect(paneMenu.getByRole("menuitem", { name: "Terminal", exact: true })).toBeFocused();
    for (const name of ["Browser", "Catch-up", "Claude Code"]) {
      await expect(paneMenu.getByRole("menuitem", { name, exact: true })).toBeVisible();
    }
    if (process.env.VIEWER_BAR_SHOTS) {
      await paneMenu.screenshot({ path: join(process.env.VIEWER_BAR_SHOTS, "pane-plus.png") });
    }
    await expect(paneMenu.getByRole("menuitem")).toHaveCount(10);
    await expect(paneMenu).not.toContainText(/--yolo|--dangerously/);
    await expect(page.locator("body")).not.toHaveAttribute("data-partial-menu", "true");
    if (process.platform !== "win32") {
      const mode = paneMenu.getByRole("group", { name: "Open session in" });
      await mode.getByRole("button", { name: "Chat" }).click();
      await expect(mode.getByRole("button", { name: "Chat" })).toHaveAttribute("aria-pressed", "true");
    }
    await paneMenu.getByRole("menuitem", { name: "Browser", exact: true }).click();
    await expect(paneMenu).toBeHidden();
    const chrome = page.locator(".spark-dock-chrome");
    await expect(chrome.locator(".spark-dock-chrome__label")).toHaveText("Browser");
    await expect(page.locator(".codara-terminal-session").first()).toBeVisible();
    await shot("browser-split");
    await chrome.getByRole("button", { name: /^Close/ }).click();
    await expect(chrome).toHaveCount(0);
    // Dropped on the panel, a Catch-up tab or split pane goes back into it.
    await shortcut("Catch-up");
    await expect(catchUp).toBeVisible();
    await tab("Catch-up").dragTo(panel);
    await expect(tab("Catch-up")).toHaveCount(0);
    await expect(panel).not.toHaveAttribute("data-workspace-drop", "true");
    const split = async () => {
      await shortcut("Catch-up");
      await expect(catchUp).toBeVisible();
      await tab("Catch-up").click({ button: "right" });
      await page.getByText("Open in split", { exact: true }).dispatchEvent("click");
    };
    await split();
    await chrome.getByRole("button", { name: "Drag pane" }).dragTo(panel);
    await expect(chrome).toHaveCount(0);
    await expect(catchUp).toHaveCount(0);
    await expect(panel).not.toHaveAttribute("data-workspace-drop", "true");
    await checkSidebar();
    await split();
    await expect(addPane).toHaveCount(1);
    await expect(tab("Catch-up")).toHaveCount(0);
    await expect(page.locator("[data-dock-content-id]").filter({ has: catchUp })).toBeVisible();
    await expect(chrome.locator(".spark-dock-chrome__label")).toHaveText("Catch-up");
    await checkSidebar();
    await shot("catch-up-split");

    // A layout an older build saved, with the Board beside the terminal and
    // the Notebook and Results as tabs: they go, the terminal takes the room.
    const saved = await page.evaluate(() => {
      const key = Object.keys(localStorage).find((name) => name.startsWith("spark.tabs") && name.endsWith("ws-demo"))!;
      const layout = JSON.parse(localStorage.getItem(key)!);
      for (const tab of layout.tabs) if (tab.kind === "workspace") Object.assign(tab, { tool: "board", title: "Board" });
      layout.tabs.push(
        { id: "old-notebook", kind: "workspace", tool: "notebook", title: "Notebook" },
        { id: "old-results", kind: "workspace", tool: "results", title: "Results" },
      );
      layout.activeId = "old-results";
      return { key, layout: JSON.stringify(layout) };
    });
    expect(saved.layout).toContain('"tool":"board"');
    await page.addInitScript(({ key, layout }) => localStorage.setItem(key, layout), saved);
    await page.reload();
    await expect(page.locator(".codara-terminal-session").first()).toBeVisible();
    for (const name of ["Board", "Notebook", "Results"]) await expect(tab(name)).toHaveCount(0);
    await expect(page.locator("[data-workspace-tool]")).toHaveCount(0);
    await expect(chrome).toHaveCount(0);
    await checkSidebar();
  } finally { await app.close(); }
});

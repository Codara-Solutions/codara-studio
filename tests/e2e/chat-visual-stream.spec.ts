import { expect, test, type ElectronApplication, type FrameLocator, type Page } from "@playwright/test";
import { _electron as electron } from "playwright";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { cleanEnv } from "./agent-env";

// A page an agent draws, through the whole built app: a scripted `pi` streams
// the call and makes it through Studio's MCP server; its real driver, the
// engine, the store and the Chat do the rest. Then Studio is closed and opened
// again, and the page is as the user left it.

test.skip(process.platform === "win32", "the fake CLI is a POSIX script");

const PANE = '[data-terminal-pane-id="p1"]';
const quote = (value: string) => `'${value.replace(/'/g, "'\\''")}'`;

test("a page is drawn in Chat while it is written, and is as the user left it after a restart", async () => {
  test.setTimeout(180_000);
  const root = await realpath(await mkdtemp(join(tmpdir(), "codara-visual-stream-")));
  const [home, cwd, bin, log, go] = ["home", "work", "bin", "log", "go"].map((name) => join(root, name));
  for (const dir of [home, cwd, bin]) await mkdir(dir);
  await writeFile(join(bin, "pi"), `#!/bin/sh
export HOME=${quote(root)} FAKE_LOG=${quote(log)} FAKE_GO=${quote(go)} FAKE_PAGE=${quote(join(__dirname, "fixtures/smart-ui/dinner.html"))}
export FAKE_MCP=${quote(resolve("resources/codara-studio-mcp/server.js"))} CODARA_HOME_DIR=${quote(home)} SPARK_HOME_DIR=${quote(home)} SPARK_USER_DATA_DIR=${quote(home)}
exec ${quote(process.execPath)} ${quote(resolve("scripts/chat-driver-fake-pi.mjs"))} "$@"
`);
  await writeFile(join(bin, "bash"), '#!/bin/sh\nexec /bin/bash --noprofile --norc "$@"\n');
  for (const name of ["pi", "bash"]) await chmod(join(bin, name), 0o755);
  await writeFile(join(home, "spark-preferences.json"), JSON.stringify({ restoreAgentSessions: true, agentHibernationMinutes: 0 }));
  await writeFile(join(home, "spark-state.json"), JSON.stringify({
    workspaces: [{ id: "ws-a", name: "work", cwd, color: "#34D3C3", workers: [] }], activeWorkspaceId: "ws-a",
  }));
  const start = async (): Promise<{ app: ElectronApplication; page: Page }> => {
    const app = await electron.launch({ args: ["."], env: {
      ...cleanEnv(home), HOME: home, SHELL: join(bin, "bash"), PATH: `${bin}:${process.env.PATH ?? ""}`, CODARA_E2E_BIN_PI: join(bin, "pi"),
      SPARK_SKIP_LEGACY_MIGRATION: "1", SPARK_NO_SHELL_INTEGRATION: "1",
    } });
    const page = await app.firstWindow();
    await page.waitForLoadState("domcontentloaded");
    return { app, page };
  };
  const drawn = (page: Page): FrameLocator => page.frameLocator(`${PANE} iframe.is-drawn`);
  const finished = (page: Page): FrameLocator => page.frameLocator(`${PANE} .visual-frame iframe:not(.is-drawn)`);
  let { app, page } = await start();
  try {
    await page.evaluate((cwd) => {
      const root = { kind: "leaf", paneId: "p1", cwd, engineChat: { runtime: "pi", nativeSessionId: null, cwd } };
      sessionStorage.setItem("seed", JSON.stringify({ v: 6, activeId: "t1", tabs: [{ id: "t1", kind: "terminal", title: "terminals", activePaneId: "p1", root }] }));
    }, cwd);
    await page.addInitScript(() => {
      const saved = sessionStorage.getItem("seed");
      if (saved) localStorage.setItem("spark.tabs:ws-a", saved);
      sessionStorage.removeItem("seed");
    });
    await page.reload();
    await expect(page.locator(`${PANE} .ce-root`)).toHaveAttribute("data-chat-state", "idle", { timeout: 60_000 });
    const composer = page.locator(`${PANE} .ce-root textarea`).first();
    await composer.fill("page");
    await composer.press("Enter");

    await expect(drawn(page).getByText("Rice on.")).toBeVisible({ timeout: 20_000 });
    await expect(drawn(page).getByRole("checkbox")).toHaveCount(8);
    await drawn(page).getByRole("button", { name: /^More/ }).click();
    await expect(drawn(page).getByText("simmer 375 g")).toBeVisible();
    await writeFile(go, "");
    await expect(page.locator(`${PANE} .visual-frame iframe`)).toHaveCount(1, { timeout: 30_000 });
    await expect(page.locator(`${PANE} iframe.is-drawn`), await readFile(log, "utf8")).toHaveCount(0, { timeout: 30_000 });
    await expect(finished(page).getByText("simmer 375 g")).toBeVisible();
    await expect(page.locator(`${PANE} .ce-root`)).toContainText("Enjoy the meal.");
    await expect(page.locator(`${PANE} .visual-frame`)).toHaveCount(1);

    // The last thing before the app closes.
    await finished(page).getByRole("checkbox").nth(2).click();
    await app.close();
    ({ app, page } = await start());
    await expect(finished(page).getByText("simmer 375 g")).toBeVisible({ timeout: 60_000 });
    await expect(finished(page).getByRole("checkbox").nth(2)).toBeChecked();
    await expect(finished(page).getByRole("checkbox", { checked: true })).toHaveCount(1);
  } finally {
    await app.close().catch(() => undefined);
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
  }
});

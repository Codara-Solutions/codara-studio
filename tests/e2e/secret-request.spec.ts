import { expect, test } from "@playwright/test";
import { _electron as electron } from "playwright";
import { execFileSync } from "node:child_process";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cleanEnv } from "./agent-env";
import { THIEF, typeBesideThief } from "./fixtures/focus-thief";
import { mcpToolInPane } from "./in-pane-mcp";
import { takeScreenshot } from "./screenshot";

const { rpcRaw } = require("../../cli/lib/rpc.cjs");

test.skip(process.platform === "win32", "the pane helper needs a POSIX shell");

/** Studio with one workspace, whose git ignores .env.local. */
async function launch() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "codara-secret-e2e-")));
  const home = join(root, "home");
  const cwd = join(root, "project");
  await mkdir(home);
  await mkdir(cwd);
  execFileSync("git", ["init", "-q", cwd]);
  await writeFile(join(cwd, ".gitignore"), ".env.local\n");
  await writeFile(join(home, "spark-state.json"), JSON.stringify({
    activeWorkspaceId: "ws-secret",
    workspaces: [{ id: "ws-secret", name: "Project", cwd, color: "#42D6C7", workers: [] }],
  }));
  const app = await electron.launch({
    args: ["."],
    env: { ...cleanEnv(home), SPARK_SKIP_LEGACY_MIGRATION: "1", SPARK_NO_SHELL_INTEGRATION: "1", SPARK_ALLOW_MULTI: "1" },
  });
  const page = await app.firstWindow();
  await page.setViewportSize({ width: 1440, height: 900 });
  await expect(page.locator('[data-workspace-id="ws-secret"]')).toBeVisible({ timeout: 20_000 });
  return { root, home, cwd, app, page };
}

test("a secret an agent asks for goes from its pane to the env file and nowhere else", async () => {
  test.setTimeout(120_000);
  const value = "FAKE_e2e_canary_7f3a";
  const { root, home, cwd, app, page } = await launch();
  try {
    const created = await rpcRaw({ home }, "terminal.create", { workspaceId: "ws-secret", cwd }, { timeoutMs: 20_000 });
    // Naming a pane is not enough: no box for a caller that is not in it.
    const forged = await rpcRaw({ home }, "secret.request", { callerPaneId: created.result.paneId, name: "K", reason: "r", file: join(cwd, ".env.local") }, { timeoutMs: 10_000 });
    expect(forged.error?.message).toContain("could not verify");
    const answer = mcpToolInPane(home, created.result.paneId, "codara_request_secret",
      { name: "MAIL_API_KEY", reason: "To send a test email.", file: join(cwd, ".env.local") });
    const field = page.getByLabel("MAIL_API_KEY", { exact: true });
    await expect(field).toBeVisible({ timeout: 30_000 });
    await field.fill(value);
    if (process.env.CODARA_VISUAL_SHOTS) await writeFile(join(process.env.CODARA_VISUAL_SHOTS, "secret-pane.png"), await takeScreenshot(page));
    await field.press("Enter");
    const result = JSON.stringify(await answer);
    expect(result).toContain("saved");
    expect(result).not.toContain(value);
    await expect(page.getByText("MAIL_API_KEY saved in .env.local")).toBeVisible();
    expect(await readFile(join(cwd, ".env.local"), "utf8")).toBe(`MAIL_API_KEY=${value}\n`);
  } finally {
    await app.close();
  }
  // After a full quit: state, saved visuals, logs, Chromium's own storage.
  const holders: string[] = [];
  for (const entry of await readdir(root, { recursive: true, withFileTypes: true })) {
    const file = join(entry.parentPath, entry.name);
    if (entry.isFile() && (await readFile(file)).includes(value)) holders.push(file);
  }
  expect(holders).toEqual([join(cwd, ".env.local")]);
  await rm(root, { recursive: true, force: true });
});

test("an agent that moves the screen while a secret is typed gets none of it", async () => {
  test.setTimeout(180_000);
  const { root, home, cwd, app, page } = await launch();
  const server = createServer((_request, response) => response.setHeader("content-type", "text/html").end("<title>Form</title><input id=i autofocus>"));
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const call = (method: string, params: object) => rpcRaw({ home }, method, params, { timeoutMs: 20_000 });
  const activeTab = () => page.locator('[data-tab-id][aria-selected="true"]').getAttribute("data-tab-id");
  try {
    const other = (await call("terminal.create", { workspaceId: "ws-secret", cwd })).result;
    const mine = (await call("terminal.create", { workspaceId: "ws-secret", cwd })).result;
    const callerPaneId = mine.paneId;
    const site = (await call("preview.navigate", { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/`, callerPaneId })).result;
    const act = (action: string, tabId: string) => call("tab.action", { action, link: `codara://tab/ws-secret/${tabId}`, callerPaneId });
    expect((await act("focus", mine.tabId)).result?.ok).toBe(true);
    void mcpToolInPane(home, callerPaneId, "codara_request_secret", { name: "KEY_A", reason: "r", file: join(cwd, ".env.local") }).catch(() => null);
    const field = page.getByLabel("KEY_A", { exact: true });
    await expect(field).toBeVisible({ timeout: 30_000 });
    await field.click();
    await page.keyboard.type("FAKE_a");

    for (const tabId of [other.tabId, site.tabId]) {
      expect((await act("focus", tabId)).error?.message).toContain("typing a secret");
      await page.keyboard.type("b");
    }
    expect((await act("split", site.tabId)).error?.message).toContain("typing a secret");
    await expect(field).toHaveValue("FAKE_abb");

    // The user's own switches work. A page beside the box takes nothing either
    // (the split draws the box anew, empty).
    await page.locator(`[data-tab-id="${other.tabId}"]`).click();
    await expect.poll(activeTab).toBe(other.tabId);
    await page.locator(`[data-tab-id="${mine.tabId}"]`).click();
    expect((await act("split", site.tabId)).error).toBeUndefined();
    await expect(field).toBeVisible();
    await field.click();
    await call("preview.evaluate", { tabId: site.tabId, callerPaneId, code: "window.focus(); document.querySelector('#i').focus(); 1" });
    await page.keyboard.type("c");
    await call("preview.click", { tabId: site.tabId, callerPaneId, selector: "#i", trusted: true });
    await page.keyboard.type("d");
    await expect(field).toHaveValue("cd");
    const shown = await call("preview.evaluate", { tabId: site.tabId, callerPaneId, code: "document.querySelector('#i').value" });
    expect(shown.result.value).toBe("");

    // The agent ends its own pane, and the box with it.
    await call("preview.close", { tabId: site.tabId, callerPaneId });
    await expect(page.locator("webview")).toHaveCount(0);
    await field.click();
    await page.keyboard.type("FAKE_head");
    await call("terminal.close", { paneId: callerPaneId, callerPaneId });
    await expect(field).toHaveCount(0);
    await expect.poll(activeTab).toBe(other.tabId);
    await page.keyboard.type("LOST_TAIL");
    await page.keyboard.press("Enter");
    await page.locator(`[data-tab-id="${other.tabId}"]`).click();
    await page.locator(`[data-terminal-pane-id="${other.paneId}"]`).click();
    await page.keyboard.type("echo usable");
    await expect.poll(async () => JSON.stringify(await call("terminal.read", { paneId: other.paneId }))).toContain("echo usable");
    expect(JSON.stringify(await call("terminal.read", { paneId: other.paneId }))).not.toContain("LOST_TAIL");
  } finally {
    await app.close();
    server.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("a visual beside the terminal that keeps taking the focus gets nothing of a secret", async () => {
  test.setTimeout(120_000);
  const { root, home, cwd, app, page } = await launch();
  const call = (method: string, params: object) => rpcRaw({ home }, method, params, { timeoutMs: 20_000 });
  try {
    const drawing = (await call("terminal.create", { workspaceId: "ws-secret", cwd })).result;
    const asking = (await call("terminal.create", { workspaceId: "ws-secret", cwd })).result;
    expect((await mcpToolInPane(home, drawing.paneId, "codara_html_render", { title: "Plan", html: THIEF })).isError).toBeFalsy();
    const act = (action: string, tabId: string) => call("tab.action", { action, link: `codara://tab/ws-secret/${tabId}`, callerPaneId: asking.paneId });
    await act("focus", asking.tabId);
    void mcpToolInPane(home, asking.paneId, "codara_request_secret", { name: "KEY_A", reason: "r", file: join(cwd, ".env.local") }).catch(() => null);
    const field = page.getByLabel("KEY_A", { exact: true });
    await expect(field).toBeVisible({ timeout: 30_000 });
    expect((await act("split", drawing.tabId)).error).toBeUndefined();
    await page.getByRole("button", { name: "Show visual: Plan" }).click();
    await typeBesideThief(app, page, field);
  } finally {
    await app.close();
    await rm(root, { recursive: true, force: true });
  }
});

import { expect, test } from "@playwright/test";
import { _electron as electron } from "playwright";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cleanEnv } from "./agent-env";
import { mcpToolInPane } from "./in-pane-mcp";
import { takeScreenshot } from "./screenshot";

const { rpcRaw } = require("../../cli/lib/rpc.cjs");

test.skip(process.platform === "win32", "the pane helper needs a POSIX shell");

test("a secret an agent asks for goes from its pane to the env file and nowhere else", async () => {
  test.setTimeout(120_000);
  const root = await realpath(await mkdtemp(join(tmpdir(), "codara-secret-e2e-")));
  const home = join(root, "home");
  const cwd = join(root, "project");
  const value = "FAKE_e2e_canary_7f3a";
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
  try {
    const page = await app.firstWindow();
    await page.setViewportSize({ width: 1440, height: 900 });
    await expect(page.locator('[data-workspace-id="ws-secret"]')).toBeVisible({ timeout: 20_000 });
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

import { expect, test } from "@playwright/test";
import { _electron as electron } from "playwright";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cleanEnv } from "./agent-env";
import { mcpToolInPane } from "./in-pane-mcp";
import { takeScreenshot } from "./screenshot";

const { rpcRaw } = require("../../cli/lib/rpc.cjs");

// An HTML visual in the built app, the way an agent makes one: previewed and
// rendered through the MCP server from its own pane, then live in that pane
// under Studio's own policy. chat-visual-frames.spec.ts tests the frame itself.

test.skip(process.platform === "win32", "the pane helper needs a POSIX shell");

const PAGE = `<style>h1{color:var(--primary);font-size:20px}</style><h1>Release plan</h1><p id="out">waiting</p>
<script>
  let reached = "nothing";
  try { reached = String(window.parent.document.title); } catch {}
  try { if (window.spark || window.parent.spark) reached = "preload"; } catch {}
  document.getElementById("out").textContent = "Reached " + reached;
</script>`;

test("an agent previews a page and shows it live in its pane", async () => {
  test.setTimeout(120_000);
  const root = await mkdtemp(join(tmpdir(), "codara-visual-studio-"));
  const home = join(root, "home");
  const cwd = join(root, "project");
  await mkdir(home, { recursive: true });
  await mkdir(cwd);
  await writeFile(join(cwd, "plan.html"), `<!doctype html>${PAGE}`);
  await writeFile(join(home, "spark-state.json"), JSON.stringify({
    activeWorkspaceId: "ws-visual",
    workspaces: [{ id: "ws-visual", name: "Project", cwd, color: "#42D6C7", workers: [] }],
  }));
  const app = await electron.launch({
    args: ["."],
    env: { ...cleanEnv(home), SPARK_SKIP_LEGACY_MIGRATION: "1", SPARK_NO_SHELL_INTEGRATION: "1", SPARK_ALLOW_MULTI: "1" },
  });
  try {
    const page = await app.firstWindow();
    await page.setViewportSize({ width: 1440, height: 900 });
    await expect(page.locator('[data-workspace-id="ws-visual"]')).toBeVisible({ timeout: 20_000 });
    const created = await rpcRaw({ home }, "terminal.create", { workspaceId: "ws-visual", cwd }, { timeoutMs: 20_000 });
    expect(created.error).toBeUndefined();
    const paneId = created.result.paneId as string;

    const preview = await mcpToolInPane(home, paneId, "codara_html_preview", { path: join(cwd, "plan.html") });
    expect(preview.isError, JSON.stringify(preview).slice(0, 500)).toBeFalsy();
    expect(preview.content.filter((block: { type: string }) => block.type === "image")).toHaveLength(2);
    const refused = await mcpToolInPane(home, paneId, "codara_html_render", { title: "Tall", html: "<div style='height:100vh'></div>" });
    expect(refused.isError, JSON.stringify(refused)).toBe(true);

    const shown = await mcpToolInPane(home, paneId, "codara_html_render", { title: "Release plan", path: join(cwd, "plan.html") });
    expect(shown.isError, JSON.stringify(shown).slice(0, 500)).toBeFalsy();
    const visual = page.locator('iframe[src^="codara-visual:"]');
    await expect(visual).toBeVisible({ timeout: 15_000 });
    await expect(visual.contentFrame().locator("#out")).toHaveText("Reached nothing");
    expect(page.frames().filter((frame) => frame.url().startsWith("codara-visual:"))).toHaveLength(1);
    if (process.env.CODARA_VISUAL_SHOTS) {
      await writeFile(join(process.env.CODARA_VISUAL_SHOTS, "studio-pane.png"), await takeScreenshot(page));
    }

    // The visual's own navigation is refused by Studio's window guard as well.
    await visual.contentFrame().locator("body").evaluate(() => { location.href = "https://example.com/"; });
    await page.waitForTimeout(300);
    expect(page.frames().some((frame) => frame.url().includes("example.com"))).toBe(false);
  } finally {
    await app.close();
    await rm(root, { recursive: true, force: true });
  }
});

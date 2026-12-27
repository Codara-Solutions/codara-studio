import { test, expect } from "@playwright/test";
import { _electron as electron } from "playwright";
import { mkdtemp, mkdir, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { takeScreenshot } from "./screenshot";

// Adding a skill and an MCP server from the Capability Center writes only to
// Codara's own home: the skill to <home>/skills, the server to
// <home>/mcp-servers.json. HOME is a throwaway folder, so a write to a CLI
// config would show up there. A separate Add from the list should copy the
// server to only the selected runtime, and Remove should be scoped there too.

function fixtureServerSource(): string {
  const sdkRoot = dirname(dirname(require.resolve("@modelcontextprotocol/sdk/client/index.js")));
  return `
const { Server } = require(${JSON.stringify(join(sdkRoot, "server", "index.js"))});
const { StdioServerTransport } = require(${JSON.stringify(join(sdkRoot, "server", "stdio.js"))});
const { ListToolsRequestSchema } = require(${JSON.stringify(join(sdkRoot, "types.js"))});
const server = new Server({ name: "fixture", version: "3" }, { capabilities: { tools: {} } });
server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [
    { name: "lookup_ticket", description: "Find a ticket", inputSchema: { type: "object", properties: {} } },
    { name: "close_ticket", inputSchema: { type: "object", properties: {} } },
  ],
}));
server.connect(new StdioServerTransport());
`;
}

test("a skill and a stdio MCP server added in the Capability Center land in Codara's own lists", async ({}, testInfo) => {
  test.setTimeout(120_000);
  const root = await mkdtemp(join(tmpdir(), "codara-add-capability-"));
  const home = join(root, "codara-home");
  const userHome = join(root, "user-home");
  const cwd = join(root, "workspace");
  await mkdir(home);
  await mkdir(userHome);
  await mkdir(cwd);
  await writeFile(
    join(home, "spark-state.json"),
    JSON.stringify({
      activeWorkspaceId: "ws-a",
      workspaces: [{ id: "ws-a", name: "Capabilities", cwd, color: "#42D6C7", workers: [] }],
    }),
  );
  const fixture = join(root, "fixture-server.cjs");
  await writeFile(fixture, fixtureServerSource());

  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined || key.startsWith("SPARK_PERSONAL_")) continue;
    if (!["CLAUDE_CONFIG_DIR", "CODEX_HOME", "GROK_HOME", "PI_CONFIG_DIR", "PI_PROFILE", "OMP_PROFILE"].includes(key)) env[key] = value;
  }
  const app = await electron.launch({
    args: ["."],
    env: {
      ...env,
      HOME: userHome,
      USERPROFILE: userHome,
      PI_CODING_AGENT_DIR: join(userHome, ".pi", "agent"),
      CODARA_HOME_DIR: home,
      SPARK_HOME_DIR: home,
      SPARK_USER_DATA_DIR: home,
      SPARK_SKIP_LEGACY_MIGRATION: "1",
      SPARK_NO_SHELL_INTEGRATION: "1",
      SPARK_ALLOW_MULTI: "1",
    },
  });
  try {
    const page = await app.firstWindow();
    await page.waitForLoadState("domcontentloaded");
    const setInstalled = (tools: string[]) => app.evaluate(({ ipcMain }, found) => {
      ipcMain.removeHandler("agentCliUpdates:installed");
      ipcMain.handle("agentCliUpdates:installed", () => found);
    }, tools);
    await setInstalled(["claude", "codex", "grok", "pi", "omp", "antigravity"]);
    await page.getByRole("button", { name: "New session", exact: true }).click();
    await page.getByRole("dialog", { name: "New session" }).getByRole("button", { name: "MCP & skills" }).click();
    const dialog = page.getByRole("dialog", { name: "Capability Center" });
    await expect(dialog).toBeVisible();
    const footer = dialog.locator("footer");
    await expect(dialog.getByRole("tab")).toHaveCount(2);
    await expect(dialog.getByText("Legacy jobs", { exact: true })).toHaveCount(0);
    const assignments = () => page.evaluate(async () => {
      const settings = await window.spark.settings.load();
      return [settings.agentMcpCoraManagerIds, settings.agentMcpPiWorkerIds, settings.agentDisabledSkillIds];
    });
    const before = await assignments();

    // ── A skill, written in the form ──────────────────────────────────────
    await dialog.getByRole("tab", { name: /^Skills/ }).click();
    await dialog.getByRole("button", { name: "Add skill" }).first().click();
    await dialog.getByLabel("Skill name").fill("ticket-triage");
    await dialog.getByLabel("Skill description").fill("Use when sorting new support tickets by urgency.");
    await dialog.getByLabel("Skill instructions").fill("# Ticket triage\n\n1. Read the ticket.\n2. Label it.");
    await takeScreenshot(page, { path: testInfo.outputPath("add-skill-form.png") });
    await footer.getByRole("button", { name: "Add skill" }).click();
    await expect(dialog.getByText("ticket-triage", { exact: true }).first()).toBeVisible();
    await expect(dialog.getByRole("switch", { name: "Let legacy jobs use ticket-triage" })).toHaveCount(0);
    const skillFile = await readFile(join(home, "skills", "ticket-triage", "SKILL.md"), "utf8");
    expect(skillFile).toContain("name: ticket-triage");
    expect(skillFile).toContain("1. Read the ticket.");

    // ── An MCP server, tested before it is added ──────────────────────────
    await dialog.getByRole("tab", { name: /^MCP servers/ }).click();
    await dialog.getByRole("button", { name: "Add server" }).first().click();
    await expect(dialog.getByText("Legacy job access", { exact: true })).toHaveCount(0);
    await dialog.getByPlaceholder("my-server").fill("tickets");
    await dialog.getByPlaceholder("npx").fill(process.execPath);
    await dialog.getByPlaceholder("-y\n@scope/package").fill(fixture);
    await dialog.getByRole("button", { name: "Test connection" }).click();
    await expect(dialog.getByText("lookup_ticket", { exact: true })).toBeVisible({ timeout: 30_000 });
    await expect(dialog.getByText("close_ticket", { exact: true })).toBeVisible();
    await takeScreenshot(page, { path: testInfo.outputPath("add-server-tested.png") });
    await footer.getByRole("button", { name: "Add server" }).click();

    const showActions = (name: string) => dialog.getByRole("button", { name: `Actions for ${name}`, exact: true }).click();
    await showActions("tickets");
    await expect(dialog.getByRole("button", { name: "Test the connection to tickets" })).toBeVisible({ timeout: 20_000 });
    await expect(dialog.getByRole("switch", { name: /use tickets$/ })).toHaveCount(0);
    await expect(dialog.getByText("Always on", { exact: true })).toHaveCount(0);
    const saved = JSON.parse(await readFile(join(home, "mcp-servers.json"), "utf8"));
    expect(saved.mcpServers.tickets.command).toBe(process.execPath);
    expect(saved.mcpServers.tickets.args).toEqual([fixture]);
    if (process.platform !== "win32") expect((await stat(join(home, "mcp-servers.json"))).mode & 0o777).toBe(0o600);
    // The test from the list starts the saved server and lists its tools too.
    await dialog.getByRole("button", { name: "Test the connection to tickets" }).click();
    await expect(dialog.getByText("lookup_ticket", { exact: true })).toBeVisible({ timeout: 30_000 });
    await takeScreenshot(page, { path: testInfo.outputPath("server-added.png") });

    // ── Nothing reached a CLI's config ────────────────────────────────────
    // The app's own boot work may create CLI folders in HOME; none of them
    // may mention the skill or the server.
    const mentions: string[] = [];
    const walk = async (dir: string): Promise<void> => {
      for (const entry of await readdir(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name);
        if (entry.name.includes("ticket")) mentions.push(full);
        if (entry.isDirectory()) await walk(full);
        else if (entry.isFile() && /tickets|ticket-triage/.test(await readFile(full, "utf8").catch(() => ""))) mentions.push(full);
      }
    };
    await walk(userHome);
    expect(mentions).toEqual([]);
    await expect(stat(join(userHome, ".claude.json"))).rejects.toThrow();
    expect(await assignments()).toEqual(before);

    const pi = join(home, "integrations", "pi", "mcp-servers.json");
    const antigravity = join(userHome, ".gemini", "config", "mcp_config.json");
    const addTo = (label: string) => dialog.getByRole("button", { name: `Add tickets to ${label}`, exact: true });
    for (const label of ["the Claude CLI", "the Codex CLI", "Grok Build", "Pi", "Oh My Pi", "Antigravity"]) {
      await expect(addTo(label)).toBeEnabled();
    }
    await addTo("Pi").click();
    await expect(dialog.getByText("Pi: set up", { exact: true })).toHaveCount(1);
    expect(JSON.parse(await readFile(pi, "utf8")).mcpServers.tickets.command).toBe(process.execPath);
    await expect(stat(antigravity)).rejects.toThrow();
    // Antigravity creates this file with no content.
    await mkdir(dirname(antigravity), { recursive: true });
    await writeFile(antigravity, "");
    await expect(addTo("Antigravity")).toHaveAttribute("title", /outside Studio/);
    await addTo("Antigravity").click();
    await expect(dialog.getByText("Antigravity: set up", { exact: true })).toHaveCount(1);
    expect(JSON.parse(await readFile(antigravity, "utf8")).mcpServers.tickets.command).toBe(process.execPath);
    await dialog.getByRole("button", { name: "Remove tickets" }).click();
    await dialog.getByRole("button", { name: "Antigravity", exact: true }).click();
    await expect(addTo("Antigravity")).toBeEnabled();
    expect(JSON.parse(await readFile(antigravity, "utf8")).mcpServers.tickets).toBeUndefined();
    await expect(dialog.getByText("Pi: set up", { exact: true })).toHaveCount(1);
    expect(JSON.parse(await readFile(pi, "utf8")).mcpServers.tickets.command).toBe(process.execPath);

    // ── Oh My Pi: add, then test, edit and remove a server only it has ────
    const omp = join(userHome, ".pi", "agent", "mcp.json");
    const ompServers = async () => JSON.parse(await readFile(omp, "utf8")).mcpServers;
    await addTo("Oh My Pi").click();
    await expect(dialog.getByText("Oh My Pi: set up", { exact: true })).toHaveCount(1);
    expect((await ompServers()).tickets).toEqual({ type: "stdio", command: process.execPath, args: [fixture] });
    await dialog.getByRole("button", { name: "Close", exact: true }).first().click();
    await writeFile(omp, JSON.stringify({
      mcpServers: { ...(await ompServers()), desk: { command: process.execPath, args: [fixture], timeout: 4321 } },
      disabledServers: ["elsewhere"],
    }));
    await page.getByRole("button", { name: "New session", exact: true }).click();
    await page.getByRole("dialog", { name: "New session" }).getByRole("button", { name: "MCP & skills" }).click();
    await showActions("desk");
    await dialog.getByRole("button", { name: "Test the connection to desk" }).click();
    await expect(dialog.getByText("lookup_ticket", { exact: true })).toBeVisible({ timeout: 30_000 });
    await dialog.getByRole("button", { name: "Edit desk" }).click();
    await expect(dialog.getByText("Saving keeps these other settings: timeout.", { exact: true })).toBeVisible();
    await dialog.getByPlaceholder("my-server").fill("help-desk");
    await takeScreenshot(page, { path: testInfo.outputPath("omp-edit-form.png") });
    await footer.getByRole("button", { name: /^Save/ }).click();
    await showActions("help-desk");
    await expect(dialog.getByRole("button", { name: "Edit help-desk" })).toBeVisible();
    expect((await ompServers())["help-desk"]).toEqual({ type: "stdio", command: process.execPath, args: [fixture], timeout: 4321 });
    await takeScreenshot(page, { path: testInfo.outputPath("omp-listed.png") });
    const remove = dialog.getByRole("button", { name: "Remove help-desk" });
    await remove.click();
    await remove.click();
    await expect(dialog.getByRole("button", { name: "Actions for help-desk" })).toHaveCount(0);
    expect(Object.keys(await ompServers())).toEqual(["tickets"]);
    expect(JSON.parse(await readFile(omp, "utf8")).disabledServers).toEqual(["elsewhere"]);
    expect(await assignments()).toEqual(before);

    // ── Only installed agents keep a column, on both tabs ─────────────────
    await setInstalled(["claude", "antigravity"]);
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    const heads = dialog.locator(".agent-capability-head > span");
    await expect(heads).toHaveText(["Server", "Claude", "Antigravity", ""]);
    await takeScreenshot(page, { path: testInfo.outputPath("installed-columns.png") });
    await dialog.getByRole("tab", { name: /^Skills/ }).click();
    await expect(heads).toHaveText(["Skill", "Claude", "Antigravity", ""]);
  } finally {
    await app.close();
    await rm(root, { recursive: true, force: true });
  }
});

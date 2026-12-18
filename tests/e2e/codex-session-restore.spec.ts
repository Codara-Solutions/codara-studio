import { test, expect, type ElectronApplication, type Page } from "@playwright/test";
import { _electron as electron } from "playwright";
import { appendFile, chmod, mkdir, mkdtemp, readFile, realpath, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";

const FIRST = "11111111-1111-4111-8111-111111111111";
const SECOND = "22222222-2222-4222-8222-222222222222";
// Lives only in a continuation segment in another day folder, the shape a
// long Codex conversation takes on disk.
const THIRD = "33333333-3333-4333-8333-333333333333";
const GONE = "44444444-4444-4444-8444-444444444444";

test("a sanctioned exit does not auto-resume a running Codex conversation", async () => {
  test.skip(process.platform === "win32", "Fixture uses a Unix CLI wrapper.");
  test.setTimeout(60_000);
  const fixture = await prepare();
  const app = await electron.launch({ args: ["."], env: fixture.env });
  try {
    const page = await app.firstWindow();
    await page.getByRole("tab", { name: /terminals/i }).evaluate(tab => (tab as HTMLElement).click());
    const input = page.locator(".xterm-helper-textarea:visible").first();
    await input.focus();
    await input.pressSequentially(`"${process.execPath}" "${fixture.script}"`, { delay: 2 });
    await input.press("Enter");
    await expect(page.getByRole("status", { name: "CODEX ready" })).toBeVisible({ timeout: 15_000 });
    const paneId = await page.locator("[data-terminal-pane-id]:visible").first().getAttribute("data-terminal-pane-id");
    await expect.poll(async () => (await fixture.records()).find(rec => rec.paneId === paneId)?.sessionId,
      { timeout: 20_000 }).toBe(FIRST);
    const before = await fixture.launches();
    await app.evaluate(({ BrowserWindow }, id) => {
      for (const window of BrowserWindow.getAllWindows()) {
        window.webContents.send(`pty:exit:${id}`, { exitCode: 0, sanctioned: true });
      }
    }, paneId);
    await page.waitForTimeout(3_000);
    expect(await fixture.launches()).toEqual(before);
  } finally {
    await app.close();
  }
});

test("Codex captures a delayed transcript, follows a session switch, and resumes it after restart", async () => {
  test.skip(process.platform === "win32", "Process file tracking uses lsof on Unix.");
  test.setTimeout(90_000);
  const fixture = await prepare();
  let app: ElectronApplication | null = null;
  try {
    app = await electron.launch({ args: ["."], env: fixture.env });
    const page = await app.firstWindow();
    await page.waitForLoadState("domcontentloaded");
    await page.getByRole("tab", { name: /terminals/i }).evaluate((tab) => (tab as HTMLElement).click());
    const input = page.locator(".xterm-helper-textarea:visible").first();
    await input.focus();
    await input.pressSequentially(`"${process.execPath}" "${fixture.script}" delayed`, { delay: 2 });
    await input.press("Enter");
    await expect(page.getByRole("status", { name: "CODEX ready" })).toBeVisible({ timeout: 15_000 });
    const paneId = await page.locator("[data-terminal-pane-id]:visible").first().getAttribute("data-terminal-pane-id");
    await expect.poll(async () => (await fixture.records()).find((rec) => rec.paneId === paneId)?.sessionId,
      { timeout: 30_000 }).toBe(FIRST);
    const update = (kind: string, agent: string) => appendFile(fixture.firstPath, JSON.stringify({
      type: "event_msg", timestamp: new Date().toISOString(), payload: { type: "item_completed", item: {
        type: "SubAgentActivity", kind, agent_thread_id: agent === "browser_sleep" ? GONE : agent, agent_path: "/root/" + agent,
        model: "gpt-6.3-astra", reasoning_effort: "xhigh",
      } },
    }) + "\n");
    const agents = page.locator(".pane-delegates:visible");
    await agents.locator("summary").click();
    await expect(agents.getByLabel("Task for the agent")).toBeVisible();
    await input.press("c");
    await update("started", "browser_sleep");
    await update("started", "github_review");
    const list = page.locator(".pane-chat-children:visible");
    await expect(list.locator("summary")).toHaveAccessibleName("2 subagents", { timeout: 15_000 });
    await expect(list.locator('[data-agent-state="working"]')).toHaveCount(2);
    await expect(list.getByLabel("Task for the agent")).toBeHidden();
    await expect(list.getByText("github_review")).toBeVisible();
    await expect(list.getByText("gpt-6.3-astra xhigh")).toHaveCount(2);
    if (process.env.CODARA_PROOF_DIR) await page.screenshot({ path: join(process.env.CODARA_PROOF_DIR, "native.png") });
    const view = page.getByRole("group", { name: "Agent view" });
    await view.getByRole("button", { name: "Chat", exact: true }).click();
    await expect(list.locator("summary")).toHaveAccessibleName("2 subagents");
    await expect(list.locator(".pane-agent-name")).toHaveText("browser_sleep");
    await expect(list.locator("summary")).toContainText("+1");
    await list.locator("summary").click();
    await expect(list.locator('[data-agent-state="working"]')).toHaveCount(2);
    await update("completed", "browser_sleep");
    await expect(list.locator("summary")).toHaveAccessibleName("1 subagent", { timeout: 12_000 });
    await expect(list.getByText("browser_sleep")).toHaveCount(0);
    await list.getByRole("button", { name: "Recent tasks" }).click();
    await expect(list.getByText("Codex · Available")).toBeVisible();
    await expect(list.locator(".pane-agent-name")).toHaveText("github_review");
    await expect(list.locator(".roster-head")).toContainText("1 working");
    await expect(list.getByText("browser_sleep")).toBeVisible();
    const active = list.locator("li").filter({ hasText: "browser_sleep" });
    await active.getByRole("button", { name: "Inspect" }).click();
    await expect(active).toContainText("Verified the idle timer.");
    await expect(active).not.toContainText("hidden tool output");
    if (process.env.CODARA_PROOF_DIR) await page.screenshot({ path: join(process.env.CODARA_PROOF_DIR, "native-open.png") });
    await view.getByRole("button", { name: "Terminal", exact: true }).click();
    await list.locator("summary").click();
    await list.getByRole("button", { name: "Recent tasks" }).click();
    await expect(list.getByText("browser_sleep")).toBeVisible();
    await input.press("d");
    await expect(list.getByText("browser_sleep")).toHaveCount(0, { timeout: 10_000 });
    await expect(list.getByText("github_review")).toBeVisible();
    // The CLI can keep the file open briefly after explicitly closing a child.
    await input.press("c");
    await list.getByRole("button", { name: "Recent tasks" }).click({ timeout: 10_000 });
    await expect(list.getByText("browser_sleep")).toBeVisible({ timeout: 10_000 });
    await update("closed", "browser_sleep");
    await expect(list.getByText("browser_sleep")).toHaveCount(0, { timeout: 10_000 });
    await expect(list.getByText("github_review")).toBeVisible();
    await expect(list.locator("summary")).toHaveAccessibleName("1 subagent");
    if (process.env.CODARA_PROOF_DIR) await page.screenshot({ path: join(process.env.CODARA_PROOF_DIR, "native-closed.png") });
    await update("started", "browser_sleep");
    await expect(list.locator("summary")).toHaveAccessibleName("2 subagents", { timeout: 10_000 });
    await update("closed", "github_review");
    await expect(list.locator("summary")).toHaveAccessibleName("1 subagent", { timeout: 10_000 });
    await update("completed", "browser_sleep");
    await expect(list).toHaveCount(0, { timeout: 10_000 });
    await expect(agents.locator("ul")).toBeHidden();
    await expect(agents.locator("summary")).toHaveAccessibleName("Delegate");
    if (process.env.CODARA_PROOF_DIR) await page.screenshot({ path: join(process.env.CODARA_PROOF_DIR, "native-idle.png") });
    await agents.locator("summary").click();
    await expect(agents.getByText("browser_sleep")).toHaveCount(0);
    await input.press("d");
    const task = agents.getByLabel("Task for the agent");
    await task.fill("Keep this draft");
    await update("started", "another_review");
    await expect(list.getByText("another_review")).toBeVisible({ timeout: 10_000 });
    await expect(task).toHaveValue("Keep this draft");
    await list.locator("summary").click();
    await list.locator("summary").click();
    await expect(task).toBeHidden();
    await expect(list.getByText("another_review")).toBeVisible();
    await input.press("s");
    await expect.poll(async () => (await fixture.records()).find((rec) => rec.paneId === paneId)?.sessionId,
      { timeout: 10_000 }).toBe(SECOND);
    await expect(list).toHaveCount(0, { timeout: 10_000 });
    await appendFile(fixture.secondPath, JSON.stringify({
      type: "event_msg", payload: { type: "token_count", info: {
        total_token_usage: { input_tokens: 813, output_tokens: 167, cached_input_tokens: 425 },
        last_token_usage: { total_tokens: 367 }, model_context_window: 500,
      } },
    }) + "\n");
    await app.close();
    app = null;
    expect((await fixture.records()).find((rec) => rec.paneId === paneId)?.active).toBe(true);
    app = await electron.launch({ args: ["."], env: fixture.env });
    await expect.poll(async () => (await fixture.launches()).filter((entry) => entry[0] === "resume").at(-1)?.[1],
      { timeout: 20_000 }).toBe(SECOND);
    const restoredPage = await app.firstWindow();
    await expect(restoredPage.locator('[data-workspace-id="ws-restore"]'))
      .toHaveAttribute("data-agent-count", "1", { timeout: 15_000 });
    await restoredPage.getByRole("group", { name: "Agent view" }).getByRole("button", { name: "Chat" }).click();
    await restoredPage.getByRole("button", { name: "Session details" }).click({ timeout: 15_000 });
    const details = restoredPage.getByRole("dialog", { name: "Session details" });
    await expect(details.locator("dd")).toHaveText(["367", "500", "813", "425", "167"]);
    if (process.env.CODARA_PROOF_DIR) await restoredPage.screenshot({ path: join(process.env.CODARA_PROOF_DIR, "restored.png") });
  } finally {
    await app?.close();
  }
});

test("cold app startup counts every restored agent before visiting another workspace", async () => {
  test.skip(process.platform === "win32", "Fixture uses a Unix CLI wrapper.");
  test.setTimeout(90_000);
  const fixture = await prepare();
  await writeFile(join(fixture.userData, "spark-state.json"), JSON.stringify({
    workspaces: [
      { id: "ws-restore", name: "Restore", cwd: fixture.workspace, workers: [] },
      { id: "ws-other", name: "Other", cwd: join(fixture.workspace, "old"), workers: [] },
    ], activeWorkspaceId: "ws-restore",
  }));
  await writeFile(join(fixture.userData, "agent-session-starts.json"), JSON.stringify({ version: 1,
    entries: [FIRST, SECOND].map((id, index) => ({
      paneId: `boot-pane-${index}`, runtime: "codex", sessionId: id,
      transcriptPath: index === 0 ? fixture.firstPath : fixture.secondPath,
      cwd: fixture.workspace, active: true, source: "process", timestamp: "2026-09-05T12:00:00Z",
    })),
  }));
  const env = { ...fixture.env, SPARK_TEST_CODEX_SECOND_WORKING: "1" };
  let app: ElectronApplication | null = null;
  try {
    app = await electron.launch({ args: ["."], env });
    const page = await app.firstWindow();
    await page.addInitScript(({ workspace, first, second, firstPath, secondPath }) => {
      localStorage.setItem("spark.tabs:ws-restore", JSON.stringify({ v: 6,
        tabs: [first, second].map((id, index) => ({
          id: `boot-tab-${index}`, kind: "terminal", title: `Restored ${index + 1}`,
          activePaneId: `boot-pane-${index}`,
          root: { kind: "leaf", paneId: `boot-pane-${index}`, cwd: workspace,
            agentSession: { runtime: "codex", sessionId: id, cwd: workspace,
              transcriptPath: index === 0 ? firstPath : secondPath,
              active: true, capturedAt: "2026-09-05T12:00:00Z" } },
        })), activeId: "boot-tab-0",
      }));
    }, { workspace: fixture.workspace, first: FIRST, second: SECOND, firstPath: fixture.firstPath, secondPath: fixture.secondPath });
    await page.reload();
    await expect(page.locator('[data-workspace-id="ws-restore"]'))
      .toHaveAttribute("data-agent-count", "1/2", { timeout: 20_000 });
    await page.locator('[data-workspace-id="ws-other"]').evaluate(element => (element as HTMLElement).click());
    await app.close();
    app = null;
    const before = (await fixture.launches()).length;
    app = await electron.launch({ args: ["."], env });
    const restoredPage = await app.firstWindow();
    const row = restoredPage.locator('[data-workspace-id="ws-restore"]');
    await expect.poll(async () => (await fixture.launches()).length, { timeout: 20_000 }).toBe(before + 2);
    await expect(row).toHaveAttribute("data-agent-count", "1/2", { timeout: 15_000 });
    await restoredPage.locator('[data-workspace-id="ws-other"]').evaluate(element => (element as HTMLElement).click());
    await expect(row).toHaveAttribute("data-agent-count", "1/2");
    await expect(restoredPage.locator('[data-workspace-id="ws-other"]')).not.toHaveAttribute("data-agent-count");
  } finally {
    await app?.close();
  }
});

test("quitting before a saved pane mounts preserves it for the next boot", async () => {
  test.skip(process.platform === "win32", "Fixture uses a Unix CLI wrapper.");
  test.setTimeout(60_000);
  const fixture = await prepare();
  const entry = {
    paneId: "restore-pane", runtime: "codex", sessionId: THIRD, cwd: fixture.workspace,
    active: true, source: "shutdown", timestamp: "2026-09-05T12:00:00Z",
  };
  await writeFile(join(fixture.userData, "agent-session-starts.json"), JSON.stringify({ version: 1, entries: [entry] }));
  // The workspace containing restore-pane has not yet been loaded.
  const first = await electron.launch({ args: ["."], env: fixture.env });
  try {
    await first.firstWindow();
  } finally {
    await first.close();
  }
  expect(await fixture.records()).toContainEqual(expect.objectContaining(entry));
  const next = await electron.launch({ args: ["."], env: fixture.env });
  try {
    const page = await next.firstWindow();
    await page.waitForLoadState("domcontentloaded");
    await seedAgentPane(page, fixture.workspace, { sessionId: THIRD });
    await page.reload();
    await expect.poll(async () => (await fixture.launches()).filter(args => args[0] === "resume").map(args => args[1]),
      { timeout: 20_000 }).toEqual([THIRD]);
  } finally {
    await next.close();
  }
});

for (const pointer of ["no-path", "stale-path"] as const) {
  test(`Codex finds its conversation by id after a restart when the pointer has ${pointer === "no-path" ? "no transcript path" : "a stale transcript path"}`, async () => {
    test.skip(process.platform === "win32", "Fixture uses a Unix CLI wrapper.");
    test.setTimeout(60_000);
    const fixture = await prepare();
    let app: ElectronApplication | null = null;
    try {
      app = await electron.launch({ args: ["."], env: fixture.env });
      const page = await app.firstWindow();
      await page.waitForLoadState("domcontentloaded");
      await seedAgentPane(page, fixture.workspace, {
        sessionId: THIRD,
        ...(pointer === "stale-path" ? { transcriptPath: fixture.firstPath.replace(FIRST, THIRD) } : {}),
      });
      await page.reload();
      await expect.poll(async () => (await fixture.launches()).filter((entry) => entry[0] === "resume").at(-1)?.[1],
        { timeout: 20_000 }).toBe(THIRD);
      await expect(page.getByRole("status", { name: "CODEX ready" })).toBeVisible({ timeout: 10_000 });
      await expect.poll(() => readFile(join(fixture.userData, "logs", "main.log"), "utf8"))
        .toContain(`plan codex id=${THIRD} cwd=${fixture.workspace} probe(exists=true resumable=true repairable=-) -> resume (rollout found by id`);
    } finally {
      await app?.close();
    }
  });
}

for (const runtime of ["codex", "claude"] as const) {
  const name = runtime === "claude" ? "Claude" : "Codex";
  test(`a ${name} session whose files are gone keeps its id and says how to retry`, async () => {
    test.skip(process.platform === "win32", "Fixture uses a Unix CLI wrapper.");
    test.setTimeout(60_000);
    const fixture = await prepare();
    if (runtime === "claude") await installClaude(fixture);
    let app: ElectronApplication | null = null;
    try {
      app = await electron.launch({ args: ["."], env: fixture.env });
      const page = await app.firstWindow();
      await page.waitForLoadState("domcontentloaded");
      await seedAgentPane(page, fixture.workspace, { runtime, sessionId: GONE });
      await page.reload();
      // The pane prints the same notice its restore log line records.
      const retry = runtime === "claude" ? `--resume ${GONE}` : `codex resume ${GONE}`;
      await expect.poll(() => readFile(join(fixture.userData, "logs", "main.log"), "utf8"), { timeout: 20_000 })
        .toMatch(new RegExp(`pane=restore-pane notice: ${name} session ${GONE} was not found.*${retry}`));
      expect(await savedAgentSession(page)).toMatchObject({ runtime, sessionId: GONE, active: true });
      await app.close();
      app = null;
      // A new app has no init script to put the original id back.
      app = await electron.launch({ args: ["."], env: fixture.env });
      const restored = await app.firstWindow();
      await expect(restored.locator('[data-terminal-pane-id="restore-pane"]')).toBeVisible({ timeout: 15_000 });
      expect(await savedAgentSession(restored)).toMatchObject({ runtime, sessionId: GONE });
      expect(await fixture.launches()).toEqual([]);
    } finally {
      await app?.close();
    }
  });
}

test("a Codex check that fails at boot keeps the pointer and says how to retry", async () => {
  test.skip(process.platform === "win32", "Fixture uses a Unix CLI wrapper.");
  test.setTimeout(60_000);
  const fixture = await prepare();
  // A Codex home that is a symbolic link is refused, so the check throws.
  const linkedHome = join(dirname(fixture.workspace), "codex-home-link");
  await symlink(fixture.env.CODEX_HOME, linkedHome, "dir");
  let app: ElectronApplication | null = null;
  try {
    app = await electron.launch({ args: ["."], env: { ...fixture.env, CODEX_HOME: linkedHome } });
    const page = await app.firstWindow();
    await page.waitForLoadState("domcontentloaded");
    await seedAgentPane(page, fixture.workspace, { sessionId: THIRD });
    await page.reload();
    await expect.poll(() => readFile(join(fixture.userData, "logs", "main.log"), "utf8"), { timeout: 20_000 })
      .toMatch(new RegExp(`plan codex id=${THIRD} .* -> keep error=`));
    await expect.poll(() => readFile(join(fixture.userData, "logs", "main.log"), "utf8"))
      .toContain(`pane=restore-pane notice: couldn't check codex session ${THIRD}`);
    await page.waitForTimeout(1_500);
    expect(await savedAgentSession(page)).toMatchObject({ sessionId: THIRD, active: true });
    expect((await fixture.launches()).filter((entry) => entry[0] === "resume")).toEqual([]);
  } finally {
    await app?.close();
  }
});

test("a Codex pane asleep at quit comes back asleep and resumes by id on Resume", async () => {
  test.skip(process.platform === "win32", "Fixture uses a Unix CLI wrapper.");
  test.setTimeout(60_000);
  const fixture = await prepare();
  let app: ElectronApplication | null = null;
  try {
    app = await electron.launch({ args: ["."], env: fixture.env });
    const page = await app.firstWindow();
    await page.waitForLoadState("domcontentloaded");
    await seedAgentPane(page, fixture.workspace, { sessionId: THIRD, asleep: true });
    await page.reload();
    const pane = page.locator('[data-terminal-pane-id="restore-pane"]');
    await expect(pane.getByTestId("pane-sleeping-card")).toBeVisible({ timeout: 20_000 });
    await page.waitForTimeout(3_000);
    expect(await fixture.launches()).toEqual([]);
    await pane.getByTestId("pane-resume").click();
    await expect.poll(async () => (await fixture.launches()).filter((entry) => entry[0] === "resume").at(-1)?.[1],
      { timeout: 20_000 }).toBe(THIRD);
    await expect(page.getByRole("status", { name: "CODEX ready" })).toBeVisible({ timeout: 10_000 });
  } finally {
    await app?.close();
  }
});

async function savedAgentSession(page: Page) {
  return page.evaluate(() => JSON.parse(localStorage.getItem("spark.tabs:ws-restore") ?? "{}").tabs?.[0]?.root?.agentSession);
}

// A restored pane as a relaunch hydrates it: no SessionStart record, so
// the probe has only the pointer to go on.
async function seedAgentPane(
  page: Page,
  workspace: string,
  pointer: { runtime?: "codex" | "claude"; sessionId: string; transcriptPath?: string; asleep?: boolean },
): Promise<void> {
  await page.addInitScript(({ workspace, pointer }) => {
    const runtime = pointer.runtime ?? "codex";
    localStorage.setItem("spark.tabs:ws-restore", JSON.stringify({ v: 6, tabs: [{
      id: "restore-terminal", kind: "terminal", title: "terminals", activePaneId: "restore-pane",
      root: { kind: "leaf", paneId: "restore-pane", cwd: workspace,
        agentSession: { runtime, sessionId: pointer.sessionId, cwd: workspace,
          ...(pointer.transcriptPath ? { transcriptPath: pointer.transcriptPath } : {}),
          active: true, capturedAt: "2026-09-01T00:00:00Z" },
        ...(pointer.asleep ? { restoreAsleep: { runtime, sleptAt: Date.parse("2026-09-01T00:10:00Z") } } : {}) },
    }], activeId: "restore-terminal" }));
  }, { workspace, pointer });
}

for (const pointer of ["missing", "stale", "wrong-runtime", "closed"] as const) {
  test(pointer === "closed" ? "Codex keeps an intentionally closed conversation closed" : `Codex restores the process-bound conversation with a ${pointer} renderer pointer`, async () => {
    test.skip(process.platform === "win32", "Fixture uses a Unix CLI wrapper.");
    test.setTimeout(60_000);
    const fixture = await prepare();
    await writeFile(join(fixture.userData, "agent-session-starts.json"), JSON.stringify({ version: 1, entries: [{
      paneId: "restore-pane", runtime: "codex", sessionId: SECOND, transcriptPath: fixture.secondPath,
      cwd: fixture.workspace, active: pointer !== "closed", source: "process", timestamp: "2026-09-05T12:00:00Z",
    }] }));
    let app: ElectronApplication | null = null;
    try {
      app = await electron.launch({ args: ["."], env: {
        ...fixture.env, SPARK_TEST_CODEX_REPLY_NOTICE: pointer === "missing" ? "1" : "0",
      } });
      const page = await app.firstWindow();
      await page.waitForLoadState("domcontentloaded");
      await page.addInitScript(({ pointer, workspace, first, firstPath }) => {
        localStorage.setItem("spark.tabs:ws-restore", JSON.stringify({ v: 6, tabs: [{
          id: "restore-terminal", kind: "terminal", title: "terminals", activePaneId: "restore-pane",
          root: { kind: "leaf", paneId: "restore-pane", cwd: pointer === "stale" ? `${workspace}/old` : workspace,
            ...(pointer !== "missing" ? { agentSession: { runtime: pointer === "wrong-runtime" ? "claude" : "codex", sessionId: first,
              transcriptPath: firstPath, cwd: workspace, active: pointer === "closed" || pointer === "wrong-runtime", capturedAt: "2026-09-01T00:00:00Z" } } : {}) },
        }], activeId: "restore-terminal" }));
      }, { pointer, workspace: fixture.workspace, first: FIRST, firstPath: fixture.firstPath });
      await page.reload();
      if (pointer === "closed") {
        await page.waitForTimeout(5000);
        expect(await fixture.launches()).toEqual([]);
      } else {
        await expect.poll(async () => (await fixture.launches()).filter((entry) => entry[0] === "resume").at(-1)?.[1],
          { timeout: 20_000 }).toBe(SECOND);
        await expect(page.getByRole("status", { name: "CODEX ready" })).toBeVisible({ timeout: 10_000 });
        expect((await fixture.launches()).filter((entry) => entry[0] === "resume").at(-1)).toContain(`cwd:${await realpath(fixture.workspace)}`);
        if (pointer === "missing") {
          await expect.poll(() => readFile(fixture.startupReplies, "utf8").catch(() => "")).toContain("R");
          await page.waitForTimeout(2000);
          expect(await readFile(join(fixture.userData, "logs", "main.log"), "utf8"))
            .not.toContain("Codex: restored previous response");
          expect(await page.evaluate(() => window.spark.notifications.list())).toEqual([]);
          await page.locator(".xterm-helper-textarea:visible").first().press("Enter");
          await expect.poll(async () => (await page.evaluate(() => window.spark.notifications.list()))
            .filter(entry => entry.kind === "terminal.agent.done").map(entry => entry.body))
            .toEqual(["Codex: new prompt completed"]);
        }
      }
    } finally {
      await app?.close();
    }
  });
}

async function installClaude(fixture: Awaited<ReturnType<typeof prepare>>, refuse = false) {
  const bin = dirname(fixture.script);
  const script = join(bin, "claude.js");
  await writeFile(script, `
    const fs = require("node:fs");
    const args = process.argv.slice(2);
    if (args.includes("--version")) { console.log("Claude Code 2.1.261"); process.exit(0); }
    if (args[0] === "auth") { console.log(JSON.stringify({ loggedIn: false })); process.exit(0); }
    fs.appendFileSync(${JSON.stringify(fixture.launchLog)}, JSON.stringify(["claude", ...args, "cwd:" + process.cwd()]) + "\\n");
    if (${refuse} && args.includes("--resume")) {
      console.error("No conversation found with session ID");
      process.exit(1);
    }
    process.stdout.write("Claude Code v2.1.261\\r\\n❯ \\r\\n? for shortcuts\\r\\n");
    process.stdin.setRawMode(true);
    process.stdin.resume();
    process.stdin.on("data", (data) => { if (data.includes(113)) process.exit(0); });
  `);
  await writeFile(join(bin, "claude"), `#!/bin/sh\nexec '${process.execPath.replace(/'/g, "'\\''")}' '${script.replace(/'/g, "'\\''")}' "$@"\n`);
  await chmod(join(bin, "claude"), 0o755);
}

test("a Claude refusal leaves the original id and never launches a replacement", async () => {
  test.skip(process.platform === "win32", "Fixture uses a Unix CLI wrapper.");
  const fixture = await prepare();
  await installClaude(fixture, true);
  const project = join(fixture.env.CLAUDE_CONFIG_DIR, "projects", fixture.workspace.replace(/[^a-zA-Z0-9]/g, "-"));
  await mkdir(project, { recursive: true });
  await writeFile(join(project, `${FIRST}.jsonl`), JSON.stringify({ type: "user", cwd: fixture.workspace, sessionId: FIRST }) + "\n");
  const app = await electron.launch({ args: ["."], env: fixture.env });
  try {
    const page = await app.firstWindow();
    await page.waitForLoadState("domcontentloaded");
    await seedAgentPane(page, fixture.workspace, { runtime: "claude", sessionId: FIRST });
    await page.reload();
    await expect.poll(() => readFile(join(fixture.userData, "logs", "main.log"), "utf8"), { timeout: 15_000 })
      .toMatch(new RegExp(`Claude declined to resume session ${FIRST}.*--resume ${FIRST}`));
    // The old refusal handler injected a new session command after 400 ms.
    await page.waitForTimeout(1000);
    expect(await fixture.launches()).toHaveLength(1);
    expect(await savedAgentSession(page)).toMatchObject({ runtime: "claude", sessionId: FIRST });
  } finally {
    await app.close();
  }
});

for (const stale of [false, true]) {
  test(`Claude resumes past 64 KiB of metadata with ${stale ? "a stale" : "the original"} project directory`, async () => {
    test.skip(process.platform === "win32", "Fixture uses a Unix CLI wrapper.");
    test.setTimeout(60_000);
    const fixture = await prepare();
    await installClaude(fixture);
    const cwd = join(fixture.workspace, "original");
    const savedCwd = stale ? join(fixture.workspace, "old") : cwd;
    const project = join(fixture.env.CLAUDE_CONFIG_DIR, "projects", cwd.replace(/[^a-zA-Z0-9]/g, "-"));
    const transcriptPath = join(project, `${FIRST}.jsonl`);
    await mkdir(cwd);
    await mkdir(project, { recursive: true });
    const metadata = JSON.stringify({ type: "file-history-snapshot", snapshot: { path: "x".repeat(1024) } });
    const user = JSON.stringify({ type: "user", sessionId: FIRST, cwd, message: { role: "user", content: "fixture" } });
    await writeFile(transcriptPath, (metadata + "\n").repeat(64) + user + "\n");
    const app = await electron.launch({ args: ["."], env: fixture.env });
    try {
      const page = await app.firstWindow();
      await page.waitForLoadState("domcontentloaded");
      await seedAgentPane(page, savedCwd, { runtime: "claude", sessionId: FIRST });
      await page.reload();
      // The restored status can paint before the child executable runs.
      await expect.poll(() => fixture.launches(), { timeout: 20_000 }).toHaveLength(1);
      await expect(page.getByRole("status", { name: "CLAUDE ready" })).toBeVisible({ timeout: 20_000 });
      const launches = await fixture.launches();
      expect(launches).toHaveLength(1);
      expect(launches[0]).toEqual(expect.arrayContaining(["claude", "--resume", FIRST, `cwd:${await realpath(cwd)}`]));
      expect(launches[0]).not.toContain("--session-id");
      await expect.poll(() => savedAgentSession(page)).toMatchObject({
        runtime: "claude", sessionId: FIRST, cwd, ...(stale ? { transcriptPath } : {}),
      });
    } finally {
      await app.close();
    }
  });
}

test("restart restores hidden Claude and leaves a closed Claude conversation closed", async () => {
  test.skip(process.platform === "win32", "Fixture uses a Unix CLI wrapper.");
  test.setTimeout(90_000);
  const fixture = await prepare();
  await installClaude(fixture);
  const project = join(fixture.env.CLAUDE_CONFIG_DIR, "projects", fixture.workspace.replace(/[^a-zA-Z0-9]/g, "-"));
  await mkdir(project, { recursive: true });
  for (const id of [FIRST, SECOND]) {
    await writeFile(join(project, `${id}.jsonl`), JSON.stringify({ type: "user", message: { role: "user", content: "fixture" } }) + "\n");
  }
  await writeFile(join(fixture.userData, "spark-state.json"), JSON.stringify({
    workspaces: [{ id: "ws-restore", name: "Restore", cwd: fixture.workspace, workers: [] },
      { id: "ws-other", name: "Other", cwd: join(fixture.workspace, "old"), workers: [] }], activeWorkspaceId: "ws-restore",
  }));
  await writeFile(join(fixture.userData, "agent-session-starts.json"), JSON.stringify({ version: 1,
    entries: [FIRST, SECOND].map((sessionId, index) => ({ paneId: `claude-pane-${index}`, runtime: "claude", sessionId,
      transcriptPath: join(project, `${sessionId}.jsonl`), cwd: fixture.workspace, active: true,
      timestamp: "2026-09-05T12:00:00Z" })),
  }));
  let app: ElectronApplication | null = null;
  try {
    app = await electron.launch({ args: ["."], env: fixture.env });
    const page = await app.firstWindow();
    await page.addInitScript(({ workspace, first, second }) => {
      localStorage.setItem("spark.tabs:ws-restore", JSON.stringify({ v: 6,
        tabs: [first, second].map((id, index) => ({ id: `claude-tab-${index}`, kind: "terminal", title: `Claude ${index}`,
          activePaneId: `claude-pane-${index}`, root: { kind: "leaf", paneId: `claude-pane-${index}`, cwd: workspace,
            agentSession: { runtime: "claude", sessionId: id, cwd: workspace, active: true, capturedAt: "2026-09-01T00:00:00Z" } } })),
        activeId: "claude-tab-1",
      }));
    }, { workspace: fixture.workspace, first: FIRST, second: SECOND });
    await page.reload();
    await expect.poll(async () => (await fixture.launches()).length, { timeout: 20_000 }).toBe(2);
    const closedPane = page.locator('[data-terminal-pane-id="claude-pane-1"]');
    await expect(closedPane.getByRole("status", { name: "CLAUDE ready" })).toBeVisible({ timeout: 15_000 });
    await closedPane.locator(".xterm-helper-textarea").press("q");
    await expect(closedPane.getByRole("status", { name: "CLAUDE ready" })).toHaveCount(0, { timeout: 10_000 });
    await page.locator('[data-workspace-id="ws-other"]').evaluate(element => (element as HTMLElement).click());
    await app.close();
    app = null;
    expect((await fixture.records()).find(rec => rec.paneId === "claude-pane-0")?.active).toBe(true);
    expect((await fixture.records()).find(rec => rec.paneId === "claude-pane-1")?.active).toBe(false);
    const before = (await fixture.launches()).length;
    app = await electron.launch({ args: ["."], env: fixture.env });
    await expect.poll(async () => (await fixture.launches()).length, { timeout: 20_000 }).toBe(before + 1);
    expect((await fixture.launches()).at(-1)).toContain(FIRST);
    await expect((await app.firstWindow()).locator('[data-workspace-id="ws-restore"]'))
      .toHaveAttribute("data-agent-count", "1", { timeout: 10_000 });
    await (await app.firstWindow()).waitForTimeout(3000);
    expect((await fixture.launches()).length).toBe(before + 1);
  } finally {
    await app?.close();
  }
});

async function prepare() {
  const root = await mkdtemp(join(tmpdir(), "codara-codex-restore-e2e-"));
  const userData = join(root, "app");
  const workspace = join(root, "workspace");
  const bin = join(root, "bin");
  const codexHome = join(root, "codex-home");
  const sessions = join(codexHome, "sessions", "2026", "08", "01");
  await Promise.all([userData, join(workspace, "old"), bin, sessions].map((dir) => mkdir(dir, { recursive: true })));
  const firstPath = join(sessions, `rollout-2026-08-01T00-00-00-${FIRST}.jsonl`);
  const secondPath = join(sessions, `rollout-2026-08-01T00-00-01-${SECOND}.jsonl`);
  for (const [id, path] of [[FIRST, firstPath], [SECOND, secondPath]]) {
    await writeFile(path, JSON.stringify({ type: "session_meta", payload: { id, cwd: workspace, source: "cli", timestamp: "2026-08-01T00:00:00Z",
      base_instructions: { text: "CLI instructions. ".repeat(2000) } } }) +
      "\n" + JSON.stringify({ type: "event_msg", payload: { type: "user_message", message: "fixture ".repeat(200) } }) + "\n");
  }
  const segmentDay = join(codexHome, "sessions", "2026", "08", "02");
  await mkdir(segmentDay, { recursive: true });
  const thirdPath = join(segmentDay, `rollout-2026-08-02T09-00-00-${THIRD}_55555555-5555-4555-8555-555555555555.jsonl`);
  await writeFile(thirdPath, JSON.stringify({ type: "session_meta", payload: { id: THIRD, cwd: workspace, source: "cli",
    timestamp: "2026-08-02T09:00:00Z" } }) + "\n" + JSON.stringify({ type: "event_msg", payload: { type: "user_message",
    message: "fixture ".repeat(200) } }) + "\n");
  // Older than every other rollout, so discovery never binds it to a new launch.
  await utimes(thirdPath, new Date("2026-08-02T09:00:00Z"), new Date("2026-08-02T09:00:00Z"));
  const launchLog = join(root, "launches.jsonl");
  const startupReplies = join(root, "terminal-replies.txt");
  const script = join(bin, "codex.js");
  await writeFile(script, `
    const fs = require("node:fs");
    const argv = process.argv.slice(2);
    if (argv.includes("--version")) { console.log("codex-cli 0.153.4"); process.exit(0); }
    // Codara puts its config overrides first (codex -c mcp_servers...=... resume <id>),
    // which Codex accepts before a subcommand. Read the subcommand the same way.
    const args = [];
    for (let i = 0; i < argv.length; i++) {
      if (args.length === 0 && (argv[i] === "-c" || argv[i] === "--config")) i++;
      else if (args.length > 0 || !/^--config=/.test(argv[i])) args.push(argv[i]);
    }
    fs.appendFileSync(${JSON.stringify(launchLog)}, JSON.stringify([...args, "cwd:" + process.cwd()]) + "\\n");
    const paths = ${JSON.stringify({ [FIRST]: firstPath, [SECOND]: secondPath, [THIRD]: thirdPath })};
    let current;
    let child;
    const show = () => process.stdout.write("\\x1b[2J\\x1b[HOpenAI Codex (v0.153.4)\\r\\n" +
      (process.env.SPARK_TEST_CODEX_SECOND_WORKING === "1" && args[1] === ${JSON.stringify(SECOND)}
        ? "• Working (9m 21s • esc to interrupt)\\r\\n" : "") +
      "› Ask Codex to do anything\\r\\ngpt-6-astra high · ~/workspace");
    const select = (id) => { current = fs.openSync(paths[id], "a"); fs.writeSync(current, "\\n"); show(); };
    show();
    process.stdin.setRawMode(true);
    process.stdin.resume();
    process.stdin.on("data", (data) => {
      if (process.env.SPARK_TEST_CODEX_REPLY_NOTICE === "1") {
        if (/\\x1b\\[\\d+;\\d+R/.test(data.toString())) {
          fs.appendFileSync(${JSON.stringify(startupReplies)}, data);
          process.stdout.write("\\x1b]9;Codex: restored previous response\\x07");
        } else if (data.includes(13)) {
          process.stdout.write("\\x1b]9;Codex: new prompt completed\\x07");
        }
        return;
      }
      if (data.toString() === "c") {
        child = fs.openSync(${JSON.stringify(join(sessions, "rollout-2026-08-01T00-01-00-" + GONE + ".jsonl"))}, "w");
        fs.writeSync(child, JSON.stringify({ type: "session_meta", payload: {
          id: ${JSON.stringify(GONE)}, cwd: process.cwd(), source: { subagent: { thread_spawn: {
            parent_thread_id: ${JSON.stringify(FIRST)}, agent_path: "/root/browser_sleep",
          } } },
        } }) + "\\n");
        fs.writeSync(child, JSON.stringify({ type: "response_item", payload: {
          type: "message", role: "assistant", content: [
            { type: "output_text", text: "Verified the idle timer." },
            { type: "tool_result", text: "hidden tool output" },
          ],
        } }) + "\\n");
      }
      if (data.toString() === "d" && child) { fs.closeSync(child); child = null; }
      if (data.includes(115)) select(${JSON.stringify(SECOND)});
    });
    if (args[0] === "delayed") setTimeout(() => select(${JSON.stringify(FIRST)}), 18000);
    else select(args[0] === "resume" ? args[1] : ${JSON.stringify(FIRST)});
    if (process.env.SPARK_TEST_CODEX_REPLY_NOTICE === "1") process.stdout.write("\\x1b[6n");
  `);
  const wrapper = join(bin, "codex");
  await writeFile(wrapper, `#!/bin/sh\nexec '${process.execPath.replace(/'/g, "'\\''")}' '${script.replace(/'/g, "'\\''")}' "$@"\n`);
  await chmod(wrapper, 0o755);
  // Keep login-shell PATH reconstruction inside the fixture, so installed
  // CLIs and personal shell profiles cannot replace the fake executables.
  const shell = join(bin, "bash");
  await writeFile(shell, '#!/bin/sh\nexec /bin/bash --noprofile --norc "$@"\n');
  await chmod(shell, 0o755);
  await writeFile(join(userData, "spark-preferences.json"), JSON.stringify({ restoreAgentSessions: true }));
  await writeFile(join(userData, "spark-state.json"), JSON.stringify({
    workspaces: [{ id: "ws-restore", name: "Restore", cwd: workspace, color: "#34D3C3", workers: [] }],
    activeWorkspaceId: "ws-restore",
  }));
  return {
    userData, workspace, script, firstPath, secondPath, launchLog, startupReplies,
    env: { ...process.env, PATH: `${bin}${delimiter}${process.env.PATH ?? ""}`, SHELL: shell,
      CODEX_HOME: codexHome, SPARK_USER_DATA_DIR: userData, CODARA_HOME_DIR: userData, SPARK_HOME_DIR: userData,
      CLAUDE_CONFIG_DIR: join(root, "claude-home"), GROK_HOME: join(root, "grok-home"),
      SPARK_SKIP_LEGACY_MIGRATION: "1", SPARK_NO_SHELL_INTEGRATION: "1" },
    records: async (): Promise<Array<{ paneId: string; sessionId: string; active: boolean }>> => {
      try { return JSON.parse(await readFile(join(userData, "agent-session-starts.json"), "utf8")).entries; } catch { return []; }
    },
    launches: async (): Promise<string[][]> => {
      try { return (await readFile(launchLog, "utf8")).trim().split("\n").map((line) => JSON.parse(line)); } catch { return []; }
    },
  };
}

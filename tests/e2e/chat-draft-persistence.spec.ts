import { test, expect, type ElectronApplication, type Page } from "@playwright/test";
import { _electron as electron } from "playwright";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { stubPanes } from "./fixtures/inert-panes";

test("Agent chat drafts survive editor and workspace navigation", async () => {
  const fixture = await prepareWorkspace();
  let app: ElectronApplication | null = null;
  try {
    app = await electron.launch({
      args: ["."],
      env: {
        ...process.env,
        SPARK_USER_DATA_DIR: fixture.userDataDir,
        CODARA_HOME_DIR: fixture.userDataDir,
        SPARK_HOME_DIR: fixture.userDataDir,
        SPARK_SKIP_LEGACY_MIGRATION: "1",
        SPARK_NO_SHELL_INTEGRATION: "1",
        CODARA_E2E_SEED_TERMINAL: "0",
      },
    });
    const page = await app.firstWindow();
    await page.setViewportSize({ width: 1200, height: 800 });
    await page.waitForLoadState("domcontentloaded");

    await stubPanes(app);
    const launch = () => page.getByRole("region", { name: "Start a session" })
      .getByRole("button", { name: "Codex", exact: true }).click();
    const composer = page.getByRole("textbox", { name: "Message Codex" });
    await launch();
    await expect(composer).toBeVisible();
    const tabId = await page.locator('[role="tab"][aria-selected="true"][data-tab-id]').getAttribute("data-tab-id");
    const agentTab = page.locator(`[role="tab"][data-tab-id="${tabId}"]`);
    await composer.fill("Workspace A keeps this unfinished prompt.");
    await composer.evaluate((element) => {
      element.setAttribute("data-retained-draft-probe", "workspace-a");
    });

    // An editor covers the chat without unmounting its draft.
    await page.evaluate((path) => {
      window.dispatchEvent(new CustomEvent("spark:open-file", { detail: { path } }));
    }, fixture.workspaceAFile);
    await expect(page.getByRole("tab", { name: /README\.md/ })).toBeVisible();
    await expect(page.locator("[data-pane-chat-composer]")).toHaveCount(1);
    await expect(composer).toHaveCount(0);

    await agentTab.click();
    await expect(composer).toHaveValue("Workspace A keeps this unfinished prompt.");
    await expect(composer).toHaveAttribute("data-retained-draft-probe", "workspace-a");

    // A second workspace owns an independent draft under its own chat-tab key.
    await page.locator('[data-workspace-id="ws-draft-b"]').dispatchEvent("click");
    await launch();
    await expect(composer).toHaveValue("");
    await composer.fill("Workspace B has a different unfinished prompt.");

    await page.locator('[data-workspace-id="ws-draft-a"]').click();
    await expect(agentTab).toHaveAttribute("aria-selected", "true");
    await expect(composer).toHaveValue("Workspace A keeps this unfinished prompt.");
    await expect(composer).toHaveAttribute("data-retained-draft-probe", "workspace-a");

    await page.locator('[data-workspace-id="ws-draft-b"]').dispatchEvent("click");
    await expect(composer).toHaveValue("Workspace B has a different unfinished prompt.");
  } finally {
    await app?.close();
  }
});

test("read-only transcripts stay mounted across workspace navigation", async () => {
  const fixture = await prepareWorkspace();
  let app: ElectronApplication | null = null;
  try {
    app = await electron.launch({
      args: ["."],
      env: {
        ...process.env,
        SPARK_USER_DATA_DIR: fixture.userDataDir,
        CODARA_HOME_DIR: fixture.userDataDir,
        SPARK_HOME_DIR: fixture.userDataDir,
        SPARK_SKIP_LEGACY_MIGRATION: "1",
        SPARK_NO_SHELL_INTEGRATION: "1",
        CODARA_E2E_SEED_TERMINAL: "0",
      },
    });
    const page = await app.firstWindow();
    await page.setViewportSize({ width: 1200, height: 800 });
    await page.waitForLoadState("domcontentloaded");

    await seedConversation(
      page,
      "ws-draft-a",
      "workspace-a",
      fixture.workspaceADir,
      "Workspace A conversation",
      "A retained conversation message",
    );
    const conversation = page.locator('[aria-hidden="false"] [data-testid="cora-conversation"]');
    await expect(page.getByText("A retained conversation message", { exact: true })).toBeVisible();
    await conversation.evaluate((element) => {
      element.setAttribute("data-retained-conversation-probe", "workspace-a");
    });
    await expect(page.getByTestId("run-transcript")).toContainText("Workspace A conversation");
    await page.locator('[data-workspace-id="ws-draft-b"]').dispatchEvent("click");
    await seedConversation(
      page,
      "ws-draft-b",
      "workspace-b",
      fixture.workspaceBDir,
      "Workspace B conversation",
      "B retained conversation message",
    );
    await expect(page.getByText("B retained conversation message", { exact: true })).toBeVisible();
    await expect(page.getByText("A retained conversation message", { exact: true })).toBeHidden();
    await page.locator('[data-workspace-id="ws-draft-a"]').dispatchEvent("click");
    await expect(
      page.locator('[aria-hidden="false"] [data-testid="cora-conversation"]'),
    ).toHaveAttribute(
      "data-retained-conversation-probe",
      "workspace-a",
    );
    await expect(page.getByText("A retained conversation message", { exact: true })).toBeVisible();
    await expect(page.getByText("B retained conversation message", { exact: true })).toBeHidden();
    await expect(page.locator('[data-testid="run-transcript"]:visible')).toContainText("Workspace A conversation");
  } finally {
    await app?.close();
  }
});

// A long chat is shown before react-virtuoso's own reveal (list-reveal.ts).
// The override must only lift Virtuoso's hold, never an ancestor's: a
// retained chat behind another workspace or an editor must stay hidden.
test("a long chat shown early stays hidden behind other views", async () => {
  const fixture = await prepareWorkspace();
  let app: ElectronApplication | null = null;
  try {
    app = await electron.launch({
      args: ["."],
      env: {
        ...process.env,
        SPARK_USER_DATA_DIR: fixture.userDataDir,
        CODARA_HOME_DIR: fixture.userDataDir,
        SPARK_HOME_DIR: fixture.userDataDir,
        SPARK_SKIP_LEGACY_MIGRATION: "1",
        SPARK_NO_SHELL_INTEGRATION: "1",
        CODARA_E2E_SEED_TERMINAL: "0",
      },
    });
    const page = await app.firstWindow();
    await page.setViewportSize({ width: 1200, height: 800 });
    await page.waitForLoadState("domcontentloaded");

    await page.evaluate(
      async ({ cwd }) => {
        const spark = (window as unknown as { spark: any }).spark;
        const run = await spark.orchestration.createRun({
          workspaceId: "ws-draft-a",
          workspaceName: "workspace-a",
          cwd,
          title: "Long retained chat",
        });
        const answer = Array.from({ length: 12 }, (_, line) => `Line ${line} of a long answer about the rail.`).join("\n\n");
        for (let index = 0; index < 30; index += 1) {
          await spark.orchestration.addRunMessage({ runId: run.id, author: "user", kind: "note", message: `Question ${index}` });
          await spark.orchestration.addRunMessage({ runId: run.id, author: "spark", kind: "note", message: `${answer}\n\nAnswer ${index} ends here` });
        }
      },
      { cwd: fixture.workspaceADir },
    );
    await openHistory(page, "Long retained chat");

    const list = page.locator(
      '[data-testid="cora-conversation"][data-list-revealed] > [data-virtuoso-scroller] > [data-viewport-type] > [data-testid="virtuoso-item-list"]',
    );
    await expect(list).toHaveCount(1, { timeout: 15_000 });
    const visibility = () => list.evaluate((element) => getComputedStyle(element).visibility);
    await expect.poll(visibility).toBe("visible");
    await expect(page.getByText("Answer 29 ends here", { exact: true })).toBeVisible();

    await page.locator('[data-workspace-id="ws-draft-b"]').dispatchEvent("click");
    await expect.poll(visibility).toBe("hidden");

    await page.locator('[data-workspace-id="ws-draft-a"]').dispatchEvent("click");
    await expect.poll(visibility).toBe("visible");
    await page.evaluate((path) => {
      window.dispatchEvent(new CustomEvent("spark:open-file", { detail: { path } }));
    }, fixture.workspaceAFile);
    await expect(page.getByRole("tab", { name: /README\.md/ })).toBeVisible();
    await expect.poll(visibility).toBe("hidden");
  } finally {
    await app?.close();
  }
});

async function openHistory(page: Page, title: string): Promise<void> {
  await page.getByRole("button", { name: "Automations menu", exact: true }).click();
  await page.getByRole("menuitem", { name: "Archived runs", exact: true }).click();
  await page.getByRole("option", { name: new RegExp(title) }).click();
}

async function seedConversation(
  page: Page,
  workspaceId: string,
  workspaceName: string,
  cwd: string,
  title: string,
  message: string,
): Promise<void> {
  await page.evaluate(
    async ({ workspaceId, workspaceName, cwd, title, message }) => {
      const spark = (window as unknown as { spark: any }).spark;
      const run = await spark.orchestration.createRun({
        workspaceId,
        workspaceName,
        cwd,
        title,
      });
      await spark.orchestration.addRunMessage({
        runId: run.id,
        clientMessageId: `e2e-${run.id}`,
        author: "user",
        kind: "note",
        message,
        deliveryState: "acknowledged",
      });
    },
    { workspaceId, workspaceName, cwd, title, message },
  );
  await openHistory(page, title);
}

async function prepareWorkspace(): Promise<{
  userDataDir: string;
  workspaceAFile: string;
  workspaceADir: string;
  workspaceBDir: string;
}> {
  const root = await mkdtemp(join(tmpdir(), "codara-chat-draft-e2e-"));
  const userDataDir = join(root, "user-data");
  const workspaceA = join(root, "workspace-a");
  const workspaceB = join(root, "workspace-b");
  await Promise.all([
    mkdir(userDataDir, { recursive: true }),
    mkdir(workspaceA, { recursive: true }),
    mkdir(workspaceB, { recursive: true }),
  ]);
  const workspaceAFile = join(workspaceA, "README.md");
  await Promise.all([
    writeFile(workspaceAFile, "# Workspace A\n", "utf8"),
    writeFile(join(workspaceB, "README.md"), "# Workspace B\n", "utf8"),
  ]);
  await writeFile(
    join(userDataDir, "spark-state.json"),
    JSON.stringify(
      {
        workspaces: [
          {
            id: "ws-draft-a",
            name: "workspace-a",
            cwd: workspaceA,
            color: "#34D3C3",
            workers: [],
          },
          {
            id: "ws-draft-b",
            name: "workspace-b",
            cwd: workspaceB,
            color: "#78A8FF",
            workers: [],
          },
        ],
        activeWorkspaceId: "ws-draft-a",
      },
      null,
      2,
    ),
    "utf8",
  );
  return { userDataDir, workspaceAFile, workspaceADir: workspaceA, workspaceBDir: workspaceB };
}

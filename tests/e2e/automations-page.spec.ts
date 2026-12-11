import { test, expect, type ElectronApplication, type Locator } from "@playwright/test";
import { _electron as electron } from "playwright";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("automations page with harness, model and effort in the flow editor", async () => {
  test.setTimeout(90_000);
  const { root, userDataDir } = await prepareElectronWorkspace("spark-automations-page-e2e-");

  let app: ElectronApplication | null = null;
  try {
    app = await launchApp(userDataDir);
    const page = await app.firstWindow();
    await page.waitForLoadState("domcontentloaded");
    await expect(page.getByText("workspace").first()).toBeVisible();

    // Open the Automations page via its global chord.
    await page.keyboard.press(automationsChord());

    await expect(page.getByText(/Pick a harness and model/)).toBeVisible();

    // "New automation" opens the sentence with the proven workflows under it, and
    // the flow editor is one click away.
    await clickAttached(page.getByRole("button", { name: "New automation", exact: true }).first());
    await expect(page.getByText("Start from a proven workflow", { exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: /Fix until tests pass/ })).toBeVisible();
    await expect(page.getByRole("button", { name: /Start blank/ })).toBeVisible();
    await clickAttached(page.getByRole("button", { name: "Open in flow editor", exact: true }));

    await clickAttached(page.locator(".react-flow__node-worker"));
    const harness = page.getByLabel("Harness", { exact: true });
    const model = page.getByLabel("Model", { exact: true });
    await expect(harness).toHaveValue("claude");
    await expect(model).toHaveValue("claude-opus-5");
    await harness.selectOption("codex");
    await expect(model).toHaveValue("gpt-5.6-sol");
    await expect(page.getByLabel("Effort", { exact: true })).toHaveValue("medium");

    // Prompt variables still explain themselves on hover (and through
    // aria-describedby for keyboard/screen-reader users).
    const iterationVariable = page.getByRole("button", { name: "{{iteration}}", exact: true });
    await iterationVariable.hover();
    const iterationTooltip = page.getByRole("tooltip").filter({ hasText: "current loop pass number" });
    await expect(iterationTooltip).toBeVisible();
    await expect(iterationTooltip).toContainText("Click to insert");
  } finally {
    await app?.close();
    await rm(root, { recursive: true });
  }
});

test("the launcher offers one Automations tab even when opened twice", async () => {
  const { root, userDataDir } = await prepareElectronWorkspace("spark-automations-strip-e2e-");
  const app = await launchApp(userDataDir);
  try {
    const page = await app.firstWindow();
    await expect(page.getByRole("region", { name: "Start a session" })).toBeVisible();
    const open = page.getByRole("button", { name: "Open the Automations tab" });
    await open.click();
    const tab = page.getByRole("tab", { name: /Automations/ });
    await expect(tab).toHaveAttribute("aria-selected", "true");
    await expect(page.getByRole("button", { name: "New automation", exact: true }).first()).toBeVisible();
    await open.click();
    await expect(tab).toHaveCount(1);
    await expect(page.locator(".spark-terminal-pane")).toHaveCount(0);
  } finally {
    await app.close();
    await rm(root, { recursive: true });
  }
});

async function launchApp(userDataDir: string): Promise<ElectronApplication> {
  return electron.launch({
    args: ["."],
    env: {
      ...process.env,
      // Pin every home override the app honors: a shell inside the dev app
      // exports SPARK_HOME_DIR, which outranks SPARK_USER_DATA_DIR and would
      // point this instance at the user's real ~/.codarastudio state.
      HOME: join(userDataDir, "fixture-home"),
      USERPROFILE: join(userDataDir, "fixture-home"),
      XDG_CONFIG_HOME: join(userDataDir, "fixture-home", ".config"),
      CLAUDE_CONFIG_DIR: join(userDataDir, "fixture-home", ".claude"),
      CODEX_HOME: join(userDataDir, "fixture-home", ".codex"),
      PI_CODING_AGENT_DIR: join(userDataDir, "pi-agent"),
      SPARK_USER_DATA_DIR: userDataDir,
      CODARA_HOME_DIR: userDataDir,
      SPARK_HOME_DIR: userDataDir,
      SPARK_SKIP_LEGACY_MIGRATION: "1",
      SPARK_NO_SHELL_INTEGRATION: "1",
      CODARA_E2E_SEED_TERMINAL: "0",
    },
  });
}

async function clickAttached(locator: Locator): Promise<void> {
  await expect(locator).toBeAttached();
  await locator.dispatchEvent("click");
}

// The automations.open default chord (Mod+Shift+A) with the platform's Mod.
function automationsChord(): string {
  const mod = process.platform === "darwin" ? "Meta" : "Control";
  return `${mod}+Shift+A`;
}

async function prepareElectronWorkspace(
  prefix: string,
): Promise<{ root: string; userDataDir: string; workspaceDir: string }> {
  const root = await mkdtemp(join(tmpdir(), prefix));
  const userDataDir = join(root, "user-data");
  const workspaceDir = join(root, "workspace");
  await mkdir(join(userDataDir, "fixture-home"), { recursive: true });
  await mkdir(workspaceDir, { recursive: true });
  await writeFile(join(workspaceDir, "README.md"), "# E2E workspace\n", "utf8");
  await writeFile(
    join(userDataDir, "spark-state.json"),
    JSON.stringify(
      {
        workspaces: [
          {
            id: "ws-automations-e2e",
            name: "workspace",
            cwd: workspaceDir,
            color: "#F0C419",
            workers: [],
          },
        ],
        activeWorkspaceId: "ws-automations-e2e",
      },
      null,
      2,
    ),
    "utf8",
  );
  return { root, userDataDir, workspaceDir };
}

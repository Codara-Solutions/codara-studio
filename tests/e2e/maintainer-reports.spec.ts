import { expect, test, type ElectronApplication, type Page } from "@playwright/test";
import { _electron as electron } from "playwright";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { takeScreenshot } from "./screenshot";

const { startFeedbackService } = require("./fixtures/feedback-service.cjs");

// Reports from users: a maintainer signs in from Settings, reads made-up
// reports and marks one group done, against a local stand-in for the service.
// Neither GitHub nor the real service is called: the test stands in for the
// browser. REPORTS_SHOTS=<dir> saves the screenshots there.

let counter = 0;
function report(fields: Record<string, unknown>) {
  counter += 1;
  return {
    id: `00000000-0000-4000-8000-${String(counter).padStart(12, "0")}`,
    createdAt: new Date(Date.UTC(2026, 11, 30 - counter, 12)).toISOString(),
    kind: "bug",
    source: "user",
    appVersion: "1.4.2",
    platform: "linux-x64",
    contact: null,
    status: "open",
    doneAt: null,
    ...fields,
  };
}

const problem = (summary: string, area: string) =>
  report({ kind: "other", source: "agent", message: `[Studio issue] ${area} · flaky · affects both\n${summary}` });

async function shots(page: Page, name: string): Promise<void> {
  for (const [theme, mode] of [["codara-classic", "dark"], ["codara-daylight", "light"]] as const) {
    await page.evaluate((value) => window.spark.preferences.set("theme", value), theme);
    await expect.poll(() => page.evaluate(() => document.documentElement.dataset.theme)).toBe(theme);
    const file = `${name}-${mode}.png`;
    const dir = process.env.REPORTS_SHOTS;
    await takeScreenshot(page, { path: dir ? join(dir, file) : test.info().outputPath(file), animations: "disabled" });
  }
  await page.evaluate(() => window.spark.preferences.set("theme", "codara-classic"));
}

test("a maintainer signs in, reads reports as plain text and marks a group done", async () => {
  test.setTimeout(120_000);
  const root = await mkdtemp(join(tmpdir(), "codara-reports-"));
  const home = join(root, "home");
  const codaraHome = join(root, "codara-home");
  const workspace = join(root, "workspace");
  await Promise.all([home, codaraHome, workspace].map((dir) => mkdir(dir, { recursive: true })));
  await writeFile(
    join(codaraHome, "spark-state.json"),
    JSON.stringify({
      workspaces: [{ id: "ws-reports", name: "demo", cwd: workspace, color: "#34D3C3", workers: [] }],
      activeWorkspaceId: "ws-reports",
    }),
    "utf8",
  );
  const service = await startFeedbackService({ clientId: "FAKEclient" });
  service.state.items.push(
    ...[1, 2, 3].map(() => problem("chat freezes after resume", "sessions")),
    report({
      message: "The file tree loses its place after a rename.\n<b>not bold</b> [not a link](https://example.com)",
      contact: "person@example.com",
      platform: "darwin-arm64",
    }),
    report({ kind: "idea", message: "Let me pin a terminal tab so it survives Close others.", platform: "win32-x64" }),
    problem("panel stays empty after switching workspace", "git"),
  );
  let app: ElectronApplication | null = null;
  try {
    app = await electron.launch({
      args: ["."],
      env: {
        ...(process.env as Record<string, string>),
        HOME: home,
        USERPROFILE: home,
        ZDOTDIR: home,
        SPARK_USER_DATA_DIR: codaraHome,
        CODARA_HOME_DIR: codaraHome,
        SPARK_HOME_DIR: codaraHome,
        SPARK_SKIP_LEGACY_MIGRATION: "1",
        SPARK_NO_SHELL_INTEGRATION: "1",
        SPARK_ALLOW_MULTI: "1",
        CODARA_DISABLE_KEYCHAIN: "1",
        CODARA_FEEDBACK_URL: service.url,
      },
    });
    const page = await app.firstWindow();
    await page.waitForLoadState("domcontentloaded");
    await expect(page.locator(".spark-tabbar")).toBeVisible({ timeout: 30_000 });
    // A stand-in keyring (the real one is never touched) and browser.
    await app.evaluate(({ safeStorage, shell }) => {
      const flip = (data: Buffer) => Buffer.from(data.map((byte) => byte ^ 0x5a));
      safeStorage.isEncryptionAvailable = () => true;
      safeStorage.encryptString = (text) => flip(Buffer.from(text));
      safeStorage.decryptString = (data) => flip(data).toString();
      delete process.env.CODARA_DISABLE_KEYCHAIN;
      shell.openExternal = async (url) => {
        (globalThis as { opened?: string }).opened = url;
      };
    });
    await page.setViewportSize({ width: 1280, height: 800 });

    await page.getByRole("button", { name: "Settings", exact: true }).first().click({ force: true });
    const settings = page.getByRole("dialog", { name: "Settings" });
    const nav = settings.locator("nav");
    await nav.getByRole("button", { name: "About", exact: true }).click({ force: true });
    await expect(nav.getByRole("button", { name: "Reports", exact: true })).toHaveCount(0);

    await settings.getByRole("button", { name: "Sign in with GitHub" }).click();
    const opened = () => app!.evaluate(() => (globalThis as { opened?: string }).opened ?? "");
    await expect.poll(opened).toContain("https://github.com/login/oauth/authorize?");
    const authorize = new URL(await opened());
    const callback = new URL(authorize.searchParams.get("redirect_uri")!);
    callback.search = new URLSearchParams({ code: "FAKEcode1", state: authorize.searchParams.get("state")! }).toString();
    expect((await fetch(callback)).status).toBe(200);
    await settings.getByRole("button", { name: "Open reports" }).click();

    await expect(settings.getByText("3 reports")).toBeVisible();
    await expect(settings.locator(".rp-report")).toHaveCount(4);
    await settings.getByRole("button", { name: /loses its place/ }).click();
    await expect(settings.locator(".rp-report__text")).toContainText("<b>not bold</b> [not a link](https://example.com)");
    await expect(settings.locator(".rp-list a, .rp-list b")).toHaveCount(0);

    // Neither what main tells the window nor the saved file holds the session.
    const [token] = [...service.state.maintainer.sessions] as string[];
    const told = await page.evaluate(async () =>
      JSON.stringify([
        await window.spark.feedback.maintainerState(),
        await window.spark.feedback.maintainerReports({ status: "open" }),
      ]),
    );
    expect(told).not.toContain(token);
    expect(await page.content()).not.toContain(token);
    expect(await readFile(join(codaraHome, "feedback.json"), "utf8")).not.toContain(token);
    await shots(page, "reports");

    await settings.locator(".rp-report").filter({ hasText: "3 reports" }).getByRole("button", { name: "Mark done" }).click();
    await expect(settings.locator(".rp-report")).toHaveCount(3);
    expect(service.state.items.filter((item: { status: string }) => item.status === "done")).toHaveLength(3);
    await settings.getByRole("button", { name: "Done", exact: true }).first().click();
    await expect(settings.getByText("3 reports")).toBeVisible();

    // Marking the only group on a page done brings the next page, not "no reports".
    await settings.getByRole("button", { name: "Open", exact: true }).click();
    await expect(settings.locator(".rp-report")).toHaveCount(3);
    service.state.maintainer.pageSize = 1;
    await settings.getByRole("button", { name: "Refresh" }).click();
    await expect(settings.locator(".rp-report")).toHaveCount(1);
    await settings.locator(".rp-report").getByRole("button", { name: "Mark done" }).click();
    await expect(settings.getByRole("button", { name: /pin a terminal tab/ })).toBeVisible();
    await expect(settings.getByText("No open reports")).toHaveCount(0);

    // A call that fails outright ends the loading and says so.
    await app.evaluate(({ ipcMain }) => {
      const channel = "feedback:maintainerReports";
      const handlers = (ipcMain as unknown as { _invokeHandlers: Map<string, never> })._invokeHandlers;
      const real = handlers.get(channel)!;
      ipcMain.removeHandler(channel);
      ipcMain.handle(channel, () => {
        ipcMain.removeHandler(channel);
        handlers.set(channel, real);
        throw new Error("made-up failure");
      });
    });
    await settings.getByRole("button", { name: "Refresh" }).click();
    await expect(settings.getByText("Studio could not load the reports. Try again.")).toBeVisible();
    await expect(settings.getByText("Loading reports…")).toHaveCount(0);
    await settings.getByRole("button", { name: "Try again" }).click();
    await expect(settings.locator(".rp-report")).toHaveCount(1);

    service.state.maintainer.access = false;
    await settings.getByRole("button", { name: "Refresh" }).click();
    await expect(settings.getByText("You no longer have access")).toBeVisible();
    await expect(nav.getByRole("button", { name: "Reports", exact: true })).toHaveCount(0);
    await shots(page, "reports-no-access");
  } finally {
    await app?.close().catch(() => undefined);
    await service.close();
    await rm(root, { recursive: true, force: true }).catch(() => undefined);
  }
});

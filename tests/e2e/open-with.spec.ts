import { expect, test, type ElectronApplication, type Page } from "@playwright/test";
import { _electron as electron } from "playwright";
import { spawn } from "node:child_process";
import { lstat, mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { takeScreenshot } from "./screenshot";

// Files handed over by Finder or Explorer (src/main/open-with.ts), in a real
// app with a fixture home:
// - a cold launch with several files opens each in its own tab, rendered
// - a second launch hands its files, relative ones too, to the running app
//   and exits, and several at once (Explorer starts one per selected file)
//   lose none, even while the first is still starting
// - a file no tab can show is named in a toast; its siblings stay unreadable
// - with no Studio to forward to, a forwarding dev launch exits by itself
//
// SPARK_E2E_PROOF_DIR, when set, keeps a screenshot of each step there.

const PROOF_DIR = process.env.SPARK_E2E_PROOF_DIR ?? "";
const APP_DIR = process.cwd();

interface Fixture {
  root: string;
  documents: string;
  env: Record<string, string>;
}

async function prepare(): Promise<Fixture> {
  const root = await mkdtemp(join(tmpdir(), "codara-open-with-"));
  const userHome = join(root, "home");
  const dataHome = join(root, "data");
  const documents = join(userHome, "Documents");
  const cwd = join(userHome, "Projects", "studio-app");
  for (const dir of [documents, cwd, dataHome, join(root, "app-tmp")]) await mkdir(dir, { recursive: true });
  await writeFile(join(documents, "año plan.md"), "# Quarter plan\n\nOpened from outside.\n");
  await writeFile(join(documents, "early.md"), "# Early file\n");
  await writeFile(join(documents, "numbers.csv"), "city,total\nMadrid,42\n");
  await writeFile(join(documents, "page.html"), "<h1>Rendered page</h1>\n");
  for (const n of [1, 2, 3]) await writeFile(join(documents, `batch-${n}.md`), `# Batch file ${n}\n`);
  await writeFile(join(documents, "fake.png"), "text, not a picture\n");
  await writeFile(join(documents, "private.txt"), "never opened\n");
  await writeFile(
    join(dataHome, "spark-state.json"),
    JSON.stringify({
      activeWorkspaceId: "ws-open-with",
      workspaces: [{ id: "ws-open-with", name: "Studio app", cwd, color: "#42D6C7", workers: [] }],
    }),
  );
  const env = {
    ...(process.env as Record<string, string>),
    HOME: userHome,
    CODARA_HOME_DIR: dataHome,
    SPARK_HOME_DIR: dataHome,
    SPARK_USER_DATA_DIR: dataHome,
    SPARK_SKIP_LEGACY_MIGRATION: "1",
    SPARK_NO_SHELL_INTEGRATION: "1",
    CODARA_E2E_SEED_TERMINAL: "0",
    // The opt-in must not outrank the private user data of a test run.
    CODARA_DEV_OPEN_WITH: "1",
    // The read sandbox allows the app's temp folder, where the fixture lives.
    TMPDIR: join(root, "app-tmp"),
  };
  // These tests are about the single-instance lock.
  delete (env as Record<string, string | undefined>).SPARK_ALLOW_MULTI;
  return { root, documents, env };
}

async function launch(fixture: Fixture, files: string[]): Promise<{ app: ElectronApplication; page: Page }> {
  const app = await electron.launch({ args: [".", ...files], env: fixture.env });
  const page = await app.firstWindow();
  await page.waitForLoadState("domcontentloaded");
  await page.setViewportSize({ width: 1440, height: 900 }).catch(() => undefined);
  await expect(page.locator('[data-workspace-id="ws-open-with"]')).toBeVisible({ timeout: 30_000 });
  return { app, page };
}

/** What Explorer's verb and the Finder Quick Action run. Resolves with the exit code. */
function forward(fixture: Fixture, electronPath: string, files: string[]): Promise<number | null> {
  return new Promise((resolve, reject) => {
    const child = spawn(electronPath, [APP_DIR, "--codara-open", ...files], {
      cwd: fixture.documents,
      env: fixture.env,
      stdio: "ignore",
    });
    child.once("error", reject);
    child.once("exit", resolve);
  });
}

const tab = (page: Page, name: string) => page.getByRole("tab", { name: new RegExp(name.replace(".", "\\.")) }).first();

async function proof(page: Page, name: string): Promise<void> {
  if (!PROOF_DIR) return;
  await mkdir(PROOF_DIR, { recursive: true });
  await takeScreenshot(page, { path: join(PROOF_DIR, `${name}.png`) });
}

test("files open from a cold launch and from later launches, each in its own rendered tab", async () => {
  test.setTimeout(120_000);
  const fixture = await prepare();
  const file = (name: string) => join(fixture.documents, name);
  const electronPath = (await import("electron")).default as unknown as string;
  const launching = launch(fixture, [file("numbers.csv"), file("page.html"), file("año plan.md")]);
  // The first process holds the lock long before it has a window.
  const lock = join(fixture.root, "data", "SingletonLock");
  await expect.poll(() => lstat(lock).then(() => true, () => false), { intervals: [10], timeout: 20_000 }).toBe(true);
  const early = forward(fixture, electronPath, ["early.md"]);
  const { app, page } = await launching;
  try {
    expect(await early).toBe(0);
    await expect(tab(page, "early.md")).toBeVisible({ timeout: 15_000 });
    expect(await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length)).toBe(1);
    for (const name of ["numbers.csv", "page.html", "año plan.md"]) await expect(tab(page, name)).toBeVisible({ timeout: 15_000 });
    await expect(page.getByRole("heading", { name: /Quarter plan|Early file/ })).toBeVisible({ timeout: 10_000 });
    await proof(page, "1-cold-launch");

    expect(await Promise.all([1, 2, 3].map((n) => forward(fixture, electronPath, [`batch-${n}.md`])))).toEqual([0, 0, 0]);
    for (const n of [1, 2, 3]) await expect(tab(page, `batch-${n}.md`)).toBeVisible({ timeout: 15_000 });
    await expect(page.getByRole("heading", { name: /Batch file/ })).toBeVisible({ timeout: 10_000 });
    await proof(page, "2-forwarded");

    const tabs = page.locator('[role="tab"][data-tab-id]');
    const before = await tabs.count();
    expect(await forward(fixture, electronPath, [file("fake.png"), file("batch-1.md")])).toBe(0);
    await expect(page.getByText("Could not open fake.png")).toBeVisible({ timeout: 10_000 });
    await expect(page.getByRole("heading", { name: "Batch file 1" })).toBeVisible();
    await expect(tabs).toHaveCount(before);
    await proof(page, "3-refused");

    const read = (target: string) =>
      page.evaluate((path) => window.spark.fs.readText(path).then(() => "read", (e: Error) => e.message), target);
    expect(await read(file("batch-1.md"))).toBe("read");
    expect(await read(file("private.txt"))).toContain("Path not allowed");
    // No Quick Action, applet or other entry in the home folder.
    expect(await readdir(join(fixture.root, "home"))).not.toContain("Library");
  } finally {
    await app.close().catch(() => undefined);
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test("a forwarding dev launch with no Studio running exits without opening a window", async () => {
  test.setTimeout(60_000);
  const fixture = await prepare();
  try {
    const electronPath = (await import("electron")).default as unknown as string;
    expect(await forward(fixture, electronPath, ["batch-1.md"])).toBe(0);
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

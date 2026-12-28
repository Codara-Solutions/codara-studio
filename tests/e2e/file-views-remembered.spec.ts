import { test, expect, type ElectronApplication, type Locator, type Page } from "@playwright/test";
import { _electron as electron } from "playwright";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pickZoom } from "./viewer-bar-kit";

// Settings, Editor, "Remember the view per file": a file whose tab was closed
// opens again with the mode and zoom it was left with, in the same workspace,
// in another one and after a restart; a PDF as well as Markdown. Off, it opens
// fresh. "Markdown and HTML open in" decides the first open.

const MARKDOWN = ["# Field guide", "", ...Array.from({ length: 40 }, (_, i) => `Paragraph ${i + 1}.\n`)].join("\n");
const HTML = "<!doctype html><html><body><h1>Page</h1><p>Hello.</p></body></html>\n";

/** A valid PDF of `count` pages, each with its number in Helvetica. */
function pdf(count: number): Buffer {
  const objects: string[] = [];
  const pageIds = Array.from({ length: count }, (_, i) => 4 + i * 2);
  objects[1] = "<< /Type /Catalog /Pages 2 0 R >>";
  objects[2] = `<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(" ")}] /Count ${count} >>`;
  objects[3] = "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>";
  for (let i = 0; i < count; i += 1) {
    const stream = `BT /F1 28 Tf 72 700 Td (Page ${i + 1}) Tj ET`;
    objects[4 + i * 2] =
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${5 + i * 2} 0 R >>`;
    objects[5 + i * 2] = `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`;
  }
  let out = "%PDF-1.4\n";
  const offsets: number[] = [];
  for (let id = 1; id < objects.length; id++) {
    offsets[id] = out.length;
    out += `${id} 0 obj\n${objects[id]}\nendobj\n`;
  }
  const xref = out.length;
  out += `xref\n0 ${objects.length}\n0000000000 65535 f \n`;
  for (let id = 1; id < objects.length; id++) out += `${String(offsets[id]).padStart(10, "0")} 00000 n \n`;
  out += `trailer\n<< /Size ${objects.length} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, "latin1");
}

interface Studio {
  app: ElectronApplication;
  page: Page;
  level: () => Locator;
  mode: (name: "Preview" | "Edit") => Locator;
  file: (name: string) => string;
  /** Opens a file of Alpha from its explorer row. */
  open: (name: string) => Promise<void>;
  /** Opens any file by its path, in the workspace on screen. */
  openPath: (path: string, name: string) => Promise<void>;
  close: (name: string) => Promise<void>;
  relaunch: () => Promise<void>;
}

async function studio(): Promise<Studio> {
  const root = await mkdtemp(join(tmpdir(), "codara-file-views-"));
  const home = join(root, "home");
  const cwdA = join(root, "alpha");
  const cwdB = join(root, "beta");
  await mkdir(home, { recursive: true });
  await mkdir(cwdA, { recursive: true });
  await mkdir(cwdB, { recursive: true });
  await writeFile(join(cwdA, "guide.md"), MARKDOWN);
  await writeFile(join(cwdA, "fresh.md"), MARKDOWN);
  await writeFile(join(cwdA, "page.html"), HTML);
  await writeFile(join(cwdA, "other.html"), HTML);
  await writeFile(join(cwdA, "pages.pdf"), pdf(4));
  await writeFile(join(cwdB, "other.txt"), "the other workspace\n");
  await writeFile(
    join(home, "spark-state.json"),
    JSON.stringify({
      activeWorkspaceId: "ws-alpha",
      workspaces: [
        { id: "ws-alpha", name: "Alpha", cwd: cwdA, color: "#42D6C7", workers: [] },
        { id: "ws-beta", name: "Beta", cwd: cwdB, color: "#E2A33B", workers: [] },
      ],
    }),
  );
  await writeFile(join(home, "spark-preferences.json"), JSON.stringify({ theme: "dark" }));
  const launch = async (): Promise<{ app: ElectronApplication; page: Page }> => {
    const app = await electron.launch({
      args: ["."],
      env: {
        ...process.env,
        CODARA_HOME_DIR: home,
        SPARK_HOME_DIR: home,
        SPARK_USER_DATA_DIR: home,
        SPARK_SKIP_LEGACY_MIGRATION: "1",
        SPARK_NO_SHELL_INTEGRATION: "1",
        SPARK_ALLOW_MULTI: "1",
        CODARA_E2E_SEED_TERMINAL: "0",
      },
    });
    const page = await app.firstWindow();
    await page.setViewportSize({ width: 1400, height: 900 });
    await expect(page.locator('[data-workspace-id="ws-alpha"]')).toBeVisible({ timeout: 30_000 });
    return { app, page };
  };

  const s = { ...(await launch()) } as Studio;
  s.level = () => s.page.getByTestId("viewer-zoom-level").filter({ visible: true });
  s.mode = (name) => s.page.getByRole("button", { name, exact: true }).filter({ visible: true });
  s.file = (name) => join(cwdA, name);
  s.open = async (name) => {
    const row = s.page.locator(`[data-fs-path="${join(cwdA, name).replace(/\\/g, "\\\\")}"]`);
    await expect(row).toBeVisible({ timeout: 15_000 });
    await row.dispatchEvent("click");
    await expect(s.page.getByRole("tab", { name })).toBeVisible();
  };
  s.openPath = async (path, name) => {
    await s.page.evaluate((file) => window.dispatchEvent(new CustomEvent("spark:open-file", { detail: { path: file } })), path);
    await expect(s.page.getByRole("tab", { name })).toBeVisible({ timeout: 15_000 });
  };
  s.close = async (name) => {
    const tab = s.page.getByRole("tab", { name });
    await tab.hover();
    await tab.getByRole("button", { name: "Close tab" }).click();
    await expect(s.page.getByRole("tab", { name })).toHaveCount(0);
  };
  s.relaunch = async () => {
    await s.page.waitForTimeout(1_000);
    await s.app.close();
    Object.assign(s, await launch());
  };
  return s;
}

const setPreference = (page: Page, key: string, value: unknown) =>
  page.evaluate(
    ([k, v]) => (window as unknown as { spark: { preferences: { set: (k: string, v: unknown) => Promise<void> } } }).spark.preferences.set(k, v),
    [key, value] as const,
  );

async function zoomMarkdownIn(s: Studio): Promise<void> {
  await s.mode("Preview").click();
  const preview = s.page.locator(".spark-markdown:visible");
  await expect(preview).toBeVisible({ timeout: 15_000 });
  await preview.click({ position: { x: 20, y: 20 } });
  await s.page.keyboard.press("ControlOrMeta+=");
  await s.page.keyboard.press("ControlOrMeta+=");
  await expect(s.level()).toHaveText("125%");
}

async function expectMarkdownPreviewAt125(s: Studio): Promise<void> {
  await expect(s.mode("Preview")).toHaveAttribute("aria-pressed", "true", { timeout: 15_000 });
  await expect(s.page.locator(".spark-markdown:visible")).toBeVisible({ timeout: 15_000 });
  await expect(s.level()).toHaveText("125%");
}

test("a closed Markdown file and PDF open again as they were left, in another workspace and after a restart", async () => {
  test.setTimeout(180_000);
  const s = await studio();
  try {
    await s.open("guide.md");
    await expect(s.page.locator(".cm-content:visible")).toBeVisible({ timeout: 15_000 });
    await expect(s.mode("Edit")).toHaveAttribute("aria-pressed", "true");
    await zoomMarkdownIn(s);
    await s.close("guide.md");
    await s.open("guide.md");
    await expectMarkdownPreviewAt125(s);
    await s.close("guide.md");

    await s.open("pages.pdf");
    const pdfPage = s.page.locator('[data-pdf-page="1"]:visible');
    await expect(pdfPage).toBeVisible({ timeout: 15_000 });
    await pickZoom(s.page, "100%");
    await expect(s.level()).toHaveText("100%");
    await pdfPage.locator("..").click({ position: { x: 10, y: 10 } });
    await s.page.keyboard.press("ControlOrMeta+=");
    await expect(s.level()).toHaveText("110%");
    await s.close("pages.pdf");
    await s.open("pages.pdf");
    await expect(s.page.locator('[data-pdf-page="1"]:visible')).toBeVisible({ timeout: 15_000 });
    await expect(s.level()).toHaveText("110%");
    await s.close("pages.pdf");

    // Another workspace, the same file.
    await s.page.locator('[data-workspace-id="ws-beta"]').click();
    await expect(s.page.getByRole("tab", { name: "guide.md" })).toHaveCount(0);
    await s.openPath(s.file("guide.md"), "guide.md");
    await expectMarkdownPreviewAt125(s);
    await s.close("guide.md");
    await s.page.locator('[data-workspace-id="ws-alpha"]').click();

    await s.relaunch();
    await expect(s.page.getByRole("tab", { name: "guide.md" })).toHaveCount(0);
    await s.open("guide.md");
    await expectMarkdownPreviewAt125(s);
    // A single click takes over guide.md's preview tab for the PDF.
    await s.open("pages.pdf");
    await expect(s.page.getByRole("tab", { name: "guide.md" })).toHaveCount(0);
    await expect(s.page.locator('[data-pdf-page="1"]:visible')).toBeVisible({ timeout: 15_000 });
    await expect(s.level()).toHaveText("110%");
  } finally {
    await s.app.close();
  }
});

test("off, a file opens fresh, and the open-in choice decides a first open", async () => {
  test.setTimeout(180_000);
  const s = await studio();
  try {
    // Automatic, as before the setting: Markdown in Edit, HTML in Preview.
    await s.open("page.html");
    await expect(s.mode("Preview")).toHaveAttribute("aria-pressed", "true", { timeout: 15_000 });
    await s.close("page.html");

    await s.open("guide.md");
    await expect(s.mode("Edit")).toHaveAttribute("aria-pressed", "true", { timeout: 15_000 });
    await zoomMarkdownIn(s);
    await s.close("guide.md");

    await setPreference(s.page, "rememberFileViews", false);
    await expect
      .poll(() => s.page.evaluate(() => window.localStorage.getItem("spark.fileViews")))
      .toBeNull();
    await s.open("guide.md");
    await expect(s.mode("Edit")).toHaveAttribute("aria-pressed", "true", { timeout: 15_000 });
    await expect(s.page.locator(".cm-content:visible")).toBeVisible({ timeout: 15_000 });
    // Its preview is back at 100%; switching to it is a change made while
    // off, which is not kept either.
    await s.mode("Preview").click();
    await expect(s.page.locator(".spark-markdown:visible")).toBeVisible({ timeout: 15_000 });
    await expect(s.level()).toHaveText("100%");
    await s.close("guide.md");
    await s.open("guide.md");
    await expect(s.mode("Edit")).toHaveAttribute("aria-pressed", "true", { timeout: 15_000 });
    await s.close("guide.md");

    // Off, the choice decides every open.
    await setPreference(s.page, "markupOpenMode", "preview");
    await s.open("guide.md");
    await expect(s.mode("Preview")).toHaveAttribute("aria-pressed", "true", { timeout: 15_000 });
    await s.close("guide.md");

    // On, it decides the first open of a file nothing was set for.
    await setPreference(s.page, "rememberFileViews", true);
    await s.open("fresh.md");
    await expect(s.mode("Preview")).toHaveAttribute("aria-pressed", "true", { timeout: 15_000 });
    await s.close("fresh.md");
    await setPreference(s.page, "markupOpenMode", "edit");
    await s.open("other.html");
    await expect(s.mode("Edit")).toHaveAttribute("aria-pressed", "true", { timeout: 15_000 });
    await expect(s.page.locator(".cm-content:visible")).toBeVisible({ timeout: 15_000 });
  } finally {
    await s.app.close();
  }
});

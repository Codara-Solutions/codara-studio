import { test, expect, type ElectronApplication, type Locator, type Page } from "@playwright/test";
import { _electron as electron } from "playwright";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { crc32, deflateSync } from "node:zlib";
import { pickZoom } from "./viewer-bar-kit";

// The view a person sets in a file tab stays when they go to another
// workspace and come back, which unmounts the viewer: Markdown in Preview,
// zoomed and scrolled; a PDF zoomed and scrolled to a later page; a CSV
// scrolled down its table; an image at 100% and panned. The Markdown one also
// comes back after a restart.

const MARKDOWN = [
  "# Field guide",
  "",
  ...Array.from({ length: 160 }, (_, i) => `Paragraph ${i + 1} keeps this document long enough to scroll.\n`),
].join("\n");

// Long paragraphs, which wrap: a narrower pane makes the document taller, so a
// saved scroll no longer matches and its restore runs for many frames.
const NOTES = Array.from(
  { length: 120 },
  (_, i) => `Note ${i + 1}. ${"This paragraph is long enough to wrap over several lines in the editor. ".repeat(6)}\n`,
).join("\n");

const CSV = ["name,city",...Array.from({ length: 600 }, (_, i) => `Row ${i + 1},Lisbon`), ""].join("\n");

/** A plain RGB PNG with a gradient, larger than the pane. */
function png(width: number, height: number): Buffer {
  const raw = Buffer.alloc((width * 3 + 1) * height);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) raw.set([x % 256, y % 256, 140], y * (width * 3 + 1) + 1 + x * 3);
  }
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
    const frame = Buffer.alloc(8 + data.length + 4);
    frame.writeUInt32BE(data.length, 0);
    body.copy(frame, 4);
    frame.writeUInt32BE(crc32(body), 8 + data.length);
    return frame;
  };
  const header = Buffer.from([0, 0, 0, 0, 0, 0, 0, 0, 8, 2, 0, 0, 0]);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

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

const scrollOf = (scroller: Locator) =>
  scroller.evaluate((el) => ({ top: Math.round(el.scrollTop), left: Math.round(el.scrollLeft) }));

// Again until it holds: a list still measuring its rows is not tall enough yet.
async function scrollTo(scroller: Locator, top: number, left = 0): Promise<void> {
  await expect
    .poll(async () => {
      await scroller.evaluate((el, [y, x]) => el.scrollTo(x, y), [top, left] as const);
      return scrollOf(scroller);
    })
    .toEqual({ top, left });
}

interface Studio {
  app: ElectronApplication;
  page: Page;
  level: () => Locator;
  /** The absolute path of a file in Alpha. */
  file: (name: string) => string;
  open: (name: string) => Promise<void>;
  showTab: (name: string) => Promise<void>;
  visitBetaAndBack: (name: string) => Promise<void>;
  relaunch: () => Promise<void>;
}

// Two workspaces: Alpha holds the files, Beta only something else to look at.
async function studio(): Promise<Studio> {
  const root = await mkdtemp(join(tmpdir(), "codara-viewer-state-"));
  const home = join(root, "home");
  const cwdA = join(root, "alpha");
  const cwdB = join(root, "beta");
  await mkdir(home, { recursive: true });
  await mkdir(cwdA, { recursive: true });
  await mkdir(cwdB, { recursive: true });
  await writeFile(join(cwdA, "guide.md"), MARKDOWN);
  await writeFile(join(cwdA, "notes.md"), NOTES);
  await writeFile(join(cwdA, "people.csv"), CSV);
  await writeFile(join(cwdA, "pages.pdf"), pdf(8));
  await writeFile(join(cwdA, "wide.png"), png(2400, 1800));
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
  s.file = (name: string) => join(cwdA, name);
  s.open = async (name: string) => {
    const row = s.page.locator(`[data-fs-path="${join(cwdA, name).replace(/\\/g, "\\\\")}"]`);
    await expect(row).toBeVisible({ timeout: 15_000 });
    await row.dispatchEvent("click");
    await expect(s.page.getByRole("tab", { name })).toBeVisible();
    // Pinned, so the next file opens beside it instead of in its place.
    await s.page.getByRole("tab", { name }).dblclick();
  };
  s.showTab = async (name: string) => {
    await s.page.getByRole("tab", { name }).click();
  };
  // Beta shows none of Alpha's tabs, so every viewer in Alpha unmounts.
  s.visitBetaAndBack = async (name: string) => {
    await s.page.locator('[data-workspace-id="ws-beta"]').click();
    await expect(s.page.getByRole("tab", { name })).toHaveCount(0, { timeout: 15_000 });
    await expect(s.page.locator(`[data-fs-path="${join(cwdB, "other.txt").replace(/\\/g, "\\\\")}"]`)).toBeVisible({
      timeout: 15_000,
    });
    await s.page.locator('[data-workspace-id="ws-alpha"]').click();
    await expect(s.page.getByRole("tab", { name })).toBeVisible({ timeout: 15_000 });
    await s.showTab(name);
  };
  s.relaunch = async () => {
    // The tab layout is written a moment after its last change.
    await s.page.waitForTimeout(1_000);
    await s.app.close();
    Object.assign(s, await launch());
  };
  return s;
}

test("Markdown keeps Preview, its zoom and its scroll across a workspace switch and a restart", async () => {
  test.setTimeout(120_000);
  const s = await studio();
  try {
    const { level } = s;
    await s.open("guide.md");
    await expect(s.page.locator(".cm-content:visible")).toBeVisible({ timeout: 15_000 });
    await s.page.getByRole("button", { name: "Preview", exact: true }).click();
    const preview = () => s.page.locator(".spark-markdown:visible");
    await expect(preview()).toBeVisible({ timeout: 15_000 });
    await preview().click({ position: { x: 20, y: 20 } });
    await s.page.keyboard.press("ControlOrMeta+=");
    await s.page.keyboard.press("ControlOrMeta+=");
    await expect(level()).toHaveText("125%");
    await scrollTo(preview(), 900);
    const scrolled = await scrollOf(preview());

    await s.visitBetaAndBack("guide.md");
    await expect(s.page.getByRole("button", { name: "Preview", exact: true })).toHaveAttribute("aria-pressed", "true");
    await expect(level()).toHaveText("125%");
    await expect.poll(() => scrollOf(preview())).toEqual(scrolled);

    await s.relaunch();
    await s.showTab("guide.md");
    await expect(s.page.getByRole("button", { name: "Preview", exact: true })).toHaveAttribute("aria-pressed", "true", {
      timeout: 15_000,
    });
    await expect(level()).toHaveText("125%");
    await expect.poll(() => scrollOf(preview()), { timeout: 10_000 }).toEqual(scrolled);
  } finally {
    await s.app.close();
  }
});

// What the saved layout of Alpha holds for a file tab's view.
const savedView = (page: Page, name: string) =>
  page.evaluate((file) => {
    const layout = JSON.parse(window.localStorage.getItem("spark.tabs:ws-alpha") ?? "{}") as {
      tabs?: Array<{ kind?: string; path?: string; view?: { scroll?: Record<string, { top: number }> } }>;
    };
    const tab = layout.tabs?.find((t) => t.kind === "editor" && t.path?.endsWith(`/${file}`));
    return tab?.view?.scroll ?? null;
  }, name);

test("a scroll alone is not written into the tab layout until the tab is left", async () => {
  test.setTimeout(120_000);
  const s = await studio();
  try {
    await s.open("people.csv");
    await s.open("guide.md");
    await s.showTab("people.csv");
    const scroller = () => s.page.locator(".grid-scroll:visible");
    await expect(scroller()).toBeVisible({ timeout: 15_000 });
    await scrollTo(scroller(), 4000);
    // Each write would re-render the app and save the layout again; while the
    // person reads, nothing goes out.
    await s.page.waitForTimeout(1_200);
    expect((await savedView(s.page, "people.csv"))?.preview?.top ?? 0).not.toBe(4000);

    await s.showTab("guide.md");
    await expect.poll(async () => (await savedView(s.page, "people.csv"))?.preview?.top, { timeout: 5_000 }).toBe(4000);
  } finally {
    await s.app.close();
  }
});

test("a scroll still waiting in the pane when Studio quits comes back after the restart", async () => {
  test.setTimeout(120_000);
  const s = await studio();
  try {
    await s.open("guide.md");
    await s.page.getByRole("button", { name: "Preview", exact: true }).click();
    const preview = () => s.page.locator(".spark-markdown:visible");
    await expect(preview()).toBeVisible({ timeout: 15_000 });
    await scrollTo(preview(), 900);
    const scrolled = await scrollOf(preview());

    // The tab is never left: the quit-time save has to take the scroll.
    await s.relaunch();
    await s.showTab("guide.md");
    await expect(preview()).toBeVisible({ timeout: 15_000 });
    await expect.poll(() => scrollOf(preview()), { timeout: 10_000 }).toEqual(scrolled);
  } finally {
    await s.app.close();
  }
});

test("a link to a line wins over a scroll restore still running", async () => {
  test.setTimeout(120_000);
  const s = await studio();
  try {
    await s.open("notes.md");
    const editor = () => s.page.locator(".cm-scroller:visible");
    await expect(editor()).toBeVisible({ timeout: 15_000 });
    await scrollTo(editor(), 6000);

    await s.page.locator('[data-workspace-id="ws-beta"]').click();
    await expect(s.page.getByRole("tab", { name: "notes.md" })).toHaveCount(0, { timeout: 15_000 });
    // A narrower pane wraps the notes into more lines: the saved scroll no
    // longer matches, so its restore keeps writing for many frames.
    await s.page.setViewportSize({ width: 1150, height: 900 });
    await s.page.locator('[data-workspace-id="ws-alpha"]').click();
    await expect(s.page.getByRole("tab", { name: "notes.md" })).toBeVisible({ timeout: 15_000 });
    await s.page.evaluate(
      (path) => window.dispatchEvent(new CustomEvent("spark:open-file", { detail: { path, line: 3 } })),
      s.file("notes.md"),
    );
    await expect(editor()).toBeVisible({ timeout: 15_000 });
    // Past the restore's last frame.
    await s.page.waitForTimeout(2_500);
    expect((await scrollOf(editor())).top).toBeLessThan(100);
    await expect(s.page.locator(".cm-activeLine:visible")).toContainText("Note 2.");
  } finally {
    await s.app.close();
  }
});

test("a PDF keeps its zoom and the page it was scrolled to across a workspace switch", async () => {
  test.setTimeout(120_000);
  const s = await studio();
  try {
    await s.open("pages.pdf");
    const scroller = () => s.page.locator('[data-pdf-page="1"]:visible').locator("..");
    await expect(scroller()).toBeVisible({ timeout: 15_000 });
    await scroller().click({ position: { x: 10, y: 10 } });
    await pickZoom(s.page, "100%");
    await s.page.keyboard.press("ControlOrMeta+=");
    await expect(s.level()).toHaveText("110%");
    await scrollTo(scroller(), 2500);
    const scrolled = await scrollOf(scroller());
    await s.visitBetaAndBack("pages.pdf");
    await expect(s.level()).toHaveText("110%", { timeout: 15_000 });
    await expect.poll(() => scrollOf(scroller()), { timeout: 10_000 }).toEqual(scrolled);
  } finally {
    await s.app.close();
  }
});

test("a CSV keeps Table mode and its scroll across a workspace switch, and Source when chosen", async () => {
  test.setTimeout(120_000);
  const s = await studio();
  try {
    await s.open("people.csv");
    const scroller = () => s.page.locator(".grid-scroll:visible");
    await expect(scroller()).toBeVisible({ timeout: 15_000 });
    await scrollTo(scroller(), 4000);
    const scrolled = await scrollOf(scroller());
    await s.visitBetaAndBack("people.csv");
    await expect(s.page.getByRole("button", { name: "Table", exact: true })).toHaveAttribute("aria-pressed", "true");
    await expect.poll(() => scrollOf(scroller()), { timeout: 10_000 }).toEqual(scrolled);

    await s.page.getByRole("button", { name: "Source", exact: true }).click();
    await expect(s.page.locator(".cm-content:visible")).toBeVisible({ timeout: 15_000 });
    await s.visitBetaAndBack("people.csv");
    await expect(s.page.getByRole("button", { name: "Source", exact: true })).toHaveAttribute("aria-pressed", "true");
    await expect(s.page.locator(".cm-content:visible")).toBeVisible();
  } finally {
    await s.app.close();
  }
});

test("an image keeps its zoom and pan across a workspace switch", async () => {
  test.setTimeout(120_000);
  const s = await studio();
  try {
    await s.open("wide.png");
    const scroller = () => s.page.locator("[data-image-viewport]:visible");
    await expect(scroller()).toBeVisible({ timeout: 15_000 });
    await expect(s.level()).not.toHaveText("100%", { timeout: 15_000 });
    // Fit is below 100% here; one image pixel per CSS pixel makes it pannable.
    await scroller().dblclick();
    await expect(s.level()).toHaveText("100%");
    await scrollTo(scroller(), 500, 700);
    const scrolled = await scrollOf(scroller());
    await s.visitBetaAndBack("wide.png");
    await expect(s.level()).toHaveText("100%", { timeout: 15_000 });
    await expect.poll(() => scrollOf(scroller()), { timeout: 10_000 }).toEqual(scrolled);
  } finally {
    await s.app.close();
  }
});

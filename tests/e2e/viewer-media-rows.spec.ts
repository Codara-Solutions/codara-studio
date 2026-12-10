import { test, expect, type ElectronApplication, type Locator, type Page } from "@playwright/test";
import { _electron as electron } from "playwright";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { crc32, deflateSync } from "node:zlib";
import { bar, SHOTS, shots } from "./viewer-bar-kit";

// The rows the media tabs' View menus gained: an image's Background (View)
// and Copy image (Share), a video's and a sound's Speed and Loop (Playback).
// Each row does what it says in the built app; what it set is still set after
// the tab is left and shown again and after a visit to another workspace,
// which unmounts the viewer; a file opened in another tab starts with the
// defaults. With VIEWER_BAR_SHOTS set to a folder, it saves each row's result
// in dark and light, at the default width and with a 480 px pane.

const MARKDOWN = "# Notes\n\nA page to switch to.\n";

/** An RGBA PNG: an opaque disc on a transparent ground, so a background shows around it. */
function disc(width: number, height: number): Buffer {
  const raw = Buffer.alloc((width * 4 + 1) * height);
  const r = Math.min(width, height) * 0.4;
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const inside = (x - width / 2) ** 2 + (y - height / 2) ** 2 < r * r;
      raw.set(inside ? [230, 120, 40, 255] : [0, 0, 0, 0], y * (width * 4 + 1) + 1 + x * 4);
    }
  }
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
    const frame = Buffer.alloc(8 + data.length + 4);
    frame.writeUInt32BE(data.length, 0);
    body.copy(frame, 4);
    frame.writeUInt32BE(crc32(body), 8 + data.length);
    return frame;
  };
  const header = Buffer.from([0, 0, 0, 0, 0, 0, 0, 0, 8, 6, 0, 0, 0]);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

/** Two seconds of a 440 Hz tone: 8 kHz, mono, 16 bit. */
function wav(): Buffer {
  const rate = 8000;
  const samples = rate * 2;
  const out = Buffer.alloc(44 + samples * 2);
  out.write("RIFF", 0, "latin1");
  out.writeUInt32LE(36 + samples * 2, 4);
  out.write("WAVEfmt ", 8, "latin1");
  out.writeUInt32LE(16, 16);
  out.writeUInt16LE(1, 20);
  out.writeUInt16LE(1, 22);
  out.writeUInt32LE(rate, 24);
  out.writeUInt32LE(rate * 2, 28);
  out.writeUInt16LE(2, 32);
  out.writeUInt16LE(16, 34);
  out.write("data", 36, "latin1");
  out.writeUInt32LE(samples * 2, 40);
  for (let i = 0; i < samples; i += 1) out.writeInt16LE(Math.round(Math.sin((i / rate) * 2 * Math.PI * 440) * 8000), 44 + i * 2);
  return out;
}

interface Studio {
  app: ElectronApplication;
  page: Page;
  open: (name: string) => Promise<void>;
  showTab: (name: string) => Promise<void>;
  /** Shows another tab, then this one again. */
  leaveTabAndBack: (name: string, other: string) => Promise<void>;
  /** Beta shows none of Alpha's tabs, so every viewer in Alpha unmounts. */
  visitBetaAndBack: (name: string) => Promise<void>;
}

// Two workspaces: Alpha holds the files, Beta only something else to look at.
async function studio(): Promise<Studio> {
  const root = await mkdtemp(join(tmpdir(), "codara-media-rows-"));
  const home = join(root, "home");
  const cwdA = join(root, "alpha");
  const cwdB = join(root, "beta");
  await mkdir(home, { recursive: true });
  await mkdir(cwdA, { recursive: true });
  await mkdir(cwdB, { recursive: true });
  const clip = await readFile(join(__dirname, "fixtures", "sample-clip.webm"));
  const files: Record<string, string | Buffer> = {
    "notes.md": MARKDOWN,
    "logo.png": disc(640, 420),
    "badge.png": disc(200, 200),
    "clip.webm": clip,
    "second.webm": clip,
    "tone.wav": wav(),
  };
  for (const [name, body] of Object.entries(files)) await writeFile(join(cwdA, name), body);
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
  const tab = (name: string) => page.getByRole("tab", { name });
  const showTab = async (name: string) => {
    await tab(name).click();
    await expect(tab(name)).toHaveAttribute("aria-selected", "true");
  };
  return {
    app,
    page,
    open: async (name) => {
      const row = page.locator(`[data-fs-path="${join(cwdA, name).replace(/\\/g, "\\\\")}"]`);
      await expect(row).toBeVisible({ timeout: 15_000 });
      await row.dispatchEvent("click");
      await expect(tab(name)).toBeVisible();
      // Pinned, so the next file opens beside it instead of in its place.
      await tab(name).dblclick();
    },
    showTab,
    leaveTabAndBack: async (name, other) => {
      await showTab(other);
      await expect(tab(name)).toHaveAttribute("aria-selected", "false");
      await showTab(name);
    },
    visitBetaAndBack: async (name) => {
      await page.locator('[data-workspace-id="ws-beta"]').click();
      await expect(tab(name)).toHaveCount(0, { timeout: 15_000 });
      await expect(page.locator(`[data-fs-path="${join(cwdB, "other.txt").replace(/\\/g, "\\\\")}"]`)).toBeVisible({
        timeout: 15_000,
      });
      await page.locator('[data-workspace-id="ws-alpha"]').click();
      await expect(tab(name)).toBeVisible({ timeout: 15_000 });
      await showTab(name);
    },
  };
}

/** Picks `option` in the sub-menu of the row named `row` ("Background", "Speed"). */
async function pick(page: Page, row: string, option: string) {
  const b = bar(page);
  await b.open();
  await b.row(new RegExp(`^${row}, `)).click();
  await expect(b.sub(row)).toBeVisible();
  await b.sub(row).getByRole("menuitemradio", { name: option, exact: true }).click();
  await expect(b.menu).toHaveCount(0);
}

/** The value a row with a sub-menu shows ("Dark", "1.5×"), read from the open menu. */
async function rowValue(page: Page, row: string): Promise<string> {
  const b = bar(page);
  await b.open();
  const label = (await b.row(new RegExp(`^${row}, `)).getAttribute("aria-label")) ?? "";
  await b.close();
  return label.slice(row.length + 2);
}

async function loopChecked(page: Page): Promise<string | null> {
  const b = bar(page);
  await b.open();
  const checked = await b.toggle("Loop").getAttribute("aria-checked");
  await b.close();
  return checked;
}

const imageOnScreen = (page: Page) => page.locator("img[data-image-background]:visible");

test("image: Background (checkerboard, light, dark) and Copy image, kept through a tab and a workspace switch", async () => {
  test.setTimeout(240_000);
  const s = await studio();
  const { app, page } = s;
  try {
    const b = bar(page);
    await s.open("notes.md");
    await s.open("logo.png");
    const img = imageOnScreen(page);
    await expect(img).toBeVisible({ timeout: 15_000 });
    await expect(page.locator(".viewer-bar__facts:visible")).toHaveText(/^640 × 420 · PNG/);

    // Checkerboard is the default; the row says so and sits in View, after Actual pixels.
    await expect(img).toHaveAttribute("data-image-background", "checker");
    await b.open();
    expect(await b.rows()).toEqual(
      expect.arrayContaining(["Actual pixels", "Background, Checkerboard", "Full screen", "Copy image", "Copy path"]),
    );
    const rows = await b.rows();
    expect(rows.indexOf("Background, Checkerboard")).toBe(rows.indexOf("Actual pixels") + 1);
    expect(rows.indexOf("Copy image")).toBe(rows.indexOf("Copy path") - 1);
    await b.close();

    const ground = () => img.evaluate((el) => getComputedStyle(el).backgroundColor);
    await pick(page, "Background", "Light");
    await expect(img).toHaveAttribute("data-image-background", "light");
    expect(await ground()).toBe("rgb(255, 255, 255)");
    await shots(page, "image-background-light");
    await pick(page, "Background", "Dark");
    await expect(img).toHaveAttribute("data-image-background", "dark");
    expect(await ground()).toBe("rgb(0, 0, 0)");
    await shots(page, "image-background-dark", "Background");
    // By keyboard: the sub-menu opens on its ticked choice.
    await b.view.focus();
    await page.keyboard.press("Enter");
    await expect(b.menu.locator(":focus")).toHaveCount(1);
    await b.walkTo("Background, Dark");
    await page.keyboard.press("ArrowLeft");
    await expect(b.sub("Background").getByRole("menuitemradio", { name: "Dark" })).toBeFocused();
    await expect(b.sub("Background").getByRole("menuitemradio", { name: "Dark" })).toHaveAttribute("aria-checked", "true");
    await b.close();

    // Copy image: the picture itself on the clipboard, and View says Copied.
    await app.evaluate(({ clipboard }) => clipboard.clear());
    await b.open();
    await b.row("Copy image").click();
    await expect(b.view).toContainText("Copied");
    if (SHOTS) await page.screenshot({ path: join(SHOTS, "image-copied-dark-default-bar.png") });
    const copied = () =>
      app.evaluate(({ clipboard }) => {
        const image = clipboard.readImage();
        if (image.isEmpty()) return null;
        const { width, height } = image.getSize();
        // BGRA on every platform Electron runs on; the middle is the disc, a corner is see-through.
        const bitmap = image.toBitmap();
        const at = (x: number, y: number) => Array.from(bitmap.subarray((y * width + x) * 4, (y * width + x) * 4 + 4));
        return { width, height, middle: at(width >> 1, height >> 1), corner: at(0, 0)[3] };
      });
    await expect.poll(copied).toEqual({ width: 640, height: 420, middle: [40, 120, 230, 255], corner: 0 });
    // The text clipboard is not the path: Copy image put only the picture there.
    expect(await app.evaluate(({ clipboard }) => clipboard.readText())).toBe("");

    // What Background set is still set after the tab is left, and after another workspace.
    await s.leaveTabAndBack("logo.png", "notes.md");
    await expect(imageOnScreen(page)).toHaveAttribute("data-image-background", "dark");
    expect(await rowValue(page, "Background")).toBe("Dark");
    await s.visitBetaAndBack("logo.png");
    await expect(imageOnScreen(page)).toHaveAttribute("data-image-background", "dark", { timeout: 15_000 });
    expect(await rowValue(page, "Background")).toBe("Dark");

    // Another image in another tab starts on the checkerboard, and leaves this one dark.
    await s.open("badge.png");
    await expect(imageOnScreen(page)).toHaveAttribute("data-image-background", "checker", { timeout: 15_000 });
    expect(await rowValue(page, "Background")).toBe("Checkerboard");
    await s.showTab("logo.png");
    await expect(imageOnScreen(page)).toHaveAttribute("data-image-background", "dark");
  } finally {
    await app.close();
  }
});

/** The player on screen's speed and loop, as the element has them. */
const playerState = (player: Locator) =>
  player.evaluate((el: HTMLMediaElement) => ({ rate: el.playbackRate, loop: el.loop }));

test("video and audio: Speed and Loop, kept through a tab and a workspace switch; a new file starts at 1× without loop", async () => {
  test.setTimeout(240_000);
  const s = await studio();
  const { app, page } = s;
  try {
    const b = bar(page);
    const speedChip = page.getByTestId("viewer-speed").filter({ visible: true });
    await s.open("notes.md");
    await s.open("clip.webm");
    const video = page.locator("video:visible");
    await expect(page.locator(".viewer-bar__facts:visible")).toHaveText("0:00 / 0:03 · 320 × 180", { timeout: 15_000 });

    // Playback holds the volume, then Speed and Loop; the defaults are 1× and no loop.
    await b.open();
    const rows = await b.rows();
    expect(rows.slice(0, 3)).toEqual(["Volume, 100%", "Speed, 1×", "Loop"]);
    await expect(b.toggle("Loop")).toHaveAttribute("aria-checked", "false");
    await b.close();
    expect(await playerState(video)).toEqual({ rate: 1, loop: false });

    await pick(page, "Speed", "1.5×");
    await expect(speedChip).toHaveText("1.5×");
    expect((await playerState(video)).rate).toBe(1.5);
    await b.open();
    await b.toggle("Loop").click();
    await expect(b.menu).toHaveCount(0);
    expect(await playerState(video)).toEqual({ rate: 1.5, loop: true });
    await shots(page, "video-speed-loop", "Speed");

    // Loop plays again from the start: near its end, the clip goes on from 0.
    await video.evaluate(async (el: HTMLVideoElement) => {
      el.muted = true;
      el.currentTime = Math.max(0, el.duration - 0.3);
      await el.play();
    });
    await expect
      .poll(() => video.evaluate((el: HTMLVideoElement) => ({ wrapped: el.currentTime < 1.5, playing: !el.paused })), {
        timeout: 10_000,
      })
      .toEqual({ wrapped: true, playing: true });
    await video.evaluate((el: HTMLVideoElement) => el.pause());

    const kept = async (where: string) => {
      const player = page.locator("video:visible");
      await expect(player, where).toBeVisible({ timeout: 15_000 });
      await expect.poll(() => playerState(player), { message: where }).toEqual({ rate: 1.5, loop: true });
      await expect(speedChip, where).toHaveText("1.5×");
      expect(await rowValue(page, "Speed"), where).toBe("1.5×");
      expect(await loopChecked(page), where).toBe("true");
    };
    await s.leaveTabAndBack("clip.webm", "notes.md");
    await kept("after a tab switch");
    await s.visitBetaAndBack("clip.webm");
    await kept("after a workspace switch");

    // The player's own speed menu and the chip are kept the same way: the chip's 1× is kept.
    await speedChip.click();
    await expect(speedChip).toHaveText("1×");
    await s.leaveTabAndBack("clip.webm", "notes.md");
    await expect.poll(() => playerState(page.locator("video:visible"))).toEqual({ rate: 1, loop: true });
    await pick(page, "Speed", "1.5×");

    // Another video in another tab starts at 1× without loop.
    await s.open("second.webm");
    const other = page.locator("video:visible");
    await expect(page.locator(".viewer-bar__facts:visible")).toHaveText("0:00 / 0:03 · 320 × 180", { timeout: 15_000 });
    expect(await playerState(other)).toEqual({ rate: 1, loop: false });
    expect(await rowValue(page, "Speed")).toBe("1×");
    expect(await loopChecked(page)).toBe("false");

    // A sound: the same two rows, kept the same way.
    await s.open("tone.wav");
    const audio = () => page.locator("audio:visible");
    await expect(page.locator(".viewer-bar__facts:visible")).toHaveText(/^0:00 \/ 0:02 · WAV/, { timeout: 15_000 });
    expect(await playerState(audio())).toEqual({ rate: 1, loop: false });
    await pick(page, "Speed", "0.75×");
    await b.open();
    await b.toggle("Loop").click();
    await expect(speedChip).toHaveText("0.75×");
    expect(await playerState(audio())).toEqual({ rate: 0.75, loop: true });
    await shots(page, "audio-speed-loop", "Speed");
    await s.leaveTabAndBack("tone.wav", "notes.md");
    await expect.poll(() => playerState(audio())).toEqual({ rate: 0.75, loop: true });
    await s.visitBetaAndBack("tone.wav");
    await expect.poll(() => playerState(audio()), { timeout: 15_000 }).toEqual({ rate: 0.75, loop: true });
    await expect(speedChip).toHaveText("0.75×");
    expect(await loopChecked(page)).toBe("true");

    // The first video kept its own: each tab has its own record.
    await s.showTab("clip.webm");
    await expect.poll(() => playerState(page.locator("video:visible"))).toEqual({ rate: 1.5, loop: true });
  } finally {
    await app.close();
  }
});

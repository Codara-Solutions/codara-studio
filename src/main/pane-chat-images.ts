import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { rmSync } from "node:fs";
import process from "node:process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CHAT_IMAGE_BYTES, CHAT_IMAGE_LIMIT, imageSegments } from "@shared/pane-chat-images";
import { bracketedPaste } from "@shared/terminal-text";
import type { PublicAgentRuntime } from "@shared/agent-patterns";

const outstanding = new Set<string>();
process.once("exit", cleanup);

function extension(image: Uint8Array): string | null {
  const bytes = Buffer.from(image.buffer, image.byteOffset, image.byteLength);
  if (bytes.subarray(0, 8).toString("hex") === "89504e470d0a1a0a") return "png";
  if (bytes.subarray(0, 3).toString("hex") === "ffd8ff") return "jpg";
  if (bytes.toString("latin1", 0, 4) === "RIFF" && bytes.toString("latin1", 8, 12) === "WEBP") return "webp";
  return null;
}

export async function prepareChatImages(runtime: PublicAgentRuntime, images: Uint8Array[], text: string, offsets?: number[]) {
  if (!Array.isArray(images) || !images.length || images.length > CHAT_IMAGE_LIMIT) return null;
  if (offsets !== undefined && (!Array.isArray(offsets) || offsets.length !== images.length)) return null;
  const segments = offsets ? imageSegments(text, offsets) : [text];
  if (!segments) return null;
  let total = 0;
  const extensions = [];
  for (const image of images) {
    if (!(image instanceof Uint8Array) || (total += image.byteLength) > CHAT_IMAGE_BYTES) return null;
    const ext = extension(image);
    if (!ext) return null;
    extensions.push(ext);
  }

  // The renderer supplies bytes, never a path for the foreground application to open.
  const dir = await mkdtemp(join(tmpdir(), "codara-chat-"));
  const discard = async () => {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    outstanding.delete(dir);
  };
  try {
    const paths = [];
    for (const [i, image] of images.entries()) {
      const file = join(dir, (i + 1) + "." + extensions[i]);
      await writeFile(file, image, { mode: 0o600, flag: "wx" });
      paths.push(file);
    }
    // A picture needs its own paste event for these CLIs to attach pixels.
    // Other agents use the local paths, as in Pi's clipboard handler.
    const native = runtime === "claude" || runtime === "codex";
    const blocks: string[] = [];
    if (!offsets && !native && text) blocks.push(text);
    for (const [i, path] of paths.entries()) {
      if (offsets && segments[i]) blocks.push(segments[i]);
      blocks.push(native ? path.replace(/ /g, "\\ ") : path);
    }
    const last = segments.at(-1);
    if ((offsets || native) && last) blocks.push(last);
    const data = native ? blocks.map(bracketedPaste).join("")
      : bracketedPaste(offsets ? blocks.reduce((line, block) =>
        line + (/\S$/.test(line) && /^\S/.test(block) ? " " : "") + block, "") : blocks.join("\n\n"));
    return {
      data, discard,
      sent() {
        // The CLI can open the file asynchronously, including on a later tool call.
        outstanding.add(dir);
        setTimeout(() => void discard(), 24 * 60 * 60_000).unref();
      },
    };
  } catch (error) {
    await discard();
    throw error;
  }
}

function cleanup() {
  for (const path of outstanding) {
    try { rmSync(path, { recursive: true, force: true }); } catch { /* OS temp cleanup */ }
  }
}

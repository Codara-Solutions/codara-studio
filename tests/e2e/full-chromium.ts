import { chromium } from "playwright";
import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

// Extensions load only in a full Chromium: the headless shell Playwright also
// installs ignores --load-extension. Newer Playwrights install Chrome for
// Testing in its place.
const BINARIES = [
  "chrome-linux64/chrome",
  "chrome-linux/chrome",
  ...["chrome-mac", "chrome-mac-arm64", "chrome-mac-x64"].flatMap((dir) => ["Chromium", "Google Chrome for Testing"].map((name) => `${dir}/${name}.app/Contents/MacOS/${name}`)),
];

/** The newest full Chromium Playwright installed, or null. */
export function fullChromium(): string | null {
  const expected = chromium.executablePath();
  if (existsSync(expected) && !expected.includes("headless_shell")) return expected;
  const cache = join(homedir(), process.platform === "darwin" ? "Library/Caches/ms-playwright" : ".cache/ms-playwright");
  const found = (existsSync(cache) ? readdirSync(cache) : [])
    .filter((name) => /^chromium-\d+$/.test(name))
    .flatMap((name) => BINARIES.map((binary) => join(cache, name, binary)))
    .filter((candidate) => existsSync(candidate))
    .sort();
  return found.pop() ?? null;
}

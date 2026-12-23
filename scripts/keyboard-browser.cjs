"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const esbuild = require("esbuild");
const { chromium } = require("@playwright/test");

const ROOT = path.resolve(__dirname, "..");

async function launchBrowser() {
  try {
    return await chromium.launch();
  } catch (error) {
    const cache = path.join(os.homedir(), process.platform === "darwin" ? "Library/Caches/ms-playwright" : ".cache/ms-playwright");
    const candidates = [];
    for (const directory of fs.existsSync(cache) ? fs.readdirSync(cache) : []) {
      for (const binary of ["chrome-headless-shell-mac-arm64/chrome-headless-shell", "chrome-headless-shell-mac-x64/chrome-headless-shell", "chrome-headless-shell-linux64/chrome-headless-shell", "chrome-linux/headless_shell"]) {
        const candidate = path.join(cache, directory, binary);
        if (fs.existsSync(candidate)) candidates.push(candidate);
      }
    }
    if (!candidates.length) throw error;
    return chromium.launch({ executablePath: candidates.sort().pop() });
  }
}

async function keyboardTests(contents, withStyles, tests) {
  const { outputFiles } = await esbuild.build({
    stdin: { contents, resolveDir: ROOT, sourcefile: "harness.tsx", loader: "tsx" },
    bundle: true, write: false, outfile: "harness.js", jsx: "automatic",
    alias: { "@shared": path.join(ROOT, "src", "shared") },
    loader: { ".svg": "dataurl", ".png": "dataurl", ...(!withStyles && { ".css": "empty" }) },
    define: { "process.env.NODE_ENV": '"production"' },
  });
  const browser = await launchBrowser();
  async function scenario(name, kit, fn, files) {
    const page = await browser.newPage();
    page.setDefaultTimeout(5000);
    const errors = [];
    page.on("pageerror", (err) => errors.push(err.message));
    try {
      await page.setContent('<!doctype html><body style="margin:0"><div id="root"></div></body>');
      if (files) await page.evaluate((list) => { window.__files = list; }, files);
      const css = outputFiles.find((file) => file.path.endsWith(".css"));
      if (css) await page.addStyleTag({ content: css.text });
      await page.addScriptTag({ content: outputFiles.find((file) => file.path.endsWith(".js")).text });
      const t = await kit(page);
      t.press = async (...keys) => { for (const key of keys) await page.keyboard.press(key); };
      t.move = async (target, ...keys) => { await t.press(...keys); await t.at(target); };
      t.log = () => page.evaluate(() => window.__log.splice(0));
      await fn(t);
      assert.deepEqual(errors, [], "no page errors");
      console.log(`PASS ${name}`);
    } catch (err) {
      console.error(`FAIL ${name}`, err);
      process.exitCode = 1;
    } finally {
      await page.close();
    }
  }
  try {
    await tests(scenario);
  } finally {
    await browser.close();
  }
}

module.exports = (...args) => keyboardTests(...args).catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
